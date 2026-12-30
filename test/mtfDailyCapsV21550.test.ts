// ============================================================
// test/mtfDailyCapsV21550.test.ts — v21.55.0 FIXED ₹ DAILY CAPS
// ------------------------------------------------------------
// User spec: CoinDCX tab me wallet amount set, phir FIXED profit-book
// target + FIXED today-loss cap — dono (paper virtual wallet + live
// alag-alag) hit hote hi auto/manual/UC-flip new entries ruk jaate hain,
// khule positions manage hote rehte hain. Reset desk-day (dayKey) par.
// Hermetic: TMP data dir, koi real server/data IO nahi.
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-dailycaps-test-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;

vi.mock('../server/mcp/durable.js', () => ({ durablePut: vi.fn() }));

import {
  mtfAutoTick,
  mtfAutoStatus,
  computeEffectiveRiskCaps,
  evaluateDailyCaps,
  evaluateManualEntryGates,
  bookPnlToINR,
  __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';
import { dayKeyFor } from '../server/intraday/time.js';

function fakePaper() {
  const calls = { opened: [] };
  const paper = {
    open: [],
    openPaperTrade: vi.fn((input) => {
      calls.opened.push(input);
      const trade = { id: 500 + calls.opened.length, ...input };
      paper.open.push({ id: trade.id, symbol: input.symbol, market: input.market, status: 'OPEN', direction: input.direction });
      return { ok: true, trade };
    }),
    closePaperTrade: vi.fn(() => ({ ok: true, trade: { realizedPnl: 0 } })),
    voidPaperTrade: vi.fn(),
    getPaperSummary: vi.fn(() => ({ open: paper.open })),
  };
  return { paper, calls };
}

function boardFixture(symbol = 'BTCUSDT', over = {}) {
  return {
    ok: true, market: 'CRYPTO', mode: 'INTRADAY', holdMin: 45, minScore: 75,
    rows: [{
      ok: true, symbol, market: 'CRYPTO', mode: 'INTRADAY', label: '15m → 5m', holdMin: 45,
      superScore: 82, tier: 'STRONG', side: 'LONG', dir: 1, grade: 'A',
      directionVerified: true, directionVerdict: 'VERIFIED',
      triggerFired: true, dualAligned: true, counterTrend: false, tfFit: 'OK',
      autoEligible: true, autoBlockers: [],
      plan: { entry: 100, stopLoss: 97.5, t1: 101, t2: 102 },
      drivers: ['dual-TF confirm'],
      ...over,
    }],
  };
}

const CRYPTO_LIVE = { siteLiveByDesk: { crypto: true, india: false } };

function capConfig(over = {}) {
  return {
    enabled: true,
    executionMode: 'live',
    desks: { india: false, crypto: true },
    walletAmountINR: 10000,
    paperWalletAmountINR: 10000,
    riskPerTradeINR: 2000,
    riskPerTradePct: 1,
    maxRiskPerTradePct: 2,
    maxLeverage: 5,
    maxWalletDeployPct: 25,
    dailyLossPct: 0, // % cap OFF — sirf fixed ₹ caps test ho rahe hain
    dailyProfitBookINR: 500,
    dailyLossCapINR: 400,
    maxTradesPerDay: 0,
    maxOpenPositions: 2,
    ...over,
  };
}

function closedRow(over = {}) {
  const now = Date.now();
  return {
    liveOrderId: 'ord-1', livePositionId: 'pos-1',
    executionMode: 'LIVE', traded: true,
    symbol: 'OLD', market: 'CRYPTO', execMarket: 'FUTURES', ccy: 'USDT', side: 'LONG',
    entry: 100, stopLoss: 99, initialStopLoss: 99, trailedStopLoss: 99,
    t1: 101, t2: 102, qty: 1, leverage: 5, walletINR: 10000,
    openedAt: now - 600_000, dayKey: dayKeyFor('CRYPTO', new Date(now)),
    status: 'CLOSED', closeReason: 'SL_HIT', closedAt: now - 300_000, pnl: -100,
    fxUsed: 106,
    ...over,
  };
}

const liveExec = () => vi.fn(async (o) => ({
  ok: true, orderId: 'ord-1', position: { id: 'pos-1' },
  filled: { qty: o.qty, price: o.entry, stopLoss: o.stopLoss, t1: o.target1, t2: o.target2 },
}));

beforeEach(() => { __resetMtfAutoForTests(); });

// ------------------------------------------------------------
// A) caps computation — fixed ₹, lane-specific, % independent
// ------------------------------------------------------------
describe('Daily caps — computeEffectiveRiskCaps', () => {
  it('fixed ₹ caps wallet % se independent hain; lane override shared ko jeetta hai', () => {
    const caps = computeEffectiveRiskCaps({
      dailyProfitBookINR: 500, dailyLossCapINR: 400,
      paperDailyProfitBookINR: 300, paperDailyLossCapINR: 200,
      liveDailyProfitBookINR: 0, liveDailyLossCapINR: 0,
    }, 10000);
    expect(caps.dailyProfitBookINR).toBe(500);
    expect(caps.fixedDailyLossCapINR).toBe(400);
    expect(caps.paperDailyProfitBookINR).toBe(300);
    expect(caps.paperDailyLossCapINR).toBe(200);
    expect(caps.liveDailyProfitBookINR).toBe(500); // lane 0 → shared fallback
    expect(caps.liveDailyLossCapINR).toBe(400);
  });

  it('0 = off: caps null hote hain (legacy behaviour)', () => {
    const caps = computeEffectiveRiskCaps({ dailyProfitBookINR: 0, dailyLossCapINR: 0 }, 10000);
    expect(caps.dailyProfitBookINR).toBeNull();
    expect(caps.fixedDailyLossCapINR).toBeNull();
    expect(caps.paperDailyProfitBookINR).toBeNull();
    expect(caps.liveDailyLossCapINR).toBeNull();
  });
});

// ------------------------------------------------------------
// B) ₹ conversion — USDT pnl ko fxUsed se INR, unknown fx exclude
// ------------------------------------------------------------
describe('Daily caps — bookPnlToINR', () => {
  it('USDT pnl × fxUsed; INR row as-is; missing fx → null (fabrication nahi)', () => {
    expect(bookPnlToINR({ ccy: 'USDT', pnl: 10, fxUsed: 106 })).toBe(1060);
    expect(bookPnlToINR({ ccy: 'USDC', pnl: -2, fxUsed: 106 })).toBe(-212);
    expect(bookPnlToINR({ ccy: 'INR', pnl: 250 })).toBe(250);
    expect(bookPnlToINR({ ccy: 'USDT', pnl: 10 })).toBeNull();
    expect(bookPnlToINR({ ccy: 'USDT', pnl: null })).toBe(0);
  });
});

// ------------------------------------------------------------
// C) evaluateDailyCaps — paper/live alag ledger, day reset
// ------------------------------------------------------------
describe('Daily caps — evaluateDailyCaps', () => {
  it('profit-book hit: realized >= target (USDT→₹)', () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: 5, fxUsed: 106 })] }, // ₹530 >= ₹500
    });
    const cap = evaluateDailyCaps(undefined, { liveOnly: true });
    expect(cap.realizedINR).toBe(530);
    expect(cap.profitHit).toBe(true);
    expect(cap.stopped).toBe(true);
    expect(cap.reason).toMatch(/profit-book target hit/);
  });

  it('loss-cap hit: realized <= -cap; just under cap nahi rukta', () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: -3, fxUsed: 106 })] }, // -₹318 > -₹400 (cap ke neeche)
    });
    expect(evaluateDailyCaps(undefined, { liveOnly: true }).stopped).toBe(false);
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: -4, fxUsed: 106 }), closedRow({ pnl: -1, fxUsed: 106 })] }, // -₹530
    });
    const cap = evaluateDailyCaps(undefined, { liveOnly: true });
    expect(cap.lossHit).toBe(true);
    expect(cap.stopped).toBe(true);
  });

  it('paper ledger LIVE rows count nahi karta (aur vice versa)', () => {
    __resetMtfAutoForTests({
      config: capConfig({ executionMode: 'paper' }),
      state: { book: [closedRow({ pnl: 10, fxUsed: 106 })] }, // LIVE row, ₹1060
    });
    const paperCap = evaluateDailyCaps({ ...capConfig({ executionMode: 'paper' }) }, { liveOnly: false });
    expect(paperCap.realizedINR).toBe(0);
    expect(paperCap.stopped).toBe(false);
  });

  it('purane day ki row aaj count nahi hoti (desk-day reset)', () => {
    const yesterday = new Date(Date.now() - 36 * 3600_000);
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: 10, fxUsed: 106, dayKey: dayKeyFor('CRYPTO', yesterday) })] },
    });
    expect(evaluateDailyCaps(undefined, { liveOnly: true }).realizedINR).toBe(0);
    expect(evaluateDailyCaps(undefined, { liveOnly: true }).stopped).toBe(false);
  });
});

