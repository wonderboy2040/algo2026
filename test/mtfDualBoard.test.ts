// ============================================================
// test/mtfDualBoard.test.ts — v21.16.0 MTF SIGNALS BOARD (DUAL-TF)
// ------------------------------------------------------------
// Pure-function suite: fuseDualTf (superintelligence fuse), the
// auto-link eligibility sift (dualAutoCandidates) aur honest
// degradations. Koi network nahi — sab synthetic inputs.
//
// Guards the USER SPEC:
//   • 75+ ACTION/STRONG rows hi auto-eligible ho sakte hain
//   • counter-trend / MISMATCH rows STRUCTURALLY 75+ cross nahi kar
//     sakte (caps) — auto bar kabhi leak nahi hota
//   • dual-TF confirm (context + trigger + side) bonus deta hai
//   • missing extended-TF data pe weights redistribute hote hain
//     (fake score nahi banta)
// ============================================================
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fuseDualTf, dualAutoCandidates, mtfProEntryGate, buildEarlyRadar, mainAiSnapshot, DUAL_FUSE_WEIGHTS, __clearDualBoardCaches } from '../server/ai/mtfDualBoard.js';
import { saveJSON } from '../server/lib/store.js';
import { _resetPromotionCacheForTest } from '../server/ai/labPromotion.js';

/** A clean, fully-confirmed LONG plan fixture (planner-shaped). */
function planFixture(over = {}) {
  return {
    ok: true, symbol: 'TESTCO', market: 'INDIA', mode: 'INTRADAY',
    side: 'LONG', dir: 1, bias: 'LONG', grade: 'A', confidence: 82,
    alignedWithContext: true, counterTrend: false, triggerFired: true,
    context: { dir: 1, score: 80, trend: 'UP', structure: 'HH-HL', adx: 26, rsi: 58, atrPct: 0.3 },
    trigger: { score: 75, broke: true, volRatio: 1.6, bodyPct: 62, rsi: 57, macdHist: 0.4, overextended: false, patterns: [] },
    plan: { entry: 100, stopLoss: 99.2, t1: 100.8, t2: 101.6, netRR: { t1: 0.8, t2: 1.7 } },
    tfFit: { verdict: 'OK', ratioT1: 1.1, note: 'ok' },
    costs: { costR: 0.15, roundTripPct: 0.08 },
    // v21.23.2: production planner hamesha measured worldIndicators attach
    // karta hai — fixture me bhi (port ke guessed-count era me ye absent tha
    // aur fuse 7/8 FABRICATE karta tha; ab honest null → unverified).
    worldIndicators: {
      alignedCount: 7, totalCount: 8, aligned8Count: 7, total8Count: 8,
      confluencePct: 88, estimatedWinRatePct: 68, directionVerified: true,
      trapVeto: false, zoneWallVeto: false,
    },
    checklist: [], warnings: [], timePlan: {},
    ...over,
  };
}

const snap = { ok: true, consensus: 'BULLISH', agreementPct: 83, phase: 'TREND-ALIGNED', htfBias: 'BULLISH', ltfTrigger: 'BULLISH', timeframes: [] };
const boardSig = { symbol: 'TESTCO', side: 'LONG', superIntel: { aiScore: 78, tier: 'ACTION' }, grade: 'ACTION', confidence: 72 };

