// ============================================================
// test/lateEntrySupplyV21530.test.ts — v21.53.0 LATE-INTO-SUPPLY GUARD
// ------------------------------------------------------------
// Regression lock for the OP #455 failure (2026-12-18):
//   LONG @ 0.065306 was opened while price sat just under the prior
//   36-bar high after ~6 ATR of travel from the range low. EMA distance
//   was small (EMA had caught up), RSI ~61 and barsInTrend had reset on a
//   shallow pullback — so every old "early / not extended" check passed and
//   the board printed 99 ELITE ("ultra-fast early trend ignition"). Price
//   then rolled over from the resistance it was bought into.
//
// The fix reads STRUCTURE ROOM (range position + run-up + room left to the
// prior extreme) and treats "last ~18% of range, under the extreme, no
// confirmed break" as LATE INTO SUPPLY — never early ignition, never ELITE.
// ============================================================
import { describe, it, expect } from 'vitest';
import { readContext, readTrigger } from '../server/ai/tradePlanner.js';
import { computeCryptoTrendFollow } from '../server/ai/cryptoTrendEngine.js';
import { fuseDualTf } from '../server/ai/mtfDualBoard.js';
import { evaluateWaveRoom, describeWaveRoom } from '../server/ai/waveRoom.js';

interface C { time: number; open: number; high: number; low: number; close: number; volume: number }

/** Rising series whose last ~10 bars consolidate under a prior high. */
function series({ n = 90, start = 100, step = 0.12, liveClose = 109.7 }: {
  n?: number; start?: number; step?: number; liveClose?: number | null;
} = {}): C[] {
  const out: C[] = [];
  const t0 = 1_760_000_000_000;
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    let c = start + i * step;
    if (i >= n - 10) c = start + (n - 11) * step + ((i % 2) ? -0.15 : 0.15);
    const h = Math.max(o, c) + 0.25;
    const l = Math.min(o, c) - 0.25;
    out.push({ time: t0 + i * 300_000, open: o, high: h, low: l, close: c, volume: 1000 + (i % 5) * 80 });
    p = c;
  }
  if (liveClose != null) {
    const last = out[out.length - 1];
    last.close = liveClose;
    last.high = Math.max(last.open, last.close) + 0.15;
    last.low = Math.min(last.open, last.close) - 0.15;
  }
  return out;
}

/** Symmetric falling series for SHORT checks. */
function shortSeries(liveClose = 100.3): C[] {
  return series({ liveClose: null }).map((c) => ({
    ...c,
    open: 200 - c.open,
    high: 200 - c.low,
    low: 200 - c.high,
    close: 200 - c.close,
  })).map((c, i, arr) => (i === arr.length - 1
    ? { ...c, close: liveClose, high: Math.max(c.open, liveClose) + 0.15, low: Math.min(c.open, liveClose) - 0.15 }
    : c));
}

function planFixture(over: Record<string, unknown> = {}) {
  return {
    ok: true, symbol: 'OP', market: 'CRYPTO', mode: 'PRIMARY_5M',
    side: 'LONG', dir: 1, bias: 'LONG', grade: 'A', confidence: 82,
    alignedWithContext: true, counterTrend: false, triggerFired: true,
    context: {
      dir: 1, score: 96, trend: 'UP', structure: 'HH-HL', adx: 22, rsi: 57,
      atrPct: 1.27, barsInTrend: 4, earlyIgnition: true, exhausted: false,
      lateIntoSupply: false, waveRoom: {},
    },
    trigger: {
      score: 82, broke: true, volRatio: 0.8, bodyPct: 63, rsi: 57, macdHist: 0.4,
      overextended: false, reversalRisk: false, pullbackReclaim: true,
      earlyIgnition: true, lateIntoSupply: false, waveRoom: {}, patterns: [],
    },
    plan: { entry: 0.0653, stopLoss: 0.0639, t1: 0.0674, t2: 0.0689, netRR: { t1: 1.5, t2: 2.5 } },
    tfFit: { verdict: 'OK', ratioT1: 1.1, note: 'ok' },
    costs: { costR: 0.15, roundTripPct: 0.08 },
    worldIndicators: {
      alignedCount: 7, totalCount: 8, aligned8Count: 7, total8Count: 8,
      confluencePct: 88, estimatedWinRatePct: 68, directionVerified: true,
      trapVeto: false, zoneWallVeto: false,
    },
    checklist: [], warnings: [], timePlan: {},
    ...over,
  };
}

const snap = { ok: true, consensus: 'BULLISH', agreementPct: 83, phase: 'TREND-ALIGNED', htfBias: 'BULLISH', ltfTrigger: 'BULLISH', timeframes: [] };
const boardSig = { symbol: 'OP', side: 'LONG', superIntel: { aiScore: 78, tier: 'ACTION' }, grade: 'ACTION', confidence: 72 };

