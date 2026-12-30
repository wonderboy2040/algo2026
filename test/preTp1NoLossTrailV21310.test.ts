// ============================================================
// test/preTp1NoLossTrailV21310.test.ts — v21.31.0 PRE-TP1 NO-LOSS SMART TRAIL
// ------------------------------------------------------------
// USER SPEC: Auto Trade lagne ke baad AI agent ko TP1 ka wait nahi karna —
// highest volatility me smart SL trail, no-loss-only-profit floor, live
// direction/trend ke hisaab se tighten. Ratchet-only: SL kabhi loose nahi.
//
// LOCKS:
//   T1  LONG arm → fee-breakeven + vol buffer (not raw entry)
//   T2  below arm threshold = initial SL untouched
//   T3  fee not covered = never arm
//   T4  HIGH/EXTREME arm later + wider giveback (volatility-aware)
//   T5  adverse live trend tightens only (never loosens)
//   T6  SHORT mirror parity
//   T7  shadow/off never move the stop
//   T8  no proposal at/through LTP + strict ratchet
//   T9  stale quote (`allowMove:false`) cannot ratchet
//   T10 deep-monitor integration + stage code
//   T11 trail hit books fee-safe profit; gap-through is labelled honestly
// ============================================================
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-tp1-trail-21310-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;

import {
  evaluatePreTp1NoLossTrail, PRE_TP1_VOL_PROFILE, progressiveProfitLockR,
} from '../server/ai/preTp1Trail.js';
import {
  evaluateActiveTradeDeepMonitor, preTp1TrailMode,
} from '../server/ai/mtfAutoLink.js';

const NOW = 1_765_000_000_000;

const base = {
  mode: 'enforce',
  side: 'LONG',
  entry: 100,
  initialStopLoss: 99,
  currentStopLoss: 99,
  peakPrice: 100,
  ltp: 100,
  risk: 1,
  feeFloor: 100.12, // FUTURES 0.12% round trip
  volClass: 'NORMAL',
  momentumState: 'STEADY',
};

function dmTrade(over: Record<string, any> = {}) {
  return {
    symbol: 'BTCUSDT', market: 'FUTURES', execMarket: 'FUTURES', ccy: 'USDT',
    side: 'LONG', entry: 100, entryPrice: 100, stopLoss: 99, initialStopLoss: 99,
    t1: 101, t2: 102, qty: 1, peakPrice: 100, openedAt: NOW - 10 * 60_000,
    proExitPolicy: true,
    ...over,
  };
}