describe('fuseDualTf — lab→live promotion', () => {
  it('flag ON: fired Crypto Lab winner (supertrend 1h) tilts superScore +3 with labPromotion audit', () => {
    const prev = process.env.AI_LAB_PROMOTION;
    process.env.AI_LAB_PROMOTION = '1';
    try {
      // Seed the hermetic DATA_DIR (tests isolate from server/data) with
      // a BTC 1h supertrend liveReady run, exactly like the real lab run.
      saveJSON('crypto-lab-latest.json', {
        generatedAt: new Date().toISOString(),
        runs: [{ ok: true, symbol: 'BTC', generatedAt: new Date().toISOString(), liveReady: [
          { timeframe: '1h', strategy: 'supertrend', oos: { n: 71, winPct: 53.52, avgR: 0.44 } },
          { timeframe: '1h', strategy: 'bollinger-squeeze', oos: { n: 16, winPct: 50, avgR: 0.5 } },
        ] }],
      });
      _resetPromotionCacheForTest();
      const plan = planFixture({
        trigger: { score: 75, broke: true, tf: '1h', volRatio: 1.6, bodyPct: 62, rsi: 57, macdHist: 0.4, overextended: false, patterns: [] },
      });
      const strat = {
        ok: true, side: 'LONG', dir: 1, confidence: 60, agreement: 0.6,
        votesFor: 3, votesAgainst: 1, readyCount: 4, totalStrategies: 25,
        votes: [
          { id: 'supertrend', dir: 1, strength: 1 },
          { id: 'bollinger-squeeze', dir: 1, strength: 1 },
          { id: 'donchian', dir: 1, strength: 1 },
        ],
      };
      const withPromo = fuseDualTf({ symbol: 'BTC', market: 'CRYPTO', boardSig: { symbol: 'BTC', side: 'LONG', superIntel: { aiScore: 78, tier: 'ACTION' }, grade: 'ACTION', confidence: 72 }, plan, snap, modeId: 'SWING', strategyConsensus: strat });
      expect(withPromo.labPromotion?.delta).toBe(3);
      expect(withPromo.labPromotion?.hits.some(h => h.strategy === 'supertrend')).toBe(true);
      expect(withPromo.drivers.some(d => d.includes('LAB PROMOTION'))).toBe(true);
      // Same row with the winners fired AGAINST the side → opposed tilt
      // (−3) and a lower score than the aligned case. (dirById includes
      // every winner id, so a single fired id is still a hit.)
      const opposed = fuseDualTf({ symbol: 'BTC', market: 'CRYPTO', boardSig: { symbol: 'BTC', side: 'LONG', superIntel: { aiScore: 78, tier: 'ACTION' }, grade: 'ACTION', confidence: 72 }, plan, snap, modeId: 'SWING', strategyConsensus: { ...strat, votes: [{ id: 'supertrend', dir: -1, strength: 1 }, { id: 'bollinger-squeeze', dir: -1, strength: 1 }] } });
      expect(opposed.labPromotion?.delta).toBe(-3);
      // The fixture caps both rows at 78 (fee-dragged T1 netRR) — the
      // tilt is real (delta ±3 on the pre-cap score) but the cap binds.
      // Assert the audit, not the capped score delta.
      expect(opposed.superScore).toBeLessThanOrEqual(withPromo.superScore);
      expect(opposed.labPromotion.hits[0].relation).toBe('opposed');
    } finally {
      _resetPromotionCacheForTest();
      if (prev === undefined) delete process.env.AI_LAB_PROMOTION; else process.env.AI_LAB_PROMOTION = prev;
    }
  });

  it('flag OFF (default): promotion is inert even with a fired winner', () => {
    delete process.env.AI_LAB_PROMOTION;
    const plan = planFixture({
      trigger: { score: 75, broke: true, tf: '1h', volRatio: 1.6, bodyPct: 62, rsi: 57, macdHist: 0.4, overextended: false, patterns: [] },
    });
    const strat = { ok: true, side: 'LONG', dir: 1, confidence: 60, agreement: 0.6, votesFor: 1, votesAgainst: 0, readyCount: 1, totalStrategies: 25, votes: [{ id: 'supertrend', dir: 1, strength: 1 }] };
    const f = fuseDualTf({ symbol: 'BTC', market: 'CRYPTO', boardSig: { symbol: 'BTC', side: 'LONG', superIntel: { aiScore: 78, tier: 'ACTION' }, grade: 'ACTION', confidence: 72 }, plan, snap, modeId: 'SWING', strategyConsensus: strat });
    expect(f.labPromotion).toBeNull();
  });

  it('INDIA rows never get crypto promotion', () => {
    const prev = process.env.AI_LAB_PROMOTION;
    process.env.AI_LAB_PROMOTION = '1';
    try {
      const plan = planFixture({
        trigger: { score: 75, broke: true, tf: '1h', volRatio: 1.6, bodyPct: 62, rsi: 57, macdHist: 0.4, overextended: false, patterns: [] },
      });
      const strat = { ok: true, side: 'LONG', dir: 1, confidence: 60, agreement: 0.6, votesFor: 1, votesAgainst: 0, readyCount: 1, totalStrategies: 25, votes: [{ id: 'supertrend', dir: 1, strength: 1 }] };
      const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan, snap, modeId: 'SWING', strategyConsensus: strat });
      expect(f.labPromotion).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.AI_LAB_PROMOTION; else process.env.AI_LAB_PROMOTION = prev;
    }
  });
});

