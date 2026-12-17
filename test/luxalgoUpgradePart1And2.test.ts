// ============================================================
// test/luxalgoUpgradePart1And2.test.ts — Verification for:
//   Part 1: Ultra-Fast Real-Time Candles (Angel seed export,
//           fast Metals/Crypto fallback, CandleChart 15s 5m poll)
//   Part 2: Lightweight LuxAlgo Pro Trading Improvements
//           (closed-bar memoization + live tick updates,
//            Fakeout/Sweep Trap Detector, FVG 50% + OB TP1 Magnet,
//            fuseDualTf + SuperSizingAgent + NSE F&O wiring)
// ============================================================
import { describe, it, expect } from 'vitest';
import {
  computeLuxMarketStructure,
  computeSessionLiquidityLevels,
  buildLuxQuantBundle,
} from '../server/ai/luxalgoQuant.js';
import { fuseDualTf } from '../server/ai/mtfDualBoard.js';
import { computeSuperSizingPlan } from '../server/ai/superSizingAgent.js';
import { scoreFnoBoardCandidate } from '../server/ai/nseFnoBoard.js';
import { warmupAngelIndexCandles } from '../server/ai/angelOne.js';

function bullTrendCandles(n = 80, start = 100, step = 0.3) {
  const out = [];
  const base = Date.UTC(2026, 11, 15, 4, 0, 0);
  for (let i = 0; i < n; i++) {
    const wave = (i % 7 === 3) ? -0.35 : 0;
    const o = start + i * step + wave;
    const c = o + step * 0.9;
    out.push({
      time: base + i * 5 * 60_000,
      open: +o.toFixed(4),
      high: +(Math.max(o, c) + 0.14).toFixed(4),
      low: +(Math.min(o, c) - 0.11).toFixed(4),
      close: +c.toFixed(4),
      volume: 1200 + (i % 4 === 0 ? 1000 : 0),
    });
  }
  return out;
}

