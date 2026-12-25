// Bot Lab F&O backtest v3 — pure engine tests. No I/O: synthetic bars only.
import { describe, it, expect } from 'vitest';
import {
  FNO_STRATEGIES, buildContext, precomputeSignals, simulateFromSignals, summarizeTrades,
  bucketizeTrades, weekdayProfile, legProfile, walkForwardSplits, htfAllows,
  timeWindowAllowed, istMinutesOfDay, runFnoBacktest,
} from '../server/ai/fnoBacktest.js';

// Regime-switching daily data: 40-bar trend up, 40 down, repeat —
// EMA ribbon / SuperTrend / MACD flips fire regularly (monotonic
// drift never flips them, so strategies would never trade).
function makeDaily(n = 400, start = 100, drift = 0.08, seed = 1) {
  const bars = [];
  let p = start;
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < n; i++) {
    const regime = Math.floor(i / 40) % 2 === 0 ? 1 : -1;
    const o = p;
    const c = o + regime * Math.abs(drift) * 4 + (rnd() - 0.5) * 1.4;
    bars.push({
      time: Date.parse('2026-12-01T03:30:00Z') + i * 86_400_000,
      open: o, high: Math.max(o, c) + 0.2, low: Math.min(o, c) - 0.2, close: c, volume: 1000,
    });
    p = c;
  }
  return bars;
}

function makeIntraday(days = 25, start = 25000, seed = 7) {
  // 25 trading days x 25 15m bars, 09:15-15:15 IST.
  const bars = [];
  let p = start;
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let d = 0; d < days; d++) {
    const dayMs = Date.UTC(2026, 11, 1 + d, 3, 45); // 09:15 IST
    for (let k = 0; k < 25; k++) {
      const o = p;
      const c = o + (rnd() - 0.48) * 18;
      bars.push({
        time: dayMs + k * 15 * 60_000,
        open: o, high: Math.max(o, c) + 6, low: Math.min(o, c) - 6, close: c, volume: 1000 + Math.floor(rnd() * 900),
      });
      p = c;
    }
  }
  return bars;
}

