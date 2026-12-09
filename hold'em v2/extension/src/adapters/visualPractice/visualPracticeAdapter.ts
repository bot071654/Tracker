/**
 * The "thin Chrome capture edge" for the visual-recognition pipeline (Phase
 * 24, first slice): chrome.tabs.captureVisibleTab() -> decode to pixels ->
 * detectCardRegions() (tableLayout.ts, pure and unit-verified - see
 * scripts/verify-table-layout.cjs) -> the {seen, reads} contract.
 *
 * Deliberately NOT a SiteAdapter (adapters/types.ts): that interface's
 * read() is synchronous, matching the existing ground-truth adapters'
 * instant DOM read. A capture-based adapter is inherently asynchronous
 * (captureVisibleTab, image decode, and OpenCV's own load are all
 * Promise/callback-based) - a real architectural mismatch, not one this
 * phase forces a fix for. So this stands alone: not registered in
 * adapters/registry.ts's DEFAULT_ADAPTERS, not polled by
 * content/runSiteAdapter.ts. It is invoked only via the manual debug
 * trigger (background/serviceWorker.ts's CAPTURE_VISUAL_PRACTICE handler +
 * the side panel's debug button) for the real-Chrome verification step.
 * Wiring it into the regular tracking pipeline is a later phase, once
 * rank/suit recognition exists - an adapter that can only report "a card is
 * here, don't know which one" isn't useful to CardMemory yet.
 *
 * Region detection (tableLayout.ts) finds WHERE a card is; rank/suit
 * recognition (cardRecognition.ts, templates built by cardTemplates.ts) then
 * reads WHICH card it is from that region's own cropped pixels - a second,
 * equally isolated stage layered on top, not a change to detection itself.
 * WHICH recogniser reads the crops is an explicit "recognition profile"
 * (recognitionProfiles.ts): "text" (cardRecognition.ts, the default) or
 * "stackedIndex" (stackedIndexRecognition.ts, for the live-like fixture's pip
 * art). captureAndDetect() picks it from the captured tab's URL via that
 * module's table - the recognisers never see a URL - and there is no fallback
 * from one profile to the other.
 * A slot with no detected region still reports card: null, confidence: 0,
 * confident: false; a slot WITH a region gets a real recognition attempt,
 * which may itself still land on card: null if the crop wasn't readable
 * (see cardRecognition.ts's module docstring - it never invents a card).
 *
 * CRITICAL, NON-OBVIOUS CONSTRAINT #1 - read before touching this file:
 * `await` on anything causally downstream of @techstark/opencv-js's load
 * NEVER resumes in this codebase's environment. Root-caused during Phase
 * 24 (see scripts/verify-table-layout.cjs's docstring for the full
 * writeup): reproduced identically for the raw thenable, for a
 * `new Promise` wrapper around it, and even for a fully independent
 * Promise resolved as a side effect from inside its own working `.then()`
 * callback - `await` specifically never resumes, while plain `.then()`
 * callbacks and ordinary setTimeout-style continuations fire reliably,
 * indefinitely, no matter how deep the chain. The real-browser harness
 * attempt during this same investigation showed the identical symptom
 * (main-thread eval never resuming after an `await`), so this is treated
 * as a real constraint in the shipped extension too, not just in Node
 * test scripts. Unrelated code elsewhere (ApiClient, chrome.tabs.query,
 * etc.) is unaffected - the issue is scoped to code causally downstream of
 * this one load. Consequence: EVERYTHING in this file that touches `cv` or
 * this module's exports uses plain callback / `.then()` style. Never
 * `async`/`await` here, and callers of captureAndDetect() must consume its
 * result via `.then()`/callback too, not `await`.
 *
 * CRITICAL, NON-OBVIOUS CONSTRAINT #2 (found investigating "clicking the
 * toolbar icon does nothing at all"): this file's vendored OpenCV build is
 * ~10.9MB. A STATIC top-level `import cv from ".../opencv.js"` here means
 * ALL of that file's synchronous parse/eval must complete before ANY of
 * serviceWorker.ts's own top-level code runs - ES modules evaluate their
 * imports before the importing module's own body (confirmed by checking
 * the actual built bundle: chrome.action.onClicked.addListener ended up at
 * byte 10,912,407 of a 10,914,105-byte file - the literal last 0.02%).
 * MV3 requires every addListener call to run in the service worker's FIRST
 * synchronous execution pass, or Chrome silently drops whatever event woke
 * it (confirmed via https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers
 * and corroborating community writeups - not a documented hard timeout,
 * but a well-established, reproduced failure mode). That is why the
 * toolbar-icon click produced no logs at all: onClicked's listener wasn't
 * registered yet by the time Chrome tried to dispatch to it.
 *
 * The first fix attempt - a LAZY dynamic `import()` inside withCv(),
 * triggered on first use instead of at module top level - does NOT work:
 * confirmed empirically (a minimal standalone test extension, not just
 * Chrome's own docs) that dynamic import() is unconditionally REJECTED in
 * every ServiceWorkerGlobalScope: "import() is disallowed on
 * ServiceWorkerGlobalScope by the HTML specification." This is a
 * spec-level restriction on ALL service workers (not extension- or
 * MV3-specific), so no amount of restructuring the import call itself can
 * work around it.
 *
 * THE ACTUAL FIX: the service worker is now a CLASSIC script (manifest.json
 * no longer sets "type": "module" - see vite.background.config.ts's
 * docstring), and OpenCV.js is loaded via `importScripts()` - synchronous,
 * and (confirmed empirically, same standalone test) safe to call lazily
 * from inside an event handler rather than at top level, unlike dynamic
 * import(). vendor/opencv-js-mv3/opencv.js's own UMD wrapper, when loaded
 * this way (`typeof importScripts === 'function'` branch), assigns
 * `self.cv = <the ready thenable>` - exactly the CJS/browser-global
 * behavior this file already expected, just reached via a different
 * loading mechanism. See scripts/copy-opencv.mjs for how the raw file gets
 * to dist/background/opencv.js (deliberately NOT bundled by Vite).
 */

