/**
 * Site Adapter Registry: pure, generic selection of which SiteAdapter
 * applies to a given page location.
 *
 * Keeps "which adapter runs where" in ONE place, so adding a future
 * (authorized) site adapter is exactly: write the adapter, add one line to
 * DEFAULT_ADAPTERS, add one manifest.json content_scripts entry for its
 * origin - no changes to core/, tracker/, or the demo path required.
 *
 * Deliberately generic: selectAdapter() knows nothing about DemoAdapter
 * specifically, only the SiteAdapter interface (adapters/types.ts) - proven
 * by registry.test.ts, which exercises it with a second, adapter-agnostic
 * test double alongside the real DemoAdapter.
 */

import type { SiteAdapter } from "./types";
import { DemoAdapter } from "./demo/demoAdapter";
import { CasinoPracticeAdapter } from "./casinoPractice/casinoPracticeAdapter";

export const DEFAULT_ADAPTERS: readonly SiteAdapter[] = [new DemoAdapter(), new CasinoPracticeAdapter()];

/**
 * The first registered adapter (in order) whose matches() accepts this
 * location, or null if none do.
 */
export function selectAdapter(
  location: Pick<Location, "hostname" | "pathname">,
  adapters: readonly SiteAdapter[] = DEFAULT_ADAPTERS,
): SiteAdapter | null {
  for (const adapter of adapters) {
    if (adapter.matches(location)) return adapter;
  }
  return null;
}
