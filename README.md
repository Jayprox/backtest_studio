# Backtest Studio

A local backtesting playground for stocks and crypto. Python + FastAPI on the back, React + lightweight-charts on the front. Pull OHLCV from yfinance, overlay SMA/EMA crossover signals on a TradingView-style chart, scrub through bars one at a time, and read the P&L summary inline.

## Stack

- **Backend** — Python, FastAPI, yfinance, pandas, ta
- **Frontend** — React (Vite), lightweight-charts (TradingView's open-source charting library)
- **Communication** — REST. Backend on `localhost:8000`, frontend on `localhost:5173`.

## Project structure

```
backtest_studio/
├── server/
│   ├── main.py            FastAPI app (/api/ohlcv, /api/backtest)
│   └── requirements.txt
├── client/
│   ├── src/
│   │   ├── App.jsx        Main UI (chart, signals, rewind, panel, stats)
│   │   └── main.jsx       React mount point
│   ├── index.html
│   ├── package.json
│   └── vite.config.js
├── .gitignore
└── README.md
```

## Setup

### 1. Backend

```bash
cd server
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
```

The API docs will be live at `http://localhost:8000/docs`.

Smoke-test the endpoints:

```bash
curl "http://localhost:8000/api/ohlcv?ticker=AAPL&interval=1d&period=6mo"
curl "http://localhost:8000/api/backtest?ticker=AAPL&interval=1d&period=6mo&strategy=ma_crossover&fast=20&slow=50&capital=10000&ma_type=sma"
```

### 2. Frontend

In a second terminal:

```bash
cd client
npm install
npm run dev
```

Open `http://localhost:5173`.

### 3. Flip from sandbox to live data

The frontend ships in **sandbox mode** with mock candles so the UI works before the backend is wired up. To point at the FastAPI server:

1. Open `client/src/App.jsx`
2. Change the constant near the top from `const IS_SANDBOX = true;` to `const IS_SANDBOX = false;`
3. Save — Vite hot-reloads.

`API_BASE` is right below it if you ever need to point at a different host or port.

## How the app works

### Endpoints

`GET /api/ohlcv` — returns `{ ticker, interval, period, candles: [{ time, open, high, low, close, volume }] }`. `time` is a UNIX timestamp (lightweight-charts requirement).

`GET /api/backtest` — runs an MA crossover, returns `{ signals, fast_ma, slow_ma, summary: { total_trades, win_rate, pnl, pnl_pct, final_equity } }`.

Query params for `/api/backtest`:

| param | values |
| --- | --- |
| `ticker` | e.g. `AAPL`, `BTC-USD` |
| `interval` | `1m`, `5m`, `15m`, `1h`, `1d`, `1wk` |
| `period` | `1mo`, `3mo`, `6mo`, `1y`, `2y`, `5y` |
| `strategy` | `ma_crossover` |
| `ma_type` | `sma` or `ema` |
| `fast` / `slow` | integer MA windows (`fast < slow`) |
| `capital` | starting cash, e.g. `10000` |

### UI layout

1. **Header** — ticker input, interval pills, period pills, sandbox/live tag.
2. **Chart** — full-width candles with fast MA (gold) and slow MA (blue) overlays. Buy = green up arrow below bar; sell = red down arrow above bar.
3. **Rewind controls** — scrub bar across the timeline plus ◀ Step / Step ▶ buttons. Hides candles, MAs, and signals after the scrub position so you can replay the chart bar-by-bar.
4. **Strategy panel** — SMA/EMA toggle, fast period, slow period, capital, Run Backtest button.
5. **Stats strip** — Trades · Win Rate · P&L ($) · P&L (%).

## Roadmap

- More strategies (RSI, MACD, Bollinger breakout)
- Multi-symbol comparison
- Equity curve overlay
- Persisted strategy presets

## Notes

- Intraday intervals (`1m`, `5m`, `15m`, `1h`) have shorter lookback limits via yfinance — pair them with shorter periods.
- yfinance is rate-limited; if you see empty responses, slow down or upgrade to a paid feed.
- This tool is for research only and does not place trades.
