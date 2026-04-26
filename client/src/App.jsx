import { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, CrosshairMode } from 'lightweight-charts';

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// Flip this to false once the FastAPI backend at localhost:8000 is running.
const IS_SANDBOX = true;
const API_BASE = 'http://localhost:8000';

// ─────────────────────────────────────────────────────────────────────────────
// THEME
const COLORS = {
  bg: '#1a1a2e',
  surface: '#16213e',
  surface2: '#0f1a30',
  border: '#23304a',
  text: '#e6e6f0',
  muted: '#8a93b2',
  green: '#00ff88',
  red: '#ff4444',
  gold: '#f5c518',
  blue: '#4aa8ff',
};

const INTERVALS = ['1m', '5m', '15m', '1h', '1d', '1wk'];
const PERIODS = ['1mo', '3mo', '6mo', '1y', '2y', '5y'];

// ─────────────────────────────────────────────────────────────────────────────
// MOCK DATA — used while IS_SANDBOX = true
function generateMockCandles(n = 220, startPrice = 150) {
  const out = [];
  let price = startPrice;
  // 1-day bars ending today
  const oneDay = 24 * 60 * 60;
  const now = Math.floor(Date.now() / 1000);
  const start = now - n * oneDay;
  for (let i = 0; i < n; i++) {
    const drift = (Math.random() - 0.48) * 2.2;
    const open = price;
    const close = +(price + drift).toFixed(2);
    const high = +(Math.max(open, close) + Math.random() * 1.5).toFixed(2);
    const low = +(Math.min(open, close) - Math.random() * 1.5).toFixed(2);
    out.push({
      time: start + i * oneDay,
      open,
      high,
      low,
      close,
      volume: Math.floor(800_000 + Math.random() * 1_500_000),
    });
    price = close;
  }
  return out;
}

function computeMA(candles, length, type = 'sma') {
  if (!candles.length) return [];
  const out = [];
  if (type === 'ema') {
    const k = 2 / (length + 1);
    let ema = null;
    candles.forEach((c, i) => {
      if (i === 0) ema = c.close;
      else ema = c.close * k + ema * (1 - k);
      if (i >= length - 1) out.push({ time: c.time, value: +ema.toFixed(4) });
    });
  } else {
    let sum = 0;
    candles.forEach((c, i) => {
      sum += c.close;
      if (i >= length) sum -= candles[i - length].close;
      if (i >= length - 1) out.push({ time: c.time, value: +(sum / length).toFixed(4) });
    });
  }
  return out;
}

function computeSignals(candles, fastArr, slowArr) {
  // align by time index
  const fastMap = new Map(fastArr.map((p) => [p.time, p.value]));
  const slowMap = new Map(slowArr.map((p) => [p.time, p.value]));
  const signals = [];
  let prevFast = null;
  let prevSlow = null;
  let inPosition = false;
  for (const c of candles) {
    const f = fastMap.get(c.time);
    const s = slowMap.get(c.time);
    if (f == null || s == null) continue;
    if (prevFast != null && prevSlow != null) {
      if (prevFast <= prevSlow && f > s && !inPosition) {
        signals.push({ time: c.time, action: 'buy', price: c.close });
        inPosition = true;
      } else if (prevFast >= prevSlow && f < s && inPosition) {
        signals.push({ time: c.time, action: 'sell', price: c.close });
        inPosition = false;
      }
    }
    prevFast = f;
    prevSlow = s;
  }
  return signals;
}

