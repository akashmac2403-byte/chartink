// Live engine (v2.1.0): the server does all Upstox work, once, for every open browser.
//  • Candle history (27 days of 5-minute + daily since 2000) is downloaded ONCE a day after login.
//  • During market hours the server asks Upstox for the just-closed 1-minute candle of every stock in ONE
//    request a minute (OHLC Quotes V3, interval I1), builds each 5-minute candle itself, and scans the
//    moment a 5-minute candle closes. Browsers only listen (Server-Sent Events) – they never call Upstox.
//  • Any candle that cannot be built from minute data is repaired from Upstox intraday candles.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { upstoxGet, normalizeCandles, istDate, shiftDate, mapLimit, queueInfo } from "./server.js";
import { seal, unseal } from "./oauth.js";
import { loadUniverseData } from "../api/universe.js";
import { evaluateWatchlist } from "../src/watchlist.js";
import { evaluateSignals } from "../src/signals.js";
import { prevCloseFromDaily } from "../src/sectors.js";

export const VERSION = "2.1.6";
const SIGNAL_CANDLES = ["09:20", "09:25"];
const MIN = 60 * 1000;
const STEP = 5 * MIN;
const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");
const POLL_SECOND = Number(process.env.POLL_SECOND || 7); // OHLC V3 prev_ohlc arrives ~4-5 s after the minute

// ------------------------------------------------------------------ time helpers (IST)
const istParts = (ms = Date.now()) => {
  const d = new Date(ms + 330 * MIN);
  return { day: d.toISOString().slice(0, 10), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(),
    wd: d.getUTCDay(), minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() };
};
const istIso = (ms) => new Date(ms + 330 * MIN).toISOString().slice(0, 19) + "+05:30";
const dayOf = (t) => new Date(Date.parse(t) + 330 * MIN).toISOString().slice(0, 10);
const hmOf = (t) => new Date(Date.parse(t) + 330 * MIN).toISOString().slice(11, 16);
const sessionStart = (day) => Date.parse(day + "T09:15:00+05:30");
const isWeekday = (ms = Date.now()) => { const wd = istParts(ms).wd; return wd >= 1 && wd <= 5; };
export function marketOpen(ms = Date.now()) {
  const p = istParts(ms);
  return isWeekday(ms) && p.minuteOfDay >= 555 && p.minuteOfDay < 935; // 09:15 - 15:35
}

