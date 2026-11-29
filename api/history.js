import {
  isSameOrigin, mapLimit, normalizeCandles, requireUpstox, shiftDate, upstoxGet, istDate
} from "../lib/server.js";

function makePath(instrumentKey, unit, interval, toDate, fromDate) {
  return "/v3/historical-candle/" + encodeURIComponent(instrumentKey) + "/" +
    unit + "/" + interval + "/" + toDate + "/" + fromDate;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!isSameOrigin(req)) return res.status(403).json({ error: "Origin check failed" });
  const session = requireUpstox(req, res);
  if (!session) return;
  const stocks = req.body?.stocks;
  if (!Array.isArray(stocks) || stocks.length < 1 || stocks.length > 6) {
    return res.status(400).json({ error: "Send between 1 and 6 stocks per history batch." });
  }
  if (stocks.some((stock) => !/^(NSE_EQ\|[A-Z0-9]+|NSE_INDEX\|.+)$/.test(String(stock.instrumentKey || "")))) {
    return res.status(400).json({ error: "An NSE equity instrument key is invalid." });
  }
  // Watchlist: ~40 previous 5-minute candles. Pine signals (PRIME / S1): 20 days of 09:15 volumes,
  // 52-week and all-time highs, previous week / month levels, so daily history goes back to 2000.
  const toDate = istDate();
  const minuteFrom = shiftDate(toDate, -27);
  const dailyRanges = [["2000-01-01", "2009-12-31"], ["2010-01-01", "2019-12-31"], ["2020-01-01", toDate]];
  const results = await mapLimit(stocks, 6, async (stock) => {
    const [minutes, ...days] = await Promise.all([
      upstoxGet(session.token, makePath(stock.instrumentKey, "minutes", "5", toDate, minuteFrom)),
      ...dailyRanges.map(([from, to]) => upstoxGet(session.token, makePath(stock.instrumentKey, "days", "1", to, from)))
    ]);
    return {
      symbol: stock.symbol,
      instrumentKey: stock.instrumentKey,
      fiveMinute: normalizeCandles(minutes),
      daily: normalizeCandles({ data: { candles: days.flatMap((item) => item?.data?.candles || []) } })
    };
  });
  const firstFailure = results.find((row) => row?.error);
  if (firstFailure?.status === 401) return res.status(401).json({ error: "UPSTOX_TOKEN_EXPIRED", message: "Reconnect Upstox and retry." });
  if (firstFailure?.status === 429) return res.status(429).json({ error: "UPSTOX_RATE_LIMIT", message: "Upstox rate limit reached. Wait before retrying." });
  return res.status(200).json({ results, fetchedAt: new Date().toISOString() });
}
