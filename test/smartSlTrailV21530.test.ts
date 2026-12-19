// ============================================================
// test/smartSlTrailV21530.test.ts — v21.53.0 SMART 2-LAYER SL TRAIL
// ------------------------------------------------------------
// Locks the user-approved 5-point design:
//   1. hard catastrophic SL (farther of initial / 1.2×ATR) + closed-candle soft trail
//   2. pullback structure hold (never dragged into fee-floor noise) vs confirmed reversal tighten
//   3. noise band max(0.15R, 0.25×ATR, 2×spread) + arm + min-step/cooldown hysteresis
//   4. ATR-percentile + volume-regime adaptive giveback
//   5. optional paper-only partial booking (25–33%) at +0.75R / TP1
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-sl-test-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;

import { evaluateSmartSlTrail, SMART_SL_DEFAULTS } from '../server/ai/preTp1Trail.js';
import {
  mtfAutoSuperAgentManage, evaluateActiveTradeDeepMonitor,
  __resetMtfAutoForTests, mtfAutoStatus,
} from '../server/ai/mtfAutoLink.js';
import { rememberClosedCandles } from '../server/ai/mtfDualBoard.js';
import {
  openPaperTrade, bookPaperSmartPartial, setPaperSmartHardStop,
  updatePaperTradeStopLoss, _resetForTests as _resetPaperForTests,
} from '../server/intraday/paperTrading.js';
import { __resetAutoTradeSuperAgentForTests } from '../server/ai/autoTradeSuperAgent.js';

const T = 1000;
const mkBars = (lows: number[], closes: number[], vols?: number[], ts0 = T, step = 300) =>
  lows.map((l, i) => ({
    t: ts0 + i * step,
    o: closes[i],
    h: Math.max(closes[i], l) + 0.25,
    l,
    c: closes[i],
    v: vols ? vols[i] : 100,
  }));

const baseLong: Record<string, any> = {
  mode: 'enforce', side: 'LONG', entry: 100, initialStopLoss: 99, currentStopLoss: 99,
  peakPrice: 100.8, ltp: 100.7, risk: 1, feeFloor: 100.12,
  volClass: 'NORMAL', momentumState: 'STEADY', atrAbs: 0.5,
  allowMove: true, openedAt: 1_000_000, now: 2_000_000,
};
const oneBar = [{ t: 1000, o: 100, h: 100.7, l: 99.8, c: 100.5, v: 100 }];

describe('v21.53.0 smart SL — offline/off + 2-layer hard SL', () => {
  it('off mode returns unavailable and never proposes a stop', () => {
    const r = evaluateSmartSlTrail({ ...baseLong, mode: 'off', closedCandles: oneBar });
    expect(r.available).toBe(false);
    expect(r.applied).toBe(false);
    expect(r.proposedSl).toBeNull();
    expect(r.reason).toBe('mode_off');
  });

  it('hard catastrophic SL = farther of initial SL and 1.2×ATR (LONG + SHORT)', () => {
    const hiAtr = evaluateSmartSlTrail({ ...baseLong, atrAbs: 1.0, closedCandles: oneBar });
    expect(hiAtr.hardSl).toBe(98.8);
    expect(hiAtr.hardSlSource).toBe('atr_1.2x');
    const loAtr = evaluateSmartSlTrail({ ...baseLong, atrAbs: 0.5, closedCandles: oneBar });
    expect(loAtr.hardSl).toBe(99);
    expect(loAtr.hardSlSource).toBe('initial');

    const shortR = evaluateSmartSlTrail({
      ...baseLong, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88, atrAbs: 1.0, peakPrice: 99.0, ltp: 99.0, closedCandles: oneBar,
    });
    expect(shortR.hardSl).toBe(101.2);
    expect(shortR.hardSlSource).toBe('atr_1.2x');
  });
});

