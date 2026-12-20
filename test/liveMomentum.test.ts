import { it, expect, vi } from 'vitest';
import { macd, momentumAgreement } from '../server/ai/lib/indicators.js';
import { overlayTickOnCandles } from '../server/ai/cxWsCandles.js';
import { patchLiveSpotIntoBars } from '../server/ai/nseFnoBoard.js';

it('uses successive histogram values instead of MACD line delta', () => {
  const prices = Array.from({length: 60}, (_, i) => 100 + Math.sin(i / 4) * 7);
  const current = macd(prices);
  expect(current.histSlope).toBeCloseTo(current.hist - macd(prices.slice(0,-1)).hist, 10);
});
it('abstains on deceleration or conflicting evidence in both directions', () => {
  for (const sign of [1,-1]) {
    const r = 50 + 15 * sign;
    expect(momentumAgreement(r, {hist: sign, histSlope: -sign})).toBe('NEUTRAL');
    expect(momentumAgreement(r, {hist: -sign, histSlope: -sign})).toBe('NEUTRAL');
    expect(momentumAgreement(r, {hist: sign, histSlope: sign})).toBe(sign > 0 ? 'BULL' : 'BEAR');
  }
});
it('does not backdate a CoinDCX quote into a missing bar', () => {
  const bars = [0, 300000].map(time => ({ time, open: 99, high: 100, low: 98, close: 100 }));
  expect(overlayTickOnCandles(bars, {price: 101, atMs: 900000}, '5m')).toBe(bars);
});
it('rolls at NSE 5m and 15m boundaries without changing the closed bar', () => {
  vi.useFakeTimers();
  try {
    const now = Date.parse('2026-06-15T10:00:00+05:30');
    vi.setSystemTime(now);
    for (const tf of [5,15]) {
      const last = { time: now - tf * 60000, open: 99, high: 100, low: 98, close: 100 };
      const out = patchLiveSpotIntoBars([last], 102, tf);
      expect(out[0]).toEqual(last);
      expect(out[1]).toMatchObject({time: now, close: 102});
    }
  } finally { vi.useRealTimers(); }
});