describe('fuseDualTf — superintelligence fuse', () => {
  it('a fully confirmed row scores STRONG/ELITE and is auto-eligible', () => {
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: planFixture(), snap, modeId: 'INTRADAY' });
    expect(f.superScore).toBeGreaterThanOrEqual(75);
    expect(['STRONG', 'ELITE', 'ACTION']).toContain(f.tier);
    expect(f.autoEligible).toBe(true);
    expect(f.autoBlockers).toEqual([]);
    expect(f.dualAligned).toBe(true);
    expect(f.drivers.some(d => d.includes('dual-TF confirm'))).toBe(true);
  });

  it('counter-trend side is capped at 74 — auto bar structurally blocked', () => {
    const p = planFixture({ side: 'SHORT', dir: -1, counterTrend: true, bias: 'SHORT', alignedWithContext: false });
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.superScore).toBeLessThanOrEqual(DUAL_FUSE_WEIGHTS.caps.counterTrend);
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers).toContain('counter-trend');
    expect(f.gates.some(g => g.includes('counter-trend'))).toBe(true);
  });

  it('counter-HTF (1d+4h bias against side) hard-vetoes auto + direction verification', () => {
    // v21.53.4: ultra-fast lane default ON hai — clean 5m setup HTF-against
    // par bhi 85-cap par fire kar sakta hai. Is test ka contract purana
    // non-ultra lane hai: explicit off ke saath 58-cap + veto.
    const prev = process.env.MTF_DUAL_ULTRA5M;
    process.env.MTF_DUAL_ULTRA5M = 'false';
    try {
      const bearSnap = { ...snap, consensus: 'BEARISH', htfBias: 'BEARISH' };
      const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: planFixture(), snap: bearSnap, modeId: 'INTRADAY' });
      expect(f.counterHtf).toBe(true);
      expect(f.htfBias).toBe('BEARISH');
      expect(f.superScore).toBeLessThanOrEqual(58);
      expect(f.directionVerified).toBe(false);
      expect(f.autoEligible).toBe(false);
      expect(f.autoBlockers.some(b => b.includes('counter-HTF'))).toBe(true);
      expect(f.gates.some(g => g.includes('counter-HTF'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.MTF_DUAL_ULTRA5M;
      else process.env.MTF_DUAL_ULTRA5M = prev;
    }
  });

  it('aligned HTF bias does NOT trip the counter-HTF gate', () => {
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: planFixture(), snap, modeId: 'INTRADAY' });
    expect(f.counterHtf).toBe(false);
    expect(f.autoEligible).toBe(true);
  });

  it('board ensemble opposite side hard-vetoes direction verification and auto', () => {
    // v21.53.4: ultra-fast lane default ON hai — clean 5m setup board-oppose
    // par bhi fire kar sakta hai. Contract test purani lane ke saath.
    const prev = process.env.MTF_DUAL_ULTRA5M;
    process.env.MTF_DUAL_ULTRA5M = 'false';
    try {
      const bearSnap = { ...snap, consensus: 'BEARISH', htfBias: 'BEARISH', ltfTrigger: 'BEARISH' };
      const p = planFixture({
        side: 'SHORT', dir: -1, bias: 'SHORT',
        context: { ...planFixture().context, dir: -1, trend: 'DOWN', structure: 'LH-LL' },
        trigger: { ...planFixture().trigger, macdHist: -0.4 },
        plan: { entry: 100, stopLoss: 100.8, t1: 99.2, t2: 98.4, netRR: { t1: 0.8, t2: 1.7 } },
      });
      const f = fuseDualTf({ symbol: 'ETH', market: 'CRYPTO', boardSig, plan: p, snap: bearSnap, modeId: 'INTRADAY' });
      expect(f.boardSideConflict).toBe(true);
      expect(f.directionVerified).toBe(false);
      expect(f.autoEligible).toBe(false);
      expect(f.autoBlockers.some(b => b.includes('board ensemble side LONG'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.MTF_DUAL_ULTRA5M;
      else process.env.MTF_DUAL_ULTRA5M = prev;
    }
  });

  it('TF-fit MISMATCH caps at 70 and blocks the row', () => {
    const p = planFixture({ tfFit: { verdict: 'MISMATCH', ratioT1: 0.3, note: 'mismatch' } });
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.superScore).toBeLessThanOrEqual(DUAL_FUSE_WEIGHTS.caps.mismatch);
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers.some(b => b.includes('TF-fit'))).toBe(true);
  });

  it('trigger-not-fired rows are never auto-eligible (no blind entries)', () => {
    const p = planFixture({ triggerFired: false, bias: 'WAIT-LONG', trigger: { ...planFixture().trigger, broke: false, score: 40 } });
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.triggerFired).toBe(false);
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers.some(b => b.includes('trigger fire pending'))).toBe(true);
  });

  it('missing MTF-6 snapshot redistributes weights (no invented extended bias)', () => {
    const withSnap = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: planFixture(), snap, modeId: 'INTRADAY' });
    const noSnap = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: planFixture(), snap: null, modeId: 'INTRADAY' });
    expect(withSnap.weightSum).toBeCloseTo(1, 2);
    expect(noSnap.weightSum).toBeLessThan(1);
    expect(noSnap.components.find(c => c.k === 'extendedBias')).toBeUndefined();
    expect(noSnap.superScore).toBeGreaterThan(60); // still a real score from real inputs
  });

  it('WEIGHTS: components carry the documented fuse weights', () => {
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: planFixture(), snap, modeId: 'INTRADAY' });
    const byK = Object.fromEntries((f.components || []).map(c => [c.k, c.w]));
    expect(byK.contextTrend).toBe(DUAL_FUSE_WEIGHTS.contextTrend);
    expect(byK.triggerAction).toBe(DUAL_FUSE_WEIGHTS.triggerAction);
    expect(byK.planConfidence).toBe(DUAL_FUSE_WEIGHTS.planConfidence);
    expect(byK.extendedBias).toBe(DUAL_FUSE_WEIGHTS.extendedBias);
    expect(byK.boardBase).toBe(DUAL_FUSE_WEIGHTS.boardBase);
  });

  it('overextended entries lose points and get blocked', () => {
    const p = planFixture({ trigger: { ...planFixture().trigger, overextended: true } });
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers.some(b => b.includes('overextended'))).toBe(true);
  });

  it('grade C plans stay out of the auto lane', () => {
    const p = planFixture({ grade: 'C', confidence: 55 });
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.autoBlockers).toContain('plan grade C (A/B chahiye)');
  });

  it('survives a totally missing plan (honest degrade, no crash)', () => {
    const f = fuseDualTf({ symbol: 'X', market: 'INDIA', boardSig: null, plan: null, snap: null, modeId: 'INTRADAY' });
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers.length).toBeGreaterThan(0);
    expect(Number.isFinite(f.superScore)).toBe(true);
  });
});

