# Chartink Watchlist Scanner (Upstox · Render Free)

A single-panel scanner for active NSE F&O stocks. On every closed 5-minute candle, it lists the stocks that pass the Chartink screener, with each stock's sector and that sector's gainer rank.

## Rules (all six must pass on a closed 5-minute candle)

1. Close > EMA 20 of 5-minute closes
2. Volume > 2 × average volume of the previous 20 five-minute candles
3. Close > today's high up to the previous candle (on the 09:15 candle, yesterday's high is used)
4. Close ≥ candle High × 0.95
5. Close > Open
6. Close > previous 5-minute close

These match the Chartink screener `[0] 5 minute Close > Ema(Daily Close,20)`, `Volume > Sma(Daily Volume,20) * 2`, `Close > [-1] Max(5, Daily High)`, `Close >= High * 0.95`, `Close > Open`, `Close > [-1] Close`. On the 5-minute timeframe Chartink reads the "Daily" fields as a 5-minute series.

Data is NSE cash (Upstox NSE_EQ), not futures, so one to three extra or missing stocks per candle can happen because of the volume rule.

## Panel

- **Candle** selector lists 09:15–15:25 in five-minute steps. After market hours it defaults to **09:25**. Select a candle and press **Scan**; only that candle's matches are shown. There is no all-window view.
- During market hours, the initial view and automatic scans follow the latest completed candle until you manually select a time. Your manual selection stays pinned while automatic data updates continue.
- Candle time = candle start, as on Chartink. "09:25" is ready at about 9:30.
- **Sector · gainer rank:** the stock's NSE sector index and its position among 17 sector indices by % change vs previous close at that candle (#1 = top gainer). The rank is green when it is top-5 and the sector is up. It is red when the sector is down.
- **Auto scan** is on by default. It runs about 20 seconds after every 5-minute close while the page is open, including the 15:25 candle at 15:30:20 IST. Turn the checkbox off to pause it.
- A previously fetched candle is shown from the browser cache when you press Scan, without repeating 218 Upstox calls. Initial history collection takes a few minutes. Each live refresh fetches one intraday response per stock; the shared queue spaces those requests by 200 ms, so a full 218-stock refresh takes at least about 44 seconds.
- **Alerts + sound** beeps and notifies for new stocks on the latest candle.

## Deploy on Render

1. Upload all files in this folder to the root of a new GitHub repository. Upload the extracted files, not the ZIP itself.
2. Render → **New → Web Service** → connect the repository.
   - Instance: **Free**
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
3. In Upstox **My Apps**, create an app or edit an existing one. Set its **Redirect URL** to `https://<your-render-host>/auth/callback`.
4. In Render → **Environment**, add these three keys:

   | Key | Value |
   | --- | --- |
   | `UPSTOX_API_KEY` | API key of that Upstox app |
   | `UPSTOX_API_SECRET` | API secret of that app |
   | `UPSTOX_REDIRECT_URL` | Exactly the same `https://<your-render-host>/auth/callback` |

   Never commit credentials to GitHub.
5. Deploy, open the site, and click **Connect Upstox**.
   - The first visit each day downloads 7 days of 5-minute candles and 20 days of daily candles for every F&O stock and sector index. This is the range in the preserved `api/history.js`. It is paced to respect Upstox limits and takes a few minutes.
   - After that, each scan is about 6 Upstox requests.
   - Outside market hours, the panel shows the last trading session from cached candles.

If you use the same Upstox app as another scanner, add this site's callback URL to that app. Alternatively, create a separate Upstox app.

## Files

- `server.js`: HTTP server and routes
- `lib/oauth.js`: Upstox login; the token is kept in an encrypted HTTP-only cookie
- `lib/server.js`: rate-limited Upstox client
- `api/universe.js`: active F&O stock list and sector index keys
- `api/history.js`: 7-day 5-minute candles and 20-day daily candles
- `api/intraday.js`: today's 5-minute candles for stocks and sector indices
- `src/watchlist.js`: the six rules
- `src/sectors.js`: stock → sector map and gainer rank
- `src/app.js`: the panel
- `test/watchlist.test.js`: rule tests. Run them with `npm test`.
- `test/routes.test.js`: in-process HTTP route checks.

The supplied archive does not include cached Upstox candle fixtures for 26 and 27 Nov 2026, so the specific historical symbol lists need verification with those session candles after connecting Upstox. The synthetic tests cover all six rule checks and closed-candle timing.
