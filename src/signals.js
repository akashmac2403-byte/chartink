// BUY signals of the user's two Pine scripts, recomputed on closed 5-minute candles:
//   Script 1 "PRIME x S1 Confluence + W": PRIME BUY, S1 BUY (filters OK), TOP PICK (S1 OK by 09:30 with PRIME at/before it)
//   Script 2 "NSE Morning Movers | PRIME + S1 (fixed)": PRIME BUY, S1 BUY (filters OK), BOTH (first S1 OK by 09:40, with or after PRIME)
//   Both scripts: "W" on TOP PICK / BOTH when yesterday closed within 0.75% of its high.
// Same logic as the Oct–Nov backtests. Prices are NSE cash, so a few signals can differ from TradingView.
const ist = (t) => new Date(Date.parse(t) + 330 * 60000).toISOString();
const dayOf = (t) => ist(t).slice(0, 10);
const hm = (t) => ist(t).slice(11, 16);
const STEP = 5 * 60 * 1000;

function emaSeries(values, length) {
  const a = 2 / (length + 1);
  const out = [];
  let prev = NaN;
  for (const v of values) { prev = Number.isFinite(prev) ? a * v + (1 - a) * prev : v; out.push(prev); }
  return out;
}

function mergeBars(...lists) {
  const map = new Map();
  for (const list of lists) for (const bar of list || []) if (bar?.t) map.set(Date.parse(bar.t), bar);
  return [...map.values()].sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
}

function weekKey(day) {
  const x = new Date(day + "T00:00:00Z");
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}

// Returns [{ type, time, entry, stop, target, note }]: BUY signals of `session` on candles closed before `now`.
// Upstox candles differ slightly from TradingView's (volume of the first candle, ATR). A signal that the
// exact rules miss by at most 10% is still returned, marked near: true, so it is shown with "≈".
export function evaluateSignals(args) {
  const exact = computeSignals(args, 1);
  const key = (x) => x.type + " " + x.time;
  const have = new Set(exact.map(key));
  const near = computeSignals({ ...args, explain: null }, 0.9).filter((x) => !have.has(key(x)))
    .map((x) => ({ ...x, near: true, note: x.note + " · near match (within 10% of the Pine rules)" }));
  return [...exact, ...near];
}

