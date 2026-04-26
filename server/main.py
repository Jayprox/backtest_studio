"""
Backtest Studio — FastAPI backend.

Two endpoints:
  GET /api/ohlcv     — fetch raw candles via yfinance
  GET /api/backtest  — run a moving-average crossover strategy

Run locally:
  uvicorn main:app --reload --port 8000
"""

from __future__ import annotations

import math
from typing import List, Literal, Optional

import pandas as pd
import yfinance as yf
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Backtest Studio API", version="0.1.0")

# ------------------------------------------------------------------ CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ------------------------------------------------------------------ helpers
VALID_INTERVALS = {"1m", "5m", "15m", "1h", "1d", "1wk"}
VALID_PERIODS = {"1mo", "3mo", "6mo", "1y", "2y", "5y"}


def _fetch_ohlcv(ticker: str, interval: str, period: str) -> pd.DataFrame:
    """Pull data from yfinance and normalize the dataframe."""
    if interval not in VALID_INTERVALS:
        raise HTTPException(400, f"interval must be one of {sorted(VALID_INTERVALS)}")
    if period not in VALID_PERIODS:
        raise HTTPException(400, f"period must be one of {sorted(VALID_PERIODS)}")

    df = yf.download(
        tickers=ticker,
        period=period,
        interval=interval,
        progress=False,
        auto_adjust=False,
        threads=False,
    )

    if df is None or df.empty:
        raise HTTPException(404, f"No data returned for {ticker} {interval}/{period}")

    # yfinance sometimes returns a multi-index column when group_by='ticker'
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)

    df = df.rename(
        columns={
            "Open": "open",
            "High": "high",
            "Low": "low",
            "Close": "close",
            "Adj Close": "adj_close",
            "Volume": "volume",
        }
    )

    needed = ["open", "high", "low", "close", "volume"]
    df = df[[c for c in needed if c in df.columns]].dropna()

    # Force time -> UNIX seconds (lightweight-charts requirement)
    df.index = pd.to_datetime(df.index, utc=True)
    df["time"] = (df.index.astype("int64") // 10**9).astype(int)
    df = df.reset_index(drop=True)
    return df


def _to_records(df: pd.DataFrame) -> List[dict]:
    out = []
    for _, row in df.iterrows():
        out.append(
            {
                "time": int(row["time"]),
                "open": float(row["open"]),
                "high": float(row["high"]),
                "low": float(row["low"]),
                "close": float(row["close"]),
                "volume": float(row["volume"]) if not math.isnan(row["volume"]) else 0.0,
            }
        )
    return out


# ------------------------------------------------------------------ /api/ohlcv
@app.get("/api/ohlcv")
def ohlcv(
    ticker: str = Query(..., min_length=1, description="e.g. AAPL or BTC-USD"),
    interval: str = Query("1d"),
    period: str = Query("6mo"),
):
    df = _fetch_ohlcv(ticker, interval, period)
    return {"ticker": ticker.upper(), "interval": interval, "period": period, "candles": _to_records(df)}


# ------------------------------------------------------------------ /api/backtest
def _moving_average(series: pd.Series, length: int, ma_type: str) -> pd.Series:
    if ma_type == "ema":
        return series.ewm(span=length, adjust=False).mean()
    return series.rolling(window=length, min_periods=length).mean()


@app.get("/api/backtest")
def backtest(
    ticker: str = Query(...),
    interval: str = Query("1d"),
    period: str = Query("6mo"),
    strategy: Literal["ma_crossover"] = Query("ma_crossover"),
    fast: int = Query(20, ge=2, le=500),
    slow: int = Query(50, ge=3, le=1000),
    capital: float = Query(10_000.0, gt=0),
    ma_type: Literal["sma", "ema"] = Query("sma"),
):
    if fast >= slow:
        raise HTTPException(400, "fast period must be smaller than slow period")

    df = _fetch_ohlcv(ticker, interval, period)
    df["fast_ma"] = _moving_average(df["close"], fast, ma_type)
    df["slow_ma"] = _moving_average(df["close"], slow, ma_type)
    df = df.dropna(subset=["fast_ma", "slow_ma"]).reset_index(drop=True)

    if df.empty:
        raise HTTPException(400, "Not enough data to compute MAs for the requested periods")

    # detect crossovers
    df["prev_fast"] = df["fast_ma"].shift(1)
    df["prev_slow"] = df["slow_ma"].shift(1)
    df["cross_up"] = (df["prev_fast"] <= df["prev_slow"]) & (df["fast_ma"] > df["slow_ma"])
    df["cross_dn"] = (df["prev_fast"] >= df["prev_slow"]) & (df["fast_ma"] < df["slow_ma"])

    # walk the bars and simulate a single long-only position
    signals: List[dict] = []
    in_position = False
    entry_price = 0.0
    cash = capital
    shares = 0.0
    trades: List[dict] = []  # closed trades, each {entry, exit, pnl}

    for _, row in df.iterrows():
        price = float(row["close"])
        t = int(row["time"])
        if row["cross_up"] and not in_position:
            shares = cash / price
            cash = 0.0
            entry_price = price
            in_position = True
            signals.append({"time": t, "action": "buy", "price": price})
        elif row["cross_dn"] and in_position:
            cash = shares * price
            pnl = (price - entry_price) * shares
            trades.append({"entry": entry_price, "exit": price, "pnl": pnl})
            shares = 0.0
            in_position = False
            signals.append({"time": t, "action": "sell", "price": price})

    # mark-to-market the open position so equity curve makes sense
    final_price = float(df["close"].iloc[-1])
    final_equity = cash + shares * final_price

    wins = sum(1 for t in trades if t["pnl"] > 0)
    total_trades = len(trades)
    win_rate = (wins / total_trades * 100.0) if total_trades else 0.0
    pnl = final_equity - capital
    pnl_pct = (pnl / capital) * 100.0

    # MA overlay series for the chart
    fast_line = [
        {"time": int(r["time"]), "value": float(r["fast_ma"])}
        for _, r in df.iterrows()
        if not pd.isna(r["fast_ma"])
    ]
    slow_line = [
        {"time": int(r["time"]), "value": float(r["slow_ma"])}
        for _, r in df.iterrows()
        if not pd.isna(r["slow_ma"])
    ]

    return {
        "ticker": ticker.upper(),
        "interval": interval,
        "period": period,
        "strategy": strategy,
        "params": {"fast": fast, "slow": slow, "ma_type": ma_type, "capital": capital},
        "signals": signals,
        "fast_ma": fast_line,
        "slow_ma": slow_line,
        "summary": {
            "total_trades": total_trades,
            "win_rate": round(win_rate, 2),
            "pnl": round(pnl, 2),
            "pnl_pct": round(pnl_pct, 2),
            "final_equity": round(final_equity, 2),
        },
    }


@app.get("/")
def root():
    return {"app": "Backtest Studio API", "docs": "/docs"}
