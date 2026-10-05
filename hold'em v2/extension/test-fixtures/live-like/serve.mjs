// Local-only static server for the live-like rendering fixture. Test tooling:
// not part of the extension, not built, not shipped.
//
//   - binds 127.0.0.1 only, makes no outbound requests
//   - serves ONLY index.html and live-like.js, under /casino-practice/live-like/
//     (the path contains "/casino-practice/" on purpose, so the extension's
//     existing path gating and content script treat it like the practice page
//     - no production change is needed to capture it)
//   - POST /__upload?name=<file> writes a frame (.png) or its ground truth
//     (.json) into ./corpus/. File names are restricted to a safe pattern.
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = join(here, "corpus");
mkdirSync(corpusDir, { recursive: true });

const PORT = Number(process.env.PORT) || 4174;
const BASE = "/casino-practice/live-like/";
const FILES = {
  [BASE]: ["index.html", "text/html; charset=utf-8"],
  [`${BASE}index.html`]: ["index.html", "text/html; charset=utf-8"],
  [`${BASE}live-like.js`]: ["live-like.js", "text/javascript; charset=utf-8"],
  // The unmodified production recognizer + template builder, bundled by tools/bundle-prod.mjs.
  [`${BASE}prod-bundle.js`]: ["tools/prod-bundle.js", "text/javascript; charset=utf-8"],
};
const NAME = /^[a-z0-9][a-z0-9@._-]{0,80}\.(png|json)$/i;
const MAX_BYTES = 40 * 1024 * 1024;

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "POST" && url.pathname === "/__upload") {
    const name = url.searchParams.get("name") ?? "";
    if (!NAME.test(name)) {
      res.writeHead(400).end("bad name");
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        res.writeHead(413).end("too large");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      writeFileSync(join(corpusDir, name), Buffer.concat(chunks));
      res.writeHead(200).end("ok");
    });
    return;
  }

  const entry = req.method === "GET" ? FILES[url.pathname] : undefined;
  if (!entry) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": entry[1], "Cache-Control": "no-store" });
  res.end(readFileSync(join(here, entry[0])));
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Live-like fixture: http://127.0.0.1:${PORT}${BASE}   (add ?mode=canvas for single-canvas rendering)`);
  console.log(`Frames upload to ${corpusDir}`);
});
