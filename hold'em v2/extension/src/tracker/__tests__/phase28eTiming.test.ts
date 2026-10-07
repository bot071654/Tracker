/**
 * Phase 28E - truthful timings (TrackerOrchestratorConfig.maskUnobservedTimings, on for the visual session only).
 *
 * RoundTimer (verbatim from the Python reference) stamps a round's start on the first poll that shows cards. After a
 * service-worker restart in the middle of a hand, or in a visual session that can never see the 2-card PLAYER stage, that
 * "start" is merely the first frame the tracker looked at: deal->flop 0, a round start equal to the restart time, rounds
 * shortened to what happened to be watched. TimingObservation remembers how each round was first seen and the orchestrator
 * sends null (the timer's own "not seen") for every value whose starting moment was not observed.
 *
 * The real hand in every scenario below: dealt at t=0 (PLAYER cards), flop at 12s, turn at 24s, river at 36s, showdown
 * (COMPLETE) at 48s; a frame every 2s.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TrackerOrchestrator } from "../tracker";
import { TimingObservation } from "../timingObservation";
import { RoundTimer } from "../../core/rounds";
import type { AdapterReading } from "../../adapters/types";
import type { ApiHandPayload } from "../types";
import type { Phase } from "../../core/types";
import { DEALER_WINS, HANDS, PLAYER_WINS, RecordingApi, STAGE_SLOTS, cardsOf, handRow, newSession, pick, reading, type Hand, type Stage } from "./phase28HandSwap.testutil";

const T0 = Date.parse("2026-10-06T12:00:00.000Z");
let base = 0;
beforeAll(() => { vi.useFakeTimers({ toFake: ["performance", "Date"] }); });
afterAll(() => vi.useRealTimers());
/** The scenario's t=0 is the deal; t<0 (down to -10s) is available for polls before it. */
const begin = () => { vi.setSystemTime(T0 - 10_000); base = performance.now() + 10_000; };
/** Moves BOTH clocks (Date and performance.now, which RoundTimer reads) to t seconds after the deal. */
const at = (t: number) => { const d = base + t * 1000 - performance.now(); if (d > 0) vi.advanceTimersByTime(d); };

const stageAt = (t: number): Stage => (t < 12 ? "player" : t < 24 ? "flop" : t < 36 ? "turn" : t < 48 ? "river" : "complete");
const full = (hand: Hand, stage: Stage): AdapterReading => reading(pick(cardsOf(hand), STAGE_SLOTS[stage]), { conf: 1 });
const empty = (): AdapterReading => reading(null);

interface Worker { ingest(r: AdapterReading): void; api: RecordingApi }
const dom = (mask: boolean): Worker => { const api = new RecordingApi(); const t = new TrackerOrchestrator({ apiClient: api, ...(mask ? { maskUnobservedTimings: true } : {}) }); return { ingest: (r) => t.ingest(r), api }; };
const visual = (): Worker => { const s = newSession(); return { ingest: (r) => s.t.ingest(r), api: s.api }; };

/** What a worker sees at time t: the DOM path watches every stage; the visual session finds no layout for 2 cards, so a PLAYER-stage table looks empty. */
type Kind = "dom" | "domPlain" | "visual";
const make = (kind: Kind): Worker => (kind === "visual" ? visual() : dom(kind === "dom"));
const view = (kind: Kind, hand: Hand, t: number): AdapterReading => { const s = stageAt(t); return kind === "visual" && s === "player" ? empty() : full(hand, s); };