describe('buildEarlyRadar — leading setups before PAKKA verification', () => {
  const row = (over = {}) => ({
    ok: true, symbol: 'EARLY', market: 'INDIA', side: 'LONG', quoteCcy: 'INR',
    superScore: 66, tier: 'ACTION', directionVerified: false,
    counterHtf: false, counterTrend: false, reversalRisk: false,
    trapVeto: false, zoneWallVeto: false,
    earlyIgnition: false, triggerFired: true,
    ltp: 100, triggerLevel: 100.5, tfFit: 'OK',
    plan: { entry: 100, stopLoss: 99, t1: 101, t2: 102 },
    autoBlockers: ['direction not verified'], asOf: 1,
    ...over,
  });

  it('surfaces trigger-fired + early-ignition rows and explains WHY they are early', () => {
    const radar = buildEarlyRadar([
      row({ symbol: 'A', earlyIgnition: false, triggerFired: true }),
      row({ symbol: 'B', earlyIgnition: true, superScore: 62 }),
    ]);
    expect(radar.map(r => r.symbol)).toEqual(['B', 'A']);
    expect(radar[0].reason).toContain('EARLY IGNITION');
    expect(radar[1].reason).toContain('TRIGGER FIRED');
    expect(radar.every(r => r.blockers.length > 0)).toBe(true);
  });

  it('never surfaces verified, counter-HTF, counter-trend, reversal-risk or vetoed rows', () => {
    const radar = buildEarlyRadar([
      row({ symbol: 'VERIFIED', directionVerified: true }),
      row({ symbol: 'HTF', counterHtf: true }),
      row({ symbol: 'CTR', counterTrend: true }),
      row({ symbol: 'REV', reversalRisk: true }),
      row({ symbol: 'TRAP', trapVeto: true }),
      row({ symbol: 'WALL', zoneWallVeto: true }),
      row({ symbol: 'NEUTRAL', side: null }),
      row({ symbol: 'WEAK', superScore: 49, earlyIgnition: true }),
      row({ symbol: 'OK1', earlyIgnition: true }),
    ]);
    expect(radar.map(r => r.symbol)).toEqual(['OK1']);
  });

  it('dedupes symbols and caps the radar at the requested limit', () => {
    const radar = buildEarlyRadar([
      row({ symbol: 'BTC', superScore: 70 }),
      row({ symbol: 'BTC', earlyIgnition: true, superScore: 90 }),
      row({ symbol: 'ETH' }), row({ symbol: 'SOL' }), row({ symbol: 'XRP' }), row({ symbol: 'DOGE' }),
    ], 2);
    expect(radar).toHaveLength(2);
    expect(new Set(radar.map(r => r.symbol)).size).toBe(2);
    expect(radar[0].symbol).toBe('BTC');
  });

  it('honest empty radar (never fabricates signals)', () => {
    expect(buildEarlyRadar([])).toEqual([]);
    expect(buildEarlyRadar(null)).toEqual([]);
    expect(buildEarlyRadar([row({ triggerFired: false, earlyIgnition: false })])).toEqual([]);
  });
});

