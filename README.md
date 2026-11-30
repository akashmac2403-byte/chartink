# Chartink Watchlist Scanner — v2.0.0 LIVE

Server-side live scanner for the 6-rule Chartink 5-minute watchlist + PRIME / S1 Pine signals (NSE F&O, Upstox data).

## How it works
1. **Login once every morning** (Connect Upstox). The server keeps the token for the day.
2. **History once a day**: 27 days of 5-minute candles + daily candles since 2000 for every F&O stock, NIFTY and
   17 sector indices (~950 Upstox calls, 2-4 minutes). Started automatically after login; reused all day.
3. **Live**: every minute (hh:mm:07) the server makes ONE OHLC Quotes V3 call (interval I1) for all instruments,
   builds each 5-minute candle itself (volume from the day-volume difference), and scans ~8 s after each
   5-minute close. Any candle it cannot build is repaired from Upstox intraday candles.
4. **Browsers only listen** (`/api/stream`, Server-Sent Events). Refreshing or opening several tabs / devices
   never calls Upstox. "Re-check" re-runs the rules on loaded candles (no Upstox call).
5. Started late (after 09:20)? The server first fetches today's closed candles once, then goes live.
6. Render free plan: the server pings itself every 10 minutes in market hours so it does not sleep.

## Render environment
`UPSTOX_API_KEY`, `UPSTOX_API_SECRET`, `UPSTOX_REDIRECT_URL` (= https://<this-site>/auth/callback). Optional:
`PUBLIC_URL`, `DATA_DIR`.

## Tests
`npm test` — rule tests + live engine against a mock Upstox server (on-time and late login).

## Roll back
Redeploy the previous commit (v1.2.0) from Render → Manual Deploy → pick the older commit.

## v2.1.0 – no more Upstox limit trouble
- Every Upstox call is counted. Normal calls wait until they fit under 10/second, 400/minute and 1700 per 30 minutes
  (Upstox allows 50 / 500 / 2000), so Upstox never answers "too many requests". The live calls (1-2 a minute) always go first.
- First load: 3 calls per stock instead of 4 (all-time high/low now comes from one monthly-candle call).
- After the close the server keeps today's candles. Next morning it only fetches each stock's official daily candle:
  1 call per stock (~240 calls, under a minute) instead of the full download.
- The server stays awake Monday 08:30 → Friday 16:00 (~450 of Render's 750 free hours) so that saved data survives the night.
  `KEEP_AWAKE=market` = only market hours (then every morning is a full load), `KEEP_AWAKE=always` = 24×7.
- If today's candles (late login / restart) can't all be fetched, it no longer gives up: it retries every 2 minutes by itself.

## v2.1.2
- `/api/why?symbol=XYZ` shows, candle by candle, which PRIME rule passed or failed.
- Signals that miss the Pine rules by at most 10% (volume, ATR distance, body, gap, RS…) are shown with "≈" and in
  italics below the exact ones, because Upstox candles differ slightly from TradingView's. Exact signals stay as before.

## v2.1.3 – 09:15 candle without the pre-open trade
Upstox puts the pre-open auction trade into the 09:15 candle; TradingView (RTH) does not. Example BOSCHLTD 30 Nov:
Upstox O 49,955 H 49,955 (red candle) vs TradingView O 49,700 H 49,850 (green) – so PRIME "FOLLOW OPEN HIGH" was missed.
The server now reads every stock's price at 09:14:30 (pre-open price) and 09:15:05 (first regular price). If the
09:15 open equals the pre-open price it is replaced by the 09:15:05 price, and a high / low made only by the pre-open
print is removed. Needs the server running (Upstox connected) before 09:14.
- v2.1.4: if 09:15:05 was missed (late login, restart), the 09:15 candle is corrected from Upstox 1-minute candles
  (only for 09:20 / 09:25 watchlist stocks, ~1 call each). That open is an estimate, so those signals show "≈".
- v2.1.6: matched to "NSE Morning Movers | PRIME + S1 (fixed)": BOTH only when the day's first S1 BUY comes with or
  after PRIME (by 09:40). "W" shown on TOP PICK / BOTH when yesterday closed within 0.75% of its high (both scripts).
