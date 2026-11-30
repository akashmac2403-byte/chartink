// Offline test of the v2 live engine against the mock Upstox server.
//   node test/live.test.js ontime   -> login 09:05, live minute polling 09:16-11:00
//   node test/live.test.js late     -> login 10:12 (catch-up), then live polling to 11:00
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2] || "ontime";
const DAY = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // today's IST date (engine uses it)
const at = (hhmmss) => Date.parse(DAY + "T" + hhmmss + "+05:30");
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
const setClock = (ms) => { offset = ms - realNow(); };

const PORT = 47123;
process.env.UPSTOX_BASE = "http://127.0.0.1:" + PORT;
process.env.UPSTOX_INSTRUMENTS_URL = "http://127.0.0.1:" + PORT + "/instruments";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "live-"));
process.env.UPSTOX_API_KEY = "k"; process.env.UPSTOX_API_SECRET = "s"; process.env.UPSTOX_REDIRECT_URL = "https://x.test/auth/callback";

const mock = await import("./mock_upstox.js");
const server = await mock.startMock(PORT, () => Date.now());
const live = await import("../lib/live.js");
const { evaluateWatchlist } = await import("../src/watchlist.js");
const { S, pollMinute } = live._test;
const MIN = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const loginAt = mode === "late" ? at("10:12:30") : at("09:05:00");
setClock(loginAt);
const t0 = realNow();
await live.setToken("test-token");
while (S.histDay !== DAY || S.histBusy || S.catchUpBusy) { await sleep(200); if (realNow() - t0 > 120000) throw new Error("history timeout"); }
await sleep(300);
console.log(mode, "history ready in", ((realNow() - t0) / 1000).toFixed(1) + "s", "| instruments", S.hist.size, "| failed", S.histFailed.length,
  "| calls", JSON.stringify(mock.calls));
const histCalls = mock.calls.total;

const firstMinute = mode === "late" ? at("10:13:00") : at("09:16:00");
for (let m = firstMinute; m <= at("11:00:00"); m += MIN) {
  setClock(m + 7000);
  await pollMinute(m);
}
const end = at("11:00:00");
let mism = 0, vdiff = 0, n = 0, missing = 0;
for (const key of mock.KEYS) {
  const truth = mock.truthFive(key, DAY, end);
  const got = new Map((S.today.get(key) || []).map((b) => [Date.parse(b.t), b]));
  for (const t of truth) {
    const g = got.get(Date.parse(t.t));
    n++;
    if (!g) { missing++; continue; }
    if (g.o !== t.o || g.h !== t.h || g.l !== t.l || g.c !== t.c) mism++;
    if (t.v > 0) vdiff = Math.max(vdiff, Math.abs(g.v - t.v) / t.v);
  }
}
console.log("candles checked", n, "| missing", missing, "| OHLC mismatches", mism, "| worst volume diff", (100 * vdiff).toFixed(1) + "%",
  "| repairs", S.repairs, "| live calls after history", mock.calls.total - histCalls, JSON.stringify(mock.calls));

// Scan equals a scan on the true candles?
const now = new Date(end + 7000);
let same = 0, diff = 0;
const engineRows = new Map((S.scan?.rows || []).map((r) => [r.symbol, r.hits.map((h) => h.time).join(",")]));
for (const stock of S.universe) {
  const cache = S.hist.get(stock.instrumentKey);
  const w = evaluateWatchlist({ dailyBars: cache.daily, historicalFiveMinute: cache.fiveMinute,
    currentFiveMinute: mock.truthFive(stock.instrumentKey, DAY, end), now });
  const truthHits = (w?.hits || []).map((h) => h.time).join(",");
  const eng = engineRows.get(stock.symbol) || "";
  if (truthHits === eng) same++; else { diff++; console.log("  differs", stock.symbol, "truth:", truthHits, "engine:", eng); }
}
console.log("scan session", S.scan?.session, "live", S.scan?.live, "last candle", S.scan?.lastCandle, "| rows", S.scan?.rows.length,
  "| watchlist same as truth:", same, "differ:", diff, "| signals:", (S.scan?.rows || []).flatMap((r) => r.signals.map((s) => r.symbol + " " + s.type + " " + s.time)).join("; ") || "none");
console.log("status:", JSON.stringify(live.statusPayload()).slice(0, 300));
server.close();
process.exit(mism || missing || diff ? 1 : 0);
