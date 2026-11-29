import { makeSectorRanker, prevCloseFromDaily } from "./sectors.js";
import { getAllHistory, saveHistoryBatch } from "./store.js";
import { evaluateWatchlist } from "./watchlist.js";

const $ = (selector) => document.querySelector(selector);
const scanButton = $("#scan-button");
const progressText = $("#progress-text");
const progressBar = $("#progress-bar");
const toast = $("#toast");
const IST = "Asia/Kolkata";

let universe = [];
let benchmarkKey = "NSE_INDEX|Nifty 50";
let sectorList = [];
let sectorData = {};
let lastWatch = [];
let seenLatest = new Set();
let scanBusy = false;
let autoTimer = null;
let toastTimer = null;
let manualPinned = false;
let lastSessionDate = null;

function istDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return v.year + "-" + v.month + "-" + v.day;
}

function marketIsOpen(date = new Date()) {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: IST, weekday: "short" }).format(date);
  const ist = new Date(date.getTime() + 330 * 60000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  // Allow the final 15:25 candle to be fetched at 15:30:20.
  return weekday !== "Sat" && weekday !== "Sun" && minute >= 555 && minute < 931;
}

function latestClosedCandle(date = new Date()) {
  const ist = new Date(date.getTime() + 330 * 60000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const start = Math.min(925, Math.floor(minutes / 5) * 5 - 5);
  if (start < 555) return null;
  return String(Math.floor(start / 60)).padStart(2, "0") + ":" + String(start % 60).padStart(2, "0");
}

function expectedSessionDate(date = new Date()) {
  const day = istDate(date);
  const weekday = new Date(day + "T12:00:00Z").getUTCDay();
  const beforeOpen = !marketIsOpen(date) && latestClosedCandle(date) === null;
  const daysBack = weekday === 0 ? 2 : weekday === 6 ? 1 : beforeOpen ? 1 : 0;
  const target = new Date(day + "T12:00:00Z");
  target.setUTCDate(target.getUTCDate() - daysBack);
  if (target.getUTCDay() === 0) target.setUTCDate(target.getUTCDate() - 2);
  if (target.getUTCDay() === 6) target.setUTCDate(target.getUTCDate() - 1);
  return target.toISOString().slice(0, 10);
}

function fillCandleOptions() {
  const select = $("#watch-window");
  select.replaceChildren(...Array.from({ length: 75 }, (_, index) => {
    const minutes = 555 + index * 5;
    const time = String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0");
    const option = document.createElement("option");
    option.value = time;
    option.textContent = time;
    return option;
  }));
  select.value = "09:25";
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 5200);
}

function setProgress(message, percent) {
  progressText.textContent = message;
  if (typeof percent === "number") {
    progressBar.classList.remove("hidden");
    progressBar.style.setProperty("--progress", Math.max(3, Math.min(100, percent)) + "%");
  } else progressBar.classList.add("hidden");
}

async function requestJSON(url, options = {}) {
  const response = await fetch(url, { credentials: "same-origin", ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || "Request failed (" + response.status + ")");
    error.status = response.status;
    error.code = data.error;
    throw error;
  }
  return data;
}

const batches = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

async function runPool(items, limit, task) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; await task(items[index], index); }
  }));
}

function mergeBars(first, second) {
  const map = new Map();
  for (const bar of [...(first || []), ...(second || [])]) if (bar?.t) map.set(Date.parse(bar.t), bar);
  return [...map.values()].sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

function setCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.textContent = value == null ? "—" : String(value);
  if (className) cell.className = className;
  row.appendChild(cell);
  return cell;
}

async function loadUniverse() {
  $("#refresh-universe").disabled = true;
  scanButton.disabled = true;
  setProgress("Loading active NSE F&O instruments…", 4);
  try {
    const result = await requestJSON("/api/universe");
    universe = result.stocks;
    lastSessionDate = null;
    lastWatch = [];
    benchmarkKey = result.benchmark || benchmarkKey;
    sectorList = Array.isArray(result.sectors) ? result.sectors : [];
    $("#universe-count").textContent = "· " + result.count + " F&O stocks";
    await loadHistory();
    setProgress(marketIsOpen() ? "Ready. Scan after a 5-minute candle closes." : "Ready. Showing the last trading session.", null);
    await scanNow({ initial: true });
    scheduleAutoScan();
  } catch (error) {
    handleError(error);
  } finally {
    $("#refresh-universe").disabled = false;
  }
}