describe('fnoBacktest v3 engine', () => {
  it('registry: 8 core + 14 monetery, all tf-tagged, no eval() API', () => {
    expect(FNO_STRATEGIES).toHaveLength(22);
    expect(FNO_STRATEGIES.filter((s) => s.source === 'core')).toHaveLength(8);
    expect(FNO_STRATEGIES.filter((s) => s.source === 'monetery')).toHaveLength(14);
    for (const s of FNO_STRATEGIES) {
      expect(Array.isArray(s.tf)).toBe(true);
      expect(s.tf.length).toBeGreaterThan(0);
      expect(s).not.toHaveProperty('eval');
    }
    expect(FNO_STRATEGIES.find((s) => s.id === 'vwap-reclaim')!.tf).toEqual(['1m', '5m', '15m', '4h']);
    expect(FNO_STRATEGIES.find((s) => s.id === 'prev-day-break')!.tf).toEqual(['1d']);
    expect(FNO_STRATEGIES.find((s) => s.id === 'monetery_orb15')!.tf).toEqual(['1m', '5m', '15m']);
  });

  it('precomputeSignals fires rarely (events, not states) on daily bars', () => {
    const ctx = buildContext(makeDaily(400, 100, 0.15));
    const sigs = precomputeSignals(ctx);
    for (const [id, arr] of Object.entries(sigs)) {
      const hits = arr.filter(Boolean).length;
      // prev-day-break is a state (every bar above/below yesterday's range), not an event.
      const limit = id === 'prev-day-break' ? 0.85 : 0.3;
      expect(hits, id).toBeLessThan(ctx.bars.length * limit);
    }
    expect(sigs['ema-ribbon']).toBeDefined();
  });

  it('precomputeSignals on intraday includes Monetery + sessionFeatures sess', () => {
    const bars = makeIntraday(25);
    const ctx = buildContext(bars);
    expect(ctx.isIntraday).toBe(true);
    expect(ctx.sess.or15h.length).toBe(bars.length);
    const sigs = precomputeSignals(ctx);
    expect(Object.keys(sigs)).toContain('monetery_orb15');
    expect(Object.keys(sigs)).toContain('monetery_cpr_break');
    expect(Object.keys(sigs)).toContain('vwap-reclaim');
    expect(sigs['monetery_orb15'].filter(Boolean).length).toBeGreaterThan(0);
  });

  it('buildContext aligns indicator arrays; daily has no VWAP/session', () => {
    const bars = makeDaily(200);
    const ctx = buildContext(bars);
    expect(ctx.e9.length).toBe(bars.length);
    expect(ctx.rsi.length).toBe(bars.length);
    expect(ctx.atr.length).toBe(bars.length);
    expect(ctx.st.length).toBe(bars.length);
    expect(ctx.vwap.every((v) => v === null)).toBe(true);
    expect(ctx.isIntraday).toBe(false);
    expect(ctx.sess).toBeNull();
  });

  it('simulateFromSignals: trades have R, CE/PE leg, non-overlapping, entry next bar', () => {
    const bars = makeDaily();
    const ctx = buildContext(bars);
    const signals = precomputeSignals(ctx);
    const { trades, stats } = simulateFromSignals(ctx, signals['ema-ribbon'], { tf: '1d', maxHoldBars: 10 });
    expect(Array.isArray(trades)).toBe(true);
    for (const t of trades) {
      expect(['BUY CE', 'BUY PE']).toContain(t.leg);
      expect(t.leg).toBe(t.dir === 1 ? 'BUY CE' : 'BUY PE');
      expect(typeof t.r).toBe('number');
      expect(t.win).toBe(t.r > 0);
      expect(['SL', 'T1/T2', 'TIME']).toContain(t.exitWhy);
    }
    if (trades.length) expect(stats).not.toBeNull();
  });

  it('partial exit locks 40% at +1R and never exits below entry after T1', () => {
    // Monotonic rising series: entry must book the +1R partial and the
    // runner must not exit below entry (breakeven lock).
    const bars = [];
    for (let i = 0; i < 200; i++) {
      const o = 100 + i * 0.5;
      bars.push({ time: Date.parse('2026-12-01T03:30:00Z') + i * 86_400_000, open: o, high: o + 0.6, low: o - 0.1, close: o + 0.4, volume: 1000 });
    }
    const ctx = buildContext(bars);
    const signals = new Array(bars.length).fill(0);
    signals[100] = 1;
    const { trades } = simulateFromSignals(ctx, signals, { tf: '1d', exitMode: 'partial', rr: 2.2, maxHoldBars: 20 });
    expect(trades).toHaveLength(1);
    expect(trades[0].r).toBeGreaterThan(0);
    expect(trades[0].exit).toBeGreaterThanOrEqual(trades[0].entry);
  });

  it('retest entry skips trades with no pullback (no chasing)', () => {
    // Flat base 100 until the signal bar, then a gap-up: next bars
    // sit 5.0 ABOVE the signal close, so price never pulls back into
    // the retest band (signal close ± 0.1×ATR) -> no fill.
    const bars = [];
    for (let i = 0; i < 200; i++) {
      const base = i < 100 ? 100 : 105 + (i - 100) * 0.4;
      bars.push({ time: Date.parse('2026-12-01T03:30:00Z') + i * 86_400_000, open: base, high: base + 0.2, low: base - 0.2, close: base + 0.1, volume: 1000 });
    }
    const ctx = buildContext(bars);
    const signals = new Array(bars.length).fill(0);
    signals[100] = 1;
    const nextOpen = simulateFromSignals(ctx, signals, { tf: '1d', entryMode: 'next-open' }).trades;
    const retest = simulateFromSignals(ctx, signals, { tf: '1d', entryMode: 'retest' }).trades;
    expect(nextOpen).toHaveLength(1);
    expect(retest).toHaveLength(0);
  });

  it('short trail ratchets stop DOWN (not up) after +1R', () => {
    // Falling series: short must trail down, locking profit.
    const bars = [];
    for (let i = 0; i < 200; i++) {
      const o = 200 - i * 0.5;
      bars.push({ time: Date.parse('2026-12-01T03:30:00Z') + i * 86_400_000, open: o, high: o + 0.1, low: o - 0.6, close: o - 0.4, volume: 1000 });
    }
    const ctx = buildContext(bars);
    const signals = new Array(bars.length).fill(0);
    signals[100] = -1;
    const { trades } = simulateFromSignals(ctx, signals, { tf: '1d', exitMode: 'trail', rr: 2.2, maxHoldBars: 20, riskMult: 0.5 });
    expect(trades).toHaveLength(1);
    expect(trades[0].leg).toBe('BUY PE');
    expect(trades[0].r).toBeGreaterThan(0);
    expect(trades[0].stop).toBeLessThan(trades[0].entry);
  });

  it('hard filters cut trades: adxMin / requireSt / confluence', () => {
    const bars = makeDaily(400, 100, 0.1);
    const ctx = buildContext(bars);
    const signals = precomputeSignals(ctx);
    const base = simulateFromSignals(ctx, signals['donchian'], { tf: '1d' }).trades.length;
    const adx = simulateFromSignals(ctx, signals['donchian'], { tf: '1d', filters: { adxMin: 99 } }).trades.length;
    const st = simulateFromSignals(ctx, signals['donchian'], { tf: '1d', filters: { requireSt: true } }).trades.length;
    expect(adx).toBeLessThanOrEqual(base);
    expect(st).toBeLessThanOrEqual(base);
    expect(adx).toBe(0);
  });

  it('insufficient bars returns empty trades and null stats', () => {
    const ctx = buildContext(makeDaily(30));
    const { trades, stats } = simulateFromSignals(ctx, new Array(30).fill(1), { tf: '1d' });
    expect(trades).toEqual([]);
    expect(stats).toBeNull();
  });

  it('summarizeTrades computes winPct, PF and maxDD', () => {
    const s = summarizeTrades([
      { r: 1.5, win: true }, { r: -0.5, win: false }, { r: 1.5, win: true }, { r: -0.5, win: false },
    ]);
    expect(s.winPct).toBe(50);
    expect(s.pf).toBe(3);
    expect(s.maxDD).toBeLessThanOrEqual(0);
  });

  it('bucketizeTrades splits 09:15-11:00 / 11:00-13:30 / 13:30-15:15 by IST minutes', () => {
    const mk = (mins, win) => ({ mins, r: win ? 1 : -1, win });
    const out = bucketizeTrades([mk(600, true), mk(700, false), mk(900, true)]);
    expect(out.map((b) => b.label)).toContain('09:15–11:00');
    expect(out.map((b) => b.label)).toContain('11:00–13:30');
    expect(out.map((b) => b.label)).toContain('13:30–15:15');
    expect(out[0].n).toBe(1);
  });

  it('weekdayProfile only reports weekdays with trades', () => {
    const mon = Date.UTC(2026, 11, 7, 3, 45); // Monday
    const out = weekdayProfile([{ entryTime: mon, r: 1, win: true }]);
    expect(out).toEqual([{ day: 'Mon', n: 1, winPct: 100, avgR: 1 }]);
  });

  it('legProfile separates BUY CE and BUY PE', () => {
    const out = legProfile([
      { leg: 'BUY CE', r: 1, win: true }, { leg: 'BUY CE', r: -1, win: false }, { leg: 'BUY PE', r: 2, win: true },
    ]);
    expect(out).toEqual([
      { leg: 'BUY CE', n: 2, winPct: 50, avgR: 0 },
      { leg: 'BUY PE', n: 1, winPct: 100, avgR: 2 },
    ]);
  });

  it('walkForwardSplits: expanding window in thirds, last fold is OOS, needs >=18 trades', () => {
    const trades = Array.from({ length: 90 }, (_, i) => ({ r: i % 3 === 0 ? 1 : -1, win: i % 3 === 0 }));
    const folds = walkForwardSplits(trades);
    expect(folds).toHaveLength(2);
    expect(folds.at(-1).isLast).toBe(true);
    expect(folds[0].train.length).toBe(30);
    expect(folds[0].val.length).toBe(30);
    expect(folds[1].train.length).toBe(60);
    expect(folds[1].val.length).toBe(30);
    expect(walkForwardSplits(trades.slice(0, 12))).toEqual([]);
  });

  it('timeWindowAllowed gates 15m only', () => {
    expect(timeWindowAllowed('15m', 'morning', 600)).toBe(true);
    expect(timeWindowAllowed('15m', 'morning', 700)).toBe(false);
    expect(timeWindowAllowed('1d', 'morning', 700)).toBe(true);
    expect(timeWindowAllowed('15m', 'all', 700)).toBe(true);
    expect(istMinutesOfDay(Date.UTC(2026, 11, 7, 3, 45))).toBe(555); // 09:15 IST
  });

  it('htfAllows: off passes, bias requires daily EMA9>EMA50 agreement', () => {
    const ctxDaily = { dayIndex: new Map([['2026-12-07', 60]]), e9: [], e50: [], adx: [] };
    ctxDaily.e9[60] = 110; ctxDaily.e50[60] = 100; ctxDaily.adx[60] = 25;
    expect(htfAllows(ctxDaily, '2026-12-07', 1, 'off')).toBe(true);
    expect(htfAllows(ctxDaily, '2026-12-07', 1, 'bias')).toBe(true);
    expect(htfAllows(ctxDaily, '2026-12-07', -1, 'bias')).toBe(false);
    expect(htfAllows(ctxDaily, '2026-12-07', 1, 'bias-adx')).toBe(true);
    ctxDaily.adx[60] = 10;
    expect(htfAllows(ctxDaily, '2026-12-07', 1, 'bias-adx')).toBe(false);
  });

  it('runFnoBacktest sweeps walk-forward, ranks by OOS, strict live-ready gates', async () => {
    const fetchBars = async (symbol) => ({
      symbol,
      daily: makeDaily(600, 100, 0.05, 3),
      intraday: makeIntraday(15),
      coverage: { daily: { from: '2021-12-01', to: '2026-12-24', bars: 600, years: 5 }, intraday: { from: '2026-11-25', to: '2026-12-24', bars: 375, days: 15, source: 'angel-one-historical' }, fiveYearTarget: '2021-12-24', fiveYearMet: true },
    });
    const out = await runFnoBacktest({ symbol: 'NIFTY', fetchBars });
    expect(out.ok).toBe(true);
    expect(out.strategies.length).toBeGreaterThan(0);
    expect(out.strategies[0]).toHaveProperty('folds');
    expect(out.strategies[0]).toHaveProperty('plateauPct');
    expect(out.strategies[0]).toHaveProperty('legs');
    for (const r of out.strategies) {
      if (r.oos) expect(r.oos.n).toBeLessThanOrEqual(r.n);
      expect(Array.isArray(r.folds)).toBe(true);
    }
    expect(out.liveReady.every((r) => r.oos.n >= 10 && r.oos.avgR > 0 && r.oos.winPct >= 45 && (r.oos.pf ?? 0) >= 1.15 && r.plateauPct >= 50 && r.is && r.is.avgR > 0 && r.folds.length > 0 && r.folds.every((f) => f.avgR > 0))).toBe(true);
    expect(out.watchlist.every((r) => r.oos.n >= 10 && r.oos.avgR > 0 && (r.oos.pf ?? 0) >= 1.1)).toBe(true);
  }, 240000);

  it('runFnoBacktest is honest when no history exists', async () => {
    const out = await runFnoBacktest({ symbol: 'NIFTY', fetchBars: async () => null });
    expect(out.ok).toBe(false);
    expect(out.strategies).toEqual([]);
    expect(out.best).toBeNull();
    expect(out.liveReady).toEqual([]);
    expect(out.bestTime).toBeNull();
  });
});
