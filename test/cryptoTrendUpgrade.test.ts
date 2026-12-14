// ============================================================
// test/cryptoTrendUpgrade.test.ts — COINDCX / CRYPTO TAB UPGRADE
// ------------------------------------------------------------
// Verifies:
//   1. Real-time Crypto Trend-Follow Engine (`computeCryptoTrendFollow`):
//      SuperTrend 5m/15m, EMA Ribbon 9/21/50, VWAP, ADX/DI, RSI/MACD,
//      TTM/Bollinger Squeeze, SMC, Playbook, Perp OI/Funding.
//   2. Sideways Chop detector (`isChop`) + `fuseDualTf` chop score cap (<=74).
//   3. Squeeze Breakout boost (`isSqueezeBreakout`).
//   4. Anchor `buildCryptoMarketPulse` + BTC/ETH/XAU/XAG merged 30-strategy
//      ensemble & fixed `ethStrategies.js` VWAP / `btcStrategies.js` ribbon math.
//   5. Upgraded `MTFDualBoardPanel` & `CoinDcxTab` real-time trend contracts.
// ============================================================
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { computeCryptoTrendFollow, buildCryptoMarketPulse } from '../server/ai/cryptoTrendEngine.js';
import { fuseDualTf, mtfProEntryGate, dualAutoCandidates } from '../server/ai/mtfDualBoard.js';
import { preEntryRecheck } from '../server/ai/preEntryGate.js';
import { evaluateSignalFidelity } from '../server/ai/signalFidelity.js';
import { evaluateManualEntryGates, metalsEntryGate } from '../server/ai/mtfAutoLink.js';
import { evaluateStrategies } from '../server/ai/lib/strategies/index.js';
import { ETH_STRATEGIES } from '../server/ai/lib/strategies/ethStrategies.js';
import { BTC_STRATEGIES } from '../server/ai/lib/strategies/btcStrategies.js';

function makeTrendCandles({ dir = 1, count = 120, startPrice = 90000 } = {}) {
  const bars = [];
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  const scale = startPrice / 90000;
  for (let i = 0; i < count; i++) {
    // 30 initial flat/neutral bars then clean directional expansion
    const step = (i < 30 ? (i % 2 === 0 ? 15 : -15) : dir * (110 + (i % 5) * 18)) * scale;
    const prevClose = i === 0 ? startPrice : bars[i - 1].close;
    const o = prevClose;
    const c = Math.max(startPrice * 0.1, o + step);
    const hi = Math.max(o, c) + 45 * scale;
    const lo = Math.min(o, c) - 45 * scale;
    bars.push({
      time: t0 + i * 5 * 60_000,
      open: o,
      high: hi,
      low: lo,
      close: c,
      volume: 1500 + i * 25,
    });
  }
  return bars;
}

function makeChopCandles({ count = 100, price = 90000 } = {}) {
  const bars = [];
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  for (let i = 0; i < count; i++) {
    const d = i % 2 === 0 ? 18 : -18;
    const o = price - d * 0.5;
    const c = price + d * 0.5;
    bars.push({
      time: t0 + i * 5 * 60_000,
      open: o,
      high: Math.max(o, c) + 12,
      low: Math.min(o, c) - 12,
      close: c,
      volume: 1000,
    });
  }
  return bars;
}

