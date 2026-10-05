import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_API_HEALTH_MESSAGE, createLocalRecordingApiClient } from "../localApiClient";
import type { ApiHandPayload } from "../types";

afterEach(() => {
  vi.unstubAllGlobals();
});

function payload(fingerprint: string): ApiHandPayload {
  return { hand_fingerprint: fingerprint, winner: "Dealer" } as ApiHandPayload;
}

describe("createLocalRecordingApiClient", () => {
  it("answers a health check as healthy without any request", async () => {
    const client = createLocalRecordingApiClient();
    expect(await client.checkHealth()).toEqual({ ok: true, message: LOCAL_API_HEALTH_MESSAGE });
  });

  it("creates a hand the first time and reports a repeat of the same fingerprint as a duplicate, like the real backend", async () => {
    const client = createLocalRecordingApiClient();
    expect(await client.submitHand(payload("a"))).toEqual({ status: "created", id: 1, handFingerprint: "a" });
    expect(await client.submitHand(payload("b"))).toEqual({ status: "created", id: 2, handFingerprint: "b" });
    expect(await client.submitHand(payload("a"))).toEqual({ status: "duplicate", handFingerprint: "a" });
  });

  it("records every attempt locally, in order, with its outcome", async () => {
    const times = [new Date("2026-10-03T10:00:00Z"), new Date("2026-10-03T10:00:01Z")];
    const client = createLocalRecordingApiClient(() => times.shift() as Date);
    await client.submitHand(payload("a"));
    await client.submitHand(payload("a"));
    expect(client.submissions.map((s) => [s.payload.hand_fingerprint, s.outcome, s.id, s.at])).toEqual([
      ["a", "created", 1, "2026-10-03T10:00:00.000Z"],
      ["a", "duplicate", null, "2026-10-03T10:00:01.000Z"],
    ]);
  });

  it("keeps separate instances fully independent", async () => {
    const one = createLocalRecordingApiClient();
    const two = createLocalRecordingApiClient();
    await one.submitHand(payload("a"));
    expect(await two.submitHand(payload("a"))).toMatchObject({ status: "created" });
    expect(two.submissions).toHaveLength(1);
  });

  it("never calls fetch, whatever it is asked to do", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("the local client must not touch the network");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const client = createLocalRecordingApiClient();
    await client.checkHealth();
    for (let i = 0; i < 5; i++) await client.submitHand(payload(`hand-${i % 3}`));

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
