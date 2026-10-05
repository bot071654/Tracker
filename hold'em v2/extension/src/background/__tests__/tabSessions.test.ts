import { describe, expect, it } from "vitest";
import { TabSessionRegistry } from "../tabSessions";
import type { ApiClient, HealthCheckResult, SubmitHandResult } from "../../tracker/apiClient";
import type { ApiHandPayload } from "../../tracker/types";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";

class NoopApiClient implements ApiClient {
  async checkHealth(): Promise<HealthCheckResult> {
    return { ok: true, message: "ok" };
  }
  async submitHand(_payload: ApiHandPayload): Promise<SubmitHandResult> {
    return { status: "created", id: 1, handFingerprint: "" };
  }
}

function readingFor(cards: Partial<Record<CardSlot, string | null>>): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    const card = cards[slot] ?? null;
    seen[slot] = card;
    reads[slot] = card
      ? { present: true, card, confidence: 1, confident: true }
      : { present: false, card: null, confidence: 0, confident: false };
  }
  return { seen, reads };
}

function registry(): TabSessionRegistry {
  return new TabSessionRegistry({ apiClient: new NoopApiClient() });
}

const TAB_A = 100;
const TAB_B = 200;

describe("TabSessionRegistry - per-tab isolation (items 1-2)", () => {
  it("1. DEMO_CONNECTED-equivalent activity on tab A records tab A, and only tab A", () => {
    const reg = registry();
    reg.getOrCreate(TAB_A).connection.noteActivity();

    expect(reg.get(TAB_A)?.connection.lastSeen).not.toBeNull();
    expect(reg.has(TAB_B)).toBe(false); // tab B was never touched
  });

  it("2. ADAPTER_READING on tab A updates tab A's orchestrator only, not tab B's", () => {
    const reg = registry();
    reg.getOrCreate(TAB_A).orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));
    reg.getOrCreate(TAB_B); // B exists but has never received a reading

    expect(reg.get(TAB_A)?.orchestrator.getState().phase).toBe("PLAYER_CARDS");
    expect(reg.get(TAB_B)?.orchestrator.getState().phase).toBe("WAITING");
  });
});

describe("TabSessionRegistry - active-tab display (items 3-5)", () => {
  it("3. the active tab (A) shows A's own state", () => {
    const reg = registry();
    const session = reg.getOrCreate(TAB_A);
    session.connection.noteActivity();
    session.orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));

    const message = reg.messageForTab(TAB_A);
    expect(message.receivedAt).not.toBeNull();
    expect(message.state.phase).toBe("PLAYER_CARDS");
    expect(message.state.cards.player_1).toBe("8S");
  });

  it("4. switching the active tab to an unrelated tab B does not show A's state as connected", () => {
    const reg = registry();
    const sessionA = reg.getOrCreate(TAB_A);
    sessionA.connection.noteActivity();
    sessionA.orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));

    // Tab B (e.g. https://chatgpt.com/) never ran the demo page - no session exists for it.
    const message = reg.messageForTab(TAB_B);
    expect(message.receivedAt).toBeNull();
    expect(message.state.phase).toBe("WAITING");
    expect(message.state.cards.player_1).toBeUndefined(); // definitely not A's "8S"
  });

  it("5. switching back to A restores A's state exactly, unmodified by the detour through B", () => {
    const reg = registry();
    const sessionA = reg.getOrCreate(TAB_A);
    sessionA.connection.noteActivity();
    sessionA.orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));

    reg.messageForTab(TAB_B); // simulate the panel looking at tab B for a while
    const restored = reg.messageForTab(TAB_A);

    expect(restored.state.phase).toBe("PLAYER_CARDS");
    expect(restored.state.cards.player_1).toBe("8S");
    expect(restored.state.cards.player_2).toBe("9C");
    expect(restored.receivedAt).not.toBeNull();
  });
});

describe("TabSessionRegistry - tab close and reload (items 6-7)", () => {
  it("6. closing tab A removes its connection and state entirely", () => {
    const reg = registry();
    const sessionA = reg.getOrCreate(TAB_A);
    sessionA.connection.noteActivity();
    sessionA.orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));

    reg.remove(TAB_A);

    expect(reg.get(TAB_A)).toBeUndefined();
    expect(reg.has(TAB_A)).toBe(false);
    const message = reg.messageForTab(TAB_A);
    expect(message.receivedAt).toBeNull();
    expect(message.state.phase).toBe("WAITING");
  });

  it("7. reloading tab A (same tabId, fresh DEMO_CONNECTED) reuses the session and restores live connection", () => {
    let now = 1000;
    const reg = registry();
    const original = reg.getOrCreate(TAB_A);
    // Fake an old connection timestamp by constructing with a controllable clock
    // is not exposed on the registry - instead, verify identity + a fresh
    // noteActivity() call (what the DEMO_CONNECTED handler does on reload).
    original.connection.noteActivity();
    const firstSeen = original.connection.lastSeen;

    // "Reload": tabId is unchanged, a fresh content script sends DEMO_CONNECTED again.
    const afterReload = reg.getOrCreate(TAB_A);
    afterReload.connection.noteActivity();

    expect(afterReload).toBe(original); // same session object - not recreated
    expect(afterReload.connection.lastSeen).not.toBeNull();
    expect(typeof firstSeen).toBe("number");
    void now; // (clock value itself is irrelevant here - identity/liveness is what's under test)
  });

  it("a genuinely new tab id after a tab is closed and a new one opened gets its own fresh session", () => {
    const reg = registry();
    reg.getOrCreate(TAB_A).orchestrator.ingest(readingFor({ player_1: "8S", player_2: "9C" }));
    reg.remove(TAB_A);

    // Chrome could reuse tab ids in principle only after they've been fully
    // freed; treat this as "a fresh session for a fresh id" either way.
    const fresh = reg.getOrCreate(TAB_A);
    expect(fresh.orchestrator.getState().phase).toBe("WAITING");
  });
});

describe("TabSessionRegistry - messageForTab with no active tab known", () => {
  it("returns not-connected when tabId is null (e.g. no window focused yet)", () => {
    const reg = registry();
    reg.getOrCreate(TAB_A).connection.noteActivity();

    const message = reg.messageForTab(null);
    expect(message.receivedAt).toBeNull();
    expect(message.state.phase).toBe("WAITING");
  });
});