import { CARD_SLOTS } from "../../core/state";
import type { CardRead, CardSlot } from "../../core/types";
import type { AdapterReading } from "../types";
import { detectCardRegions, looksPlausible, type CardRegion, type OpenCvModule, type RawImageData } from "./tableLayout";
import type { RawCrop } from "./cardRecognition";
import { buildCardTemplates } from "./cardTemplates";
import { buildStackedIndexTemplates } from "./stackedIndexTemplates";
import {
  profileForEnvironment,
  recognizeWithProfile,
  type ProfileTemplateSource,
  type RecognitionProfile,
} from "./recognitionProfiles";
import { buildFrameDiagnostic, type FrameDiagnostic, type SlotObservation } from "./frameDiagnostic";
import { VIEWPORT_METRICS_REQUEST, isViewportMetrics, type ViewportMetrics } from "./viewportMetrics";

// Not in the default "DOM" lib (it's a WorkerGlobalScope global, and this
// codebase's tsconfig doesn't include "WebWorker" - adding it project-wide
// risks conflicting with DOM types the rest of the codebase relies on, so
// it's declared locally here instead, scoped to the one file that needs it).
declare function importScripts(...urls: string[]): void;

export const CASINO_PRACTICE_PATH = "/casino-practice/";

// Practice-page cards render at 44x60 CSS px - already small, so the
// Python-derived 0.5 detect-scale (tuned for large mss desktop captures)
// would shrink them below MIN_CARD_WIDTH/HEIGHT and find nothing. See
// tableLayout.ts's own constants and scripts/verify-table-layout.cjs.
const DETECT_OPTIONS = { scale: 1 } as const;

let cachedCv: OpenCvModule | null = null;
let pendingCvCallbacks: Array<(cv: OpenCvModule) => void> = [];
let cvLoadStarted = false;