describe('v21.31.0 pre-TP1 no-loss trail — pure engine', () => {
  it('T1 LONG arms at +0.26R and locks real profit above fee-breakeven (v21.54: 0.6R peak → 0.33R floor)', () => {
    const out = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.6, ltp: 100.6 });
    expect(out.mode).toBe('enforce');
    expect(out.armed).toBe(true);
    expect(out.applied).toBe(true);
    // 2026-12-25 INJ fix: NORMAL arm floor lowered 0.38R -> 0.26R so a
    // fee-covered peak (0.31R) locks before a micro-pullback exits it.
    expect(out.armR).toBe(0.27);
    expect(out.noLossSl).toBeCloseTo(100.22, 6);
    // v21.54 [PROFIT-PROTECTION TRAIL]: at +0.6R peak the progressive lock
    // (0.55 × 0.6 = 0.33R) is the binding floor → proposed SL 100.33, i.e. it
    // books +0.33R instead of the old fee-floor+buffer 100.22 (+0.22R).
    // armR = max(NORMAL floor 0.26, feeR 0.12 + 0.15 pad) = 0.27.
    expect(out.progressiveLockR).toBeCloseTo(0.33, 2);
    expect(out.proposedSl).toBeCloseTo(100.33, 6);
    expect(out.lockedProfitR).toBe(0.33);
    expect(out.proposedSl).toBeGreaterThan(out.noLossSl);
    expect(out.ratchetOnly).toBe(true);
    // Never a raw break-even: the buffer is strictly above fee floor.
    expect(out.proposedSl).toBeGreaterThan(100.12);
  });

  it('T1b v21.54 profit-protection trail locks ≥0.50R from a 0.85R peak and never gives back more than the peak', () => {
    const halfR = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.53, ltp: 100.53 });
    expect(halfR.lockedProfitR).toBeGreaterThanOrEqual(0.27);
    expect(halfR.lockedProfitR).toBeLessThanOrEqual(0.30);
    expect(halfR.proposedSl).toBeGreaterThan(100.27);
    expect(halfR.proposedSl).toBeLessThan(100.30);

    const nearOneR = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.85, ltp: 100.85 });
    expect(nearOneR.peakR).toBeCloseTo(0.85, 2);
    expect(nearOneR.lockedProfitR).toBeGreaterThanOrEqual(0.50);
    expect(nearOneR.proposedSl).toBeGreaterThan(100.5);

    // Giveback trail can never sit behind entry when the peak is small.
    const tiny = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.4, ltp: 100.4 });
    expect(tiny.peakR).toBeCloseTo(0.4, 2);
    expect(tiny.givebackR).toBeLessThanOrEqual(tiny.peakR);
  });

  it('T1c INJ-2026-12-25 regression: a fee-covered +0.31R peak locks at the fee+buffer floor (not below_arm_threshold)', () => {
    // Real paper trade #87: entry 5.226, SL 5.1676 (risk 0.0584),
    // feeBreakeven 5.2323 (feeR 0.11), peak 5.244 (peakR 0.31),
    // LTP 5.239 — old NORMAL armR 0.38 never armed, so the exit waited
    // for a pullback. Now armR = max(0.26, feeR + 0.15) = 0.26, so the
    // lock fires and the exit is no-loss (proposedSl above entry).
    // v21.56+ [FEE-COVER NET CUSHION]: the ltp-gap cap (5.236381) sits
    // below feeFloor + 0.08R net cushion (5.23697), so the evaluator
    // SNAPS to the net floor (still ≥0.02R from LTP) instead of booking
    // a dust lock — a 0.18R lock would donate both taker fees for a
    // 0.07R net. Legacy behavior (minNetCushionR: 0) still caps as before.
    const out = evaluatePreTp1NoLossTrail({
      mode: 'enforce', side: 'LONG', entry: 5.226, initialStopLoss: 5.1676,
      currentStopLoss: 5.1676, peakPrice: 5.244, ltp: 5.239, risk: 0.0584,
      feeFloor: 5.2323, volClass: 'NORMAL', momentumState: 'UNKNOWN',
      allowMove: true,
    });
    expect(out.armR).toBe(0.26);
    expect(out.armed).toBe(true);
    expect(out.applied).toBe(true);
    expect(out.reason).toBe('armed_cushion_capped');
    expect(out.proposedSl).toBeCloseTo(5.23697, 4);
    expect(out.proposedSl).toBeGreaterThan(5.226);
    expect(out.proposedSl).toBeLessThan(5.239);
    expect(out.lockedProfitR).toBeGreaterThan(0.18);
    const legacy = evaluatePreTp1NoLossTrail({
      mode: 'enforce', side: 'LONG', entry: 5.226, initialStopLoss: 5.1676,
      currentStopLoss: 5.1676, peakPrice: 5.244, ltp: 5.239, risk: 0.0584,
      feeFloor: 5.2323, volClass: 'NORMAL', momentumState: 'UNKNOWN',
      allowMove: true, minNetCushionR: 0,
    });
    expect(legacy.reason).toBe('armed_cushion_capped');
    expect(legacy.proposedSl).toBeCloseTo(5.236381, 5);
    expect(legacy.proposedSl).toBeGreaterThan(5.226);
    expect(legacy.proposedSl).toBeLessThan(5.239);
    expect(legacy.lockedProfitR).toBeGreaterThan(0.15);
  });

  it('T2 a +0.22R pop is below the arm threshold — initial SL untouched', () => {
    const out = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.22, ltp: 100.05 });
    expect(out.armed).toBe(false);
    expect(out.applied).toBe(false);
    expect(out.proposedSl).toBeNull();
    expect(out.reason).toBe('below_arm_threshold');
  });

  it('T3 fee not covered never arms, even at a large favourable excursion', () => {
    const out = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.08, ltp: 100.08, feeFloor: 100.5,
    });
    expect(out.armed).toBe(false);
    expect(out.reason).toBe('fee_not_covered');
  });

  it('T4 higher volatility arms later and keeps a wider giveback', () => {
    const normal = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 101, ltp: 101 });
    const high = evaluatePreTp1NoLossTrail({ ...base, volClass: 'HIGH', peakPrice: 101, ltp: 101 });
    const extreme = evaluatePreTp1NoLossTrail({ ...base, volClass: 'EXTREME', peakPrice: 101, ltp: 101 });
    expect(PRE_TP1_VOL_PROFILE.EXTREME.armR).toBeGreaterThan(PRE_TP1_VOL_PROFILE.HIGH.armR);
    expect(PRE_TP1_VOL_PROFILE.HIGH.armR).toBeGreaterThan(PRE_TP1_VOL_PROFILE.NORMAL.armR);
    expect(high.givebackR).toBeGreaterThan(normal.givebackR);
    expect(extreme.givebackR).toBeGreaterThan(high.givebackR);
    // v21.46.x [WIDER PRE-TP1 TRAIL]: the giveback TRAIL floor is the room
    // behind the peak — it widens monotonically with volatility (extreme
    // gives the most room). The COMPOSITE proposedSl at ~1.0R peak now lets
    // the fee+buffer no-loss floor dominate (higher vol = bigger buffer), so
    // we assert the trail floor is monotone, not the composite.
    expect(extreme.trailSl).toBeLessThan(high.trailSl);
    expect(high.trailSl).toBeLessThan(normal.trailSl);
    expect(extreme.proposedSl).toBeGreaterThan(100.12);         // still fee-safe
  });

  it('T5 adverse live trend tightens the giveback, favourable never loosens it', () => {
    const steady = evaluatePreTp1NoLossTrail({ ...base, peakPrice: 100.6, ltp: 100.6 });
    const adverse = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.6, ltp: 100.6, tickTrendPct: -0.12, tickTrendAdverse: true,
    });
    const favourable = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.6, ltp: 100.6, tickTrendPct: 0.30,
    });
    expect(adverse.trendAdverse).toBe(true);
    expect(adverse.givebackR).toBeLessThan(steady.givebackR);
    expect(adverse.proposedSl).toBeGreaterThan(steady.proposedSl); // LONG tightens upward
    expect(adverse.proposedSl).toBeGreaterThanOrEqual(adverse.noLossSl);
    expect(favourable.proposedSl).toBe(steady.proposedSl);          // no loosening/widening
  });

  it('T6 SHORT mirror: fee floor − buffer, wider adverse lock, strict ratchet', () => {
    const shortBase = {
      ...base, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88,
    };
    const out = evaluatePreTp1NoLossTrail({ ...shortBase, peakPrice: 99.2, ltp: 99.2 });
    expect(out.side).toBe('SHORT');
    expect(out.armed).toBe(true);
    expect(out.noLossSl).toBeCloseTo(99.78, 6);
    // v21.54 [PROFIT-PROTECTION TRAIL]: at +0.8R the 0.70-step lock
    // (0.67 × 0.8 = 0.536R) is the tightest SHORT floor: 100 − 0.536 = 99.464
    // (lower = more profit locked) — the trade books ~0.54R instead of 0.36R.
    expect(out.progressiveLockR).toBeCloseTo(0.536, 2);
    expect(out.proposedSl).toBeCloseTo(99.464, 6);
    expect(out.proposedSl).toBeLessThanOrEqual(out.noLossSl);
    expect(out.proposedSl).toBeLessThan(99.88);

    const adverse = evaluatePreTp1NoLossTrail({
      ...shortBase, peakPrice: 99.2, ltp: 99.2, tickTrendAdverse: true,
    });
    // v21.54: the 67% profit-lock floor (99.464) already binds tighter than
    // the adverse trail, so an adverse tick can only hold or tighten it.
    expect(adverse.proposedSl).toBeLessThanOrEqual(out.proposedSl); // SHORT never loosens

    const alreadyTighter = evaluatePreTp1NoLossTrail({
      ...shortBase, currentStopLoss: 99.4, peakPrice: 99.2, ltp: 99.2,
    });
    expect(alreadyTighter.applied).toBe(false);
    expect(alreadyTighter.reason).toBe('no_improvement');
  });

  it('T7 shadow reports the proposal without applying; off is inactive', () => {
    const shadow = evaluatePreTp1NoLossTrail({
      ...base, mode: 'shadow', peakPrice: 100.6, ltp: 100.6,
    });
    expect(shadow.armed).toBe(true);
    expect(shadow.applied).toBe(false);
    expect(shadow.proposedSl).toBeNull();
    expect(shadow.wouldApplySl).toBeCloseTo(100.33, 6); // v21.54 profit-protection lock

    const off = evaluatePreTp1NoLossTrail({
      ...base, mode: 'off', peakPrice: 100.6, ltp: 100.6,
    });
    expect(off.available).toBe(false);
    expect(off.armed).toBe(false);
    expect(off.applied).toBe(false);
    expect(off.reason).toBe('mode_off');
  });

  it('T8 caps a would-cross-LTP candidate at ltp-gap (never at/through LTP) and never loosens an existing stop', () => {
    // v21.56+ [FEE-COVER NET CUSHION]: the ltp-gap cap (100.155) sits
    // below feeFloor + 0.08R net cushion (100.20) — holding is now the
    // correct answer (a 0.155R lock donates both taker fees). Legacy
    // minNetCushionR: 0 keeps the 2026-12-25 capped behavior.
    const cross = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.6, ltp: 100.205,
    });
    expect(cross.armed).toBe(true);
    expect(cross.applied).toBe(false);
    expect(cross.proposedSl).toBeNull();
    expect(cross.reason).toBe('armed_cushion_below_net_floor');
    const legacy = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.6, ltp: 100.205, minNetCushionR: 0,
    });
    expect(legacy.armed).toBe(true);
    expect(legacy.applied).toBe(true);
    expect(legacy.reason).toBe('armed_cushion_capped');
    expect(legacy.proposedSl).toBeLessThan(100.205);
    expect(legacy.proposedSl).toBeGreaterThan(100.0);
    // Cap at the net floor itself when LTP leaves room: ltp 100.25 →
    // capped 100.199875 snaps to netFloorSl 100.20 (still ≥0.02R gap).
    const atFloor = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.30, ltp: 100.25,
    });
    expect(atFloor.applied).toBe(true);
    expect(atFloor.proposedSl).toBeCloseTo(100.2, 5);
    expect(atFloor.reason).toBe('armed_cushion_capped');

    const alreadyBetter = evaluatePreTp1NoLossTrail({
      ...base, currentStopLoss: 100.5, peakPrice: 100.6, ltp: 100.6,
    });
    expect(alreadyBetter.applied).toBe(false);
    expect(alreadyBetter.reason).toBe('no_improvement');
  });

  it('T9 stale quote (allowMove:false) computes telemetry but cannot ratchet', () => {
    const stale = evaluatePreTp1NoLossTrail({
      ...base, peakPrice: 100.6, ltp: 100.6, allowMove: false,
    });
    expect(stale.armed).toBe(true);
    expect(stale.applied).toBe(false);
    expect(stale.reason).toBe('move_not_allowed');
    expect(stale.wouldApplySl).toBeCloseTo(100.33, 6); // v21.54 profit-protection lock
  });

  it('invalid side / missing fee floor fail closed', () => {
    expect(evaluatePreTp1NoLossTrail({ ...base, side: 'SIDEWAYS' }).reason).toBe('invalid_side');
    expect(evaluatePreTp1NoLossTrail({ ...base, feeFloor: 0 }).reason).toBe('missing_fee_floor');
  });
});