describe('v21.53.0 smart SL — arm, closed-candle soft trail, noise band', () => {
  it('arms only at max(0.6R, feeR+0.20R) or TP1 hit (TP1 mirror included)', () => {
    const below = evaluateSmartSlTrail({ ...baseLong, peakPrice: 100.59, ltp: 100.5, closedCandles: oneBar });
    expect(below.armed).toBe(false);
    expect(below.armReason).toBe('below_arm_threshold');
    expect(below.applied).toBe(false);
    expect(below.proposedSl).toBeNull();
    expect(below.wouldApplySl).toBeNull();

    const atArm = evaluateSmartSlTrail({ ...baseLong, peakPrice: 100.6, ltp: 100.55, closedCandles: oneBar });
    expect(atArm.armed).toBe(true);
    expect(atArm.armR).toBe(0.6);

    const tpHit = evaluateSmartSlTrail({ ...baseLong, peakPrice: 100.30, ltp: 100.25, t1: 100.30, closedCandles: oneBar });
    expect(tpHit.armed).toBe(true);
    expect(tpHit.armReason).toBe('tp1_hit');
  });

  it('noise band = max(0.15R, 0.25×ATR, 2×spread, minBufferR) around fee floor', () => {
    const rAtr = evaluateSmartSlTrail({ ...baseLong, atrAbs: 1.0, closedCandles: oneBar });
    expect(rAtr.noiseTerms.atrR).toBe(0.25);
    expect(rAtr.noiseBandR).toBe(0.25);
    expect(rAtr.noLossSl).toBe(100.37);

    const rSpread = evaluateSmartSlTrail({ ...baseLong, atrAbs: 0.4, spread: 0.15, closedCandles: oneBar });
    expect(rSpread.noiseTerms.spreadR).toBe(0.30);
    expect(rSpread.noiseBandR).toBe(0.30);
    expect(rSpread.noLossSl).toBe(100.42);

    const rFloor = evaluateSmartSlTrail({ ...baseLong, atrAbs: 0.2, minBufferR: 0.20, closedCandles: oneBar });
    expect(rFloor.noiseBandR).toBe(0.20);
  });

  it('soft SL = peak − max(0.6×ATR, givebackR×R) and updates ONLY on a new closed candle', () => {
    const r1 = evaluateSmartSlTrail({ ...baseLong, atrAbs: 0.4, closedCandles: oneBar });
    expect(r1.armed).toBe(true);
    expect(r1.givebackR).toBe(0.55);
    expect(r1.trailDist).toBe(0.55);
    expect(r1.softSl).toBe(100.27); // max(noLoss 100.27, peak 100.8 − 0.55 = 100.25)
    expect(r1.effectiveSl).toBe(100.27);
    expect(r1.applied).toBe(true);
    expect(r1.proposedSl).toBe(100.27);
    expect(r1.softAction).toBe('closed_candle_trail');
    expect(r1.state.softSl).toBe(100.27);

    // Same closed candle, LTP/peak pushed higher → must NOT move.
    const r2 = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, currentStopLoss: 100.27, peakPrice: 101.5, ltp: 101.4,
      state: r1.state, now: 2_200_000, closedCandles: oneBar,
    });
    expect(r2.newClosedCandle).toBe(false);
    expect(r2.softSl).toBe(100.27);
    expect(r2.slChanged).toBe(false);
    expect(r2.stateChanged).toBe(false);
    expect(r2.softReason).toBe('same_closed_candle');
  });

  it('hysteresis: minimum step ≥0.08R and cooldown between moves', () => {
    const bars = mkBars([99.8, 100.0, 100.2], [100.1, 100.3, 100.5], undefined, 1000, 300);
    const state = { softSl: 100.25, hardSl: 99, lastMoveAt: 5_000_000, closedCandleKey: '1300000' };
    // New candle (ts 1900000), peak advances 101.2 → trail 100.65 (+0.40R) but cooldown active.
    const cool = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, currentStopLoss: 100.25, peakPrice: 101.2, ltp: 101.1,
      state, now: 5_030_000, closedCandles: bars,
    });
    expect(cool.newClosedCandle).toBe(true);
    expect(cool.softSl).toBe(100.25);
    expect(cool.hysteresis.blocked).toBe('cooldown');
    expect(cool.stepDeltaR).toBe(0.4);

    // Cooldown over, but peak advance only +0.05R → rejected by min step.
    const tiny = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, currentStopLoss: 100.25, peakPrice: 100.85, ltp: 100.8,
      state: { ...state, lastMoveAt: 5_000_000 }, now: 5_100_000, closedCandles: [...bars, { t: 1000 + 3 * 300, o: 100.5, h: 100.9, l: 100.3, c: 100.8, v: 100 }],
    });
    expect(tiny.softSl).toBe(100.25);
    expect(tiny.hysteresis.blocked).toBe('min_step_not_met');
    expect(Math.abs(tiny.stepDeltaR)).toBeLessThan(SMART_SL_DEFAULTS.minStepR);

    // Cooldown over + step ≥0.08R → accepted.
    const ok = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, currentStopLoss: 100.25, peakPrice: 101.2, ltp: 101.1,
      state: { ...state, lastMoveAt: 5_000_000 }, now: 5_100_000, closedCandles: bars,
    });
    expect(ok.softSl).toBe(100.65);
    expect(ok.applied).toBe(true);
    expect(ok.changeKind).toBe('tighten');
    expect(ok.state.lastMoveAt).toBe(5_100_000);
  });

  it('SHORT mirror trails downward and applies ratchet-only', () => {
    const r = evaluateSmartSlTrail({
      ...baseLong, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88, atrAbs: 0.5, peakPrice: 98.8, ltp: 98.8,
      closedCandles: [{ t: 1000, o: 100, h: 100.5, l: 98.6, c: 98.8, v: 100 }],
    });
    expect(r.noLossSl).toBe(99.73);
    expect(r.softSl).toBe(99.35);
    expect(r.effectiveSl).toBe(99.35);
    expect(r.applied).toBe(true);
    expect(r.changeKind).toBe('tighten');
    expect(r.proposedSl).toBe(99.35);
  });

  it('shadow / move-not-allowed propose the stop but never mutate hysteresis state', () => {
    const shadow = evaluateSmartSlTrail({ ...baseLong, mode: 'shadow', atrAbs: 0.4, closedCandles: oneBar });
    expect(shadow.wouldApplySl).toBe(100.27);
    expect(shadow.applied).toBe(false);
    expect(shadow.proposedSl).toBeNull();
    expect(shadow.state).toBeNull();

    const prev = { softSl: 100.25, hardSl: 99, closedCandleKey: '1000000', lastMoveAt: 2_000_000 };
    const blocked = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, allowMove: false, state: prev, peakPrice: 102, ltp: 101.7,
      now: 3_000_000, closedCandles: [{ t: 1300, o: 100.5, h: 102, l: 100.4, c: 101.7, v: 100 }],
    });
    expect(blocked.applied).toBe(false);
    expect(blocked.wouldApplySl).toBe(101.45);
    expect(blocked.state).toBe(prev);
    expect(blocked.stateChanged).toBe(false);
  });
});

