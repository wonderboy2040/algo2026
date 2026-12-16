// ============================================================
// test/luxalgoQuantV21550.test.ts — v21.55.0 LUXALGO QUANT & MCP TESTS
// Verifies:
//   1) Market Structure Matrix (Internal BOS / Swing CHoCH / Volumetric OB / Unmitigated FVG / OTE)
//   2) Session Liquidity Levels (India IST ORB15 / IB60 / PDH-PDL & Crypto UTC PDH/PDL)
//   3) Squeeze Trend Channel (R^2, Z-score stretch, Squeeze state machine)
//   4) Conditional Edge Stats (Wilson 95% CI, Expectancy R)
//   5) Monte Carlo Prop-Firm Simulator (seeded repeatability + drawdown throttle)
//   6) MFE / MAE Expectancy Leakage Analyzer
//   7) Safe Pine-Formula Evaluator (ta.ema / ta.rsi / ta.crossover)
//   8) LuxAlgo MCP Module (local catalog, search, analytics bundle)
// ============================================================
import { describe, it, expect } from 'vitest';
import {
  computeLuxMarketStructure,
  computeSessionLiquidityLevels,
  computeSqueezeTrendChannel,
  computeConditionalEdgeStats,
  simulateMonteCarloRisk,
  analyzeMfeMaeLeakage,
  evaluatePineFormula,
  buildLuxQuantBundle,
} from '../server/ai/luxalgoQuant.js';
import {
  luxalgoStatus,
  searchLuxalgoConcepts,
  computeLuxalgoAnalyticsSnapshot,
} from '../server/mcp/luxalgo.js';

function bullTrendCandles(n = 80, start = 100, step = 0.25) {
  const out = [];
  const base = Date.UTC(2026, 11, 14, 4, 0, 0);
  for (let i = 0; i < n; i++) {
    const wave = (i % 6 === 2) ? -0.35 : 0;
    const o = start + i * step + wave;
    const c = o + step * 0.9;
    out.push({
      time: base + i * 5 * 60_000,
      open: +o.toFixed(4),
      high: +(Math.max(o, c) + 0.15).toFixed(4),
      low: +(Math.min(o, c) - 0.12).toFixed(4),
      close: +c.toFixed(4),
      volume: 1000 + (i % 5 === 0 ? 1200 : 0),
    });
  }
  return out;
}

