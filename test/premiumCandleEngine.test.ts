// Premium Candle Desk (Angel One premium candles) — regression tests.
// Pure scoring: uptrend premium => STRONG BULLISH; flat market => FLAT;
// wrong-direction leg on an uptrend => low score; short input => ok:false.

import { describe, it, expect } from 'vitest';
import {
  scorePremiumCandles,
  premiumTradePlan,
  __clearPremiumCacheForTests,
} from '../server/ai/premiumCandleEngine.js';

function uptrendBars(n = 60) {
  const bars = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o + 0.9 + Math.sin(i / 4) * 0.15;
    bars.push({
      time: Date.now() - (n - i) * 300_000,
      open: o, high: c + 0.2, low: o - 0.1, close: c,
      volume: i === n - 1 ? 1800 : 800 + (i % 5) * 60,
    });
    p = c;
  }
  return bars;
}

function downtrendBars(n = 60) {
  return uptrendBars(n).map((b) => ({
    ...b,
    open: 200 - b.open,
    close: 200 - b.close,
    high: 200 - b.low,
    low: 200 - b.high,
  }));
}

describe('premiumCandleEngine', () => {
  it('bullish uptrend premium scores STRONG', () => {
    const r = scorePremiumCandles(uptrendBars(), { dir: 1, optType: 'CE' });
    expect(r.ok).toBe(true);
    expect(r.grade).toBe('STRONG');
    expect(r.score).toBeGreaterThanOrEqual(75);
    expect(r.direction).toBe('BULLISH');
  });

  it('flat premium scores FLAT', () => {
    const bars = uptrendBars().map((b) => ({ ...b, open: 100, high: 100.3, low: 99.7, close: 100, volume: 800 }));
    const r = scorePremiumCandles(bars, { dir: 1, optType: 'CE' });
    expect(r.grade).toBe('FLAT');
    expect(r.score).toBeLessThan(60);
  });

  it('bearish leg on an uptrend scores low', () => {
    const r = scorePremiumCandles(uptrendBars(), { dir: -1, optType: 'PE' });
    expect(r.score).toBeLessThan(60);
  });

  it('bearish downtrend premium scores STRONG', () => {
    const r = scorePremiumCandles(downtrendBars(), { dir: -1, optType: 'PE' });
    expect(r.ok).toBe(true);
    expect(r.grade).toBe('STRONG');
    expect(r.direction).toBe('BEARISH');
  });

  it('STRONG legs need 0 pts to strong and only failed layers are missing', () => {
    const r = scorePremiumCandles(uptrendBars(), { dir: 1, optType: 'CE' });
    expect(r.grade).toBe('STRONG');
    expect(r.ptsToStrong).toBe(0);
    expect(r.signalState).toBe('STRONG');
    expect(r.layers.every((l) => typeof l.pts === 'number' && typeof l.maxPts === 'number')).toBe(true);
    // STRONG is a threshold (80/110), not all-layers-pass: missing must
    // only list layers that actually failed.
    expect(r.missing.every((m) => r.layers.find((l) => l.id === m.id)?.ok === false)).toBe(true);
  });

  it('flat legs explain what is missing and how many points to STRONG', () => {
    const bars = uptrendBars().map((b) => ({ ...b, open: 100, high: 100.3, low: 99.7, close: 100, volume: 800 }));
    const r = scorePremiumCandles(bars, { dir: 1, optType: 'CE' });
    expect(r.signalState).toBe('NO');
    expect(r.ptsToStrong).toBeGreaterThan(0);
    expect(r.missing.length).toBeGreaterThan(0);
    expect(r.missing.every((m) => m.lostPts > 0)).toBe(true);
  });

  it('insufficient bars returns ok:false', () => {
    const r = scorePremiumCandles(uptrendBars(30), { dir: 1, optType: 'CE' });
    expect(r.ok).toBe(false);
    expect(r.score).toBe(0);
  });

  it('premiumTradePlan uses premium ATR geometry', () => {
    const bars = uptrendBars();
    const r = scorePremiumCandles(bars, { dir: 1, optType: 'CE' });
    const plan = premiumTradePlan(bars, r);
    expect(plan.leg).toBe('BUY CE');
    expect(plan.t1).toBeGreaterThan(plan.entry);
    expect(plan.t2).toBeGreaterThan(plan.t1);
    expect(plan.sl).toBeLessThan(plan.entry);
    expect(plan.rr).toBe(2.0);
  });

  it('cache clear is a no-op-safe seam', () => {
    expect(() => __clearPremiumCacheForTests()).not.toThrow();
  });
});
