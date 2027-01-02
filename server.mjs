/**
 * Local dev server (no dependencies):  node server.mjs
 * Serves public/ and POST /api/translate on http://localhost:3000
 * On Vercel this file is not used; api/translate.js runs instead.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { handleTranslate } from "./lib/handler.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "public");
const port = Number(process.env.PORT || 3000);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

createServer(async (req, res) => {
  try {
    if (req.url === "/api/translate") {
      if (req.method !== "POST") {
        return sendJson(res, 405, { error: "Use POST." });
      }
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 2_000_000) {
          return sendJson(res, 413, { error: "Request too large." });
        }
      }
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON." });
      }
      const { status, json } = await handleTranslate(body, req.headers);
      return sendJson(res, status, json);
    }

    const path = normalize(req.url.split("?")[0]).replace(/^(\.\.[/\\])+/, "");
    const file = join(root, path === "/" ? "index.html" : path);
    if (!file.startsWith(root)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const content = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
  }
}).listen(port, () => {
  console.log(`TransBook AI: http://localhost:${port}`);
});

function sendJson(res, status, json) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(json));
}
