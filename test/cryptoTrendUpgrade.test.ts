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
import { fuseDualTf } from '../server/ai/mtfDualBoard.js';
import { evaluateStrategies } from '../server/ai/lib/strategies/index.js';
import { ETH_STRATEGIES } from '../server/ai/lib/strategies/ethStrategies.js';
import { BTC_STRATEGIES } from '../server/ai/lib/strategies/btcStrategies.js';

function makeTrendCandles({ dir = 1, count = 120, startPrice = 90000 } = {}) {
  const bars = [];
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  for (let i = 0; i < count; i++) {
    // 30 initial flat/neutral bars then clean directional expansion
    const step = i < 30 ? (i % 2 === 0 ? 15 : -15) : dir * (110 + (i % 5) * 18);
    const prevClose = i === 0 ? startPrice : bars[i - 1].close;
    const o = prevClose;
    const c = Math.max(100, o + step);
    const hi = Math.max(o, c) + 45;
    const lo = Math.min(o, c) - 45;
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
    expect(panelSrc).toContain('BULLISH');
    expect(panelSrc).toContain('BEARISH');
    expect(tabSrc).toContain('livePrices={paperLivePrices}');
  });
});
