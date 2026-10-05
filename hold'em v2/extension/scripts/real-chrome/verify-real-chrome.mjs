// TEST TOOLING - not part of the extension, not built, not shipped (scripts/package-release.mjs copies
// only serve-practice-pages.mjs). READ-ONLY: it never bets, never clicks inside a game, never fills a
// form. It only (a) opens LOCAL test pages in a throwaway Chrome profile, (b) presses the extension's own
// "capture-one-frame" shortcut, which takes one screenshot and runs card recognition, and (c) reads the
// result back. The practice page's own "deal" buttons are clicked on OUR local practice page, to put
// cards on the table - that page is a local stand-in with no game behind it.
//
// What it verifies, in REAL Chrome with the BUILT dist/ loaded (chrome.tabs.captureVisibleTab, the
// real service worker, real OpenCV):
//   live-like  http://127.0.0.1:4174/casino-practice/live-like/?spacing=74
//              -> recognition profile "stackedIndex", 9/9 regions, 9/9 confident AND correct,
//                 zero confident-wrong, tracker WAITING>COMPLETE, one submission, no resubmission
//   practice   http://127.0.0.1:4173/casino-practice/   (all five deal stages)
//              -> recognition profile "text", 9/9 confident and correct, same tracker behaviour
//
// What it does NOT show: compatibility with any real external card artwork. The fixture is ours.
//
// Requirements: Windows (it presses a real key chord), Google Chrome, and a current build in dist/ -
// use `npm run build:practice-local` (the practice-local build records to a local in-memory API; a
// production build would also work for the capture but is not what this is for). Run:
//
//   npm run verify:real-chrome            (or: node scripts/real-chrome/verify-real-chrome.mjs [--json out.json])
//
// Env: CHROME_PATH to override the Chrome location. Exits 0 only if every check passes.
//
// How it drives Chrome: Chrome 137+ ignores --load-extension in branded builds, so a throwaway profile is
// launched with --remote-debugging-pipe --enable-unsafe-extension-debugging and the unpacked dist/ is
// loaded with the DevTools command Extensions.loadUnpacked. The user's own Chrome profile is never used.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const dist = join(root, "dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LIVE_LIKE = "http://127.0.0.1:4174/casino-practice/live-like/?spacing=74";
const PRACTICE = "http://127.0.0.1:4173/casino-practice/";
// The hand both pages deal ("dealerWins"): the expected card in every slot.
const TRUTH = {
  dealer_1: "8D", dealer_2: "QD", flop_1: "2D", flop_2: "QH", flop_3: "3D", turn: "3H", river: "6S", player_1: "8S", player_2: "9C",
};
const SLOTS = Object.keys(TRUTH);
const DEAL_PRACTICE_HAND = `(async () => {
  document.querySelector('[data-hand=dealerWins]').click();
  for (const a of ['player', 'flop', 'turn', 'river', 'complete']) {
    document.querySelector('[data-action=' + a + ']').click();
    await new Promise((r) => setTimeout(r, 300));
  }
})()`;

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures.push(what);
};

// ---- guards -----------------------------------------------------------------------------------------
function assertLocal(url) {
  const u = new URL(url);
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error(`refusing non-local URL: ${url}`);
}
[LIVE_LIKE, PRACTICE].forEach(assertLocal);

if (process.platform !== "win32") {
  console.error("verify-real-chrome presses a real key chord through Windows APIs; it only runs on Windows. Skipped.");
  process.exit(2);
}
if (!existsSync(join(dist, "manifest.json")) || !existsSync(join(dist, "background", "serviceWorker.js"))) {
  console.error('dist/ is missing - run "npm run build:practice-local" first.');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
const shortcut = manifest.commands?.["capture-one-frame"]?.suggested_key?.default;
if (shortcut !== "Alt+Shift+K") {
  console.error(`dist manifest's capture-one-frame shortcut is ${shortcut}, this script presses Alt+Shift+K.`);
  process.exit(1);
}
const chromePath = [process.env.CHROME_PATH, "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"].find((p) => p && existsSync(p));
if (!chromePath) {
  console.error("Google Chrome not found; set CHROME_PATH.");
  process.exit(1);
}

// ---- local servers (started only if not already listening) -------------------------------------------
const started = [];
function portOpen(port) {
  return new Promise((resolve) => {
    const s = createServer().once("error", () => resolve(true)).once("listening", () => s.close(() => resolve(false)));
    s.listen(port, "127.0.0.1");
  });
}
async function ensureServer(port, script, args = []) {
  if (await portOpen(port)) return false;
  const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: "ignore", env: { ...process.env, PORT: String(port) } });
  started.push(child);
  for (let i = 0; i < 30 && !(await portOpen(port)); i++) await sleep(200);
  return true;
}