describe('v21.53.0 smart SL — pullback structure hold vs confirmed reversal', () => {
  const lows = [100.5, 100.55, 100.6, 100.7, 100.75, 100.8, 100.85, 100.9];
  const closes = [100.7, 100.75, 100.8, 100.85, 100.9, 100.95, 101.0, 101.05];
  const bars = mkBars(lows, closes);
  const base = {
    ...baseLong, atrAbs: 0.4, currentStopLoss: 100.6, peakPrice: 101.3, ltp: 101.0,
    openedAt: 1_000_000, now: 5_000_000,
  };

  it('PULLBACK verdict inside structure/ATR band holds structure SL (not the tighter fee-floor trail)', () => {
    const state = { softSl: 100.6, hardSl: 99, lastMoveAt: 4_999_000, armedAt: 2_000_000 };
    const r = evaluateSmartSlTrail({ ...base, state, pullbackVerdict: 'PULLBACK', closedCandles: bars });
    expect(r.pullbackVerdict).toBe('PULLBACK');
    expect(r.structure.swingLow).toBe(100.5);
    expect(r.structure.structureSl).toBe(100.44);
    expect(r.structure.closedBreak).toBe(false);
    expect(r.pullbackBandOk).toBe(true);
    expect(r.structureHold).toBe(true);
    expect(r.pullbackHeld).toBe(true);
    expect(r.softAction).toBe('structure_hold');
    // Without pullback hold the trail would have been peak 101.3 − 0.45 = 100.85.
    expect(r.softSl).toBe(100.6);
    // Without pullback hold the trail would have been peak 101.3 − 0.55 = 100.75.
    expect(r.softSl).toBeLessThan(100.75);
  });

  it('pullback structure SL can tighten to structure but still bypasses cooldown; never loosens', () => {
    const state = { softSl: 100.2, hardSl: 99, lastMoveAt: 4_999_999 };
    const r = evaluateSmartSlTrail({ ...base, currentStopLoss: 100.2, state, pullbackVerdict: 'PULLBACK', closedCandles: bars });
    expect(r.softAction).toBe('structure_hold');
    expect(r.softSl).toBe(100.44);
    expect(r.applied).toBe(true);
    expect(r.changeKind).toBe('tighten');
    expect(r.hysteresis.blocked).toBeNull();

    const higher = { softSl: 100.7, hardSl: 99, lastMoveAt: 4_999_999 };
    const hold = evaluateSmartSlTrail({ ...base, currentStopLoss: 100.7, state: higher, pullbackVerdict: 'PULLBACK', closedCandles: bars });
    expect(hold.softSl).toBe(100.7);
    expect(hold.slChanged).toBe(false);
  });

  it('CONFIRMED_REVERSAL bypasses cooldown and tightens to the closed-candle trail', () => {
    const state = { softSl: 100.44, hardSl: 99, lastMoveAt: 4_999_999 };
    const r = evaluateSmartSlTrail({ ...base, currentStopLoss: 100.44, state, pullbackVerdict: 'CONFIRMED_REVERSAL', closedCandles: bars });
    expect(r.confirmedReversal).toBe(true);
    expect(r.softAction).toBe('confirmed_reversal_tighten');
    expect(r.softSl).toBe(100.75); // 101.3 − max(0.24, 0.55)
    expect(r.applied).toBe(true);
    expect(r.hysteresis.blocked).toBeNull();
  });
});

