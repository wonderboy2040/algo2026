// ============================================================
// test/paperDeskCryptoInrAndRtV21560.test.ts — v21.56.x Upgrade Verification
// ------------------------------------------------------------
// Verifies the 4 user-requested upgrades:
//   1. Paper Desk CRYPTO displays ACTUAL CoinDCX exchange prices (e.g.
//      B-EIGEN_USDT 0.06491 / 0.06485) for Entry & realtime LTP without
//      multiplying Entry/LTP by 106, while converting realtime P&L to ₹ @ 106.
//   2. Auto & Board Paper trade qty sizing computes Paper Wallet INR × Leverage
//      (10x, 20x, 25x, 50x) ÷ 106 ÷ entry.
//   3. LuxAlgo Quant & MCP Lab signals boost clean aligned STRONG setups and
//      guard against stretched traps / squeeze chop in fuseDualTf & board meta.
//   4. 100% close at TP1 (`closeAtTp1: true`) across BOTH Auto/Board Paper &
//      CoinDCX Live execution paths (mtfAutoTick, superAgent, evaluatePaper,
//      futures native TPSL arming).
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-desk-tp1-v21560-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;
process.env.PAPER_DATA_FILE = path.join(TMP_DATA, 'paper-trades.json');

import {
  loadMtfAutoConfig, mtfAutoTick, mtfAutoSuperAgentManage,
  mtfAutoStatus, __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';
import {
  openPaperTrade, evaluatePaper, bookPaperT1Partial,
  getPaperSummary, _resetForTests as _resetPaper,
} from '../server/intraday/paperTrading.js';
import { fuseDualTf } from '../server/ai/mtfDualBoard.js';

const ROOT = path.resolve(__dirname, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function mkBoardRow(sym: string, over: Record<string, any> = {}) {
  return {
    ok: true, symbol: sym, market: sym === 'XAU' || sym === 'XAG' ? 'METALS' : 'CRYPTO',
    mode: 'INTRADAY', label: '15m -> 5m', holdMin: 45,
    superScore: 86, tier: 'ELITE', side: 'LONG', dir: 1, grade: 'A',
    directionVerified: true, directionVerdict: 'VERIFIED',
    triggerFired: true, dualAligned: true, counterTrend: false, tfFit: 'GOOD',
    autoEligible: true, autoBlockers: [],
    plan: { entry: 0.06491, stopLoss: 0.0633, t1: 0.06580, t2: 0.06680 },
    context: { atrPct: 1.0, dir: 1 },
    drivers: ['lux-aligned'],
    ...over,
  };
}

function fakePaperHarness() {
  const calls = { opened: [] as any[], closed: [] as any[], booked: [] as any[] };
  const paper = {
    open: [] as any[],
    openPaperTrade: vi.fn((input: any) => {
      calls.opened.push(input);
      const t = { id: 900 + calls.opened.length, ...input, status: 'OPEN', remainingQty: input.qty, realizedPnl: 0, t1Hit: false, parts: [] };
      paper.open.push(t);
      return { ok: true, trade: t };
    }),
    closePaperTrade: vi.fn((id: any, _q: any, reason: string) => {
      calls.closed.push({ id, reason });
      paper.open = paper.open.filter(t => t.id !== id);
      return { ok: true, trade: { id, realizedPnl: 4.5, netPnl: 4.1 } };
    }),
    bookPaperT1Partial: vi.fn((id: any, px: number) => {
      calls.booked.push({ id, px });
      return { ok: true, closed: true, trade: { id, realizedPnl: 4.5 } };
    }),
    voidPaperTrade: vi.fn((id: any) => {
      paper.open = paper.open.filter(t => t.id !== id);
      return { ok: true, voided: true };
    }),
    updatePaperTradeT1ClosePct: vi.fn(() => ({ ok: true })),
    updatePaperTradeStopLoss: vi.fn(() => ({ ok: true })),
    updatePaperTradeTarget2: vi.fn(() => ({ ok: true })),
    getPaperSummary: vi.fn(() => ({ open: paper.open, closedToday: [] })),
  };
  return { paper, calls };
}

describe('v21.56.x 1) Paper Desk CRYPTO native prices + ₹106 P&L + Wallet Margin × Leverage UI', () => {
  it('PaperTradePanel keeps actual market price (no fx mult on Entry/LTP/Exit) and converts P&L @ 106', () => {
    const uiSrc = readSrc('src/components/intraday/PaperTradePanel.tsx');
    expect(uiSrc).not.toContain("if (desk === 'CRYPTO' && isUsdTrade(t)) {\n    return fmtInrMag(v * effFxFor");
    expect(uiSrc).toContain('return px(v, t);');
    expect(uiSrc).toContain('COINDCX_FX_DEFAULT = 106');
    expect(uiSrc).toContain('toInr(nativePnl, t, usdInr, coindcxFx)');
    expect(uiSrc).toContain('× ${lev}x');
  });
});

describe('v21.56.x 2) Auto Paper Wallet INR × Leverage (10x/20x/25x/50x) Qty Sizing', () => {
  beforeEach(() => __resetMtfAutoForTests());
  afterEach(() => __resetMtfAutoForTests());

  it('defaults closeAtTp1=true and paperWalletLeverageSizing=true', () => {
    const cfg = loadMtfAutoConfig();
    expect(cfg.closeAtTp1).toBe(true);
    expect(cfg.paperWalletLeverageSizing).toBe(true);
    expect(cfg.inrPerUsdt).toBe(106);
  });

  it('sizes EIGEN @ 10x (<₹10k wallet ₹5,000), BTC @ 20x, XAG @ 25x, XAU @ 50x via wallet × lev ÷ 106 ÷ entry', async () => {
    // ₹5,000 wallet @ 10x on EIGENUSDT (entry $0.06491, fx ₹106) -> buyingPower 50000 INR = 471.698113 USDT -> qty ≈ 7266.9559
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'paper', walletAmountINR: 5000, walletDeployPct: 100,
        inrPerUsdt: 106, belowTenKLeverage: 10, desks: { india: false, crypto: true },
        paperLiveParity: false, mcOddsGate: 'off', breakoutConfirmGate: 'off', lateWaveGate: 'off',
        entryQualityConsensus: 'single', regimeFilter: 'off',
      },
    });
    const hEigen = fakePaperHarness();
    const outEigen = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [mkBoardRow('EIGENUSDT', { ltp: 0.06491 })] } },
      paper: hEigen.paper,
      usdtQuotes: new Map([['EIGEN', 0.06491]]),
      fx: 106,
      walletEquityINR: 5000,
    });
    expect(outEigen.opened).toHaveLength(1);
    const expectedEigenQty = Math.floor(((5000 / 106) * 10 / 0.06491) * 10000) / 10000;
    expect(hEigen.calls.opened[0].leverage).toBe(10);
    expect(hEigen.calls.opened[0].qty).toBeCloseTo(expectedEigenQty, 2);
    expect(hEigen.calls.opened[0].t1ClosePct).toBe(1);

    // BTC @ 20x on ₹5,000 wallet -> ₹1,00,000 buying power
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'paper', walletAmountINR: 5000, walletDeployPct: 100,
        inrPerUsdt: 106, desks: { india: false, crypto: true },
        paperLiveParity: false, mcOddsGate: 'off', breakoutConfirmGate: 'off', lateWaveGate: 'off',
        entryQualityConsensus: 'single', regimeFilter: 'off',
      },
    });
    const hBtc = fakePaperHarness();
    const btcRow = mkBoardRow('BTCUSDT', {
      ltp: 100000,
      plan: { entry: 100000, stopLoss: 97500, t1: 101500, t2: 103000 },
    });
    const outBtc = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [btcRow] } },
      paper: hBtc.paper,
      usdtQuotes: new Map([['BTC', 100000]]),
      fx: 106,
      walletEquityINR: 5000,
    });
    expect(outBtc.opened).toHaveLength(1);
    expect(hBtc.calls.opened[0].leverage).toBe(20);
    const expectedBtcQty = Math.floor(((5000 / 106) * 20 / 100000) * 10000) / 10000;
    expect(hBtc.calls.opened[0].qty).toBeCloseTo(expectedBtcQty, 4);

    // XAU @ 50x + XAG @ 25x (with walletDeployPct=100, metalsWalletDeployPct=45 -> ₹2,250 margin each)
    __resetMtfAutoForTests({
      config: {
        enabled: true, executionMode: 'paper', walletAmountINR: 5000, walletDeployPct: 100,
        metalsOnly: true, metalsMaxConcurrent: 2, metalsWalletDeployPct: 45,
        inrPerUsdt: 106, desks: { india: false, crypto: true },
        paperLiveParity: false, mcOddsGate: 'off', breakoutConfirmGate: 'off', lateWaveGate: 'off',
        entryQualityConsensus: 'single', regimeFilter: 'off',
      },
    });
    const hMet = fakePaperHarness();
    const xauRow = mkBoardRow('XAU', {
      market: 'METALS', ltp: 2700,
      plan: { entry: 2700, stopLoss: 2632.5, t1: 2740, t2: 2780 },
    });
    const xagRow = mkBoardRow('XAG', {
      market: 'METALS', ltp: 32,
      plan: { entry: 32, stopLoss: 31.2, t1: 32.6, t2: 33.2 },
    });
    const outMet = await mtfAutoTick({
      boards: { CRYPTO: { ok: true, rows: [], metalsRowsAll: [xauRow, xagRow] } },
      paper: hMet.paper,
      usdtQuotes: new Map([['XAU', 2700], ['XAG', 32]]),
      fx: 106,
      walletEquityINR: 5000,
    });
    expect(outMet.opened).toHaveLength(2);
    const xauCall = hMet.calls.opened.find(c => c.symbol === 'XAU');
    const xagCall = hMet.calls.opened.find(c => c.symbol === 'XAG');
    expect(xauCall.leverage).toBe(50);
    expect(xagCall.leverage).toBe(25);
    expect(xauCall.qty).toBeGreaterThan(0.03);
    expect(xagCall.qty).toBeGreaterThan(1.4);
  });
});

