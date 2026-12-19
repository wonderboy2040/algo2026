// v21.54.0 — operator exit switch honesty: feeAwareReversalExit:false must
// keep a trade alive through a confirmed reversal until SL / T1 / T2.
import { describe, it, expect } from 'vitest';
import { evaluateActiveTradeDeepMonitor } from '../server/ai/mtfAutoLink.js';

const trade = {
  symbol: 'TEST',
  side: 'LONG',
  entry: 100,
  initialStopLoss: 99,
  stopLoss: 99,
  t1: 103,
  t2: 106,
  qty: 1,
  market: 'CRYPTO',
  executionMode: 'PAPER',
  openedAt: 1_000_000,
};

const baseCtx = {
  ltp: 100.6,
  reversalConfirmed: true,
  proExitPolicy: true,
  closeAtTp1: true,
  allowSlMove: false,
  now: 1_030_000,
};

describe('feeAwareReversalExit flag honesty (v21.54.0)', () => {
  it('default (flag on) books a confirmed-reversal profit scratch', () => {
    const on = evaluateActiveTradeDeepMonitor(trade, { ...baseCtx, feeAwareReversalExit: true });
    expect(on.shouldBookProfitNow).toBe(true);
    expect(on.exitReason).toBe('PRE_T1_REVERSAL_FEE_SAFE_SCRATCH');
  });

  it('flag off suppresses the reversal scratch — trade stays open', () => {
    const off = evaluateActiveTradeDeepMonitor(trade, { ...baseCtx, feeAwareReversalExit: false });
    expect(off.shouldBookProfitNow).toBe(false);
    expect(off.exitReason).toBeNull();
  });

  it('flag off still closes at TP1 / TP2 and on trailed SL hit', () => {
    const tp1 = evaluateActiveTradeDeepMonitor(trade, {
      ...baseCtx, feeAwareReversalExit: false, reversalConfirmed: false, ltp: 103.1,
    });
    expect(tp1.shouldBookProfitNow).toBe(true);

    const tp2 = evaluateActiveTradeDeepMonitor(trade, {
      ...baseCtx, feeAwareReversalExit: false, reversalConfirmed: false, ltp: 106.1,
    });
    expect(tp2.shouldBookProfitNow).toBe(true);

    const sl = evaluateActiveTradeDeepMonitor(trade, {
      ...baseCtx, feeAwareReversalExit: false, reversalConfirmed: false, ltp: 98.9,
    });
    expect(sl.shouldExitDefensiveSl).toBe(true);
    expect(sl.shouldClose).toBe(true);
  });
});
