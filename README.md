# Chartink Watchlist Scanner (Upstox · Render Free)

A single-panel scanner for active NSE F&O stocks. On every closed 5-minute candle, it lists the stocks that pass the Chartink screener, with each stock's sector and that sector's gainer rank.

## Rules (all six must pass on a closed 5-minute candle)

1. Close > EMA 20 of 5-minute closes
2. Volume > 2 × average volume of the previous 20 five-minute candles
3. Close > today's high up to the previous candle (on the 09:15 candle, yesterday's high is used)
4. Close ≥ candle High × 0.95
5. Close > Open
6. Close > previous 5-minute close

These match the Chartink screener `[0] 5 minute Close > Ema(Daily Close,20)`, `Volume > Sma(Daily Volume,20) * 2`, `Close > [-1] Max(5, Daily High)`, `Close >= High * 0.95`, `Close > Open`, `Close > [-1] Close`. On the 5-minute timeframe Chartink reads the "Daily" fields as a 5-minute series. Checked against Chartink lists for 26 Nov 09:20 (8 of 8) and 27 Nov 09:25 (all stocks in the data).

Data is NSE cash (Upstox NSE_EQ), not futures, so one to three extra or missing stocks per candle can happen because of the volume rule.

## App on iPhone and Mac (v1.3)

The scanner installs as an app. It opens full screen from its own icon, and every Render deploy updates it automatically. No App Store is needed.

- **iPhone (iOS 16.4 or later):**
  1. Open the site in **Safari**.
  2. Tap Share → **Add to Home Screen** → Add.
  3. Open **Watchlist** from the home screen.
- **Mac:**
  - **Safari (macOS 14 or later):** File → **Add to Dock**.
  - **Chrome:** ⋮ menu → Cast, save and share → **Install page as app**.
- **Connect Upstox inside the app:**
  1. Tap Connect Upstox. The login opens in Safari.
  2. When the page shows "Upstox connected", switch back to the app.
  3. The app picks up the login within a few seconds through a one-time hand-off, which expires in 10 minutes.
- **Alerts on iPhone:**
  1. Turn on **Alerts + sound** inside the installed app.
  2. Allow notifications.
  - Notifications only work in the home-screen app, not in a Safari tab.
  - iPhone pauses web apps in the background. Keep the app open on screen during 09:15–09:45 so auto scan and alerts keep running.

## Signal panel (v1.2)

- A second table below the watchlist. It lists stocks that the watchlist scanned on the **09:20 or 09:25 candle** and that also got a **BUY** from either Pine script on the **09:20 or 09:25 candle**:
  - **PRIME BUY**: both scripts.
  - **S1 BUY**: filters OK, both scripts.
  - **TOP PICK**: Script 1. An S1 OK signal by 09:30 with a PRIME BUY at or before it.
  - **BOTH**: Script 2. PRIME and S1 OK, both by 09:40.
- Each row shows the stock's sector and gainer rank, the scan candle and all signals.
- **Entry / SL / Target 1:2** come from the strongest signal, in this order: TOP PICK, then BOTH, then S1, then PRIME.
- Rows with TOP PICK or BOTH are green.
- **Alerts + sound** also fires when a new stock enters this panel.
- The Pine logic is recomputed in `src/signals.js`, the same port used in the Oct–Nov backtests. It is checked on 26 Nov: BSE and MCX S1 BUY at 09:25, with entry and SL the same as on TradingView. Data is NSE cash, so a few signals can differ from the chart.
- History now covers 27 days of 5-minute candles and daily candles since 2000, which PRIME and S1 need. Because of this, the first load each day takes a few minutes (about 4 Upstox requests per stock).

## Panel

- **% NOW** is the stock's latest price vs the previous day's close, green when up and red when down. It refreshes on every scan. **LTP** is that latest price. Hover the % to see both.

- **Candle** selector:
  - **Latest candle** (default) shows the stocks that passed on the latest candle.
  - Pick any time of today to see that candle's list.
  - **All today** shows each stock once, at its first hit.
- Candle time = candle start, as on Chartink. "09:25" is ready at about 9:30.
- **Sector · gainer rank:** the stock's NSE sector index and its position among 17 sector indices by % change vs previous close at that candle (#1 = top gainer). The rank is green when it is top-5 and the sector is up. It is red when the sector is down.
- **Auto scan** runs about 20 seconds after every 5-minute close.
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
   - The first visit each day downloads 27 days of 5-minute candles and daily candles since 2000 for every F&O stock and sector index. This is paced to respect Upstox limits and takes a few minutes.
   - After that, each scan is about 6 Upstox requests.
   - Outside market hours, the panel shows the last trading session from cached candles.

If you use the same Upstox app as another scanner, add this site's callback URL to that app. Alternatively, create a separate Upstox app.

## Files

- `server.js`: HTTP server and routes
- `lib/oauth.js`: Upstox login; the token is kept in an encrypted HTTP-only cookie
- `lib/server.js`: rate-limited Upstox client
- `api/universe.js`: active F&O stock list and sector index keys
- `api/history.js`: 27-day 5-minute candles and daily candles since 2000
- `api/intraday.js`: today's 5-minute candles for stocks and sector indices
- `src/watchlist.js`: the six rules
- `src/signals.js`: PRIME / S1 / TOP PICK / BOTH BUY signals of the two Pine scripts
- `src/sectors.js`: stock → sector map and gainer rank
- `src/app.js`: the panel
- `test/watchlist.test.js`: rule tests. Run them with `npm test`.
- `manifest.webmanifest`, `sw.js`, `icons/`: installable app (name, icon, notifications, offline shell)