function mergeBars(...lists) {
  const map = new Map();
  for (const list of lists) for (const bar of list || []) if (bar?.t) map.set(Date.parse(bar.t), bar);
  return [...map.values()].sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

// Daily bars since 2000 are only needed for all-time high / low: keep the last 320 days and fold the
// older ones into one summary bar (same max high / min low), so memory stays small on a free instance.
function compactDaily(daily) {
  if (daily.length <= 321) return daily;
  const old = daily.slice(0, -320);
  const summary = { t: old[0].t, o: old[0].o, c: old.at(-1).c, v: 0,
    h: Math.max(...old.map((b) => b.h)), l: Math.min(...old.map((b) => b.l)) };
  return [summary, ...daily.slice(-320)];
}

// ------------------------------------------------------------------ state
const S = {
  token: null, tokenDay: null,
  universe: [], benchmark: "NSE_INDEX|Nifty 50", sectors: [], universeDay: null,
  hist: new Map(), histDay: null, histBusy: false, histDone: 0, histTotal: 0, histFailed: [],
  today: new Map(),        // instrumentKey -> closed 5-minute candles of today
  todayDay: null,
  minutes: new Map(),      // instrumentKey -> Map(minuteStartMs -> {o,h,l,c,v})
  dayVol: new Map(),       // boundaryMs -> Map(instrumentKey -> cumulative day volume)
  ltp: new Map(),          // instrumentKey -> last price
  preOpen: new Map(),      // instrumentKey -> pre-open auction price seen at 09:14:30
  firstLtp: new Map(),
  dayOpen: new Map(),      // instrumentKey -> today's official open (= pre-open price), from the 1d quote
  min0: new Map(),         // instrumentKey -> today's 09:15 1-minute candle (fallback when 09:15:05 was missed)     // instrumentKey -> first regular-session price seen at 09:15:05 (pre-open excluded)
  catchUpDay: null, catchUpBusy: false, holiday: null,
  phase: "idle", message: "Connect Upstox to start.", error: null,
  lastCandle: null, lastScanAt: null, lastPollAt: null, lastPollOk: null, repairs: 0,
  scan: null,              // { session, live, rows, sectorData, at }
  clients: new Set()
};

const keyOf = (stock) => stock.instrumentKey;
const allInstruments = () => [...S.universe, { symbol: "NIFTY", instrumentKey: S.benchmark }, ...S.sectors];

function setPhase(phase, message, error = null) {
  S.phase = phase; S.message = message; S.error = error;
  broadcast("status", statusPayload());
}

export function statusPayload() {
  return { version: VERSION, connected: Boolean(S.token), phase: S.phase, message: S.message, error: S.error,
    universeCount: S.universe.length, histDay: S.histDay, histDone: S.histDone, histTotal: S.histTotal,
    histFailed: S.histFailed.length, lastCandle: S.lastCandle, lastScanAt: S.lastScanAt, lastPollAt: S.lastPollAt,
    lastPollOk: S.lastPollOk, repairs: S.repairs, marketOpen: marketOpen(), queue: queueInfo(), clients: S.clients.size };
}

export function statePayload() {
  return { status: statusPayload(), scan: S.scan };
}

// ------------------------------------------------------------------ browsers (Server-Sent Events)
function broadcast(event, data) {
  const text = "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  for (const res of S.clients) { try { res.write(text); } catch { S.clients.delete(res); } }
}

export function attachClient(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store",
    Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write("retry: 3000\n\n");
  res.write("event: state\ndata: " + JSON.stringify(statePayload()) + "\n\n");
  S.clients.add(res);
  req.on("close", () => S.clients.delete(res));
}
setInterval(() => { for (const res of S.clients) { try { res.write(": ping\n\n"); } catch { S.clients.delete(res); } } }, 20000).unref();

// ------------------------------------------------------------------ token
export async function setToken(token, { fromLogin = false } = {}) {
  if (!token) return;
  const changed = token !== S.token;
  S.token = token; S.tokenDay = istDate();
  if (fromLogin) {
    try { await mkdir(DATA_DIR, { recursive: true });
      await writeFile(join(DATA_DIR, "token.json"), JSON.stringify({ day: S.tokenDay, sealed: seal(token) })); } catch {}
  }
  if (changed) startDay().catch((error) => console.error("startDay", error));
}

// A browser with a valid login cookie hands its token to the server after a restart.
export function adoptToken(token) { if (token && !S.token && token !== S.badToken) setToken(token); }

function tokenExpired() {
  if (S.token) S.badToken = S.token;
  S.token = null;
  setPhase("login", "Upstox login expired. Click Connect Upstox.", "UPSTOX_TOKEN_EXPIRED");
}

async function loadSavedToken() {
  try {
    const saved = JSON.parse(await readFile(join(DATA_DIR, "token.json"), "utf8"));
    if (saved.day === istDate()) { const token = unseal(saved.sealed); if (token) await setToken(token); }
  } catch {}
}

async function get(path, opts) {
  try { return await upstoxGet(S.token, path, opts); }
  catch (error) { if (error.status === 401) tokenExpired(); throw error; }
}

// ------------------------------------------------------------------ morning routine
let dayBusy = false;
async function startDay() {
  if (dayBusy || !S.token) return;
  dayBusy = true;
  try {
    await ensureUniverse();
    await loadHistory();
    if (!S.token) return;
    if (isWeekday() && Date.now() >= sessionStart(istDate()) + STEP) await catchUpToday();
    runScan();
  } catch (error) {
    if (S.token) setPhase("error", "Could not prepare today's data: " + error.message, "PREPARE_FAILED");
  } finally { dayBusy = false; }
}

async function ensureUniverse() {
  if (S.universeDay === istDate() && S.universe.length) return;
  setPhase("universe", "Loading active NSE F&O instruments…");
  const u = await loadUniverseData();
  S.universe = u.stocks; S.benchmark = u.benchmark || S.benchmark; S.sectors = u.sectors || []; S.universeDay = istDate();
}

const histFile = (day) => join(DATA_DIR, "history-" + day + ".json.gz");
const CARRY_FILE = join(DATA_DIR, "history-carry.json.gz");
const DAILY_DAYS = 550;    // ~370 sessions of daily candles: enough for 252-day highs, NR7, weekly/monthly levels
const histPath = (key, unit, n, to, from) => "/v3/historical-candle/" + encodeURIComponent(key) + "/" + unit + "/" + n + "/" + to + "/" + from;
const fiveMinuteFrom = (day) => shiftDate(day, -27);

// All-time high / low before `beforeDay`, from monthly candles (one call covers 2000 → today).
function monthlySummary(monthly, beforeDay) {
  const old = monthly.filter((bar) => dayOf(bar.t).slice(0, 7) < beforeDay.slice(0, 7));
  if (!old.length) return null;
  return { t: old[0].t, o: old[0].o, c: old.at(-1).c, v: 0, h: Math.max(...old.map((b) => b.h)), l: Math.min(...old.map((b) => b.l)) };
}

async function saveHistory(day) {
  try { await mkdir(DATA_DIR, { recursive: true });
    const zip = gzipSync(JSON.stringify([...S.hist]));
    await writeFile(histFile(day), zip);
    await writeFile(CARRY_FILE, gzipSync(JSON.stringify({ day, hist: [...S.hist] }))); } catch {}
}

// Yesterday's history (in memory, or saved on this instance) is rolled forward instead of downloaded
// again: 1 small daily call per stock (official closes of the last sessions), plus 5-minute candles only
// for sessions the server did not record itself.
async function previousHistory(day) {
  if (S.hist.size && S.histDay && S.histDay < day) return { day: S.histDay, hist: S.hist };
  try {
    const saved = JSON.parse(gunzipSync(await readFile(CARRY_FILE)).toString("utf8"));
    if (saved.day < day && saved.day >= shiftDate(day, -10)) return { day: saved.day, hist: new Map(saved.hist) };
  } catch {}
  return null;
}

async function fetchFull(inst, day) {
  const yesterday = shiftDate(day, -1);
  const dailyFrom = shiftDate(day, -DAILY_DAYS);
  const [m5, d1, mo] = await Promise.all([
    get(histPath(inst.instrumentKey, "minutes", "5", yesterday, fiveMinuteFrom(day))),
    get(histPath(inst.instrumentKey, "days", "1", yesterday, dailyFrom)),
    get(histPath(inst.instrumentKey, "months", "1", yesterday, "2000-01-01"))
  ]);
  const fiveMinute = normalizeCandles(m5).filter((bar) => dayOf(bar.t) < day);
  const daily = normalizeCandles(d1).filter((bar) => dayOf(bar.t) < day);
  const summary = daily.length ? monthlySummary(normalizeCandles(mo), dayOf(daily[0].t)) : null;
  return { fiveMinute, daily: compactDaily(summary ? [summary, ...daily] : daily) };
}

async function fetchRoll(inst, day, prev) {
  const yesterday = shiftDate(day, -1);
  if (!prev?.daily?.length) return fetchFull(inst, day);
  const d1 = await get(histPath(inst.instrumentKey, "days", "1", yesterday, shiftDate(day, -15)));
  const fresh = normalizeCandles(d1).filter((bar) => dayOf(bar.t) < day);
  const daily = compactDaily(mergeBars(prev.daily, fresh));
  let fiveMinute = (prev.fiveMinute || []).filter((bar) => dayOf(bar.t) >= fiveMinuteFrom(day) && dayOf(bar.t) < day);
  const have = new Set(fiveMinute.map((bar) => dayOf(bar.t)));
  const missing = fresh.map((bar) => dayOf(bar.t)).filter((d) => d >= fiveMinuteFrom(day) && !have.has(d));
  if (missing.length || !fiveMinute.length) {
    const from = fiveMinute.length && missing.length ? missing[0] : fiveMinuteFrom(day);
    const m5 = normalizeCandles(await get(histPath(inst.instrumentKey, "minutes", "5", yesterday, from))).filter((bar) => dayOf(bar.t) < day);
    fiveMinute = mergeBars(fiveMinute, m5);
  }
  return { fiveMinute, daily };
}

async function loadHistory() {
  const day = istDate();
  if (S.histDay === day && !S.histFailed.length) return;
  if (S.histBusy) return;
  S.histBusy = true;
  let pulse;
  try {
    if (S.histDay !== day) {
      try { // a restart on the same day reuses the saved download
        const saved = JSON.parse(gunzipSync(await readFile(histFile(day))).toString("utf8"));
        S.hist = new Map(saved); S.histDay = day; S.histFailed = [];
      } catch {}
    }
    let prev = null;
    if (S.histDay !== day) { prev = await previousHistory(day); S.hist = new Map(); }
    const list = allInstruments().filter((x) => !S.hist.has(keyOf(x)));
    if (!list.length) { S.histDay = day; S.histFailed = []; return; }
    const mode = prev ? "updating yesterday's history" : "loading candle history";
    S.histTotal = list.length; S.histDone = 0; S.histFailed = [];
    const say = () => {
      const q = queueInfo();
      const wait = q.pausedFor > 0 ? " · pacing Upstox calls, " + Math.ceil(q.pausedFor / 1000) + " s (continues by itself)" : "";
      S.message = "Once a day, " + mode + ": " + S.histDone + " / " + list.length + wait;
      broadcast("status", statusPayload());
    };
    setPhase("history", "Once a day, " + mode + ": 0 / " + list.length);
    pulse = setInterval(say, 3000);
    await mapLimit(list, 4, async (inst) => {
      if (!S.token) return;
      try { S.hist.set(inst.instrumentKey, prev ? await fetchRoll(inst, day, prev.hist.get(inst.instrumentKey)) : await fetchFull(inst, day)); }
      catch (error) {
        if (error.status === 401) return;
        S.histFailed.push({ symbol: inst.symbol, error: error.message });
      }
      S.histDone += 1;
    });
    if (!S.token) return;
    S.histDay = day;
    await saveHistory(day);
    setPhase("ready", S.histFailed.length ? "History ready (" + S.histFailed.length + " stocks failed, retried every 5 minutes)." : "History ready.");
  } finally { clearInterval(pulse); S.histBusy = false; }
}

// After the close: add today's 5-minute candles to the history the server keeps, so tomorrow it only
// has to fetch the official daily candles (1 call per stock) instead of everything again.
function endOfDay() {
  const day = S.todayDay;
  if (!day || S.histDay !== day || S.holiday === day || S.eodDay === day) return;
  if (!(S.today.get(S.benchmark) || []).length) return;
  S.eodDay = day;
  for (const [key, cache] of S.hist) {
    const bars = S.today.get(key) || [];
    if (bars.length) cache.fiveMinute = mergeBars(cache.fiveMinute, bars).filter((bar) => dayOf(bar.t) >= fiveMinuteFrom(day));
  }
  mkdir(DATA_DIR, { recursive: true })
    .then(() => writeFile(CARRY_FILE, gzipSync(JSON.stringify({ day, hist: [...S.hist] }))))
    .catch(() => {});
}

function resetTodayIfNewDay() {
  const day = istDate();
  if (S.todayDay === day) return;
  S.todayDay = day; S.today = new Map(); S.minutes = new Map(); S.dayVol = new Map(); S.ltp = new Map(); S.firstLtp = new Map(); S.preOpen = new Map(); S.dayOpen = new Map(); S.min0 = new Map();
  S.catchUpDay = null; S.lastCandle = null; S.holiday = null;
}

// Started after 09:20 (late login or a restart): fetch today's closed 5-minute candles once.
// If Upstox refuses part of it, it is NOT marked done: the clock retries it every 2 minutes.
async function catchUpToday(keys = null) {
  resetTodayIfNewDay();
  const day = istDate();
  if (!keys && (S.catchUpDay === day || S.catchUpBusy)) return;
  if (!keys) S.catchUpBusy = true;
  const list = (keys ? allInstruments().filter((x) => keys.includes(keyOf(x))) : allInstruments())
    .filter((x) => keys || !S.catchUpOk?.has(keyOf(x)));
  if (!keys) { if (S.catchUpOkDay !== day) { S.catchUpOk = new Set(); S.catchUpOkDay = day; } setPhase("catchup", "Fetching today's candles so far: 0 / " + list.length); }
  let done = 0, failed = 0;
  try {
    await mapLimit(list, 4, async (inst) => {
      if (!S.token) return;
      try {
        const bars = normalizeCandles(await get("/v3/historical-candle/intraday/" + encodeURIComponent(inst.instrumentKey) + "/minutes/5"))
          .filter((bar) => dayOf(bar.t) === day && Date.parse(bar.t) + STEP <= Date.now());
        S.today.set(inst.instrumentKey, mergeBars(S.today.get(inst.instrumentKey), bars));
        if (bars.length) S.ltp.set(inst.instrumentKey, bars.at(-1).c);
        if (!keys) S.catchUpOk.add(inst.instrumentKey);
      } catch { failed += 1; }
      done += 1;
      if (!keys && done % 10 === 0) {
        const q = queueInfo();
        S.message = "Fetching today's candles so far: " + done + " / " + list.length + (q.pausedFor > 0 ? " · pacing Upstox calls, " + Math.ceil(q.pausedFor / 1000) + " s" : "");
        broadcast("status", statusPayload());
      }
    });
    if (!keys && !S.dayOpen.size) { // today's official opens (pre-open prices), used to spot the pre-open print
      try { for (const [key, row] of await quote("1d")) if (row?.live_ohlc?.open > 0) S.dayOpen.set(key, row.live_ohlc.open); } catch {}
    }
    if (!keys) {
      if (!failed) S.catchUpDay = day;
      else setPhase("catchup", failed + " stocks' candles for today not received yet (Upstox busy). Retrying every 2 minutes by itself.", "CATCHUP_PARTIAL");
    }
    const nb = S.today.get(S.benchmark);
    if (nb?.length) S.lastCandle = hmOf(nb.at(-1).t);
  } finally { if (!keys) S.catchUpBusy = false; }
}

// ------------------------------------------------------------------ live minute data
async function quote(interval) {
  const keys = allInstruments().map(keyOf);
  const out = new Map();
  for (let i = 0; i < keys.length; i += 450) {
    const chunk = keys.slice(i, i + 450).map(encodeURIComponent).join(",");
    const body = await get("/v3/market-quote/ohlc?interval=" + interval + "&instrument_key=" + chunk, { priority: true });
    for (const row of Object.values(body?.data || {})) if (row?.instrument_token) out.set(row.instrument_token, row);
  }
  return out;
}

// Runs at hh:mm:07. `minuteMs` = start of the minute that is now running.
async function pollMinute(minuteMs) {
  if (!S.token || !S.universe.length) return;
  resetTodayIfNewDay();
  const want = minuteMs - MIN; // the minute that just closed
  let rows;
  let fresh = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { rows = await quote("I1"); }
    catch (error) {
      if (attempt === 0) { await new Promise((r) => setTimeout(r, 4000)); continue; }
      S.lastPollOk = false; if (S.token) setPhase("live", "Live data call failed: " + error.message + " (will retry)", "POLL_FAILED"); return;
    }
    fresh = [...rows.values()].filter((row) => row?.prev_ohlc?.ts === want).length;
    if (fresh >= rows.size / 2 || attempt === 1) break;
    await new Promise((r) => setTimeout(r, 4000)); // Upstox had not closed the minute yet: ask once more
  }
  fresh = 0;
  for (const [key, row] of rows) {
    if (Number.isFinite(row.last_price)) S.ltp.set(key, row.last_price);
    const p = row.prev_ohlc;
    if (!p || !Number.isFinite(p.ts) || !Number.isFinite(p.close)) continue;
    if (istParts(p.ts).day !== S.todayDay) continue;
    if (!S.minutes.has(key)) S.minutes.set(key, new Map());
    S.minutes.get(key).set(p.ts, { o: p.open, h: p.high, l: p.low, c: p.close, v: Number(p.volume) || 0 });
    if (p.ts === want) fresh += 1;
  }
  S.lastPollAt = istIso(Date.now()); S.lastPollOk = fresh > 0;
  if (istParts(minuteMs).m % 5 === 0) await closeCandle(minuteMs);
  else broadcast("prices", pricesPayload());
}