function summarize(signals, capital) {
  let cash = capital;
  let shares = 0;
  let entry = 0;
  const trades = [];
  for (const s of signals) {
    if (s.action === 'buy') {
      shares = cash / s.price;
      entry = s.price;
      cash = 0;
    } else if (s.action === 'sell' && shares > 0) {
      const pnl = (s.price - entry) * shares;
      trades.push(pnl);
      cash = shares * s.price;
      shares = 0;
    }
  }
  // mark-to-market open position at last signal price (best-effort for sandbox)
  const wins = trades.filter((p) => p > 0).length;
  const finalEquity = cash + shares * (signals.at(-1)?.price ?? 0 || capital);
  const pnl = finalEquity - capital;
  return {
    total_trades: trades.length,
    win_rate: trades.length ? +((wins / trades.length) * 100).toFixed(2) : 0,
    pnl: +pnl.toFixed(2),
    pnl_pct: +((pnl / capital) * 100).toFixed(2),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN COMPONENT
export default function App() {
  // controls
  const [ticker, setTicker] = useState('AAPL');
  const [interval, setInterval] = useState('1d');
  const [period, setPeriod] = useState('6mo');
  const [maType, setMaType] = useState('sma');
  const [fast, setFast] = useState(20);
  const [slow, setSlow] = useState(50);
  const [capital, setCapital] = useState(10_000);

  // data
  const [candles, setCandles] = useState([]);
  const [fastLine, setFastLine] = useState([]);
  const [slowLine, setSlowLine] = useState([]);
  const [signals, setSignals] = useState([]);
  const [summary, setSummary] = useState({ total_trades: 0, win_rate: 0, pnl: 0, pnl_pct: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // rewind
  const [scrubIdx, setScrubIdx] = useState(0); // 0..candles.length-1
  const maxIdx = Math.max(0, candles.length - 1);

  // chart refs
  const containerRef = useRef(null);
  const chartRef = useRef(null);
  const candleSeriesRef = useRef(null);
  const fastSeriesRef = useRef(null);
  const slowSeriesRef = useRef(null);

  // ── initial load
  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── chart setup (once)
  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      autoSize: true,
      layout: {
        background: { type: 'solid', color: COLORS.bg },
        textColor: COLORS.text,
        fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace",
      },
      grid: {
        vertLines: { color: COLORS.border },
        horzLines: { color: COLORS.border },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: COLORS.border },
      timeScale: { borderColor: COLORS.border, timeVisible: true, secondsVisible: false },
    });
    const candleSeries = chart.addCandlestickSeries({
      upColor: COLORS.green,
      downColor: COLORS.red,
      borderUpColor: COLORS.green,
      borderDownColor: COLORS.red,
      wickUpColor: COLORS.green,
      wickDownColor: COLORS.red,
    });
    const fastSeries = chart.addLineSeries({ color: COLORS.gold, lineWidth: 2, priceLineVisible: false });
    const slowSeries = chart.addLineSeries({ color: COLORS.blue, lineWidth: 2, priceLineVisible: false });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    fastSeriesRef.current = fastSeries;
    slowSeriesRef.current = slowSeries;

    return () => chart.remove();
  }, []);

  // ── slice data based on rewind
  const visibleCandles = useMemo(
    () => (candles.length ? candles.slice(0, scrubIdx + 1) : []),
    [candles, scrubIdx]
  );
  const visibleFast = useMemo(() => {
    if (!fastLine.length || !visibleCandles.length) return [];
    const cutoff = visibleCandles.at(-1).time;
    return fastLine.filter((p) => p.time <= cutoff);
  }, [fastLine, visibleCandles]);
  const visibleSlow = useMemo(() => {
    if (!slowLine.length || !visibleCandles.length) return [];
    const cutoff = visibleCandles.at(-1).time;
    return slowLine.filter((p) => p.time <= cutoff);
  }, [slowLine, visibleCandles]);
  const visibleSignals = useMemo(() => {
    if (!signals.length || !visibleCandles.length) return [];
    const cutoff = visibleCandles.at(-1).time;
    return signals.filter((s) => s.time <= cutoff);
  }, [signals, visibleCandles]);

  // ── push data into chart whenever visible window changes
  useEffect(() => {
    if (!candleSeriesRef.current) return;
    candleSeriesRef.current.setData(visibleCandles);
    fastSeriesRef.current?.setData(visibleFast);
    slowSeriesRef.current?.setData(visibleSlow);

    const markers = visibleSignals.map((s) => ({
      time: s.time,
      position: s.action === 'buy' ? 'belowBar' : 'aboveBar',
      color: s.action === 'buy' ? COLORS.green : COLORS.red,
      shape: s.action === 'buy' ? 'arrowUp' : 'arrowDown',
      text: s.action.toUpperCase(),
    }));
    candleSeriesRef.current.setMarkers(markers);
  }, [visibleCandles, visibleFast, visibleSlow, visibleSignals]);

  // ── data loaders
  async function loadData() {
    setLoading(true);
    setError(null);
    try {
      let nextCandles;
      if (IS_SANDBOX) {
        nextCandles = generateMockCandles(220, 150);
      } else {
        const url = `${API_BASE}/api/ohlcv?ticker=${encodeURIComponent(ticker)}&interval=${interval}&period=${period}`;
        const r = await fetch(url);
        if (!r.ok) throw new Error(`OHLCV ${r.status}`);
        const j = await r.json();
        nextCandles = j.candles;
      }
      setCandles(nextCandles);
      setScrubIdx(nextCandles.length - 1);
      // recompute MAs locally on first load so the chart isn't bare
      const f = computeMA(nextCandles, fast, maType);
      const s = computeMA(nextCandles, slow, maType);
      setFastLine(f);
      setSlowLine(s);
      const sigs = computeSignals(nextCandles, f, s);
      setSignals(sigs);
      setSummary(summarize(sigs, capital));
      // fit chart
      chartRef.current?.timeScale().fitContent();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function runBacktest() {
    if (fast >= slow) {
      setError('Fast period must be smaller than slow period.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      if (IS_SANDBOX) {
        // refresh candles if empty
        const c = candles.length ? candles : generateMockCandles(220, 150);
        if (!candles.length) setCandles(c);
        const f = computeMA(c, fast, maType);
        const s = computeMA(c, slow, maType);
        const sigs = computeSignals(c, f, s);
        setFastLine(f);
        setSlowLine(s);
        setSignals(sigs);
        setSummary(summarize(sigs, capital));
        setScrubIdx(c.length - 1);
      } else {
        const url = `${API_BASE}/api/backtest?ticker=${encodeURIComponent(ticker)}&interval=${interval}&period=${period}&strategy=ma_crossover&fast=${fast}&slow=${slow}&capital=${capital}&ma_type=${maType}`;
        const r = await fetch(url);
        if (!r.ok) throw new Error(`Backtest ${r.status}`);
        const j = await r.json();
        // also refresh candles to make sure x-axis aligns with returned MA series
        const cr = await fetch(`${API_BASE}/api/ohlcv?ticker=${encodeURIComponent(ticker)}&interval=${interval}&period=${period}`);
        const cj = await cr.json();
        setCandles(cj.candles);
        setScrubIdx(cj.candles.length - 1);
        setFastLine(j.fast_ma);
        setSlowLine(j.slow_ma);
        setSignals(j.signals);
        setSummary({
          total_trades: j.summary.total_trades,
          win_rate: j.summary.win_rate,
          pnl: j.summary.pnl,
          pnl_pct: j.summary.pnl_pct,
        });
      }
      chartRef.current?.timeScale().fitContent();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  // ── styles
  const S = {
    app: {
      display: 'flex', flexDirection: 'column', height: '100vh', background: COLORS.bg, color: COLORS.text,
    },
    header: {
      display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px',
      background: COLORS.surface, borderBottom: `1px solid ${COLORS.border}`,
    },
    brand: { fontWeight: 700, color: COLORS.green, marginRight: 12, letterSpacing: 0.5 },
    input: {
      background: COLORS.surface2, color: COLORS.text, border: `1px solid ${COLORS.border}`,
      padding: '6px 10px', borderRadius: 4, fontFamily: 'inherit', fontSize: 13, outline: 'none',
    },
    select: {
      background: COLORS.surface2, color: COLORS.text, border: `1px solid ${COLORS.border}`,
      padding: '6px 10px', borderRadius: 4, fontFamily: 'inherit', fontSize: 13,
    },
    pillRow: { display: 'flex', gap: 4 },
    pill: (active) => ({
      padding: '6px 10px', borderRadius: 4, cursor: 'pointer', fontSize: 12,
      background: active ? COLORS.green : COLORS.surface2,
      color: active ? COLORS.bg : COLORS.muted,
      border: `1px solid ${active ? COLORS.green : COLORS.border}`,
      fontWeight: active ? 700 : 500,
    }),
    chartWrap: { flex: 1, minHeight: 0, position: 'relative' },
    chart: { position: 'absolute', inset: 0 },
    rewind: {
      display: 'flex', alignItems: 'center', gap: 12, padding: '8px 16px',
      background: COLORS.surface, borderTop: `1px solid ${COLORS.border}`,
    },
    btn: {
      background: COLORS.surface2, color: COLORS.text, border: `1px solid ${COLORS.border}`,
      padding: '6px 12px', borderRadius: 4, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
    },
    primaryBtn: {
      background: COLORS.green, color: COLORS.bg, border: 'none',
      padding: '8px 16px', borderRadius: 4, cursor: 'pointer', fontWeight: 700,
      fontFamily: 'inherit', fontSize: 13,
    },
    range: { flex: 1, accentColor: COLORS.green },
    panel: {
      display: 'flex', alignItems: 'center', gap: 16, padding: '10px 16px',
      background: COLORS.surface, borderTop: `1px solid ${COLORS.border}`, flexWrap: 'wrap',
    },
    label: { fontSize: 11, color: COLORS.muted, textTransform: 'uppercase', letterSpacing: 1, marginRight: 4 },
    stats: {
      display: 'flex', gap: 24, padding: '10px 16px',
      background: COLORS.surface2, borderTop: `1px solid ${COLORS.border}`, fontSize: 13,
    },
    statBlock: { display: 'flex', flexDirection: 'column' },
    statValue: (color) => ({ color: color || COLORS.text, fontSize: 18, fontWeight: 700 }),
    err: {
      padding: '6px 16px', background: '#3a1a1a', color: COLORS.red,
      borderTop: `1px solid ${COLORS.red}`, fontSize: 12,
    },
    sandboxTag: {
      marginLeft: 'auto', fontSize: 11, color: IS_SANDBOX ? COLORS.gold : COLORS.green,
      border: `1px solid ${IS_SANDBOX ? COLORS.gold : COLORS.green}`,
      padding: '3px 8px', borderRadius: 3, letterSpacing: 1,
    },
  };

  const pnlColor = summary.pnl >= 0 ? COLORS.green : COLORS.red;

  return (
    <div style={S.app}>
      {/* HEADER */}
      <div style={S.header}>
        <div style={S.brand}>📊 BACKTEST STUDIO</div>
        <input
          style={{ ...S.input, width: 110, textTransform: 'uppercase' }}
          value={ticker}
          onChange={(e) => setTicker(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === 'Enter' && loadData()}
          placeholder="AAPL"
        />
        <div style={S.pillRow}>
          {INTERVALS.map((iv) => (
            <div key={iv} style={S.pill(interval === iv)} onClick={() => setInterval(iv)}>{iv}</div>
          ))}
        </div>
        <div style={S.pillRow}>
          {PERIODS.map((p) => (
            <div key={p} style={S.pill(period === p)} onClick={() => setPeriod(p)}>{p}</div>
          ))}
        </div>
        <button style={S.btn} onClick={loadData} disabled={loading}>
          {loading ? '…' : 'Reload'}
        </button>
        <span style={S.sandboxTag}>{IS_SANDBOX ? 'SANDBOX' : 'LIVE'}</span>
      </div>

      {/* CHART */}
      <div style={S.chartWrap}>
        <div ref={containerRef} style={S.chart} />
      </div>

      {/* REWIND */}
      <div style={S.rewind}>
        <button style={S.btn} onClick={() => setScrubIdx((i) => Math.max(0, i - 1))}>◀ Step</button>
        <input
          type="range"
          min={0}
          max={maxIdx}
          value={scrubIdx}
          onChange={(e) => setScrubIdx(+e.target.value)}
          style={S.range}
        />
        <button style={S.btn} onClick={() => setScrubIdx((i) => Math.min(maxIdx, i + 1))}>Step ▶</button>
        <span style={{ color: COLORS.muted, fontSize: 12, minWidth: 90, textAlign: 'right' }}>
          bar {scrubIdx + 1}/{maxIdx + 1}
        </span>
      </div>

      {/* STRATEGY PANEL */}
      <div style={S.panel}>
        <span style={S.label}>MA Type</span>
        <div style={S.pillRow}>
          <div style={S.pill(maType === 'sma')} onClick={() => setMaType('sma')}>SMA</div>
          <div style={S.pill(maType === 'ema')} onClick={() => setMaType('ema')}>EMA</div>
        </div>
        <span style={S.label}>Fast</span>
        <input
          type="number" min={2} max={500} value={fast}
          onChange={(e) => setFast(+e.target.value)}
          style={{ ...S.input, width: 70 }}
        />
        <span style={S.label}>Slow</span>
        <input
          type="number" min={3} max={1000} value={slow}
          onChange={(e) => setSlow(+e.target.value)}
          style={{ ...S.input, width: 70 }}
        />
        <span style={S.label}>Capital ($)</span>
        <input
          type="number" min={1} value={capital}
          onChange={(e) => setCapital(+e.target.value)}
          style={{ ...S.input, width: 110 }}
        />
        <button style={S.primaryBtn} onClick={runBacktest} disabled={loading}>
          {loading ? 'Running…' : 'Run Backtest'}
        </button>
      </div>

      {error && <div style={S.err}>⚠ {error}</div>}

      {/* STATS */}
      <div style={S.stats}>
        <div style={S.statBlock}>
          <span style={S.label}>Trades</span>
          <span style={S.statValue()}>{summary.total_trades}</span>
        </div>
        <div style={S.statBlock}>
          <span style={S.label}>Win Rate</span>
          <span style={S.statValue()}>{summary.win_rate}%</span>
        </div>
        <div style={S.statBlock}>
          <span style={S.label}>P&L ($)</span>
          <span style={S.statValue(pnlColor)}>
            {summary.pnl >= 0 ? '+' : ''}{summary.pnl.toLocaleString()}
          </span>
        </div>
        <div style={S.statBlock}>
          <span style={S.label}>P&L (%)</span>
          <span style={S.statValue(pnlColor)}>
            {summary.pnl_pct >= 0 ? '+' : ''}{summary.pnl_pct}%
          </span>
        </div>
      </div>
    </div>
  );
}
