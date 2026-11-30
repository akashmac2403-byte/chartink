import { gunzipSync } from "node:zlib";
import { istDate } from "../lib/server.js";
import { SECTORS } from "../src/sectors.js";

const INSTRUMENTS_URL = process.env.UPSTOX_INSTRUMENTS_URL || "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz";

function parseInstrumentFile(buffer) {
  const parse = (value) => {
    const text = value.toString("utf8");
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  };
  try { return parse(buffer); }
  catch {
    try { return parse(gunzipSync(buffer)); }
    catch { throw new Error("Could not decode Upstox NSE instrument file."); }
  }
}

export function selectUniverse(records, today) {
  const startOfDay = Date.parse(today + "T00:00:00+05:30");
  const equities = new Map(records
    .filter((row) => row.segment === "NSE_EQ" && row.instrument_type === "EQ")
    .map((row) => [row.instrument_key, row]));
  const byUnderlying = new Map();
  for (const future of records) {
    if (future.segment !== "NSE_FO" || future.instrument_type !== "FUT" ||
        future.underlying_type !== "EQUITY") continue;
    const expiry = typeof future.expiry === "number" ? future.expiry : Date.parse(future.expiry);
    if (!Number.isFinite(expiry) || expiry < startOfDay) continue;
    const key = future.underlying_key;
    const equity = equities.get(key);
    if (!equity?.trading_symbol || byUnderlying.has(key)) continue;
    byUnderlying.set(key, {
      symbol: equity.trading_symbol,
      name: equity.name || equity.trading_symbol,
      instrumentKey: key
    });
  }
  return [...byUnderlying.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export async function loadUniverseData() {
  const response = await fetch(INSTRUMENTS_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error("Upstox instrument list returned HTTP " + response.status);
  const records = parseInstrumentFile(Buffer.from(await response.arrayBuffer()));
  if (!Array.isArray(records)) throw new Error("Upstox NSE instrument file has an unexpected format.");
  const today = istDate();
  const stocks = selectUniverse(records, today);
  const nifty = records.find((row) =>
    row.segment === "NSE_INDEX" &&
    /nifty\s*50/i.test((row.trading_symbol || "") + " " + (row.name || ""))
  );
  const norm = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim();
  const indexRows = records.filter((row) => row.segment === "NSE_INDEX");
  const sectors = [];
  for (const [id, info] of Object.entries(SECTORS)) {
    const wanted = info.names.map(norm);
    const hit = indexRows.find((row) => wanted.includes(norm(row.trading_symbol)) || wanted.includes(norm(row.name)));
    if (hit?.instrument_key) sectors.push({ id, symbol: "SECTOR " + id, instrumentKey: hit.instrument_key });
  }
  if (!stocks.length) throw new Error("No active NSE F&O equity contracts were found in the Upstox instrument file.");
  return { stocks, count: stocks.length, benchmark: nifty?.instrument_key || "NSE_INDEX|Nifty 50", sectors,
    updatedAt: new Date().toISOString() };
}

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  try {
    return res.status(200).json(await loadUniverseData());
  } catch (error) {
    return res.status(502).json({ error: error.message || "Could not load the F&O universe." });
  }
}