// Vendored, NOT the @techstark/opencv-js npm package - see
// vendor/opencv-js-mv3/README.md. The stock package's generated runtime uses
// new Function()/eval() (standard Emscripten DYNAMIC_EXECUTION codegen),
// which MV3's service-worker CSP hard-forbids with no manifest override,
// producing "Service worker registration failed. Status code: 15" - this is
// a from-source rebuild (official OpenCV 4.10.0 + Emscripten 3.1.61 +
// -s DYNAMIC_EXECUTION=0) that verifiably contains zero eval/new Function
// calls anywhere in the file, while exposing the identical API surface
// (same default build config, same module whitelist - see the README for
// the full verification record).
//
// EAGER on purpose now - MUST run unconditionally at the service worker's
// own top level, AFTER every addListener() call (see serviceWorker.ts's
// call site). This reverses two earlier, now-superseded assumptions in this
// file's history, both corrected by direct empirical testing (a throwaway
// standalone test extension, not just docs/guesswork):
//
// 1. It is NOT safe to call this "lazily", from inside any event listener
//    (chrome.action.onClicked, alarms, messages, whatever) - not even as
//    that listener's literal first, zero-await, fully synchronous
//    statement. importScripts() of a script not already loaded during this
//    worker's OWN installation is unconditionally rejected once
//    installation ends, with the exact error "importScripts() of new
//    scripts after service worker installation is not allowed" - a real
//    Service Worker spec restriction this session finally got Chrome to
//    state explicitly, confirmed 100% reproducible regardless of file size,
//    content, or how synchronous the calling code is. Only a call during
//    the worker's initial top-level script evaluation ever succeeds.
// 2. Putting it at top level does NOT reintroduce the original "toolbar
//    click produced no logs at all" bug (CONSTRAINT #2), AS LONG AS every
//    addListener() call textually precedes it. A *static* top-level ES
//    `import` can't be placed this way - imports always evaluate before the
//    importing module's own body, per spec, which is what caused that bug
//    originally. A plain function call has no such ordering constraint:
//    each addListener() call takes effect the instant it runs, so an event
//    arriving during this call's ~50-400ms of synchronous parse/execute
//    work is queued by Chrome and delivered once the pass ends, not
//    dropped - confirmed by forcing a click during/immediately after this
//    exact ordering and observing it still reach the listener, with `cv`
//    already cached by click time.
//
// withCv()'s cachedCv/pendingCvCallbacks queueing (below) is still needed
// and still correct: a capture can still arrive before this eager load
// finishes, and withCv() queues it exactly as before.
export function ensureCvLoadStarted(): void {
  if (cvLoadStarted) return;
  cvLoadStarted = true;
  console.log("[VP-load] starting eager top-level OpenCV.js importScripts()");
  try {
    importScripts(chrome.runtime.getURL("background/opencv.js"));
  } catch (error) {
    console.error("[VP-cv-rejected] importScripts(opencv.js) THREW", error);
    return;
  }
  // The vendored file's UMD wrapper, loaded this way (typeof importScripts
  // === 'function' branch, `this` at its top level === self in a classic
  // script), assigns self.cv = <the ready thenable> - see the module
  // docstring's CONSTRAINT #2.
  const cvReadyThenable = (self as unknown as { cv?: PromiseLike<OpenCvModule> }).cv;
  if (!cvReadyThenable) {
    console.error("[VP-cv-rejected] importScripts(opencv.js) completed but self.cv was never set");
    return;
  }
  // This .then() MUST have an onRejected handler - if the cv load ever
  // rejected, or simply never settled, cachedCv would stay null forever
  // and every withCv() call would queue into pendingCvCallbacks with
  // nothing left to ever drain it, silently. That was a real,
  // previously-hit bug, not a hypothetical - keep this handler.
  cvReadyThenable.then(
    (cv: OpenCvModule) => {
      console.log("[VP-cv-ready] cv load resolved", { hasMatFromImageData: typeof cv?.matFromImageData });
      cachedCv = cv;
      const callbacks = pendingCvCallbacks;
      pendingCvCallbacks = [];
      console.log(`[VP-cv-ready] draining ${callbacks.length} queued withCv() callback(s)`);
      for (const callback of callbacks) callback(cv);
    },
    (error) => {
      console.error(
        "[VP-cv-rejected] cv load REJECTED - every pending/future withCv() call will hang forever",
        error,
      );
    },
  );
}

function withCv(callback: (cv: OpenCvModule) => void): void {
  ensureCvLoadStarted();
  if (cachedCv) {
    console.log("[VP-9] OpenCV processing started (cv already cached)");
    callback(cachedCv);
  } else {
    console.log("[VP-withCv] cv not ready yet, queueing callback (pending count will be logged on drain)");
    pendingCvCallbacks.push((cv) => {
      console.log("[VP-9] OpenCV processing started (cv was queued, now draining)");
      callback(cv);
    });
  }
}

export interface CaptureDiagnostics {
  layoutFound: boolean;
  slotsFound: CardSlot[];
  plausible: boolean;
  imageWidth: number;
  imageHeight: number;
  /** Which recogniser read this frame's cards (recognitionProfiles.ts). Optional so older results stay valid. */
  recognitionProfile?: RecognitionProfile;
}

