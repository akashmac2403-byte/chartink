// Day 1: full history load (paced, must never trigger a 429), a whole live session, end-of-day save.
// Day 2: the server restarts (memory gone), new login at 08:45 -> history must be rolled forward from the
// saved file with ONE call per instrument, and match what a full download would give.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
const setClock = (ms) => { offset = ms - realNow(); };
const istDay = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
let DAY = istDay(realNow());
const wd = (d) => new Date(d + "T12:00:00Z").getUTCDay();
const addDay = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
while (wd(DAY) === 0 || wd(DAY) === 6) DAY = addDay(DAY, 1);
let NEXT = addDay(DAY, 1);
while (wd(NEXT) === 0 || wd(NEXT) === 6) NEXT = addDay(NEXT, 1);
const at = (day, hms) => Date.parse(day + "T" + hms + "+05:30");

const PORT = 47124;
process.env.UPSTOX_BASE = "http://127.0.0.1:" + PORT;
process.env.UPSTOX_INSTRUMENTS_URL = "http://127.0.0.1:" + PORT + "/instruments";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "nextday-"));
process.env.UPSTOX_MAX_PER_SEC = "5";   // client pacing (scaled down so the test is quick)
process.env.UPSTOX_API_KEY = "k"; process.env.UPSTOX_API_SECRET = "s"; process.env.UPSTOX_REDIRECT_URL = "https://x.test/auth/callback";

const mock = await import("./mock_upstox.js");
mock.limit.perMinute = 8; mock.limit.windowMs = 1000;  // mock Upstox: more than 8 a second -> 429
const server = await mock.startMock(PORT, () => Date.now());
const live = await import("../lib/live.js");
const { S, pollMinute, endOfDay, loadHistory } = live._test;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitHist = async (day) => { const t0 = realNow(); while (S.histDay !== day || S.histBusy || S.catchUpBusy) { await sleep(100); if (realNow() - t0 > Number(process.env.WAIT || 180000)) throw new Error("history timeout " + JSON.stringify(live.statusPayload())); } };
let fail = 0;
const check = (ok, text) => { console.log((ok ? "ok   " : "FAIL ") + text); if (!ok) fail++; };

// ---- day 1
setClock(at(DAY, "09:05:00"));
let t0 = realNow();
await live.setToken("test-token");
await waitHist(DAY);
const n = S.hist.size;
check(mock.calls.hist === 3 * n, "full load: " + mock.calls.hist + " history calls for " + n + " instruments (3 each) in " + ((realNow() - t0) / 1000).toFixed(1) + " s");
check(mock.calls.tooMany === 0, "no 'too many requests' from Upstox during the load (" + mock.calls.tooMany + ")");
const sample = S.hist.get(mock.KEYS[0]);
check(sample.daily.length >= 300 && sample.daily[0].v === 0, "daily: " + sample.daily.length + " bars incl. all-time summary bar");

mock.limit.perMinute = Infinity;
for (let m = at(DAY, "09:16:00"); m <= at(DAY, process.env.QUICK ? "09:31:00" : "15:31:00"); m += 60000) { setClock(m + 7000); await pollMinute(m); }
setClock(at(DAY, "15:32:30"));
endOfDay();
await sleep(800);
check(S.eodDay === DAY, "end of day saved");

// ---- restart overnight (memory gone), login next morning
S.hist = new Map(); S.histDay = null; S.todayDay = null; S.scan = null;
const before = { ...mock.calls };
mock.limit.perMinute = 8;
setClock(at(NEXT, "08:45:00"));
t0 = realNow();
await live.setToken("test-token-2");
await waitHist(NEXT);
const used = mock.calls.hist - before.hist;
check(used === n, "next day: " + used + " history calls for " + n + " instruments (1 each, was " + 3 * n + ") in " + ((realNow() - t0) / 1000).toFixed(1) + " s");
check(mock.calls.tooMany === before.tooMany, "still no 'too many requests'");

// compare with what a full download would give
let bad5 = 0, badD = 0, badAth = 0;
const fullEnd = at(DAY, "15:30:00");
for (const key of mock.KEYS) {
  const c = S.hist.get(key);
  const truth = mock.truthFive(key, DAY, fullEnd);
  const got = new Map(c.fiveMinute.filter((b) => b.t.startsWith(DAY)).map((b) => [Date.parse(b.t), b]));
  for (const t of truth) { const g = got.get(Date.parse(t.t)); if (!g || g.o !== t.o || g.h !== t.h || g.l !== t.l || g.c !== t.c) bad5++; }
  const lastD = c.daily.at(-1);
  if (!lastD.t.startsWith(DAY)) badD++;
  const ath1 = Math.max(...sample.daily.map((b) => b.h));
  if (key === mock.KEYS[0] && Math.max(...c.daily.map((b) => b.h)) < ath1) badAth++;
}
check(bad5 === 0, "yesterday's 5-minute candles kept exactly (" + bad5 + " wrong)");
check(badD === 0, "daily candles include yesterday's official candle (" + badD + " missing)");
check(badAth === 0, "all-time high kept");
const days5 = new Set(S.hist.get(mock.KEYS[0]).fiveMinute.map((b) => b.t.slice(0, 10)));
check(days5.size >= 18, "5-minute history spans " + days5.size + " sessions");
check(Boolean(S.scan && S.scan.session === DAY), "scan before the open shows last session " + S.scan?.session);
console.log("queue:", JSON.stringify(live.statusPayload().queue));
server.close();
process.exit(fail ? 1 : 0);