describe('v21.31.0 pre-TP1 no-loss trail — deep-monitor integration', () => {
  const prev = process.env.PRE_TP1_TRAIL;
  beforeEach(() => { delete process.env.PRE_TP1_TRAIL; });
  afterEach(() => {
    if (prev === undefined) delete process.env.PRE_TP1_TRAIL;
    else process.env.PRE_TP1_TRAIL = prev;
  });

  it('T10a v21.45.1 default is ENFORCE (LIVE-SMALL #1–#2 verified — G10 shadow default lifted); shadow remains the explicit off-switch', () => {
    // v21.45.1 [OPERATOR DECISION]: G10 ke baad LIVE-SMALL #1–#2 proof pass
    // ho chuki hai — trail ab default ENFORCE hai, placed trade par arm +
    // ratchet hoti hai. Shadow/off sirf operator override hai.
    expect(preTp1TrailMode()).toBe('enforce');
    // Explicit operator override (off-switch) abhi bhi kaam karta hai.
    process.env.PRE_TP1_TRAIL = 'shadow';
    try {
      expect(preTp1TrailMode()).toBe('shadow');
    } finally {
      delete process.env.PRE_TP1_TRAIL;
    }
    const ev = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6, preTp1Trail: 'enforce' },
    );
    expect(ev.stageCode).toBe('STAGE_0B_PRE_TP1_TRAIL');
    expect(ev.slTrailed).toBe(true);
    expect(ev.trailedStopLoss).toBeCloseTo(100.33, 6); // v21.54 profit-protection lock
    expect(ev.preTp1Trail).toMatchObject({
      mode: 'enforce', armed: true, applied: true, volClass: 'NORMAL',
    });
    expect(ev.exitReason).toBeNull();
    expect(ev.shouldClose).toBe(false);
    // DEFAULT (v21.45.1 enforce, koi override nahi) me wahi trade ratchet hota
    // hai — exactly wahi activation jo shadow me sirf "would lock" chahiye thi.
    const def = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6 },
    );
    expect(def.stageCode).toBe('STAGE_0B_PRE_TP1_TRAIL');
    expect(def.slTrailed).toBe(true);
    expect(def.preTp1Trail?.mode).toBe('enforce');
    expect(def.preTp1Trail?.applied).toBe(true);
  });

  it('T10b shadow/off are telemetry-only and preserve the initial SL', () => {
    const shadow = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6, preTp1Trail: 'shadow' },
    );
    expect(shadow.stageCode).toBe('STAGE_0_INITIAL_GUARD');
    expect(shadow.trailedStopLoss).toBe(99);
    expect(shadow.slTrailed).toBe(false);
    expect(shadow.preTp1Trail?.wouldApplySl).toBeCloseTo(100.33, 6); // v21.54 profit-protection lock

    const off = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6, preTp1Trail: 'off' },
    );
    expect(off.stageCode).toBe('STAGE_0_INITIAL_GUARD');
    expect(off.trailedStopLoss).toBe(99);
    expect(off.preTp1Trail?.available).toBe(false);
  });

  it('T10c adverse live tick trend tightens the proposal', () => {
    const steady = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6, preTp1Trail: 'enforce' },
    );
    const adverse = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6 }),
      { ltp: 100.6, preTp1Trail: 'enforce', tickTrendPct: -0.10, tickTrendAdverse: true },
    );
    expect(adverse.trailedStopLoss).toBeGreaterThan(steady.trailedStopLoss);
    expect(adverse.preTp1Trail?.trendAdverse).toBe(true);
    expect(adverse.trailedStopLoss).toBeLessThan(100.6); // never cross LTP
  });

  it('T10c2 EXTREME volatility keeps a wider giveback than HIGH', () => {
    const high = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.8, atrPct: 2.0 }),
      { ltp: 100.8, preTp1Trail: 'enforce' },
    );
    const extreme = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.8, atrPct: 4.0 }),
      { ltp: 100.8, preTp1Trail: 'enforce' },
    );
    expect(high.preTp1Trail?.volClass).toBe('HIGH');
    expect(extreme.preTp1Trail?.volClass).toBe('EXTREME');
    expect(extreme.preTp1Trail!.givebackR!).toBeGreaterThan(high.preTp1Trail!.givebackR!);
    expect(extreme.preTp1Trail!.armR).toBeGreaterThan(high.preTp1Trail!.armR);
    // EXTREME keeps a bigger fee-buffer; both proposals stay above the exact
    // fee floor (the wider giveback must never buy back fee risk).
    expect(extreme.preTp1Trail!.noLossSl!).toBeGreaterThan(high.preTp1Trail!.noLossSl!);
    expect(extreme.trailedStopLoss).toBeGreaterThan(100.12);
    expect(high.trailedStopLoss).toBeGreaterThan(100.12);
  });

  it('T10c3 SHORT mirror trails below entry and never crosses LTP', () => {
    const ev = evaluateActiveTradeDeepMonitor(
      dmTrade({
        side: 'SHORT', stopLoss: 101, initialStopLoss: 101,
        t1: 99, t2: 98, peakPrice: 99.2,
      }),
      { ltp: 99.2, preTp1Trail: 'enforce' },
    );
    expect(ev.stageCode).toBe('STAGE_0B_PRE_TP1_TRAIL');
    // v21.54 [PROFIT-PROTECTION TRAIL]: SHORT mirror — at 0.8R peak the
    // 0.70-step progressive lock (0.67 × 0.8 = 0.536R) binds: 100 − 0.536 = 99.464
    // (books ~0.54R instead of the old softened 0.36R).
    expect(ev.trailedStopLoss).toBeCloseTo(99.464, 6);
    expect(ev.trailedStopLoss).toBeLessThan(99.88); // below fee-breakeven for SHORT
    expect(ev.trailedStopLoss).toBeGreaterThan(99.2); // above LTP (SHORT stop is above price)
    expect(ev.preTp1Trail?.applied).toBe(true);
  });

  it('T10d before the arm threshold the initial SL remains the protection', () => {
    const ev = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.2 }),
      { ltp: 100.05 },
    );
    expect(ev.stageCode).toBe('STAGE_0_INITIAL_GUARD');
    expect(ev.trailedStopLoss).toBe(99);
    expect(ev.preTp1Trail?.armed).toBe(false);

    const hit = evaluateActiveTradeDeepMonitor(dmTrade(), { ltp: 98.9 });
    expect(hit.shouldClose).toBe(true);
    expect(hit.exitReason).toBe('INITIAL_SL_PROTECTIVE_EXIT');
  });

  it('T11 a trail hit books fee-safe profit; a gap-through is labelled honestly', () => {
    // Arm first (persisted stop 100.24 — v21.35.5 progressive floor at 0.6R
    // peak), then price trades through it above fees.
    const hit = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6, trailedStopLoss: 100.24, stopLoss: 100.24 }),
      { ltp: 100.18 },
    );
    expect(hit.shouldBookProfitNow).toBe(true);
    expect(hit.exitReason).toBe('TRAILED_SL_PROFIT_BOOKED');

    // Gap below the fee floor: stop did its job but the fill is not fee-safe.
    const gap = evaluateActiveTradeDeepMonitor(
      dmTrade({ peakPrice: 100.6, trailedStopLoss: 100.24, stopLoss: 100.24 }),
      { ltp: 100.05 },
    );
    expect(gap.shouldClose).toBe(true);
    expect(gap.exitReason).toBe('PRE_TP1_TRAIL_FEE_GAP_EXIT');
  });
});