describe('v21.53.0 smart SL — volume regime + ATR percentile adaptivity', () => {
  const state = { softSl: 100.6, hardSl: 99, lastMoveAt: 4_999_000, armedAt: 2_000_000 };

  it('falling-volume pullback HOLDS the stop', () => {
    const bars = mkBars(
      [100.5, 100.55, 100.6, 100.7, 100.75, 100.8, 100.85, 100.5],
      [100.7, 100.75, 100.8, 100.85, 100.9, 100.95, 101.0, 100.6],
      [100, 100, 100, 100, 100, 100, 100, 40],
    );
    const r = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, state, currentStopLoss: 100.6, peakPrice: 101.2, ltp: 100.7,
      now: 5_000_000, closedCandles: bars,
    });
    expect(r.volumeRegime).toBe('falling_volume_pullback');
    expect(r.volumeRatio).toBe(0.4);
    expect(r.softAction).toBe('falling_volume_hold');
    expect(r.softSl).toBe(100.6);
    expect(r.slChanged).toBe(false);
  });

  it('rising-volume breakdown tightens giveback ×0.70', () => {
    const vols = [100, 100, 100, 100, 100, 100, 100, 200];
    const bars = mkBars(
      [100.5, 100.55, 100.6, 100.7, 100.75, 100.8, 100.85, 100.4],
      [100.7, 100.75, 100.8, 100.85, 100.9, 100.95, 101.0, 100.5],
      vols,
    );
    const r = evaluateSmartSlTrail({
      ...baseLong, atrAbs: 0.4, state, peakPrice: 101.3, ltp: 101.0,
      now: 5_100_000, closedCandles: bars,
    });
    expect(r.volumeRegime).toBe('rising_volume_breakdown');
    expect(r.volumeRatio).toBe(2);
    expect(r.volumeMult).toBe(0.7);
    expect(r.givebackR).toBe(0.385); // 0.55 × 0.70
    expect(r.trailDist).toBe(0.385); // max(0.6×0.4=0.24, 0.385)
    expect(r.softSl).toBe(100.915);  // 101.3 − 0.385
    expect(r.softAction).toBe('closed_candle_trail');
  });

  it('ATR percentile widens giveback ≥80th (×1.20) and narrows ≤25th (×0.90)', () => {
    const series = (bigAtEnd: boolean) => {
      const arr: any[] = [];
      for (let i = 0; i < 130; i++) {
        const p = 100 + i * 0.01;
        const big = bigAtEnd ? i >= 105 : i < 105;
        const rng = big ? 1.5 : 0.1;
        arr.push({ t: 1000 + i * 300, o: p, h: p + rng * 0.6, l: p - rng * 0.4, c: p + 0.02, v: 100 });
      }
      return arr;
    };
    const hi = evaluateSmartSlTrail({
      ...baseLong, atrAbs: undefined, currentStopLoss: 99, peakPrice: 100.5, ltp: 100.4,
      closedCandles: series(true),
    });
    expect(hi.atrPercentile).toBeGreaterThanOrEqual(80);
    expect(hi.atrPercentileMult).toBe(1.2);
    expect(hi.givebackR).toBe(0.66);

    const lo = evaluateSmartSlTrail({
      ...baseLong, atrAbs: undefined, currentStopLoss: 99, peakPrice: 100.5, ltp: 100.4,
      closedCandles: series(false),
    });
    expect(lo.atrPercentile).toBeLessThanOrEqual(25);
    expect(lo.atrPercentileMult).toBe(0.9);
    expect(lo.givebackR).toBe(0.495);
  });

  it('HIGH/EXTREME vol classes keep the wider existing giveback table', () => {
    const high = evaluateSmartSlTrail({ ...baseLong, volClass: 'HIGH', momentumState: 'UNKNOWN', atrAbs: 0.4, closedCandles: oneBar });
    const extreme = evaluateSmartSlTrail({ ...baseLong, volClass: 'EXTREME', momentumState: 'UNKNOWN', atrAbs: 0.4, closedCandles: oneBar });
    expect(high.baseGivebackR).toBe(0.75);
    expect(extreme.baseGivebackR).toBe(1.0);
  });
});

describe('v21.53.0 smart SL — optional partial booking plan', () => {
  it('plans 25–33% (default 30%) at +0.75R or TP1 only when armed+enforced', () => {
    const r = evaluateSmartSlTrail({
      ...baseLong, currentStopLoss: 99, ltp: 100.75, peakPrice: 100.85,
      partialEnabled: true, partialPct: 0.30, closedCandles: oneBar,
    });
    expect(r.partialPlan.enabled).toBe(true);
    expect(r.partialPlan.shouldBook).toBe(true);
    expect(r.partialPlan.qtyPct).toBe(0.30);
    expect(r.partialPlan.atR).toBe(0.75);
    expect(r.partialPlan.reason).toBe('partial_r_target');

    // Clamp to 25–33%
    const clampedHi = evaluateSmartSlTrail({
      ...baseLong, currentStopLoss: 99, ltp: 100.8, peakPrice: 100.85,
      partialEnabled: true, partialPct: 0.80, closedCandles: oneBar,
    });
    expect(clampedHi.partialPlan.qtyPct).toBe(0.33);
    const clampedLo = evaluateSmartSlTrail({
      ...baseLong, currentStopLoss: 99, ltp: 100.8, peakPrice: 100.85,
      partialEnabled: true, partialPct: 0.05, closedCandles: oneBar,
    });
    expect(clampedLo.partialPlan.qtyPct).toBe(0.25);

    // Below target → no book
    const below = evaluateSmartSlTrail({
      ...baseLong, currentStopLoss: 99, ltp: 100.7, peakPrice: 100.8,
      partialEnabled: true, partialPct: 0.30, closedCandles: oneBar,
    });
    expect(below.partialPlan.shouldBook).toBe(false);
    expect(below.partialPlan.reason).toBe('below_partial_target');

    // Already booked / shadow → no book
    const already = evaluateSmartSlTrail({
      ...baseLong, currentStopLoss: 99, ltp: 100.8, peakPrice: 100.85,
      partialEnabled: true, partialBooked: true, closedCandles: oneBar,
    });
    expect(already.partialPlan.shouldBook).toBe(false);
    expect(already.partialPlan.reason).toBe('already_booked');
    const shadow = evaluateSmartSlTrail({
      ...baseLong, mode: 'shadow', currentStopLoss: 99, ltp: 100.8, peakPrice: 100.85,
      partialEnabled: true, closedCandles: oneBar,
    });
    expect(shadow.partialPlan.shouldBook).toBe(false);
    expect(shadow.partialPlan.reason).toBe('not_enforced');
  });
});