describe('LuxAlgo Pro Part 1 & Part 2 Upgrades', () => {
  it('1) Closed-bar memoization stays exact on live forming-bar ticks & live FVG mitigation', () => {
    const cs = bullTrendCandles(80, 100, 0.35);
    const idx = cs.length - 5;
    cs[idx].high = 126.0;
    cs[idx + 1].open = 126.1;
    cs[idx + 1].close = 128.4;
    cs[idx + 1].high = 128.5;
    cs[idx + 1].low = 126.0;
    cs[idx + 1].volume = 5500;
    cs[idx + 2].low = 127.0;
    cs[idx + 2].open = 127.4;
    cs[idx + 2].close = 128.8;
    cs[idx + 2].high = 129.0;

    const first = computeLuxMarketStructure(cs);
    expect(first.available).toBe(true);
    expect(first.activeBullFvg).toBeTruthy();

    // Update ONLY live bar (last element) with a higher tick -> dealingRange expands immediately
    const liveTickUp = cs.map((b, i) => (i === cs.length - 1 ? { ...b, high: 135.0, close: 134.8 } : b));
    const afterUp = computeLuxMarketStructure(liveTickUp);
    expect(afterUp.dealingRange?.high).toBe(135);
    expect(afterUp.dealingRange?.posPct).toBeGreaterThan(95);

    // Live wick drops below activeBullFvg.bottom -> FVG must mitigate immediately in O(1) path
    const fvgBot = first.activeBullFvg!.bottom;
    const liveMitigate = cs.map((b, i) => (i === cs.length - 1 ? { ...b, low: fvgBot - 0.2 } : b));
    const afterMit = computeLuxMarketStructure(liveMitigate);
    expect(afterMit.activeBullFvg?.mid).not.toBe(first.activeBullFvg?.mid);

    // Session liquidity updates live tick while preserving prior day PDH/PDL
    const baseSess = bullTrendCandles(140, 100, 0.15);
    const s1 = computeSessionLiquidityLevels(baseSess, 'CRYPTO');
    const s2 = computeSessionLiquidityLevels(
      baseSess.map((b, i) => (i === baseSess.length - 1 ? { ...b, close: b.close + 5, high: b.high + 5 } : b)),
      'CRYPTO',
    );
    expect(s1.available).toBe(true);
    expect(s2.pdh).toBe(s1.pdh);
    expect(s2.ltp).toBeGreaterThan(s1.ltp!);
  });

  it('2) Fakeout Sweep Trap & FVG50 / Opposing OB TP1 Magnet surface accurately', () => {
    const cs = bullTrendCandles(70, 100, 0.25);
    // Inject equal highs around ~118.2 followed by an upside sweep + sharp upper-wick rejection close below 118.2
    cs[cs.length - 12].high = 118.2;
    cs[cs.length - 6].high = 118.22;
    cs[cs.length - 1] = {
      ...cs[cs.length - 1],
      open: 117.9,
      high: 119.4,
      low: 117.3,
      close: 117.45,
      volume: 4200,
    };
    const bundle = buildLuxQuantBundle({ candles5m: cs, candles15m: cs, market: 'CRYPTO' });
    expect(bundle.available).toBe(true);
    expect(bundle.fakeout?.detected).toBe(true);
    expect(bundle.fakeout?.kind).toBe('BULL_TRAP');
    expect(bundle.levelsSummary).toBeTruthy();
    expect(bundle.levelsSummary?.tp1MagnetBull).toBeGreaterThan(bundle.structure.dealingRange!.low);
  });

  it('3) fuseDualTf penalizes Fakeout chases & SuperSizingAgent tightens TP1 to Opposing OB Magnet (>=1.15R)', () => {
    const planLong = {
      ok: true,
      ltp: 100,
      context: { dir: 1, trend: 'UP', score: 84, rsi: 58, adx: 28, barsInTrend: 3, structure: 'HH/HL', volClass: 'NORMAL' },
      trigger: { dir: 1, score: 82, broke: true, volRatio: 1.5 },
      side: 'LONG',
      grade: 'A',
      plan: { entry: 100, stopLoss: 99, t1: 102.5, t2: 104.0, netRR: { t1: 2.4, t2: 3.8 } },
      tfFit: { status: 'GOOD' },
      costs: { costR: 0.08 },
      timePlan: { minHoldMin: 15, maxHoldMin: 120 },
    };
    const luxBullTrap = {
      available: true,
      structure: { swingDir: 1, mtfAligned: true, dealingRange: { zone: 'DISCOUNT_OTE', posPct: 32 }, bullOb: { inRetest: true } },
      channel: { r2Trend: 0.52, zScore: 0.9, squeezeOn: false, squeezeFired: false, isStretched: false },
      session: { pdhPdlSweep: 'INSIDE_PREV_DAY' },
      fakeout: { detected: true, kind: 'BULL_TRAP', sweptLevel: 101.2 },
      levelsSummary: { tp1MagnetBull: 101.6 },
    };
    const fusedTrap = fuseDualTf({ symbol: 'SOL', market: 'CRYPTO', plan: planLong, modeId: 'INTRADAY', luxQuant: luxBullTrap });
    expect(fusedTrap.luxSummary?.fakeoutKind).toBe('BULL_TRAP');
    expect(fusedTrap.superScore).toBeLessThanOrEqual(74);
    expect(fusedTrap.gates.some((g: string) => g.includes('BULL_TRAP'))).toBe(true);

    const sized = computeSuperSizingPlan({
      signal: {
        symbol: 'SOL',
        side: 'LONG',
        tier: 'ELITE',
        superScore: 86,
        entry: 100,
        stopLoss: 99,
        t1: 102.5,
        t2: 104.0,
        luxQuant: luxBullTrap,
      },
      wallet: { mode: 'paper', totalWalletINR: 5000, availableWalletINR: 5000, fxRate: 106 },
      caps: { userMaxDeployPct: 100, maxRiskPerTradePct: 2.0 },
    });
    expect(sized.canAllocate).toBe(true);
    // Opposing OB ceiling at 101.6 (>= 1.15R) pulls TP1 inside 101.6 instead of 102.5
    expect(sized.target1).toBeCloseTo(101.6, 2);
    expect(sized.target2).toBeGreaterThan(sized.target1);
  });

  it('4) NSE F&O scoreFnoBoardCandidate distinguishes OTE+IB Expansion from Extreme-Premium Bull-Trap', () => {
    const cardCE = {
      symbol: 'NIFTY',
      type: 'CE',
      venue: 'NSE',
      dte: 2,
      entry: 150,
      target: 185,
      lotSize: 75,
      perLotRisk: 2200,
      rr: 1.6,
      aiScore: 79,
      liveChain: true,
      chainFresh: true,
      tradeable: true,
    };
    const cleanOteLab = {
      available: true,
      dir: 1,
      trendFollow: { dir: 1, isChop: false, strategies5m: { dir: 1 } },
      indicators: { superTrend5m: { dir: 1 }, superTrend15m: { dir: 1 } },
      luxQuant: {
        available: true,
        channel: { available: true, r2Trend: 0.55, isStretched: false, zScore: 0.5, squeezeFired: false },
        structure: { available: true, dealingRange: { zone: 'DISCOUNT_OTE', posPct: 33 } },
        session: { available: true, ibState: 'IB_BULL_EXPANSION' },
        fakeout: { detected: false, kind: null },
      },
    };
    const trapLab = {
      ...cleanOteLab,
      luxQuant: {
        available: true,
        channel: { available: true, r2Trend: 0.55, isStretched: false, zScore: 1.4, squeezeFired: false },
        structure: { available: true, dealingRange: { zone: 'EXTREME_PREMIUM', posPct: 92 } },
        session: { available: true, ibState: 'IB_BEAR_EXPANSION' },
        fakeout: { detected: true, kind: 'BULL_TRAP' },
      },
    };

    const goodScore = scoreFnoBoardCandidate(cardCE, cleanOteLab, { sessionOpen: true, istMin: 11 * 60 });
    const badScore = scoreFnoBoardCandidate(cardCE, trapLab, { sessionOpen: true, istMin: 11 * 60 });
    expect(goodScore.fusedScore).toBeGreaterThan(badScore.fusedScore);
    expect(badScore.marketLabReasons.some((r: string) => r.includes('BULL_TRAP'))).toBe(true);
    expect(typeof warmupAngelIndexCandles).toBe('function');
  });
});
