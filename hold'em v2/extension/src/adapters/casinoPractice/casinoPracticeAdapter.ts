/**
 * SiteAdapter for the local controlled/practice Casino-Hold'em-styled page
 * (extension/casino-practice/) - a second local page alongside
 * extension/demo/, added to prove the Site Adapter Registry dispatches by
 * page rather than by coincidence (see adapters/registry.ts).
 *
 * DOM CONTRACT this adapter depends on (see casino-practice/casino-practice.ts,
 * which owns it) - deliberately IDENTICAL to DemoAdapter's contract:
 *   - One element per card slot, found via `[data-slot="<slot>"]`.
 *   - That element's `data-card` attribute holds the card string ("8D",
 *     "10H", ...) when a card is showing, and is ABSENT (or empty) when the
 *     slot is empty.
 * Nothing else about the page's markup, styling, or layout is read.
 *
 * Recognition is ground truth here, same as DemoAdapter: the page simply
 * states what card is showing, so there is no confidence to estimate.
 *   - a visible card  -> present: true,  confidence: 1.0, confident: true
 *   - no card         -> present: false, confidence: 0,   confident: false
 */

import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import type { AdapterReading, SiteAdapter } from "../types";

function readCardAttribute(element: Element): string | null {
  const value = (element as HTMLElement).dataset.card;
  return value && value.length > 0 ? value : null;
}

export class CasinoPracticeAdapter implements SiteAdapter {
  readonly siteId = "casino-practice-demo";

  matches(location: Pick<Location, "hostname" | "pathname">): boolean {
    const isLocalHost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    return isLocalHost && location.pathname.includes("/casino-practice/");
  }

  start(): void {
    // No observers to attach - the content script polls read() on an
    // interval (see content/runSiteAdapter.ts).
  }

  stop(): void {}

  read(): AdapterReading {
    const seen = {} as Record<CardSlot, string | null>;
    const reads = {} as Record<CardSlot, CardRead>;

    for (const slot of CARD_SLOTS) {
      const element = document.querySelector(`[data-slot="${slot}"]`);
      const card = element ? readCardAttribute(element) : null;
      seen[slot] = card;
      reads[slot] = card
        ? { present: true, card, confidence: 1.0, confident: true }
        : { present: false, card: null, confidence: 0, confident: false };
    }

    return { seen, reads };
  }
}