describe('v21.55.0 LuxAlgo Quant & MCP Engine', () => {
  it('1) Market Structure Matrix detects BOS/FVG/Dealing Range without lookahead', () => {
    const cs = bullTrendCandles(90, 100, 0.35);
    // Inject a sharp 3-bar bullish FVG near the tail
    const idx = cs.length - 4;
    cs[idx].high = 130;
    cs[idx + 1].open = 130.1;
    cs[idx + 1].close = 132.4;
    cs[idx + 1].high = 132.5;
    cs[idx + 1].low = 130.0;
    cs[idx + 1].volume = 5000;
    cs[idx + 2].low = 131.1;
    cs[idx + 2].open = 131.5;
    cs[idx + 2].close = 132.8;
    cs[idx + 2].high = 133.0;
    cs[idx + 3].low = 131.5;
    cs[idx + 3].close = 132.6;
    cs[idx + 3].high = 133.1;

    const ms = computeLuxMarketStructure(cs);
    expect(ms.available).toBe(true);
    expect(ms.swingDir).toBe(1);
    expect(ms.dealingRange?.posPct).toBeGreaterThan(50);
    expect(ms.unmitigatedFvgCount).toBeGreaterThanOrEqual(1);
    expect(ms.activeBullFvg?.mid).toBeCloseTo(130.55, 1);
  });

  it('2) Session Liquidity Levels compute IST ORB15 / IB60 / PDH-PDL & Crypto UTC ranges', () => {
    // 2 days of 15m IST bars
    const day1 = Date.UTC(2026, 11, 14, 3, 45, 0); // 09:15 IST
    const day2 = Date.UTC(2026, 11, 15, 3, 45, 0); // 09:15 IST
    const indiaBars = [];
    for (let i = 0; i < 20; i++) {
      indiaBars.push({
        time: day1 + i * 15 * 60_000,
        open: 24000 + i * 5,
        high: 24020 + i * 5,
        low: 23980 + i * 5,
        close: 24010 + i * 5,
        volume: 1000,
      });
    }
    for (let i = 0; i < 12; i++) {
      indiaBars.push({
        time: day2 + i * 15 * 60_000,
        open: 24090 + i * 10,
        high: 24110 + i * 10,
        low: 24075 + i * 10,
        close: 24105 + i * 10,
        volume: 1200,
      });
    }
    const ind = computeSessionLiquidityLevels(indiaBars, 'INDIA');
    expect(ind.available).toBe(true);
    expect(ind.sessionDomain).toBe('INDIA_IST');
    expect(ind.orbHigh).toBe(24110);
    expect(ind.ibHigh).toBeGreaterThan(ind.orbHigh!);
    expect(ind.pdh).toBeGreaterThan(24000);
    expect(ind.orbState).toBe('ORB_BULL_BREAK');

    const cryBars = bullTrendCandles(80, 50000, 15);
    const cry = computeSessionLiquidityLevels(cryBars, 'CRYPTO');
    expect(cry.available).toBe(true);
    expect(cry.sessionDomain).toBe('CRYPTO_UTC');
  });

  it('3) Squeeze Trend Channel measures R^2 slope & Z-score stretch', () => {
    const cs = bullTrendCandles(60, 100, 0.4);
    const ch = computeSqueezeTrendChannel(cs, 25);
    expect(ch.available).toBe(true);
    expect(ch.slopePctPerBar!).toBeGreaterThan(0);
    expect(ch.r2Trend!).toBeGreaterThan(0.5);
    expect(ch.state).toMatch(/EXPANSION_BULL|RELEASE_BULL/);
  });

  it('4) Conditional Edge Stats computes Wilson 95% CI & detects positive vs negative buckets', () => {
    const goodRows = Array.from({ length: 24 }, (_, i) => ({
      resolved: true, market: 'CRYPTO', regime: 'TREND_DOWN', mode: 'PRIMARY_5M', side: 'SHORT',
      outcome: i < 17 ? 'T1_HIT' : 'SL_HIT',
      outcomeR: i < 17 ? 1.0 : -1.0,
    }));
    const badRows = Array.from({ length: 24 }, (_, i) => ({
      resolved: true, market: 'CRYPTO', regime: 'TREND_UP', mode: 'PRIMARY_5M', side: 'LONG',
      outcome: i < 7 ? 'T1_HIT' : 'SL_HIT',
      outcomeR: i < 7 ? 1.0 : -1.0,
    }));
    const pos = computeConditionalEdgeStats(goodRows, { regime: 'TREND_DOWN' });
    const neg = computeConditionalEdgeStats(badRows, { regime: 'TREND_UP' });
    expect(pos.verdict).toBe('POSITIVE_EDGE');
    expect(pos.wilsonLowPct!).toBeGreaterThan(45);
    expect(neg.verdict).toBe('NEGATIVE_EDGE');
    expect(neg.expectancyR!).toBeLessThan(0);
  });

  it('5) Prop-Firm Monte Carlo is repeatable & throttles risk on negative expectancy', () => {
    const losing = [-1, -0.5, 0.4, -0.8, -0.6, 0.2, -1, -0.4, 0.3, -0.7];
    const sim1 = simulateMonteCarloRisk(losing, { iterations: 500, seed: 42 });
    const sim2 = simulateMonteCarloRisk(losing, { iterations: 500, seed: 42 });
    expect(sim1.ok).toBe(true);
    expect(sim1.pRuinPct).toBe(sim2.pRuinPct);
    expect(sim1.recommendedRiskScale).toBe(0.6);
    expect(sim1.verdict).toBe('THROTTLE_DRAWDOWN');

    const winning = [1.2, 1.5, -0.8, 2.0, 1.1, -0.7, 1.4, 1.8, -0.6, 1.3];
    const simWin = simulateMonteCarloRisk(winning, { iterations: 500, seed: 42 });
    expect(simWin.recommendedRiskScale).toBe(1.25);
    expect(simWin.verdict).toBe('SCALE_UP_EDGE');
  });

  it('6) MFE/MAE Leakage Analyzer flags pre-TP1 choke & minimal-loss cuts', () => {
    const trades = [
      { status: 'CLOSED', entry: 100, stopLoss: 99, peakR: 0.45, currentR: 0, netPnl: -0.01, closeReason: 'SL_HIT' },
      { status: 'CLOSED', entry: 100, stopLoss: 99, peakR: 0.36, currentR: 0, netPnl: -0.01, closeReason: 'SL_HIT' },
      { status: 'CLOSED', entry: 100, stopLoss: 99, peakR: 0.02, currentR: -0.25, netPnl: -0.25, closeReason: 'SUPER_AGENT_MINIMAL_LOSS_EXIT' },
      { status: 'CLOSED', entry: 100, stopLoss: 99, peakR: 0.4, currentR: -0.24, netPnl: -0.24, closeReason: 'SUPER_AGENT_MINIMAL_LOSS_EXIT' },
    ];
    const leak = analyzeMfeMaeLeakage(trades);
    expect(leak.n).toBe(4);
    expect(leak.wentGreenThenLostPct).toBe(75);
    expect(leak.leaks.some(l => l.code === 'PRE_TP1_CHOKE')).toBe(true);
    expect(leak.leaks.some(l => l.code === 'EARLY_CUT_NOISE')).toBe(true);
  });

  it('7) Safe Pine-Formula Evaluator evaluates ta.sma, ta.ema & ta.rsi triggers without eval()', () => {
    const cs = bullTrendCandles(60, 100, 0.6);
    const ev = evaluatePineFormula(cs, 'ta.ema(close, 9) > ta.ema(close, 21) and ta.sma(close, 5) > ta.ema(close, 20) and ta.rsi(close, 14) > 55');
    expect(ev.ok).toBe(true);
    expect(ev.latestValue).toBe(1);
    expect(ev.triggered).toBe(true);
    const bad = evaluatePineFormula(cs, 'process.exit(1)');
    expect(bad.ok).toBe(false);
  });

  it('8) LuxAlgo MCP bridge exposes concept search, status & combined bundle', () => {
    const st = luxalgoStatus();
    expect(st.ok).toBe(true);
    expect(st.localConcepts.length).toBeGreaterThanOrEqual(6);
    expect(searchLuxalgoConcepts('fvg').length).toBeGreaterThanOrEqual(1);

    const cs = bullTrendCandles(70, 100, 0.3);
    const bundle = buildLuxQuantBundle({ candles5m: cs, candles15m: cs, market: 'CRYPTO' });
    expect(bundle.available).toBe(true);

    const snap = computeLuxalgoAnalyticsSnapshot({
      mtfBook: [{ status: 'CLOSED', entry: 10, stopLoss: 9, peakR: 0.5, currentR: -0.3, pnl: -0.3, closeReason: 'SL_HIT' }],
      paperTrades: [],
      ledgerRows: [],
    });
    expect(snap.ok).toBe(true);
    expect(snap.cryptoLeakage.n).toBe(1);
  });
});
