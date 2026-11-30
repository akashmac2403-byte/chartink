// Live engine (v2.0.0): the server does all Upstox work, once, for every open browser.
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

export const VERSION = "2.0.0";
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

async function loadHistory() {
  const day = istDate();
  if (S.histDay === day && !S.histFailed.length) return;
  if (S.histBusy) return;
  S.histBusy = true;
  try {
    if (S.histDay !== day) {
      try { // a restart on the same day reuses the saved download
        const saved = JSON.parse(gunzipSync(await readFile(histFile(day))).toString("utf8"));
        S.hist = new Map(saved); S.histDay = day; S.histFailed = [];
      } catch {}
    }
    const list = allInstruments().filter((x) => !S.hist.has(keyOf(x)) || S.histDay !== day);
    if (S.histDay !== day) S.hist = new Map();
    if (!list.length) { S.histDay = day; return; }
    S.histTotal = list.length; S.histDone = 0; S.histFailed = [];
    setPhase("history", "Loading candle history (once a day): 0 / " + list.length);
    const minuteFrom = shiftDate(day, -27);
    const yesterday = shiftDate(day, -1);
    const ranges = [["2000-01-01", "2009-12-31"], ["2010-01-01", "2019-12-31"], ["2020-01-01", yesterday]];
    const path = (key, unit, n, to, from) => "/v3/historical-candle/" + encodeURIComponent(key) + "/" + unit + "/" + n + "/" + to + "/" + from;
    await mapLimit(list, 4, async (inst) => {
      if (!S.token) return;
      try {
        const [m5, ...days] = await Promise.all([
          get(path(inst.instrumentKey, "minutes", "5", yesterday, minuteFrom)),
          ...ranges.map(([from, to]) => get(path(inst.instrumentKey, "days", "1", to, from)))
        ]);
        const fiveMinute = normalizeCandles(m5).filter((bar) => dayOf(bar.t) < day);
        const daily = normalizeCandles({ data: { candles: days.flatMap((x) => x?.data?.candles || []) } })
          .filter((bar) => dayOf(bar.t) < day);
        S.hist.set(inst.instrumentKey, { fiveMinute, daily: compactDaily(daily) });
      } catch (error) {
        if (error.status === 401) return;
        S.histFailed.push({ symbol: inst.symbol, error: error.message });
      }
      S.histDone += 1;
      if (S.histDone % 10 === 0 || S.histDone === list.length) {
        S.message = "Loading candle history (once a day): " + S.histDone + " / " + list.length;
        broadcast("status", statusPayload());
      }
    });
    if (!S.token) return;
    S.histDay = day;
    try { await mkdir(DATA_DIR, { recursive: true });
      await writeFile(histFile(day), gzipSync(JSON.stringify([...S.hist]))); } catch {}
    setPhase("ready", S.histFailed.length ? "History ready (" + S.histFailed.length + " stocks failed, retried later)." : "History ready.");
  } finally { S.histBusy = false; }
}

function resetTodayIfNewDay() {
  const day = istDate();
  if (S.todayDay === day) return;
  S.todayDay = day; S.today = new Map(); S.minutes = new Map(); S.dayVol = new Map(); S.ltp = new Map();
  S.catchUpDay = null; S.lastCandle = null; S.holiday = null;
}

