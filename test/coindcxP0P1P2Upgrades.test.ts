// Tests for CoinDCX P0/P1/P2 accuracy, fee-edge, session, throttle & scorecard upgrades.
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'coindcx-p0p2-'));
process.env.MTF_AUTO_DATA_DIR = TMP;

import { tapeFlowStats } from '../server/ai/lib/indicators.js';
import {
  extractBtcRegime, scoreStrongEnhancements, scoreStrongRow, NON_CRYPTO_PERP_DENYLIST,
} from '../server/ai/strongBoard.js';
import { evaluateEventSessionFilter, sessionWindowsFor } from '../server/ai/tradeGuards.js';
import {
  evaluateSymbolExpectancyThrottle, getCoinDcxNetScorecard, __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';

const mkPlan = (over = {}) => ({
  ok: true,
  side: 'LONG',
  dir: 1,
  context: { dir: 1, score: 88, adx: 28, rsi: 62, supertrend: 'up', exhausted: false, atrPct: 0.8 },
  trigger: { dir: 1, score: 86, volRatio: 1.4, bodyPct: 62, rsi: 60, overextended: false, reversalRisk: false, opposingFlow: false, lateIntoSupply: false },
  triggerFired: true,
  directionVerified: true,
  counterTrend: false,
  trapVeto: false,
  zoneWallVeto: false,
  tfFit: { verdict: 'GOOD' },
  costs: { costR: 0.10 },
  plan: { entry: 100, stopLoss: 98, t1: 102.2, t2: 104, netRR: { t1: 1.1, t2: 2.0 }, qty: 1 },
  ...over,
});

describe('CoinDCX P0/P1/P2 upgrades', () => {
  beforeEach(() => {
    __resetMtfAutoForTests();
  });

  it('tapeFlowStats preserves sub-$1 precision for micro-price crypto coins', () => {
    const bars = Array.from({ length: 10 }, (_, i) => ({
      time: i * 300_000,
      open: 0.000409,
      high: 0.000412,
      low: 0.000407,
      close: 0.000410,
      volume: 1000,
    }));
    const tf = tapeFlowStats(bars);
    expect(tf).not.toBeNull();
    expect(tf.poc).toBeGreaterThan(0.000406);
    expect(tf.poc).toBeLessThan(0.000413);
    expect(tf.vwap).toBeGreaterThan(0.000406);
  });

  it('extractBtcRegime + scoreStrongEnhancements caps alts only on strong BTC impulse (ADX >= 28 + HTF)', () => {
    const strongBtc = extractBtcRegime({
      ok: true,
      context: { dir: -1, adx: 30 },
      chop: false,
      htfBias: 'BEARISH',
    });
    expect(strongBtc?.side).toBe('SHORT');
    const row = scoreStrongRow({
      symbol: 'SOL',
      plan: mkPlan({ side: 'LONG' }),
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 85 },
      btcRegime: strongBtc,
    });
    expect(row.superScore).toBeLessThanOrEqual(78);
    expect(row.blockers.join(' ')).toMatch(/BTC regime opposite/);

    const mildBtc = extractBtcRegime({
      ok: true,
      context: { dir: -1, adx: 21.5 },
      chop: false,
      htfBias: 'BEARISH',
    });
    const mildEnh = scoreStrongEnhancements({
      symbol: 'TRX',
      side: 'LONG',
      btcRegime: mildBtc,
    });
    expect(mildEnh.hardCap).toBeNull();
    expect(mildEnh.btcPenalty).toBe(-3);
  });

  it('perpIntel rewards OI confirmation and caps crowded/extreme funding', () => {
    const good = scoreStrongEnhancements({
      symbol: 'LINK',
      side: 'LONG',
      ctx: { adx: 28 },
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 85 },
      perpIntel: { ok: true, fundingBps8h: 2, takerRatio24h: 1.08, read: { matrix: 'LONGS_BUILDING', crowdedLongs: false } },
      tapeFlow: { poc: 99, cvd: 500 },
      entry: 100,
      costR: 0.1,
    });
    expect(good.delta).toBeGreaterThanOrEqual(5);
    expect(good.hardCap).toBeNull();
    expect(good.runnerEligible).toBe(true);
    expect(good.recommendedT1ClosePct).toBe(0.6);

    const crowded = scoreStrongEnhancements({
      symbol: 'SOL',
      side: 'LONG',
      ctx: { adx: 28 },
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 85 },
      perpIntel: { ok: true, fundingBps8h: 28, takerRatio24h: 0.85, read: { matrix: 'SHORT_SQUEEZE', crowdedLongs: true } },
      costR: 0.1,
    });
    expect(crowded.hardCap).toBe(78);
    expect(crowded.perpOpposed).toBe(true);
    expect(crowded.runnerEligible).toBe(false);
    expect(crowded.recommendedT1ClosePct).toBe(1.0);
  });

  it('depth guard soft-penalizes normal spot walls and only hard-caps massive walls', () => {
    const soft = scoreStrongEnhancements({
      symbol: 'BNB',
      side: 'SHORT',
      depth: { ok: true, spoofRisk: false, nearBidWall: { distPct: 0.29, x: 4.8 } },
    });
    expect(soft.hardCap).toBeNull();
    expect(soft.depthWallBlocked).toBe(false);
    expect(soft.depthWallPenalty).toBe(-2);
    expect(soft.delta).toBe(-2);

    const massive = scoreStrongEnhancements({
      symbol: 'ETH',
      side: 'LONG',
      depth: { ok: true, spoofRisk: true, nearAskWall: { distPct: 0.15, x: 12 } },
    });
    expect(massive.hardCap).toBe(78);
    expect(massive.depthWallBlocked).toBe(true);
    expect(massive.depthWallPenalty).toBe(-3);
    expect(massive.delta).toBe(-3);
  });

  it('NON_CRYPTO_PERP_DENYLIST isolates equity perps like TSLA', () => {
    expect(NON_CRYPTO_PERP_DENYLIST.has('TSLA')).toBe(true);
    expect(NON_CRYPTO_PERP_DENYLIST.has('BTC')).toBe(false);
  });

  it('US-open whipsaw blackout activates only when usOpenBlackout=true', () => {
    const nyOpenUtc = Date.UTC(2026, 11, 30, 14, 0, 0); // 19:30 IST
    expect(sessionWindowsFor('CRYPTO', nyOpenUtc).some(w => w.key === 'US_OPEN_WHIPSAW')).toBe(false);
    const off = evaluateEventSessionFilter({ now: nyOpenUtc, desk: 'CRYPTO', mode: 'enforce', sessions: true, usOpenBlackout: false });
    expect(off.blocked).toBe(false);
    const on = evaluateEventSessionFilter({ now: nyOpenUtc, desk: 'CRYPTO', mode: 'enforce', sessions: true, usOpenBlackout: true });
    expect(on.blocked).toBe(true);
    expect(on.session).toBe('US_OPEN_WHIPSAW');
  });

  it('evaluateSymbolExpectancyThrottle cools repeat bleeders and leaves winners alone', () => {
    const bleeders = [
      { symbol: 'LTC', status: 'CLOSED', pnl: -0.5, closedAt: 1 },
      { symbol: 'LTC', status: 'CLOSED', pnl: -0.4, closedAt: 2 },
      { symbol: 'LTC', status: 'CLOSED', pnl: 0.2, closedAt: 3 },
      { symbol: 'LTC', status: 'CLOSED', pnl: -0.6, closedAt: 4 },
      { symbol: 'LTC', status: 'CLOSED', pnl: -0.3, closedAt: 5 },
    ];
    const t = evaluateSymbolExpectancyThrottle('LTC', bleeders, { symbolThrottleWindow: 8, symbolThrottleMinN: 5, symbolThrottleMinPf: 0.7 });
    expect(t.throttled).toBe(true);
    expect(t.profitFactor).toBeLessThan(0.7);

    const small = bleeders.slice(0, 3);
    expect(evaluateSymbolExpectancyThrottle('LTC', small, { symbolThrottleMinN: 5 }).throttled).toBe(false);
  });

  it('getCoinDcxNetScorecard aggregates gross/fee/net and green-turned-red', () => {
    const paperTrades = [
      { status: 'CLOSED', market: 'FUTURES', entry: 100, initialStopLoss: 99, qty: 1, grossPnl: 0.08, costs: 0.10, netPnl: -0.02 },
      { status: 'CLOSED', market: 'FUTURES', entry: 100, initialStopLoss: 99, qty: 1, grossPnl: 1.00, costs: 0.10, netPnl: 0.90 },
      { status: 'CLOSED', market: 'INDIA', entry: 100, initialStopLoss: 95, qty: 10, grossPnl: 500, costs: 50, netPnl: 450 },
    ];
    const sc = getCoinDcxNetScorecard({ cfg: { inrPerUsdt: 106, maxEntryCostR: 0.15, adaptiveTp1Runner: true }, closedPaperTrades: paperTrades });
    expect(sc.paperFees?.trades).toBe(2);
    expect(sc.paperFees?.grossUsdt).toBe(1.08);
    expect(sc.paperFees?.costsUsdt).toBe(0.2);
    expect(sc.paperFees?.netUsdt).toBe(0.88);
    expect(sc.paperFees?.greenGrossRedNet).toBe(1);
    expect(sc.paperFees?.avgCostR).toBe(0.1);
    expect(sc.upgrades.maxEntryCostR).toBe(0.15);
    expect(sc.upgrades.adaptiveTp1Runner).toBe(true);
  });
});