describe('v21.53.0 paper helpers — smart partial + one-time hard stop (real paper engine)', () => {
  beforeEach(() => { _resetPaperForTests(); });
  afterEach(() => { _resetPaperForTests(); });

  const openLong = (over: Record<string, any> = {}) => {
    const res: any = openPaperTrade({
      symbol: 'BTC', direction: 'LONG', entry: 100, stopLoss: 99, target1: 102, target2: 104,
      qty: 10, market: 'FUTURES', ...over,
    });
    expect(res?.trade?.id).toBeGreaterThan(0);
    return res.trade;
  };

  it('books 25–33% partial in profit with idempotent latch and leaves runner open', () => {
    const t = openLong({ target1: 104, target2: 106 });
    // Below +0.5R profit → refused
    expect(bookPaperSmartPartial(t.id, 100.4).ok).toBe(false);
    // Loss price → refused
    expect(bookPaperSmartPartial(t.id, 99.8).ok).toBe(false);
    const r = bookPaperSmartPartial(t.id, 100.8, 0.30, { atR: 0.75 });
    expect(r.ok).toBe(true);
    expect(r.qty).toBe(3);
    expect(r.pct).toBe(0.30);
    expect(t.remainingQty).toBe(7);
    expect(t.status).toBe('PARTIAL');
    expect(t.smartPartialBooked).toBe(true);
    expect(t.t1Hit).not.toBe(true);
    expect(t.parts).toHaveLength(1);
    expect(t.parts[0].reason).toBe('SMART_PARTIAL_BOOK');
    expect(t.realizedPnl).toBeGreaterThan(0);
    // Idempotent
    const again = bookPaperSmartPartial(t.id, 101.0, 0.30);
    expect(again.ok).toBe(false);
    expect(again.error).toMatch(/already booked/i);
    expect(t.remainingQty).toBe(7);
    // Ratchet SL still works on PARTIAL runner
    const sl = updatePaperTradeStopLoss(t.id, 100.3, 'FUTURES');
    expect(sl.ok).toBe(true);
    expect(sl.stopLoss).toBe(100.3);
  });

  it('refuses partial when position cannot be split or qty too small', () => {
    const t = openLong({ symbol: 'RELIANCE', market: 'INDIA', qty: 1, target1: 104, target2: 106 });
    const r = bookPaperSmartPartial(t.id, 100.9, 0.30);
    expect(r.ok).toBe(false);
    expect(t.remainingQty).toBe(1);
    expect(t.smartPartialBooked).not.toBe(true);
  });

  it('one-time hard stop may widen paper SL only once; tighter hard stop does not move SL', () => {
    const t = openLong();
    expect(t.stopLoss).toBe(99);
    const widened = setPaperSmartHardStop(t.id, 98.5);
    expect(widened.ok).toBe(true);
    expect(widened.updated).toBe(true);
    expect(t.stopLoss).toBe(98.5);
    expect(t.smartHardStop).toBe(98.5);
    expect(t.initialStopLoss ?? 99).toBe(99);
    // second attempt refused
    expect(setPaperSmartHardStop(t.id, 98.2).ok).toBe(false);
    expect(t.stopLoss).toBe(98.5);

    _resetPaperForTests();
    const t2 = openLong();
    const tighter = setPaperSmartHardStop(t2.id, 99.5);
    expect(tighter.ok).toBe(true);
    expect(tighter.updated).toBe(false);
    expect(t2.stopLoss).toBe(99);
    // Once the trail has progressed, hard stop placement is refused
    _resetPaperForTests();
    const t3 = openLong();
    t3.smartPartialBooked = true;
    const late = setPaperSmartHardStop(t3.id, 98.5);
    expect(late.ok).toBe(false);
    expect(t3.stopLoss).toBe(99);
  });
});