// Started after 09:20 (late login or a restart): fetch today's closed 5-minute candles once.
async function catchUpToday(keys = null) {
  resetTodayIfNewDay();
  const day = istDate();
  if (!keys && (S.catchUpDay === day || S.catchUpBusy)) return;
  if (!keys) S.catchUpBusy = true;
  const list = keys ? allInstruments().filter((x) => keys.includes(keyOf(x))) : allInstruments();
  if (!keys) setPhase("catchup", "Fetching today's candles so far: 0 / " + list.length);
  let done = 0;
  try {
    await mapLimit(list, 4, async (inst) => {
      if (!S.token) return;
      try {
        const bars = normalizeCandles(await get("/v3/historical-candle/intraday/" + encodeURIComponent(inst.instrumentKey) + "/minutes/5"))
          .filter((bar) => dayOf(bar.t) === day && Date.parse(bar.t) + STEP <= Date.now());
        S.today.set(inst.instrumentKey, mergeBars(S.today.get(inst.instrumentKey), bars));
        if (bars.length) S.ltp.set(inst.instrumentKey, bars.at(-1).c);
      } catch {}
      done += 1;
      if (!keys && done % 20 === 0) { S.message = "Fetching today's candles so far: " + done + " / " + list.length; broadcast("status", statusPayload()); }
    });
    if (!keys) { S.catchUpDay = day; S.repairs += 0; }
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

// Builds the 5-minute candle that ended at `boundaryMs` for every instrument, then scans.
async function closeCandle(boundaryMs) {
  const start = boundaryMs - STEP;
  if (start < sessionStart(S.todayDay) || S.holiday === S.todayDay) return;
  try { // cumulative day volume now, to get each candle's volume without depending on 1-minute volumes
    const day = await quote("1d");
    const snap = new Map();
    for (const [key, row] of day) if (Number.isFinite(row?.live_ohlc?.volume)) snap.set(key, row.live_ohlc.volume);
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
    const bar = { t: istIso(start), o: parts[0].o, h: Math.max(...parts.map((x) => x.h)), l: Math.min(...parts.map((x) => x.l)),
      c: parts[4].c, v, oi: 0 };
    S.today.set(key, mergeBars(S.today.get(key), [bar]));
  }
  if (repair.length) {
    S.repairs += repair.length;
    if (repair.length > allInstruments().length / 2 && !S.catchUpDay) await catchUpToday();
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
    if (watch.hits.some((hit) => SIGNAL_CANDLES.includes(hit.time))) {
      try {
        item.signals = evaluateSignals({ dailyBars: cache.daily, session, now, fiveMinute: mergeBars(before, cur), niftyFiveMinute: niftyBars })
          .filter((sig) => SIGNAL_CANDLES.includes(sig.time));
      } catch (error) { console.warn("signal check failed", stock.symbol, error.message); }
    }
    if (live) {
      const ltp = S.ltp.get(stock.instrumentKey);
      if (Number.isFinite(ltp) && item.prevClose > 0) { item.ltp = ltp; item.chgNow = 100 * (ltp / item.prevClose - 1); }
    }
    rows.push(item);
  }
  S.scan = { session, live, rows, sectorData, at: istIso(nowMs), lastCandle: live ? S.lastCandle : "15:25" };
  S.lastScanAt = S.scan.at;
  if (S.token) { S.phase = live ? "live" : "ready"; S.error = null;
    S.message = live ? "Live · last candle " + S.lastCandle + " · scanned " + hmOf(S.scan.at) : "Showing last session " + session + ". Live scan starts after 09:20."; }
  broadcast("state", statePayload());
  return S.scan;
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
  // 09:16:07 ... 15:31:07: one live call a minute
  if (p.minuteOfDay >= 556 && p.minuteOfDay <= 931 && p.s >= POLL_SECOND && lastTickMinute !== minuteMs) {
    lastTickMinute = minuteMs;
    if (S.token && S.histDay === istDate() && !S.histBusy && !S.catchUpBusy) pollMinute(minuteMs).catch((error) => console.error("poll", error));
    else if (S.token && S.histDay !== istDate() && !dayBusy) startDay().catch(() => {});
  }
}

// Render free instances sleep after ~15 minutes without visitors: ping ourselves during market hours.
function keepAlive() {
  const p = istParts();
  if (!isWeekday() || p.minuteOfDay < 510 || p.minuteOfDay > 945) return;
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
export const _test = { S, pollMinute, closeCandle, catchUpToday, loadHistory, ensureUniverse, startDay, compactDaily, istIso };
