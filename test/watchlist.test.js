// node test/watchlist.test.js — checks each of the 6 rules with synthetic candles.
import assert from "node:assert/strict";
import { evaluateWatchlist } from "../src/watchlist.js";

const start = Date.parse("2026-11-26T09:15:00+05:30");
const yStart = Date.parse("2026-11-25T09:15:00+05:30");
const bar = (time, o, h, l, c, v) => ({ t: new Date(time).toISOString(), o, h, l, c, v });
// Yesterday: 75 flat candles around 100, volume 1000, high 101.
const history = Array.from({ length: 75 }, (_, i) => bar(yStart + i * 300000, 100, 100.5, 99.5, 100, 1000));
const daily = [{ t: "2026-11-25T00:00:00+05:30", o: 100, h: 101, l: 99, c: 100, v: 75000 }];
const now = new Date(start + 2 * 300000 + 1000);

function run(today) {
  return evaluateWatchlist({ dailyBars: daily, historicalFiveMinute: history, currentFiveMinute: today, now })?.hits.map((h) => h.time) || [];
}
const first = bar(start, 100, 100.8, 99.8, 100.5, 1500);   // below yesterday's high 101 -> no hit
const good = (o, h, l, c, v) => [first, bar(start + 300000, o, h, l, c, v)];

assert.deepEqual(run(good(100.5, 101.6, 100.4, 101.5, 5000)), ["09:20"], "all six rules pass");
assert.deepEqual(run(good(100.5, 101.6, 100.4, 101.5, 1500)), [], "rule 2: volume not > 2x average");
assert.deepEqual(run(good(100.5, 100.8, 100.4, 100.7, 5000)), [], "rule 3: close not above today's high so far");
assert.deepEqual(run(good(100.5, 110, 100.4, 101.5, 5000)), [], "rule 4: close below 0.95 x high");
assert.deepEqual(run(good(101.6, 101.7, 100.4, 101.5, 5000)), [], "rule 5: red candle");
// Rule 6: close <= previous close (previous candle closed higher).
assert.deepEqual(run([bar(start, 100, 102.2, 99.8, 102, 1500), bar(start + 300000, 101, 102.4, 100.9, 101.9, 5000)]), [], "rule 6");
// Rule 1: falling trend keeps price under EMA 20.
const down = Array.from({ length: 75 }, (_, i) => bar(yStart + i * 300000, 130 - i * 0.4, 130.2 - i * 0.4, 129.4 - i * 0.4, 129.6 - i * 0.4, 1000));
const r1 = evaluateWatchlist({ dailyBars: [{ ...daily[0], h: 100 }], historicalFiveMinute: down, now,
  currentFiveMinute: [bar(start, 100, 100.2, 99.9, 100.1, 1000), bar(start + 300000, 100.1, 100.6, 100, 100.5, 5000)] });
assert.deepEqual(r1.hits, [], "rule 1: close below EMA 20");
// The forming candle (not closed yet) is ignored.
assert.deepEqual(evaluateWatchlist({ dailyBars: daily, historicalFiveMinute: history, now: new Date(start + 300000 + 60000),
  currentFiveMinute: good(100.5, 101.6, 100.4, 101.5, 5000) }).hits, [], "open candle ignored");
console.log("watchlist tests passed");