/** Plays the hand from `from` to `until`; the worker is replaced just after each time in `restarts`. Returns every worker used. */
function play(kind: Kind, hand: Hand, from: number, until: number, restarts: number[] = []): Worker[] {
  begin(); at(from - 2);
  const workers = [make(kind)];
  workers[0].ingest(empty()); // the tracker was already running and had seen the table empty before the deal
  const pending = [...restarts];
  for (let t = from; t <= until; t += 2) {
    at(t);
    if (pending.length && t > pending[0]) { pending.shift(); workers.push(make(kind)); }
    workers[workers.length - 1].ingest(view(kind, hand, t));
  }
  return workers;
}
const all = (ws: Worker[]) => ws.flatMap((w) => w.api.calls);
const timing = (p: ApiHandPayload) => ({ started: p.round_started_at?.slice(11, 19) ?? null, dealToFlop: p.deal_to_flop_seconds, flopToShowdown: p.flop_to_showdown_seconds, round: p.round_seconds, sincePrev: p.seconds_since_previous_round });
interface Timing { started: string | null; dealToFlop: number | null; flopToShowdown: number | null; round: number | null; sincePrev: number | null }
const NULL: Timing = { started: null, dealToFlop: null, flopToShowdown: null, round: null, sincePrev: null };
const TIMING_KEYS = ["round_started_at", "deal_to_flop_seconds", "flop_to_showdown_seconds", "round_seconds", "seconds_since_previous_round"] as const;
const withoutTiming = (p: ApiHandPayload) => { const c = { ...p } as Record<string, unknown>; for (const k of TIMING_KEYS) delete c[k]; return c; };

describe("Phase 28E: normal DOM hand is unchanged", () => {
  it("a hand watched from its deal reports every value, with the mask on or off", () => {
    for (const kind of ["domPlain", "dom"] as Kind[]) {
      const w = play(kind, DEALER_WINS, 0, 60);
      expect(all(w), kind).toHaveLength(1);
      expect(timing(all(w)[0]), kind).toEqual({ started: "12:00:00", dealToFlop: 12, flopToShowdown: 36, round: 48, sincePrev: null });
    }
  });

  it("a second hand dealt after the table emptied reports seconds_since_previous_round exactly as before", () => {
    const run = (mask: boolean) => {
      begin(); at(-2);
      const w = dom(mask);
      w.ingest(empty());
      for (let t = 0; t <= 60; t += 2) { at(t); w.ingest(full(DEALER_WINS, stageAt(t))); }
      for (let t = 62; t < 120; t += 2) { at(t); w.ingest(empty()); }
      for (let t = 120; t <= 180; t += 2) { at(t); w.ingest(full(PLAYER_WINS, stageAt(t - 120))); }
      return w.api.calls.map(timing);
    };
    const plain = run(false), masked = run(true);
    expect(masked).toEqual(plain);
    expect(masked[1]).toEqual({ started: "12:02:00", dealToFlop: 12, flopToShowdown: 36, round: 48, sincePrev: 72 });
  });
});

describe("Phase 28E: the visual session never fabricates a deal", () => {
  it("a visual hand with an observed empty table first: no start, no deal->flop, no round length; flop->showdown is kept", () => {
    const w = play("visual", DEALER_WINS, 0, 70);
    expect(all(w)).toHaveLength(1);
    expect(timing(all(w)[0])).toEqual({ ...NULL, flopToShowdown: 36 });
  });

  it("before 28E the same hand claimed a start at the first flop frame and deal->flop = 0", () => {
    begin(); at(0);
    const s = newSession(true, true, true, false); // the mask switched off: the previous behaviour
    for (let t = 0; t <= 70; t += 2) { at(t); s.t.ingest(view("visual", DEALER_WINS, t)); }
    expect(timing(s.api.calls[0])).toEqual({ started: "12:00:12", dealToFlop: 0, flopToShowdown: 36, round: 36, sincePrev: null });
  });

  it("the first-ever capture already at the flop (the usual manual start) reports no timing at all", () => {
    begin(); at(12); // no poll before this one: the tracker's very first capture is the flop
    const s = newSession();
    for (let t = 12; t <= 70; t += 2) { at(t); s.t.ingest(full(DEALER_WINS, stageAt(t))); }
    expect(s.api.calls).toHaveLength(1);
    expect(timing(s.api.calls[0])).toEqual(NULL);
  });
});

