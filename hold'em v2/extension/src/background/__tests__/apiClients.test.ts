/**
 * Proves the isolation Phase 26 needs: the visual-recognition session can
 * never reach a real API, and a practice-local build cannot either - while
 * a normal (production-mode) build's DOM sessions behave exactly as before.
 *
 * "Cannot call the production API" is checked the only way that means
 * anything: a global fetch that fails the test if it is ever touched, with
 * full sessions (the real TrackerOrchestrator) driven through complete
 * hands, including with the REAL createApiClient as the production factory.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { TrackerOrchestrator } from "../../tracker/tracker";
import { createApiClient, type ApiClient } from "../../tracker/apiClient";
import type { AdapterReading } from "../../adapters/types";
import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import { READABLE } from "../../core/cards";
import { buildApiClients, resolveApiMode, VISUAL_API_BACKEND } from "../apiClients";

afterEach(() => {
  vi.unstubAllGlobals();
});

const HAND: Record<CardSlot, string> = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
};

function completeFrame(): AdapterReading {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  for (const slot of CARD_SLOTS) {
    seen[slot] = HAND[slot];
    reads[slot] = { present: true, card: HAND[slot], confidence: 0.76, confident: 0.76 >= READABLE };
  }
  return { seen, reads };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A fetch that records its calls and then fails loudly - nothing here may ever reach it. */
function forbiddenFetch() {
  const spy = vi.fn(async () => {
    throw new Error("fetch was called - this configuration must not reach the network");
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

async function playHand(client: ApiClient, config: object = {}): Promise<TrackerOrchestrator> {
  const tracker = new TrackerOrchestrator({ apiClient: client, ...config });
  await tracker.checkApi();
  tracker.ingest(completeFrame());
  tracker.ingest(completeFrame());
  await flush();
  return tracker;
}

describe("resolveApiMode", () => {
  it("selects local mode only for the exact string 'local'", () => {
    expect(resolveApiMode("local")).toBe("local");
  });

  it("keeps production behaviour for anything else, including unset", () => {
    for (const raw of [undefined, "", "production", "LOCAL", "true", "1"]) {
      expect(resolveApiMode(raw)).toBe("production");
    }
  });
});

describe("buildApiClients - production mode (a normal build)", () => {
  it("builds the production client exactly once and uses it for DOM sessions", () => {
    const production: ApiClient = { checkHealth: vi.fn(), submitHand: vi.fn() };
    const createProduction = vi.fn(() => production);
    const clients = buildApiClients({ mode: "production", createProduction });
    expect(createProduction).toHaveBeenCalledTimes(1);
    expect(clients.dom).toBe(production);
  });

  it("still keeps the visual session off the production client: its submissions never reach it", async () => {
    const production: ApiClient = { checkHealth: vi.fn(), submitHand: vi.fn() };
    const fetchSpy = forbiddenFetch();
    const clients = buildApiClients({ mode: "production", createProduction: () => production });

    const tracker = await playHand(clients.visual, { clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 });
    tracker.ingest(completeFrame());
    await flush();

    expect(clients.visual.submitAttempts).toBe(1);
    expect(tracker.getState().lastHand.status).toBe("saved");
    expect(production.submitHand).not.toHaveBeenCalled();
    expect(production.checkHealth).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("leaves DOM sessions' production behaviour unchanged: they do POST to the API", async () => {
    const fetchSpy = forbiddenFetch();
    const clients = buildApiClients({
      mode: "production",
      createProduction: () => createApiClient("https://api.example.invalid"),
    });

    await playHand(clients.dom);

    expect(fetchSpy).toHaveBeenCalled();
    const urls = fetchSpy.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls.some((url) => url === "https://api.example.invalid/api/hands")).toBe(true);
  });

  it("labels the visual session's backend as the local recorder", () => {
    const clients = buildApiClients({ mode: "production", createProduction: () => ({ checkHealth: vi.fn(), submitHand: vi.fn() }) });
    expect(clients.visualBackend).toBe(VISUAL_API_BACKEND);
    expect(clients.visualBackend).toBe("local-recording");
  });
});

describe("buildApiClients - practice-local mode", () => {
  it("never even constructs the production client", () => {
    const createProduction = vi.fn(() => {
      throw new Error("the production client must not be created in practice-local mode");
    });
    expect(() => buildApiClients({ mode: "local", createProduction })).not.toThrow();
    expect(createProduction).not.toHaveBeenCalled();
  });

  it("cannot call the production API: full DOM and visual sessions complete hands with fetch never touched", async () => {
    const fetchSpy = forbiddenFetch();
    // The REAL production factory is supplied - it simply must not be used.
    const clients = buildApiClients({ mode: "local", createProduction: () => createApiClient() });

    const domTracker = await playHand(clients.dom);
    const visualTracker = await playHand(clients.visual, { clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 });

    expect(domTracker.getState()).toMatchObject({ apiStatus: "connected", lastHand: { status: "saved" } });
    expect(visualTracker.getState()).toMatchObject({ apiStatus: "connected", lastHand: { status: "saved" } });
    expect(clients.visual.submitAttempts).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the DOM and visual recorders independent, so one source's hand is not a 'duplicate' to the other", async () => {
    forbiddenFetch();
    const clients = buildApiClients({ mode: "local", createProduction: () => createApiClient() });

    const domTracker = await playHand(clients.dom);
    const visualTracker = await playHand(clients.visual, { clearFrames: 10, confirmFrames: 2, stableFramesRequired: 2 });

    // The same hand was recorded "created" by BOTH - neither saw the other's.
    expect(domTracker.getState().lastHand.status).toBe("saved");
    expect(visualTracker.getState().lastHand.status).toBe("saved");
  });
});