describe('v21.53.0 — evaluateWaveRoom (pure)', () => {
  it('LONG just under the prior high after a full run is late into supply', () => {
    const w = evaluateWaveRoom({ bars: series(), side: 'LONG', atr: 0.5, spot: 109.7 });
    expect(w.available).toBe(true);
    expect(w.brokeOut).toBe(false);
    expect(w.progressPct).toBeGreaterThanOrEqual(82);
    expect(w.roomAtr).toBeLessThanOrEqual(0.9);
    expect(w.lateIntoSupply).toBe(true);
    expect(describeWaveRoom(w)).toMatch(/late into prior 36-bar high/);
  });

  it('LONG that actually breaks the prior high is NOT late', () => {
    const w = evaluateWaveRoom({ bars: series({ liveClose: 110.6 }), side: 'LONG', atr: 0.5, spot: 110.6 });
    expect(w.brokeOut).toBe(true);
    expect(w.lateIntoSupply).toBe(false);
  });

  it('LONG mid-range is NOT late', () => {
    const w = evaluateWaveRoom({ bars: series({ liveClose: 103 }), side: 'LONG', atr: 0.5, spot: 103 });
    expect(w.progressPct).toBeLessThan(82);
    expect(w.lateIntoSupply).toBe(false);
  });

  it('SHORT just above the prior low after a full dump is late into supply', () => {
    const bars = shortSeries(90.3);
    const w = evaluateWaveRoom({ bars, side: 'SHORT', atr: 0.5, spot: 90.3 });
    expect(w.side).toBe('SHORT');
    expect(w.lateIntoSupply).toBe(true);
  });

  it('SHORT that breaks the prior low is NOT late', () => {
    const bars = shortSeries(89.4);
    const w = evaluateWaveRoom({ bars, side: 'SHORT', atr: 0.5, spot: 89.4 });
    expect(w.brokeOut).toBe(true);
    expect(w.lateIntoSupply).toBe(false);
  });

  it('missing/short data fails open', () => {
    const w = evaluateWaveRoom({ bars: series().slice(0, 5), side: 'LONG', atr: 0.5, spot: 109 });
    expect(w.available).toBe(false);
    expect(w.lateIntoSupply).toBe(false);
    expect(evaluateWaveRoom({ bars: series(), side: null }).lateIntoSupply).toBe(false);
  });
});

describe('v21.53.0 — context/trigger reads', () => {
  it('readContext stamps lateIntoSupply + exhausted and refuses earlyIgnition', () => {
    const ctx = readContext(series());
    expect(ctx).toBeTruthy();
    expect(ctx.dir).toBe(1);
    expect(ctx.lateIntoSupply).toBe(true);
    expect(ctx.exhausted).toBe(true);
    expect(ctx.earlyIgnition).toBe(false);
    expect(ctx.waveRoom?.progressPct).toBeGreaterThanOrEqual(82);
  });

  it('readContext does NOT stamp lateIntoSupply on a real breakout', () => {
    const ctx = readContext(series({ liveClose: 110.6 }));
    expect(ctx.lateIntoSupply).toBe(false);
  });

  it('readTrigger turns late supply into reversal risk and no pullback-reclaim', () => {
    const trig = readTrigger(series(), 'LONG');
    expect(trig).toBeTruthy();
    expect(trig.lateIntoSupply).toBe(true);
    expect(trig.reversalRisk).toBe(true);
    expect(trig.pullbackReclaim).toBe(false);
    expect(trig.earlyIgnition).toBe(false);
    expect(trig.broke).toBe(false);
  });
});

describe('v21.53.0 — trend-follow timing', () => {
  it('flags LATE_EXHAUSTED instead of PULLBACK_READY under the prior high', () => {
    const bars = series();
    const tf = computeCryptoTrendFollow({
      symbol: 'OP', contextTf: '5m', triggerTf: '5m',
      ctxCandles: bars, trigCandles: bars, liveLtp: 109.7,
    });
    expect(tf.available).toBe(true);
    expect(tf.entryTiming.action).toBe('LATE_EXHAUSTED');
    expect(tf.entryTiming.isLateOrExhausted).toBe(true);
    expect(tf.entryTiming.allowAutoEntry).toBe(false);
    expect(String(tf.entryTiming.exhaustionReasons?.[0] || '')).toMatch(/late into prior 36-bar high/i);
  });
});

describe('v21.53.0 — board score cap', () => {
  it('a late-into-supply plan cannot print ELITE/auto-eligible', () => {
    const lateRoom = {
      available: true, lateIntoSupply: true, side: 'LONG',
      lookback: 36, progressPct: 95.4, runAtr: 5.47, roomAtr: 0.27,
      prevHigh: 0.0655, prevLow: 0.0639, brokeOut: false,
    };
    const plan = planFixture({
      context: { ...planFixture().context, exhausted: true, lateIntoSupply: true, waveRoom: lateRoom },
      trigger: { ...planFixture().trigger, lateIntoSupply: true, waveRoom: lateRoom },
    });
    const f = fuseDualTf({ symbol: 'OP', market: 'CRYPTO', boardSig, plan, snap, modeId: 'PRIMARY_5M' });
    expect(f.superScore).toBeLessThanOrEqual(64);
    expect(f.autoEligible).toBe(false);
    expect(f.drivers.some((d: string) => d.includes('early trend ignition'))).toBe(false);
    expect(f.gates.some((g: string) => /late into overhead supply|exhausted/i.test(g))).toBe(true);
  });

  it('the same plan without the late flag still scores STRONG/ELITE (control)', () => {
    const plan = planFixture({
      context: { ...planFixture().context, exhausted: false, lateIntoSupply: false, waveRoom: {} },
      trigger: { ...planFixture().trigger, lateIntoSupply: false, waveRoom: {} },
    });
    const f = fuseDualTf({ symbol: 'OP', market: 'CRYPTO', boardSig, plan, snap, modeId: 'PRIMARY_5M' });
    expect(f.superScore).toBeGreaterThanOrEqual(75);
    expect(f.autoEligible).toBe(true);
  });
});
