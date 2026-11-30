// Mock Upstox API for offline tests: instruments file, historical / intraday candles and OHLC Quotes V3,
// all generated from one deterministic 1-minute price series per instrument.
import { createServer } from "node:http";

const MIN = 60000;
export const STOCKS = ["HDFCBANK", "ICICIBANK", "SBIN", "PNB", "INFY", "TCS", "TATAMOTORS", "TATASTEEL", "HINDALCO", "ITC"];
export const INDEXES = [["Nifty 50", "NIFTY 50"], ["Nifty Pvt Bank", "NIFTY PVT BANK"], ["Nifty PSU Bank", "NIFTY PSU BANK"],
  ["Nifty IT", "NIFTY IT"], ["Nifty Auto", "NIFTY AUTO"], ["Nifty Metal", "NIFTY METAL"], ["Nifty FMCG", "NIFTY FMCG"]];
const keyOfStock = (s) => "NSE_EQ|INE" + s.padEnd(9, "0").slice(0, 9);
export const KEYS = [...STOCKS.map(keyOfStock), ...INDEXES.map(([n]) => "NSE_INDEX|" + n)];

function rng(seed) { let x = seed >>> 0 || 1; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296); }
const hash = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const ist = (ms) => new Date(ms + 330 * MIN);
const istIso = (ms) => ist(ms).toISOString().slice(0, 19) + "+05:30";
const dayStr = (ms) => ist(ms).toISOString().slice(0, 10);