describe('v21.35.5 SUPER TRAIL — progressive profit-lock + ultra-fast adverse gear', () => {
  const b = { ...base };

  it('progressive lock: LOW/NORMAL book early, HIGH/EXTREME ride longer but still book', () => {
    // Below the first shifted threshold → nothing locked yet (v21.54 softened
    // 0.55-step starts at 0.45R NORMAL / 0.50R HIGH / 0.57R EXTREME).
    expect(progressiveProfitLockR(0.4, 'NORMAL', 'STEADY')).toBe(0);
    // v21.54 NORMAL: 0.45R → 55% of peak, 0.70R → 67%, 1.00R → 72% (locks
    // REAL profit early instead of the old 30/45/60%).
    expect(progressiveProfitLockR(0.6, 'NORMAL', 'STEADY')).toBeCloseTo(0.33, 2);
    expect(progressiveProfitLockR(0.8, 'NORMAL', 'STEADY')).toBeCloseTo(0.536, 2);
    expect(progressiveProfitLockR(1.2, 'NORMAL', 'STEADY')).toBeCloseTo(0.864, 2);
    // HIGH: threshold +0.05, scale 0.90 — 0.8R peak trips BOTH 0.45-step
    // (kick-in 0.50R) and 0.70-step (kick-in 0.75R): 0.67×0.90×0.8 = 0.4824R.
    expect(progressiveProfitLockR(0.8, 'HIGH', 'STEADY')).toBeCloseTo(0.4824, 3);
    // Same 0.8R peak: HIGH locks strictly less than NORMAL (smooth wide trail
    // still dominant in high vol; floor compounds but doesn't kill the runner).
    expect(progressiveProfitLockR(0.8, 'HIGH', 'STEADY'))
      .toBeLessThan(progressiveProfitLockR(0.8, 'NORMAL', 'STEADY'));
    expect(progressiveProfitLockR(0.8, 'EXTREME', 'STEADY'))
      .toBeLessThan(progressiveProfitLockR(0.8, 'HIGH', 'STEADY'));
    // Monotone in peak: bigger peak → bigger lock, for every class.
    for (const cls of ['LOW', 'NORMAL', 'HIGH', 'EXTREME']) {
      expect(progressiveProfitLockR(1.0, cls, 'STEADY'))
        .toBeLessThanOrEqual(progressiveProfitLockR(1.4, cls, 'STEADY'));
    }
  });

  it('progressive lock: SURGING gives runner space (later), FADING books early', () => {
    expect(progressiveProfitLockR(0.55, 'NORMAL', 'SURGING')).toBe(0); // 0.45+0.15=0.60 kick-in not tripped at 0.55
    // FADING shifts thresholds EARLY: at 0.6R the 0.70-step (kick-in 0.70−0.15=0.55)
    // has already tripped → v21.54 0.67×0.6 = 0.402R locked vs STEADY's 0.33R.
    expect(progressiveProfitLockR(0.6, 'NORMAL', 'FADING')).toBeCloseTo(0.402, 2);
    // Same 0.6R peak: FADING books more than STEADY (0.70-step already tripped
    // at 0.55R vs STEADY's 0.70R kick-in).
    expect(progressiveProfitLockR(0.6, 'NORMAL', 'FADING'))
      .toBeGreaterThan(progressiveProfitLockR(0.6, 'NORMAL', 'STEADY'));
  });

  it('T12 progressive floor lifts the trail: HIGH-vol 0.9R peak books +0.54R (v21.54 profit-protection lock)', () => {
    const out = evaluatePreTp1NoLossTrail({ ...b, volClass: 'HIGH', peakPrice: 100.9, ltp: 100.9 });
    expect(out.armed).toBe(true);
    expect(out.applied).toBe(true);
    // v21.54 [PROFIT-PROTECTION TRAIL]: at 0.9R HIGH both the 0.45-step
    // (kick-in 0.50R) and 0.70-step (kick-in 0.75R) have tripped →
    // 0.67×0.90×0.9 = 0.5427R — the profit-lock floor binds and books real profit.
    expect(out.progressiveLockR).toBeCloseTo(0.54, 2);
    expect(out.proposedSl).toBeCloseTo(100.5427, 6);
    expect(out.lockedProfitR).toBe(0.54);
    expect(out.proposedSl).toBeGreaterThan(out.trailSl); // lock floor is binding
    expect(out.proposedSl).toBeGreaterThan(out.noLossSl);
  });

  it('T13 adverse gears tighten the trail; LOW+FADING gear-2 hits the 0.14R floor', () => {
    // LOW class (v21.46.x base giveback 0.45R), STEADY, 1.0R peak: gear-1 =
    // max(0.15, 0.45×0.65 = 0.2925) = 0.29R; gear-2 = max(0.10, 0.45×0.40 = 0.18) = 0.18R.
    const steady = evaluatePreTp1NoLossTrail({ ...b, volClass: 'LOW', peakPrice: 101, ltp: 100.95 });
    const g1 = evaluatePreTp1NoLossTrail({
      ...b, volClass: 'LOW', peakPrice: 101, ltp: 100.95, tickTrendPct: -0.02, tickTrendAdverse: true,
    });
    const g2 = evaluatePreTp1NoLossTrail({
      ...b, volClass: 'LOW', peakPrice: 101, ltp: 100.95, tickTrendPct: -0.05, tickTrendAdverse: true,
    });
    expect(steady.adverseGear).toBe(0);
    expect(g1.adverseGear).toBe(1);
    expect(g2.adverseGear).toBe(2);
    expect(steady.givebackR).toBe(0.45);
    expect(g1.givebackR).toBe(0.29);                // max(0.15, 0.45×0.65)
    expect(g2.givebackR).toBe(0.18);                 // max(0.10, 0.45×0.40)
    // Each gear tightens the trail → books MORE (candidate = max of floors,
    // ratchet: gear can never loosen).
    expect(g1.proposedSl).toBeGreaterThanOrEqual(steady.proposedSl);
    expect(g2.proposedSl).toBeGreaterThanOrEqual(g1.proposedSl);
    expect(g2.proposedSl).toBeCloseTo(100.82, 6);    // 101 − 0.18
    // ...and the trail must never sit at/through the live price.
    expect(g2.proposedSl).toBeLessThan(100.95);

    // LOW + FADING: momentum gives back 0.36R base (0.45×0.80) → gear-2 =
    // max(0.10, 0.36×0.40 = 0.144) = 0.14 — the ultra-fast floor is what binds.
    const g2lowFade = evaluatePreTp1NoLossTrail({
      ...b, volClass: 'LOW', momentumState: 'FADING', peakPrice: 101, ltp: 100.95,
      tickTrendPct: -0.05, tickTrendAdverse: true,
    });
    expect(g2lowFade.adverseGear).toBe(2);
    expect(g2lowFade.givebackR).toBe(0.14);

    // HIGH class: wide base giveback (0.75R) keeps the gear-2 floor
    // non-binding — 0.75×0.40 = 0.30 dominates; the progressive lock (0.34R
    // at a 1.0R peak) is the binding candidate in steady, gears never loosen.
    const highSteady = evaluatePreTp1NoLossTrail({ ...b, volClass: 'HIGH', peakPrice: 101, ltp: 100.95 });
    const highG2 = evaluatePreTp1NoLossTrail({
      ...b, volClass: 'HIGH', peakPrice: 101, ltp: 100.95, tickTrendPct: -0.05, tickTrendAdverse: true,
    });
    expect(highSteady.givebackR).toBe(0.75);
    expect(highG2.adverseGear).toBe(2);
    expect(highG2.givebackR).toBe(0.30); // 0.75×0.40 — base stays above the 0.10 floor
    expect(highG2.progressiveLockR).toBeCloseTo(0.603, 2); // 0.67×0.90×1.0 (0.70-step kicks at 0.75R)
    expect(highSteady.proposedSl).toBeCloseTo(100.603, 6); // lock floor binds in steady
    expect(highG2.proposedSl).toBeGreaterThanOrEqual(highSteady.proposedSl); // gear tightens
    expect(highG2.proposedSl).toBeLessThan(100.95);
  });

  it('T14 SHORT mirror: progressive lock + gear-2 tighten downward, never above LTP', () => {
    const shortBase = { ...b, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101, feeFloor: 99.88 };
    const out = evaluatePreTp1NoLossTrail({ ...shortBase, volClass: 'HIGH', peakPrice: 99.1, ltp: 99.1 });
    // v21.54 [PROFIT-PROTECTION TRAIL]: 0.9R SHORT peak at HIGH — the 0.70-step
    // (kick-in 0.75R) locks 0.67×0.90×0.9 = 0.5427R → floor 100 − 0.5427 = 99.4573,
    // tighter than the widened trail (99.85) and fee floor (99.72).
    expect(out.progressiveLockR).toBeCloseTo(0.54, 2);
    expect(out.proposedSl).toBeCloseTo(99.4573, 6);
    expect(out.proposedSl).toBeLessThan(out.trailSl); // floor is the tightest SHORT bound
    expect(out.proposedSl).toBeGreaterThan(99.1);      // never at/through LTP

    const g2 = evaluatePreTp1NoLossTrail({
      ...shortBase, volClass: 'HIGH', peakPrice: 99.1, ltp: 99.2,
      tickTrendPct: -0.05, tickTrendAdverse: true,
    });
    // Adverse tick on a SHORT = price running up fast; gear-2 tightens the
    // giveback (0.75×0.40 = 0.30R): trail = 99.1 + 0.30 = 99.40, book more
    // before it turns.
    expect(g2.adverseGear).toBe(2);
    expect(g2.givebackR).toBe(0.30);
    expect(g2.proposedSl).toBeLessThan(out.proposedSl);
    expect(g2.proposedSl).toBeCloseTo(99.4, 6);
    expect(g2.proposedSl).toBeGreaterThan(99.2); // still above LTP (never crosses)

    // Safety: if price has run up past the proposed stop (ltp 99.5 > 99.34),
    // the engine caps the stop at ltp + gap (never at/through LTP) instead
    // of applying an impossible stop.
    const crossed = evaluatePreTp1NoLossTrail({
      ...shortBase, volClass: 'HIGH', peakPrice: 99.1, ltp: 99.5,
      tickTrendPct: -0.05, tickTrendAdverse: true,
    });
    expect(crossed.adverseGear).toBe(2);
    expect(crossed.reason).toBe('armed_cushion_capped');
    expect(crossed.proposedSl).toBeGreaterThan(99.5);
    expect(crossed.proposedSl).toBeLessThan(100);
  });

  it('T16 RUNNER-LOCK: 1.5R/2.0R/3.0R peaks book 80/85/90% of the move (into TP1/TP2)', () => {
    // NORMAL/STEADY — v21.54: at 1.4R the 1.00-step (72%) is the highest tripped
    // step → 0.72×1.4 = 1.008R (locks real profit earlier; 1.5R+ runner-lock
    // steps 80/85/90% are unchanged).
    expect(progressiveProfitLockR(1.4, 'NORMAL', 'STEADY')).toBeCloseTo(1.008, 2);
    expect(progressiveProfitLockR(1.5, 'NORMAL', 'STEADY')).toBeCloseTo(1.2, 2); // 1.5R-step kicks: 0.80×1.5
    expect(progressiveProfitLockR(2.0, 'NORMAL', 'STEADY')).toBeCloseTo(1.7, 2); // 2.0R-step: 0.85×2.0
    expect(progressiveProfitLockR(3.0, 'NORMAL', 'STEADY')).toBeCloseTo(2.7, 2); // 3.0R-step: 0.90×3.0
    // HIGH keeps the lock smooth (×0.90 scale, +0.05R threshold shift):
    // at 3.0R the 2.00-step (kick-in 2.05R) binds → 0.85×0.90×3 = 2.295R.
    // The 3.0R-step (kick-in 3.05R) has NOT tripped yet — runner still has room.
    expect(progressiveProfitLockR(3.0, 'HIGH', 'STEADY')).toBeCloseTo(2.295, 3);
    // EXTREME: ×0.88 scale, +0.12R shift → 2.0R-step kick-in 2.12R tripped,
    // 3.0R-step kick-in 3.12R not: 0.85×0.88×3 = 2.244R.
    expect(progressiveProfitLockR(3.0, 'EXTREME', 'STEADY')).toBeCloseTo(2.244, 3);
    // Full evaluate(): LONG runner at 1.5R peak books +1.2R floor (not the
    // 1.5−0.42 = 1.08R giveback trail alone).
    const runner = evaluatePreTp1NoLossTrail({ ...b, volClass: 'NORMAL', peakPrice: 101.5, ltp: 101.5 });
    expect(runner.armed).toBe(true);
    expect(runner.progressiveLockR).toBeCloseTo(1.2, 2);
    expect(runner.proposedSl).toBeCloseTo(101.2, 4);
    expect(runner.proposedSl).toBeGreaterThan(runner.trailSl); // lock floor beats giveback trail
    // SHORT mirror books the same fraction below entry.
    const sRunner = evaluatePreTp1NoLossTrail({
      ...b, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88, peakPrice: 98.5, ltp: 98.5,
    });
    expect(sRunner.progressiveLockR).toBeCloseTo(1.2, 2);
    expect(sRunner.proposedSl).toBeCloseTo(100 - 1.2, 4);
    // FADING at 2.0R peaks: early kick-in → even the 2.0R-step books 85%.
    expect(progressiveProfitLockR(2.0, 'NORMAL', 'FADING')).toBeCloseTo(1.7, 2);
  });

  it('T15 compound ratchet: repeated evaluate() calls never loosen the carried stop', () => {
    let carried = b.initialStopLoss;
    const peaks = [100.4, 100.6, 100.9, 101.1, 100.95, 101.2]; // peak can dip, must never back off
    const lows = [100.2, 100.4, 100.7, 100.9, 100.8, 101.0];
    for (let i = 0; i < peaks.length; i++) {
      const out = evaluatePreTp1NoLossTrail({
        ...b, currentStopLoss: carried, peakPrice: peaks[i], ltp: lows[i],
      });
      const next = out.applied ? out.proposedSl : carried;
      expect(next).toBeGreaterThanOrEqual(carried - 1e-12); // strict ratchet (LONG)
      carried = next;
    }
    expect(carried).toBeGreaterThan(100.3); // compounded floor well above entry
    expect(carried).toBeGreaterThan(100.12); // always above the exact fee floor
  });
});

