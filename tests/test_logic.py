import sys
import types
import unittest
import asyncio
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

# Pure logic tests can run without installing the optional HTTP dependency.
sys.modules.setdefault("httpx", types.SimpleNamespace())
from scanner import Scanner, display_date, evaluate, universe

IST = ZoneInfo("Asia/Kolkata")


def row(dt, op, high, close, volume):
    return [dt.isoformat(), op, high, min(op, close), close, volume, 0]


class LogicTests(unittest.TestCase):
    def setUp(self):
        base = datetime(2026, 11, 1, 0, 0, tzinfo=IST)
        self.daily = [row(base + timedelta(days=i), 90, 100, 95, 1000) for i in range(25)]
        self.daily[-5:] = [row(base + timedelta(days=i), 90, 101, 95, 1000) for i in range(20, 25)]
        trade = datetime(2026, 11, 26, 9, 15, tzinfo=IST)
        self.bars = [row(trade, 101, 110, 109, 2100), row(trade + timedelta(minutes=5), 109, 113, 112, 2200)]

    def test_futures_membership_returns_cash_equity_once(self):
        records = [{"segment":"NSE_FO","instrument_type":"FUT","underlying_type":"EQUITY","underlying_key":"NSE_EQ|ABC"},
                   {"segment":"NSE_FO","instrument_type":"FUT","underlying_type":"EQUITY","underlying_key":"NSE_EQ|ABC"},
                   {"segment":"NSE_EQ","instrument_type":"EQ","instrument_key":"NSE_EQ|ABC","trading_symbol":"ABC"},
                   {"segment":"NSE_EQ","instrument_type":"EQ","instrument_key":"NSE_EQ|OTHER","trading_symbol":"OTHER"}]
        self.assertEqual(universe(records), {"NSE_EQ|ABC":"ABC"})

    def test_0920_uses_previous_session_close(self):
        prior = row(datetime(2026, 11, 25, 15, 25, tzinfo=IST), 99, 101, 100, 500)
        self.assertIsNotNone(evaluate(self.daily, self.bars, "2026-11-26", "09:20", prior))
        self.assertIsNone(evaluate(self.daily, self.bars, "2026-11-26", "09:20"))

    def test_0925_and_strict_volume(self):
        self.assertIsNotNone(evaluate(self.daily, self.bars, "2026-11-26", "09:25"))
        self.bars[1][5] = 2000
        self.assertIsNone(evaluate(self.daily, self.bars, "2026-11-26", "09:25"))

    def test_future_bar_not_used(self):
        self.assertIsNone(evaluate(self.daily, self.bars[:1], "2026-11-26", "09:25"))

    def test_weekend_displays_friday_and_monday_displays_today(self):
        self.assertEqual(display_date(datetime(2026, 11, 28, 10, tzinfo=IST)), "2026-11-27")
        self.assertEqual(display_date(datetime(2026, 11, 29, 10, tzinfo=IST)), "2026-11-27")
        self.assertEqual(display_date(datetime(2026, 11, 30, 10, tzinfo=IST)), "2026-11-30")

    def test_backfill_checks_all_six_windows(self):
        from scanner import WINDOWS
        trade = datetime(2026, 11, 26, 9, 15, tzinfo=IST)
        bars = [row(trade + timedelta(minutes=i * 5), 102+i, 112+i, 110+i, 2200)
                for i in range(6)]
        prior = row(datetime(2026, 11, 25, 15, 25, tzinfo=IST), 99, 101, 100, 500)
        self.assertEqual(len([w for w in WINDOWS if evaluate(self.daily, bars, "2026-11-26", w, prior)]), 6)

    def test_api_rate_slots_are_spaced_and_429_pauses_every_worker(self):
        async def check():
            scanner = Scanner()
            started = time.monotonic()
            await asyncio.gather(scanner.rate_slot(), scanner.rate_slot())
            self.assertGreaterEqual(time.monotonic() - started, .38)
            await scanner.rate_pause("90")
            self.assertGreater(scanner._pause_until - time.monotonic(), 88)
        asyncio.run(check())


if __name__ == "__main__":
    unittest.main()
