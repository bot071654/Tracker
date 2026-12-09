import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../apiClient";
import type { ApiHandPayload } from "../types";

// The first direct unit test of createApiClient()'s real implementation -
// tracker.test.ts has always used a hand-rolled FakeApiClient double instead
// (implementing the ApiClient interface directly, bypassing fetch
// entirely), so nothing previously exercised fetchWithTimeout() itself.
//
// Uses a real submitTimeoutMs override (a few ms) rather than fake timers,
// so these tests genuinely exercise AbortController's real timer/abort
// interaction end to end without ever waiting anywhere near 10 real
// seconds - a "never resolves" fetch mock plus a tiny timeout settles in
// well under a second of real wall-clock time.

const PAYLOAD: ApiHandPayload = {
  player_1: "8S", player_2: "9C",
  flop_1: "2D", flop_2: "QH", flop_3: "3D",
  turn: "3H", river: "6S",
  dealer_1: "8D", dealer_2: "QD",
  player_hand: "Pair", dealer_hand: "Two Pair", winner: "Dealer", dealer_qualified: true,
  hand_fingerprint: "8S-9C-2D-QH-3D-3H-6S-8D-QD",
  round_started_at: null, deal_to_flop_seconds: null, flop_to_showdown_seconds: null,
  round_seconds: null, seconds_since_previous_round: null,
};

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("createApiClient - submitHand timeout (Phase 17, item A)", () => {
  it("rejects once the timeout elapses, for a request that never resolves", async () => {
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn((_url, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      // Never resolves or rejects on its own - mirrors real fetch's own
      // contract by rejecting only when the passed AbortSignal actually
      // fires, so this genuinely proves fetchWithTimeout's abort wiring
      // rather than a promise that would never settle regardless.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5 });

    await expect(client.submitHand(PAYLOAD)).rejects.toThrow(/timed out after 5ms/);
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe("createApiClient - submitHand success/error paths unaffected (items C/D)", () => {
  it("C. a successful response still resolves normally when it arrives before the timeout", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ status: "created", id: 99, hand_fingerprint: PAYLOAD.hand_fingerprint }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5000 });
    const result = await client.submitHand(PAYLOAD);

    expect(result).toEqual({ status: "created", id: 99, handFingerprint: PAYLOAD.hand_fingerprint });
  });

  it("C. a duplicate response still resolves normally", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ status: "duplicate", hand_fingerprint: PAYLOAD.hand_fingerprint }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5000 });
    const result = await client.submitHand(PAYLOAD);

    expect(result).toEqual({ status: "duplicate", handFingerprint: PAYLOAD.hand_fingerprint });
  });

  it("D. an HTTP 4xx response still throws the existing HTTP-status error, unrelated to the timeout", async () => {
    globalThis.fetch = vi.fn(async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5000 });

    await expect(client.submitHand(PAYLOAD)).rejects.toThrow("Submit hand failed: HTTP 400");
  });

  it("D. an HTTP 5xx response still throws the existing HTTP-status error, unrelated to the timeout", async () => {
    globalThis.fetch = vi.fn(async () => new Response("server error", { status: 503 })) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5000 });

    await expect(client.submitHand(PAYLOAD)).rejects.toThrow("Submit hand failed: HTTP 503");
  });

  it("a plain network failure (not a timeout) still rejects with its own error, not the timeout message", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api", { submitTimeoutMs: 5000 });

    await expect(client.submitHand(PAYLOAD)).rejects.toThrow("Failed to fetch");
  });
});

describe("createApiClient - checkHealth is unaffected by the timeout change", () => {
  it("checkHealth() still has no timeout wired to it - a slow/never-resolving response is not this test's concern to bound", async () => {
    // Only asserting the SUCCESS path is untouched - checkHealth()'s own
    // fetch call is not wrapped in fetchWithTimeout at all (Phase 17 scope
    // is submitHand() only), so there is no timeout behavior to prove here.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, message: "connected" }), { status: 200 })) as unknown as typeof fetch;

    const client = createApiClient("http://fake-api");
    const result = await client.checkHealth();

    expect(result).toEqual({ ok: true, message: "connected" });
  });
});
