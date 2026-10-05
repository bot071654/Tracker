// @vitest-environment jsdom
// demoContent.ts accesses `window.location` unconditionally at module top
// level (its module-level entry-point wiring) - importing it for guardedSend
// alone still runs that, so a DOM global must exist or the import itself
// throws. That top-level code is a no-op here regardless: jsdom's default
// test URL never matches selectAdapter's localhost/127.0.0.1 + /demo|
// /casino-practice pattern, so `adapter` is null and nothing beyond that
// runs - guardedSend is tested directly and in isolation below either way.
import { describe, expect, it, vi } from "vitest";
import { guardedSend, type MinimalRuntime } from "../demoContent";
import type { RunnerMessage } from "../runSiteAdapter";

const MESSAGE: RunnerMessage = { type: "DEMO_CONNECTED" };

function runtimeWith(overrides: Partial<MinimalRuntime>): MinimalRuntime {
  return {
    id: "fake-extension-id",
    sendMessage: () => Promise.resolve(),
    ...overrides,
  };
}

describe("guardedSend - normal (valid) context", () => {
  it("calls runtime.sendMessage and does not call stop", () => {
    const sendMessage = vi.fn(() => Promise.resolve());
    const stop = vi.fn();

    guardedSend(MESSAGE, runtimeWith({ sendMessage }), stop);

    expect(sendMessage).toHaveBeenCalledWith(MESSAGE);
    expect(stop).not.toHaveBeenCalled();
  });

  it("swallows an ordinary async rejection (e.g. no listener yet) without calling stop", async () => {
    const sendMessage = vi.fn(() => Promise.reject(new Error("Could not establish connection")));
    const stop = vi.fn();

    expect(() => guardedSend(MESSAGE, runtimeWith({ sendMessage }), stop)).not.toThrow();
    // Let the rejected promise's .catch() microtask run.
    await Promise.resolve();
    await Promise.resolve();

    expect(stop).not.toHaveBeenCalled();
  });
});

describe("guardedSend - invalidated context: chrome.runtime.id is falsy", () => {
  it("calls stop and does not call sendMessage, without throwing", () => {
    const sendMessage = vi.fn(() => Promise.resolve());
    const stop = vi.fn();

    expect(() => guardedSend(MESSAGE, runtimeWith({ id: undefined, sendMessage }), stop)).not.toThrow();

    expect(sendMessage).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("guardedSend - invalidated context: reading runtime.id itself throws", () => {
  it("calls stop and does not let the exception escape", () => {
    const stop = vi.fn();
    const runtime: MinimalRuntime = {
      get id(): string {
        throw new Error("Extension context invalidated.");
      },
      sendMessage: () => Promise.resolve(),
    };

    expect(() => guardedSend(MESSAGE, runtime, stop)).not.toThrow();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("guardedSend - invalidated context: sendMessage throws synchronously", () => {
  it("calls stop and does not let the exception escape", () => {
    // This is the actual documented Chrome behavior once the extension
    // context is invalidated: sendMessage does not just reject, it can
    // throw synchronously - the exact case the original .catch()-only
    // version of this guard missed, producing the real, reproduced
    // "Uncaught Error: Extension context invalidated" in chrome://extensions.
    const sendMessage = vi.fn(() => {
      throw new Error("Extension context invalidated.");
    });
    const stop = vi.fn();

    expect(() => guardedSend(MESSAGE, runtimeWith({ sendMessage }), stop)).not.toThrow();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("guardedSend - stop() itself is called at most once per guardedSend call", () => {
  it("only calls stop from whichever single branch actually ran", () => {
    const stop = vi.fn();
    guardedSend(MESSAGE, runtimeWith({ id: undefined }), stop);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