// ------------------------------------------------------------
// D) auto tick gate — cap hit pe koi naya trade nahi
// ------------------------------------------------------------
describe('Daily caps — mtfAutoTick stops new entries', () => {
  it('profit-book hit → auto tick entry block, liveExecute nahi bula', async () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: 5, fxUsed: 106 })] },
    });
    const { paper } = fakePaper();
    const exec = liveExec();
    const out = await mtfAutoTick({ boards: { CRYPTO: boardFixture('BTCUSDT') }, paper, liveExecute: exec, ...CRYPTO_LIVE });
    expect(out.opened).toHaveLength(0);
    expect(exec).not.toHaveBeenCalled();
    expect(out.skipped.join(' ')).toMatch(/DAILY LIVE STOP.*profit-book/);
  });

  it('loss cap hit → auto tick entry block', async () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: -4, fxUsed: 106 })] }, // -₹424 <= -₹400
    });
    const { paper } = fakePaper();
    const exec = liveExec();
    const out = await mtfAutoTick({ boards: { CRYPTO: boardFixture('BTCUSDT') }, paper, liveExecute: exec, ...CRYPTO_LIVE });
    expect(out.opened).toHaveLength(0);
    expect(exec).not.toHaveBeenCalled();
    expect(out.skipped.join(' ')).toMatch(/daily loss cap hit/);
  });

  it('caps ke neeche entry chalti hai (positive control)', async () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: 1, fxUsed: 106 })] }, // ₹106 < ₹500, > -₹400
    });
    const { paper, calls } = fakePaper();
    const exec = liveExec();
    const out = await mtfAutoTick({ boards: { CRYPTO: boardFixture('BTCUSDT') }, paper, liveExecute: exec, ...CRYPTO_LIVE });
    expect(out.opened).toHaveLength(1);
    expect(calls.opened).toHaveLength(1);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('status dailyCaps dono lanes dikhata hai', () => {
    __resetMtfAutoForTests({
      config: capConfig(),
      state: { book: [closedRow({ pnl: 1, fxUsed: 106 })] },
    });
    const st = mtfAutoStatus();
    expect(st.dailyCaps.live.realizedINR).toBe(106);
    expect(st.dailyCaps.live.profitTargetINR).toBe(500);
    expect(st.dailyCaps.live.stopped).toBe(false);
    expect(st.dailyCaps.paper.profitTargetINR).toBe(500);
    expect(st.dailyCaps.paper.realizedINR).toBe(0);
  });
});

// ------------------------------------------------------------
// E) manual lane — evaluateManualEntryGates bhi cap se rukta hai
// ------------------------------------------------------------
describe('Daily caps — manual entry gates', () => {
  it('paper cap hit → manual PAPER block (paper row only)', () => {
    __resetMtfAutoForTests({
      config: capConfig({ executionMode: 'paper' }),
      state: { book: [closedRow({ executionMode: 'PAPER', liveOrderId: null, livePositionId: null, pnl: 5, fxUsed: 106 })] },
    });
    const gate = evaluateManualEntryGates({
      row: { symbol: 'BTC', side: 'LONG', directionVerified: true, plan: { entry: 100, stopLoss: 99 } },
      side: 'LONG', market: 'CRYPTO', lane: 'PAPER',
      entry: 100, stopLoss: 99, atrPct: 2, cfg: capConfig({ executionMode: 'paper' }),
    });
    expect(gate.ok).toBe(false);
    expect(gate.blockers.join(' ')).toMatch(/daily PAPER stop/);
  });
});
