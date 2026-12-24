// ============================================================
// test/autoPaperGatesV21570.test.ts — v21.57.0 AUTO PAPER GATE UNBLOCK
// ------------------------------------------------------------
// Live evidence (2026-12-23): CoinDCX auto PAPER was ON (enabled, paper,
// crypto desk) yet 0 trades opened in a day while 9 earlier ones had.
// shadowStats showed every quality gate at 100% wouldBlock. The gates
// themselves were mathematically broken, not the market:
//
//   1. MC-odds gate resampled returns independently (drift destroyed) and
//      booked against T2 (2R) while closeAtTp1 books at T1 (1.15R) — every
//      planner ticket measured ev -0.22R / pStop 64% and died. Block-bootstrap
//      + T1 booking + stopHeavy-only-when-fee-negative fixes this.
//   2. Breakout-confirm staleness (60m) made a 15m/1h confirming bar stale
//      by construction. Clamped to 2× bar interval.
//   3. Structure-break buffer was 0.05×ATR (a 0.35×ATR wick fired it).
//      Now 0.5×ATR — genuine loss only.
//   4. BREAKOUT_SQUEEZE validRegimes excluded HIGH_VOL — the expansion
//      regime a squeeze breakout expands into.
//   5. Stop-floor judged SWING rows against 1h context ATR, not the 15m
//      trigger ATR the stop is sized off. Board row now carries trigger ATR.
//
// These tests pin the fixed behaviour so a future gate "tightening"
// cannot silently brick the paper lane again.
// ============================================================
import { describe, it, expect } from 'vitest';
import {
  evaluateMonteCarloOddsGate,
  evaluateBreakoutConfirmGate,
} from '../server/ai/entryGates.js';
import { preEntryRecheck } from '../server/ai/preEntryGate.js';
import { evaluateFamilyFit, FAMILIES } from '../server/ai/signalFamilies.js';

interface CandleRow { time: number; open: number; high: number; low: number; close: number; volume: number }

/** Deterministic mulberry-style tape: `drift` per bar + symmetric vol. */
function tape(n: number, drift: number, vol: number, seed0 = 99): CandleRow[] {
  let seed = seed0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const closes: number[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) { p *= 1 + (rnd() - 0.5) * vol + drift; closes.push(p); }
  return closes.map((c, i) => ({
    time: Date.now() - (n - i) * 900_000, open: c, high: c * 1.005, low: c * 0.995, close: c, volume: 100,
  }));
}

const plannerRow = (candles: CandleRow[]) => {
  const entry = candles.at(-1).close;
  return {
    side: 'LONG', market: 'CRYPTO', execMarket: 'FUTURES',
    plan: { entry, stopLoss: entry * 0.98, t1: entry * 1.02185, t2: entry * 1.038 },
  };
};

describe('v21.57.0 — MC-odds gate prices the tape it was given', () => {
  it('a trending tape (drift +0.04%/bar) PASSES — drift is no longer shuffled away', () => {
    const candles = tape(200, 0.0004, 0.02);
    const r = evaluateMonteCarloOddsGate({ row: plannerRow(candles), candles, mode: 'enforce' });
    expect(r.available).toBe(true);
    expect(r.evRealisticR).toBeGreaterThan(0);
    expect(r.wouldBlock).toBe(false);
    expect(r.blocked).toBe(false);
  });

  it('a flat-mean tape still blocks (no fabricated edge)', () => {
    const candles = tape(200, 0, 0.02);
    const r = evaluateMonteCarloOddsGate({ row: plannerRow(candles), candles, mode: 'enforce' });
    expect(r.wouldBlock).toBe(true);
    expect(r.evRealisticR).toBeLessThan(0);
  });

  it('a falling tape blocks a LONG (direction honesty preserved)', () => {
    const candles = tape(200, -0.0004, 0.02);
    const r = evaluateMonteCarloOddsGate({ row: plannerRow(candles), candles, mode: 'enforce' });
    expect(r.wouldBlock).toBe(true);
  });

  it('stopHeavy does not fire on a fee-positive ticket just because pStop > pTarget', () => {
    // stop closer than target → pStop > pTarget is expected; only ev <= 0
    // with a stop rate over the cap is a genuine stop-outcome dominance.
    const candles = tape(200, 0.0004, 0.02);
    const r = evaluateMonteCarloOddsGate({ row: plannerRow(candles), candles, mode: 'enforce' });
    expect(r.evRealisticR).toBeGreaterThan(0);
    expect(r.reason).toBe('odds-ok');
  });
});

describe('v21.57.0 — breakout-confirm staleness is TF-relative', () => {
  const row = { side: 'LONG', execMarket: 'FUTURES', plan: { entry: 100 } };
  it('a 15m confirming bar 30 min old is fresh (not stale by construction)', () => {
    const r = evaluateBreakoutConfirmGate({
      row,
      candles: [
        { time: Date.now() - 45 * 60_000, close: 98 },
        { time: Date.now() - 30 * 60_000, close: 101 },
      ],
      mode: 'enforce', freshMin: 60, now: Date.now(),
    });
    expect(r.wouldBlock).toBe(false);
    expect(r.reason).toBe('confirmed');
  });

  it('a genuinely stale confirming bar still blocks', () => {
    const r = evaluateBreakoutConfirmGate({
      row,
      candles: [
        { time: Date.now() - 240 * 60_000, close: 98 },
        { time: Date.now() - 200 * 60_000, close: 101 }, // 200m old, 15m bars
      ],
      mode: 'enforce', freshMin: 60, now: Date.now(),
    });
    expect(r.wouldBlock).toBe(true);
    expect(r.reason).toBe('confirm-bar-stale');
  });
});

describe('v21.57.0 — structure break needs a genuine loss', () => {
  const row = {
    side: 'LONG', triggerFired: true, triggerLevel: 0.0633,
    plan: { entry: 0.063, stopLoss: 0.062, t1: 0.0642, t2: 0.065 },
    context: { atrPct: 1.61 },
  };
  it('OP live case: 0.35×ATR dip below trigger level is NOT a structure break', () => {
    const r = preEntryRecheck({ row, side: 'LONG', livePrice: 0.06294, now: Date.now() });
    expect(r.blockers.join(' ')).not.toMatch(/structure break/);
    expect(r.state).not.toBe('STRUCTURE_BREAK');
  });

  it('a >0.5×ATR loss below the trigger level still blocks', () => {
    const r = preEntryRecheck({ row, side: 'LONG', livePrice: 0.0623, now: Date.now() });
    expect(r.blockers.join(' ')).toMatch(/structure break/);
  });
});

describe('v21.57.0 — BREAKOUT_SQUEEZE expands into HIGH_VOL', () => {
  it('HIGH_VOL is a valid regime for BREAKOUT_SQUEEZE', () => {
    expect(FAMILIES.BREAKOUT_SQUEEZE.validRegimes).toContain('HIGH_VOL');
  });

  it('familyFit does not block a HIGH_VOL squeeze breakout', () => {
    const fit = evaluateFamilyFit({
      row: {
        family: 'BREAKOUT_SQUEEZE', superScore: 90,
        context: { adx: 30, atrPct: 2.6, er: 0.5, squeezeFired: true },
        trigger: { dir: 1, volRatio: 2.0 },
      },
      side: 'LONG', family: 'BREAKOUT_SQUEEZE', mode: 'enforce', score: 90,
    });
    // regimeOf reads row.regime / context-derived regime; force HIGH_VOL via atrPct
    expect(fit.wouldBlock).toBe(false);
  });
});
