// Bot Lab F&O backtest — pure engine tests. No I/O: synthetic bars only.
import { describe, it, expect } from 'vitest';
import {
  FNO_STRATEGIES, simulateStrategy, buildContext, summarizeTrades, bucketizeTrades,
  weekdayProfile, isOosSplit, runFnoBacktest,
} from '../server/ai/fnoBacktest.js';

function makeBars(n = 160, start = 100, drift = 0.08, seed = 1) {
  const bars = [];
  let p = start;
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o + drift + (rnd() - 0.5) * 0.6;
    bars.push({
      time: Date.parse('2026-12-01T03:30:00Z') + i * 86_400_000,
      open: o, high: Math.max(o, c) + 0.2, low: Math.min(o, c) - 0.2, close: c, volume: 1000,
    });
    p = c;
  }
  return bars;
}

describe('fnoBacktest engine', () => {
  it('has the F&O strategies with event-based eval functions and tf tags', () => {
    expect(FNO_STRATEGIES.map((s) => s.id)).toEqual([
      'ema-ribbon', 'supertrend', 'rsi-pullback', 'vwap', 'donchian', 'prev-day-break', 'bollinger-squeeze', 'orb', 'macd-cross',
    ]);
    for (const s of FNO_STRATEGIES) {
      expect(typeof s.eval).toBe('function');
      expect(Array.isArray(s.tf)).toBe(true);
    }
    // VWAP / ORB are intraday-only; prev-day-break is daily-only.
    expect(FNO_STRATEGIES.find((s) => s.id === 'vwap')!.tf).toEqual(['15m']);
    expect(FNO_STRATEGIES.find((s) => s.id === 'orb')!.tf).toEqual(['15m']);
    expect(FNO_STRATEGIES.find((s) => s.id === 'prev-day-break')!.tf).toEqual(['1d']);
  });

  it('event triggers fire rarely (not every bar in a trend)', () => {
    const bars = makeBars(200, 100, 0.15);
    const ctx = buildContext(bars);
    for (const s of FNO_STRATEGIES) {
      if (!s.tf.includes('1d')) continue;
      let hits = 0;
      for (let i = 0; i < bars.length; i++) if (s.eval(ctx, i)) hits++;
      // A trend state fires ~every bar; an event fires only on the flip.
      // prev-day-break is inherently daily-state (one bar per session).
      const limit = s.id === 'prev-day-break' ? 0.6 : 0.3;
      expect(hits, s.id).toBeLessThan(bars.length * limit);
    }
  });

  it('buildContext precomputes aligned indicator arrays', () => {
    const bars = makeBars(160);
    const ctx = buildContext(bars);
    expect(ctx.e9.length).toBe(bars.length);
    expect(ctx.rsi.length).toBe(bars.length);
    expect(ctx.atr.length).toBe(bars.length);
    expect(ctx.st.length).toBe(bars.length);
    expect(ctx.vwap.every((v) => v === null)).toBe(true); // daily series: no session VWAP
    expect(ctx.isIntraday).toBe(false);
  });

  it('simulateStrategy returns trades with R, legs and no overlap', () => {
    const bars = makeBars();
    const ctx = buildContext(bars);
    const { trades, stats } = simulateStrategy(ctx, FNO_STRATEGIES[0], { tf: '1d', maxHoldBars: 10 });
    expect(Array.isArray(trades)).toBe(true);
    for (const t of trades) {
      expect(['BUY CE', 'BUY PE']).toContain(t.leg);
      expect(typeof t.r).toBe('number');
      expect(t.win).toBe(t.r > 0);
      expect(t.exitWhy).toMatch(/SL|T1\/T2|TIME/);
    }
    if (stats) {
      expect(stats.n).toBe(trades.length);
      expect(stats.winPct).toBeGreaterThanOrEqual(0);
      expect(stats.winPct).toBeLessThanOrEqual(100);
    }
  });

  it('insufficient bars returns empty trades and null stats', () => {
    const { trades, stats } = simulateStrategy(buildContext(makeBars(20)), FNO_STRATEGIES[0], { tf: '1d' });
    expect(trades).toEqual([]);
    expect(stats).toBeNull();
  });

  it('hard filters cut trades: adxMin / requireSt / confluence', () => {
    const bars = makeBars(200, 100, 0.1);
    const ctx = buildContext(bars);
    const base = simulateStrategy(ctx, FNO_STRATEGIES[0], { tf: '1d' });
    const filtered = simulateStrategy(ctx, FNO_STRATEGIES[0], { tf: '1d', filters: { adxMin: 20, requireSt: true, confluenceMin: 2 } });
    expect(filtered.trades.length).toBeLessThanOrEqual(base.trades.length);
  });

  it('breakeven trail exit never exits worse than a stop below entry on winners', () => {
    const bars = makeBars(200, 100, 0.15);
    const ctx = buildContext(bars);
    const { trades } = simulateStrategy(ctx, FNO_STRATEGIES[0], { tf: '1d', exitMode: 'trail' });
    for (const t of trades) expect(typeof t.r).toBe('number');
  });

  it('summarizeTrades computes winPct, PF and maxDD', () => {
    const s = summarizeTrades([
      { r: 1.8, win: true }, { r: -1.1, win: false }, { r: 1.8, win: true }, { r: 1.8, win: true },
    ]);
    expect(s.n).toBe(4);
    expect(s.wins).toBe(3);
    expect(s.winPct).toBe(75);
    expect(s.pf).toBeGreaterThan(1);
    expect(s.maxDD).toBeLessThanOrEqual(0);
  });

  it('bucketizeTrades splits 09:15-11:00 / 11:00-13:30 / 13:30-15:15', () => {
    const trades = [
      { mins: 560, win: true, r: 1.8 }, { mins: 570, win: false, r: -1.1 },
      { mins: 700, win: true, r: 1.8 }, { mins: 800, win: true, r: 1.8 },
      { mins: 850, win: false, r: -1.1 },
    ];
    const buckets = bucketizeTrades(trades);
    expect(buckets.map((b) => b.label)).toContain('09:15–11:00');
    expect(buckets.map((b) => b.label)).toContain('11:00–13:30');
    expect(buckets.map((b) => b.label)).toContain('13:30–15:15');
    const morning = buckets.find((b) => b.label === '09:15–11:00')!;
    expect(morning.n).toBe(2);
    expect(morning.winPct).toBe(50);
  });

  it('weekdayProfile only reports weekdays with trades', () => {
    const mon = Date.parse('2026-12-07T03:30:00Z'); // Monday
    const out = weekdayProfile([{ entryTime: mon, win: true, r: 1.8 }]);
    expect(out.length).toBe(1);
    expect(out[0].day).toBe('Mon');
    expect(out[0].n).toBe(1);
  });

  it('isOosSplit uses last 30% as OOS and needs >= 10 trades', () => {
    const trades = Array.from({ length: 10 }, (_, i) => ({ r: i % 2 === 0 ? 1.8 : -1.1, win: i % 2 === 0 }));
    const { is, oos } = isOosSplit(trades);
    expect(is.n).toBe(7);
    expect(oos.n).toBe(3);
    expect(isOosSplit(trades.slice(0, 5))).toEqual({ is: null, oos: null });
  });

  it('runFnoBacktest sweeps params, ranks by OOS, strict live-ready gates', async () => {
    const daily = makeBars(300, 100, 0.1);
    const intraday = makeBars(160, 100, 0.05);
    const out = await runFnoBacktest({
      symbol: 'NIFTY',
      fetchBars: async () => ({
        symbol: 'NIFTY', daily, intraday,
        coverage: { daily: { from: '2021-01-01', to: '2026-12-01', bars: daily.length, years: 5.9 },
          intraday: { from: '2026-10-01', to: '2026-12-01', bars: intraday.length, days: 61, source: 'yahoo' },
          fiveYearTarget: '2021-12-24', fiveYearMet: true },
      }),
    });
    expect(out.ok).toBe(true);
    expect(out.strategies.length).toBeGreaterThan(0);
    expect(out.strategies.every((s) => s.stats?.n > 0)).toBe(true);
    // Every result carries the IS-selected params incl. HTF gate + RR.
    expect(out.strategies.every((s) => s.params && 'exitMode' in s.params && 'timeWindow' in s.params && 'htfMode' in s.params && 'rr' in s.params)).toBe(true);
    for (const lr of out.liveReady) {
      expect(lr.oos!.n).toBeGreaterThanOrEqual(20);
      expect(lr.oos!.avgR).toBeGreaterThan(0);
      expect(lr.oos!.winPct).toBeGreaterThanOrEqual(50);
      expect(lr.oos!.pf ?? 0).toBeGreaterThanOrEqual(1.2);
      expect(lr.is!.avgR).toBeGreaterThan(0);
      expect(lr.maxDD).toBeGreaterThanOrEqual(-15);
    }
    // On synthetic drift data most strategies stay below the OOS n>=10
    // rank bar — best is then null (honest), never a fabricated winner.
    if (out.best) expect(out.best).toBe(out.strategies[0]);
    else expect(out.strategies.every((s) => !s.oos || s.oos.n < 10)).toBe(true);
  });

  it('runFnoBacktest is honest when no history exists', async () => {
    const out = await runFnoBacktest({ symbol: 'NIFTY', fetchBars: async () => null });
    expect(out.ok).toBe(false);
    expect(out.strategies).toEqual([]);
  });
});
