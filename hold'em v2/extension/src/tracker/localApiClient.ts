/**
 * An ApiClient that never touches the network: it records every submission
 * in memory and answers the way the real backend does - the first time a
 * hand fingerprint is seen it is "created", any repeat is a "duplicate"
 * (backend/app/main.py's ON CONFLICT DO NOTHING). Used wherever a session
 * must exercise the full submit path without being able to reach the
 * production API: the dedicated visual-recognition session (always), and
 * every session in the `practicelocal` build (see background/apiClients.ts).
 *
 * Deliberately has no fetch(), no base URL and no import of apiClient.ts's
 * createApiClient - so nothing in this file can name or reach a host.
 */

import type { ApiClient, HealthCheckResult, SubmitHandResult } from "./apiClient";
import type { ApiHandPayload } from "./types";

export interface LocalRecordedSubmission {
  payload: ApiHandPayload;
  outcome: "created" | "duplicate";
  /** The local id handed back for a "created" hand; null for a duplicate. */
  id: number | null;
  at: string;
}

export interface LocalRecordingApiClient extends ApiClient {
  /** Every submitHand() call received, oldest first. */
  readonly submissions: readonly LocalRecordedSubmission[];
}

export const LOCAL_API_HEALTH_MESSAGE = "local practice API (in-memory, no network)";

export function createLocalRecordingApiClient(now: () => Date = () => new Date()): LocalRecordingApiClient {
  const seen = new Set<string>();
  const submissions: LocalRecordedSubmission[] = [];
  let nextId = 1;

  return {
    get submissions() {
      return submissions;
    },
    async checkHealth(): Promise<HealthCheckResult> {
      return { ok: true, message: LOCAL_API_HEALTH_MESSAGE };
    },
    async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
      const fingerprint = payload.hand_fingerprint;
      const duplicate = seen.has(fingerprint);
      seen.add(fingerprint);
      const id = duplicate ? null : nextId++;
      submissions.push({ payload, outcome: duplicate ? "duplicate" : "created", id, at: now().toISOString() });
      return id === null
        ? { status: "duplicate", handFingerprint: fingerprint }
        : { status: "created", id, handFingerprint: fingerprint };
    },
  };
}