// Trading days (weekdays) between two dates.
function tradingDays(from, to) {
  const out = [];
  for (let d = new Date(from + "T00:00:00Z"); d <= new Date(to + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const minuteCache = new Map();
// 375 one-minute candles of a day (09:15-15:29), deterministic per instrument + day.
export function minutesOf(key, day) {
  const id = key + day;
  if (minuteCache.has(id)) return minuteCache.get(id);
  const r = rng(hash(id));
  const isIndex = key.startsWith("NSE_INDEX");
  let p = 100 + (hash(key) % 900);
  const out = [];
  const start = Date.parse(day + "T09:15:00+05:30");
  for (let i = 0; i < 375; i++) {
    const o = p;
    // half the stocks rally on strong volume in the 09:20 and 09:25 candles (so the rules fire), plus random spikes
    const rally = !isIndex && hash(key) % 2 === 0 && i >= 5 && i < 15;
    const burst = rally ? 5 : r() < 0.01 ? 4 : 1;
    const c = rally ? +(o * (1.0015 + r() * 0.002)).toFixed(2) : +(o * (1 + (r() - 0.48) * 0.004 * burst)).toFixed(2);
    const h = +(Math.max(o, c) * (1 + r() * 0.0015)).toFixed(2);
    const l = +(Math.min(o, c) * (1 - r() * 0.0015)).toFixed(2);
    const v = isIndex ? 0 : Math.round((i === 0 ? 50000 : 3000 + r() * 4000) * burst);
    out.push({ ts: start + i * MIN, o, h, l, c, v });
    p = c;
  }
  minuteCache.set(id, out);
  return out;
}

function fiveOf(key, day, untilMs = Infinity) {
  const m = minutesOf(key, day);
  const out = [];
  for (let i = 0; i < m.length; i += 5) {
    const g = m.slice(i, i + 5);
    if (g.length < 5 || g[0].ts + 5 * MIN > untilMs) break;
    out.push([istIso(g[0].ts), g[0].o, Math.max(...g.map((x) => x.h)), Math.min(...g.map((x) => x.l)), g[4].c, g.reduce((a, x) => a + x.v, 0), 0]);
  }
  return out;
}

export function truthFive(key, day, untilMs) {
  return fiveOf(key, day, untilMs).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
}

function dailyOf(key, from, to) {
  const recent = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
  return tradingDays(from, to).map((d) => {
    if (d < recent) { // old days: a cheap synthetic bar (only needed for 52-week / all-time levels)
      const r = rng(hash(key + d)); const p = 80 + (hash(key) % 900) * (0.6 + 0.4 * r());
      return [d + "T00:00:00+05:30", p, p * 1.02, p * 0.98, p * (1 + (r() - 0.5) * 0.02), 100000, 0];
    }
    const m = minutesOf(key, d);
    return [d + "T00:00:00+05:30", m[0].o, Math.max(...m.map((x) => x.h)), Math.min(...m.map((x) => x.l)), m.at(-1).c, m.reduce((a, x) => a + x.v, 0), 0];
  });
}

export const calls = { hist: 0, intraday: 0, ohlc: 0, total: 0, tooMany: 0 };
export const limit = { perMinute: Infinity, windowMs: 60000 }; const stamps = [];

export function startMock(port, now = () => Date.now()) {
  const server = createServer((req, res) => {
    calls.total++;
    const url = new URL(req.url, "http://x");
    const send = (body, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/instruments") {
      const rows = [];
      for (const s of STOCKS) {
        rows.push({ segment: "NSE_EQ", instrument_type: "EQ", instrument_key: keyOfStock(s), trading_symbol: s, name: s + " LTD" });
        rows.push({ segment: "NSE_FO", instrument_type: "FUT", underlying_type: "EQUITY", underlying_key: keyOfStock(s), expiry: now() + 20 * 86400000 });
      }
      for (const [n, sym] of INDEXES) rows.push({ segment: "NSE_INDEX", instrument_key: "NSE_INDEX|" + n, trading_symbol: sym, name: n });
      return send(rows);
    }
    if (url.pathname !== "/instruments") {
      const t = Date.now(); stamps.push(t); while (stamps[0] <= t - limit.windowMs) stamps.shift();
      if (stamps.length > limit.perMinute) { calls.tooMany++; return send({ status: "error", errors: [{ message: "Too Many Request Sent" }] }, 429); }
    }
    if (!/^Bearer test-token/.test(req.headers.authorization || "")) return send({ status: "error", errors: [{ message: "Invalid token" }] }, 401);
    let m;
    if ((m = url.pathname.match(/^\/v3\/historical-candle\/intraday\/([^/]+)\/minutes\/1$/))) {
      calls.intraday++;
      const key = decodeURIComponent(m[1]); const t = now();
      const rows = minutesOf(key, dayStr(t)).filter((x) => x.ts + MIN <= t).map((x) => [istIso(x.ts), x.o, x.h, x.l, x.c, x.v, 0]);
      return send({ status: "success", data: { candles: rows.reverse() } });
    }
    if ((m = url.pathname.match(/^\/v3\/historical-candle\/intraday\/([^/]+)\/minutes\/5$/))) {
      calls.intraday++;
      const key = decodeURIComponent(m[1]);
      return send({ status: "success", data: { candles: fiveOf(key, dayStr(now()), now()).reverse() } });
    }
    if ((m = url.pathname.match(/^\/v3\/historical-candle\/([^/]+)\/(minutes|days|months)\/(\d+)\/([\d-]+)\/([\d-]+)$/))) {
      calls.hist++;
      const key = decodeURIComponent(m[1]); const [, , unit, , to, from] = m;
      const today = dayStr(now());
      const last = to >= today ? new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10) : to;
      if (unit === "months") {
        const byMonth = new Map();
        for (const row of dailyOf(key, from, last)) {
          const mk = row[0].slice(0, 7); const b = byMonth.get(mk);
          if (!b) byMonth.set(mk, [mk + "-01T00:00:00+05:30", row[1], row[2], row[3], row[4], row[5], 0]);
          else { b[2] = Math.max(b[2], row[2]); b[3] = Math.min(b[3], row[3]); b[4] = row[4]; b[5] += row[5]; }
        }
        return send({ status: "success", data: { candles: [...byMonth.values()].reverse() } });
      }
      if (unit === "days") return send({ status: "success", data: { candles: dailyOf(key, from, last).reverse() } });
      const candles = tradingDays(from, last).flatMap((d) => fiveOf(key, d));
      return send({ status: "success", data: { candles: candles.reverse() } });
    }
    if (url.pathname === "/v3/market-quote/ohlc") {
      calls.ohlc++;
      const interval = url.searchParams.get("interval");
      const keys = url.searchParams.get("instrument_key").split(",");
      const t = now(); const day = dayStr(t);
      const data = {};
      for (const key of keys) {
        const ms = minutesOf(key, day);
        const idx = Math.floor((t - ms[0].ts) / MIN);
        if (idx < 0) continue;
        const cur = ms[Math.min(idx, ms.length - 1)];
        const frac = idx < ms.length ? ((t - ms[0].ts) % MIN) / MIN : 1;
        const cumVol = ms.slice(0, Math.min(idx, ms.length)).reduce((a, x) => a + x.v, 0) + (idx < ms.length ? Math.round(cur.v * frac) : 0);
        const name = key.replace("|", ":");
        if (interval === "1d") {
          data[name] = { last_price: cur.c, instrument_token: key, prev_ohlc: null,
            live_ohlc: { open: ms[0].o, high: 0, low: 0, close: cur.c, volume: cumVol, ts: ms[0].ts } };
        } else {
          const prev = idx >= 1 ? ms[Math.min(idx - 1, ms.length - 1)] : null;
          data[name] = { last_price: cur.c, instrument_token: key,
            prev_ohlc: prev && { open: prev.o, high: prev.h, low: prev.l, close: prev.c, volume: prev.v, ts: prev.ts },
            live_ohlc: { open: cur.o, high: cur.h, low: cur.l, close: cur.c, volume: cur.v, ts: cur.ts } };
        }
      }
      return send({ status: "success", data });
    }
    send({ status: "error", errors: [{ message: "not mocked " + url.pathname }] }, 404);
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
