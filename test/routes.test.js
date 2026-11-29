import assert from "node:assert/strict";
import { requestHandler } from "../server.js";

for (const path of ["/", "/health", "/src/app.js", "/src/store.js", "/src/sectors.js", "/src/watchlist.js", "/src/style.css"]) {
  const req = { url: path, method: "GET", headers: { host: "localhost:3000" } };
  const res = {
    writableEnded: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(content) { this.body = content; this.writableEnded = true; }
  };
  await requestHandler(req, res);
  assert.equal(res.status, 200, path);
  assert.ok(res.body?.length, path + " response body");
}
console.log("route tests passed");