describe('Crypto / CoinDCX Tab — Real-Time Trend-Follow & Indicators', () => {
  it('computes STRONG BULLISH and STRONG BEARISH trendFollow checklists with live indicator metrics', () => {
    const bullBars = makeTrendCandles({ dir: 1, count: 120, startPrice: 88000 });
    const bullStrat = evaluateStrategies(bullBars, { market: 'CRYPTO', symbol: 'BTC', side: 'LONG' });
    const bullTf = computeCryptoTrendFollow({
      symbol: 'BTC',
      contextTf: '5m',
      triggerTf: '5m',
      ctxCandles: bullBars,
      trigCandles: bullBars,
      strategyConsensus: bullStrat,
      perpIntel: {
        ok: true,
        oiChangePct24h: 4.5,
        change24hPct: 3.2,
        takerRatio24h: 1.15,
        topLongShortRatio: 1.4,
        fundingBps8h: 1.2,
      },
    });
    expect(bullTf.available).toBe(true);
    expect(bullTf.dir).toBe(1);
    expect(bullTf.verdict).toMatch(/BULLISH/);
    expect(bullTf.isChop).toBe(false);
    expect(bullTf.bullishPct).toBeGreaterThan(bullTf.bearishPct);
    expect(bullTf.levels?.stTrigDir).toBe(1);
    expect(bullTf.levels?.stCtxDir).toBe(1); // 15m* resampled anchor
    expect(bullTf.indicatorChecklist.length).toBeGreaterThanOrEqual(8);

    const bearBars = makeTrendCandles({ dir: -1, count: 120, startPrice: 96000 });
    const bearStrat = evaluateStrategies(bearBars, { market: 'CRYPTO', symbol: 'SOL', side: 'SHORT' });
    const bearTf = computeCryptoTrendFollow({
      symbol: 'SOL',
      contextTf: '15m',
      triggerTf: '5m',
      ctxCandles: bearBars,
      trigCandles: bearBars,
      strategyConsensus: bearStrat,
    });
    expect(bearTf.available).toBe(true);
    expect(bearTf.dir).toBe(-1);
    expect(bearTf.verdict).toMatch(/BEARISH/);
    expect(bearTf.bearishPct).toBeGreaterThan(bearTf.bullishPct);
    expect(bearTf.levels?.stTrigDir).toBe(-1);
  });

  it('detects SIDEWAYS CHOP regime and caps fuseDualTf superScore <= 74', () => {
    const chopBars = makeChopCandles({ count: 100, price: 90000 });
    const chopTf = computeCryptoTrendFollow({
      symbol: 'ETH',
      contextTf: '5m',
      triggerTf: '5m',
      ctxCandles: chopBars,
      trigCandles: chopBars,
    });
    expect(chopTf.available).toBe(true);
    expect(chopTf.isChop).toBe(true);
    expect(chopTf.dir).toBe(0);
    expect(chopTf.regimeLabel).toContain('CHOP');

    const fused = fuseDualTf({
      symbol: 'ETH',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      plan: {
        ok: true,
        side: 'LONG',
        grade: 'A',
        confidence: 88,
        triggerFired: true,
        counterTrend: false,
        tfFit: { verdict: 'GOOD' },
        context: { dir: 1, score: 88 },
        trigger: { dir: 1, score: 86 },
        worldIndicators: { aligned8Count: 6, alignedCount: 6 },
      },
      trendFollow: chopTf,
    });
    expect(fused.superScore).toBeLessThanOrEqual(74);
    expect(fused.gates.some((g: string) => g.includes('Sideways Chop'))).toBe(true);
    expect(fused.trendFollow?.isChop).toBe(true);
  });

  it('aggregates buildCryptoMarketPulse across BTC/ETH/SOL/XAU/XAG anchors and majorChop alert', () => {
    const bullTf = computeCryptoTrendFollow({
      symbol: 'BTC',
      trigCandles: makeTrendCandles({ dir: 1 }),
    });
    const bearTf = computeCryptoTrendFollow({
      symbol: 'SOL',
      trigCandles: makeTrendCandles({ dir: -1, startPrice: 22000 }),
    });
    const chopTf = computeCryptoTrendFollow({
      symbol: 'ETH',
      trigCandles: makeChopCandles(),
    });
    const pulse = buildCryptoMarketPulse(
      [
        { symbol: 'BTC', side: 'LONG', ltp: 95000, quoteCcy: 'USDT', superScore: 84, trendFollow: bullTf },
        { symbol: 'ETH', side: null, ltp: 3100, quoteCcy: 'USDT', superScore: 60, trendFollow: chopTf },
        { symbol: 'SOL', side: 'SHORT', ltp: 180, quoteCcy: 'USDT', superScore: 81, trendFollow: bearTf },
      ],
      [{ symbol: 'XAU', side: 'LONG', ltp: 2700, quoteCcy: 'USDT', superScore: 82, trendFollow: bullTf }],
      [],
    );
    expect(pulse.anchors.length).toBe(4);
    expect(pulse.totalScanned).toBe(4);
    expect(pulse.bullCount).toBe(2);
    expect(pulse.bearCount).toBe(1);
    expect(pulse.chopCount).toBe(1);
    expect(pulse.majorChop).toBe(false);
  });

  it('merges BTC/ETH/XAU/XAG dedicated strategies with 25-strategy playbook & computes accurate ETH VWAP', () => {
    const ethBars = makeTrendCandles({ dir: 1, count: 80, startPrice: 3000 });
    const vwapFn = ETH_STRATEGIES.find(s => s.id === 'eth_vwap_rsi_div')!.fn;
    const vwapVote = vwapFn(ethBars);
    expect(vwapVote).toBeTruthy();
    const lastPx = ethBars[ethBars.length - 1].close;
    // Previously mixed full-slice numerator with slice(-20) denominator (~4x price)
    expect(vwapVote!.meta.vwap).toBeGreaterThan(2900);
    expect(vwapVote!.meta.vwap).toBeLessThanOrEqual(lastPx * 1.1);

    const btcRibbonFn = BTC_STRATEGIES.find(s => s.id === 'btc_ema_ribbon_rsi')!.fn;
    expect(btcRibbonFn(makeTrendCandles({ dir: -1, count: 80, startPrice: 95000 }))).toBeTruthy();

    const cons = evaluateStrategies(ethBars, { symbol: 'BTC', market: 'CRYPTO', side: 'LONG' });
    expect(cons.ok).toBe(true);
    expect(cons.totalStrategies).toBe(30); // 5 BTC-specific + 25 classic playbook
    expect(cons.readyCount).toBeGreaterThanOrEqual(25);
  });

  it('wires real-time trendFollow pulse, indicator matrix, and BULLISH/BEARISH filters in CoinDCX UI', () => {
    const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/aitrading/MTFDualBoardPanel.tsx'), 'utf8');
    const tabSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/tabs/CoinDcxTab.tsx'), 'utf8');
    expect(panelSrc).toContain('mtf-crypto-pulse');
    expect(panelSrc).toContain('REALTIME CRYPTO TREND FOLLOW PULSE');
    expect(panelSrc).toContain('r.trendFollow?.available');
    expect(panelSrc).toContain('tfConflict');
    expect(panelSrc).toContain('BULLISH');
    expect(panelSrc).toContain('BEARISH');
    expect(tabSrc).toContain('livePrices={paperLivePrices}');
  });

  it('strictly excludes US/India stocks from buildCryptoMarketPulse', () => {
    const bullTf = computeCryptoTrendFollow({ symbol: 'BTC', trigCandles: makeTrendCandles({ dir: 1 }) });
    const bearTf = computeCryptoTrendFollow({ symbol: 'NVDA', trigCandles: makeTrendCandles({ dir: -1, startPrice: 200 }) });
    const pulse = buildCryptoMarketPulse(
      [
        { symbol: 'BTC', market: 'CRYPTO', assetClass: 'CRYPTO', side: 'LONG', trendFollow: bullTf },
        { symbol: 'NVDA', market: 'GLOBALFUTURES', assetClass: 'EQUITY_SIM', side: 'SHORT', trendFollow: bearTf },
        { symbol: 'TSLA', market: 'GLOBALFUTURES', side: 'SHORT', trendFollow: bearTf },
        { symbol: 'TCS', market: 'INDIA', side: 'SHORT', trendFollow: bearTf },
      ],
      [{ symbol: 'XAU', market: 'METALS', assetClass: 'METALS', side: 'LONG', trendFollow: bullTf }],
      [{ symbol: 'AAPL', market: 'GLOBALFUTURES', side: 'SHORT', trendFollow: bearTf }],
    );
    expect(pulse.totalScanned).toBe(2); // ONLY BTC + XAU, ZERO stocks!
    expect(pulse.bullCount).toBe(2);
    expect(pulse.bearCount).toBe(0);
    expect(pulse.anchors.map(a => a.symbol)).toEqual(['BTC', 'XAU']);
  });

  it('eliminates XAG LONG FIRED vs BEARISH contradiction and blocks all Auto/Manual gates', () => {
    const bearTf = computeCryptoTrendFollow({
      symbol: 'XAG',
      trigCandles: makeTrendCandles({ dir: -1, startPrice: 36 }),
    });
    expect(bearTf.dir).toBe(-1);

    const fused = fuseDualTf({
      symbol: 'XAG',
      market: 'METALS',
      modeId: 'PRIMARY_5M',
      plan: {
        ok: true,
        side: 'LONG',
        grade: 'A',
        confidence: 88,
        triggerFired: true,
        counterTrend: false,
        tfFit: { verdict: 'GOOD' },
        context: { dir: 1, score: 86, atrPct: 0.6 },
        trigger: { dir: 1, score: 85, broke: true },
        worldIndicators: { aligned8Count: 6, alignedCount: 6 },
        plan: { entry: 33.5, stopLoss: 33.1, t1: 33.9, t2: 34.3 },
      },
      trendFollow: bearTf,
    });
    expect(fused.trendFollowConflict).toBe(true);
    expect(fused.triggerFired).toBe(false); // Never claims LONG · FIRED while Trend-Follow is BEARISH!
    expect(fused.directionVerified).toBe(false);
    expect(fused.pakkaDirectionLabel).toBe('CONFLICT-LONG');
    expect(fused.superScore).toBeLessThanOrEqual(58);
    expect(fused.autoEligible).toBe(false);
    expect(fused.autoBlockers.join(' ')).toMatch(/TREND CONFLICT/i);

    const rowFull = {
      ...fused,
      ok: true,
      ltp: 33.5,
      plan: { entry: 33.5, stopLoss: 33.1, t1: 33.9, t2: 34.3 },
      ensembleSignalAvailable: true,
    };
    const proGate = mtfProEntryGate(rowFull, { requireMainSignal: false });
    expect(proGate.ok).toBe(false);
    expect(proGate.blockers.join(' ')).toMatch(/trend-follow/i);

    const pre = preEntryRecheck({ row: rowFull, side: 'LONG', livePrice: 33.5, now: Date.now() });
    expect(pre.ok).toBe(false);
    expect(pre.blockers.join(' ')).toMatch(/trend-follow/i);

    const fid = evaluateSignalFidelity({ row: rowFull, side: 'LONG' });
    expect(fid.wouldBlock).toBe(true);

    const metalsGate = metalsEntryGate(rowFull);
    expect(metalsGate.ok).toBe(false);

    const manGate = evaluateManualEntryGates({ row: rowFull, side: 'LONG', market: 'METALS', lane: 'PAPER', entry: 33.5, stopLoss: 33.1 });
    expect(manGate.ok).toBe(false);

    const autoCands = dualAutoCandidates([rowFull], { minScore: 75 });
    expect(autoCands[0].autoPickBlockers.length).toBeGreaterThan(0);
  });

  it('blocks late/exhausted chasing moves while allowing fresh / pullback trend entries', () => {
    // Build a realistic oscillating tape that bases flat, rallies with healthy dips, then blows off >2.3 ATR above EMA21
    const t0 = Date.parse('2026-12-14T00:00:00Z');
    const bars: any[] = [];
    for (let i = 0; i < 80; i++) {
      const prevClose = i === 0 ? 100 : bars[i - 1].close;
      let delta = 0;
      if (i < 45) delta = i % 2 === 0 ? 0.08 : -0.07; // flat range
      else if (i < 70) delta = i % 3 === 0 ? -0.18 : 0.42; // orderly uptrend with pullbacks
      else delta = 1.65 + (i % 2) * 0.25; // sudden vertical blow-off away from EMA21 & VWAP
      const o = prevClose;
      const c = o + delta;
      bars.push({
        time: t0 + i * 5 * 60_000,
        open: o,
        high: Math.max(o, c) + 0.3,
        low: Math.min(o, c) - 0.3,
        close: c,
        volume: 1200 + (i % 7) * 180 + (i >= 70 ? 2200 : 0),
      });
    }
    const lateTf = computeCryptoTrendFollow({
      symbol: 'BTC',
      contextTf: '5m',
      triggerTf: '5m',
      ctxCandles: bars,
      trigCandles: bars,
    });
    expect(lateTf.available).toBe(true);
    expect(lateTf.dir).toBe(1);
    expect(lateTf.entryTiming?.isLateOrExhausted).toBe(true);
    expect(lateTf.entryTiming?.action).toBe('LATE_EXHAUSTED');
    expect(lateTf.entryTiming?.allowAutoEntry).toBe(false);

    const fusedLate = fuseDualTf({
      symbol: 'BTC',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      plan: {
        ok: true,
        side: 'LONG',
        grade: 'A',
        confidence: 88,
        triggerFired: true,
        counterTrend: false,
        tfFit: { verdict: 'GOOD' },
        context: { dir: 1, score: 86, atrPct: 0.7 },
        trigger: { dir: 1, score: 84, broke: true },
        worldIndicators: { aligned8Count: 6, alignedCount: 6 },
        plan: { entry: bars[79].close, stopLoss: bars[79].close - 1.5, t1: bars[79].close + 2, t2: bars[79].close + 4 },
      },
      trendFollow: lateTf,
    });
    expect(fusedLate.superScore).toBeLessThanOrEqual(72);
    expect(fusedLate.triggerFired).toBe(false);
    expect(fusedLate.autoEligible).toBe(false);
    expect(fusedLate.autoBlockers.join(' ')).toMatch(/LATE ENTRY BLOCKED/i);

    const latePre = preEntryRecheck({
      row: { ...fusedLate, ok: true, plan: { entry: bars[79].close, stopLoss: bars[79].close - 1.5, t1: bars[79].close + 2, t2: bars[79].close + 4 } },
      side: 'LONG',
      livePrice: bars[79].close,
      now: Date.now(),
    });
    expect(latePre.ok).toBe(false);
    expect(latePre.blockers.join(' ')).toMatch(/late\/exhausted/i);

    // Fresh breakout right after a flat base -> ENTER_NOW / allowAutoEntry: true
    const freshBars: any[] = [];
    for (let i = 0; i < 65; i++) {
      const prevClose = i === 0 ? 100 : freshBars[i - 1].close;
      const delta = i < 61 ? (i % 2 === 0 ? 0.12 : -0.11) : (i === 62 ? -0.05 : 0.75);
      const o = prevClose;
      const c = o + delta;
      freshBars.push({
        time: t0 + i * 5 * 60_000,
        open: o,
        high: Math.max(o, c) + 0.18,
        low: Math.min(o, c) - 0.18,
        close: c,
        volume: 1000 + (i % 5) * 140 + (i >= 61 ? 900 : 0),
      });
    }
    const freshTf = computeCryptoTrendFollow({
      symbol: 'SOL',
      contextTf: '5m',
      triggerTf: '5m',
      ctxCandles: freshBars,
      trigCandles: freshBars,
    });
    expect(freshTf.available).toBe(true);
    expect(freshTf.dir).toBe(1);
    expect(freshTf.entryTiming?.isLateOrExhausted).toBe(false);
    expect(freshTf.entryTiming?.allowAutoEntry).toBe(true);
    expect(['ENTER_NOW', 'PULLBACK_READY']).toContain(freshTf.entryTiming?.action);
  });
});