// Upstox puts the pre-open auction trade (09:00-09:08) into the 09:15 candle; TradingView (RTH) does not.
// That can turn a green opening candle red (BOSCHLTD 30 Nov: Upstox O 49,955 vs TradingView O 49,700).
// With the price seen at 09:15:05 we replace the pre-open open, and the high / low it alone created.
async function recordPrices(target) {
  resetTodayIfNewDay();
  const map = S[target];
  if (map.size) return;
  try {
    const rows = await quote("I1");
    for (const [key, row] of rows) if (Number.isFinite(row.last_price) && row.last_price > 0) map.set(key, row.last_price);
  } catch {}
}
const recordFirstPrices = () => recordPrices("firstLtp");
const near = (a, b) => a > 0 && Math.abs(a - b) <= Math.max(0.05, a * 0.0001);
const isPreOpenOpen = (key, open) => near(S.preOpen.get(key), open) || (!S.preOpen.has(key) && near(S.dayOpen.get(key), open));

// Fallback (late start / missed 09:15:05): estimate the first regular price from the 09:15 1-minute candle,
// half-way between its close and the side away from the pre-open print. Signals using it are shown with "≈".
function estimateFirst(pre, m) {
  if (!m) return null;
  if (near(pre, m.h) && pre > m.l) return (m.l + m.c) / 2;
  if (near(pre, m.l) && pre < m.h) return (m.h + m.c) / 2;
  return null; // pre-open print inside the minute's range: it did not distort the candle much
}