// One download a day: 7 days of 5-minute candles + 20 days of daily candles per stock and sector index.
async function loadHistory() {
  const cached = await getAllHistory();
  const byKey = new Map(cached.map((item) => [item.instrumentKey, item]));
  const today = istDate();
  const expected = expectedSessionDate();
  const sessionClose = Date.parse(expected + "T15:31:00+05:30");
  const needed = [...universe, { symbol: "NIFTY", instrumentKey: benchmarkKey }, ...sectorList]
    .filter((stock) => {
      const item = byKey.get(stock.instrumentKey);
      return !item || item.sessionDate < expected || (Date.now() >= sessionClose && item.savedAt < sessionClose);
    });
  if (!needed.length) return;
  let done = 0;
  await runPool(batches(needed, 6), 2, async (group) => {
    const result = await requestJSON("/api/history", { method: "POST", body: JSON.stringify({ stocks: group }) });
    const failure = result.results.find((row) => row.error);
    if (failure) throw new Error("History unavailable for " + (failure.symbol || failure.instrumentKey || "an instrument") + ": " + failure.error);
    const rows = result.results.filter((row) => !row.error).map((row) => ({ ...row, sessionDate: today, savedAt: Date.now() }));
    await saveHistoryBatch(rows);
    done += group.length;
    setProgress("Loading candle history: " + done + " / " + needed.length, 5 + 90 * done / needed.length);
  });
}

function lastSession(byKey) {
  const nifty = byKey.get(benchmarkKey)?.fiveMinute || [];
  const last = nifty.at(-1);
  if (!last) throw new Error("No completed trading session in cached history.");
  return istDate(new Date(last.t));
}

