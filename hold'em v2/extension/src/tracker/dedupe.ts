/**
 * Client-side hand deduplication (Phase 8, section 8).
 *
 * Deterministic and fingerprint-keyed only - no timing heuristics ("ignore
 * everything for N seconds"). The same hand_fingerprint is never submitted
 * twice from this session, whether it was seen once or a hundred times.
 *
 * This is a SEPARATE line of defence from the server's own
 * ON CONFLICT (hand_fingerprint) DO NOTHING (database/db.py, unchanged) -
 * the two together protect against both "the extension re-observed the same
 * COMPLETE state" and "the network retried an already-accepted request."
 */

export class FingerprintDedupe {
  private readonly submitted = new Set<string>();

  /** True if this fingerprint has already been (successfully) submitted. */
  hasSubmitted(fingerprint: string): boolean {
    return this.submitted.has(fingerprint);
  }

  markSubmitted(fingerprint: string): void {
    this.submitted.add(fingerprint);
  }

  /**
   * Un-mark a fingerprint - used only when a submission FAILED, so a later
   * retry of that same hand is not silently swallowed as "already sent."
   */
  forget(fingerprint: string): void {
    this.submitted.delete(fingerprint);
  }

  clear(): void {
    this.submitted.clear();
  }
}