async function fetchMinute0(keys) {
  if (S.min0Busy || !keys.length) return;
  S.min0Busy = true;
  try {
    await mapLimit(keys, 2, async (key) => {
      try {
        const bars = normalizeCandles(await get("/v3/historical-candle/intraday/" + encodeURIComponent(key) + "/minutes/1"));
        const t0 = sessionStart(S.todayDay);
        const m = bars.find((bar) => Date.parse(bar.t) === t0);
        const rest = bars.filter((bar) => Date.parse(bar.t) > t0 && Date.parse(bar.t) < t0 + STEP);
        S.min0.set(key, m ? { ...m, hRest: rest.length ? Math.max(...rest.map((b) => b.h)) : undefined,
          lRest: rest.length ? Math.min(...rest.map((b) => b.l)) : undefined } : null);
      } catch { /* try again on the next scan */ }
    });
  } finally { S.min0Busy = false; }
  runScan();
}

export function fixOpeningCandle(bar, first, minute0 = null) {
  if (!bar || bar.fixed || !(first > 0) || bar.o === first) return bar;
  const pre = bar.o; // pre-open price
  const out = { ...bar, o: first, fixed: true, preOpen: pre };
  // the pre-open print can only be trusted as high / low if regular trading reached it
  const m0 = minute0 || null;
  const restHigh = m0 ? m0.c : bar.c, restLow = m0 ? m0.c : bar.c;
  if (bar.h === pre && pre > first) out.h = Math.max(first, bar.c, restHigh, bar.hRest ?? -Infinity);
  if (bar.l === pre && pre < first) out.l = Math.min(first, bar.c, restLow, bar.lRest ?? Infinity);
  return out;
}