async function scanNow({ automatic = false, initial = false } = {}) {
  if (scanBusy || !universe.length) return;
  const live = marketIsOpen();
  const selected = $("#watch-window").value;
  if (live && !latestClosedCandle()) {
    setProgress("Waiting for the first 5-minute candle to close at 09:20 IST.", null);
    return;
  }
  if (live && !automatic && !initial && selected > latestClosedCandle()) {
    showToast(selected + " candle has not closed yet.", true);
    return;
  }
  if (!automatic && !initial && lastSessionDate &&
      (!live || (lastSessionDate === istDate() && selected <= (latestClosedCandle() || "")))) {
    renderWatchlist(lastWatch, false, selected);
    setProgress("Showing saved candle " + selected + ".", null);
    return;
  }
  scanBusy = true;
  scanButton.disabled = true;
  try {
    await loadHistory();
    const byKey = new Map((await getAllHistory()).map((item) => [item.instrumentKey, item]));
    let session, now, today = {}, sectorBars = {};
    if (live) {
      setProgress("Fetching current 5-minute candles…", 5);
      const groups = batches(universe, 50);
      const responses = [];
      let done = 0;
      await runPool(groups.map((stocks, index) => ({ stocks, index })), 2, async (group) => {
        responses[group.index] = await requestJSON("/api/intraday", { method: "POST",
          body: JSON.stringify({ stocks: group.stocks, benchmarkKey, includeBenchmark: group.index === 0,
            sectorKeys: group.index === 0 ? sectorList.map((sec) => sec.instrumentKey) : [] }) });
        const failure = responses[group.index].results?.find((row) => row.error);
        if (failure) throw new Error("Intraday candles unavailable for " + (failure.symbol || failure.instrumentKey || "an instrument") + ": " + failure.error);
        done += group.stocks.length;
        setProgress("Fetching current 5-minute candles: " + done + " / " + universe.length, 5 + 85 * done / universe.length);
      });
      for (const res of responses) for (const row of res.results || []) if (row?.candles) today[row.instrumentKey] = row.candles;
      sectorBars = responses.find((res) => res.sectors && Object.keys(res.sectors).length)?.sectors || {};
      session = istDate();
      now = new Date();
      for (const sec of sectorList) {
        const fresh = sectorBars[sec.instrumentKey];
        const cache = byKey.get(sec.instrumentKey);
        if (cache && fresh?.length) {
          cache.fiveMinute = mergeBars(cache.fiveMinute, fresh);
          await saveHistoryBatch([cache]);
        }
      }
    } else {
      session = lastSession(byKey);
      now = new Date(Date.parse(session + "T15:35:00+05:30"));
      for (const stock of [...universe, ...sectorList]) {
        today[stock.instrumentKey] = (byKey.get(stock.instrumentKey)?.fiveMinute || []).filter((bar) => istDate(new Date(bar.t)) === session);
      }
      for (const sec of sectorList) sectorBars[sec.instrumentKey] = today[sec.instrumentKey];
    }
    sectorData = {};
    for (const sec of sectorList) {
      const cache = byKey.get(sec.instrumentKey);
      const bars = mergeBars([], sectorBars[sec.instrumentKey]).filter((bar) => istDate(new Date(bar.t)) === session);
      let prevClose = prevCloseFromDaily(cache?.daily, session);
      if (!(prevClose > 0)) prevClose = (cache?.fiveMinute || []).filter((bar) => istDate(new Date(bar.t)) < session).at(-1)?.c;
      if (bars.length && prevClose > 0) sectorData[sec.id] = { prevClose, bars };
    }
    const rows = [];
    for (const stock of universe) {
      const cache = byKey.get(stock.instrumentKey);
      if (!cache) continue;
      const history = (cache.fiveMinute || []).filter((bar) => istDate(new Date(bar.t)) < session);
      const watch = evaluateWatchlist({ dailyBars: cache.daily, historicalFiveMinute: history,
        currentFiveMinute: today[stock.instrumentKey] || [], now });
      if (watch?.hits.length) rows.push({ symbol: stock.symbol, ...watch });
      if (live && today[stock.instrumentKey]?.length) {
        const merged = mergeBars(cache.fiveMinute, today[stock.instrumentKey]);
        if (merged.length !== cache.fiveMinute.length) { cache.fiveMinute = merged; await saveHistoryBatch([cache]); }
      }
    }
    $("#session-label").textContent = (live ? "Live session · " : "Last trading session · ") + session;
    lastSessionDate = session;
    const displayTime = live && !manualPinned && (automatic || initial) ? latestClosedCandle(now) || "09:25" : $("#watch-window").value;
    $("#watch-window").value = displayTime;
    renderWatchlist(rows, true, displayTime);
    setProgress("Scan complete at " + new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: IST }).format(new Date()) +
      (live ? ". Next scan after the next 5-minute close." : "."), null);
  } catch (error) {
    handleError(error);
  } finally {
    scanBusy = false;
    scanButton.disabled = !universe.length;
  }
}

function renderWatchlist(rows, fromScan = false, selected = $("#watch-window").value) {
  lastWatch = rows;
  const ranker = makeSectorRanker(sectorData);
  const times = [...new Set(rows.flatMap((item) => item.hits.map((hit) => hit.time)))].sort();
  const list = [];
  for (const item of rows) for (const hit of item.hits) {
    if (hit.time === selected) list.push({ symbol: item.symbol, hit });
  }
  list.sort((a, b) => a.hit.time.localeCompare(b.hit.time) || a.symbol.localeCompare(b.symbol));
  const body = $("#watch-body");
  body.replaceChildren();
  for (const { symbol, hit } of list) {
    const row = document.createElement("tr");
    setCell(row, symbol, "symbol");
    const sec = ranker(symbol, "BUY", hit.candleTime);
    setCell(row, sec ? sec.label + "  #" + sec.rank : "—",
      sec ? (sec.change <= 0 ? "sector sector-against" : sec.rank <= 5 ? "sector sector-top" : "sector") : "sector");
    body.appendChild(row);
  }
  $("#watch-meta").textContent = list.length + " stocks · " + selected + " candle";
  $("#watch-table").classList.toggle("hidden", list.length === 0);
  $("#watch-empty").classList.toggle("hidden", list.length > 0);
  $("#watch-empty strong").textContent = "No stock passed on this candle";
  if (fromScan) notifyNew(rows, times.at(-1));
}

