/**
 * The Site Adapter abstraction. A SiteAdapter turns one specific page's DOM
 * (or pixels, or whatever that page exposes) into the Phase 5 {seen, reads}
 * contract - and nothing else about that page ever crosses this boundary.
 *
 * This is the "Site Adapter -> Normalized Game State -> Common Tracker
 * Engine" layering from the original architecture plan: the tracker core
 * (extension/src/core/) never imports a concrete adapter, and a concrete
 * adapter never imports tracker-core internals beyond this file and
 * core/types.ts. Swapping the demo adapter for a different site's adapter
 * later should require touching only this directory.
 */

import type { CardRead, CardSlot } from "../core/types";

/** One poll cycle's raw output from a site adapter - the Phase 5 contract. */
export interface AdapterReading {
  seen: Record<CardSlot, string | null>;
  reads: Record<CardSlot, CardRead>;
}

export interface SiteAdapter {
  /** A short, stable identifier for this adapter (for logging/diagnostics only). */
  readonly siteId: string;

  /** True when the current page is one this adapter knows how to read. */
  matches(location: Pick<Location, "hostname" | "pathname">): boolean;

  /** Called once before the first read() - e.g. to attach observers. Idempotent. */
  start(): void;

  /** Called when tracking stops - releases anything start() attached. */
  stop(): void;

  /** Read the current table state once, synchronously. */
  read(): AdapterReading;
}