// Builds the 5-minute candle that ended at `boundaryMs` for every instrument, then scans.
async function closeCandle(boundaryMs) {
  const start = boundaryMs - STEP;
  if (start < sessionStart(S.todayDay) || S.holiday === S.todayDay) return;
  try { // cumulative day volume now, to get each candle's volume without depending on 1-minute volumes
    const day = await quote("1d");
    const snap = new Map();
    for (const [key, row] of day) { if (Number.isFinite(row?.live_ohlc?.volume)) snap.set(key, row.live_ohlc.volume);
      if (row?.live_ohlc?.open > 0) S.dayOpen.set(key, row.live_ohlc.open); }
    S.dayVol.set(boundaryMs, snap);
  } catch {}
  const before = start === sessionStart(S.todayDay) ? "open" : S.dayVol.get(start);
  const after = S.dayVol.get(boundaryMs);
  const repair = [];
  for (const inst of allInstruments()) {
    const key = keyOf(inst);
    const mins = S.minutes.get(key);
    const parts = [0, 1, 2, 3, 4].map((k) => mins?.get(start + k * MIN));
    if (parts.some((x) => !x)) { if (!(S.today.get(key) || []).some((b) => Date.parse(b.t) === start)) repair.push(key); continue; }
    let v = parts.reduce((a, x) => a + x.v, 0);
    const cumNow = after?.get(key);
    const cumThen = before === "open" ? 0 : before?.get(key);
    if (Number.isFinite(cumNow) && Number.isFinite(cumThen) && cumNow >= cumThen) v = cumNow - cumThen;
    else if (Number.isFinite(cumNow) && v > cumNow) { repair.push(key); continue; } // 1-minute volumes look cumulative
    let bar = { t: istIso(start), o: parts[0].o, h: Math.max(...parts.map((x) => x.h)), l: Math.min(...parts.map((x) => x.l)),
      c: parts[4].c, v, oi: 0 };
    if (start === sessionStart(S.todayDay)) {
      bar.hRest = Math.max(...parts.slice(1).map((x) => x.h)); bar.lRest = Math.min(...parts.slice(1).map((x) => x.l));
      if (isPreOpenOpen(key, bar.o)) bar = fixOpeningCandle(bar, S.firstLtp.get(key), parts[0]);
      delete bar.hRest; delete bar.lRest;
    }
    S.today.set(key, mergeBars(S.today.get(key), [bar]));
  }
  if (repair.length) {
    S.repairs += repair.length;
    if (repair.length > allInstruments().length / 2 && S.catchUpDay !== S.todayDay) await catchUpToday();
    else await catchUpToday(repair);
    // No minute data and no intraday candles for NIFTY after the first half hour: market holiday.
    if (!(S.today.get(S.benchmark) || []).length && boundaryMs - sessionStart(S.todayDay) >= 30 * MIN) {
      S.holiday = S.todayDay;
      setPhase("ready", "No trading today (holiday?). Showing the last session.");
      return;
    }
  }
  S.lastCandle = hmOf(istIso(start));
  runScan();
}