function notifyNew(rows, latest) {
  if (!latest) return;
  const keys = rows.filter((item) => item.hits.some((hit) => hit.time === latest)).map((item) => latest + " " + item.symbol);
  const fresh = keys.filter((key) => !seenLatest.has(key));
  keys.forEach((key) => seenLatest.add(key));
  if (!fresh.length || !$("#alerts").checked || !marketIsOpen()) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.frequency.value = 880; gain.gain.value = 0.08;
    osc.connect(gain); gain.connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.35);
  } catch {}
  const names = fresh.map((key) => key.split(" ")[1]);
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification("Watchlist " + latest, { body: names.join(", ") });
  }
  showToast(latest + ": " + names.slice(0, 6).join(", ") + (names.length > 6 ? " +" + (names.length - 6) : ""));
}

function handleError(error) {
  if (error.code === "UPSTOX_TOKEN_EXPIRED" || error.code === "UPSTOX_LOGIN_REQUIRED") {
    stopAutoScan();
    $("#connect-upstox").classList.remove("hidden");
    $("#disconnect-upstox").classList.add("hidden");
    setProgress("Upstox login expired.", null);
    showToast("Upstox login expired. Click Connect Upstox to sign in again.", true);
  } else if (error.code === "UPSTOX_RATE_LIMIT") {
    setProgress("Upstox quota is busy. Cached history is saved; try again in a minute.", null);
    showToast("Upstox rate limit reached. Wait, then scan again.", true);
  } else {
    setProgress("Scan could not finish.", null);
    showToast(error.message, true);
  }
}

// Scan ~20 s after every 5-minute candle close during market hours.
function scheduleAutoScan() {
  clearTimeout(autoTimer);
  if (!$("#auto-scan").checked) return;
  const step = 5 * 60 * 1000;
  const delay = step - (Date.now() % step) + 20000;
  autoTimer = setTimeout(async () => {
    if ($("#auto-scan").checked && marketIsOpen()) await scanNow({ automatic: true });
    scheduleAutoScan();
  }, delay);
}

function stopAutoScan() {
  clearTimeout(autoTimer);
  autoTimer = null;
  $("#auto-scan").checked = false;
}

function updateMarketState() {
  const open = marketIsOpen();
  const element = $("#market-state");
  element.innerHTML = open ? "<i></i> NSE session" : "<i></i> Market closed";
  element.classList.toggle("offline", !open);
}

scanButton.addEventListener("click", () => scanNow());
$("#watch-window").addEventListener("change", () => {
  manualPinned = true;
  setProgress("Press Scan to view the " + $("#watch-window").value + " candle.", null);
});
$("#refresh-universe").addEventListener("click", () => loadUniverse());
$("#auto-scan").addEventListener("change", () => {
  if ($("#auto-scan").checked) { showToast("Auto scan runs after every 5-minute candle close."); scheduleAutoScan(); }
  else stopAutoScan();
});
$("#alerts").addEventListener("change", async () => {
  if ($("#alerts").checked && "Notification" in window && Notification.permission === "default") {
    try { await Notification.requestPermission(); } catch {}
  }
  try { localStorage.setItem("watchlistAlerts", $("#alerts").checked ? "1" : "0"); } catch {}
});
try { if (localStorage.getItem("watchlistAlerts") === "1") $("#alerts").checked = true; } catch {}
setInterval(updateMarketState, 60000);
fillCandleOptions();
updateMarketState();
requestJSON("/api/auth-status").then((status) => {
  if (!status.configured) {
    setProgress("Set UPSTOX_API_KEY, UPSTOX_API_SECRET and UPSTOX_REDIRECT_URL in Render Environment.", null);
    return;
  }
  if (!status.connected) { setProgress("Click Connect Upstox to sign in.", null); return; }
  $("#connect-upstox").classList.add("hidden");
  $("#disconnect-upstox").classList.remove("hidden");
  return loadUniverse();
}).catch((error) => showToast(error.message, true));
