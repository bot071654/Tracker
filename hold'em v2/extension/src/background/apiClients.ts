/**
 * Decides which ApiClient each tracker session talks to, in one place, so
 * serviceWorker.ts stays glue and the "can this reach production?" question
 * has a single, testable answer.
 *
 *   visual session   ALWAYS a local in-memory recorder. The visual pipeline
 *                    is a read-only diagnostic path; hands it recognised
 *                    from a screenshot must not enter production history
 *                    until the visual source is deliberately trusted.
 *   DOM sessions     the production client by default (unchanged behaviour),
 *                    or - only in a build made with VITE_API_MODE=local
 *                    (`npm run build:practice-local`) - a SEPARATE local
 *                    recorder, in which case the production client is never
 *                    even constructed.
 *
 * The two local recorders are separate instances on purpose: sharing one
 * would make a hand recorded by one source read as a "duplicate" to the
 * other, hiding exactly the isolation between them.
 */

import type { ApiClient } from "../tracker/apiClient";
import { createLocalRecordingApiClient } from "../tracker/localApiClient";
import { countingApiClient, type CountingApiClient } from "./visualSessionSnapshot";

export type ApiMode = "production" | "local";

/** Only the exact string "local" selects local mode; anything else keeps production behaviour. */
export function resolveApiMode(raw: string | undefined): ApiMode {
  return raw === "local" ? "local" : "production";
}

export const VISUAL_API_BACKEND = "local-recording";

export interface ApiClients {
  mode: ApiMode;
  /** For TabSessionRegistry sessions fed by the content-script DOM adapters. */
  dom: ApiClient;
  /** For the dedicated visual session; counts submitHand() calls. Never the production client. */
  visual: CountingApiClient;
  /** Label for diagnostics: which backend the visual session is talking to. */
  visualBackend: string;
}

export function buildApiClients(options: { mode: ApiMode; createProduction: () => ApiClient }): ApiClients {
  return {
    mode: options.mode,
    dom: options.mode === "local" ? createLocalRecordingApiClient() : options.createProduction(),
    visual: countingApiClient(createLocalRecordingApiClient()),
    visualBackend: VISUAL_API_BACKEND,
  };
}
