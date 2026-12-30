// Regression tests for 2026-12-30 CoinDCX paper-trade loss root causes:
//  1) evaluateReversalGuardV2 must NOT tighten SL into a guaranteed loss
//     on a single-class (tier 1) reversal when 0.15 <= peakR < lockR
//     (MEME #164: entry 0.000409, initSl 0.000405, peak 0.000411 = 0.50R,
//      RV2 tightened SL to 0.000408 after 31s on 1 bearish bar).
//  2) evaluateReversalGuardV2 keeps profit-side tightening on tier 1 and
//     keeps defensive tightening on tier >= 2.
//  3) STRONG_HOLD_MIN is 90m (matches PRIMARY_5M defaultHoldMin) so 15m/5m
//     STRONG_15_5 plans are not systematically penalized with TF-fit STRETCH (−6).
import { describe, it, expect } from 'vitest';
import { evaluateReversalGuardV2 } from '../server/ai/tradeGuards.js';
import { STRONG_HOLD_MIN, buildStrongPlan } from '../server/ai/strongBoard.js';

function makeCandles(count: number, start: number, step: number, baseTime: number, tfMs: number) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = start + i * step;
    const c = o + step * 0.8;
    const h = Math.max(o, c) + Math.abs(start) * 0.002;
    const l = Math.min(o, c) - Math.abs(start) * 0.002;
    out.push({ time: baseTime + i * tfMs, open: o, high: h, low: l, close: c, volume: 100 + i });
  }
  return out;
}

describe('CoinDCX paper loss root-cause fixes (v21.58)', () => {
  it('RV2 tier-1 does not tighten LONG SL below entry (MEME #164 regression)', () => {
    const ev = evaluateReversalGuardV2({
      side: 'LONG',
      entry: 0.000409,
      stopLoss: 0.000405,
      peakPrice: 0.000411, // +0.50R (< lockR 0.75R)
      ltp: 0.000409,
      risk: 0.000004,
      boardFlipped: true, // tier 1 single class
      closedCandles: null,
      mode: 'enforce',
      executionMode: 'PAPER',
      lockR: 0.75,
    });
    expect(ev.tier).toBe(1);
    expect(ev.shouldTighten).toBe(false);
    expect(ev.tightenSl).toBe(0.000405);
  });

  it('RV2 tier-1 does not tighten SHORT SL above entry', () => {
    const ev = evaluateReversalGuardV2({
      side: 'SHORT',
      entry: 100,
      stopLoss: 101,
      peakPrice: 99.5, // +0.50R (< lockR 0.75R)
      ltp: 99.9,
      risk: 1,
      boardFlipped: true,
      closedCandles: null,
      mode: 'enforce',
      executionMode: 'PAPER',
      lockR: 0.75,
    });
    expect(ev.tier).toBe(1);
    expect(ev.shouldTighten).toBe(false);
    expect(ev.tightenSl).toBe(101);
  });

  it('RV2 tier-1 still tightens when lockPrice is profit-side (>= entry)', () => {
    const ev = evaluateReversalGuardV2({
      side: 'LONG',
      entry: 100,
      stopLoss: 99,
      peakPrice: 102, // +2.0R → lockPrice 101.25 >= entry 100
      ltp: 100.5,
      risk: 1,
      boardFlipped: true,
      closedCandles: null,
      mode: 'enforce',
      executionMode: 'PAPER',
      lockR: 0.75,
    });
    expect(ev.tier).toBe(1);
    expect(ev.shouldTighten).toBe(true);
    expect(ev.tightenSl).toBe(101.25);
  });

  it('RV2 tier-2 keeps defensive tightening even below entry', () => {
    const bearishBars = [
      { time: 1, open: 100.2, high: 100.3, low: 99.8, close: 99.9, volume: 100 },
      { time: 2, open: 100.1, high: 100.2, low: 99.7, close: 99.8, volume: 100 },
    ];
    const ev = evaluateReversalGuardV2({
      side: 'LONG',
      entry: 100,
      stopLoss: 99,
      peakPrice: 100.5, // +0.50R → rawLockPrice 99.75 < entry 100
      ltp: 99.9,
      risk: 1,
      boardFlipped: true,
      closedCandles: bearishBars,
      mode: 'enforce',
      executionMode: 'PAPER',
      lockR: 0.75,
    });
    expect(ev.tier).toBe(2);
    expect(ev.shouldTighten).toBe(true);
    expect(ev.tightenSl).toBe(99.75);
  });

  it('STRONG_HOLD_MIN is 90m (matching PRIMARY_5M) so 15m/5m plans carry holdMin 90', () => {
    expect(STRONG_HOLD_MIN).toBe(90);
    const now = 1_700_000_000_000;
    const ctx = makeCandles(80, 100, 0.25, now - 80 * 15 * 60_000, 15 * 60_000);
    const trig = makeCandles(80, 118, 0.05, now - 80 * 5 * 60_000, 5 * 60_000);
    const plan = buildStrongPlan({ symbol: 'TEST', ctxCandles: ctx, trigCandles: trig, ltp: trig[trig.length - 1].close });
    expect(plan.tfFit?.holdMin).toBe(90);
  });
});
