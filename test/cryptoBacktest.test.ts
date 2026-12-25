// Crypto Lab engine — pure-function tests (no network).
import { describe, it, expect } from 'vitest';
import { buildContext, precomputeSignals, simulateFromSignals, summarizeTrades, walkForwardSplits, hourProfile } from '../server/ai/cryptoBacktest.js';

function syntheticBars(n = 600, seed = 42) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const bars = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    const drift = rnd() - 0.48;
    const open = price;
    const close = open * (1 + drift * 0.01);
    const high = Math.max(open, close) * (1 + rnd() * 0.003);
    const low = Math.min(open, close) * (1 - rnd() * 0.003);
    bars.push({ time: 1700000000000 + i * 3600_000, open, high, low, close, volume: 100 + rnd() * 50 });
    price = close;
  }
  return bars;
}

describe('cryptoBacktest engine', () => {
  it('buildContext produces aligned indicator arrays', () => {
    const bars = syntheticBars(200);
    const ctx = buildContext(bars);
    expect(ctx.bars).toHaveLength(200);
    expect(ctx.closes).toHaveLength(200);
    expect(ctx.atr[100]).toBeGreaterThan(0);
    expect(ctx.donchianHi[20]).toBeGreaterThan(0);
  });

  it('precomputeSignals fires only valid directions', () => {
    const bars = syntheticBars(400);
    const sigs = precomputeSignals(buildContext(bars));
    for (const [id, arr] of Object.entries(sigs)) {
      expect(arr).toHaveLength(bars.length);
      expect(arr.every((v) => v === -1 || v === 0 || v === 1), `${id} has bad value`).toBe(true);
    }
  });

  it('simulateFromSignals respects filters and produces R-trades', () => {
    const bars = syntheticBars(500);
    const ctx = buildContext(bars);
    const sigs = precomputeSignals(ctx);
    const { trades } = simulateFromSignals(ctx, sigs['donchian'], { tf: '1h', exitMode: 'fixed', rr: 2.2, maxHoldBars: 12 });
    expect(trades.length).toBeGreaterThan(0);
    for (const t of trades) {
      expect(t.r).toBeGreaterThan(-1.3);
      expect(t.r).toBeLessThan(3);
      expect(['SL', 'T1/T2', 'TIME']).toContain(t.exitWhy);
    }
    const s = summarizeTrades(trades);
    expect(s.n).toBe(trades.length);
  });

  it('hourProfile buckets by UTC hour and sorts by avgR', () => {
    const trades = [
      { utcHour: 2, win: true, r: 1.0 }, { utcHour: 2, win: true, r: 1.0 },
      { utcHour: 9, win: false, r: -1.1 }, { utcHour: 9, win: false, r: -1.1 },
    ];
    const hp = hourProfile(trades);
    expect(hp[0].hour).toBe(2);
    expect(hp[0].winPct).toBe(100);
  });

  it('walkForwardSplits returns two folds for enough trades', () => {
    const trades = Array.from({ length: 30 }, (_, i) => ({ win: i % 2 === 0, r: i % 2 === 0 ? 1 : -1 }));
    const folds = walkForwardSplits(trades);
    expect(folds).toHaveLength(2);
    expect(folds.at(-1).isLast).toBe(true);
  });
});