// ---- Chrome over a DevTools pipe ------------------------------------------------------------------------
function launchChrome(profileDir) {
  const chrome = spawn(
    chromePath,
    [`--user-data-dir=${profileDir}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--window-size=1400,950", "--window-position=20,20", "about:blank"],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const toChrome = chrome.stdio[3];
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  let buf = "";
  chrome.stdio[4].on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else listeners.forEach((l) => l(msg));
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  return { chrome, send, on: (l) => listeners.push(l) };
}

/** One page, N captures. Returns the per-capture results the service worker broadcast. */
async function captureSeries({ name, url, pre, captures }) {
  const profileDir = mkdtempSync(join(tmpdir(), "holdem-real-chrome-"));
  const h = launchChrome(profileDir);
  try {
    await sleep(2500);
    const { id: extId } = await h.send("Extensions.loadUnpacked", { path: dist });
    const swLogs = [];
    h.on(async (m) => {
      if (m.method === "Target.attachedToTarget" && m.params.targetInfo.type === "service_worker" && m.params.targetInfo.url.includes(extId)) {
        await h.send("Runtime.enable", {}, m.params.sessionId).catch(() => {});
        await h.send("Runtime.runIfWaitingForDebugger", {}, m.params.sessionId).catch(() => {});
      }
      if (m.method === "Runtime.consoleAPICalled" && m.sessionId) {
        swLogs.push(m.params.args.map((a) => (a.value !== undefined ? String(a.value) : a.description ?? a.type)).join(" "));
      }
    });
    await h.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

    assertLocal(url);
    const { targetId: pageTarget } = await h.send("Target.createTarget", { url });
    const { sessionId: page } = await h.send("Target.attachToTarget", { targetId: pageTarget, flatten: true });
    await h.send("Runtime.enable", {}, page);
    await sleep(4000);
    if (pre) {
      await h.send("Runtime.evaluate", { expression: pre, awaitPromise: true }, page);
      await sleep(1500);
    }
    const pageInfo = (await h.send("Runtime.evaluate", { expression: "({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})", returnByValue: true }, page)).result.value;

    // An extension page, used only to ask the service worker for its latest capture result.
    const { targetId: panelTarget } = await h.send("Target.createTarget", { url: `chrome-extension://${extId}/src/sidepanel/index.html` });
    const { sessionId: panel } = await h.send("Target.attachToTarget", { targetId: panelTarget, flatten: true });
    await h.send("Runtime.enable", {}, panel);
    await sleep(1500);

    const results = [];
    for (let i = 1; i <= captures; i++) {
      await h.send("Target.activateTarget", { targetId: pageTarget });
      await sleep(1200);
      const before = swLogs.length;
      const key = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "send-capture-hotkey.ps1"), "-ProcId", String(h.chrome.pid)], { encoding: "utf8" });
      if (key.status !== 0) throw new Error(`could not press the capture shortcut: ${key.stdout.trim()} ${key.stderr.trim()}`);
      for (let t = 0; t < 60; t++) {
        await sleep(500);
        if (swLogs.slice(before).some((l) => l.startsWith("[VP-session]") || l.includes("[VP-capture] error"))) break;
      }
      await sleep(800);
      const response = (await h.send("Runtime.evaluate", { expression: "new Promise((r) => chrome.runtime.sendMessage({ type: 'REQUEST_VISUAL_CAPTURE_RESULT' }, r))", returnByValue: true, awaitPromise: true }, panel)).result.value;
      results.push(response);
      await sleep(2500);
    }
    return { name, url, pageInfo, results };
  } finally {
    spawnSync("taskkill", ["/PID", String(h.chrome.pid), "/T", "/F"], { stdio: "ignore" });
    await sleep(1000);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* a still-closing Chrome may hold a file; the OS temp dir is cleaned eventually */ }
  }
}

