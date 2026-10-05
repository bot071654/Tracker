import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { getMimeType, resolveSafePath } from "../serve-practice-pages.mjs";

// Importing this module must not start an HTTP server - resolveSafePath and
// getMimeType are pure and side-effect-free (see the module's own docstring
// on isMainModule()). If this import ever started binding a port, every
// test file run afterward in the same vitest process would fail with
// EADDRINUSE, which is itself a strong enough signal - no separate
// assertion needed here.

const ROOT = resolve("/fake/dist");

describe("resolveSafePath - index/landing page", () => {
  it("treats the bare root path as the index/landing page", () => {
    expect(resolveSafePath(ROOT, "/")).toEqual({ kind: "index" });
    expect(resolveSafePath(ROOT, "")).toEqual({ kind: "index" });
  });
});

describe("resolveSafePath - allowed practice-page routes", () => {
  it("serves demo/index.html for /demo and /demo/", () => {
    const expected = { kind: "file", path: join(ROOT, "demo", "index.html") };
    expect(resolveSafePath(ROOT, "/demo")).toEqual(expected);
    expect(resolveSafePath(ROOT, "/demo/")).toEqual(expected);
    expect(resolveSafePath(ROOT, "/demo/index.html")).toEqual(expected);
  });

  it("serves casino-practice/index.html for /casino-practice and /casino-practice/", () => {
    const expected = { kind: "file", path: join(ROOT, "casino-practice", "index.html") };
    expect(resolveSafePath(ROOT, "/casino-practice")).toEqual(expected);
    expect(resolveSafePath(ROOT, "/casino-practice/")).toEqual(expected);
  });

  it("serves a named asset under /assets/", () => {
    expect(resolveSafePath(ROOT, "/assets/demo-abc123.js")).toEqual({
      kind: "file",
      path: join(ROOT, "assets", "demo-abc123.js"),
    });
  });

  it("resolves a nested path within an allowed prefix", () => {
    expect(resolveSafePath(ROOT, "/demo/sub/dir/file.js")).toEqual({
      kind: "file",
      path: join(ROOT, "demo", "sub", "dir", "file.js"),
    });
  });

  it("strips query strings and fragments before resolving", () => {
    const expected = { kind: "file", path: join(ROOT, "assets", "demo-abc123.js") };
    expect(resolveSafePath(ROOT, "/assets/demo-abc123.js?x=1")).toEqual(expected);
    expect(resolveSafePath(ROOT, "/assets/demo-abc123.js#section")).toEqual(expected);
  });
});

describe("resolveSafePath - rejected requests", () => {
  it("rejects a bare /assets with no filename (no directory index)", () => {
    expect(resolveSafePath(ROOT, "/assets")).toBeNull();
    expect(resolveSafePath(ROOT, "/assets/")).toBeNull();
  });

  it("rejects any prefix outside the allow-list", () => {
    expect(resolveSafePath(ROOT, "/manifest.json")).toBeNull();
    expect(resolveSafePath(ROOT, "/background/serviceWorker.js")).toBeNull();
    expect(resolveSafePath(ROOT, "/content/demoContent.js")).toBeNull();
    expect(resolveSafePath(ROOT, "/src/sidepanel/index.html")).toBeNull();
    expect(resolveSafePath(ROOT, "/anything-else")).toBeNull();
  });

  it("rejects path traversal that would escape the allowed subdirectory", () => {
    expect(resolveSafePath(ROOT, "/assets/../../../etc/passwd")).toBeNull();
    expect(resolveSafePath(ROOT, "/demo/../../../../etc/passwd")).toBeNull();
    expect(resolveSafePath(ROOT, "/demo/..")).toBeNull();
  });

  it("rejects percent-encoded path traversal the same way", () => {
    expect(resolveSafePath(ROOT, "/assets/..%2f..%2f..%2fetc%2fpasswd")).toBeNull();
    expect(resolveSafePath(ROOT, "/assets/%2e%2e/%2e%2e/secret")).toBeNull();
  });

  it("rejects malformed percent-encoding instead of throwing", () => {
    expect(resolveSafePath(ROOT, "/assets/%")).toBeNull();
    expect(resolveSafePath(ROOT, "/assets/%zz")).toBeNull();
  });
});

describe("getMimeType", () => {
  it("maps known extensions to their content type", () => {
    expect(getMimeType("index.html")).toBe("text/html; charset=utf-8");
    expect(getMimeType("bundle.js")).toBe("text/javascript; charset=utf-8");
    expect(getMimeType("styles.css")).toBe("text/css; charset=utf-8");
    expect(getMimeType("data.json")).toBe("application/json; charset=utf-8");
  });

  it("is case-insensitive on the extension", () => {
    expect(getMimeType("BUNDLE.JS")).toBe("text/javascript; charset=utf-8");
  });

  it("falls back to application/octet-stream for unknown extensions", () => {
    expect(getMimeType("file.unknownext")).toBe("application/octet-stream");
    expect(getMimeType("no-extension")).toBe("application/octet-stream");
  });
});