describe('v21.31.0 wiring locks', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

  it('deep monitor + tick agent are wired to the pre-TP1 engine', () => {
    const link = read('server/ai/mtfAutoLink.js');
    expect(link).toContain("from './preTp1Trail.js'");
    expect(link).toContain('STAGE_0B_PRE_TP1_TRAIL');
    expect(link).toContain('tickTrendPct');
    expect(link).toContain('allowSlMove');
    expect(link).toContain('preTp1TrailArmedCount');
    // The 15s sweep may read a ≤120s snapshot: telemetry only, never a move.
    expect(link).toContain('allowSlMove: false');
    expect(link).toContain('allowSlMove: hasFreshQuote');
    const agent = read('server/ai/autoTradeSuperAgent.js');
    expect(agent).toContain('trendPct: vel.trendPct');
    expect(agent).toContain('trendAdverse: vel.trendAdverse');
  });

  it('preserves the last pre-TP1 shadow snapshot after TP1/TP2', () => {
    const link = read('server/ai/mtfAutoLink.js');
    // The old `|| null` stamp erased the audit trail on the first post-TP1
    // tick — a closed LIVE row then showed preTp1Trail:null although the
    // shadow proposal had existed while the trade was open.
    expect(link).not.toContain('b.preTp1Trail = deepEval.preTp1Trail || null;');
    expect(link).not.toContain('b.preTp1Trail = mon.preTp1Trail || null;');
    expect(link).toContain('if (deepEval.preTp1Trail) b.preTp1Trail = deepEval.preTp1Trail;');
    expect(link).toContain('if (mon.preTp1Trail) b.preTp1Trail = mon.preTp1Trail;');
  });
});

