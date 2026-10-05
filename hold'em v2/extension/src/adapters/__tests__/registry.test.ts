import { describe, expect, it } from "vitest";
import { DEFAULT_ADAPTERS, selectAdapter } from "../registry";
import { DemoAdapter } from "../demo/demoAdapter";
import { CasinoPracticeAdapter } from "../casinoPractice/casinoPracticeAdapter";
import type { AdapterReading, SiteAdapter } from "../types";
import type { CardSlot } from "../../core/types";
import { CARD_SLOTS } from "../../core/state";

/**
 * A second, adapter-agnostic test double - proves selectAdapter() is
 * genuinely generic (works with any SiteAdapter), not just DemoAdapter.
 * Matches a fictional "other site" that will never be a real target.
 */
class OtherSiteAdapter implements SiteAdapter {
  readonly siteId = "other-site-test-double";

  matches(location: Pick<Location, "hostname" | "pathname">): boolean {
    return location.hostname === "other-site.example";
  }

  start(): void {}
  stop(): void {}

  read(): AdapterReading {
    const seen = {} as Record<CardSlot, string | null>;
    const reads = {} as Record<CardSlot, AdapterReading["reads"][CardSlot]>;
    for (const slot of CARD_SLOTS) {
      seen[slot] = null;
      reads[slot] = { present: false, card: null, confidence: 0, confident: false };
    }
    return { seen, reads };
  }
}

describe("selectAdapter", () => {
  it("selects the existing DemoAdapter for a demo page location", () => {
    const selected = selectAdapter({ hostname: "localhost", pathname: "/demo/index.html" }, DEFAULT_ADAPTERS);
    expect(selected).toBeInstanceOf(DemoAdapter);
  });

  it("selects a second, unrelated test-only adapter for its own location - proving generic selection", () => {
    const demo = new DemoAdapter();
    const other = new OtherSiteAdapter();
    const adapters = [demo, other];

    const selected = selectAdapter({ hostname: "other-site.example", pathname: "/table" }, adapters);
    expect(selected).toBe(other);
    expect(selected).not.toBe(demo);
  });

  it("returns null when no registered adapter matches", () => {
    const selected = selectAdapter({ hostname: "example.com", pathname: "/" }, DEFAULT_ADAPTERS);
    expect(selected).toBeNull();
  });

  it("selects the CasinoPracticeAdapter for the casino-practice page location, distinct from the demo page", () => {
    const selected = selectAdapter(
      { hostname: "localhost", pathname: "/casino-practice/index.html" },
      DEFAULT_ADAPTERS,
    );
    expect(selected).toBeInstanceOf(CasinoPracticeAdapter);
    expect(selected).not.toBeInstanceOf(DemoAdapter);
  });

  it("returns the first matching adapter when more than one could match, in registration order", () => {
    const first = new OtherSiteAdapter();
    const second: SiteAdapter = {
      siteId: "second-match",
      matches: () => true, // would match anything, but comes second
      start: () => {},
      stop: () => {},
      read: first.read.bind(first),
    };

    const selected = selectAdapter({ hostname: "other-site.example", pathname: "/" }, [first, second]);
    expect(selected).toBe(first);
  });

  it("DEFAULT_ADAPTERS contains exactly the DemoAdapter and the CasinoPracticeAdapter", () => {
    expect(DEFAULT_ADAPTERS).toHaveLength(2);
    expect(DEFAULT_ADAPTERS[0]).toBeInstanceOf(DemoAdapter);
    expect(DEFAULT_ADAPTERS[1]).toBeInstanceOf(CasinoPracticeAdapter);
  });
});
