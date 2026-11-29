// Sector map + sector-rank helpers (v1.6).
// Each F&O stock maps to one NSE sectoral index. Index instrument keys are resolved on the server
// from the Upstox instrument file by name; a sector that cannot be resolved is treated as neutral.
export const SECTORS = {
  PVTBANK: { label: "PVT BANK", names: ["nifty pvt bank", "nifty private bank"] },
  PSUBANK: { label: "PSU BANK", names: ["nifty psu bank"] },
  FIN: { label: "FIN SERVICE", names: ["nifty fin service", "nifty financial services"] },
  CAPMKT: { label: "CAPITAL MKT", names: ["nifty capital mkt", "nifty capital markets"] },
  IT: { label: "IT", names: ["nifty it"] },
  AUTO: { label: "AUTO", names: ["nifty auto"] },
  HEALTH: { label: "HEALTHCARE", names: ["nifty healthcare", "nifty healthcare index", "nifty pharma"] },
  FMCG: { label: "FMCG", names: ["nifty fmcg"] },
  METAL: { label: "METAL", names: ["nifty metal"] },
  REALTY: { label: "REALTY", names: ["nifty realty"] },
  OILGAS: { label: "OIL & GAS", names: ["nifty oil and gas", "nifty oil & gas", "nifty oil gas"] },
  ENERGY: { label: "ENERGY", names: ["nifty energy"] },
  CONSDUR: { label: "CONS DURABLES", names: ["nifty consr durbl", "nifty consumer durables"] },
  DEFENCE: { label: "DEFENCE", names: ["nifty ind defence", "nifty india defence"] },
  CHEM: { label: "CHEMICALS", names: ["nifty chemicals"] },
  INFRA: { label: "INFRA", names: ["nifty infra", "nifty infrastructure"] },
  CONSUMP: { label: "CONSUMPTION", names: ["nifty consumption", "nifty india consumption"] }
};