describe('v21.53.0 deep monitor wiring — smart trail engine + exit labels', () => {
  const now = 10_000_000;
  const bars = [
    { t: 1000, o: 100, h: 100.7, l: 99.8, c: 100.5, v: 100 },
    { t: 1300, o: 100.5, h: 100.9, l: 100.3, c: 100.8, v: 100 },
    { t: 1600, o: 100.8, h: 101.1, l: 100.6, c: 101.0, v: 100 },
  ];
  const cfg = {
    smartSlTrail: 'enforce', smartSlArmR: 0.6, smartSlMinStepR: 0.08,
    smartSlCooldownMs: 60_000, smartSlPartialBook: true, smartSlPartialPct: 0.30,
    pullbackReversalMinScore: 65,
  };
  const tradeBase: Record<string, any> = {
    symbol: 'BTC', market: 'CRYPTO', execMarket: 'FUTURES', ccy: 'USDT',
    mode: 'PRIMARY_5M', holdMin: 70, side: 'LONG', entry: 100,
    stopLoss: 99, initialStopLoss: 99, trailedStopLoss: 99, peakPrice: 100.9, ltp: 100.8,
    t1: 102, t2: 104, qty: 1, leverage: 5, executionMode: 'PAPER',
    openedAt: 1_000_000, status: 'OPEN', autoTrade: true,
    atrPct: 0.5, volClass: 'NORMAL', momentumState: 'STEADY', feeBreakevenPrice: 100.12,
  };
  const liveCtx = (over: Record<string, any> = {}) => ({
    ltp: 100.8, closedCandles: bars, smartSlTrail: 'enforce', preTp1Cfg: cfg,
    preTp1Trail: 'off', proExitPolicy: true, closeAtTp1: false,
    allowSlMove: true, now, ...over,
  });

  it('enforce applies soft trail while legacy preTp1Trail stays off; arm threshold, partial plan, stage label', () => {
    const ev = evaluateActiveTradeDeepMonitor(tradeBase, liveCtx());
    expect(ev.smartSlTrail?.available).toBe(true);
    expect(ev.smartSlTrail?.mode).toBe('enforce');
    expect(ev.smartSlTrail?.armed).toBe(true);
    expect(ev.smartSlTrail?.armR).toBe(0.6);
    expect(ev.smartSlTrail?.softSl).toBe(100.45);
    expect(ev.smartSlTrail?.noLossSl).toBe(100.27);
    expect(ev.smartSlTrail?.engineSl).toBe(100.45);
    expect(ev.smartSlTrail?.applied).toBe(true);
    expect(ev.smartSlTrail?.proposedSl).toBe(100.45);
    expect(ev.smartSlTrail?.partialPlan.shouldBook).toBe(true);
    expect(ev.stageCode).toBe('STAGE_0C_SMART_SL_TRAIL');
    expect(ev.stageLabel).toMatch(/Smart 2-Layer SL Trail/);
    expect(ev.slTrailed).toBe(true);
    expect(ev.trailedStopLoss).toBe(100.45);
    expect(ev.preTp1Trail?.mode).toBe('off');
    expect(ev.preTp1Trail?.applied).not.toBe(true);
    expect(ev.shouldClose).toBe(false);
  });

  it('same closed candle does not move the trail; new closed candle ratchets it further', () => {
    const ev1 = evaluateActiveTradeDeepMonitor(tradeBase, liveCtx());
    const t2 = {
      ...tradeBase, stopLoss: ev1.trailedStopLoss, trailedStopLoss: ev1.trailedStopLoss,
      peakPrice: ev1.peakPrice, smartSlTrail: ev1.smartSlTrail,
    };
    const ev2 = evaluateActiveTradeDeepMonitor(t2, liveCtx({ ltp: 101.3, now: now + 30_000 }));
    expect(ev2.smartSlTrail?.newClosedCandle).toBe(false);
    expect(ev2.smartSlTrail?.softSl).toBe(100.45);
    expect(ev2.slTrailed).toBe(false);
    expect(ev2.trailedStopLoss).toBe(100.45);

    const newBars = [...bars, { t: 1900, o: 101.0, h: 101.6, l: 100.9, c: 101.5, v: 100 }];
    const ev3 = evaluateActiveTradeDeepMonitor(t2, liveCtx({
      ltp: 101.5, closedCandles: newBars, now: now + 120_000,
    }));
    expect(ev3.smartSlTrail?.newClosedCandle).toBe(true);
    expect(ev3.smartSlTrail?.softSl).toBeGreaterThan(100.45);
    expect(ev3.slTrailed).toBe(true);
    expect(ev3.trailedStopLoss).toBe(ev3.smartSlTrail?.proposedSl);
  });

  it('shadow mode proposes without moving the stop', () => {
    const ev = evaluateActiveTradeDeepMonitor(tradeBase, liveCtx({ smartSlTrail: 'shadow' }));
    expect(ev.smartSlTrail?.applied).toBe(false);
    expect(ev.smartSlTrail?.wouldApplySl).toBe(100.45);
    expect(ev.smartSlTrail?.engineSl).toBe(99);
    expect(ev.slTrailed).toBe(false);
    expect(ev.stageLabel).toMatch(/SMART SL SHADOW/);
  });

  it('LIVE row is safety-gated: enforce config degrades to shadow proposals, never tightens', () => {
    const ev = evaluateActiveTradeDeepMonitor({ ...tradeBase, executionMode: 'LIVE' }, liveCtx());
    expect(ev.smartSlTrail?.mode).toBe('shadow');
    expect(ev.smartSlTrail?.requestedMode).toBe('enforce');
    expect(ev.smartSlTrail?.liveShadowGated).toBe(true);
    expect(ev.smartSlTrail?.applied).toBe(false);
    expect(ev.smartSlTrail?.proposedSl).toBeNull();
    expect(ev.smartSlTrail?.wouldApplySl).toBe(100.45);
    expect(ev.smartSlTrail?.engineSl).toBe(99);
    expect(ev.slTrailed).toBe(false);
    expect(ev.trailedStopLoss).toBe(99);
    expect(ev.stageLabel).toMatch(/SMART SL SHADOW/);
  });

  it('fee-covered trailed-SL hit uses the honest TRAILED_SL_PROFIT_BOOKED exit label', () => {
    const ev = evaluateActiveTradeDeepMonitor({
      ...tradeBase, stopLoss: 100.45, trailedStopLoss: 100.45, peakPrice: 101.2,
      smartSlTrail: { state: { softSl: 100.45, hardSl: 99, closedCandleKey: '3100000', lastMoveAt: now - 10_000 } },
    }, liveCtx({
      ltp: 100.40, now: now + 30_000,
      closedCandles: [...bars, { t: 1900, o: 101.0, h: 101.4, l: 100.9, c: 101.2, v: 100 }],
    }));
    expect(ev.slTrailed).toBe(false);
    expect(ev.smartSlTrail?.softSl).toBe(100.45);
    expect(ev.feeCovered).toBe(true);
    expect(ev.shouldBookProfitNow).toBe(true);
    expect(ev.exitReason).toBe('TRAILED_SL_PROFIT_BOOKED');
    expect(ev.shouldClose).toBe(true);
  });
});