function pricesPayload() {
  if (!S.scan) return {};
  const out = {};
  for (const row of S.scan.rows) {
    const ltp = S.ltp.get(row.instrumentKey);
    if (Number.isFinite(ltp) && row.prevClose > 0) out[row.symbol] = { ltp, chgNow: 100 * (ltp / row.prevClose - 1) };
  }
  return { at: istIso(Date.now()), prices: out };
}

// ------------------------------------------------------------------ scan
export function runScan() {
  if (!S.universe.length || !S.hist.size) return null;
  resetTodayIfNewDay();
  for (const [key, bars] of S.today) {
    const first = bars[0];
    if (!first || Date.parse(first.t) !== sessionStart(S.todayDay) || first.fixed || !isPreOpenOpen(key, first.o)) continue;
    if (S.firstLtp.has(key)) bars[0] = fixOpeningCandle(first, S.firstLtp.get(key));
    else if (S.min0.get(key)) {
      const m = S.min0.get(key);
      const est = estimateFirst(first.o, m);
      if (est > 0) { const fixed = fixOpeningCandle({ ...first, hRest: m.hRest, lRest: m.lRest }, est, m);
        delete fixed.hRest; delete fixed.lRest; bars[0] = { ...fixed, estimated: true }; }
    }
  }
  const needMinute0 = [];
  const nowMs = Date.now();
  const niftyToday = S.today.get(S.benchmark) || [];
  const live = niftyToday.length > 0;
  let session, now;
  const today = (key) => S.today.get(key) || [];
  let todayBars = today;
  if (live) { session = S.todayDay; now = new Date(nowMs); }
  else { // before the open / holiday: show the last full session from history
    const nh = S.hist.get(S.benchmark)?.fiveMinute || [];
    if (!nh.length) return null;
    session = dayOf(nh.at(-1).t);
    now = new Date(Date.parse(session + "T15:35:00+05:30"));
    todayBars = (key) => (S.hist.get(key)?.fiveMinute || []).filter((bar) => dayOf(bar.t) === session);
  }
  const histBefore = (key) => (S.hist.get(key)?.fiveMinute || []).filter((bar) => dayOf(bar.t) < session);
  const sectorData = {};
  for (const sec of S.sectors) {
    const cache = S.hist.get(sec.instrumentKey);
    const bars = todayBars(sec.instrumentKey);
    let prevClose = prevCloseFromDaily(cache?.daily, session);
    if (!(prevClose > 0)) prevClose = histBefore(sec.instrumentKey).at(-1)?.c;
    if (bars.length && prevClose > 0) sectorData[sec.id] = { prevClose, bars: bars.map(({ t, o, h, l, c }) => ({ t, o, h, l, c })) };
  }
  const niftyBars = mergeBars(histBefore(S.benchmark), todayBars(S.benchmark));
  const rows = [];
  for (const stock of S.universe) {
    const cache = S.hist.get(stock.instrumentKey);
    if (!cache) continue;
    const cur = todayBars(stock.instrumentKey);
    const before = histBefore(stock.instrumentKey);
    let watch;
    try { watch = evaluateWatchlist({ dailyBars: cache.daily, historicalFiveMinute: before, currentFiveMinute: cur, now }); }
    catch { continue; }
    if (!watch?.hits.length) continue;
    const item = { symbol: stock.symbol, instrumentKey: stock.instrumentKey, ...watch, signals: [] };
    const open0 = live ? cur[0] : null;
    if (open0 && !open0.fixed && watch.hits.some((hit) => SIGNAL_CANDLES.includes(hit.time)) && isPreOpenOpen(stock.instrumentKey, open0.o) &&
        !S.firstLtp.has(stock.instrumentKey) && !S.min0.has(stock.instrumentKey)) needMinute0.push(stock.instrumentKey);
    if (watch.hits.some((hit) => SIGNAL_CANDLES.includes(hit.time))) {
      try {
        item.signals = evaluateSignals({ dailyBars: cache.daily, session, now, fiveMinute: mergeBars(before, cur), niftyFiveMinute: niftyBars })
          .filter((sig) => SIGNAL_CANDLES.includes(sig.time));
        if (cur[0]?.estimated) item.signals = item.signals.map((sig) => sig.near ? sig : { ...sig, near: true, note: sig.note + " · 09:15 open estimated (pre-open removed)" });
      } catch (error) { console.warn("signal check failed", stock.symbol, error.message); }
    }
    if (live) {
      const ltp = S.ltp.get(stock.instrumentKey);
      if (Number.isFinite(ltp) && item.prevClose > 0) { item.ltp = ltp; item.chgNow = 100 * (ltp / item.prevClose - 1); }
    }
    rows.push(item);
  }
  S.scan = { session, live, rows, sectorData, at: istIso(nowMs), lastCandle: live ? S.lastCandle : "15:25" };
  if (needMinute0.length && S.token) setTimeout(() => fetchMinute0(needMinute0).catch(() => {}), 0);
  S.lastScanAt = S.scan.at;
  if (S.token) { S.phase = live ? "live" : "ready"; S.error = null;
    S.message = live ? "Live · last candle " + S.lastCandle + " · scanned " + hmOf(S.scan.at) : "Showing last session " + session + ". Live scan starts after 09:20."; }
  broadcast("state", statePayload());
  return S.scan;
}

