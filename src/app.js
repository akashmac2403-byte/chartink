import { makeSectorRanker } from "./sectors.js?v=2.1.0";

// v2.0.0: the server does all Upstox work and pushes every scan here the moment a 5-minute candle closes.
// This page only listens (Server-Sent Events): opening, refreshing or many tabs never load Upstox.
const $ = (selector) => document.querySelector(selector);
const scanButton = $("#scan-button");
const progressText = $("#progress-text");
const progressBar = $("#progress-bar");
const toast = $("#toast");
const IST = "Asia/Kolkata";

let sectorData = {};
let lastWatch = [];
let seenLatest = new Set();
let seenSignals = new Set();
let lastSignalRows = [];
const SIGNAL_CANDLES = ["09:20", "09:25"];
let toastTimer = null;
let stream = null;
let lastScanKey = null;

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


function setCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.textContent = value == null ? "—" : String(value);
  if (className) cell.className = className;
  row.appendChild(cell);
  return cell;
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
    const exact = item.signals.filter((sig) => !sig.near);
    const pool = exact.length ? exact : item.signals;
    const main = SIGNAL_ORDER.map((type) => pool.find((sig) => sig.type === type)).find(Boolean);
    const labels = [...new Set(item.signals.map((sig) => (sig.near ? "≈ " : "") + sig.type + (sig.w ? " W" : "") + " " + sig.time))]
      .sort((a, b) => a.startsWith("≈") - b.startsWith("≈") || SIGNAL_ORDER.indexOf(a.replace(/^≈ /, "").replace(/( W)? \d\d:\d\d$/, "")) - SIGNAL_ORDER.indexOf(b.replace(/^≈ /, "").replace(/( W)? \d\d:\d\d$/, "")));
    return { ...item, scan, main, near: !exact.length, labels, sec: ranker(item.symbol, "BUY", scan[0]?.candleTime || item.hits[0].candleTime) };
  }).sort((a, b) => SIGNAL_ORDER.indexOf(a.main.type) - SIGNAL_ORDER.indexOf(b.main.type) || a.near - b.near || SIGNAL_ORDER.indexOf(a.main.type) - SIGNAL_ORDER.indexOf(b.main.type) || a.main.time.localeCompare(b.main.time) || a.symbol.localeCompare(b.symbol));
  const body = $("#signal-body");
  body.replaceChildren();
  const money = (v) => Number.isFinite(v) ? "₹" + v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
  for (const item of list) {
    const row = document.createElement("tr");
    if (item.near) row.classList.add("row-near");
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
  const text = fresh.map((item) => item.symbol + " " + (item.near ? "≈ " : "") + item.main.type).join(", ");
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


function updateMarketState() {
  const open = marketIsOpen();
  const element = $("#market-state");
  element.innerHTML = open ? "<i></i> NSE session" : "<i></i> Market closed";
  element.classList.toggle("offline", !open);
}


$("#watch-window").addEventListener("change", () => renderWatchlist(lastWatch));
$("#alerts").addEventListener("change", async () => {
  unlockAudio();
  if ($("#alerts").checked && "Notification" in window && Notification.permission === "default") {
    try { await Notification.requestPermission(); } catch {}
  }
  try { localStorage.setItem("watchlistAlerts", $("#alerts").checked ? "1" : "0"); } catch {}
});
try { if (localStorage.getItem("watchlistAlerts") === "1") $("#alerts").checked = true; } catch {}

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


// ---- Live data from the server
function showConnected(connected) {
  $("#connect-upstox").classList.toggle("hidden", connected);
  $("#disconnect-upstox").classList.toggle("hidden", !connected);
}

function applyStatus(s) {
  if (!s) return;
  showConnected(s.connected);
  if (s.universeCount) $("#universe-count").textContent = "· " + s.universeCount + " F&O stocks";
  const pct = s.phase === "history" && s.histTotal ? 3 + 92 * s.histDone / s.histTotal : null;
  setProgress(s.message || "", pct);
  const badge = $("#live-badge");
  if (badge) {
    const live = s.phase === "live" && s.marketOpen;
    badge.textContent = live ? "LIVE · auto scan every 5 min" : s.connected ? (s.marketOpen ? "Starting…" : "Market closed") : "Not connected";
    badge.className = "live-badge " + (live ? "on" : s.connected ? "wait" : "off");
  }
  if (s.error === "UPSTOX_TOKEN_EXPIRED") showToast("Upstox login expired. Click Connect Upstox to sign in again.", true);
}

function applyScan(scan) {
  if (!scan) return;
  sectorData = scan.sectorData || {};
  const key = scan.session + " " + scan.lastCandle + " " + scan.at;
  const fresh = key !== lastScanKey;
  lastScanKey = key;
  $("#session-label").textContent = (scan.live ? "Live session · " : "Last trading session · ") + scan.session +
    (scan.live && scan.lastCandle ? " · last closed candle " + scan.lastCandle : "");
  renderWatchlist(scan.rows, fresh && scan.live);
  renderSignals(scan.rows, fresh && scan.live);
}

function applyPrices(payload) {
  const prices = payload?.prices || {};
  let changed = false;
  for (const list of [lastWatch, lastSignalRows]) for (const item of list) {
    const p = prices[item.symbol];
    if (p) { item.ltp = p.ltp; item.chgNow = p.chgNow; changed = true; }
  }
  if (changed) { renderWatchlist(lastWatch); renderSignals(lastSignalRows); }
}

function connectStream() {
  if (stream) stream.close();
  stream = new EventSource("/api/stream");
  stream.addEventListener("state", (e) => { const st = JSON.parse(e.data); applyStatus(st.status); applyScan(st.scan); });
  stream.addEventListener("status", (e) => applyStatus(JSON.parse(e.data)));
  stream.addEventListener("prices", (e) => applyPrices(JSON.parse(e.data)));
  stream.onerror = async () => {
    // Server restarting (it reconnects by itself) or login gone (stop and show Connect).
    try {
      const status = await requestJSON("/api/auth-status");
      if (!status.connected) { stream.close(); stream = null; showConnected(false); setProgress("Click Connect Upstox to sign in.", null); }
      else setProgress("Reconnecting to the scanner server…", null);
    } catch { setProgress("Scanner server not reachable. Retrying…", null); }
  };
}

scanButton.addEventListener("click", async () => {
  scanButton.disabled = true;
  try { const st = await requestJSON("/api/rescan", { method: "POST" }); applyStatus(st.status); lastScanKey = null; applyScan(st.scan); }
  catch (error) { showToast(error.message, true); }
  finally { scanButton.disabled = false; }
});

setInterval(updateMarketState, 60000);
updateMarketState();
requestJSON("/api/auth-status").then((status) => {
  if (!status.configured) {
    setProgress("Set UPSTOX_API_KEY, UPSTOX_API_SECRET and UPSTOX_REDIRECT_URL in Render Environment.", null);
    return;
  }
  if (!status.connected) { showConnected(false); setProgress("Click Connect Upstox to sign in.", null); return; }
  showConnected(true);
  scanButton.disabled = false;
  connectStream();
}).catch((error) => showToast(error.message, true));
