// ============================================================
// test/superintelProfitabilityV21520.test.ts — v21.52.0
// Regression & behavior tests covering all forensic profitability
// fixes diagnosed from closed auto-paper trades (#382-#392):
//   1) PRE-TP1 trail safeguards (arm floor, buffer floor, min age, min cushion)
//   2) Sub-dollar trailed SL precision retention (KAS/DYDX/DOGE)
//   3) Positive T1 R:R on PRIMARY_5M & symbol profiles (>= 1.0R)
//   4) Score calibration prevents low-vol/low-ADX ELITE 99 inflation
//   5) mtfAutoLink TIME_STOP runner protection + cost-trap veto
// ============================================================
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'superintel-prof-'));
process.env.SMARTAI_DATA_DIR = TMP_DATA;
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;
vi.mock('../server/mcp/durable.js', () => ({ durablePut: vi.fn() }));

import { evaluatePreTp1NoLossTrail } from '../server/ai/preTp1Trail.js';
import { PLAN_MODES, buildPlanFromCandles } from '../server/ai/tradePlanner.js';
import { getSymbolProfile, optimizeTpTargets } from '../server/ai/symbolProfiles.js';
import { fuseDualTf } from '../server/ai/mtfDualBoard.js';
import {
  __resetMtfAutoForTests,
  mtfAutoTick,
  mtfAutoStatus,
  updateMtfAutoConfig,
} from '../server/ai/mtfAutoLink.js';
import { openPaperTrade, updatePaperTradeStopLoss, getPaperSummary, closePaperTrade } from '../server/intraday/paperTrading.js';

function makeCandles({ n = 120, start = 100, driftPct = 4, tfMin = 5, breakout = true } = {}) {
  const out = [];
  const baseTs = Date.now() - n * tfMin * 60_000;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const wave = Math.sin(i / 4) * 0.25;
    const c = start * (1 + (driftPct / 100) * t) + wave;
    const o = i === 0 ? c : out[i - 1].close;
    const hi = Math.max(o, c) + start * 0.002;
    const lo = Math.min(o, c) - start * 0.002;
    out.push({
      time: baseTs + i * tfMin * 60_000,
      open: +o.toFixed(4),
      high: +hi.toFixed(4),
      low: +lo.toFixed(4),
      close: +c.toFixed(4),
      volume: i === n - 1 && breakout ? 5000 : 1200,
    });
  }
  if (breakout && out.length >= 3) {
    const prev = out[out.length - 2];
    const last = out[out.length - 1];
    last.close = +(prev.high + start * 0.003).toFixed(4);
    last.high = +(last.close + start * 0.001).toFixed(4);
  }
  return out;
}