// Why a stock did / did not get a Pine signal today: candle by candle (09:15-10:25).
export function explainSignals(symbol) {
  const stock = S.universe.find((x) => x.symbol.toUpperCase() === String(symbol || "").toUpperCase());
  if (!stock) return { error: "Unknown symbol " + symbol };
  const cache = S.hist.get(stock.instrumentKey);
  if (!cache) return { error: "No history loaded yet" };
  const live = (S.today.get(S.benchmark) || []).length > 0;
  const nh = cache.fiveMinute;
  const session = live ? S.todayDay : (nh.length ? dayOf(nh.at(-1).t) : null);
  const now = live ? new Date(Date.now()) : new Date(Date.parse(session + "T15:35:00+05:30"));
  const before = nh.filter((bar) => dayOf(bar.t) < session);
  const cur = live ? (S.today.get(stock.instrumentKey) || []) : nh.filter((bar) => dayOf(bar.t) === session);
  const niftyH = (S.hist.get(S.benchmark)?.fiveMinute || []).filter((bar) => dayOf(bar.t) < session);
  const niftyT = live ? (S.today.get(S.benchmark) || []) : (S.hist.get(S.benchmark)?.fiveMinute || []).filter((bar) => dayOf(bar.t) === session);
  const steps = [];
  const signals = evaluateSignals({ dailyBars: cache.daily, session, now, fiveMinute: mergeBars(before, cur),
    niftyFiveMinute: mergeBars(niftyH, niftyT), explain: steps });
  let watch = null;
  try { watch = evaluateWatchlist({ dailyBars: cache.daily, historicalFiveMinute: before, currentFiveMinute: cur, now }); } catch {}
  const prevDay = cache.daily.filter((bar) => dayOf(bar.t) < session).at(-1);
  return { symbol: stock.symbol, session, prevDay, watchlistHits: (watch?.hits || []).map((h) => h.time), signals, primeCheck: steps,
    firstCandles: cur.slice(0, 6) };
}