function computeSignals({ dailyBars, fiveMinute, niftyFiveMinute, session, now = new Date(), explain = null }, tol = 1) {
  const done = now.getTime();
  const all = mergeBars(fiveMinute).filter((bar) => Date.parse(bar.t) + STEP <= done && dayOf(bar.t) <= session);
  const cur = all.filter((bar) => dayOf(bar.t) === session);
  const note = (x) => { if (explain) explain.push(x); };
  if (!cur.length || hm(cur[0].t) !== "09:15") { note({ why: "today's first candle is not 09:15 (" + (cur[0] ? hm(cur[0].t) : "none") + ")" }); return []; }
  const P = (dailyBars || []).filter((bar) => dayOf(bar.t) < session);
  if (P.length < 60) { note({ why: "only " + P.length + " daily candles (need 60)" }); return []; }
  const idxOf = new Map(all.map((bar, i) => [bar.t, i]));
  const e20 = emaSeries(all.map((bar) => bar.c), 20);
  const atr = [];
  {
    let prev = NaN;
    all.forEach((bar, i) => {
      const tr = i ? Math.max(bar.h - bar.l, Math.abs(bar.h - all[i - 1].c), Math.abs(bar.l - all[i - 1].c)) : bar.h - bar.l;
      prev = Number.isFinite(prev) ? (prev * 13 + tr) / 14 : tr;
      atr.push(prev);
    });
  }
  const prevDay = P.at(-1);
  const pdh = prevDay.h, pdl = prevDay.l, pdc = prevDay.c;
  const last252 = P.slice(-252);
  const h52 = Math.max(...last252.map((b) => b.h)), l52 = Math.min(...last252.map((b) => b.l));
  let ath = -Infinity, atl = Infinity;
  for (const b of P) { if (b.h > ath) ath = b.h; if (b.l < atl) atl = b.l; }
  const rng = (b) => b.h - b.l;
  const nr4 = rng(prevDay) <= Math.min(...P.slice(-4).map(rng));
  const nr7 = rng(prevDay) <= Math.min(...P.slice(-7).map(rng));
  const P60 = P.slice(-60).map((b) => [weekKey(dayOf(b.t)), dayOf(b.t).slice(0, 7), b]);
  const lastWeek = P60.filter((x) => x[0] < weekKey(session)).at(-1)?.[0];
  const pw = P60.filter((x) => x[0] === lastWeek).map((x) => x[2]);
  const pwh = Math.max(...pw.map((b) => b.h));
  const lastMonth = P60.filter((x) => x[1] < session.slice(0, 7)).at(-1)?.[1];
  const pm = P60.filter((x) => x[1] === lastMonth).map((x) => x[2]);
  const pmh = Math.max(...pm.map((b) => b.h));
  const priorDays = [...new Set(all.map((bar) => dayOf(bar.t)))].filter((d) => d < session).slice(-20);
  const opens = priorDays.map((d) => all.find((bar) => dayOf(bar.t) === d))
    .filter((bar) => bar && hm(bar.t) === "09:15" && bar.v > 0).map((bar) => bar.v);
  const openAvg = opens.length >= 5 ? opens.reduce((a, x) => a + x, 0) / opens.length : NaN;
  const gap = 100 * (cur[0].o / pdc - 1);
  const gapDown = cur[0].o < pdc;

  // NIFTY context for the S1 filter
  const nAll = mergeBars(niftyFiveMinute).filter((bar) => dayOf(bar.t) <= session);
  const nE = emaSeries(nAll.map((bar) => bar.c), 20);
  const nOpen = nAll.find((bar) => dayOf(bar.t) === session)?.o;
  const nmap = new Map(nAll.map((bar, i) => [bar.t, { c: bar.c, e: nE[i], o: nOpen }]));

  // ---- PRIME BUY (first one of the day, candles up to 10:25)
  const PRM = [];
  {
    let oH = NaN, oI = -1, oBV = false;
    for (let j = 0; j < cur.length && !PRM.length; j++) {
      const b = cur[j];
      const t = hm(b.t);
      if (t > "10:25") break;
      const gi = idxOf.get(b.t);
      if (gi < 25) { note({ t, prime: "not enough earlier candles" }); continue; }
      const pb = all[gi - 1];
      const r = b.h - b.l;
      const body = r > 0 ? Math.abs(b.c - b.o) / r : 0;
      const bl = r > 0 ? (b.c - b.l) / r : 0;
      const ma20 = all.slice(gi - 20, gi).reduce((a, x) => a + x.v, 0) / 20;
      const isO = t === "09:15";
      const rv = b.v / (isO && Number.isFinite(openAvg) ? openAvg : ma20);
      const pr10 = all.slice(gi - 10, gi).reduce((a, x) => a + (x.h - x.l), 0) / 10;
      const pr5 = all.slice(gi - 5, gi).reduce((a, x) => a + (x.h - x.l), 0) / 5;
      const pATR = atr[gi - 1];
      if (isO) { oH = b.h; oI = j; oBV = b.c > b.o && b.c > pdh && (b.c - pdh) / pdh * 100 <= 2 / tol; }
      const fx = (v) => Math.round(v * 100) / 100;
      const info = { t, prime: null, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, volRatio: fx(rv), pdh, openHigh: oH, openCandleOK: oBV,
        ema20: fx(e20[gi]), bodyPct: fx(100 * body), closeInRangePct: fx(100 * bl), riskPct: fx(100 * (b.c - b.l) / b.c) };
      if (!(b.c > b.o)) { note({ ...info, prime: "red candle" }); continue; }
      if (!(rv >= 2 * tol)) { note({ ...info, prime: "volume only " + fx(rv) + "x of 20-candle average (need 2x)" }); continue; }
      const cross = (L) => b.c > L && pb.c <= L;
      let fresh = null;
      for (const [name, L] of [["PDH", pdh], ["PWH", pwh], ["PMH", pmh]]) {
        if (Number.isFinite(L) && cross(L) && (!fresh || L > fresh[1])) fresh = [name, L];
      }
      const ext = (L) => b.c - L <= pATR * 1.5 / tol;
      const routes = [];
      if (isO && fresh && rv >= 2.5 * tol && ext(fresh[1])) routes.push("OPENING");
      if (oI >= 0 && j > oI && oBV && cross(oH) && ext(oH)) routes.push("FOLLOW");
      if ((nr4 || nr7) && cross(pdh) && ext(pdh)) routes.push("NR");
      if (fresh && r >= 1.5 * tol * pr5 && rv >= 2.5 * tol && ext(fresh[1])) routes.push("MASTER");
      if (fresh && r >= 1.3 * tol * pr10 && ext(fresh[1])) routes.push("BREAK");
      const fails = [];
      if (!routes.length) fails.push("no route: " + [
        fresh ? null : "no fresh break of PDH/PWH/PMH",
        oI >= 0 && j > oI ? (oBV ? (cross(oH) ? (ext(oH) ? null : "too far above opening high") : "did not cross opening high " + oH) : "opening candle not OK for FOLLOW (needs green and close 0-2% above PDH " + pdh + ")") : "FOLLOW only after 09:15"
      ].filter(Boolean).join("; "));
      if (body < 0.5 * tol) fails.push("body " + fx(100 * body) + "% (need 50%)");
      if (bl < 0.65 * tol) fails.push("close at " + fx(100 * bl) + "% of range (need 65%)");
      if (!(b.c > e20[gi])) fails.push("close below EMA20 " + fx(e20[gi]));
      const risk = 100 * (b.c - b.l) / b.c;
      if (risk > 2 / tol || !(risk > 0)) fails.push("risk " + fx(risk) + "% (max 2%)");
      if (fails.length) { note({ ...info, prime: fails.join(" | "), routes }); continue; }
      note({ ...info, prime: "PRIME BUY (" + routes[0] + ")" });
      PRM.push({ j, t, entry: b.c, stop: b.l, route: routes[0] });
    }
  }

  // ---- S1: master candle, then trigger on the next inside / breakout candle. Both sides are tracked so a
  // SELL setup replaces a pending BUY exactly as in the Pine script; only BUY triggers are returned.
  const S1 = [];
  {
    let pend = null, pmst = null, retested = false;
    for (let j = 0; j < cur.length; j++) {
      const b = cur[j];
      const gi = idxOf.get(b.t);
      if (gi < 20) continue;
      const pb = all[gi - 1];
      const avg = all.slice(gi - 19, gi + 1).reduce((a, x) => a + x.v, 0) / 20;
      const rv = b.v / avg;
      const st = rv >= 6.5 * tol ? 3 : rv >= 4 * tol ? 2 : rv >= 2 * tol ? 1 : 0;
      const up = (b.c > pdh && pb.c <= pdh) || (b.c > h52 && pb.c <= h52) || (b.c > ath && pb.c <= ath);
      const dn = (b.c < pdl && pb.c >= pdl) || (b.c < l52 && pb.c >= l52) || (b.c < atl && pb.c >= atl);
      if (gapDown && b.h >= pdl) retested = true;
      const retestReject = gapDown && retested && b.h >= pdl && b.c < pdl;
      const mB = b.c > b.o && st >= 1 && up;
      const mS = b.c < b.o && st >= 1 && (!gapDown || retested) && (dn || retestReject);
      if (pend && j > pend.ready) {
        const stopped = pend.dir === 1 ? b.l <= pend.stop : b.h >= pend.stop;
        if (stopped) pend = null;
        else if ((pend.dir === 1 && b.c > pend.trig) || (pend.dir === -1 && b.c < pend.trig)) {
          if (pend.dir === 1) {
            const nn = nmap.get(b.t);
            const nch = nn && nn.o ? 100 * (nn.c / nn.o - 1) : NaN;
            const rs = 100 * (b.c / pdc - 1) - nch;
            const aligned = nn && nn.c > nn.e && nch >= -0.2 / tol;
            const ok = gap < 1.5 / tol && j < 45 && pend.st >= 2 && Boolean(aligned || rs >= 2 * tol);
            S1.push({ j, t: hm(b.t), ok, entry: b.c, stop: pend.stop, stars: pend.st });
          }
          pend = null;
        }
      }
      if (pmst && j > 0) {
        const pv = cur[j - 1];
        const inside = b.h <= pv.h && b.l >= pv.l;
        const higher = b.h > pv.h && b.l >= pv.l;
        const lower = b.l < pv.l && b.h <= pv.h;
        if (pmst.dir === 1 && (inside || higher)) pend = { dir: 1, st: pmst.st, ready: j, trig: inside ? pv.h : b.h, stop: b.l };
        else if (pmst.dir === -1 && ((inside && b.c < b.o) || lower)) pend = { dir: -1, st: pmst.st, ready: j, trig: inside ? pv.l : b.l, stop: b.h };
      }
      pmst = mB ? { dir: 1, st } : mS ? { dir: -1, st } : null;
    }
  }

  // W = yesterday closed within 0.75% of its own high (both scripts tag TOP PICK / BOTH with it)
  const priorW = pdc > 0 && 100 * (pdh - pdc) / pdc <= 0.75;
  const out = [];
  const add = (type, s, note, w = false) => {
    const r = s.entry - s.stop;
    out.push({ type, time: s.t, entry: s.entry, stop: s.stop, target: s.entry + 2 * r, note: note + (w ? " · W: yesterday closed near its high" : ""), w });
  };
  for (const p of PRM) add("PRIME BUY", p, p.route);
  for (const s of S1) if (s.ok) add("S1 BUY", s, s.stars + "★");
  for (const s of S1) {
    if (!s.ok || s.t > "09:30") continue;
    const p = PRM.find((x) => x.j <= s.j);
    if (p) add("TOP PICK", s, "PRIME " + p.t + " + S1", priorW);
  }
  // Script 2: BOTH only when the day's first S1 BUY (filters OK, 09:15-09:45 window) comes with or after PRIME.
  // Entry = that S1 candle's close, SL = S1 stop (backtest: PRIME-after-S1 cases lost 3 of 3).
  const pB = PRM.find((x) => x.t <= "09:40");
  const sB = S1.find((x) => x.ok && x.t <= "09:40");
  if (pB && sB && sB.j >= pB.j) add("BOTH", sB, "PRIME " + pB.t + " + S1 " + sB.t, priorW);
  return out;
}