describe('dualAutoCandidates — the pick sift', () => {
  const row = (over = {}) => ({
    ok: true, symbol: 'AAA', market: 'INDIA', mode: 'INTRADAY', superScore: 82, tier: 'STRONG',
    side: 'LONG', autoEligible: true, autoBlockers: [], holdMin: 45,
    plan: { entry: 100, stopLoss: 99, t1: 101, t2: 102 }, ...over,
  });

  it('picks a clean 82-score row', () => {
    const out = dualAutoCandidates([row()], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(out[0].autoPickBlockers).toEqual([]);
  });

  it('enforces the operator floor (79 passes at minScore 75, 74 is out)', () => {
    const out = dualAutoCandidates([row({ superScore: 79 })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(out[0].autoPickBlockers).toEqual([]);
    expect(dualAutoCandidates([row({ superScore: 74 })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} })[0].autoPickBlockers.some(b => b.includes('< 75'))).toBe(true);
    expect(dualAutoCandidates([row({ superScore: 80 })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} })[0].autoPickBlockers).toEqual([]);
  });

  it('blocks already-open symbols', () => {
    const out = dualAutoCandidates([row()], { minScore: 75 }, { openSymbols: new Set(['AAA']), lastEntryAt: {} });
    expect(out[0].autoPickBlockers).toContain('already open');
  });

  it('enforces the per-symbol cooldown', () => {
    const now = 1_700_000_000_000;
    const out = dualAutoCandidates([row()], { minScore: 75, cooldownMin: 30 }, { openSymbols: new Set(), lastEntryAt: { AAA: now - 10 * 60_000 }, now });
    expect(out[0].autoPickBlockers.some(b => b.includes('cooldown'))).toBe(true);
  });

  it('cooldown expiry → pickable again', () => {
    const now = 1_700_000_000_000;
    const out = dualAutoCandidates([row()], { minScore: 75, cooldownMin: 30 }, { openSymbols: new Set(), lastEntryAt: { AAA: now - 31 * 60_000 }, now });
    expect(out[0].autoPickBlockers).toEqual([]);
  });

  it('eligible picks sort above blocked ones (and by score within)', () => {
    const out = dualAutoCandidates([
      row({ symbol: 'LOW', superScore: 81 }),
      row({ symbol: 'BLOCKED', autoBlockers: ['counter-trend'], superScore: 95 }),
      row({ symbol: 'TOP', superScore: 88 }),
    ], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(out[0].symbol).toBe('TOP');
    expect(out[1].symbol).toBe('LOW');
    expect(out[2].symbol).toBe('BLOCKED');
  });

  it('__clearDualBoardCaches is safe', () => {
    expect(() => __clearDualBoardCaches()).not.toThrow();
  });

  // v21.57+ [FUTURES STOP-DISTANCE GATE]: ledger backtest — FUTURES
  // tight stops (<2%) were the dominant STOP-LOSS loss source.
  const futRow = (over = {}) => ({
    ok: true, symbol: 'BTC', market: 'FUTURES', mode: 'INTRADAY', superScore: 85, tier: 'ELITE',
    side: 'LONG', autoEligible: true, autoBlockers: [], holdMin: 45,
    plan: { entry: 100, stopLoss: 97.5, t1: 104, t2: 106 }, ...over,
  });

  it('FUTURES: stop >= 2% passes, < 2% blocks', () => {
    const okOut = dualAutoCandidates([futRow()], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(okOut[0].autoPickBlockers).toEqual([]);
    const tight = dualAutoCandidates([futRow({ plan: { entry: 100, stopLoss: 99.5, t1: 104, t2: 106 } })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(tight[0].autoPickBlockers.some(b => b.includes('FUTURES stop too tight'))).toBe(true);
  });

  it('FUTURES: gate is tunable via futuresStopMinPct (0 disables)', () => {
    const tight = { plan: { entry: 100, stopLoss: 99.5, t1: 104, t2: 106 } };
    const off = dualAutoCandidates([futRow(tight)], { minScore: 75, futuresStopMinPct: 0 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(off[0].autoPickBlockers).toEqual([]);
    const custom = dualAutoCandidates([futRow()], { minScore: 75, futuresStopMinPct: 3 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(custom[0].autoPickBlockers.some(b => b.includes('FUTURES stop too tight'))).toBe(true);
  });

  it('FUTURES gate does not affect INDIA rows with tight stops', () => {
    const india = dualAutoCandidates([row({ plan: { entry: 100, stopLoss: 99.5, t1: 101, t2: 102 } })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(india[0].autoPickBlockers).toEqual([]);
  });

  it('v21.55 [MARKET-STAMP FIX]: gate fires on board SOURCE stamps CRYPTO/METALS (tick maps them to FUTURES exec)', () => {
    // Real board rows carry market CRYPTO (USDT perps) / METALS (XAU/XAG),
    // never 'FUTURES' — the old `=== 'FUTURES'` check matched no real row
    // and sub-2% stops opened. GLOBALFUTURES (equity SIM) keeps its own lane.
    for (const mkt of ['CRYPTO', 'METALS']) {
      const tight = dualAutoCandidates([futRow({ market: mkt, plan: { entry: 100, stopLoss: 99.5, t1: 104, t2: 106 } })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
      expect(tight[0].autoPickBlockers.some(b => b.includes('FUTURES stop too tight')), mkt).toBe(true);
    }
    const sim = dualAutoCandidates([futRow({ market: 'GLOBALFUTURES', plan: { entry: 100, stopLoss: 99.5, t1: 104, t2: 106 } })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(sim[0].autoPickBlockers).toEqual([]);
  });
});

describe('mtfProEntryGate - manual PAPER/LIVE parity with auto quality gates', () => {
  const proRow = (over = {}) => ({
    ok: true, side: 'LONG', superScore: 82, tier: 'STRONG',
    directionVerified: true, triggerFired: true, counterHtf: false, counterTrend: false,
    autoEligible: true, autoBlockers: [], ensembleSignalAvailable: true,
    plan: { entry: 100, stopLoss: 99, t1: 101, t2: 102 },
    ...over,
  });
  const mainLong = (over = {}) => ({
    side: 'LONG', grade: 'STRONG', confidence: 84,
    mtf: { htfBias: 'BULLISH' }, signalAge: { ageMs: 60 * 60_000 },
    verify: { veto: false, action: 'BUY' },
    ...over,
  });

  it('allows a verified, triggered, ensemble-confirmed row', () => {
    const g = mtfProEntryGate(proRow(), { mainSignal: mainLong() });
    expect(g.ok).toBe(true);
    expect(g.blockers).toEqual([]);
  });

  it('blocks the id-84 class: technical SHORT vs stable main LONG', () => {
    const shortRow = proRow({ side: 'SHORT', plan: { entry: 100, stopLoss: 101, t1: 99, t2: 98 } });
    const g = mtfProEntryGate(shortRow, { mainSignal: mainLong() });
    expect(g.ok).toBe(false);
    expect(g.blockers.some(b => b.includes('cross-engine veto'))).toBe(true);
  });

  it('blocks unverified / trigger-pending rows even when the plan looks complete', () => {
    const pending = proRow({
      directionVerified: false, triggerFired: false, autoEligible: false,
      autoBlockers: ['direction not PAKKA verified', 'trigger fire pending'],
    });
    const g = mtfProEntryGate(pending, { mainSignal: mainLong() });
    expect(g.ok).toBe(false);
    expect(g.blockers).toEqual(expect.arrayContaining(['direction not PAKKA verified', 'trigger fire pending']));
  });

  it('fails closed when the main ensemble signal is unavailable', () => {
    const g = mtfProEntryGate(proRow({ ensembleSignalAvailable: false }), { mainSignal: null });
    expect(g.ok).toBe(false);
    expect(g.blockers.some(b => b.includes('ensemble signal unavailable'))).toBe(true);
    expect(g.blockers.some(b => b.includes('ensemble signal missing'))).toBe(true);
  });

  it('blocks a fresh main signal before its stability window', () => {
    const g = mtfProEntryGate(proRow(), { mainSignal: mainLong({ signalAge: { ageMs: 30_000 } }) });
    expect(g.ok).toBe(false);
    expect(g.blockers.some(b => b.includes('stability confirm pending'))).toBe(true);
  });

  it('blocks a same-side but non-actionable NEUTRAL main signal', () => {
    const g = mtfProEntryGate(proRow(), { mainSignal: mainLong({ grade: 'NEUTRAL', confidence: 5 }) });
    expect(g.ok).toBe(false);
    expect(g.blockers.some(b => b.includes('grade NEUTRAL'))).toBe(true);
    expect(g.blockers.some(b => b.includes('confidence 5 < 60'))).toBe(true);
  });

  it('auto candidates also reject rows without ensemble context', () => {
    const out = dualAutoCandidates([proRow({ ensembleSignalAvailable: false })], { minScore: 75 }, { openSymbols: new Set(), lastEntryAt: {} });
    expect(out[0].autoPickBlockers.some(b => b.includes('ensemble signal unavailable'))).toBe(true);
  });
});
describe('v21.16.0 — cost/noise-stop gates (live-test regression)', () => {
  it('cost >= 0.35R row is never auto-eligible (INJ micro-range class)', () => {
    const p = planFixture({ costs: { costR: 10.06, roundTripPct: 0.1 }, plan: { entry: 765.74, stopLoss: 765.8, t1: 765.68, t2: 765.62, netRR: { t1: -4, t2: -8 }, stopPct: 0.008 } });
    const f = fuseDualTf({ symbol: 'INJ', market: 'CRYPTO', boardSig, plan: p, snap, modeId: 'INTRADAY' });
    expect(f.autoEligible).toBe(false);
    // v21.53.2: cost gate 0.5R → 0.35R (paper history: 25.7% gross profit fees me gaya)
    expect(f.autoBlockers.some(b => b.includes('0.35R'))).toBe(true);
    expect(f.autoBlockers.some(b => b.includes('stop') || b.includes('noise'))).toBe(true);
    expect(f.autoBlockers.some(b => b.includes('net RR'))).toBe(true);
  });

  it('healthy-cost row still passes (guard did not over-tighten)', () => {
    const f = fuseDualTf({ symbol: 'BTC', market: 'CRYPTO', boardSig, plan: planFixture({ costs: { costR: 0.12, roundTripPct: 0.1 } }), snap, modeId: 'INTRADAY' });
    expect(f.autoEligible).toBe(true);
  });
});

// ============================================================
// v21.26.3 — ONE AI SCORE (DEEP ENSEMBLE ≡ MTF BOARD headline)
// ============================================================
describe('mainAiSnapshot — the authoritative DEEP/MTF score pair', () => {
  it('returns EXACTLY the main ensemble aiScore + tier (not the MTF fusion score)', () => {
    const s = mainAiSnapshot({
      side: 'SHORT', grade: 'ACTION', confidence: 76,
      superIntel: { aiScore: 83, tier: 'STRONG', winProb: { verdict: 'EDGE', pWin: 64, evRealisticR: 0.8, calibrated: true } },
    });
    expect(s).toMatchObject({ side: 'SHORT', aiScore: 83, aiTier: 'STRONG', grade: 'ACTION', confidence: 76 });
    expect(s.winProb).toMatchObject({ verdict: 'EDGE', pWin: 64, evR: 0.8, calibrated: true });
  });

  it('never invents a score when the main board has none', () => {
    expect(mainAiSnapshot(null)).toBeNull();
    const s = mainAiSnapshot({ side: 'LONG', grade: 'ACTION', confidence: 70, superIntel: {} });
    expect(s.aiScore).toBeNull();
    expect(s.aiTier).toBeNull();
  });

  it('row wire uses the helper and ships aiTier; UI headlines MAIN AI, not fusion', () => {
    const srv = fs.readFileSync(path.resolve('server/ai/mtfDualBoard.js'), 'utf8');
    expect(srv).toContain('board: mainAiSnapshot(boardSig)');
    const ui = fs.readFileSync(path.resolve('src/components/aitrading/MTFDualBoardPanel.tsx'), 'utf8');
    expect(ui).toContain('MAIN AI');
    expect(ui).toContain('MTF FUSION');
    expect(ui).toContain('mtf-main-ai-${r.symbol}');
    expect(ui).toContain('r.ensembleSignalAvailable === true');
    expect(ui).toContain('AI ENSEMBLE NOT READY');
  });
});

// ============================================================
// v21.44.2 — MTF Dual-Board MARKET SEPARATION (user bug: India tab me
// US stocks + gold/silver NSE signals ke saath mix ho rahe the)
// ------------------------------------------------------------
// Root cause: getDualMtfBoard UNCONDITIONALLY XAU/XAG (METALS) +
// NVDA/TSLA/... (GLOBALFUTURES) cross-desk rows har market ke board par
// attach kar raha tha (mtfDualBoard.js ~1650). INDIA board par yeh NSE
// assets nahi hain — isliye wo NSE-only rehna chahiye. CRYPTO board par
// metals/equity-sim rows CRYPTO-desk auto-lane ka legitimate pool hain
// (mtfAutoLink.js `market === 'CRYPTO' ? [rows, metalsRows, equitySimRows]
// : board.rows`), toh wahan unhe available rehna chahiye.
// ============================================================
describe('v21.44.2 — MTF dual-board market separation (India = NSE-only)', () => {
  // Minimal trending candle fixture (mirrors makeBullishCandles from the
  // super-upgrade tests) so buildDualRow's per-symbol TF scans succeed.
  function bullCandles(count = 120, startPrice = 100, stepPct = 0.0035, intervalMs = 300_000) {
    const out: any[] = [];
    let px = startPrice;
    const now = Date.now() - count * intervalMs;
    for (let i = 0; i < count; i++) {
      const open = px;
      const close = +(px * (1 + stepPct)).toFixed(4);
      out.push({
        time: now + i * intervalMs,
        open,
        close,
        high: +(Math.max(open, close) * 1.0022).toFixed(4),
        low: +(Math.min(open, close) * 0.9985).toFixed(4),
        volume: 1000 + i * 25,
      });
      px = close;
    }
    return out;
  }

  it('INDIA board carries NO cross-desk rows (metalsRows + equitySimRows empty, all rows are NSE)', async () => {
    __clearDualBoardCaches();
    const { getDualMtfBoard } = await import('../server/ai/mtfDualBoard.js');
    const board = await getDualMtfBoard({
      market: 'INDIA',
      mode: 'INTRADAY',
      limit: 6,
      force: true,
      candlesFor: async () => bullCandles(),
    });
    expect(board.ok).toBe(true);
    // The bug: cross-desk row-groups were being attached to the INDIA board.
    expect(board.metalsRows).toEqual([]);
    expect(board.equitySimRows).toEqual([]);
    // No US global equity + no metals symbol may leak into the NSE row pool.
    const cross = new Set(['XAU', 'XAG', 'NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'AMD', 'SPY', 'QQQ']);
    for (const r of [...board.rows, ...board.scanRows]) {
      expect(cross.has(String(r.symbol).toUpperCase())).toBe(false);
    }
  }, 30_000);

  it('CRYPTO board STILL carries its metals + equity-sim pool (auto-lane contract preserved)', async () => {
    __clearDualBoardCaches();
    const { getDualMtfBoard } = await import('../server/ai/mtfDualBoard.js');
    const board = await getDualMtfBoard({
      market: 'CRYPTO',
      mode: 'INTRADAY',
      limit: 6,
      force: true,
      candlesFor: async (sym: string) => bullCandles(120, sym === 'XAU' ? 2750 : sym === 'XAG' ? 32.5 : 150),
    });
    expect(board.ok).toBe(true);
    // The CRYPTO desk's auto-lane reads `metalsRows`/`equitySimRows` off this
    // board — it must keep populating them (empty arrays would silently
    // disable the crypto metals lane).
    expect(Array.isArray(board.metalsRowsAll)).toBe(true);
    expect(board.metalsRowsAll.map((r: any) => r.symbol)).toEqual(expect.arrayContaining(['XAU', 'XAG']));
  }, 30_000);

  it('pool placeholder boardSig (side:null) is treated as absence — strong rows use the strict ensemble fallback (no UNKNOWN board block)', async () => {
    __clearDualBoardCaches();
    const { buildDualRow } = await import('../server/ai/mtfDualBoard.js');
    // The pool stub is not a board signal — mainAiSnapshot must not invent UNKNOWN/0
    expect(mainAiSnapshot({ symbol: 'INJ', market: 'CRYPTO', side: null } as any)).toBeNull();
    const base = Date.now() - 140 * 300_000;
    const breakoutCandles = (() => {
      const out: any[] = [];
      let px = 150;
      for (let i = 0; i < 140; i++) {
        let pct = 0.0014 + Math.sin(i / 3) * 0.0008;
        if (i >= 115 && i < 139) pct = -0.0004 + Math.sin(i) * 0.0005;
        else if (i === 139) pct = 0.006;
        const open = px;
        const close = +(px * (1 + pct)).toFixed(4);
        out.push({
          time: base + i * 300_000,
          open,
          close,
          high: +(Math.max(open, close) * 1.0008).toFixed(4),
          low: +(Math.min(open, close) * 0.9992).toFixed(4),
          volume: 1000 + i * 10 + (i === 139 ? 1200 : 0),
        });
        px = close;
      }
      return out;
    })();
    const savedUltra = process.env.MTF_DUAL_ULTRA5M;
    delete process.env.MTF_DUAL_ULTRA5M;
    let row: any;
    try {
      row = await buildDualRow({
        symbol: 'INJ', market: 'CRYPTO',
        boardSig: { symbol: 'INJ', market: 'CRYPTO', side: null } as any, // placeholder pool shape
        modeId: 'PRIMARY_5M', holdMin: 90,
        candlesFor: async () => breakoutCandles,
      });
    } finally {
      if (savedUltra != null) process.env.MTF_DUAL_ULTRA5M = savedUltra;
    }
    expect(row.signals?.board ?? null).toBeNull();
    expect((row.autoBlockers || []).some((b: string) => /main AI-BOARD grade UNKNOWN/i.test(String(b)))).toBe(false);
    // Fallback is NOT relaxed: it still requires the row's own strict conditions
    expect(row.triggerFired).toBe(true);
    expect(row.directionVerified).toBe(true);
    expect(row.superScore).toBeGreaterThanOrEqual(80);
    expect(['STRONG', 'ELITE']).toContain(String(row.tier).toUpperCase());
    expect(row.ensembleSignalAvailable).toBe(true);
  }, 30_000);
});

// ============================================================
// v21.47.2 — FULL-CONFLUENCE GATE (make every independent source agree).
// Pure + shadow-default: it exposes `fullConfluence` and only BLOCKS an
// auto-entry when MTF_FULL_CONFLUENCE_GATE=enforce. The early-ignition
// exemption is the subtle part: a NEUTRAL / not-yet-turned HTF must NOT
// veto a clean 5m ignition; only an HTF actively AGAINST blocks.
// ============================================================
describe('v21.47.2 full-confluence gate (make-all-sources-agree)', () => {
  const bullSnap = { ok: true, consensus: 'BULLISH', agreementPct: 83, htfBias: 'BULLISH', timeframes: [] };
  const bearSnap = { ok: true, consensus: 'BEARISH', agreementPct: 78, htfBias: 'BEARISH', timeframes: [] };
  const neutralSnap = { ok: true, consensus: 'NEUTRAL', agreementPct: 50, htfBias: 'NEUTRAL', timeframes: [] };
  const clean = planFixture(); // fully-confirmed LONG, 7/8 institutional
  const setEnv = (gate: string, minInst?: string) => {
    process.env.MTF_FULL_CONFLUENCE_GATE = gate;
    if (minInst != null) process.env.MTF_FULL_CONFLUENCE_MIN_INST = minInst;
    else delete process.env.MTF_FULL_CONFLUENCE_MIN_INST;
  };
  const clearEnv = () => { delete process.env.MTF_FULL_CONFLUENCE_GATE; delete process.env.MTF_FULL_CONFLUENCE_MIN_INST; };

  it('all independent sources agree → fullConfluence.met true (shadow does not block)', () => {
    setEnv('shadow');
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: clean, snap: bullSnap, modeId: 'INTRADAY' });
    expect(f.fullConfluence?.met).toBe(true);
    expect(f.fullConfluence?.missing).toEqual([]);
    clearEnv();
  });

  it('early-ignition exemption: a NEUTRAL / missing HTF does NOT block a clean 5m ignition', () => {
    setEnv('enforce');
    // neutral HTF
    const n = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: clean, snap: neutralSnap, modeId: 'INTRADAY' });
    expect(n.fullConfluence?.htfOk).toBe(true);
    // missing HTF snapshot entirely
    const m = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: clean, snap: null, modeId: 'INTRADAY' });
    expect(m.fullConfluence?.htfOk).toBe(true);
    clearEnv();
  });

  it('an HTF actively AGAINST the side blocks on enforce (the real veto)', () => {
    setEnv('enforce');
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: clean, snap: bearSnap, modeId: 'INTRADAY' });
    expect(f.fullConfluence?.htfOk).toBe(false);
    expect(f.fullConfluence?.missing.join(' ')).toMatch(/HTF/);
    clearEnv();
  });

  it('institutional confluence below the floor is a named missing source', () => {
    setEnv('enforce', '7');
    // clean fixture has 7/8 → meets 7; drop to 5/8 to trip it
    const thin = planFixture({ worldIndicators: { ...clean.worldIndicators, aligned8Count: 5, alignedCount: 5, totalCount: 8 } });
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: thin, snap: bullSnap, modeId: 'INTRADAY' });
    expect(f.fullConfluence?.instOk).toBe(false);
    expect(f.fullConfluence?.missing.join(' ')).toMatch(/institutional/);
    clearEnv();
  });

  it('enforce turns a not-met confluence into an auto-blocker (tightens, never loosens)', () => {
    setEnv('enforce');
    const thin = planFixture({ worldIndicators: { ...clean.worldIndicators, aligned8Count: 5, alignedCount: 5, totalCount: 8 } });
    const f = fuseDualTf({ symbol: 'TESTCO', market: 'INDIA', boardSig, plan: thin, snap: bullSnap, modeId: 'INTRADAY' });
    expect(f.autoEligible).toBe(false);
    expect(f.autoBlockers.join(' ')).toMatch(/full-confluence/);
    clearEnv();
  });
});
