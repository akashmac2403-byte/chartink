"""NSE F&O underlying equity scanner. All times are Asia/Kolkata."""
import asyncio
import gzip
import json
import os
import sqlite3
import time as clock
from datetime import datetime, timedelta, time
from pathlib import Path
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx

IST = ZoneInfo("Asia/Kolkata")
BOD_URL = "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz"
API = "https://api.upstox.com"
WINDOWS = tuple(f"09:{m:02d}" for m in range(20, 50, 5))
DATA_DIR = Path(os.getenv("DATA_DIR", "./data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB = DATA_DIR / "signals.db"


def now():
    return datetime.now(IST)


def display_date(current=None):
    """Use the current weekday, or the most recent weekday over a weekend."""
    current = current or now()
    day = current.date()
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day.isoformat()


def connect():
    db = sqlite3.connect(DB, timeout=30)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("""CREATE TABLE IF NOT EXISTS signals (
        date TEXT NOT NULL, candle_till TEXT NOT NULL, symbol TEXT NOT NULL,
        instrument_key TEXT NOT NULL, close REAL NOT NULL, volume INTEGER NOT NULL,
        daily_ema20 REAL NOT NULL, daily_vol_sma20 REAL NOT NULL,
        prior_5d_high REAL NOT NULL, candle_high REAL NOT NULL, candle_open REAL NOT NULL,
        prev_5m_close REAL NOT NULL, detected_at TEXT NOT NULL,
        PRIMARY KEY(date,candle_till,instrument_key))""")
    db.execute("""CREATE TABLE IF NOT EXISTS scans (
        date TEXT NOT NULL, candle_till TEXT NOT NULL, scanned INTEGER NOT NULL,
        matched INTEGER NOT NULL, errors INTEGER NOT NULL, finished_at TEXT NOT NULL,
        PRIMARY KEY(date,candle_till))""")
    db.execute("""CREATE TABLE IF NOT EXISTS processed (
        date TEXT NOT NULL, candle_till TEXT NOT NULL, instrument_key TEXT NOT NULL,
        PRIMARY KEY(date,candle_till,instrument_key))""")
    db.commit()
    return db


def universe(records):
    # Derivative membership from stock FUT contracts, prices from cash equities.
    underlying = {r.get("underlying_key") for r in records if r.get("segment") == "NSE_FO"
                  and r.get("instrument_type") == "FUT" and r.get("underlying_type") == "EQUITY"}
    return {r["instrument_key"]: r["trading_symbol"] for r in records
            if r.get("segment") == "NSE_EQ" and r.get("instrument_type") == "EQ"
            and r.get("instrument_key") in underlying and r.get("trading_symbol")}


def ema20(values):
    value = values[0]
    for close in values[1:]:
        value += (close - value) * (2 / 21)
    return value


def candle_time(row):
    return datetime.fromisoformat(row[0].replace("Z", "+00:00")).astimezone(IST)


def evaluate(daily_rows, intraday_rows, date, till, prior_bar=None):
    """Return metrics for one fully closed bar, or None. Upstox timestamps bar starts."""
    day = datetime.fromisoformat(date).date()
    daily = sorted((r for r in daily_rows if candle_time(r).date() < day), key=candle_time)
    if len(daily) < 20:
        return None
    opening = (datetime.combine(day, time.fromisoformat(till), IST) - timedelta(minutes=5))
    bars = sorted((r for r in intraday_rows if candle_time(r).date() == day
                   and candle_time(r).time() >= time(9, 15)
                   and candle_time(r) <= opening), key=candle_time)
    if not bars or candle_time(bars[-1]) != opening:
        return None
    row = bars[-1]
    previous = bars[-2] if len(bars) >= 2 else prior_bar
    if previous is None:
        return None
    closes = [float(r[4]) for r in daily]
    ema = ema20(closes)
    avg_volume = sum(float(r[5]) for r in daily[-20:]) / 20
    prior_high = max(float(r[2]) for r in daily[-5:])
    close, high, op, vol = float(row[4]), float(row[2]), float(row[1]), int(row[5])
    if not (close > ema and vol > 2 * avg_volume and close > prior_high
            and close >= .95 * high and close > op and close > float(previous[4])):
        return None
    return dict(close=close, volume=vol, daily_ema20=ema, daily_vol_sma20=avg_volume,
                prior_5d_high=prior_high, candle_high=high, candle_open=op,
                prev_5m_close=float(previous[4]))


class Scanner:
    def __init__(self):
        self.token = None
        self.token_day = None
        self.running = False
        self.status = "Upstox login pending"
        self.total = 0
        self.progress = 0
        self.errors = 0
        self.last_error = ""
        self._lock = asyncio.Lock()
        self._daily_cache = {}
        self._attempted = {}
        self._rate_lock = asyncio.Lock()
        self._next_request = 0.0
        self._pause_until = 0.0

    def authorized(self):
        return bool(self.token and self.token_day == now().date().isoformat())

    async def rate_slot(self):
        # One process-wide allowance for all historical/intraday requests.
        async with self._rate_lock:
            wait = max(self._next_request, self._pause_until) - clock.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            self._next_request = clock.monotonic() + 0.4  # at most 150/minute

    async def rate_pause(self, retry_after=None):
        try:
            seconds = min(max(float(retry_after), 75), 180)
        except (ValueError, TypeError):
            seconds = 75
        async with self._rate_lock:
            self._pause_until = max(self._pause_until, clock.monotonic() + seconds)
        self.status = f"Upstox rate limit · pausing {int(seconds)}s, then resuming"

    async def fetch(self, client, url, token=None):
        for attempt in range(5):
            if token:
                await self.rate_slot()
            response = await client.get(url, headers={"Authorization": f"Bearer {token}"} if token else {})
            if response.status_code == 429:
                await self.rate_pause(response.headers.get("Retry-After"))
                continue
            if response.status_code in (500, 502, 503, 504):
                await asyncio.sleep(min(2 ** attempt * 2, 16))
                continue
            response.raise_for_status()
            return response
        response.raise_for_status()

    async def instruments(self, client):
        response = await self.fetch(client, BOD_URL)
        raw = response.content
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        return universe(json.loads(raw))

    async def scan(self, date, till=None):
        if (till is not None and till not in WINDOWS) or not self.authorized():
            return
        windows = (till,) if till else WINDOWS
        async with self._lock:
            for window in windows:
                self._attempted[(date, window)] = now()
            self.running = True
            self.status = f"Scanning {date} · {till or 'all six windows'}"
            self.progress = self.errors = self.total = 0
            self.last_error = ""
            try:
                async with httpx.AsyncClient(timeout=25, follow_redirects=True) as client:
                    stocks = await self.instruments(client)
                    self.total = len(stocks)
                    if not stocks:
                        raise RuntimeError("No stock futures underlyings in today's NSE instrument file")
                    semaphore = asyncio.Semaphore(5)
                    start = (datetime.fromisoformat(date) - timedelta(days=65)).date().isoformat()
                    yesterday = (datetime.fromisoformat(date) - timedelta(days=1)).date().isoformat()

                    async def one(key, symbol):
                        async with semaphore:
                            try:
                                with connect() as db:
                                    completed = {r[0] for r in db.execute(
                                        "SELECT candle_till FROM processed WHERE date=? AND instrument_key=?",
                                        (date, key))}
                                pending = [w for w in windows if w not in completed]
                                if not pending:
                                    return
                                encoded = quote(key, safe="")
                                cache_key = (date, key)
                                daily = self._daily_cache.get(cache_key)
                                if daily is None:
                                    url = f"{API}/v3/historical-candle/{encoded}/days/1/{yesterday}/{start}"
                                    daily = (await self.fetch(client, url, self.token)).json()["data"]["candles"]
                                    self._daily_cache[cache_key] = daily
                                if date == now().date().isoformat():
                                    url = f"{API}/v3/historical-candle/intraday/{encoded}/minutes/5"
                                else:
                                    url = f"{API}/v3/historical-candle/{encoded}/minutes/5/{date}/{date}"
                                bars = (await self.fetch(client, url, self.token)).json()["data"]["candles"]
                                prior_bar = None
                                if "09:20" in pending and daily:
                                    prior_date = candle_time(max(daily, key=candle_time)).date().isoformat()
                                    prev_url = (f"{API}/v3/historical-candle/{encoded}/minutes/5/"
                                                f"{prior_date}/{prior_date}")
                                    prior_bars = (await self.fetch(client, prev_url, self.token)).json()["data"]["candles"]
                                    if prior_bars:
                                        prior_bar = max(prior_bars, key=candle_time)
                                for window in pending:
                                    opening = datetime.combine(datetime.fromisoformat(date).date(),
                                        time.fromisoformat(window), IST) - timedelta(minutes=5)
                                    if not any(candle_time(b) == opening for b in bars):
                                        raise RuntimeError(f"{window} closed candle not available yet")
                                with connect() as db:
                                    for window in pending:
                                        result = evaluate(daily, bars, date, window, prior_bar)
                                        if result:
                                            db.execute("""INSERT OR IGNORE INTO signals
                                                (date,candle_till,symbol,instrument_key,close,volume,daily_ema20,
                                                 daily_vol_sma20,prior_5d_high,candle_high,candle_open,prev_5m_close,detected_at)
                                                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                                                (date,window,symbol,key,*result.values(),now().isoformat()))
                                        db.execute("INSERT OR IGNORE INTO processed VALUES (?,?,?)", (date,window,key))
                            except Exception as exc:
                                self.errors += 1
                                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 429:
                                    self.last_error = f"{symbol}: Upstox rate limit; remaining stocks will retry"
                                else:
                                    self.last_error = f"{symbol}: {str(exc)[:120]}"
                                if "401" in str(exc):
                                    self.token = None
                            finally:
                                self.progress += 1
                    await asyncio.gather(*(one(k, v) for k, v in stocks.items()))
                    with connect() as db:
                        for window in windows:
                            matched = db.execute("SELECT count(*) FROM signals WHERE date=? AND candle_till=?",
                                                 (date,window)).fetchone()[0]
                            db.execute("INSERT OR REPLACE INTO scans VALUES (?,?,?,?,?,?)",
                                       (date,window,len(stocks),matched,self.errors,now().isoformat()))
                    self.status = f"{date} scan complete · {self.errors} errors"
            except Exception as exc:
                self.last_error = str(exc)[:250]
                self.status = "Scan failed"
            finally:
                self.running = False

    async def loop(self):
        while True:
            try:
                current = now()
                if self.authorized() and current.weekday() >= 5:
                    day = display_date(current)
                    with connect() as db:
                        done = db.execute("SELECT count(*) FROM scans WHERE date=? AND errors=0", (day,)).fetchone()[0]
                    previous = self._attempted.get((day, "09:20"))
                    cooled = previous is None or (current - previous).total_seconds() >= 180
                    if done < len(WINDOWS) and cooled:
                        await self.scan(day)
                elif self.authorized():
                    for till in WINDOWS:
                        target = datetime.combine(current.date(), time.fromisoformat(till), IST) + timedelta(seconds=12)
                        if current >= target:
                            with connect() as db:
                                done = db.execute("SELECT errors FROM scans WHERE date=? AND candle_till=?",
                                                  (current.date().isoformat(), till)).fetchone()
                            previous = self._attempted.get((current.date().isoformat(), till))
                            cooled = previous is None or (current - previous).total_seconds() >= 180
                            if (done is None or done[0] > 0) and cooled:
                                await self.scan(current.date().isoformat(), till)
                                break
            except Exception as exc:
                self.last_error = str(exc)[:250]
            await asyncio.sleep(15)


scanner = Scanner()
