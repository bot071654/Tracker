/**
 * Small typed client for the Hold'em Tracker API (backend/app/main.py).
 *
 * The extension knows exactly one thing about the backend: its HTTPS (or,
 * for local development, http://localhost) base URL, from
 * VITE_API_BASE_URL (see extension/.env.example and src/vite-env.d.ts). No
 * database URL, no PostgreSQL credential, no Railway detail of any kind is
 * ever known here - only an API base address.
 *
 * Uses plain fetch - no Axios, nothing extra to justify for two endpoints.
 */

import type { ApiHandPayload } from "./types";

export const DEFAULT_BASE_URL = "http://localhost:8000";

// Phase 17 (reliability finding C1): fetch() has no default timeout, so a
// Railway request that connects but never responds left
// TrackerOrchestrator.submit() awaiting forever - lastHand stuck on
// "pending", pendingRetry never populated, no Retry button ever appeared,
// no recovery without reloading. Applied to submitHand() ONLY, not
// checkHealth() - the existing catch/pendingRetry/Retry-button path in
// tracker.ts's submit() already does exactly the right thing once the
// promise actually rejects; a hang was the only thing missing that.
// Fixed, not tunable via UI/env for this phase - a constructor-only
// override exists purely so tests don't wait 10 real seconds (see
// apiClient.test.ts), never wired to any UI or environment variable.
const DEFAULT_SUBMIT_TIMEOUT_MS = 10_000;

export interface HealthCheckResult {
  ok: boolean;
  message: string;
}

export type SubmitHandResult =
  | { status: "created"; id: number; handFingerprint: string }
  | { status: "duplicate"; handFingerprint: string };

export interface ApiClient {
  checkHealth(): Promise<HealthCheckResult>;
  submitHand(payload: ApiHandPayload): Promise<SubmitHandResult>;
}

export interface ApiClientOptions {
  /** submitHand()'s request timeout. Test-only override - production always uses the 10s default. */
  submitTimeoutMs?: number;
}

function resolveBaseUrl(): string {
  const configured = import.meta.env.VITE_API_BASE_URL;
  return configured && configured.length > 0 ? configured : DEFAULT_BASE_URL;
}

/**
 * fetch() with an AbortController-based timeout. On timeout, the abort
 * makes fetch() reject; that rejection is rethrown as a clear, specific
 * Error rather than whatever fetch's own AbortError happens to say, so it
 * reads sensibly wherever submit()'s catch block surfaces `String(error)`
 * to the user (App.tsx's "Last hand: Error: ...").
 */
async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Submit hand timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function createApiClient(baseUrl: string = resolveBaseUrl(), options: ApiClientOptions = {}): ApiClient {
  const url = baseUrl.replace(/\/+$/, "");
  const submitTimeoutMs = options.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS;

  return {
    async checkHealth(): Promise<HealthCheckResult> {
      // Unchanged - no timeout added here (Phase 17 scope is submitHand() only).
      const response = await fetch(`${url}/api/health`);
      if (!response.ok) {
        throw new Error(`Health check failed: HTTP ${response.status}`);
      }
      return (await response.json()) as HealthCheckResult;
    },

    async submitHand(payload: ApiHandPayload): Promise<SubmitHandResult> {
      const response = await fetchWithTimeout(
        `${url}/api/hands`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        submitTimeoutMs,
      );
      if (!response.ok) {
        throw new Error(`Submit hand failed: HTTP ${response.status}`);
      }
      const body = (await response.json()) as {
        status: "created" | "duplicate";
        id?: number;
        hand_fingerprint: string;
      };
      return body.status === "created"
        ? { status: "created", id: body.id as number, handFingerprint: body.hand_fingerprint }
        : { status: "duplicate", handFingerprint: body.hand_fingerprint };
    },
  };
}
