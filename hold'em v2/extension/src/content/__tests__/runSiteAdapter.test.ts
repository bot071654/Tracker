import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSiteAdapter, type RunnerMessage } from "../runSiteAdapter";
import type { AdapterReading, SiteAdapter } from "../../adapters/types";
import type { CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";

function readingFor(cards: Partial<Record<CardSlot, string | null>>): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as AdapterReading["reads"];
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    reads[slot] = card
      ? { present: true, card, confidence: 1, confident: true }
      : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

const EMPTY = readingFor({});
const WITH_PLAYER_CARDS = readingFor({ player_1: "8S", player_2: "9C" });

class FakeAdapter implements SiteAdapter {
  readonly siteId = "fake-test-adapter";
  reading: AdapterReading;
  startCalls = 0;
  stopCalls = 0;

  constructor(initialReading: AdapterReading = EMPTY) {
    this.reading = initialReading;
  }

  matches(): boolean {
    return true;
  }

  start(): void {
    this.startCalls += 1;
  }

  stop(): void {
    this.stopCalls += 1;
  }

  read(): AdapterReading {
    return this.reading;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runSiteAdapter - polling", () => {
  it("calls adapter.start() and adapter.read() immediately on start", () => {
    const adapter = new FakeAdapter();
    const send = vi.fn();

    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });

    expect(adapter.startCalls).toBe(1);
    expect(send).toHaveBeenCalledWith<[RunnerMessage]>({ type: "ADAPTER_READING", reading: EMPTY });
  });

  it("polls again after each poll interval elapses", () => {
    const adapter = new FakeAdapter();
    const send = vi.fn();
    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });
    send.mockClear();

    adapter.reading = WITH_PLAYER_CARDS;
    vi.advanceTimersByTime(250);

    expect(send).toHaveBeenCalledWith<[RunnerMessage]>({ type: "ADAPTER_READING", reading: WITH_PLAYER_CARDS });
  });
});

describe("runSiteAdapter - change deduplication", () => {
  it("does not re-send an unchanged reading on subsequent polls", () => {
    const adapter = new FakeAdapter(WITH_PLAYER_CARDS);
    const send = vi.fn();
    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });
    send.mockClear();

    // Three more polls, reading never changes.
    vi.advanceTimersByTime(250 * 3);

    const adapterReadingSends = send.mock.calls.filter(([message]) => message.type === "ADAPTER_READING");
    expect(adapterReadingSends).toHaveLength(0);
  });

  it("sends again once the reading actually changes", () => {
    const adapter = new FakeAdapter(EMPTY);
    const send = vi.fn();
    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });
    send.mockClear();

    vi.advanceTimersByTime(250); // still EMPTY - no send
    adapter.reading = WITH_PLAYER_CARDS;
    vi.advanceTimersByTime(250); // now changed - one send

    const adapterReadingSends = send.mock.calls.filter(([message]) => message.type === "ADAPTER_READING");
    expect(adapterReadingSends).toHaveLength(1);
    expect(adapterReadingSends[0][0]).toEqual({ type: "ADAPTER_READING", reading: WITH_PLAYER_CARDS });
  });
});

describe("runSiteAdapter - heartbeat", () => {
  it("sends a DEMO_CONNECTED announcement immediately on start", () => {
    const adapter = new FakeAdapter();
    const send = vi.fn();
    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });

    expect(send).toHaveBeenCalledWith<[RunnerMessage]>({ type: "DEMO_CONNECTED" });
  });

  it("re-announces on the heartbeat interval, independent of card-state changes", () => {
    const adapter = new FakeAdapter(WITH_PLAYER_CARDS); // reading never changes this test
    const send = vi.fn();
    runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });
    send.mockClear();

    vi.advanceTimersByTime(2000);

    const heartbeats = send.mock.calls.filter(([message]) => message.type === "DEMO_CONNECTED");
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
  });
});

describe("runSiteAdapter - start/stop", () => {
  it("stop() clears both timers and calls adapter.stop()", () => {
    const adapter = new FakeAdapter();
    const send = vi.fn();
    const handle = runSiteAdapter(adapter, send, { pollIntervalMs: 250, heartbeatIntervalMs: 2000 });

    handle.stop();
    expect(adapter.stopCalls).toBe(1);

    send.mockClear();
    vi.advanceTimersByTime(10_000); // well past both intervals

    expect(send).not.toHaveBeenCalled();
  });
});