// ============================================================
// v21.56+ FEE-COVER NET CUSHION — capped trail stops must clear
// feeFloor + 0.08R (net), never book a dust gross profit that
// donates both CoinDCX taker fees. Live evidence: 14 TRAILED_SL
// exits, fee ate 54% of gross; 3 PRE_TP1_TRAIL_FEE_GAP_EXIT net -0.05.
// ============================================================
describe('v21.56+ fee-cover net cushion', () => {
  const netBase = {
    mode: 'enforce', side: 'LONG', entry: 100, initialStopLoss: 99,
    currentStopLoss: 99, risk: 1, feeFloor: 100.12, volClass: 'NORMAL',
    momentumState: 'STEADY', openedAt: 1_000_000, now: 1_200_000,
    minAgeMs: 90000, minCushionR: 0.05,
  };
  it('holds (no stop) when the cap would sit below feeFloor + 0.08R net', () => {
    const out = evaluatePreTp1NoLossTrail({ ...netBase, peakPrice: 100.30, ltp: 100.18 });
    expect(out.armed).toBe(true);
    expect(out.applied).toBe(false);
    expect(out.proposedSl).toBeNull();
    expect(out.reason).toBe('armed_cushion_below_net_floor');
    expect(out.netFloorSl).toBeCloseTo(100.20, 5);
    expect(out.netCushionR).toBe(0.08);
  });
  it('snaps to the net floor when the 5bps gap overshoots it by a hair', () => {
    const out = evaluatePreTp1NoLossTrail({ ...netBase, peakPrice: 100.30, ltp: 100.25 });
    expect(out.applied).toBe(true);
    expect(out.proposedSl).toBeCloseTo(100.20, 5);
    expect(out.reason).toBe('armed_cushion_capped');
    expect(out.lockedProfitR).toBeGreaterThanOrEqual(0.20);
  });
  it('SHORT mirror: holds below the net floor, caps at it when room exists', () => {
    const below = evaluatePreTp1NoLossTrail({
      ...netBase, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88, peakPrice: 99.70, ltp: 99.82,
    });
    expect(below.applied).toBe(false);
    expect(below.reason).toBe('armed_cushion_below_net_floor');
    const atFloor = evaluatePreTp1NoLossTrail({
      ...netBase, side: 'SHORT', initialStopLoss: 101, currentStopLoss: 101,
      feeFloor: 99.88, peakPrice: 99.70, ltp: 99.75,
    });
    expect(atFloor.applied).toBe(true);
    expect(atFloor.proposedSl).toBeCloseTo(99.80, 5);
  });
  it('minNetCushionR: 0 restores legacy dust-cap behavior', () => {
    const out = evaluatePreTp1NoLossTrail({ ...netBase, peakPrice: 100.30, ltp: 100.18, minNetCushionR: 0 });
    expect(out.applied).toBe(true);
    expect(out.reason).toBe('armed_cushion_capped');
  });
  it('minBufferRFloor raises the no-loss floor for LOW vol (0.06 -> 0.15)', () => {
    const old = evaluatePreTp1NoLossTrail({ ...netBase, volClass: 'LOW', peakPrice: 100.30, ltp: 100.25 });
    const raised = evaluatePreTp1NoLossTrail({ ...netBase, volClass: 'LOW', peakPrice: 100.30, ltp: 100.25, minBufferR: 0.15 });
    expect(old.bufferR).toBe(0.06);
    expect(raised.bufferR).toBe(0.15);
    expect(raised.noLossSl).toBeCloseTo(100.27, 5);
  });
  it('wiring: deep-monitor call passes minNetCushionR + config default 0.08', () => {
    const link = fs.readFileSync(path.join(process.cwd(), 'server/ai/mtfAutoLink.js'), 'utf8');
    expect(link).toContain('preTp1MinNetCushionR: 0.08');
    expect(link).toContain('minNetCushionR: liveCtx.minNetCushionR ?? _guardCfg?.preTp1MinNetCushionR ?? 0.08');
    expect(link).toContain('preTp1MinNetCushionR: [0, 0.4]');
  });
});