export interface CaptureResult {
  reading: AdapterReading;
  diagnostics: CaptureDiagnostics;
  /**
   * Read-only description of this one frame: viewport/DPR/image size, every
   * slot's region, crop and rank/suit ROIs, and the DOM-to-image coordinate
   * check (see frameDiagnostic.ts). Optional so a CaptureResult built without
   * one (older callers, tests) remains valid.
   */
  frame?: FrameDiagnostic;
}

/** What the capture path learned about the page and tab around the moment of capture. */
interface FrameContext {
  metrics: ViewportMetrics | null;
  tab: { width?: number; height?: number } | null;
  /** Chosen by the caller from the page it captured; the recognisers themselves never see a URL. Default: "text". */
  profile?: RecognitionProfile;
}

/** Each profile's templates, built lazily and cached by their own builders: only the profile in use ever builds. */
const TEMPLATE_SOURCE: ProfileTemplateSource = { text: buildCardTemplates, stackedIndex: buildStackedIndexTemplates };

/** Crops a CardRegion out of a decoded capture into a tightly-packed RGBA buffer, clamped to the image bounds. */
function cropRegion(image: RawImageData, region: CardRegion): RawCrop {
  const left = Math.max(0, Math.round(region.left));
  const top = Math.max(0, Math.round(region.top));
  const width = Math.max(1, Math.min(image.width - left, Math.round(region.width)));
  const height = Math.max(1, Math.min(image.height - top, Math.round(region.height)));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcStart = ((top + y) * image.width + left) * 4;
    data.set(image.data.subarray(srcStart, srcStart + width * 4), y * width * 4);
  }
  return { data, width, height };
}

/** Exported for tests, which pass their own `source` (Canvas template builders need a browser). */
export function layoutToReading(
  layout: ReturnType<typeof detectCardRegions>,
  image: RawImageData,
  context: FrameContext,
  source: ProfileTemplateSource = TEMPLATE_SOURCE,
): CaptureResult {
  const seen = {} as Record<CardSlot, string | null>;
  const reads = {} as Record<CardSlot, CardRead>;
  const slotsFound: CardSlot[] = [];
  const observations: SlotObservation[] = [];
  const profile = context.profile ?? "text";

  for (const slot of CARD_SLOTS) {
    const region = layout?.regions[slot];
    const present = Boolean(region);
    if (present) slotsFound.push(slot);

    if (!region) {
      seen[slot] = null;
      reads[slot] = { present: false, card: null, confidence: 0, confident: false };
      observations.push({ slot, region: null, crop: null, result: null });
      continue;
    }

    const crop = cropRegion(image, region);
    const result = recognizeWithProfile(profile, crop, source);
    observations.push({ slot, region, crop: { width: crop.width, height: crop.height }, result });
    seen[slot] = result.card;
    reads[slot] = {
      present: result.present,
      card: result.card,
      confidence: result.confidence,
      confident: result.confident,
      rankMargin: result.rankMargin,
      suitMargin: result.suitMargin,
    };
  }

  return {
    reading: { seen, reads },
    diagnostics: {
      layoutFound: layout !== null,
      slotsFound,
      plausible: looksPlausible(layout),
      imageWidth: image.width,
      imageHeight: image.height,
      recognitionProfile: profile,
    },
    frame: buildFrameDiagnostic({
      image: { width: image.width, height: image.height },
      metrics: context.metrics,
      tab: context.tab,
      slots: observations,
    }),
  };
}

/**
 * Asks the content script on `tabId` for the page's viewport size,
 * devicePixelRatio and slot rectangles. Callback-style (see this module's
 * no-await constraint). Any failure - no content script on this page, the
 * page not answering, a malformed reply - yields null: the diagnostic then
 * simply reports "metrics unavailable" and the screenshot pipeline carries on.
 */
function requestViewportMetrics(tabId: number, done: (metrics: ViewportMetrics | null) => void): void {
  try {
    chrome.tabs.sendMessage(tabId, { type: VIEWPORT_METRICS_REQUEST }, (response: unknown) => {
      if (chrome.runtime.lastError) {
        console.log("[VP-metrics] no viewport metrics from the page:", chrome.runtime.lastError.message);
        done(null);
        return;
      }
      done(isViewportMetrics(response) ? response : null);
    });
  } catch (error) {
    console.log("[VP-metrics] sendMessage threw", error);
    done(null);
  }
}

