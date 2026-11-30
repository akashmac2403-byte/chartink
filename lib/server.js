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
let nextRequestAt = 0;
let pauseUntil = 0;
let rateLimitedAt = 0;
export const queueInfo = () => ({ pausedFor: Math.max(0, pauseUntil - Date.now()), waiting: Math.max(0, nextRequestAt - Date.now()), rateLimitedAt });

async function reserveUpstoxSlot() {
  // One shared queue for all HTTP handlers on this Render instance.
  while (true) {
    if (Date.now() < pauseUntil) {
      await sleep(pauseUntil - Date.now());
      continue;
    }
    const slot = Math.max(Date.now(), nextRequestAt);
    nextRequestAt = slot + 200; // At most 300/minute, below Upstox's 500/minute limit.
    await sleep(Math.max(0, slot - Date.now()));
    if (Date.now() >= pauseUntil) return;
  }
}

export const UPSTOX_BASE = process.env.UPSTOX_BASE || "https://api.upstox.com";

// priority = true: skip the shared queue (used for the 1-2 live quote calls a minute, so a running
// history download can never delay a live scan).
export async function upstoxGet(token, path, { priority = false } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!priority) await reserveUpstoxSlot();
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

export function istDate(date = new Date()) {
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