// ============================================================
// v21.56+ PULLBACK-PHASE giveback widening — PULLBACK/RETEST get
// extra giveback room so the trail does not snap shut on the first
// pullback bar; CONFIRMED keeps the normal band.
// ============================================================
describe('v21.56+ pullback phase giveback widening', () => {
  // peakR 1.2 so the effective giveback is not capped by peakR (cap =
  // min(givebackR, peakR)) and the widening is observable.
  const pbBase = {
    mode: 'enforce', side: 'LONG', entry: 100, initialStopLoss: 99,
    currentStopLoss: 99, peakPrice: 101.2, ltp: 100.4, risk: 1,
    feeFloor: 100.12, volClass: 'NORMAL', momentumState: 'STEADY',
    openedAt: 1_000_000, now: 1_200_000, minAgeMs: 90000, minCushionR: 0.05,
  };
  it('PULLBACK widens giveback by +0.20R (trail further from peak)', () => {
    const plain = evaluatePreTp1NoLossTrail({ ...pbBase });
    const pb = evaluatePreTp1NoLossTrail({ ...pbBase, pullbackPhase: 'PULLBACK' });
    expect(plain.givebackR).toBe(0.55);
    expect(pb.givebackR).toBeCloseTo(0.75, 2);
    expect(pb.phaseWidenR).toBe(0.2);
    expect(pb.trailSl).toBeLessThan(plain.trailSl);
  });
  it('RETEST widens by +0.25R; CONFIRMED keeps the normal band', () => {
    const rt = evaluatePreTp1NoLossTrail({ ...pbBase, pullbackPhase: 'RETEST' });
    const cf = evaluatePreTp1NoLossTrail({ ...pbBase, pullbackPhase: 'CONFIRMED' });
    expect(rt.givebackR).toBeCloseTo(0.8, 2);
    expect(rt.phaseWidenR).toBe(0.25);
    expect(cf.givebackR).toBe(0.55);
    expect(cf.phaseWidenR).toBe(0);
  });
  it('wiring: deep monitor computes phase and passes it to the trail', () => {
    const link = fs.readFileSync(path.join(process.cwd(), 'server/ai/mtfAutoLink.js'), 'utf8');
    expect(link).toContain('const _pullbackPhase = classifyPullbackPhase({');
    expect(link).toContain('pullbackPhase: liveCtx.pullbackPhase ?? _pullbackPhase.phase');
    expect(link).toContain('pullbackPhase: _pullbackPhase,');
    expect(link).toContain('pullbackPhase: deepEval.pullbackPhase?.phase ?? null');
  });
});
