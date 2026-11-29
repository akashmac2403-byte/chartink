import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import authStatus from "./api/auth-status.js";
import universe from "./api/universe.js";
import history from "./api/history.js";
import intraday from "./api/intraday.js";
import { startLogin, finishLogin, logout, claimLogin } from "./lib/oauth.js";

const root = dirname(fileURLToPath(import.meta.url));
const routes = new Map([
  ["/api/auth-status", authStatus], ["/api/universe", universe],
  ["/api/history", history], ["/api/intraday", intraday]
]);
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/src/app.js", ["src/app.js", "text/javascript; charset=utf-8"]],
  ["/src/store.js", ["src/store.js", "text/javascript; charset=utf-8"]],
  ["/src/sectors.js", ["src/sectors.js", "text/javascript; charset=utf-8"]],
  ["/src/watchlist.js", ["src/watchlist.js", "text/javascript; charset=utf-8"]],
  ["/src/signals.js", ["src/signals.js", "text/javascript; charset=utf-8"]],
  ["/src/style.css", ["src/style.css", "text/css; charset=utf-8"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]],
  ["/sw.js", ["sw.js", "text/javascript; charset=utf-8"]],
  ["/icons/apple-touch-icon.png", ["icons/apple-touch-icon.png", "image/png"]],
  ["/apple-touch-icon.png", ["icons/apple-touch-icon.png", "image/png"]],
  ["/icons/icon-192.png", ["icons/icon-192.png", "image/png"]],
  ["/icons/icon-512.png", ["icons/icon-512.png", "image/png"]],
  ["/icons/icon-maskable-512.png", ["icons/icon-maskable-512.png", "image/png"]],
  ["/favicon.ico", ["icons/favicon-32.png", "image/png"]],
  ["/icons/favicon-32.png", ["icons/favicon-32.png", "image/png"]]
]);

async function parseBody(req) {
  if (req.method !== "POST") return undefined;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) {
      const error = new Error("Request body too large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch {
    const error = new Error("Invalid JSON body");
    error.status = 400;
    throw error;
  }
}

function reply(res, status, value) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(value));
}

export async function requestHandler(req, res) {
  try {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/health") return reply(res, 200, { status: "ok", version: "1.3.0" });
    if (path === "/auth/login" && req.method === "GET") return startLogin(req, res);
    if (path === "/auth/callback" && req.method === "GET") return await finishLogin(req, res);
    if (path === "/auth/logout" && req.method === "GET") return logout(req, res);
    if (path === "/auth/claim" && req.method === "GET") return claimLogin(req, res);
    const handler = routes.get(path);
    if (handler) {
      req.body = await parseBody(req);
      const adapter = {
        status(code) { this.statusCode = code; return this; },
        json(value) { reply(res, this.statusCode || 200, value); return this; }
      };
      await handler(req, adapter);
      if (!res.writableEnded) reply(res, 500, { error: "API handler did not respond" });
      return;
    }
    const asset = assets.get(path);
    if (!asset || (req.method !== "GET" && req.method !== "HEAD")) return reply(res, 404, { error: "Not found" });
    const content = await readFile(join(root, asset[0]));
    res.writeHead(200, { "Content-Type": asset[1], "Content-Length": content.length,
      "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache", "Expires": "0",
      "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : content);
  } catch (error) {
    reply(res, error.status || 500, { error: error.status ? error.message : "Server error" });
    if (!error.status) console.error("Request failed:", error);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 3000);
  createServer(requestHandler).listen(port, "0.0.0.0", () => console.log("Watchlist scanner listening on port " + port));
}