describe('v21.53.0 super-agent lane — smart trail SL sync + optional paper partial', () => {
  const NOW = Date.now();
  const DAY = '2026-12-19';
  function autoRow(over: Record<string, any> = {}) {
    return {
      paperId: 777, executionMode: 'PAPER', traded: true, fullControl: false, openedInLiveMode: false,
      openedBy: 'AUTO', autoTrade: true,
      symbol: 'BTC', market: 'CRYPTO', execMarket: 'FUTURES', ccy: 'USDT',
      side: 'LONG', score: 88, tier: 'ELITE', mode: 'PRIMARY_5M', holdMin: 70,
      entry: 100, stopLoss: 99, initialStopLoss: 99, trailedStopLoss: 99,
      peakPrice: 100, t1: 102, t2: 104, qty: 10, leverage: 5,
      feeBreakevenPrice: 100.2,
      atrPct: 1.0, volClass: 'NORMAL', momentumState: 'UNKNOWN', t1ClosePct: 0.5,
      openedAt: NOW - 5 * 60_000, dayKey: DAY, status: 'OPEN', directionVerified: true,
      deepMonitorStage: 'STAGE_0_INITIAL_GUARD', superAgentState: 'ARMED',
      ...over,
    };
  }
  function fakePaper() {
    const mirror: any = {
      id: 777, symbol: 'BTC', market: 'FUTURES', direction: 'LONG', status: 'OPEN',
      entry: 100, qty: 10, remainingQty: 10, stopLoss: 99, target1: 102, target2: 104,
      realizedPnl: 0, t1Hit: false, parts: [], openedAt: NOW - 5 * 60_000,
    };
    const calls: any = { sl: [], smartPartial: [], hardStop: [], closed: [], booked: [] };
    const paper: any = {
      getPaperSummary: vi.fn(() => ({
        open: mirror.status === 'CLOSED' ? [] : [mirror],
        closedToday: mirror.status === 'CLOSED' ? [mirror] : [],
      })),
      bookPaperT1Partial: vi.fn((id: any, px: number) => {
        calls.booked.push({ id, px }); mirror.t1Hit = true;
        return { ok: true, trade: mirror, t1Pct: 0.5, note: 'booked' };
      }),
      bookPaperSmartPartial: vi.fn((id: any, px: number, pct: number, meta: any) => {
        calls.smartPartial.push({ id, px, pct, meta });
        mirror.remainingQty = 7;
        return { ok: true, booked: true, qty: 3, pct, price: px, trade: mirror };
      }),
      setPaperSmartHardStop: vi.fn((id: any, sl: number) => {
        calls.hardStop.push({ id, sl }); return { ok: true, updated: false, stopLoss: 99 };
      }),
      closePaperTrade: vi.fn((id: any, _q: any, reason: string) => {
        calls.closed.push({ id, reason }); mirror.status = 'CLOSED'; return { ok: true, trade: mirror };
      }),
      openPaperTrade: vi.fn(() => ({ ok: true, trade: { id: 901, ...mirror } })),
      updatePaperTradeStopLoss: vi.fn((...args: any[]) => { calls.sl.push(args); return { ok: true }; }),
      updatePaperTradeTarget2: vi.fn(() => ({ ok: true })),
      evaluatePaper: vi.fn(),
    };
    return { paper, calls, mirror };
  }
  function agentP(paper: any) {
    return {
      paper,
      quotes: { 'FUTURES|BTC': { price: 100 }, BTC: { price: 100 } },
      getBoardRow: vi.fn(() => null),
      getLiveCtx: vi.fn(async () => ({})),
      notify: vi.fn(async () => {}),
      fx: 102, walletEquityINR: 10_000,
      siteLiveByDesk: { crypto: false, india: false }, killSwitch: false,
    };
  }
  const bookLatest = () => (mtfAutoStatus().book || []).find((b: any) => b.symbol === 'BTC');

  beforeEach(() => {
    __resetAutoTradeSuperAgentForTests();
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'paper', minScore: 75, closeAtTp1: false,
        desks: { india: false, crypto: true }, maxTradesPerDay: 10,
        smartSlTrail: 'enforce', smartSlPartialBook: true, smartSlPct: 0.30,
        smartSlPartialPct: 0.30, smartSlArmR: 0.6, smartSlMinStepR: 0.08, smartSlCooldownMs: 60_000,
        preTp1Trail: 'off',
      },
      state: { book: [autoRow()] },
    });
    // 3 closed 5m candles + forming bar stored in the closed-candle cache.
    rememberClosedCandles({
      symbol: 'BTC', market: 'FUTURES', tf: '5m', now: NOW + 5_000,
      candles: [
        { ts: NOW - 900_000, open: 100.1, high: 100.5, low: 100.0, close: 100.3, volume: 100 },
        { ts: NOW - 600_000, open: 100.3, high: 101.1, low: 100.2, close: 100.9, volume: 100 },
        { ts: NOW - 300_000, open: 100.9, high: 101.2, low: 100.6, close: 100.8, volume: 100 },
        { ts: NOW, open: 100.8, high: 101.3, low: 100.7, close: 101.1, volume: 100 },
      ],
    });
  });
  afterEach(() => { __resetAutoTradeSuperAgentForTests(); __resetMtfAutoForTests(); });

  it('enforced smart trail places hard backstop while unarmed, then syncs paper SL and books the optional paper partial at +0.75R', async () => {
    const { paper, calls, mirror } = fakePaper();
    // Tick 1 — unarmed opening tick: one-time paper hard catastrophic SL placement (98.8 = 100 − 1.2×ATR).
    const out1 = await mtfAutoSuperAgentManage({
      symbol: 'BTC', market: 'CRYPTO', ltp: 100.1, tickAgeMs: 40, now: NOW + 2_000, p: agentP(paper),
    });
    expect(out1.ok).toBe(true);
    expect(out1.closed).toBe(false);
    expect(out1.smartSlTrail?.armed).toBe(false);
    expect(calls.hardStop.length).toBe(1);
    expect(calls.hardStop[0]).toEqual({ id: 777, sl: 98.8 });
    expect(calls.smartPartial.length).toBe(0);

    // Tick 2 — armed +0.85R: closed-candle soft trail + optional 30% paper partial.
    const out = await mtfAutoSuperAgentManage({
      symbol: 'BTC', market: 'CRYPTO', ltp: 100.85, tickAgeMs: 40, now: NOW + 5_000, p: agentP(paper),
    });
    expect(out.ok).toBe(true);
    expect(out.closed).toBe(false);
    expect(out.smartSlTrail?.applied).toBe(true);
    expect(out.smartSlTrail?.armed).toBe(true);
    expect(out.smartSlTrail?.softSl).toBe(100.45);
    expect(calls.hardStop.length).toBe(1); // one-time only
    // Optional paper partial booked 30% (qty 3) at +0.75R.
    expect(calls.smartPartial.length).toBe(1);
    expect(calls.smartPartial[0].id).toBe(777);
    expect(calls.smartPartial[0].px).toBe(100.85);
    expect(calls.smartPartial[0].pct).toBe(0.3);
    expect(out.action).toBe('SMART_PARTIAL_BOOKED');
    expect(mirror.remainingQty).toBe(7);
    // SL ratchet reached the paper engine.
    expect(calls.sl.length).toBe(1);
    expect(calls.sl[0][1]).toBe(100.45);
    const row = bookLatest();
    // mtfAutoStatus() runs the read-only heartbeat (no fresh quote → allowSlMove:false),
    // so the persisted hysteresis state + engine SL are the honest book evidence here.
    expect(row?.smartSlTrail?.engineSl).toBe(100.45);
    expect(row?.smartSlTrail?.state?.softSl).toBe(100.45);
    expect(row?.smartSlTrail?.state?.partialBooked).toBe(true);
    expect(row?.smartSlTrail?.partialPlan?.reason).toBe('already_booked');
    expect(row?.smartSlPartialBooked).toBe(NOW + 5_000);
    expect(row?.smartHardStopSetAt).toBe(NOW + 2_000);
  });

  it('LIVE row never receives smart-trail SL/partial/hard-stop actions even when config is enforce', async () => {
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'live', minScore: 75, closeAtTp1: false,
        desks: { india: false, crypto: true }, maxTradesPerDay: 10,
        smartSlTrail: 'enforce', smartSlPartialBook: true, smartSlPartialPct: 0.30,
        smartSlArmR: 0.6, smartSlMinStepR: 0.08, smartSlCooldownMs: 60_000,
        preTp1Trail: 'off',
      },
      state: {
        book: [autoRow({
          executionMode: 'LIVE', openedInLiveMode: true, liveOrderId: 'live-1', livePositionId: 'live-pos-1',
        })],
      },
    });
    const { paper, calls } = fakePaper();
    const liveSl = vi.fn(async () => ({ ok: true }));
    (paper as any).liveUpdateSl = liveSl;
    const out = await mtfAutoSuperAgentManage({
      symbol: 'BTC', market: 'CRYPTO', ltp: 100.85, tickAgeMs: 40, now: NOW + 5_000, isRuntimeClock: false, p: agentP(paper),
    });
    expect(out.ok).toBe(true);
    expect(out.smartSlTrail?.mode).toBe('shadow');
    expect(out.smartSlTrail?.liveShadowGated).toBe(true);
    expect(out.smartSlTrail?.applied).toBe(false);
    expect(out.smartSlTrail?.wouldApplySl).toBe(100.45);
    expect(out.smartSlTrail?.engineSl).toBe(99);
    expect(calls.hardStop.length).toBe(0);
    expect(calls.smartPartial.length).toBe(0);
    expect(calls.sl.length).toBe(0);
    expect(liveSl).not.toHaveBeenCalled();
    expect(bookLatest()?.stopLoss).toBe(99);
  });

  it('default config (smartSlTrail off / partial off) never touches smart partial or hard stop', async () => {
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'paper', minScore: 75, closeAtTp1: false,
        desks: { india: false, crypto: true }, preTp1Trail: 'off',
      },
      state: { book: [autoRow()] },
    });
    const { paper, calls } = fakePaper();
    const out = await mtfAutoSuperAgentManage({
      symbol: 'BTC', market: 'CRYPTO', ltp: 100.85, tickAgeMs: 40, now: NOW + 5_000, p: agentP(paper),
    });
    expect(out.ok).toBe(true);
    expect(calls.smartPartial.length).toBe(0);
    expect(calls.hardStop.length).toBe(0);
    expect(out.smartSlTrail?.mode).toBe('off');
  });
});
