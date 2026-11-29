import { makeSectorRanker, prevCloseFromDaily } from "./sectors.js?v=1.3.0";
import { clearAll, getAllHistory, saveHistoryBatch } from "./store.js?v=1.3.0";
import { evaluateWatchlist } from "./watchlist.js?v=1.3.0";
import { evaluateSignals } from "./signals.js?v=1.3.0";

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
let seenSignals = new Set();
let lastSignalRows = [];
const HIST_VERSION = 2; // v1.2: 27 days of 5-minute + daily from 2000 (needed by PRIME / S1)
const SIGNAL_CANDLES = ["09:20", "09:25"];
let scanBusy = false;
let autoTimer = null;
let toastTimer = null;

function istDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return v.year + "-" + v.month + "-" + v.day;
}

function marketIsOpen(date = new Date()) {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: IST, weekday: "short" }).format(date);
  const ist = new Date(date.getTime() + 330 * 60000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return weekday !== "Sat" && weekday !== "Sun" && minute >= 555 && minute < 935;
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
  setProgress("Loading active NSE F&O instruments…", 4);
  try {
    const result = await requestJSON("/api/universe");
    universe = result.stocks;
    benchmarkKey = result.benchmark || benchmarkKey;
    sectorList = Array.isArray(result.sectors) ? result.sectors : [];
    $("#universe-count").textContent = "· " + result.count + " F&O stocks";
    scanButton.disabled = !universe.length;
    await loadHistory();
    setProgress(marketIsOpen() ? "Ready. Scan after a 5-minute candle closes." : "Ready. Showing the last trading session.", null);
    if (!marketIsOpen()) await scanNow();
  } catch (error) {
    handleError(error);
  } finally {
    $("#refresh-universe").disabled = false;
  }
}