describe('v21.56.x 3) LuxAlgo Quant & MCP Lab Confluence in MTF Board', () => {
  it('boosts aligned Structure + OTE + Session Sweep + Positive Edge and exposes luxSummary', () => {
    const f = fuseDualTf({
      symbol: 'BTC',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      boardSig: { side: 'LONG', aiScore: 80, grade: 'STRONG', confidence: 78 },
      plan: {
        ok: true, side: 'LONG', bias: 'BULLISH', triggerFired: true, dualAligned: true,
        grade: 'A', tfFit: { verdict: 'GOOD' },
        context: { dir: 1, trend: 'UP', score: 80, adx: 32, rsi: 60 },
        trigger: { dir: 1, score: 78, broke: true },
        plan: { entry: 100, stopLoss: 97.5, t1: 102, t2: 104, confidence: 80, netRR: { t1: 1.8, t2: 3.6 } },
        costs: { costR: 0.1 },
      },
      luxQuant: {
        available: true,
        structure: { mtfAligned: true, swingDir: 1, inOte: true, eqPct: 40, zone: 'DISCOUNT', obBull: true, fvgBull: true, event: 'BOS_BULL' },
        channel: { available: true, r2Trend: 0.72, zScore: 0.8, isStretched: false, squeezeOn: false, squeezeFired: true },
        session: { sweepSide: 'BULL', sweepEvent: 'ORB15_BULL_BREAK' },
        edge: { n: 28, wins: 20, winRatePct: 71, wilsonHighPct: 84, verdict: 'POSITIVE_EDGE' },
      },
    });
    expect(f.luxSummary).toBeTruthy();
    expect(f.luxSummary.scoreAdj).toBeGreaterThan(0);
    expect(f.luxSummary.scoreAdj).toBeLessThanOrEqual(7);
    expect(f.superScore).toBeGreaterThanOrEqual(80);
    expect(f.drivers.some((d: string) => /LuxAlgo/i.test(d))).toBe(true);
  });

  it('penalizes squeeze chop + stretched counter-swing + negative MCP edge and caps score <= 74', () => {
    const f = fuseDualTf({
      symbol: 'ETH',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      boardSig: { side: 'LONG', aiScore: 80, grade: 'STRONG', confidence: 78 },
      plan: {
        ok: true, side: 'LONG', bias: 'BULLISH', triggerFired: true, dualAligned: true,
        grade: 'A', tfFit: { verdict: 'GOOD' },
        context: { dir: 1, trend: 'UP', score: 80, adx: 30, rsi: 68 },
        trigger: { dir: 1, score: 78, broke: true },
        plan: { entry: 100, stopLoss: 97.5, t1: 102, t2: 104, confidence: 80, netRR: { t1: 1.8, t2: 3.6 } },
        costs: { costR: 0.1 },
      },
      luxQuant: {
        available: true,
        structure: { mtfAligned: false, swingDir: -1, inOte: false, eqPct: 82, zone: 'PREMIUM', obBear: true },
        channel: { available: true, r2Trend: 0.18, zScore: 2.35, isStretched: true, squeezeOn: true, squeezeFired: false },
        session: { sweepSide: 'BEAR', sweepEvent: 'PDH_REJECTION' },
        edge: { n: 25, wins: 7, winRatePct: 28, wilsonHighPct: 43, verdict: 'NEGATIVE_EDGE' },
      },
    });
    expect(f.luxSummary).toBeTruthy();
    expect(f.luxSummary.scoreAdj).toBe(-10);
    expect(f.superScore).toBeLessThanOrEqual(74);
    expect(f.gates.some((g: string) => /LuxAlgo/i.test(g))).toBe(true);
  });

  it('wires LuxAlgo telemetry in getDualMtfBoard & MTFDualBoardPanel.tsx', () => {
    const boardSrc = readSrc('server/ai/mtfDualBoard.js');
    const uiSrc = readSrc('src/components/aitrading/MTFDualBoardPanel.tsx');
    expect(boardSrc).toContain('computeLuxalgoAnalyticsSnapshot');
    expect(boardSrc).toContain('luxalgoStatus()');
    expect(uiSrc).toContain('mtf-luxalgo-strip');
    expect(uiSrc).toContain('r.luxSummary');
  });
});

