// Chartink watchlist (v1.7.1): the user's Chartink "futures segment" screener on closed 5-minute candles.
// Chartink evaluates "Daily" fields as a series on the 5-minute timeframe, so (checked against the user's
// Chartink lists of 26 and 27 Nov: 19 of 19 stocks matched):
//  1. Close > EMA(close, 20) of the 5-minute candles
//  2. Volume > 2 x SMA(volume, 20) of the 5-minute candles
//  3. Close > [-1] Max(5, Daily High) = today's high up to the previous candle (09:15 candle: yesterday's high)
//  4. Close >= High x 0.95
//  5. Close > Open
//  6. Close > previous 5-minute close
// Data is NSE cash (Upstox NSE_EQ), not futures, so a few volume-based hits can differ from Chartink.
const DAY_MS = 5 * 60 * 1000;
const ist = (t) => new Date(Date.parse(t) + 330 * 60000).toISOString();
export const dayKey = (t) => ist(t).slice(0, 10);
export const clock = (t) => ist(t).slice(11, 16);

export const RULES = { emaLen: 20, volLen: 20, volMult: 2, closeVsHigh: 0.95 };

function merge(a, b) {
  const map = new Map();
  for (const bar of [...(a || []), ...(b || [])]) if (bar?.t) map.set(Date.parse(bar.t), bar);
  return [...map.values()].sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
}

// Returns { hits: [{time, candleTime}], lastCandleTime, ltp, prevClose, chgNow } or null.
export function evaluateWatchlist({ dailyBars, historicalFiveMinute, currentFiveMinute, now = new Date(), rules = RULES }) {
  const all = merge(historicalFiveMinute, currentFiveMinute).filter((bar) => Date.parse(bar.t) + DAY_MS <= now.getTime());
  if (all.length < 60) return null;
  const today = dayKey(all.at(-1).t);
  const first = all.findIndex((bar) => dayKey(bar.t) === today);
  if (first < 40) return null;
  const prior = (dailyBars || []).filter((bar) => dayKey(bar.t) < today);
  let yHigh = prior.at(-1)?.h;
  if (!(yHigh > 0)) yHigh = Math.max(...all.slice(0, first).filter((bar) => dayKey(bar.t) === dayKey(all[first - 1].t)).map((bar) => bar.h));
  const alpha = 2 / (rules.emaLen + 1);
  let ema = all[first - 40].c;
  for (let k = first - 39; k < first; k++) ema = alpha * all[k].c + (1 - alpha) * ema;
  const hits = [];
  let dayHigh = -Infinity;
  for (let j = first; j < all.length; j++) {
    const bar = all[j];
    const prev = all[j - 1];
    ema = alpha * bar.c + (1 - alpha) * ema;
    const maxHigh = j === first ? yHigh : dayHigh;
    const window = all.slice(j - rules.volLen, j);
    const avgVol = window.reduce((s, x) => s + x.v, 0) / rules.volLen;
    const pass = bar.c > ema && avgVol > 0 && bar.v > rules.volMult * avgVol && bar.c > maxHigh &&
      bar.c >= rules.closeVsHigh * bar.h && bar.c > bar.o && bar.c > prev.c;
    if (pass) hits.push({ time: clock(bar.t), candleTime: bar.t });
    dayHigh = Math.max(dayHigh, bar.h);
  }
  const ltp = (currentFiveMinute || []).at(-1)?.c ?? all.at(-1).c; // latest price, forming candle included
  const prevClose = prior.at(-1)?.c ?? all[first - 1].c;
  return { hits, lastCandleTime: all.at(-1).t, ltp, prevClose, chgNow: 100 * (ltp / prevClose - 1) };
}
