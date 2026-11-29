import {
  isSameOrigin, mapLimit, normalizeCandles, requireUpstox, upstoxGet
} from "../lib/server.js";

async function getIntraday(token, instrumentKey) {
  const path = "/v3/historical-candle/intraday/" + encodeURIComponent(instrumentKey) + "/minutes/5";
  return normalizeCandles(await upstoxGet(token, path));
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!isSameOrigin(req)) return res.status(403).json({ error: "Origin check failed" });
  const session = requireUpstox(req, res);
  if (!session) return;
  const stocks = req.body?.stocks;
  const benchmarkKey = String(req.body?.benchmarkKey || "NSE_INDEX|Nifty 50");
  if (!Array.isArray(stocks) || stocks.length < 1 || stocks.length > 50) {
    return res.status(400).json({ error: "Send 1 to 50 stock instruments per scan batch." });
  }
  if (stocks.some((stock) => !/^NSE_EQ\|[A-Z0-9]+$/.test(String(stock.instrumentKey || "")))) {
    return res.status(400).json({ error: "An NSE equity instrument key is invalid." });
  }
  const results = await mapLimit(stocks, 25, async (stock) => ({
    symbol: stock.symbol,
    instrumentKey: stock.instrumentKey,
    candles: await getIntraday(session.token, stock.instrumentKey)
  }));
  const failed = results.filter((row) => row?.error);
  if (failed.some((row) => row.status === 401)) {
    return res.status(401).json({ error: "UPSTOX_TOKEN_EXPIRED", message: "Reconnect Upstox and retry." });
  }
  if (failed.some((row) => row.status === 429)) {
    return res.status(429).json({ error: "UPSTOX_RATE_LIMIT", message: "Upstox rate limit reached. Wait before retrying." });
  }
  let benchmark = [];
  try {
    if (req.body?.includeBenchmark !== false) benchmark = await getIntraday(session.token, benchmarkKey);
  }
  catch (error) {
    return res.status(error.status === 401 ? 401 : error.status === 429 ? 429 : 502).json({
      error: error.status === 401 ? "UPSTOX_TOKEN_EXPIRED" :
        error.status === 429 ? "UPSTOX_RATE_LIMIT" : "BENCHMARK_UNAVAILABLE",
      message: error.status === 401 ? "Reconnect Upstox and retry." :
        error.status === 429 ? "Upstox rate limit reached. Wait before retrying." :
          "Could not load NIFTY candles: " + error.message
    });
  }
  // Sector index candles (v1.6), only with the first batch. A failed sector is skipped, never fatal.
  const sectorKeys = Array.isArray(req.body?.sectorKeys) ? req.body.sectorKeys
    .map(String).filter((key) => /^NSE_INDEX\|.+$/.test(key)).slice(0, 25) : [];
  const sectors = {};
  if (req.body?.includeBenchmark !== false && sectorKeys.length) {
    await mapLimit(sectorKeys, 5, async (key) => {
      try { sectors[key] = await getIntraday(session.token, key); } catch { /* neutral sector */ }
    });
  }
  return res.status(200).json({
    results,
    benchmark,
    sectors,
    fetchedAt: new Date().toISOString(),
    failedCount: failed.length
  });
}