describe('v21.52.0 Superintelligence Profitability Fixes', () => {
  it('1) preTp1Trail runtime safeguards block premature 4s arming & tight cushion stop-outs', () => {
    const now = Date.now();
    // #391 DYDX failure class: 4s old, +0.48R spike, minArmR=0.65 & minAgeMs=90_000 -> DO NOT ARM
    const premature = evaluatePreTp1NoLossTrail({
      mode: 'enforce',
      side: 'SHORT',
      entry: 0.0529,
      initialStopLoss: 0.0533,
      currentStopLoss: 0.0533,
      peakPrice: 0.05271,
      ltp: 0.05271,
      risk: 0.0004,
      feeFloor: 0.05284,
      volClass: 'LOW',
      momentumState: 'STEADY',
      openedAt: now - 4_000,
      now,
      minArmR: 0.65,
      minBufferR: 0.15,
      minAgeMs: 90_000,
      minCushionR: 0.28,
    });
    expect(premature.armed).toBe(false);
    expect(premature.applied).toBe(false);
    expect(premature.armR).toBe(0.65);

    // Mature trade (+0.85R peak) with enough cushion above noLossSl DOES arm & lock real profit
    const mature = evaluatePreTp1NoLossTrail({
      mode: 'enforce',
      side: 'SHORT',
      entry: 0.0529,
      initialStopLoss: 0.0533,
      currentStopLoss: 0.0533,
      peakPrice: 0.05256, // +0.85R
      ltp: 0.05256,
      risk: 0.0004,
      feeFloor: 0.05284,
      volClass: 'LOW',
      momentumState: 'STEADY',
      openedAt: now - 180_000,
      now,
      minArmR: 0.65,
      minBufferR: 0.15,
      minAgeMs: 90_000,
      minCushionR: 0.28,
    });
    expect(mature.armed).toBe(true);
    expect(mature.applied).toBe(true);
    expect(mature.proposedSl!).toBeLessThan(0.05284);
    expect(mature.bufferR).toBe(0.15);
  });

  it('2) paperTrading preserves 6dp precision on sub-dollar trailed SLs (never collapses KAS onto entry)', () => {
    const res = openPaperTrade({
      symbol: 'KASTEST',
      direction: 'SHORT',
      entry: 0.0219,
      stopLoss: 0.0221,
      target1: 0.0215,
      target2: 0.0211,
      qty: 100,
      market: 'FUTURES',
      source: 'test-precision',
    });
    expect(res.ok).toBe(true);
    const id = res.trade.id;
    const upd = updatePaperTradeStopLoss(id, 0.02183, 'FUTURES');
    expect(upd.ok).toBe(true);
    expect(upd.updated).toBe(true);
    expect(upd.stopLoss).toBeCloseTo(0.02183, 5);
    expect(upd.stopLoss).not.toBe(0.0219);
    closePaperTrade(id, { 'FUTURES|KASTEST': { price: 0.0219 }, KASTEST: { price: 0.0219 } }, 'TEST_CLEANUP');
    expect(getPaperSummary().open.some(t => t.id === id)).toBe(false);
  });

  it('3) PRIMARY_5M & symbol profiles guarantee positive >= 1.0R T1 expectancy', () => {
    expect(PLAN_MODES.PRIMARY_5M.t1RMultiple).toBeGreaterThanOrEqual(1.0);
    expect(PLAN_MODES.PRIMARY_5M.atrSlMult).toBeGreaterThanOrEqual(1.85);
    for (const sym of ['BTC', 'ETH', 'XAU', 'XAG']) {
      const prof = getSymbolProfile(sym, sym.startsWith('X') ? 'METALS' : 'CRYPTO');
      expect(prof?.t1Mult).toBeGreaterThanOrEqual(1.0);
      const opt = optimizeTpTargets(
        { entry: 100, stopLoss: 99, t1: 101.2, t2: 102.0 },
        prof,
        'LONG',
        { market: sym.startsWith('X') ? 'METALS' : 'CRYPTO' },
      );
      expect(opt.t1!).toBeGreaterThanOrEqual(101.0);
    }

    const ctx = makeCandles({ n: 120, driftPct: 4.5 });
    const trig = makeCandles({ n: 120, driftPct: 4.5 });
    const p5m = buildPlanFromCandles({
      symbol: 'BTCTEST', market: 'CRYPTO', mode: 'PRIMARY_5M',
      ctxCandles: ctx, trigCandles: trig, capital: 1000, riskPctPerTrade: 1,
    });
    if (p5m.ok) {
      expect(p5m.plan.grossRR.t1).toBeGreaterThanOrEqual(1.0);
    }
  });

  it('4) fuseDualTf prevents low-vol low-ADX setups from inflating to score 99 ELITE', () => {
    const f = fuseDualTf({
      symbol: 'TESTALT',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      snap: { ok: true, htfBias: 'BULLISH' },
      boardSig: { side: 'LONG', superIntel: { aiScore: 95 } },
      plan: {
        ok: true,
        side: 'LONG',
        triggerFired: true,
        alignedWithContext: true,
        confidence: 95,
        context: { dir: 1, score: 95, adx: 16, earlyIgnition: true, squeezeFired: false },
        trigger: { dir: 1, score: 95, volRatio: 0.65, pullbackReclaim: false, earlyIgnition: true },
        plan: { entry: 100, stopLoss: 99, t1: 101.05, t2: 102, netRR: { t1: 0.9, t2: 1.8 } },
        tfFit: { verdict: 'GOOD' },
        worldIndicators: { aligned8Count: 7 },
      },
    });
    expect(f.superScore).toBeLessThanOrEqual(82);
    expect(f.tier).not.toBe('ELITE');
  });

  it('5) TIME_STOP preserves profitable T1 runners when timeStopSkipAfterT1=true & sanitizes new knobs', async () => {
    const updated = updateMtfAutoConfig({
      preTp1ArmRFloor: 0.65,
      preTp1BufferRFloor: 0.15,
      preTp1MinAgeMs: 90_000,
      preTp1MinCushionR: 0.28,
      timeStopSkipAfterT1: true,
      maxEntryCostR: 0.25,
      adverseProtectiveNeverGreenR: -0.45,
    });
    expect(updated.preTp1ArmRFloor).toBe(0.65);
    expect(updated.preTp1BufferRFloor).toBe(0.15);
    expect(updated.preTp1MinAgeMs).toBe(90_000);
    expect(updated.preTp1MinCushionR).toBe(0.28);
    expect(updated.timeStopSkipAfterT1).toBe(true);
    expect(updated.maxEntryCostR).toBe(0.25);

    const now = Date.now();
    __resetMtfAutoForTests({
      config: { enabled: true, closeAtTp1: false, desks: { india: false, crypto: true }, timeStopEnabled: true, timeStopSkipAfterT1: true },
      state: {
        dayCount: 1,
        book: [{
          paperId: 901, symbol: 'BTC', market: 'CRYPTO', side: 'LONG', score: 86, tier: 'ELITE',
          mode: 'PRIMARY_5M', holdMin: 90, entry: 100, stopLoss: 99, t1: 101, t2: 102, qty: 1,
          t1Hit: true, riskINR: 1, notional: 100, openedAt: now - 100 * 60_000, dayKey: 'x',
          status: 'OPEN', closeReason: null, closedAt: null, pnl: null,
        }],
      },
    });
    const fakePaper = {
      open: [{ id: 901, symbol: 'BTC', market: 'CRYPTO', status: 'OPEN', t1Hit: true }],
      closed: [] as number[],
      getPaperSummary: () => ({ open: fakePaper.open, closedToday: [] }),
      closePaperTrade: (id: number) => { fakePaper.closed.push(id); return { ok: true, trade: { realizedPnl: 0.5 } }; },
    };
    const out = await mtfAutoTick({ boards: {}, paper: fakePaper, quotes: { BTC: { price: 101.4 } } });
    expect(fakePaper.closed).toEqual([]);
    expect(out.closed.length).toBe(0);
    const st = mtfAutoStatus();
    expect(st.book.find(b => b.paperId === 901)?.status).toBe('OPEN');
  });
});
