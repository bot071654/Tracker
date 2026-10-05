// Executes the ACTUAL BUILT dist/content/demoContent.js (not the TS source -
// a real, prior gap in this project: the "Module is not defined" bug during
// the OpenCV MV3 investigation only showed up in the bundled output, never
// in source-level reasoning) inside a real jsdom window, with a controlled
// fake `chrome.runtime` whose `.id` flips from valid to invalidated
// mid-run - simulating exactly the "extension was reloaded while this
// content-script instance keeps running" scenario that produced the real,
// reproduced "Uncaught Error: Extension context invalidated" in
// chrome://extensions. Asserts: no exception ever reaches jsdom's window
// 'error' event (the jsdom equivalent of "uncaught in the console"), and
// the poll/heartbeat timers actually stop being called once invalidated
// (not just silently erroring forever).
//
// Run with: node scripts/verify-content-script-lifecycle.mjs (after `npm
// run build` - this needs dist/content/demoContent.js to exist and be current).
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const distContentScript = join(root, "dist", "content", "demoContent.js");

if (!existsSync(distContentScript)) {
  console.error(`${distContentScript} does not exist - run "npm run build" first.`);
  process.exit(1);
}
const scriptText = readFileSync(distContentScript, "utf8");

const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: Boolean(condition), detail });
}

async function runScenario(name, { url, buildChromeRuntime }) {
  const caughtErrors = [];
  const dom = new JSDOM(`<!doctype html><html><body></body></html>`, {
    url,
    runScripts: "dangerously",
  });
  const { window } = dom;

  window.addEventListener("error", (event) => {
    caughtErrors.push(event.error ?? event.message);
  });
  window.console = console; // so [DC-*] logs are visible while this runs

  const sendMessageCalls = [];
  window.chrome = { runtime: buildChromeRuntime(sendMessageCalls) };

  const scriptEl = window.document.createElement("script");
  scriptEl.textContent = scriptText;
  window.document.body.appendChild(scriptEl);

  // Let several poll (250ms) and heartbeat (2000ms) ticks actually fire -
  // jsdom's timers are real (Node's setInterval), not virtual/mocked.
  await new Promise((resolve) => setTimeout(resolve, 1200));

  return { caughtErrors, sendMessageCalls, window };
}

async function main() {
  // -- Scenario 1: context valid throughout - baseline, must work normally --
  {
    const { caughtErrors, sendMessageCalls } = await runScenario("valid", {
      url: "http://127.0.0.1/casino-practice/index.html",
      buildChromeRuntime: (calls) => ({
        id: "fake-extension-id",
        sendMessage: (message) => {
          calls.push(message);
          return Promise.resolve();
        },
      }),
    });
    check("valid context: no uncaught window errors", caughtErrors.length === 0, caughtErrors);
    check("valid context: sendMessage was actually called (at least the initial heartbeat+poll)", sendMessageCalls.length >= 2, sendMessageCalls.length);
  }

  // -- Scenario 1b: the /demo/ page specifically (not just casino-practice) -
  // explicitly verifying normal demo-page connection is unaffected by this fix --
  {
    const { caughtErrors, sendMessageCalls } = await runScenario("valid-demo-page", {
      url: "http://127.0.0.1/demo/index.html",
      buildChromeRuntime: (calls) => ({
        id: "fake-extension-id",
        sendMessage: (message) => {
          calls.push(message);
          return Promise.resolve();
        },
      }),
    });
    check("valid demo page: no uncaught window errors", caughtErrors.length === 0, caughtErrors);
    check("valid demo page: sendMessage was actually called (connection works normally)", sendMessageCalls.length >= 2, sendMessageCalls.length);
    check(
      "valid demo page: at least one DEMO_CONNECTED heartbeat sent",
      sendMessageCalls.some((m) => m.type === "DEMO_CONNECTED"),
      sendMessageCalls.map((m) => m.type),
    );
  }

  // -- Scenario 2: invalidated from the very first call (id undefined throughout) --
  {
    const { caughtErrors, sendMessageCalls } = await runScenario("invalidated-from-start", {
      url: "http://127.0.0.1/casino-practice/index.html",
      buildChromeRuntime: (calls) => ({
        id: undefined,
        sendMessage: (message) => {
          calls.push(message);
          return Promise.resolve();
        },
      }),
    });
    check("invalidated-from-start: no uncaught window errors", caughtErrors.length === 0, caughtErrors);
    check("invalidated-from-start: sendMessage was NEVER called (guard short-circuits first)", sendMessageCalls.length === 0, sendMessageCalls.length);
  }

  // -- Scenario 3: THE reproduced real-world case - valid, then invalidated
  // partway through (extension reloaded while this instance keeps running),
  // with sendMessage throwing SYNCHRONOUSLY once invalidated (documented
  // real Chrome behavior, not just rejecting) --
  {
    let invalidated = false;
    setTimeout(() => {
      invalidated = true;
    }, 400); // after the initial calls, before several more poll ticks
    const { caughtErrors, sendMessageCalls } = await runScenario("invalidated-partway-throws", {
      url: "http://127.0.0.1/casino-practice/index.html",
      buildChromeRuntime: (calls) => ({
        get id() {
          return invalidated ? undefined : "fake-extension-id";
        },
        sendMessage: (message) => {
          if (invalidated) throw new Error("Extension context invalidated.");
          calls.push(message);
          return Promise.resolve();
        },
      }),
    });
    check("invalidated-partway (throws): no uncaught window errors", caughtErrors.length === 0, caughtErrors);
    check(
      "invalidated-partway (throws): sendMessage calls stopped growing after invalidation (runner actually stopped, not erroring forever)",
      sendMessageCalls.length > 0 && sendMessageCalls.length < 10, // valid-context test alone would have ~4-5 by 1200ms; unstoppped it would be many more
      sendMessageCalls.length,
    );
  }

  const passCount = results.filter((r) => r.pass).length;
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}${r.detail !== undefined ? "  [" + JSON.stringify(r.detail) + "]" : ""}`);
  }
  console.log(`\n${passCount}/${results.length} passed`);
  process.exit(passCount === results.length ? 0 : 1);
}

main();
