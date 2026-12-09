/**
 * SiteAdapter for the local controlled/demo practice page (extension/demo/).
 *
 * DOM CONTRACT this adapter depends on (see demo/demo.ts, which owns it):
 *   - One element per card slot, found via `[data-slot="<slot>"]`.
 *   - That element's `data-card` attribute holds the card string ("8D",
 *     "10H", ...) when a card is showing, and is ABSENT (or empty) when the
 *     slot is empty.
 * Nothing else about the page's markup, styling, or layout is read - this
 * is the whole of what makes this an "adapter" rather than the tracker core
 * reaching directly into the page.
 *
 * Recognition is ground truth here (Phase 7 requirement): the page simply
 * states what card is showing, so there is no confidence to estimate.
 *   - a visible card  -> present: true,  confidence: 1.0, confident: true
 *   - no card         -> present: false, confidence: 0,   confident: false
 * rankMargin/suitMargin are omitted entirely - they are meaningful only for
 * a margin-scoring recognizer (see core/cards.ts's CardRead contract from
 * Phase 5), which this adapter is not.
 */

import type { CardRead, CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";
import type { AdapterReading, SiteAdapter } from "../types";

function readCardAttribute(element: Element): string | null {
  const value = (element as HTMLElement).dataset.card;
  return value && value.length > 0 ? value : null;
}

export class DemoAdapter implements SiteAdapter {
  readonly siteId = "local-demo";

  matches(location: Pick<Location, "hostname" | "pathname">): boolean {
    const isLocalHost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    return isLocalHost && location.pathname.includes("/demo/");
  }

  start(): void {
    // No observers to attach - the content script polls read() on an
    // interval (see content/demoContent.ts). A future adapter for a page
    // that needs a MutationObserver would attach it here.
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
