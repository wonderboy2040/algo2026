// ============================================================
// CoinDCX/MTF TP1 stretch + single MC-odds veto regression
// ------------------------------------------------------------
// Audit fixes:
//   1. SuperSizingAgent must preserve a valid planner T1/T2
//      (PRIMARY_5M ~1.05R) instead of stretching TP1 to 1.5R.
//   2. Client preview mirrors the same R:R values.
//   3. An enforced, fee-aware Monte-Carlo odds gate failing on
//      negative EV / stop-heavy odds blocks alone in consensus
//      mode (no more 1/2 consensus pass on negative-EV tickets).
// ============================================================
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-tp1-quality-fix-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;

vi.mock('../server/mcp/durable.js', () => ({ durablePut: vi.fn() }));

import { computeSuperSizingPlan } from '../server/ai/superSizingAgent.js';
import { computeSuperSizingPreview } from '../src/utils/superSizingPreview';
import {
  __resetMtfAutoForTests,
  mtfAutoTick,
} from '../server/ai/mtfAutoLink.js';
import {
  rememberClosedCandles,
  closedCandlesFor,
  __clearDualBoardCaches,
} from '../server/ai/mtfDualBoard.js';

function fakePaper() {
  const calls = { opened: [] };
  const paper = {
    open: [],
    openPaperTrade: vi.fn((input) => {
      calls.opened.push(input);
      const trade = { id: 900 + calls.opened.length, ...input };
      paper.open.push({ id: trade.id, symbol: input.symbol, market: input.market, status: 'OPEN', direction: input.direction, openedAt: Date.now() });
      return { ok: true, trade };
    }),
    closePaperTrade: vi.fn(() => ({ ok: true })),
    getPaperSummary: vi.fn(() => ({ open: paper.open })),
  };
  return { paper, calls };
}

function boardFixture(over: Record<string, unknown> = {}) {
  return {
    ok: true, market: 'CRYPTO', mode: 'INTRADAY', holdMin: 45, minScore: 75,
    rows: [{
      ok: true, symbol: 'BTCUSDT', market: 'CRYPTO', mode: 'INTRADAY', label: '15m → 5m', holdMin: 45,
      superScore: 82, tier: 'STRONG', side: 'LONG', dir: 1, grade: 'A',
      directionVerified: true, directionVerdict: 'VERIFIED',
      triggerFired: true, dualAligned: true, counterTrend: false, tfFit: 'OK',
      autoEligible: true, autoBlockers: [],
      plan: { entry: 100, stopLoss: 97.5, t1: 102.5, t2: 104 },
      ...over,
    }],
  };
}

function fallingCandles(n = 80) {
  return Array.from({ length: n }, (_, i) => {
    const close = 100 * Math.pow(1 - 0.0015, i);
    return {
      time: 1_700_000_000_000 + i * 300_000,
      open: close, high: close * 1.0005, low: close * 0.9995, close, volume: 10,
    };
  });
}

beforeEach(() => {
  __resetMtfAutoForTests();
  __clearDualBoardCaches();
  delete process.env.ENTRY_QUALITY_CONSENSUS;
  delete process.env.ENTRY_QUALITY_CONSENSUS_MIN;
});

describe('MTF TP1 fix — sizing preserves planner reward geometry', () => {
  it('XAU PRIMARY_5M 1.05R T1 and 2.55R T2 are preserved (not stretched to 1.50R)', () => {
    const plan = computeSuperSizingPlan({
      signal: {
        symbol: 'XAU',
        side: 'SHORT',
        tier: 'ELITE',
        superScore: 91,
        entry: 3594.67,
        stopLoss: 3623.36,
        t1: 3564.55,
        t2: 3521.51,
        context: { volClass: 'LOW', atrPct: 0.65 },
      },
      wallet: { mode: 'paper', totalWalletINR: 10000, availableWalletINR: 10000, fxRate: 106 },
      caps: { userMaxDeployPct: 45, maxRiskPerTradePct: 2.0 },
    });
    expect(plan.target1).toBeCloseTo(3564.55, 2);
    expect(plan.target2).toBeCloseTo(3521.51, 2);
    expect(plan.rrT1).toBeCloseTo(1.05, 2);
    expect(plan.rrT2).toBeCloseTo(2.55, 2);
  });

  it('missing raw T1 falls back to house multiple', () => {
    const plan = computeSuperSizingPlan({
      signal: {
        symbol: 'XAU',
        side: 'SHORT',
        tier: 'ELITE',
        superScore: 91,
        entry: 3594.67,
        stopLoss: 3623.36,
        context: { volClass: 'LOW' },
      },
      wallet: { mode: 'paper', totalWalletINR: 10000, availableWalletINR: 10000, fxRate: 106 },
      caps: { userMaxDeployPct: 45, maxRiskPerTradePct: 2.0 },
    });
    expect(plan.target1).toBeCloseTo(3551.64, 2);
    expect(plan.rrT1).toBeCloseTo(1.50, 2);
  });

  it('client preview mirrors planner T1 instead of inflating it', () => {
    const preview = computeSuperSizingPreview({
      ok: true, symbol: 'XAU', market: 'METALS', mode: 'PRIMARY_5M',
      superScore: 91, tier: 'ELITE', side: 'SHORT', dir: -1,
      context: { volClass: 'LOW', atrPct: 0.65 },
      plan: { entry: 3594.67, stopLoss: 3684.54, t1: 3500.31, t2: 3365.50 },
    } as never, { totalWalletINR: 10000, userMaxDeployPct: 45 });
    expect(preview.rrT1).toBeCloseTo(1.05, 2);
    expect(preview.rrT2).toBeCloseTo(2.55, 2);
  });
});