describe('v21.56.x 4) 100% Full Close at TP1 for Both Auto LIVE & Auto PAPER', () => {
  beforeEach(() => {
    _resetPaper();
    __resetMtfAutoForTests();
  });
  afterEach(() => {
    _resetPaper();
    __resetMtfAutoForTests();
  });

  it('paperTrading evaluatePaper & bookPaperT1Partial close 100% at TP1 when t1ClosePct === 1.0', () => {
    const r = openPaperTrade({
      symbol: 'EIGEN', direction: 'LONG', market: 'FUTURES',
      entry: 0.06491, qty: 1000, stopLoss: 0.06400, target1: 0.06580, target2: 0.06680,
      leverage: 10, fxRate: 106, t1ClosePct: 1.0, source: 'mtf-auto',
    });
    expect(r.ok).toBe(true);
    expect(r.trade.t1ClosePct).toBe(1);

    const eventsOut: any[] = [];
    const changed = evaluatePaper({ 'FUTURES|EIGEN': { price: 0.06580, src: 'coindcx-fut-rt' } }, eventsOut);
    expect(changed).toBe(true);
    expect(eventsOut.some((e: any) => e.type === 'PAPER_CLOSE')).toBe(true);
    const sum = getPaperSummary();
    expect(sum.open).toHaveLength(0);
    expect(sum.closedToday).toHaveLength(1);
    expect(sum.closedToday[0].closeReason).toBe('T1_HIT');
    expect(sum.closedToday[0].remainingQty).toBe(0);

    // Direct bookPaperT1Partial also closes 100% when t1ClosePct === 1.0
    const r2 = openPaperTrade({
      symbol: 'BTC', direction: 'LONG', market: 'FUTURES',
      entry: 100, qty: 1, stopLoss: 99, target1: 101, target2: 102, t1ClosePct: 1.0,
    });
    const br = bookPaperT1Partial(r2.trade.id, 101.1);
    expect(br.ok).toBe(true);
    expect(br.closed).toBe(true);
    expect(br.trade.status).toBe('CLOSED');
    expect(br.trade.closeReason).toBe('T1_HIT');
  });

  it('mtfAutoSuperAgentManage & mtfAutoTick close 100% at TP1 for LIVE & PAPER (no partial wait to TP2)', async () => {
    const now = Date.now();
    __resetMtfAutoForTests({
      config: { enabled: true, executionMode: 'live', closeAtTp1: true, liveTp1Partial: true, desks: { india: false, crypto: true } },
      state: {
        book: [{
          paperId: 888, executionMode: 'LIVE', traded: true, fullControl: true, openedInLiveMode: true,
          liveOrderId: 'ord-live-1', livePositionId: 'pos-live-1', openedBy: 'AUTO', autoTrade: true,
          symbol: 'BTC', market: 'CRYPTO', execMarket: 'FUTURES', ccy: 'USDT', side: 'LONG',
          score: 88, tier: 'ELITE', mode: 'INTRADAY', holdMin: 45,
          entry: 100, stopLoss: 99, initialStopLoss: 99, trailedStopLoss: 99, peakPrice: 100,
          t1: 101, t2: 102, qty: 2, leverage: 20, closeAtTp1: true, t1ClosePct: 1.0,
          openedAt: now - 10_000, status: 'OPEN', directionVerified: true, superAgentState: 'ARMED',
        }],
      },
    });
    const h = fakePaperHarness();
    h.paper.open.push({ id: 888, symbol: 'BTC', market: 'FUTURES', direction: 'LONG', status: 'OPEN', entry: 100, qty: 2, remainingQty: 2, t1Hit: false, target1: 101, target2: 102, stopLoss: 99 });
    const liveClose = vi.fn(async () => ({ ok: true, realizedPnl: 2.0 }));
    const livePartial = vi.fn(async () => ({ ok: true }));

    const saOut = await mtfAutoSuperAgentManage({
      symbol: 'BTC', market: 'CRYPTO', ltp: 101.05, tickAgeMs: 50, now,
      p: {
        paper: h.paper, quotes: { 'FUTURES|BTC': { price: 101.05 } },
        getBoardRow: () => null, getLiveCtx: async () => ({}),
        notify: async () => {}, fx: 106, walletEquityINR: 5000,
        siteLiveByDesk: { crypto: true, india: false }, killSwitch: false,
        liveUpdateSl: async () => ({ ok: true }), liveClose, livePartial,
      },
    });
    expect(saOut.closed).toBe(true);
    expect(saOut.action).toBe('TP1_TARGET_HIT_FULL_PROFIT');
    expect(saOut.state).toBe('IDLE');
    expect(liveClose).toHaveBeenCalledTimes(1);
    expect(livePartial).not.toHaveBeenCalled();

    // Check CoinDCX native TPSL in futures.js arms TP1 when tp1FullClose is enabled
    const futSrc = readSrc('server/ai/futures.js');
    expect(futSrc).toContain('tp1FullClose = true');
    expect(futSrc).toContain('const nativeTpTarget = (tp1FullClose !== false && Number(tp1) > 0) ? tp1 : tp2');
  });
});
