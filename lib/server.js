import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { sessionToken } from "./oauth.js";
export function requireUpstox(req, res) {
  const token = sessionToken(req);
  if (!token) {
    res.status(401).json({ error: "UPSTOX_LOGIN_REQUIRED", message: "Connect your Upstox account on the scanner homepage." });
    return null;
  }
  return { token };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Upstox allows 50/second, 500/minute and 2000 per 30 minutes per user. Every call (live ones
// included) is written down here, and normal calls wait until they fit well below all three
// limits, so Upstox never has to say "too many requests".
const LIMITS = [
  { ms: 1000, max: Number(process.env.UPSTOX_MAX_PER_SEC || 10) },
  { ms: 60 * 1000, max: Number(process.env.UPSTOX_MAX_PER_MIN || 400) },
  { ms: 30 * 60 * 1000, max: Number(process.env.UPSTOX_MAX_PER_30MIN || 1700) }
];
const calls = [];            // timestamps of calls in the last 30 minutes
let pauseUntil = 0;          // set only if Upstox still answers 429
let rateLimitedAt = 0;
let waitingNormal = 0;
let waitReason = null;
let waitUntil = 0;
// remember recent calls across a restart of the same instance (Upstox keeps counting them)
const CALLS_FILE = join(process.env.DATA_DIR || join(process.cwd(), "data"), "upstox-calls.json");
try { const saved = JSON.parse(readFileSync(CALLS_FILE, "utf8")); if (Array.isArray(saved)) calls.push(...saved.filter((t) => t > Date.now() - 30 * 60 * 1000).sort((a, b) => a - b)); } catch {}
let savedCount = -1;
setInterval(() => {
  if (calls.length === savedCount) return;
  savedCount = calls.length;
  try { mkdirSync(dirname(CALLS_FILE), { recursive: true }); writeFileSync(CALLS_FILE, JSON.stringify(calls)); } catch {}
}, 10000).unref?.();
const prune = (now) => { while (calls.length && calls[0] <= now - LIMITS[2].ms) calls.shift(); };
const countSince = (since) => { let n = 0; for (let i = calls.length - 1; i >= 0 && calls[i] > since; i--) n++; return n; };

// earliest moment a normal call fits under every window
function nextFreeAt(now) {
  prune(now);
  let at = now;
  for (const w of LIMITS) {
    const inWindow = calls.filter((t) => t > now - w.ms);
    if (inWindow.length >= w.max) at = Math.max(at, inWindow[inWindow.length - w.max] + w.ms + 5);
  }
  return at;
}

export const queueInfo = () => {
  const now = Date.now();
  prune(now);
  return { pausedFor: Math.max(0, Math.max(pauseUntil, waitingNormal ? waitUntil : 0) - now), waitReason: waitingNormal ? waitReason : null,
    waiting: waitingNormal, lastMinute: countSince(now - 60000), last30Min: calls.length,
    limits: { perMinute: LIMITS[1].max, per30Min: LIMITS[2].max }, rateLimitedAt };
};

let chain = Promise.resolve();
function reserveUpstoxSlot() {
  // one call at a time decides its slot, so the windows can never be overshot
  const turn = chain.then(async () => {
    while (true) {
      const now = Date.now();
      const at = Math.max(nextFreeAt(now), pauseUntil);
      if (at <= now) { calls.push(now); return; }
      waitUntil = at;
      waitReason = pauseUntil > now ? "upstox" : (countSince(now - 60000) >= LIMITS[1].max ? "minute" : calls.length >= LIMITS[2].max ? "30min" : "second");
      await sleep(Math.min(at - now, 5000));
    }
  });
  chain = turn.catch(() => {});
  return turn;
}

export const UPSTOX_BASE = process.env.UPSTOX_BASE || "https://api.upstox.com";

// priority = true: skip the shared queue (used for the 1-2 live quote calls a minute, so a running
// history download can never delay a live scan).
export async function upstoxGet(token, path, { priority = false } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (priority) { prune(Date.now()); calls.push(Date.now()); }
    else { waitingNormal++; try { await reserveUpstoxSlot(); } finally { waitingNormal--; } }
    const response = await fetch(UPSTOX_BASE + path, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: AbortSignal.timeout(20000)
    });
    const raw = await response.text();
    let body;
    try { body = raw ? JSON.parse(raw) : {}; }
    catch { body = { message: raw.slice(0, 400) }; }
    if (response.ok) return body;
    if (response.status === 429 && attempt < 3) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 15000 * (attempt + 1);
      pauseUntil = Math.max(pauseUntil, Date.now() + Math.min(delay, 60000));
      rateLimitedAt = Date.now();
      if (priority) await sleep(2000);
      continue;
    }
    const error = new Error(body?.errors?.[0]?.message || body?.message || "Upstox API returned HTTP " + response.status);
    error.status = response.status;
    throw error;
  }
}

export function istDate(date = new Date(Date.now())) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

export function shiftDate(dateString, days) {
  const date = new Date(dateString + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function normalizeCandles(payload) {
  const candles = payload?.data?.candles || [];
  return candles.map((row) => ({
    t: row[0], o: Number(row[1]), h: Number(row[2]), l: Number(row[3]),
    c: Number(row[4]), v: Number(row[5] || 0), oi: Number(row[6] || 0)
  })).filter((bar) => bar.t && [bar.o, bar.h, bar.l, bar.c, bar.v].every(Number.isFinite))
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

export async function mapLimit(items, limit, fn) {
  const output = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try { output[index] = await fn(items[index], index); }
      catch (error) { output[index] = { error: error.message, status: error.status || 500 }; }
    }
  });
  await Promise.all(workers);
  return output;
}

export function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  try { return Boolean(host && new URL(origin).host === host); }
  catch { return false; }
}
