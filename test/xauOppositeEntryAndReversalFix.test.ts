import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { computeCryptoTrendFollow } from '../server/ai/cryptoTrendEngine.js';
import { buildPlanFromCandles } from '../server/ai/tradePlanner.js';
import { fuseDualTf, mtfProEntryGate, dualAutoCandidates, buildDualRow } from '../server/ai/mtfDualBoard.js';
import { classifyPullbackVsReversal, evaluateAdverseProtectiveExit } from '../server/ai/tradeGuards.js';
import { preEntryRecheck } from '../server/ai/preEntryGate.js';
import { classifyPreEntryVerdict } from '../server/ai/entryQualityConsensus.js';
import { evaluateSignalFidelity } from '../server/ai/signalFidelity.js';
import {
  MTF_AUTO_DEFAULTS,
  evaluateActiveTradeDeepMonitor,
  mtfAutoSuperAgentManage,
  mtfAutoTick,
  __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';
import {
  startSignalRecheckLoop,
  recheckTick,
  signalRecheckStatus,
  __resetSignalRecheckForTests,
} from '../server/ai/signalRecheck.js';

const NOW = Date.now();
const MIN5 = 300_000;
const MIN15 = 900_000;

let TMP_DIR = '';

function makeChopCandles(n = 80, base = 3700) {
  const t0 = NOW - n * MIN5;
  return Array.from({ length: n }, (_, i) => {
    const c = base + Math.sin(i * 1.4) * 3;
    return {
      time: t0 + i * MIN5,
      open: +(c - 0.5).toFixed(4),
      high: +(c + 2.5).toFixed(4),
      low: +(c - 2.5).toFixed(4),
      close: +c.toFixed(4),
      volume: 100,
    };
  });
}

function makeBullTape(n = 120, stepMs = MIN5, start = 3650) {
  let px = start;
  const t0 = NOW - n * stepMs;
  return Array.from({ length: n }, (_, i) => {
    px *= 1.0028;
    return {
      time: t0 + i * stepMs,
      open: +(px / 1.002).toFixed(4),
      high: +(px * 1.0018).toFixed(4),
      low: +(px * (1 - 0.0025)).toFixed(4),
      close: +px.toFixed(4),
      volume: 180 + (i % 7) * 12,
    };
  });
}

function makeCounterAnchorTapes() {
  const ctx = Array.from({ length: 80 }, (_, i) => {
    const c = 3850 - i * 1.4;
    return {
      time: NOW - (80 - i) * MIN15,
      open: +(c + 1.2).toFixed(4),
      high: +(c + 3).toFixed(4),
      low: +(c - 2.5).toFixed(4),
      close: +c.toFixed(4),
      volume: 200,
    };
  });
  const trig = Array.from({ length: 80 }, (_, i) => {
    const wave = Math.sin(i * 1.1) * 4.2;
    const c = i < 62
      ? 3760 - i * 0.55 + wave
      : 3726 + (i - 61) * 1.25 + Math.sin(i * 1.3) * 1.8;
    return {
      time: NOW - (80 - i) * MIN5,
      open: +(c - 0.8).toFixed(4),
      high: +(c + 5.5).toFixed(4),
      low: +(c - 5.5).toFixed(4),
      close: +c.toFixed(4),
      volume: 250,
    };
  });
  return { ctx, trig };
}

beforeEach(() => {
  if (!TMP_DIR) {
    TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xau-fix-'));
    process.env.MTF_AUTO_DATA_DIR = TMP_DIR;
  }
  __resetMtfAutoForTests();
});

afterAll(() => {
  delete process.env.MTF_AUTO_DATA_DIR;
  __resetMtfAutoForTests();
  if (TMP_DIR) {
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('XAU opposite-entry prevention & confirmed-reversal bounded exit', () => {
  it('1) ADX < 15 non-squeeze chop blocks trendFollow + caps fuseDualTf below STRONG/autoEligible', () => {
    const chop = makeChopCandles(80, 3710);
    const tf = computeCryptoTrendFollow({
      symbol: 'XAU',
      contextTf: '15m',
      triggerTf: '5m',
      ctxCandles: chop,
      trigCandles: chop,
      liveLtp: 3710,
    });
    expect(tf.available).toBe(true);
    expect(tf.levels.adx).toBeLessThan(15);
    expect(tf.isChop).toBe(true);
    expect(tf.entryTiming?.allowAutoEntry).toBe(false);

    const bullCtx = makeBullTape(120, MIN15, 3600);
    const bullTrig = makeBullTape(120, MIN5, 3640);
    const plan = buildPlanFromCandles({
      symbol: 'XAU',
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      side: 'LONG',
      ctxCandles: bullCtx,
      trigCandles: bullTrig,
      now: NOW,
    });
    plan.context.adx = 13;
    plan.trigger.broke = true;
    plan.trigger.dir = 1;
    plan.trigger.squeezeFired = false;

    const fused = fuseDualTf({
      symbol: 'XAU',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      boardSig: { side: 'LONG', superIntel: { aiScore: 86 } },
      plan,
      trendFollow: tf,
    });
    expect(fused.superScore).toBeLessThanOrEqual(74);
    expect(fused.autoEligible).toBe(false);
    expect(fused.autoBlockers.some(b => /ADX < 15|chop/i.test(String(b)))).toBe(true);
  });

  it('2) 5m bounce against opposite 15m SuperTrend anchor yields WAIT_ANCHOR and blocks entry gates', () => {
    const { ctx, trig } = makeCounterAnchorTapes();
    const ltp = trig[trig.length - 1].close;
    const tf = computeCryptoTrendFollow({
      symbol: 'XAU',
      contextTf: '15m',
      triggerTf: '5m',
      ctxCandles: ctx,
      trigCandles: trig,
      liveLtp: ltp,
    });
    expect(tf.dir).toBe(1);
    expect(tf.levels.stCtxDir).toBe(-1);
    expect(tf.counterAnchor).toBe(true);
    expect(tf.entryTiming?.action).toBe('WAIT_ANCHOR');
    expect(tf.entryTiming?.allowAutoEntry).toBe(false);

    const bullCtx = makeBullTape(120, MIN15, 3600);
    const bullTrig = makeBullTape(120, MIN5, 3640);
    const plan = buildPlanFromCandles({
      symbol: 'XAU',
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      side: 'LONG',
      ctxCandles: bullCtx,
      trigCandles: bullTrig,
      now: NOW,
    });
    plan.context.dir = 1;
    plan.context.adx = 22;
    plan.trigger.broke = true;
    plan.trigger.dir = 1;
    plan.trigger.volumeOk = true;

    const fused = fuseDualTf({
      symbol: 'XAU',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      boardSig: { side: 'LONG', superIntel: { aiScore: 89 } },
      plan,
      trendFollow: tf,
    });
    expect(fused.superScore).toBeLessThanOrEqual(74);
    expect(fused.directionVerified).toBe(false);
    expect(fused.triggerFired).toBe(false);
    expect(fused.autoEligible).toBe(false);
    expect(fused.autoBlockers.some(b => /Anchor SuperTrend opposite/i.test(String(b)))).toBe(true);

    const proGate = mtfProEntryGate(fused, { mainSignal: { side: 'LONG', superIntel: { aiScore: 89 } }, minScore: 75 });
    expect(proGate.ok).toBe(false);

    const autoCands = dualAutoCandidates([fused], { minScore: 75, strongOnly: true });
    expect(autoCands.filter(c => (c.autoPickBlockers || []).length === 0)).toHaveLength(0);

    const pre = preEntryRecheck({
      row: { ...fused, plan: plan.plan, market: 'CRYPTO', trendFollow: tf, entryTiming: tf.entryTiming },
      side: 'LONG',
      livePrice: plan.plan.entry,
      now: NOW,
    });
    expect(pre.ok).toBe(false);
    const split = classifyPreEntryVerdict(pre);
    expect(split.hard.some(r => /anchor SuperTrend opposite|timing=WAIT_ANCHOR/i.test(String(r)))).toBe(true);

    const fid = evaluateSignalFidelity({ row: { ...fused, trendFollow: tf }, side: 'LONG', mode: 'enforce' });
    expect(fid.blocked).toBe(true);
    expect(fid.reasons.some(r => /anchor SuperTrend opposite/i.test(String(r)))).toBe(true);
  });

  it('3) classifyPullbackVsReversal & deep monitor confirm SHORT reversal via trendFollow even when counterHtf caps score at 58', () => {
    const oppBoardRow = {
      symbol: 'XAU',
      side: 'SHORT',
      superScore: 58,
      triggerFired: true,
      dualAligned: true,
      context: { dir: -1 },
      triggerDir: -1,
      htfBias: 'BULLISH',
      trendFollow: {
        available: true,
        dir: -1,
        verdict: 'BEARISH',
        netScore: -42,
        isChop: false,
        levels: { stTrigDir: -1, stCtxDir: -1 },
      },
    };
    const clsConfirmed = classifyPullbackVsReversal({ side: 'LONG', boardRow: oppBoardRow, minPakkaScore: 65 });
    expect(clsConfirmed.confirmed).toBe(true);
    expect(clsConfirmed.verdict).toBe('CONFIRMED_REVERSAL');
    expect(clsConfirmed.trendFollowAgainst).toBe(true);

    const deepEval = evaluateActiveTradeDeepMonitor(
      {
        symbol: 'XAU',
        market: 'CRYPTO',
        side: 'LONG',
        entry: 3710,
        stopLoss: 3690,
        t1: 3735,
        t2: 3760,
        qty: 1,
        leverage: 10,
        openedAt: NOW - 180_000,
      },
      { ltp: 3705.6, boardRow: oppBoardRow, now: NOW, proExitPolicy: true },
    );
    expect(deepEval.reversalDetected).toBe(true);

    const mildPullbackRow = {
      symbol: 'XAU',
      side: 'SHORT',
      superScore: 58,
      triggerFired: false,
      context: { dir: 1 },
      triggerDir: -1,
      htfBias: 'BULLISH',
      trendFollow: {
        available: true,
        dir: -1,
        verdict: 'NEUTRAL',
        netScore: -12,
        isChop: true,
        levels: { stTrigDir: 1, stCtxDir: 1 },
      },
    };
    const clsPullback = classifyPullbackVsReversal({ side: 'LONG', boardRow: mildPullbackRow, minPakkaScore: 65 });
    expect(clsPullback.confirmed).toBe(false);
    expect(clsPullback.verdict).toBe('PULLBACK');
  });

  it('4) APX & SuperAgent exit/flip never-green (-0.22R) confirmed reversal early, while holding normal pullback', async () => {
    const apxNeverGreen = evaluateAdverseProtectiveExit({
      mode: 'enforce',
      side: 'LONG',
      currentR: -0.22,
      peakR: 0,
      contraTier: 0,
      boardFlipped: true,
      tp2Hit: false,
      adverseThresholdR: -0.35,
      neverGreenThresholdR: -0.20,
    });
    expect(apxNeverGreen.shouldExit).toBe(true);

    const apxWentGreenBeforeFlip = evaluateAdverseProtectiveExit({
      mode: 'enforce',
      side: 'LONG',
      currentR: -0.22,
      peakR: 0.45,
      contraTier: 0,
      boardFlipped: true,
      tp2Hit: false,
      adverseThresholdR: -0.35,
      neverGreenThresholdR: -0.20,
    });
    expect(apxWentGreenBeforeFlip.shouldExit).toBe(false);

    const apxUnconfirmedPullback = evaluateAdverseProtectiveExit({
      mode: 'enforce',
      side: 'LONG',
      currentR: -0.22,
      peakR: 0,
      contraTier: 0,
      boardFlipped: false,
      tp2Hit: false,
      adverseThresholdR: -0.35,
      neverGreenThresholdR: -0.20,
    });
    expect(apxUnconfirmedPullback.shouldExit).toBe(false);

    // Seed an AUTO XAU LONG paper trade with ucFlipReverse:false so we prove
    // superAgentMinimalLossExit's never-green (-0.20R) cut fires before -0.35R.
    const openedAt = NOW - 180_000;
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'paper',
        ucFlipReverse: false,
        superAgentEnabled: true,
        superAgentMinimalLossExit: true,
        superAgentMinLossR: -0.35,
        superAgentNeverGreenMinLossR: -0.20,
        pullbackReversalGate: 'enforce',
      },
      state: {
        book: [{
          symbol: 'XAU',
          market: 'CRYPTO',
          execMarket: 'FUTURES',
          side: 'LONG',
          entry: 3710,
          stopLoss: 3690,
          initialStopLoss: 3690,
          t1: 3735,
          t2: 3760,
          qty: 1,
          leverage: 10,
          score: 85,
          tier: 'ELITE',
          status: 'OPEN',
          executionMode: 'PAPER',
          autoTrade: true,
          openedBy: 'AUTO',
          paperId: 'paper-xau-1',
          openedAt,
          peakPrice: 3710,
        }],
      },
    });

    const closedCalls = [];
    const oppRow = {
      symbol: 'XAU',
      side: 'SHORT',
      superScore: 58,
      triggerFired: true,
      dualAligned: true,
      context: { dir: -1 },
      triggerDir: -1,
      htfBias: 'BULLISH',
      trendFollow: {
        available: true,
        dir: -1,
        verdict: 'BEARISH',
        netScore: -45,
        isChop: false,
        levels: { stTrigDir: -1, stCtxDir: -1 },
      },
    };
    const deps = {
      getBoardRow: () => oppRow,
      quotes: async () => ({ XAU: { price: 3705.6 } }),
      paper: {
        getPaperSummary: () => ({ open: [{ id: 'paper-xau-1', symbol: 'XAU', side: 'LONG', entry: 3710, stopLoss: 3690, target1: 3735, target2: 3760, qty: 1 }] }),
        evaluatePaper: () => ({}),
        closePaperTrade: (id, priceMap, reason) => {
          closedCalls.push({ id, priceMap, reason });
          return { ok: true };
        },
        updatePaperTradeStopLoss: () => ({}),
        updatePaperTradeTarget2: () => ({}),
      },
      notify: () => {},
    };

    // Normal pullback check first (board row NOT flipped)
    const holdRes = await mtfAutoSuperAgentManage({
      symbol: 'XAU',
      market: 'CRYPTO',
      ltp: 3705.6,
      velocityAdverse: false,
      tickAgeMs: 200,
      isRuntimeClock: false,
      now: NOW,
      p: {
        ...deps,
        getBoardRow: () => ({
          symbol: 'XAU',
          side: 'LONG',
          superScore: 76,
          context: { dir: 1 },
          triggerDir: 1,
          trendFollow: { available: true, dir: 1, verdict: 'BULLISH', netScore: 22, isChop: false, levels: { stTrigDir: 1 } },
        }),
      },
    });
    expect(holdRes.closed).toBeFalsy();
    expect(closedCalls).toHaveLength(0);

    // Confirmed reversal with never-green peakR=0 at -0.22R triggers minimal-loss cut early
    const cutRes = await mtfAutoSuperAgentManage({
      symbol: 'XAU',
      market: 'CRYPTO',
      ltp: 3705.6,
      velocityAdverse: false,
      tickAgeMs: 200,
      isRuntimeClock: false,
      now: NOW,
      p: deps,
    });
    expect(cutRes.closed).toBe(true);
    expect(cutRes.action).toBe('SUPER_AGENT_MINIMAL_LOSS_EXIT');
    expect(closedCalls).toHaveLength(1);
    expect(closedCalls[0].priceMap?.XAU?.price).toBe(3705.6);
  });

  it('5) Non-Core4 symbols (e.g., SOL / SUI) enforce the same chop block and never-green early reversal cut', async () => {
    const bullCtx = makeBullTape(120, MIN15, 100);
    const bullTrig = makeBullTape(120, MIN5, 110);
    const chop = makeChopCandles(80, 120);
    const tfChop = computeCryptoTrendFollow({
      symbol: 'SOL',
      contextTf: '15m',
      triggerTf: '5m',
      ctxCandles: chop,
      trigCandles: chop,
      liveLtp: 120,
    });
    const plan = buildPlanFromCandles({
      symbol: 'SOL',
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      side: 'LONG',
      ctxCandles: bullCtx,
      trigCandles: bullTrig,
      now: NOW,
    });
    plan.context.adx = 12;
    plan.trigger.broke = true;
    plan.trigger.dir = 1;
    plan.trigger.squeezeFired = false;

    const fused = fuseDualTf({
      symbol: 'SOL',
      market: 'CRYPTO',
      modeId: 'PRIMARY_5M',
      boardSig: { side: 'LONG', superIntel: { aiScore: 86 } },
      plan,
      trendFollow: tfChop,
    });
    expect(fused.superScore).toBeLessThanOrEqual(74);
    expect(fused.autoEligible).toBe(false);

    const openedAt = NOW - 180_000;
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'paper',
        ucFlipReverse: false,
        superAgentEnabled: true,
        superAgentMinimalLossExit: true,
        superAgentMinLossR: -0.35,
        superAgentNeverGreenMinLossR: -0.20,
        pullbackReversalGate: 'enforce',
      },
      state: {
        book: [{
          symbol: 'SUI',
          market: 'CRYPTO',
          execMarket: 'FUTURES',
          side: 'LONG',
          entry: 2.0,
          stopLoss: 1.9,
          initialStopLoss: 1.9,
          t1: 2.12,
          t2: 2.25,
          qty: 100,
          leverage: 10,
          score: 82,
          tier: 'STRONG',
          status: 'OPEN',
          executionMode: 'PAPER',
          autoTrade: true,
          openedBy: 'AUTO',
          paperId: 'paper-sui-1',
          openedAt,
          peakPrice: 2.0,
        }],
      },
    });
    const closed = [];
    const res = await mtfAutoSuperAgentManage({
      symbol: 'SUI',
      market: 'CRYPTO',
      ltp: 1.978,
      velocityAdverse: false,
      tickAgeMs: 150,
      isRuntimeClock: false,
      now: NOW,
      p: {
        getBoardRow: () => ({
          symbol: 'SUI',
          side: 'SHORT',
          superScore: 58,
          triggerFired: true,
          dualAligned: true,
          context: { dir: -1 },
          triggerDir: -1,
          htfBias: 'BULLISH',
          trendFollow: { available: true, dir: -1, verdict: 'BEARISH', netScore: -44, isChop: false, levels: { stTrigDir: -1 } },
        }),
        quotes: async () => ({ SUI: { price: 1.978 } }),
        paper: {
          getPaperSummary: () => ({ open: [{ id: 'paper-sui-1', symbol: 'SUI', side: 'LONG', entry: 2.0, stopLoss: 1.9, target1: 2.12, target2: 2.25, qty: 100 }] }),
          evaluatePaper: () => ({}),
          closePaperTrade: (id, priceMap, reason) => { closed.push({ id, priceMap, reason }); return { ok: true }; },
          updatePaperTradeStopLoss: () => ({}),
          updatePaperTradeTarget2: () => ({}),
        },
        notify: () => {},
      },
    });
    expect(res.closed).toBe(true);
    expect(res.action).toBe('SUPER_AGENT_MINIMAL_LOSS_EXIT');
    expect(closed).toHaveLength(1);
  });

  it('6) MTF_AUTO_DEFAULTS & mtfAutoTick open non-Core4 ELITE & STRONG signals from autoPoolRows in PAPER and LIVE', async () => {
    expect(MTF_AUTO_DEFAULTS.liquidUniverseRestrict).toBe(false);

    const makeReadyRow = (symbol, score, entry = 100) => ({
      ok: true,
      symbol,
      market: 'CRYPTO',
      assetClass: 'CRYPTO',
      quoteCcy: 'USDT',
      mode: 'PRIMARY_5M',
      holdMin: 90,
      side: 'LONG',
      superScore: score,
      tier: score >= 85 ? 'ELITE' : 'STRONG',
      ltp: entry,
      directionVerified: true,
      ensembleSignalAvailable: true,
      triggerFired: true,
      autoEligible: true,
      autoBlockers: [],
      dualAligned: true,
      tfFit: 'GOOD',
      counterTrend: false,
      counterHtf: false,
      trapVeto: false,
      zoneWallVeto: false,
      reversalRisk: false,
      boardSideConflict: false,
      directionCertificate: { version: 'direction-cert-v1', ok: true, blocked: false, side: 'LONG', orderSide: 'buy', pakka: true, verdict: 'VALID_PAKKA', reasons: [] },
      trigger: { broke: true, dir: 1 },
      context: { dir: 1, atrPct: 1.2 },
      trendFollow: { available: true, dir: 1, verdict: 'BULLISH', isChop: false, counterAnchor: false, entryTiming: { action: 'ENTER_NOW', allowAutoEntry: true, isLateOrExhausted: false } },
      // Gate-valid 2.5% stop (FUTURES stop-distance gate) + targets
      // rescaled to the same R:R as before (T1 1.2R, T2 2.5R).
      plan: { entry, stopLoss: +(entry * 0.975).toFixed(4), t1: +(entry + entry * 0.025 * 1.2).toFixed(4), t2: +(entry + entry * 0.025 * 2.5).toFixed(4), netRR: { t1: 1.2, t2: 2.5 } },
      asOf: NOW,
      builtAt: NOW,
    });
    const choppyCoreRow = (symbol) => ({
      ok: true, symbol, market: 'CRYPTO', side: 'LONG', superScore: 68, tier: 'ACTION',
      directionVerified: false, triggerFired: false, autoEligible: false, autoBlockers: ['ADX < 15 choppy'],
      ltp: 100, plan: { entry: 100, stopLoss: 97.5, t1: 102, t2: 104 },
    });

    const board = {
      ok: true,
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      holdMin: 90,
      minScore: 75,
      rows: [choppyCoreRow('BTC'), choppyCoreRow('ETH')],
      metalsRows: [choppyCoreRow('XAU'), choppyCoreRow('XAG')],
      autoPoolRows: [
        makeReadyRow('AVAX', 87, 32),   // ELITE mid-cap outside Core-4 & old liquidUniverse
        makeReadyRow('LINK', 81, 18),   // STRONG (80-84) mid-cap outside Core-4 & old liquidUniverse
      ],
    };

    // PAPER multi-trade tick: should open BOTH AVAX (ELITE) and LINK (STRONG)
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'paper',
        minScore: 75,
        autoStrongOnly: true,
        leanEntryLane: false,
        multiTradeMode: true,
        maxConcurrentTrades: 3,
        maxOpenPositions: 3,
        walletAmountINR: 10000,
        desks: { india: false, crypto: true },
        preEntryRecheck: 'off',
        mcOddsGate: 'off',
        breakoutConfirmGate: 'off',
        lateWaveGate: 'off',
        entryTimingGuard: 'off',
        signalFidelity: 'off',
      },
    });
    const openedPaper = [];
    const paperDeps = {
      boards: { CRYPTO: board },
      quotes: { AVAX: 32, LINK: 18, BTC: 90000, ETH: 3000 },
      usdtQuotes: new Map([['AVAX', 32], ['LINK', 18]]),
      fx: 84,
      paper: {
        getPaperSummary: () => ({ open: [] }),
        openPaperTrade: (opts) => {
          openedPaper.push(opts.symbol);
          return { ok: true, trade: { id: `p-${opts.symbol}`, ...opts } };
        },
      },
      now: NOW,
    };
    const outPaper = await mtfAutoTick(paperDeps);
    expect(outPaper.opened.length).toBe(2);
    expect(openedPaper).toEqual(expect.arrayContaining(['AVAX', 'LINK']));

    // LIVE mode (score 81 STRONG mid-cap ONDO outside old 6-coin liquidUniverse): should open LIVE!
    __resetMtfAutoForTests({
      config: {
        enabled: true,
        executionMode: 'live',
        minScore: 75,
        autoStrongOnly: true,
        leanEntryLane: false,
        multiTradeMode: false,
        maxOpenPositions: 1,
        walletAmountINR: 10000,
        riskPerTradePct: 1,
        maxLeverage: 10,
        maxWalletDeployPct: 100,
        dailyLossPct: 1.5,
        riskCapsAcknowledged: true,
        riskCapsAckPhrase: 'I ACCEPT THE RISK CAPS',
        desks: { india: false, crypto: true },
        preEntryRecheck: 'off',
        mcOddsGate: 'off',
        breakoutConfirmGate: 'off',
        lateWaveGate: 'off',
        entryTimingGuard: 'off',
        signalFidelity: 'off',
      },
    });
    const openedLive = [];
    const liveBoard = {
      ok: true,
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      holdMin: 90,
      minScore: 75,
      rows: [choppyCoreRow('BTC')],
      autoPoolRows: [makeReadyRow('ONDO', 81, 1.5)],
    };
    const outLive = await mtfAutoTick({
      boards: { CRYPTO: liveBoard },
      quotes: { ONDO: 1.5, BTC: 90000 },
      usdtQuotes: new Map([['ONDO', 1.5]]),
      fx: 84,
      siteLiveActive: true,
      siteLiveByDesk: { crypto: true, india: false },
      walletEquityINR: 10000,
      liveExecute: async (opts) => {
        openedLive.push(opts.symbol);
        return { ok: true, id: `live-${opts.symbol}`, positionId: `pos-${opts.symbol}`, leverage: opts.leverage, filled: true };
      },
      paper: {
        getPaperSummary: () => ({ open: [] }),
        openPaperTrade: (opts) => ({ ok: true, trade: { id: `p-${opts.symbol}`, ...opts } }),
      },
      now: NOW,
    });
    expect(openedLive).toEqual(['ONDO']);
    expect(outLive.opened.length).toBe(1);
  });

  it('7) buildDualRow & signalRecheck support non-Core4 STRONG/ELITE crypto symbols while keeping NVDA equity-sim excluded', async () => {
    const bullCtx = makeBullTape(120, MIN15, 1.5);
    const bullTrig = makeBullTape(120, MIN5, 1.6);
    const suiRow = await buildDualRow({
      symbol: 'SUI',
      market: 'CRYPTO',
      boardSig: null,
      modeId: 'INTRADAY',
      holdMin: 45,
      candlesFor: async (_s, tf) => (tf === '15m' ? bullCtx : bullTrig),
    });
    expect(suiRow.ok).toBe(true);
    if (suiRow.superScore >= 80 && suiRow.directionVerified && suiRow.triggerFired && !suiRow.counterHtf) {
      expect(suiRow.ensembleSignalAvailable).toBe(true);
    }

    __resetSignalRecheckForTests();
    startSignalRecheckLoop({
      getSignals: async () => ({ signals: [] }),
      getMtfDualBoards: async () => [{
        market: 'CRYPTO',
        mode: 'PRIMARY_5M',
        rows: [{
          ok: true, symbol: 'BTC', market: 'CRYPTO', assetClass: 'CRYPTO', side: 'LONG',
          tier: 'ELITE', superScore: 89, ltp: 90000, trapVeto: false, zoneWallVeto: false, reversalRisk: false,
          plan: { entry: 90000, stopLoss: 87750, t1: 91500, t2: 93000 },
        }],
        autoPoolRows: [{
          ok: true, symbol: 'SUI', market: 'CRYPTO', assetClass: 'CRYPTO', side: 'LONG',
          tier: 'STRONG', superScore: 82, ltp: 2.1, trapVeto: false, zoneWallVeto: false, reversalRisk: false,
          plan: { entry: 2.1, stopLoss: 2.0475, t1: 2.18, t2: 2.26 },
        }],
        equitySimRows: [{
          ok: true, symbol: 'NVDA', market: 'CRYPTO', assetClass: 'EQUITY_SIM', side: 'SHORT',
          tier: 'STRONG', superScore: 82, ltp: 140, trapVeto: false, zoneWallVeto: false, reversalRisk: false,
          plan: { entry: 140, stopLoss: 143.5, t1: 136, t2: 132 },
        }],
      }],
      fetchLtp: async () => new Map([['BTC', { price: 90100 }], ['SUI', { price: 2.11 }], ['NVDA', { price: 139.5 }]]),
    });
    await recheckTick(NOW);
    const watchedSyms = (signalRecheckStatus().rows || []).map(w => w.symbol);
    expect(watchedSyms).toContain('BTC');
    expect(watchedSyms).toContain('SUI');
    expect(watchedSyms).not.toContain('NVDA');
    __resetSignalRecheckForTests();
  });
});