describe("Phase 28E: worker restart during the hand (E2-E5), on both paths", () => {
  const E: Array<[string, number[], Timing]> = [
    // E2: the tracker comes back while PLAYER cards are on the table (the DOM path sees them; the visual session sees an empty table)
    ["E2 restart before the flop (t=5)", [5], { ...NULL, flopToShowdown: 36 }],
    ["E3 restart after the flop (t=15)", [15], NULL],
    ["E4 restart after the turn (t=27)", [27], NULL],
    ["E5 restart after the river, before the submission (t=39)", [39], NULL],
  ];
  for (const kind of ["dom", "visual"] as Kind[]) {
    it.each(E)(`${kind}: %s - the hand is still submitted, with only the observed intervals`, (_label, restarts, expected) => {
      const w = play(kind, DEALER_WINS, 0, 70, restarts);
      const calls = all(w);
      expect(calls).toHaveLength(1);
      expect(w[0].api.calls).toHaveLength(0); // the first worker never got as far as a submission
      expect(w[w.length - 1].api.submitted()).toEqual([handRow(DEALER_WINS)]);
      // the DOM path watches the PLAYER cards in E2, so it also keeps a flop->showdown but still has no start
      expect(timing(calls[0])).toEqual(expected);
    });
  }

  it("without the mask the same restarts fabricate a start at the restart time, deal->flop 0 and shortened rounds (before 28E)", () => {
    const before = (restarts: number[]) => timing(all(play("domPlain", DEALER_WINS, 0, 70, restarts))[0]);
    expect(before([5])).toEqual({ started: "12:00:06", dealToFlop: 6, flopToShowdown: 36, round: 42, sincePrev: null });
    expect(before([15])).toEqual({ started: "12:00:16", dealToFlop: 0, flopToShowdown: 32, round: 32, sincePrev: null });
    expect(before([27])).toEqual({ started: "12:00:28", dealToFlop: 0, flopToShowdown: 20, round: 20, sincePrev: null });
    expect(before([39])).toEqual({ started: "12:00:40", dealToFlop: 0, flopToShowdown: 8, round: 8, sincePrev: null });
  });
});

describe("Phase 28E: first observation already COMPLETE", () => {
  it("reports no timing instead of three zero durations (DOM and visual)", () => {
    const dm = play("dom", DEALER_WINS, 0, 70, [47]); // the new worker's first poll is the COMPLETE table at t=48
    expect(timing(all(dm)[0])).toEqual(NULL);
    const vs = play("visual", DEALER_WINS, 0, 70, [47]);
    expect(timing(all(vs)[0])).toEqual(NULL);
    const before = play("domPlain", DEALER_WINS, 0, 70, [47]);
    expect(timing(all(before)[0])).toEqual({ started: "12:00:48", dealToFlop: 0, flopToShowdown: 0, round: 0, sincePrev: null }); // what it used to say
  });
});

