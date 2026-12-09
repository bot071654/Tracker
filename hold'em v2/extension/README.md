# Hold'em Tracker - Chrome Extension

A Manifest V3 Chrome Extension that reads a poker table's card state from a
page's DOM and records completed hands to the Hold'em Tracker API. This
extension only ever reads two **local, synthetic practice pages** bundled in
this folder - it has no integration with any real casino, no betting
controls, and never clicks anything.

- [extension/demo/](demo/index.html) - the original minimal practice table.
- [extension/casino-practice/](casino-practice/index.html) - a second,
  independently-styled practice table (Casino-Hold'em-shaped layout), used to
  prove the extension's Site Adapter Registry works across more than one
  page.

Both pages use synthetic, author-controlled card data only. Neither talks to
any external site.

## For testers (Windows or macOS Chrome - no Python/PostgreSQL/Docker/npm-install needed)

You need only **Chrome** and a **Node.js install** (just to run one bundled
script - never `npm install`, never the TypeScript/Vite/React toolchain).

1. **Install Google Chrome** if you don't already have it.
2. **Get the tester package.** Whoever built it will hand you a `release/`
   folder (or a zip of one) - produced by `npm run package` (see **For
   developers** below). Unzip it if needed; you should see `dist/`,
   `scripts/`, and `README.txt` inside.
3. Open `chrome://extensions` in Chrome.
4. Turn on **Developer mode** (toggle, top right).
5. Click **Load unpacked** and select the package's `dist/` folder.
6. You should see "Hold'em Tracker (Local Demo)" appear in your extensions
   list, with no errors.
7. From the package folder, run:
   ```bash
   node scripts/serve-practice-pages.mjs
   ```
   Leave it running - it serves the two built practice pages at
   `http://127.0.0.1:4173/demo/index.html` and
   `http://127.0.0.1:4173/casino-practice/index.html`. It's a small,
   dependency-free static file server (Node built-ins only, no npm
   packages, binds to `127.0.0.1` only, makes no external network requests
   of its own) - it only ever serves those two pre-built pages and the
   assets they load, nothing else from the package.
8. Open one of those two URLs in a Chrome tab.
9. Click the extension's icon in Chrome's toolbar to open the **side panel**.
10. Confirm the side panel shows:
    - **Connection: Connected to demo page**
    - **API: Connected**
11. On the practice page, click through the deal controls (**Deal Player
    Cards → Deal Flop → Deal Turn → Deal River → Complete**) to produce one
    full hand.
12. In the side panel, confirm **Last hand: Saved (#...)**.
13. Click **New Round**, then replay the **exact same** example hand's deal
    sequence again. Confirm the side panel now shows **Last hand: Duplicate
    (already recorded)** instead of a new Saved id - this proves the
    extension's dedupe logic is working.

If step 10 shows **API: Disconnected**, see **Troubleshooting** below.

## For developers

Requires Node.js (any recent LTS) and npm. All commands run from this
`extension/` folder, on Windows or macOS - none of them are OS-specific.

```bash
npm install
npm run dev        # serves demo/ and casino-practice/ at http://localhost:5173 (dev-only, TS on the fly)
npm run typecheck  # tsc --noEmit
npm run test       # vitest run
npm run build       # production build -> dist/
npm run verify      # re-checks dist/ without rebuilding
npm run package     # build, then assemble the tester-ready release/ folder
```

`npm run dev` is the fastest loop for iterating on either practice page's
HTML/CSS/TS - open `http://localhost:5173/demo/index.html` or
`http://localhost:5173/casino-practice/index.html` directly. It's
developer-only: Vite transpiles `demo.ts`/`casino-practice.ts` on the fly,
which only Vite's dev server does - a plain browser can't run those files
as-is (they use TypeScript-only syntax).

`npm run build` produces the `dist/` folder, which now also contains the
practice pages pre-compiled to plain JS (`dist/demo/`,
`dist/casino-practice/`) alongside the extension itself
(`manifest.json`/`background/`/`content/`/`src/`/`assets/`) - see
`vite.config.ts`'s `rollupOptions.input`. It always targets the deployed
Railway API (`extension/.env.production`'s `VITE_API_BASE_URL`).

`npm run package` is what actually produces the folder testers use: it runs
`npm run build`, then copies `dist/` plus
`scripts/serve-practice-pages.mjs` plus a short tester quick-start into a
fresh `release/` folder (deleting any previous one first) - see
`scripts/package-release.mjs` for exactly what is and isn't included.
`release/` is gitignored, regenerated on every `npm run package`, and is
what you hand to a tester (as-is, or zipped).

### Running the backend locally (optional, only needed for `npm run dev`)

From the project root (not `backend/`):

```bash
python -m uvicorn backend.app.main:app --reload --port 8000
```

This reuses the project's existing `database/db.py` and root-level `.env` -
no separate setup. Testers using a built `dist/` never need this; it already
points at the deployed Railway API.

### Card recognition profiles

The visual (screenshot) path reads cards with one of two explicit recognition profiles, chosen per page
in `src/adapters/visualPractice/recognitionProfiles.ts`:

| Profile | Recogniser | Used for |
|---|---|---|
| `text` (default) | `cardRecognition.ts` | the practice page's text-style cards; any page not listed below |
| `stackedIndex` | `stackedIndexRecognition.ts` | the local live-like fixture (`/casino-practice/live-like/` on localhost / 127.0.0.1): rank above a drawn pip, mirrored second index |

There is no fallback: a page read under the wrong profile comes back unconfident, it is never quietly
re-read by the other recogniser. Only a profile registered for a local fixture is ever selected automatically;
everything else gets `text`.

**Known limitation (stackedIndex):** spades are often read correctly but refused, because a spade pip
correlates with the club template closely enough that its suit margin (~0.03-0.04) falls under the unchanged
`SUIT_MARGIN` gate (0.05). They are rejected, never misread. The gate is the safety property and has no
spade exception; improving the spade/club templates is the way to reduce it. Results on the synthetic fixture
do not show compatibility with any real external card artwork.

### Real-Chrome verification (test tooling)

`npm run build:practice-local` then `npm run verify:real-chrome` loads the built `dist/` into a **throwaway**
Chrome profile (never your own), opens the local live-like fixture (`:4174`, `?spacing=74`) and the local
practice page (`:4173`), presses the extension's own `Alt+Shift+K` capture command, and asserts the recognition
profile, 9/9 regions, 9/9 confident-and-correct reads, zero confident-wrong, and the tracker/submission
sequence. Windows only (it presses a real key chord), needs Google Chrome; exits non-zero on any failed check.

It is test tooling under `scripts/real-chrome/`, not shipped, and read-only: it refuses any non-local URL, sends
no mouse input, and the only page buttons it clicks are the *deal* buttons of our own local practice page. It
shows nothing about compatibility with real external card artwork.

## Windows vs. macOS

There is no behavioral difference between platforms for this extension -
everything here uses standard Chrome extension APIs, `fetch`, and DOM APIs,
none of which are OS-specific. The only historical platform issue
(`npm run build`'s manifest-copy step silently failing under Windows'
`cmd.exe`, because it used to shell out to Unix `cp`) is already fixed: every
build script under `scripts/` is plain Node with no shell-specific syntax,
so `npm run build` behaves identically in PowerShell, `cmd.exe`, and bash.

## Troubleshooting

**Side panel says "Waiting for demo page..." and never connects.**
Confirm the practice page tab is actually open and loaded over
`http://localhost` or `http://127.0.0.1` - not `file://` (browsers refuse to
load `type="module"` scripts over `file://`, and the pages won't run at
all) - via `node scripts/serve-practice-pages.mjs` (testers) or `npm run
dev` (developers); the extension's `host_permissions` only cover those two
hosts. Reload the practice page tab after loading or reloading the
extension itself; a content script is not injected into tabs that were
already open before the extension loaded.

**Side panel says "API: Disconnected".**
The extension can't reach the backend. For a packaged/built `dist/`, this
means the Railway API is unreachable (check your internet connection, or
that the Railway service is up). For `npm run dev`, it means nothing is
listening on `http://localhost:8000` - start the backend locally (see
above) or ignore it, since the demo/practice-page card tracking itself
still works without a reachable API.

**`node scripts/serve-practice-pages.mjs` exits immediately with an error
about a missing `dist/demo` or `dist/casino-practice`.**
The package wasn't built with the practice pages included, or you're
running the script from somewhere other than the `release/` folder (or
`extension/` source folder) that has a `dist/` next to it. Re-run `npm run
package` (developers) or get a fresh package.

**Extension icon has no colored "DEMO" badge on a practice-page tab.**
The badge only appears once the content script has actually loaded on that
tab. If you loaded or reloaded the extension while the tab was already open,
reload the tab.

**A hand shows "Last hand: Error: ..." in the side panel.**
The API submission failed (network error, or the backend was briefly
unreachable). Click the **Retry** button next to the error - the extension
keeps the last unsent hand and will not lose it or double-submit it once the
retry succeeds.

**After closing and reopening a practice-page tab, or reloading Chrome
itself, the side panel briefly shows stale or empty state.**
This is expected and self-corrects immediately: Chrome can suspend and
restart the extension's background service worker at any time (a normal
part of Manifest V3), which resets its in-memory per-tab session state. The
practice pages report ground-truth card data (no camera/recognition noise to
smooth over), so the very next reading - at most one poll interval (250ms)
after the content script announces itself - fully re-establishes the correct
phase, round, and cards. No hand data is lost, because nothing is ever
submitted until a hand reaches a stable COMPLETE state, which by definition
happens after this recovery. This is a deliberate simplicity trade-off for
the current ground-truth local practice pages, not a bug - a future adapter
built for a page with noisy/uncertain recognition would need real
persistence (e.g. `chrome.storage.session`) before this stops being
sufficient.