/** Decodes a captureVisibleTab() data URL to raw pixels, callback-style (see module docstring - no await). */
function decodeDataUrl(dataUrl: string, onDone: (image: RawImageData) => void, onError: (error: unknown) => void): void {
  console.log(`[VP-6] image decode started, dataUrl length=${dataUrl.length}`);
  fetch(dataUrl)
    .then((response) => response.blob())
    .then((blob) => {
      console.log(`[VP-6b] blob obtained, size=${blob.size} bytes, type=${blob.type}`);
      return createImageBitmap(blob);
    })
    .then((bitmap) => {
      console.log(`[VP-6c] createImageBitmap resolved, ${bitmap.width}x${bitmap.height}`);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
      ctx.drawImage(bitmap, 0, 0);
      const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      bitmap.close();
      console.log(`[VP-7] image decode completed, ${imageData.width}x${imageData.height}`);
      onDone({ data: imageData.data, width: imageData.width, height: imageData.height });
    })
    .catch((error) => {
      console.error("[VP-6-error] image decode FAILED", error);
      onError(error);
    });
}

/**
 * Captures the given tab (which must already be the practice page, and
 * must already be the active/visible tab of its window - captureVisibleTab
 * only ever captures whichever tab is currently on screen), runs
 * region-detection, and delivers the result via callback. Does NOT check
 * CASINO_PRACTICE_PATH itself - the caller (the debug message handler)
 * verifies the tab's URL first, matching the "keep IO/chrome.* at the edge"
 * split the rest of this codebase uses.
 */
export function captureAndDetect(
  tabId: number,
  onDone: (result: CaptureResult) => void,
  onError: (error: unknown) => void,
): void {
  console.log(`[VP-captureAndDetect] called for tabId=${tabId}`);
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab || tab.windowId === undefined) {
      console.error("[VP-error] chrome.tabs.get failed", chrome.runtime.lastError, tab);
      onError(chrome.runtime.lastError ?? new Error("Tab not found"));
      return;
    }
    const windowId = tab.windowId;
    const tabSize = { width: tab.width, height: tab.height };
    // An explicit, table-driven choice (recognitionProfiles.ts); an unknown page is "text". No fallback between profiles.
    const profile = profileForEnvironment(tab.url);
    // Asked for immediately BEFORE the capture, not after: a reply taken
    // later could describe a different viewport than the frame (the same
    // ordering lesson as the earlier geometry-before-capture fix).
    requestViewportMetrics(tabId, (metrics) => {
      console.log(`[VP-3] chrome.tabs.captureVisibleTab() about to be called, windowId=${windowId}`);
      console.log("[VP-capture] captureVisibleTab started");
      chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
        console.log("[VP-capture] captureVisibleTab completed", {
          hasLastError: Boolean(chrome.runtime.lastError),
          lastError: chrome.runtime.lastError?.message,
          hasDataUrl: Boolean(dataUrl),
        });
        console.log("[VP-4] captureVisibleTab callback returned", {
          hasLastError: Boolean(chrome.runtime.lastError),
          lastError: chrome.runtime.lastError?.message,
          hasDataUrl: Boolean(dataUrl),
        });
        if (chrome.runtime.lastError || !dataUrl) {
          console.error("[VP-error] captureVisibleTab failed", chrome.runtime.lastError);
          onError(chrome.runtime.lastError ?? new Error("captureVisibleTab returned no data"));
          return;
        }
        console.log(`[VP-5] data URL received, length=${dataUrl.length} chars`);
        decodeDataUrl(
          dataUrl,
          (image) => {
            console.log("[VP-capture] image decode completed", `${image.width}x${image.height}`);
            console.log(`[VP-8] detectCardRegions() about to be called, image=${image.width}x${image.height}`);
            withCv((cv) => {
              console.log("[VP-capture] OpenCV ready");
              try {
                const layout = detectCardRegions(cv, image, DETECT_OPTIONS);
                console.log("[VP-10] OpenCV processing completed", { found: layout?.found ?? 0 });
                onDone(layoutToReading(layout, image, { metrics, tab: tabSize, profile }));
                console.log("[VP-11] onDone called (result ready to send back)");
              } catch (error) {
                console.error("[VP-error] detectCardRegions threw", error);
                onError(error);
              }
            });
          },
          onError,
        );
      });
    });
  });
}