describe("Phase 28E: a new hand after a restart", () => {
  /** Hand A (restarted at `restartAt`), the table empties, then hand B is dealt from an empty table the new worker watched. */
  function twoHands(kind: Kind, restartAt: number) {
    begin(); at(-2);
    let w = make(kind);
    const workers = [w];
    w.ingest(empty());
    for (let t = 0; t <= 180; t += 2) {
      at(t);
      if (t > restartAt && workers.length === 1) { w = make(kind); workers.push(w); }
      if (t <= 60) w.ingest(view(kind, DEALER_WINS, t));
      else if (t < 120) w.ingest(empty());
      else w.ingest(view(kind, PLAYER_WINS, t - 120));
    }
    return workers;
  }

  it("DOM: restart during A's flop - A's start is null, B (a clean deal) has its full timings, and since-previous is A's observed showdown", () => {
    const calls = all(twoHands("dom", 15));
    expect(calls.map((c) => c.player_1)).toEqual(["8S", "AS"]);
    expect(timing(calls[0])).toEqual(NULL);
    expect(timing(calls[1])).toEqual({ started: "12:02:00", dealToFlop: 12, flopToShowdown: 36, round: 48, sincePrev: 72 });
  });

  it("DOM: restart AFTER A was submitted - the replayed A has no timing, and B's since-previous is null because A's showdown was never watched (it was 64 before)", () => {
    const calls = all(twoHands("dom", 55));
    expect(calls.map((c) => c.player_1)).toEqual(["8S", "8S", "AS"]); // A, A again (replay in the new worker), B
    expect(timing(calls[0])).toEqual({ started: "12:00:00", dealToFlop: 12, flopToShowdown: 36, round: 48, sincePrev: null });
    expect(timing(calls[1])).toEqual(NULL);
    expect(timing(calls[2])).toEqual({ started: "12:02:00", dealToFlop: 12, flopToShowdown: 36, round: 48, sincePrev: null });
    expect(timing(all(twoHands("domPlain", 55))[2]).sincePrev).toBe(64);
  });

  it("DOM: nothing leaks from the previous generation - B's fields describe B only", () => {
    const [a, b] = all(twoHands("dom", 27)).map(timing);
    expect(a).toEqual(NULL);
    expect(b.started).toBe("12:02:00");
    expect(b.round).toBe(48);
  });

  it("visual: A's restart and B both report no start; flop->showdown only where the flop was watched arriving", () => {
    const calls = all(twoHands("visual", 15));
    expect(calls.map((c) => c.player_1)).toEqual(["8S", "AS"]);
    expect(timing(calls[0])).toEqual(NULL); // restart after the flop: the flop was not seen arriving
    expect(timing(calls[1])).toEqual({ ...NULL, flopToShowdown: 36 }); // B's empty table was watched, then the flop arrived
  });
});

describe("Phase 28E: seconds_since_previous_round only when both ends were observed", () => {
  it("a previous round whose showdown was never watched (it appeared as COMPLETE in place) gives null", () => {
    begin(); at(-2);
    const w = dom(true);
    w.ingest(empty());
    let t = 0;
    const step = (r: AdapterReading) => { at(t); w.ingest(r); t += 2; };
    for (; t <= 60;) step(full(DEALER_WINS, stageAt(t)));          // round 1: watched from the deal
    for (let i = 0; i < 4; i++) step(full(PLAYER_WINS, "complete")); // round 2: replaces it in place, directly COMPLETE
    for (let i = 0; i < 5; i++) step(empty());                       // table empties
    for (let i = 0; i < 8; i++) step(full(HANDS.freshRelease, i < 2 ? "player" : i < 4 ? "flop" : i < 5 ? "turn" : i < 6 ? "river" : "complete")); // round 3 from the deal (a different hand: the same one would be deduped)
    const calls = w.api.calls.map(timing);
    expect(calls).toHaveLength(3);
    expect(calls[0].sincePrev).toBeNull(); // first round
    expect(calls[2].started).not.toBeNull(); // round 3 was watched from its deal...
    expect(calls[2].sincePrev).toBeNull(); //   ...but round 2's showdown was not
    const plain = dom(false); begin(); at(-2); plain.ingest(empty()); t = 0;
    for (; t <= 60; t += 2) { at(t); plain.ingest(full(DEALER_WINS, stageAt(t))); }
    for (let i = 0; i < 4; i++, t += 2) { at(t); plain.ingest(full(PLAYER_WINS, "complete")); }
    for (let i = 0; i < 5; i++, t += 2) { at(t); plain.ingest(empty()); }
    for (let i = 0; i < 8; i++, t += 2) { at(t); plain.ingest(full(HANDS.freshRelease, i < 2 ? "player" : i < 4 ? "flop" : i < 5 ? "turn" : i < 6 ? "river" : "complete")); }
    expect(plain.api.calls.map(timing)[2].sincePrev).not.toBeNull(); // what it used to report
  });

  it("a previous round that never reached COMPLETE does not supply a showdown", () => {
    begin(); at(-2);
    const w = dom(true);
    w.ingest(empty());
    let t = 0;
    const step = (r: AdapterReading) => { at(t); w.ingest(r); t += 2; };
    for (let i = 0; i < 4; i++) step(full(DEALER_WINS, i < 2 ? "player" : "flop")); // an abandoned round
    for (let i = 0; i < 5; i++) step(empty());
    for (let i = 0; i < 8; i++) step(full(PLAYER_WINS, i < 2 ? "player" : i < 4 ? "flop" : i < 5 ? "turn" : i < 6 ? "river" : "complete"));
    expect(w.api.calls.map(timing)).toEqual([{ started: "12:00:18", dealToFlop: 4, flopToShowdown: 8, round: 12, sincePrev: null }]);
  });
});