function checkRun(run, expectedProfile) {
  const label = run.name;
  console.log(`\n=== ${label}: ${run.url}  (viewport ${run.pageInfo.w}x${run.pageInfo.h}, DPR ${run.pageInfo.dpr}) ===`);
  const [first, second, third] = run.results;
  check(run.results.every((r) => r && r.ok), `${label}: every capture returned ok`);
  const x = first?.result;
  if (!x) return null;
  const d = x.diagnostics;
  check(d.recognitionProfile === expectedProfile, `${label}: recognition profile is "${expectedProfile}" (got "${d.recognitionProfile}")`);
  check(d.layoutFound && d.slotsFound.length === 9 && d.plausible, `${label}: 9/9 card regions found and plausible (found ${d.slotsFound.length})`);
  const reads = x.reading.reads;
  check(SLOTS.every((s) => reads[s].present), `${label}: a recognition attempt on 9/9 slots`);
  const rows = SLOTS.map((s) => ({ slot: s, truth: TRUTH[s], card: reads[s].card, confidence: reads[s].confidence, rankMargin: reads[s].rankMargin ?? null, suitMargin: reads[s].suitMargin ?? null, confident: reads[s].confident }));
  for (const r of rows) console.log(`      ${r.slot.padEnd(9)} truth ${r.truth.padEnd(3)} read ${String(r.card).padEnd(4)} conf ${r.confidence.toFixed(3)}  rank margin ${r.rankMargin?.toFixed(3) ?? "-"}  suit margin ${r.suitMargin?.toFixed(3) ?? "-"}  confident ${r.confident}`);
  check(rows.every((r) => !(r.confident && r.card !== r.truth)), `${label}: zero confident-wrong`);
  check(rows.every((r) => r.confident && r.card === r.truth), `${label}: 9/9 confident and correct`);
  const v1 = x.visualSession;
  check(v1.phaseBefore === "WAITING" && v1.phaseAfter === "COMPLETE", `${label}: tracker ${v1.phaseBefore} > ${v1.phaseAfter} on the first capture`);
  const v2 = second?.result?.visualSession;
  const v3 = third?.result?.visualSession;
  check(v2 && v2.submitCount === 1 && v2.lastHand.status === "pending", `${label}: one submission on the second frame (submits ${v2?.submitCount}, ${v2?.lastHand?.status})`);
  check(v3 && v3.submitCount === 1 && v3.submitsThisFrame === 0 && v3.lastHand.status === "saved" && v3.duplicate === false, `${label}: no resubmission on the third frame (submits ${v3?.submitCount}, ${v3?.lastHand?.status})`);
  return { profile: d.recognitionProfile, regions: d.slotsFound.length, reads: rows, tracker: [v1, v2, v3].map((v) => v && { phase: `${v.phaseBefore}>${v.phaseAfter}`, submits: v.submitCount, submitsThisFrame: v.submitsThisFrame, lastHand: v.lastHand.status, duplicate: v.duplicate }) };
}

(async () => {
  const report = {};
  try {
    await ensureServer(4174, join(root, "test-fixtures", "live-like", "serve.mjs"));
    await ensureServer(4173, join(root, "scripts", "serve-practice-pages.mjs"));
    report.liveLike = checkRun(await captureSeries({ name: "live-like 74px", url: LIVE_LIKE, captures: 3 }), "stackedIndex");
    report.practice = checkRun(await captureSeries({ name: "practice page", url: PRACTICE, pre: DEAL_PRACTICE_HAND, captures: 3 }), "text");
  } catch (error) {
    check(false, `harness error: ${error.message}`);
  } finally {
    started.forEach((c) => c.kill());
  }
  const jsonAt = process.argv.indexOf("--json");
  if (jsonAt > 0) writeFileSync(process.argv[jsonAt + 1], JSON.stringify({ chrome: chromePath, failures, report }, null, 1));
  console.log(failures.length === 0 ? "\nALL REAL-CHROME CHECKS PASSED" : `\n${failures.length} REAL-CHROME CHECK(S) FAILED`);
  process.exit(failures.length === 0 ? 0 : 1);
})();