describe('SuperSizing SL polarity (v21.55.1)', () => {
  it('wrong-side stopLoss is rebuilt on the correct side, never passed through', () => {
    const longBad = computeSuperSizingPlan({
      signal: { symbol: 'XAU', side: 'LONG', tier: 'ELITE', superScore: 91, entry: 3594.67, stopLoss: 3623.36, t1: 3623.36 },
      wallet: { mode: 'paper', totalWalletINR: 10000, availableWalletINR: 10000, fxRate: 106 },
      caps: { userMaxDeployPct: 45, maxRiskPerTradePct: 2.0 },
    });
    expect(longBad.stopLoss).toBeLessThan(3594.67);
    const shortBad = computeSuperSizingPlan({
      signal: { symbol: 'XAU', side: 'SHORT', tier: 'ELITE', superScore: 91, entry: 3594.67, stopLoss: 3564.55, t1: 3564.55 },
      wallet: { mode: 'paper', totalWalletINR: 10000, availableWalletINR: 10000, fxRate: 106 },
      caps: { userMaxDeployPct: 45, maxRiskPerTradePct: 2.0 },
    });
    expect(shortBad.stopLoss).toBeGreaterThan(3594.67);
    const shortOk = computeSuperSizingPlan({
      signal: { symbol: 'XAU', side: 'SHORT', tier: 'ELITE', superScore: 91, entry: 3594.67, stopLoss: 3623.36, t1: 3564.55, t2: 3521.51 },
      wallet: { mode: 'paper', totalWalletINR: 10000, availableWalletINR: 10000, fxRate: 106 },
      caps: { userMaxDeployPct: 45, maxRiskPerTradePct: 2.0 },
    });
    expect(shortOk.stopLoss).toBeCloseTo(3623.36, 2);
  });
});

describe('Closed-candle cache TF isolation (v21.55.1)', () => {
  it('a 15m write never answers a 5m lookup, and a missing TF answers null', () => {
    const mk = (close: number) => Array.from({ length: 8 }, (_, i) => ({ ts: 1700000000000 + i * 300_000, open: 100 + i, high: 101 + i, low: 99 + i, close, volume: 100 }));
    rememberClosedCandles({ symbol: 'TFTEST', market: 'CRYPTO', tf: '5m', candles: mk(100), now: Date.now() });
    rememberClosedCandles({ symbol: 'TFTEST', market: 'CRYPTO', tf: '15m', candles: mk(200), now: Date.now() });
    expect(closedCandlesFor('TFTEST', 'FUTURES', { tf: '5m' })?.[0]?.close).toBe(100);
    expect(closedCandlesFor('TFTEST', 'FUTURES', { tf: '15m' })?.[0]?.close).toBe(200);
    expect(closedCandlesFor('TFTEST', 'FUTURES', { tf: '1m' })).toBeNull();
    // TF-less callers still get a same-symbol series (alias desks included)
    expect(closedCandlesFor('TFTEST', 'FUTURES')?.length).toBeGreaterThan(0);
  });
});

describe('MTF entry-quality fix — negative-EV Monte-Carlo veto blocks alone', () => {
  it('consensus mode blocks a 1/2 MC-odds veto with force (no negative-EV entry)', async () => {
    const now = Date.now();
    rememberClosedCandles({
      symbol: 'BTC',
      market: 'CRYPTO',
      candles: fallingCandles(80),
      now,
    });
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'paper',
        autoStrongOnly: false,
        desks: { india: false, crypto: true },
        entryQualityConsensus: 'consensus',
        entryQualityConsensusMin: 2,
        leanEntryLane: false,
        mcOddsGate: 'enforce',
        mcOddsMinEvR: 0.1,
        mcOddsMaxPStopPct: 55,
        mcOddsScenarios: 4000,
        breakoutConfirmGate: 'off',
        lateWaveGate: 'off',
        regimeFilter: 'off',
      },
    });
    const { paper, calls } = fakePaper();
    const out = await mtfAutoTick({
      boards: { CRYPTO: boardFixture() },
      paper,
      now,
    });
    expect(out.opened).toHaveLength(0);
    expect(calls.opened).toHaveLength(0);
    const skipped = out.skipped.join(' ');
    expect(skipped).toMatch(/entry quality consensus blocked \(1\/2 · forced\)/);
    expect(skipped).toMatch(/monteCarloOdds/);
    expect(skipped).toMatch(/pT1=\d+(\.\d+)?% pT2=\d+(\.\d+)?%/);
  });
});