// One download a day: 27 days of 5-minute candles + daily candles since 2000 per stock and index.
async function loadHistory() {
  const cached = await getAllHistory();
  const byKey = new Map(cached.map((item) => [item.instrumentKey, item]));
  const today = istDate();
  const needed = [...universe, { symbol: "NIFTY", instrumentKey: benchmarkKey }, ...sectorList]
    .filter((stock) => { const item = byKey.get(stock.instrumentKey); return !item || item.sessionDate !== today || item.histVersion !== HIST_VERSION; });
  if (!needed.length) return;
  let done = 0;
  await runPool(batches(needed, 3), 2, async (group) => {
    const result = await requestJSON("/api/history", { method: "POST", body: JSON.stringify({ stocks: group }) });
    const rows = result.results.filter((row) => !row.error).map((row) => ({ ...row, sessionDate: today, histVersion: HIST_VERSION, savedAt: Date.now() }));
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

async function scanNow() {
  if (scanBusy || !universe.length) return;
  scanBusy = true;
  scanButton.disabled = true;
  try {
    await loadHistory();
    const byKey = new Map((await getAllHistory()).map((item) => [item.instrumentKey, item]));
    const live = marketIsOpen();
    let session, now, today = {}, sectorBars = {}, benchToday = [];
    if (live) {
      setProgress("Fetching current 5-minute candles…", 5);
      const groups = batches(universe, 50);
      const responses = [];
      let done = 0;
      await runPool(groups.map((stocks, index) => ({ stocks, index })), 2, async (group) => {
        responses[group.index] = await requestJSON("/api/intraday", { method: "POST",
          body: JSON.stringify({ stocks: group.stocks, benchmarkKey, includeBenchmark: group.index === 0,
            sectorKeys: group.index === 0 ? sectorList.map((sec) => sec.instrumentKey) : [] }) });
        done += group.stocks.length;
        setProgress("Fetching current 5-minute candles: " + done + " / " + universe.length, 5 + 85 * done / universe.length);
      });
      for (const res of responses) for (const row of res.results || []) if (row?.candles) today[row.instrumentKey] = row.candles;
      benchToday = responses.find((res) => Array.isArray(res.benchmark) && res.benchmark.length)?.benchmark || [];
      sectorBars = responses.find((res) => res.sectors && Object.keys(res.sectors).length)?.sectors || {};
      session = istDate();
      now = new Date();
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
    const niftyBars = mergeBars(byKey.get(benchmarkKey)?.fiveMinute, benchToday);
    const rows = [];
    for (const stock of universe) {
      const cache = byKey.get(stock.instrumentKey);
      if (!cache) continue;
      const history = (cache.fiveMinute || []).filter((bar) => istDate(new Date(bar.t)) < session);
      const watch = evaluateWatchlist({ dailyBars: cache.daily, historicalFiveMinute: history,
        currentFiveMinute: today[stock.instrumentKey] || [], now });
      if (watch?.hits.length) {
        const item = { symbol: stock.symbol, ...watch, signals: [] };
        // Pine signals only for stocks scanned on the 09:20 or 09:25 candle
        if (watch.hits.some((hit) => SIGNAL_CANDLES.includes(hit.time))) {
          try {
            item.signals = evaluateSignals({ dailyBars: cache.daily, session, now,
              fiveMinute: mergeBars(cache.fiveMinute, today[stock.instrumentKey]), niftyFiveMinute: niftyBars })
              .filter((sig) => SIGNAL_CANDLES.includes(sig.time));
          } catch (error) { console.warn("signal check failed", stock.symbol, error); }
        }
        rows.push(item);
      }
      if (live && today[stock.instrumentKey]?.length) {
        const merged = mergeBars(cache.fiveMinute, today[stock.instrumentKey]);
        if (merged.length !== cache.fiveMinute.length) { cache.fiveMinute = merged; await saveHistoryBatch([cache]); }
      }
    }
    $("#session-label").textContent = (live ? "Live session · " : "Last trading session · ") + session;
    renderWatchlist(rows, true);
    renderSignals(rows, true);
    setProgress("Scan complete at " + new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: IST }).format(new Date()) +
      (live ? ". Next scan after the next 5-minute close." : "."), null);
  } catch (error) {
    handleError(error);
  } finally {
    scanBusy = false;
    scanButton.disabled = !universe.length;
  }
}

function renderWatchlist(rows, fromScan = false) {
  lastWatch = rows;
  const ranker = makeSectorRanker(sectorData);
  const select = $("#watch-window");
  const times = [...new Set(rows.flatMap((item) => item.hits.map((hit) => hit.time)))].sort();
  const wanted = select.value;
  select.replaceChildren(...[["LATEST", "Latest candle"], ...times.map((t) => [t, t]), ["ALL", "All today"]]
    .map(([value, label]) => { const o = document.createElement("option"); o.value = value; o.textContent = label; return o; }));
  select.value = [...select.options].some((o) => o.value === wanted) ? wanted : "LATEST";
  const pick = select.value === "LATEST" ? times.at(-1) : select.value;
  const list = [];
  for (const item of rows) for (const hit of item.hits) {
    if (pick === "ALL" ? hit === item.hits[0] : hit.time === pick) list.push({ symbol: item.symbol, hit, chgNow: item.chgNow, ltp: item.ltp });
  }
  list.sort((a, b) => a.hit.time.localeCompare(b.hit.time) || a.symbol.localeCompare(b.symbol));
  const body = $("#watch-body");
  body.replaceChildren();
  for (const { symbol, hit, chgNow, ltp } of list) {
    const row = document.createElement("tr");
    setCell(row, symbol, "symbol");
    const sec = ranker(symbol, "BUY", hit.candleTime);
    setCell(row, sec ? sec.label + "  #" + sec.rank : "—",
      sec ? (sec.change <= 0 ? "sector sector-against" : sec.rank <= 5 ? "sector sector-top" : "sector") : "sector");
    setCell(row, hit.time);
    const chg = Number.isFinite(chgNow) ? (chgNow > 0 ? "+" : "") + chgNow.toFixed(2) + "%" : "—";
    const cell = setCell(row, chg, chgNow > 0 ? "positive" : chgNow < 0 ? "negative" : "muted");
    cell.title = Number.isFinite(ltp) ? "LTP ₹" + ltp.toFixed(2) + " vs previous close" : "";
    setCell(row, Number.isFinite(ltp) ? "₹" + ltp.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
    body.appendChild(row);
  }
  $("#watch-meta").textContent = list.length + " stocks" + (pick && pick !== "ALL" ? " · " + pick + " candle" : "");
  $("#watch-table").classList.toggle("hidden", list.length === 0);
  $("#watch-empty").classList.toggle("hidden", list.length > 0);
  if (fromScan) notifyNew(rows, times.at(-1));
}

const SIGNAL_ORDER = ["TOP PICK", "BOTH", "S1 BUY", "PRIME BUY"];
function renderSignals(rows, fromScan = false) {
  lastSignalRows = rows;
  const ranker = makeSectorRanker(sectorData);
  const list = rows.filter((item) => item.signals?.length).map((item) => {
    const scan = item.hits.filter((hit) => SIGNAL_CANDLES.includes(hit.time));
    const main = SIGNAL_ORDER.map((type) => item.signals.find((sig) => sig.type === type)).find(Boolean);
    const labels = [...new Set(item.signals.map((sig) => sig.type + " " + sig.time))]
      .sort((a, b) => SIGNAL_ORDER.indexOf(a.replace(/ \d\d:\d\d$/, "")) - SIGNAL_ORDER.indexOf(b.replace(/ \d\d:\d\d$/, "")));
    return { ...item, scan, main, labels, sec: ranker(item.symbol, "BUY", scan[0]?.candleTime || item.hits[0].candleTime) };
  }).sort((a, b) => SIGNAL_ORDER.indexOf(a.main.type) - SIGNAL_ORDER.indexOf(b.main.type) || a.main.time.localeCompare(b.main.time) || a.symbol.localeCompare(b.symbol));
  const body = $("#signal-body");
  body.replaceChildren();
  const money = (v) => Number.isFinite(v) ? "₹" + v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
  for (const item of list) {
    const row = document.createElement("tr");
    if (["TOP PICK", "BOTH"].includes(item.main.type)) row.classList.add("row-strong");
    setCell(row, item.symbol, "symbol");
    setCell(row, item.sec ? item.sec.label + "  #" + item.sec.rank : "—",
      item.sec ? (item.sec.change <= 0 ? "sector sector-against" : item.sec.rank <= 5 ? "sector sector-top" : "sector") : "sector");
    setCell(row, item.scan.map((hit) => hit.time).join(" · "));
    const sig = setCell(row, item.labels.join(" · "), "signal-cell");
    sig.title = item.signals.map((s) => s.type + " " + s.time + " (" + s.note + ")").join("\n");
    setCell(row, money(item.main.entry));
    setCell(row, money(item.main.stop), "negative");
    setCell(row, money(item.main.target), "positive");
    setCell(row, Number.isFinite(item.chgNow) ? (item.chgNow > 0 ? "+" : "") + item.chgNow.toFixed(2) + "%" : "—",
      item.chgNow > 0 ? "positive" : item.chgNow < 0 ? "negative" : "muted");
    body.appendChild(row);
  }
  $("#signal-meta").textContent = list.length + " stocks";
  $("#signal-table").classList.toggle("hidden", list.length === 0);
  $("#signal-empty").classList.toggle("hidden", list.length > 0);
  if (!fromScan) return;
  const fresh = list.filter((item) => !seenSignals.has(item.symbol));
  list.forEach((item) => seenSignals.add(item.symbol));
  if (!fresh.length || !$("#alerts").checked || !marketIsOpen()) return;
  const text = fresh.map((item) => item.symbol + " " + item.main.type).join(", ");
  beep();
  notify("Pine signal on watchlist stock", text, "signal");
  showToast("SIGNAL: " + text);
}

// Sound + notification that also work in the iPhone / Mac home-screen app (service-worker notifications).
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch {}
}
function beep() {
  try {
    unlockAudio();
    const osc = audioCtx.createOscillator(); const gain = audioCtx.createGain();
    osc.frequency.value = 880; gain.gain.value = 0.08;
    osc.connect(gain); gain.connect(audioCtx.destination); osc.start(); osc.stop(audioCtx.currentTime + 0.35);
  } catch {}
}
async function notify(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) return await reg.showNotification(title, { body, tag, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png" });
    new Notification(title, { body, tag });
  } catch {}
}

function notifyNew(rows, latest) {
  if (!latest) return;
  const keys = rows.filter((item) => item.hits.some((hit) => hit.time === latest)).map((item) => latest + " " + item.symbol);
  const fresh = keys.filter((key) => !seenLatest.has(key));
  keys.forEach((key) => seenLatest.add(key));
  if (!fresh.length || !$("#alerts").checked || !marketIsOpen()) return;
  beep();
  const names = fresh.map((key) => key.split(" ")[1]);
  notify("Watchlist " + latest, names.join(", "), "watch-" + latest);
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
    if ($("#auto-scan").checked && marketIsOpen()) await scanNow();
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

scanButton.addEventListener("click", scanNow);
$("#watch-window").addEventListener("change", () => renderWatchlist(lastWatch));
$("#refresh-universe").addEventListener("click", () => loadUniverse());
$("#auto-scan").addEventListener("change", () => {
  if ($("#auto-scan").checked) { showToast("Auto scan runs after every 5-minute candle close."); scheduleAutoScan(); }
  else stopAutoScan();
});
$("#alerts").addEventListener("change", async () => {
  unlockAudio();
  if ($("#alerts").checked && "Notification" in window && Notification.permission === "default") {
    try { await Notification.requestPermission(); } catch {}
  }
  try { localStorage.setItem("watchlistAlerts", $("#alerts").checked ? "1" : "0"); } catch {}
});
try { if (localStorage.getItem("watchlistAlerts") === "1") $("#alerts").checked = true; } catch {}
$("#clear-cache").addEventListener("click", async () => {
  await clearAll();
  showToast("Local candle history cleared. It reloads on the next scan.");
});

// ---- Installed app (iPhone / Mac home screen)
const isInstalledApp = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
document.addEventListener("click", unlockAudio, { once: true });

// Upstox login can finish in Safari, whose cookies the installed app cannot see. The app keeps a random
// hand-off id, opens the login, then collects its own session from /auth/claim.
let claimTimer = null;
async function claimSession() {
  let id = null;
  try { id = localStorage.getItem("watchlistHandoff"); } catch {}
  if (!id) return;
  try {
    const result = await requestJSON("/auth/claim?handoff=" + encodeURIComponent(id));
    if (result.connected) {
      try { localStorage.removeItem("watchlistHandoff"); } catch {}
      clearInterval(claimTimer);
      location.reload();
    }
  } catch {}
}
$("#connect-upstox").addEventListener("click", (event) => {
  if (!isInstalledApp()) return; // normal browser: plain redirect login
  event.preventDefault();
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  try { localStorage.setItem("watchlistHandoff", id); } catch {}
  window.open("/auth/login?handoff=" + id, "_blank");
  setProgress("Finish the Upstox login, then come back to this app.", null);
  clearInterval(claimTimer);
  claimTimer = setInterval(claimSession, 2500);
  setTimeout(() => clearInterval(claimTimer), 10 * 60 * 1000);
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") claimSession(); });

setInterval(updateMarketState, 60000);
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