const MEMBERS = {"PVTBANK": ["AUBANK", "AXISBANK", "BANDHANBNK", "FEDERALBNK", "HDFCBANK", "ICICIBANK", "IDFCFIRSTB", "INDUSINDBK", "KOTAKBANK", "RBLBANK", "YESBANK"], "PSUBANK": ["BANKBARODA", "BANKINDIA", "CANBK", "INDIANB", "PNB", "SBIN", "UNIONBANK"], "FIN": ["ABCAPITAL", "BAJAJFINSV", "BAJAJHLDNG", "BAJFINANCE", "CHOLAFIN", "HDFCLIFE", "ICICIGI", "IIFL", "IREDA", "IRFC", "JIOFIN", "LICHSGFIN", "LICI", "LTF", "MANAPPURAM", "MFSL", "MUTHOOTFIN", "PFC", "PNBHOUSING", "RECLTD", "SBICARD", "SBILIFE", "SHRIRAMFIN", "HUDCO", "PAYTM", "POLICYBZR"], "CAPMKT": ["360ONE", "ANGELONE", "BSE", "CAMS", "CDSL", "HDFCAMC", "KFINTECH", "MCX", "MOTILALOFS", "NUVAMA", "IEX", "ANANDRATHI"], "IT": ["COFORGE", "CYIENT", "HCLTECH", "INFY", "KPITTECH", "LTM", "MPHASIS", "NAUKRI", "OFSS", "PERSISTENT", "TATAELXSI", "TATATECH", "TCS", "TECHM", "WIPRO"], "AUTO": ["ASHOKLEY", "BAJAJ-AUTO", "BALKRISIND", "BHARATFORG", "BOSCHLTD", "EICHERMOT", "EXIDEIND", "FORCEMOT", "HEROMOTOCO", "HYUNDAI", "M&M", "MARUTI", "MOTHERSON", "SONACOMS", "TIINDIA", "TMPV", "TVSMOTOR"], "HEALTH": ["ALKEM", "APOLLOHOSP", "ASTERDM", "AUROPHARMA", "BIOCON", "CIPLA", "DIVISLAB", "DRREDDY", "FORTIS", "GLENMARK", "GRANULES", "LAURUSLABS", "LUPIN", "MANKIND", "MAXHEALTH", "PPLPHARMA", "SUNPHARMA", "SYNGENE", "TORNTPHARM", "ZYDUSLIFE"], "FMCG": ["BRITANNIA", "COLPAL", "DABUR", "GODFRYPHLP", "GODREJCP", "HINDUNILVR", "ITC", "MARICO", "NESTLEIND", "PATANJALI", "RADICO", "TATACONSUM", "UNITDSPR", "VBL", "JUBLFOOD"], "METAL": ["ADANIENT", "APLAPOLLO", "HINDALCO", "HINDCOPPER", "HINDZINC", "JINDALSTEL", "JSWSTEEL", "NATIONALUM", "NMDC", "SAIL", "TATASTEEL", "VEDL", "COALINDIA"], "REALTY": ["DLF", "GODREJPROP", "LODHA", "NBCC", "OBEROIRLTY", "PHOENIXLTD", "PRESTIGE"], "OILGAS": ["BPCL", "GAIL", "HINDPETRO", "IGL", "IOC", "OIL", "ONGC", "PETRONET", "RELIANCE"], "ENERGY": ["ADANIENSOL", "ADANIGREEN", "CESC", "JSWENERGY", "NHPC", "NTPC", "POWERGRID", "SJVN", "TATAPOWER", "TORNTPOWER", "SUZLON", "INOXWIND", "WAAREEENER", "PREMIERENE", "ENRIN"], "CONSDUR": ["AMBER", "BLUESTARCO", "CROMPTON", "DIXON", "HAVELLS", "KALYANKJIL", "PGEL", "TITAN", "VOLTAS", "ASIANPAINT", "PAGEIND"], "DEFENCE": ["BDL", "BEL", "HAL", "MAZDOCK", "SOLARINDS", "DATAPATTNS", "COCHINSHIP", "BEML"], "CHEM": ["AARTIIND", "PIIND", "SRF", "TATACHEM", "UPL", "PIDILITIND", "NAVINFLUOR", "DEEPAKNTR"], "INFRA": ["ABB", "ADANIPORTS", "AMBUJACEM", "ASTRAL", "BHARTIARTL", "BHEL", "CGPOWER", "CONCOR", "CUMMINSIND", "DALBHARAT", "GMRAIRPORT", "GRASIM", "HFCL", "IDEA", "INDIGO", "INDUSTOWER", "IRB", "KAYNES", "KEI", "LT", "NCC", "POLYCAB", "POWERINDIA", "RVNL", "SHREECEM", "SIEMENS", "SUPREMEIND", "TITAGARH", "ULTRACEMCO", "DELHIVERY"], "CONSUMP": ["ABFRL", "DMART", "ETERNAL", "INDHOTEL", "IRCTC", "NYKAA", "SWIGGY", "TRENT"]};

export const STOCK_SECTOR = Object.fromEntries(Object.entries(MEMBERS).flatMap(([id, list]) => list.map((s) => [s, id])));

const istKey = (t) => new Date(Date.parse(t) + 330 * 60000).toISOString();

// sectorData: { id: { prevClose, bars: [{t,o,h,l,c}] } } for today's session.
// Returns (symbol, side, candleTime) -> { id, label, rank, of, change } or null.
// change = sector percent move vs previous close at that candle's close, signed in the trade direction.
export function makeSectorRanker(sectorData) {
  const ids = Object.keys(sectorData || {}).filter((id) => sectorData[id]?.prevClose > 0 && sectorData[id]?.bars?.length);
  const closeAt = (id, time) => {
    let value = NaN;
    for (const bar of sectorData[id].bars) { if (Date.parse(bar.t) <= time) value = bar.c; else break; }
    return value;
  };
  return (symbol, side, candleTime) => {
    const id = STOCK_SECTOR[symbol];
    if (!id || !ids.includes(id) || ids.length < 5) return null;
    const time = Date.parse(candleTime);
    const dir = side === "BUY" ? 1 : -1;
    const changes = ids.map((sid) => ({ sid, ch: 100 * (closeAt(sid, time) / sectorData[sid].prevClose - 1) }))
      .filter((x) => Number.isFinite(x.ch));
    const mine = changes.find((x) => x.sid === id);
    if (!mine) return null;
    const rank = 1 + changes.filter((x) => dir * x.ch > dir * mine.ch).length;
    return { id, label: SECTORS[id].label, rank, of: changes.length, change: dir * mine.ch };
  };
}

export function prevCloseFromDaily(daily, today) {
  const prior = (daily || []).filter((bar) => istKey(bar.t).slice(0, 10) < today);
  return prior.length ? prior.at(-1).c : NaN;
}