describe("Phase 28E: masking never touches the hand", () => {
  const SCENARIOS: Array<[Kind, Hand, number[]]> = [["dom", DEALER_WINS, []], ["dom", DEALER_WINS, [5]], ["dom", DEALER_WINS, [15]], ["dom", DEALER_WINS, [27]], ["dom", DEALER_WINS, [39]], ["dom", DEALER_WINS, [47]], ["visual", DEALER_WINS, []], ["visual", DEALER_WINS, [27]]];
  it.each(SCENARIOS)("%s %s restarts %j: cards, hands, winner, fingerprint and every non-timing field are identical to the unmasked session", (kind, hand, restarts) => {
    const masked = all(play(kind, hand, 0, 70, restarts));
    const unmasked = all(play(kind === "dom" ? "domPlain" : "visual", hand, 0, 70, restarts)); // (the visual unmasked run below is the same masked session: compared on cards only)
    expect(masked).toHaveLength(1);
    expect(unmasked).toHaveLength(1);
    expect(withoutTiming(masked[0])).toEqual(withoutTiming(unmasked[0]));
    expect(masked[0].hand_fingerprint).toBe("8S-9C-2D-QH-3D-3H-6S-8D-QD");
  });

  it("the visual session submits the same hands on the same frames with the mask on or off", () => {
    const run = (mask: boolean) => {
      begin(); at(0);
      const s = newSession(true, true, true, mask);
      const frames: number[] = [];
      for (let t = 0; t <= 70; t += 2) { at(t); s.t.ingest(view("visual", DEALER_WINS, t)); frames.push(s.api.calls.length); }
      return { frames, rows: s.api.calls.map(withoutTiming) };
    };
    expect(run(true)).toEqual(run(false));
  });
});

describe("Phase 28E: the observation tracker follows RoundTimer's round boundaries exactly", () => {
  it("over 20,000 random phase/generation polls, 'a round is in progress' agrees with the timer at every poll", () => {
    const phases: Phase[] = ["WAITING", "PLAYER_CARDS", "FLOP", "TURN", "RIVER", "COMPLETE"];
    let seed = 28;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    let now = 0;
    const timer = new RoundTimer(() => now, () => new Date(now * 1000));
    const obs = new TimingObservation();
    let generation = 1;
    let rounds = 0;
    let lastStart: Date | null = null;
    for (let i = 0; i < 20000; i++) {
      now += 1 + rnd() * 3;
      if (rnd() < 0.08) generation += 1;
      const phase = phases[Math.floor(rnd() * phases.length)];
      timer.observe(phase, generation);
      obs.observe(phase, generation);
      const t = timer.timings();
      const masked = obs.mask(t);
      // no round in progress for the timer <=> nothing for the mask to act on (it hands the very same object back)
      expect(timer.startedAt === null, `poll ${i}`).toBe(masked === t);
      // the mask only ever removes values, never changes one
      for (const k of Object.keys(t) as Array<keyof typeof t>) expect(masked[k] === null || masked[k] === t[k], `poll ${i} ${k}`).toBe(true);
      if (timer.startedWall !== null && timer.startedWall !== lastStart) { rounds += 1; lastStart = timer.startedWall; }
    }
    expect(rounds).toBeGreaterThan(500);
  });
});