// ------------------------------------------------------------------ clock
let lastTickMinute = null;
function tick() {
  const now = Date.now();
  const p = istParts(now);
  if (!isWeekday(now)) return;
  const minuteMs = now - (p.s * 1000 + (now % 1000));
  // 08:45-09:10: get ready (history) if a token is already there
  if (p.minuteOfDay >= 525 && p.minuteOfDay < 550 && p.s === 0 && S.token && S.histDay !== istDate()) startDay().catch(() => {});
  // after the last candle: keep today's candles for tomorrow
  if (p.minuteOfDay >= 932 && p.s === 30) endOfDay();
  // today's candles incomplete (late start + Upstox limit): retry every 2 minutes, at :40
  if (p.s === 40 && p.m % 2 === 0 && p.minuteOfDay >= 560 && p.minuteOfDay <= 931 && S.token && S.histDay === istDate() &&
      S.catchUpOkDay === istDate() && S.catchUpDay !== istDate() && !S.catchUpBusy && !dayBusy) {
    catchUpToday().then(() => runScan()).catch(() => {});
  }
  // stocks whose history failed (e.g. Upstox limit): retry every 5 minutes, between live calls
  if (p.s === 35 && p.m % 5 === 2 && S.token && S.histDay === istDate() && S.histFailed.length && !S.histBusy) {
    loadHistory().then(() => runScan()).catch(() => {});
  }
  // 09:15:05: first regular-session price of every stock (to remove the pre-open trade from the 09:15 candle)
  if (p.minuteOfDay === 554 && p.s === 30 && S.token && S.histDay === istDate()) recordPrices("preOpen");
  if (p.minuteOfDay === 555 && p.s === 5 && S.token && S.histDay === istDate()) recordFirstPrices();
  // 09:16:07 ... 15:31:07: one live call a minute
  if (p.minuteOfDay >= 556 && p.minuteOfDay <= 931 && p.s >= POLL_SECOND && lastTickMinute !== minuteMs) {
    lastTickMinute = minuteMs;
    if (S.token && S.histDay === istDate() && !S.catchUpBusy) pollMinute(minuteMs).catch((error) => console.error("poll", error));
    else if (S.token && S.histDay !== istDate() && !dayBusy) startDay().catch(() => {});
  }
}

// Render free instances sleep after ~15 minutes without visitors, and lose their files when they do.
// The server pings itself from Monday 08:30 to Friday 16:00 (about 450 of the 750 free hours a month),
// so the history it keeps survives the night and the morning update is small. Weekends it sleeps.
// KEEP_AWAKE=market: only during market hours. KEEP_AWAKE=always: every hour of every day.
export function shouldStayAwake(ms = Date.now()) {
  const p = istParts(ms);
  const mode = (process.env.KEEP_AWAKE || "week").toLowerCase();
  if (mode === "always") return true;
  if (mode === "market") return isWeekday(ms) && p.minuteOfDay >= 510 && p.minuteOfDay <= 960;
  if (p.wd === 1) return p.minuteOfDay >= 510;
  if (p.wd >= 2 && p.wd <= 4) return true;
  if (p.wd === 5) return p.minuteOfDay <= 960;
  return false;
}
function keepAlive() {
  if (!shouldStayAwake()) return;
  let base = process.env.PUBLIC_URL;
  if (!base) { try { base = new URL(process.env.UPSTOX_REDIRECT_URL).origin; } catch { return; } }
  fetch(base + "/health", { signal: AbortSignal.timeout(15000) }).catch(() => {});
}

export function startEngine() {
  loadSavedToken();
  setInterval(tick, 1000).unref?.();
  setInterval(keepAlive, 10 * MIN).unref?.();
}

// test hooks
export const _test = { S, recordFirstPrices, recordPrices, endOfDay, monthlySummary, shouldStayAwake, pollMinute, closeCandle, catchUpToday, loadHistory, ensureUniverse, startDay, compactDaily, istIso };
