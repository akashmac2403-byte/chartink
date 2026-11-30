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
