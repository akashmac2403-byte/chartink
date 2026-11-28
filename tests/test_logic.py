import sys
import types
import unittest
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

# Pure logic tests can run without installing the optional HTTP dependency.
sys.modules.setdefault("httpx", types.SimpleNamespace())
from scanner import evaluate, universe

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


if __name__ == "__main__":
    unittest.main()
