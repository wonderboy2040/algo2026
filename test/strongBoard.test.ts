// Single STRONG board — scoring, gating, candidates, board build.
import { describe, it, expect } from 'vitest';
import {
  scoreStrongRow, strongAutoCandidates, buildStrongRow, getStrongBoard, STRONG_MIN_SCORE,
  strongTrendFlipPause,
} from '../server/ai/strongBoard.js';

const mkPlan = (over = {}) => ({
  ok: true,
  side: 'LONG',
  dir: 1,
  context: { dir: 1, score: 88, adx: 28, rsi: 62, supertrend: 'up', exhausted: false, atrPct: 0.8 },
  trigger: { dir: 1, score: 86, volRatio: 1.4, bodyPct: 62, overextended: false, reversalRisk: false, opposingFlow: false, lateIntoSupply: false },
  triggerFired: true,
  directionVerified: true,
  counterTrend: false,
  trapVeto: false,
  zoneWallVeto: false,
  tfFit: { verdict: 'GOOD' },
  costs: { costR: 0.13 },
  plan: { entry: 100, stopLoss: 98, t1: 102.2, t2: 104, netRR: { t1: 1.1, t2: 2.0 }, qty: 1 },
  ...over,
});

const alignedHtf = { ok: true, htfBias: 'BULLISH' };
const strat = { ok: true, side: 'LONG', confidence: 72, votesFor: 18, votesAgainst: 3 };

describe('scoreStrongRow', () => {
  it('scores a clean aligned LONG setup as STRONG/ELITE with no blockers', () => {
    const row = scoreStrongRow({ symbol: 'BTC', plan: mkPlan(), htf: alignedHtf, strategyConsensus: strat });
    expect(row).not.toBeNull();
    expect(row.side).toBe('LONG');
    expect(row.superScore).toBeGreaterThanOrEqual(STRONG_MIN_SCORE);
    expect(row.strongEligible).toBe(true);
    expect(row.blockers).toEqual([]);
  });

  it('caps a chop setup (ADX < 15) at 78 and blocks it', () => {
    const row = scoreStrongRow({ symbol: 'ETH', plan: mkPlan({ context: { dir: 1, score: 88, adx: 11, rsi: 62, supertrend: 'up' } }), htf: alignedHtf });
    expect(row.superScore).toBeLessThanOrEqual(78);
    expect(row.strongEligible).toBe(false);
    expect(row.blockers.join(' ')).toMatch(/chop|ADX/);
  });

  it('caps an HTF-opposed setup at 74 and blocks it', () => {
    const row = scoreStrongRow({ symbol: 'SOL', plan: mkPlan(), htf: { ok: true, htfBias: 'BEARISH' } });
    expect(row.superScore).toBeLessThanOrEqual(74);
    expect(row.strongEligible).toBe(false);
    expect(row.blockers.join(' ')).toMatch(/HTF/);
  });

  it('caps trigger-pending setups at 79 and blocks them', () => {
    const row = scoreStrongRow({ symbol: 'BNB', plan: mkPlan({ triggerFired: false }), htf: alignedHtf });
    expect(row.superScore).toBeLessThanOrEqual(79);
    expect(row.blockers.join(' ')).toMatch(/trigger fire pending/);
  });

  it('caps trap-veto setups at 64 and blocks them', () => {
    const row = scoreStrongRow({ symbol: 'DOGE', plan: mkPlan({ trapVeto: true }), htf: alignedHtf });
    expect(row.superScore).toBeLessThanOrEqual(64);
    expect(row.blockers.join(' ')).toMatch(/trap/);
  });

  it('returns null when the plan has no clean side', () => {
    expect(scoreStrongRow({ symbol: 'X', plan: { ok: true, side: null } })).toBeNull();
  });

  it('caps a split-HTF ELITE at 84 (agreement < 72) — no 99 saturation', () => {
    const row = scoreStrongRow({ symbol: 'BTC', plan: mkPlan(), htf: { ok: true, htfBias: 'BULLISH', agreementPct: 55 }, strategyConsensus: strat });
    expect(row.superScore).toBeLessThanOrEqual(84);
    expect(row.tier).toBe('STRONG');
    expect(row.blockers.join(' ')).toMatch(/HTF agreement/);
  });

  it('keeps ELITE when HTF agreement is strong (≥72)', () => {
    const row = scoreStrongRow({ symbol: 'BTC', plan: mkPlan(), htf: { ok: true, htfBias: 'BULLISH', agreementPct: 82 }, strategyConsensus: strat });
    expect(row.superScore).toBeGreaterThanOrEqual(85);
    expect(row.tier).toBe('ELITE');
    expect(row.blockers).toEqual([]);
  });

  it('scores a NEUTRAL HTF at 50 instead of dropping the weight', () => {
    const aligned = scoreStrongRow({ symbol: 'BTC', plan: mkPlan(), htf: { ok: true, htfBias: 'BULLISH', agreementPct: 82 }, strategyConsensus: strat });
    const neutral = scoreStrongRow({ symbol: 'BTC', plan: mkPlan(), htf: { ok: true, htfBias: 'NEUTRAL', agreementPct: 50 }, strategyConsensus: strat });
    expect(neutral.superScore).toBeLessThan(aligned.superScore);
  });

  it('downgrades a fee-thin T1 (<0.9 netRR) ELITE to STRONG', () => {
    // 0.88 is above the legacy 0.85 cap but below the ELITE-only 0.9 floor.
    const row = scoreStrongRow({
      symbol: 'BTC',
      plan: mkPlan({ plan: { entry: 100, stopLoss: 98, t1: 102.2, t2: 104, netRR: { t1: 0.88, t2: 2.0 }, qty: 1 } }),
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 82 },
      strategyConsensus: strat,
    });
    expect(row.tier).toBe('STRONG');
    expect(row.blockers.join(' ')).toMatch(/fee-thin/);
  });

  it('caps a 60%+ opposing 25-strategy consensus at 74 (was 75+ only)', () => {
    const row = scoreStrongRow({
      symbol: 'BTC', plan: mkPlan(),
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 82 },
      strategyConsensus: { ok: true, side: 'SHORT', confidence: 62, votesFor: 12, votesAgainst: 14 },
    });
    expect(row.superScore).toBeLessThanOrEqual(74);
    expect(row.blockers.join(' ')).toMatch(/25-strategy consensus/);
  });
});

