import { describe, it, expect } from 'vitest';
import { runPremiumStrongBacktest, summarizeStrongBacktest } from '../server/ai/premiumStrongBacktest.js';
import { scorePremiumCandles } from '../server/ai/premiumCandleEngine.js';

// Strongly trending premium series (long-premium): every bar a rising
// impulse with expanding volume. All 9 core layers (body, EMA ribbon,
// SuperTrend, RSI, ADX, volume, VWAP, displacement, MACD) should fire.
function trendingBars(n, start = 9 * 60 + 15) {
  const bars = [];
  let price = 100;
  // Sequential 5m bars from 09:15 IST; roll over to the next day at 15:15.
  let day = 28;
  let mins = start;
  for (let i = 0; i < n; i++) {
    const ms = Date.UTC(2026, 11, day, Math.floor(mins / 60), mins % 60, 0) - 5.5 * 3600_000;
    mins += 5;
    if (mins > 15 * 60 + 15) { day++; mins = 9 * 60 + 15; }
    // ~3-4 pts/bar on a ~100 premium (≈3.5% ATR) — realistic for ATM
    // 5m premium, so the cost gate (costR ≤ 0.2) passes as it does live.
    const drift = 3 + i * 0.05;
    const open = price;
    const close = open + drift;
    bars.push({ time: ms, open, high: close + 0.8, low: open - 0.4, close, volume: 1000 + i * 40 });
    price = close;
  }
  return bars;
}

function flatBars(n) {
  const bars = [];
  let day = 28;
  let mins = 9 * 60 + 15;
  for (let i = 0; i < n; i++) {
    const ms = Date.UTC(2026, 11, day, Math.floor(mins / 60), mins % 60, 0) - 5.5 * 3600_000;
    mins += 5;
    if (mins > 15 * 60 + 15) { day++; mins = 9 * 60 + 15; }
    bars.push({ time: ms, open: 100, high: 100.1, low: 99.9, close: 100, volume: 1000 });
  }
  return bars;
}

describe('premiumStrongBacktest', () => {
  it('insufficient bars returns ok:false', () => {
    const r = runPremiumStrongBacktest(trendingBars(30));
    expect(r.ok).toBe(false);
    expect(r.trades).toEqual([]);
  });

  it('trending series produces STRONG trades scored by the live scorer', () => {
    const bars = trendingBars(80);
    const r = runPremiumStrongBacktest(bars);
    expect(r.ok).toBe(true);
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
    for (const t of r.trades) {
      expect(t.score).toBeGreaterThanOrEqual(80);
      expect(t.grade).toBe('STRONG');
      expect(t.entryIdx).toBe(t.signalIdx + 1);
      expect(t.stop).toBeLessThan(t.entry);
      expect(t.t1).toBeGreaterThan(t.entry);
      expect(t.exits).toHaveProperty('rr1');
      expect(t.exits).toHaveProperty('eod');
    }
  });

  it('flat series produces no trades', () => {
    const r = runPremiumStrongBacktest(flatBars(80));
    expect(r.ok).toBe(true);
    expect(r.trades).toEqual([]);
  });

  it('score of a trade matches a fresh live-scorer call on the same slice', () => {
    const bars = trendingBars(80);
    const r = runPremiumStrongBacktest(bars);
    if (!r.trades.length) return; // covered by trending test
    const t = r.trades[0];
    const rescored = scorePremiumCandles(bars.slice(0, t.signalIdx + 1), { dir: 1, optType: 'CE' });
    expect(rescored.score).toBe(t.score);
  });

  it('one trade per day max', () => {
    const bars = trendingBars(200);
    const r = runPremiumStrongBacktest(bars);
    const days = r.trades.map((t) => t.day);
    expect(new Set(days).size).toBe(days.length);
  });

  it('summarize reports no-trades honestly', () => {
    expect(summarizeStrongBacktest([])).toMatchObject({ ok: false, n: 0 });
  });
});
