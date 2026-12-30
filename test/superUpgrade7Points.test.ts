// ============================================================
// test/superUpgrade7Points.test.ts — Verification Suite for all
// 7 NSE F&O & CoinDCX MTF Pro Upgrades:
//   1. NSE F&O Live & Paper Open Option Angel WS Tick Enrichment
//   2. NSE F&O Ultrafast NIFTY/SENSEX Spot & 100ms Stream
//   3. NSE F&O Strong/Elite Sound Chime Helper & Header Wiring
//   4. CoinDCX Virtual Paper Wallet INR + Manual Deploy %
//   5. CoinDCX Explicit Universe Mode (CORE_4 vs ALL_CRYPTO) Live+Paper
//   6. SuperSizingAgent Allocation / Risk / Reward / Safe Leverage
//   7. Crypto Trend-Follow Pulse ↔ MTF Signal Board Exact Sync
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'algo-7pt-'));
process.env.SMARTAI_DATA_DIR = TMP;
process.env.MTF_AUTO_DATA_DIR = TMP;
process.env.NSE_FNO_SCRATCH = TMP;

import {
  __setAngelForTests,
  __setAngelScripsForTests,
  __injectAngelTickForTests,
  __resetAngelForTests,
} from '../server/ai/angelOne.js';
import {
  nseFnoStatus,
  __resetNseFnoEngineForTests,
} from '../server/ai/nseFnoEngine.js';
import {
  openPaperTrade,
  injectOptionPaperQuotes,
  closePaperTrade,
  getPaperSummary,
} from '../server/intraday/paperTrading.js';
import { computeSuperSizingPlan } from '../server/ai/superSizingAgent.js';
import { computeSuperSizingPreview } from '../src/utils/superSizingPreview';
import { playStrongSignalChime } from '../src/utils/soundAlert';
import { computeCryptoTrendFollow, buildCryptoMarketPulse } from '../server/ai/cryptoTrendEngine.js';
import {
  CORE_4_UNIVERSE,
  getVirtualPaperWalletSnapshot,
  loadMtfAutoConfig,
  mtfAutoStatus,
  mtfAutoTick,
  updateMtfAutoConfig,
  __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';

function makeCandles(dir = 1, count = 110, start = 50000) {
  const out = [];
  let px = start;
  const t0 = Date.parse('2026-12-16T00:00:00Z');
  for (let i = 0; i < count; i++) {
    const step = dir * (start * 0.0012);
    const o = px;
    const c = Math.max(0.01, o + step);
    out.push({
      time: t0 + i * 5 * 60_000,
      open: o,
      high: Math.max(o, c) + start * 0.0005,
      low: Math.min(o, c) - start * 0.0005,
      close: c,
      volume: 1200 + i * 10,
    });
    px = c;
  }
  return out;
}

function mkCandidate(symbol: string, over: Record<string, any> = {}) {
  const isMetal = symbol === 'XAU' || symbol === 'XAG';
  const entry = symbol === 'BTC' ? 90000 : symbol === 'ETH' ? 3100 : symbol === 'XAU' ? 2700 : symbol === 'XAG' ? 32 : 140;
  const sl = +(entry * 0.975).toFixed(4);
  const t1 = +(entry + entry * 0.025 * 1.5).toFixed(4);
  const t2 = +(entry + entry * 0.025 * 3.0).toFixed(4);
  return {
    ok: true,
    symbol,
    market: isMetal ? 'METALS' : 'CRYPTO',
    mode: 'INTRADAY',
    label: '15m -> 5m',
    holdMin: 45,
    ltp: entry,
    superScore: 86,
    tier: 'ELITE',
    side: 'LONG',
    dir: 1,
    grade: 'A',
    directionVerified: true,
    directionVerdict: 'VERIFIED',
    triggerFired: true,
    dualAligned: true,
    counterTrend: false,
    tfFit: 'GOOD',
    ensembleSignalAvailable: true,
    autoEligible: true,
    autoBlockers: [],
    plan: { entry, stopLoss: sl, t1, t2 },
    context: { atrPct: 1.1, volClass: 'NORMAL', dir: 1 },
    worldIndicators: { aligned8Count: 7, alignedCount: 7 },
    drivers: ['aligned 7/8'],
    ...over,
  };
}

function mkFakePaper() {
  const opened: any[] = [];
  const openList: any[] = [];
  const paper = {
    openPaperTrade: vi.fn((input: any) => {
      opened.push(input);
      const t = { id: 1000 + opened.length, ...input, status: 'OPEN', remainingQty: input.qty, realizedPnl: 0, t1Hit: false, parts: [] };
      openList.push(t);
      return { ok: true, trade: t };
    }),
    closePaperTrade: vi.fn(() => ({ ok: true })),
    voidPaperTrade: vi.fn((id: any) => {
      const idx = openList.findIndex(x => x.id === id);
      if (idx >= 0) openList.splice(idx, 1);
      return { ok: true, voided: true };
    }),
    bookPaperT1Partial: vi.fn(() => ({ ok: true })),
    updatePaperTradeT1ClosePct: vi.fn(() => ({ ok: true })),
    updatePaperTradeStopLoss: vi.fn(() => ({ ok: true })),
    updatePaperTradeTarget2: vi.fn(() => ({ ok: true })),
    getPaperSummary: vi.fn(() => ({ open: openList, closedToday: [] })),
  };
  return { paper, opened, openList };
}

describe('7-Point Upgrade Verification Suite', () => {
  beforeEach(() => {
    __resetAngelForTests();
    __resetNseFnoEngineForTests();
    __resetMtfAutoForTests();
    for (const t of [...(getPaperSummary()?.open || [])]) {
      closePaperTrade(t.id, { [t.symbol]: { price: t.entry } }, 'test-cleanup');
    }
  });

  afterEach(() => {
    __resetAngelForTests();
    __resetMtfAutoForTests();
  });

  it('1 & 2) Enriches Paper Weekly F&O open trades + injects live Angel WS quotes + NIFTY/SENSEX spot ticks', async () => {
    __setAngelForTests();
    __setAngelScripsForTests([
      {
        underlying: 'NIFTY',
        expiry: '2026-12-22',
        strike: 24500,
        optType: 'CE',
        tradingSymbol: 'NIFTY22DEC24500CE',
        token: '48201',
        exchange: 'NFO',
        exchangeType: 2,
        lotSize: 75,
      },
    ]);

    const res = openPaperTrade({
      symbol: 'NIFTY24500CE',
      direction: 'LONG',
      entry: 140,
      qty: 2,
      stopLoss: 112,
      target1: 168,
      target2: 196,
      market: 'INDIA',
      assetKind: 'OPTION',
      underlying: 'NIFTY',
      strike: 24500,
      optType: 'CE',
      expiry: '2026-12-22',
      iv: 14.5,
      lotSize: 75,
      tradingSymbol: 'NIFTY22DEC24500CE',
      label: 'NIFTY 24500 CE',
    });
    expect(res.ok).toBe(true);

    // Inject live Angel WS tick for the open option contract AND NIFTY/SENSEX spots
    __injectAngelTickForTests({ key: 'NIFTY', exchangeType: 1, token: '99926000', ltp: 24568.4, prev: 24420, kind: 'INDEX' });
    __injectAngelTickForTests({ key: 'SENSEX', exchangeType: 3, token: '99919000', ltp: 81210.25, prev: 80800, kind: 'INDEX' });
    __injectAngelTickForTests({
      key: 'OPT:NIFTY22DEC24500CE',
      exchangeType: 2,
      token: '48201',
      ltp: 162.5,
      kind: 'OPTIDX',
      tradingSymbol: 'NIFTY22DEC24500CE',
      underlying: 'NIFTY',
      strike: 24500,
      optType: 'CE',
      expiry: '2026-12-22',
    });

    // Paper re-pricing must pick up Angel WS tick BEFORE REST chain/BS
    const quotes: Record<string, any> = {};
    await injectOptionPaperQuotes(quotes, null, null);
    expect(quotes.NIFTY24500CE?.price).toBe(162.5);
    expect(quotes.NIFTY24500CE?.src).toBe('angel-ws');

    // Status payload must enrich paperOpen + return spotTicks + 100ms stream in engine source
    const st = await nseFnoStatus();
    expect(st.paperOpen).toHaveLength(1);
    expect(st.paperOpen[0].tickSource).toBe('angel-ws');
    expect(st.paperOpen[0].lastPrice).toBe(162.5);
    expect(st.paperOpen[0].unrealizedPnl).toBe(3375); // (162.5 - 140) * 2 * 75
    expect(st.spotTicks.NIFTY?.ltp).toBe(24568.4);
    expect(st.spotTicks.SENSEX?.ltp).toBe(81210.25);

    const engSrc = fs.readFileSync(path.join(process.cwd(), 'server/ai/nseFnoEngine.js'), 'utf8');
    expect(engSrc).toContain('100 - elapsed');
    expect(engSrc).toContain('refreshAngelSpotTicksIfIdle');
  });

  it('3) Safe sound alert helper & NseFnoTab STRONG/ELITE beep + 100ms UI wiring', () => {
    // Safe non-throwing return in Node/Vitest without AudioContext
    expect(playStrongSignalChime('ELITE')).toBe(false);
    const fnoTab = fs.readFileSync(path.join(process.cwd(), 'src/components/tabs/NseFnoTab.tsx'), 'utf8');
    expect(fnoTab).toContain('playStrongSignalChime');
    expect(fnoTab).toContain('Signal Beep ON');
    expect(fnoTab).toContain('tradingSymbol: tradingSymbol || null');
    expect(fnoTab).toContain('100ms LIVE STREAM');
  });

  it('4) Virtual Paper Wallet INR & manual Deploy % govern Auto Paper strictly without live equity leak', async () => {
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'paper',
        paperWalletAmountINR: 8000,
        walletAmountINR: 8000,
        walletDeployPct: 25,
        superSizingEnabled: true,
        desks: { india: false, crypto: true },
        paperLiveParity: false,
        mcOddsGate: 'off',
        breakoutConfirmGate: 'off',
        lateWaveGate: 'off',
        entryQualityConsensus: 'single',
        regimeFilter: 'off',
      },
    });
    const h = mkFakePaper();
    // Pass conflicting live coinDCX walletEquityINR = 95000 — Paper MUST STILL stay on Virtual ₹8000!
    const tick = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [mkCandidate('BTC')] } },
      paper: h.paper,
      usdtQuotes: new Map([['BTC', 90000]]),
      fx: 106,
      walletEquityINR: 95000,
    });
    expect(tick.opened).toHaveLength(1);
    const opened = tick.opened[0];
    expect(opened.executionMode).toBe('PAPER');
    expect(opened.walletINR).toBe(8000);
    // SuperSizingAgent must respect user's 25% cap on ₹8,000 (<= ₹2,000 margin)
    expect(opened.walletDeployPct).toBeLessThanOrEqual(25);
    expect(opened.deployedWalletINR).toBeLessThanOrEqual(2000);
    expect(opened.superSizing?.agentName).toBe('SuperSizingAgent');

    const snap = getVirtualPaperWalletSnapshot(loadMtfAutoConfig());
    expect(snap.configuredINR).toBe(8000);
    expect(snap.lockedMarginINR).toBeCloseTo(opened.deployedWalletINR, 1);
    expect(snap.availableINR).toBeCloseTo(8000 - opened.deployedWalletINR, 1);

    // Status exposes virtual paper wallet even when caller passes live walletINR
    const st = mtfAutoStatus({}, { walletINR: 95000 });
    expect(st.effectiveWalletINR).toBe(8000);
    expect(st.paperWallet.configuredINR).toBe(8000);
  });

  it('5) Explicit Universe Toggle: CORE_4 strictly trades BTC/ETH/XAU/XAG, ALL_CRYPTO includes top alts', async () => {
    expect(CORE_4_UNIVERSE).toEqual(['BTC', 'ETH', 'XAU', 'XAG']);

    // Switch to CORE_4 ONLY -> SOL signal must be rejected, BTC signal accepted
    updateMtfAutoConfig({
      enabled: true,
      executionMode: 'paper',
      cryptoUniverseMode: 'CORE_4',
      superSizingEnabled: true,
      paperWalletAmountINR: 10000,
      desks: { india: false, crypto: true },
      paperLiveParity: false,
      mcOddsGate: 'off',
      breakoutConfirmGate: 'off',
      lateWaveGate: 'off',
      entryQualityConsensus: 'single',
      regimeFilter: 'off',
    });
    const hCoreOnly = mkFakePaper();
    const resSolOnly = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [mkCandidate('SOL')] } },
      paper: hCoreOnly.paper,
      usdtQuotes: new Map([['SOL', 140]]),
      fx: 106,
    });
    expect(resSolOnly.opened).toHaveLength(0);
    expect(resSolOnly.skipped.join(' ')).toMatch(/Core-4/i);

    // Now switch to ALL_CRYPTO -> SOL + Core-4 both trade cleanly
    updateMtfAutoConfig({ cryptoUniverseMode: 'ALL_CRYPTO' });
    const hAll = mkFakePaper();
    const resAll = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [mkCandidate('SOL')] } },
      paper: hAll.paper,
      usdtQuotes: new Map([['SOL', 140]]),
      fx: 106,
    });
    expect(resAll.opened).toHaveLength(1);
    expect(resAll.opened[0].symbol).toBe('SOL');
  });

  it('6) Dedicated SuperSizingAgent adapts allocation, risk, targets R:R & liq-safe leverage (server & UI parity)', () => {
    const eliteLowVol = computeSuperSizingPlan({
      signal: mkCandidate('XAU', {
        tier: 'ELITE',
        superScore: 91,
        context: { atrPct: 0.65, volClass: 'LOW' },
        plan: { entry: 2700, stopLoss: 2632.5, t1: 2797.5, t2: 2902.5 },
      }),
      wallet: { mode: 'live', totalWalletINR: 20000, availableWalletINR: 20000, fxRate: 106, consecutiveLosses: 0 },
      caps: { userMaxDeployPct: 50, maxRiskPerTradePct: 2.0 },
    });
    const shakyHighVolLossStreak = computeSuperSizingPlan({
      signal: mkCandidate('SOL', {
        tier: 'ACTION',
        superScore: 76,
        context: { atrPct: 4.1, volClass: 'EXTREME' },
        plan: { entry: 140, stopLoss: 136.5, t1: 146, t2: 150 }, // 3.57% SL
      }),
      wallet: { mode: 'paper', totalWalletINR: 20000, availableWalletINR: 20000, fxRate: 106, consecutiveLosses: 2 },
      caps: { userMaxDeployPct: 50, maxRiskPerTradePct: 2.0 },
    });

    expect(eliteLowVol.walletDeployPct).toBeLessThanOrEqual(50);
    expect(eliteLowVol.walletDeployPct).toBeGreaterThan(shakyHighVolLossStreak.walletDeployPct);
    expect(eliteLowVol.riskPct).toBeGreaterThan(shakyHighVolLossStreak.riskPct);
    expect(eliteLowVol.rrT2).toBeGreaterThanOrEqual(2.5);
    expect(shakyHighVolLossStreak.liqBufferMult).toBeGreaterThanOrEqual(2.2);
    expect(shakyHighVolLossStreak.leverage).toBeLessThanOrEqual(Math.floor(100 / (3.57 * 2.2)));

    // Client preview mirrors ELITE scaling inside deploy% ceiling
    const preview = computeSuperSizingPreview(mkCandidate('BTC') as any, {
      totalWalletINR: 10000,
      userMaxDeployPct: 40,
    });
    expect(preview.walletDeployPct).toBeLessThanOrEqual(40);
    expect(preview.marginINR).toBeLessThanOrEqual(4000);
    expect(preview.liqBufferMult).toBeGreaterThanOrEqual(2.2);
  });

  it('7) Synchronizes REALTIME CRYPTO TREND FOLLOW PULSE with MTF Strong Signal Board (eliminating contradictions)', () => {
    const bullTf = computeCryptoTrendFollow({ symbol: 'BTC', trigCandles: makeCandles(1, 110, 88000) });
    const bearTf = computeCryptoTrendFollow({ symbol: 'XAG', trigCandles: makeCandles(-1, 110, 36) });

    // Simulate stale raw row saying LONG while fused trimmed row detected trendFollowConflict (XAG LONG vs BEARISH)
    const pulse = buildCryptoMarketPulse(
      [
        {
          symbol: 'BTCUSDT',
          side: 'LONG',
          ltp: 92000,
          quoteCcy: 'USDT',
          superScore: 86,
          trendFollow: bullTf,
          finalVerdict: { decision: 'ENTER' },
        },
        {
          symbol: 'XAG',
          side: 'LONG',
          ltp: 32,
          quoteCcy: 'USDT',
          superScore: 55,
          trendFollow: bearTf,
          trendFollowConflict: true,
          finalVerdict: { decision: 'HOLD' },
        },
      ],
      [],
      [
        { symbol: 'XAG', side: 'LONG', trendFollow: bullTf }, // raw un-updated row MUST NOT override trimmed!
      ],
    );

    const btcAnchor = pulse.anchors.find(a => a.symbol === 'BTC');
    const xagAnchor = pulse.anchors.find(a => a.symbol === 'XAG');
    expect(btcAnchor?.side).toBe('LONG');
    expect(btcAnchor?.dir).toBe(1);
    expect(btcAnchor?.syncStatus).toBe('SYNCED');

    // Conflicting XAG row MUST NEVER report misleading BEARISH/BULLISH while board says LONG — must report CONFLICT · WAIT!
    expect(xagAnchor?.conflict).toBe(true);
    expect(xagAnchor?.syncStatus).toBe('CONFLICT');
    expect(xagAnchor?.side).toBeNull();
    expect(xagAnchor?.dir).toBe(0);
    expect(xagAnchor?.verdict).toMatch(/CONFLICT/i);
    expect(pulse.conflictCount).toBe(1);
    expect(pulse.bearCount).toBe(0);
    expect(pulse.bullCount).toBe(1);

    const mtfPanel = fs.readFileSync(path.join(process.cwd(), 'src/components/aitrading/MTFDualBoardPanel.tsx'), 'utf8');
    expect(mtfPanel).toContain('mtf-coindcx-wallet-universe-bar');
    expect(mtfPanel).toContain('mtf-universe-core4-btn');
    expect(mtfPanel).toContain('mtf-universe-all-btn');
    expect(mtfPanel).toContain('mtf-super-sizing-toggle');
  });
});