describe('strongAutoCandidates', () => {
  const row = (over = {}) => ({
    symbol: 'BTC', ok: true, superScore: 88, tier: 'ELITE', strongEligible: true,
    blockers: [], stopPct: 2.0, ...over,
  });
  it('eligible rows pass with empty autoPickBlockers', () => {
    const out = strongAutoCandidates([row()], { minScore: 80, futuresStopMinPct: 1.0, cooldownMin: 10 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(out[0].autoPickBlockers).toEqual([]);
  });
  it('blocks scores below the 80 floor', () => {
    const out = strongAutoCandidates([row({ superScore: 79, strongEligible: false })], { minScore: 80 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(out[0].autoPickBlockers.some(b => b.includes('< 80'))).toBe(true);
  });
  it('paper honours a lowered minScore (65) instead of clamping to 80', () => {
    const out = strongAutoCandidates(
      [row({ superScore: 72, tier: 'ACTION', strongEligible: false })],
      { minScore: 65, executionMode: 'paper' },
      { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() },
    );
    expect(out[0].autoPickBlockers.some(b => b.includes('< 65'))).toBe(false);
  });
  it('live keeps the hard 80 floor even when minScore is lowered', () => {
    const out = strongAutoCandidates(
      [row({ superScore: 72, tier: 'ACTION', strongEligible: false })],
      { minScore: 65, executionMode: 'live' },
      { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() },
    );
    expect(out[0].autoPickBlockers.some(b => b.includes('< 80'))).toBe(true);
  });
  it('blocks tight stops below futuresStopMinPct', () => {
    const out = strongAutoCandidates([row({ stopPct: 0.8 })], { minScore: 80, futuresStopMinPct: 1.0 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(out[0].autoPickBlockers.some(b => b.includes('stop too tight'))).toBe(true);
  });
  it('blocks already-open symbols and cooldowns', () => {
    const now = Date.now();
    const out = strongAutoCandidates([row()], { minScore: 80, cooldownMin: 10 }, { openSymbols: new Set(['BTC']), lastEntryAt: { BTC: now - 5 * 60_000 }, now });
    expect(out[0].autoPickBlockers).toContain('already open');
    expect(out[0].autoPickBlockers.some(b => b.includes('cooldown'))).toBe(true);
  });
  it('sorts eligible picks first, best score first', () => {
    const out = strongAutoCandidates(
      [row({ symbol: 'LOW', superScore: 82 }), row({ symbol: 'BLOCKED', superScore: 99, blockers: ['trap'] }), row({ symbol: 'TOP', superScore: 88 })],
      { minScore: 80 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() },
    );
    expect(out[0].symbol).toBe('TOP');
    expect(out[2].symbol).toBe('BLOCKED');
  });

  it('blocks a row on a fresh SuperTrend flip (trend-flip pause)', () => {
    const flipRow = {
      symbol: 'BTC', ok: true, superScore: 88, tier: 'ELITE', strongEligible: true,
      blockers: [], stopPct: 2.0, side: 'LONG',
      trendFollow: { dir: 1, isChop: false, levels: { spot: 100, stTrigLine: 101, vwapLine: 101, stTrigFreshFlip: true, stCtxFreshFlip: false } },
    };
    const out = strongAutoCandidates([flipRow], { minScore: 80, futuresStopMinPct: 1.0, flipPauseMin: 10 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(out[0].autoPickBlockers.some(b => b.includes('trend flip'))).toBe(true);
    // flipPauseMin 0 = OFF (legacy behaviour preserved)
    const off = strongAutoCandidates([flipRow], { minScore: 80, futuresStopMinPct: 1.0, flipPauseMin: 0 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(off[0].autoPickBlockers).toEqual([]);
  });

  it('blocks an ELITE row with fee-thin T1 netRR (< 0.9) or split HTF agreement', () => {
    const thin = strongAutoCandidates([row({ netRR: { t1: 0.8, t2: 2.0 } })], { minScore: 80 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(thin[0].autoPickBlockers.some(b => b.includes('fee-thin'))).toBe(true);
    const split = strongAutoCandidates([row({ htfAgreementPct: 55 })], { minScore: 80 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(split[0].autoPickBlockers.some(b => b.includes('HTF agreement'))).toBe(true);
    // STRONG rows are unaffected by the ELITE-only gate.
    const strong = strongAutoCandidates([row({ tier: 'STRONG', superScore: 82, netRR: { t1: 0.8 }, htfAgreementPct: 55 })], { minScore: 80 }, { openSymbols: new Set(), lastEntryAt: {}, now: Date.now() });
    expect(strong[0].autoPickBlockers).toEqual([]);
  });
});

describe('buildStrongRow / getStrongBoard', () => {
  const candle = (i, base) => ({ time: 1700000000000 + i * 300_000, open: base + i * 0.1, high: base + i * 0.1 + 0.2, low: base + i * 0.1 - 0.2, close: base + i * 0.1 + 0.05, volume: 100 });
  const candlesFor = (sym, tf) => Array.from({ length: 80 }, (_, i) => candle(i, 100));

  it('builds a row from injected candles', async () => {
    const row = await buildStrongRow({ symbol: 'BTC', candlesFor });
    expect(row).not.toBeNull();
    expect(row.symbol).toBe('BTC');
    expect(row.market).toBe('CRYPTO');
    expect(row.ok).toBe(true);
    expect(typeof row.superScore).toBe('number');
    expect(Array.isArray(row.blockers)).toBe(true);
  });

  it('returns honest unavailable row when candles are missing', async () => {
    const row = await buildStrongRow({ symbol: 'BTC', candlesFor: () => null });
    expect(row.ok).toBe(false);
    expect(row.blockers).toContain('candles unavailable');
  });

  it('getStrongBoard ranks strong rows first and reports counts', async () => {
    const board = await getStrongBoard({ limit: 3, candlesFor });
    expect(board.ok).toBe(true);
    expect(board.mode).toBe('STRONG_15_5');
    expect(board.rows.length).toBeGreaterThan(0);
    expect(board.rows.length).toBeLessThanOrEqual(3);
    expect(board.strongCount).toBe(board.rows.filter(r => r.strongEligible).length);
  });
});
