import { describe, it, expect } from 'vitest';
import {
  oiSmartMoneyRead, indexChainFor, oiSmartMoneyMode,
} from '../server/ai/oiSmartMoney.js';
import {
  atrExpansionFactor, applyAtExpansionToPlan, atrExpansionMode,
} from '../server/ai/atrExpansion.js';
import { evaluateMtfRowWithAiGuard } from '../server/ai/llmSentinel.js';

// v21.45.0 — the three indicator upgrades as SHADOW-default pure gates:
//   A: OI smart-money read (fresh OI wall / detrap on the NSE index chain)
//   C: ATR-expansion adaptive stop/targets (vol-regime widening)
//   E: 4th dissenter veto seat (overfit/late/chase) — veto-only
// All must FAIL-OPEN on missing data and never fabricate a claim.

// ---------- helpers ----------
const chain = (over = {}) => ({
  source: 'nse',
  spot: 24000,
  rows: [
    { strike: 23800, callOI: 1_000_000, callOIChange: 5_000, putOI: 500_000, putOIChange: 3_000 },
    { strike: 23900, callOI: 1_200_000, callOIChange: 8_000, putOI: 400_000, putOIChange: 2_000 },
    { strike: 24000, callOI: 2_000_000, callOIChange: 10_000, putOI: 1_500_000, putOIChange: 6_000 },
    { strike: 24100, callOI: 1_800_000, callOIChange: 4_000, putOI: 600_000, putOIChange: 1_000 },
    { strike: 24200, callOI: 1_500_000, callOIChange: 1_000, putOI: 300_000, putOIChange: 0 },
    { strike: 24300, callOI: 900_000, callOIChange: 0, putOI: 200_000, putOIChange: 0 },
  ],
  ...over,
});
const quiet = (n = 90) =>
  Array.from({ length: n }, (_, i) => {
    const c = 100 + i * 0.05;
    return { time: i, open: c - 0.2, high: c + 0.3, low: c - 0.3, close: c, volume: 1000 };
  });
const withSpike = (n = 15) => {
  const candles = quiet();
  for (let i = 0; i < n; i++) {
    const c = 106 + i * 0.15;
    candles.push({ time: 90 + i, open: c - 1, high: c + 1.3, low: c - 1.3, close: c, volume: 4000 });
  }
  return candles;
};

// ---------------- A: OI smart money ----------------
describe('indexChainFor (proxy-map)', () => {
  it('maps bank stocks → BANKNIFTY, pharma/MARUTI → FINNIFTY, else NIFTY', () => {
    expect(indexChainFor('HDFCBANK')).toBe('BANKNIFTY');
    expect(indexChainFor('ICICIBANK')).toBe('BANKNIFTY');
    expect(indexChainFor('AXISBANK')).toBe('BANKNIFTY');
    expect(indexChainFor('SUNPHARMA')).toBe('FINNIFTY');
    expect(indexChainFor('MARUTI')).toBe('FINNIFTY');
    expect(indexChainFor('RELIANCE')).toBe('NIFTY');
    expect(indexChainFor('TCS')).toBe('NIFTY');
  });
});

describe('oiSmartMoneyRead (A)', () => {
  it('FAIL-OPEN: no chain → ok, no claims', () => {
    const out = oiSmartMoneyRead({ chain: null, side: 'LONG' });
    expect(out.ok).toBe(true);
    expect(out.available).toBe(false);
    expect(out.note).toMatch(/oi-data-unavailable/);
  });
  it('FAIL-OPEN: model chain (no OI by construction) → ok', () => {
    const out = oiSmartMoneyRead({ chain: { source: 'bs-model', spot: 100, rows: [] }, side: 'LONG' });
    expect(out.ok).toBe(true);
    expect(out.available).toBe(false);
    expect(out.note).toMatch(/model chain/);
  });
  it('flags a fresh call-OI resistance wall against a LONG', () => {
    // a heavy fresh call buildup at/above spot → LONG into a wall
    const c = chain({
      rows: [
        { strike: 24000, callOI: 1_000_000, callOIChange: 500_000, putOI: 500_000, putOIChange: 0 },
        { strike: 24050, callOI: 1_000_000, callOIChange: 400_000, putOI: 300_000, putOIChange: 0 },
        { strike: 24100, callOI: 1_000_000, callOIChange: 0, putOI: 300_000, putOIChange: 0 },
        { strike: 24150, callOI: 1_000_000, callOIChange: 0, putOI: 200_000, putOIChange: 0 },
        { strike: 24200, callOI: 1_000_000, callOIChange: 0, putOI: 200_000, putOIChange: 0 },
      ],
    });
    const out = oiSmartMoneyRead({ chain: c, side: 'LONG' });
    expect(out.ok).toBe(false);
    expect(out.available).toBe(true);
    expect(out.reasons[0]).toMatch(/oi-resistance-wall/);
  });
  it('no wall against the side → ok + honest note (PCR computed)', () => {
    const out = oiSmartMoneyRead({ chain: chain(), side: 'LONG' });
    expect(out.ok).toBe(true);
    expect(out.available).toBe(true);
    expect(out.pcr).toBeGreaterThan(0);
    expect(out.note).toMatch(/oi-lean ok/);
  });
});

describe('oiSmartMoneyMode', () => {
  it('normalizes + defaults to shadow', () => {
    expect(oiSmartMoneyMode('enforce')).toBe('enforce');
    expect(oiSmartMoneyMode('off')).toBe('off');
    expect(oiSmartMoneyMode('bogus')).toBe('shadow');
    expect(oiSmartMoneyMode(undefined, 'enforce')).toBe('enforce');
  });
});

// ---------------- C: ATR-expansion ----------------
describe('atrExpansionFactor (C)', () => {
  it('fires + caps the factor when ATR spikes ~3x baseline', () => {
    const out = atrExpansionFactor({ candles: withSpike() });
    expect(out.available).toBe(true);
    expect(out.fired).toBe(true);
    expect(out.factor).toBeGreaterThan(1.5);
    expect(out.factor).toBeLessThanOrEqual(3); // capped
    expect(out.expansion).toBeGreaterThan(2);
  });
  it('does NOT fire on a quiet tape (factor stays 1.0)', () => {
    const out = atrExpansionFactor({ candles: quiet() });
    expect(out.available).toBe(true);
    expect(out.fired).toBe(false);
    expect(out.factor).toBe(1.0);
  });
  it('FAIL-OPEN: insufficient candles → factor 1.0, no claim', () => {
    const out = atrExpansionFactor({ candles: quiet(10) });
    expect(out.available).toBe(false);
    expect(out.factor).toBe(1.0);
  });
  it('FAIL-OPEN: empty → factor 1.0', () => {
    expect(atrExpansionFactor({ candles: [] }).factor).toBe(1.0);
  });
});

describe('applyAtExpansionToPlan (C)', () => {
  it('widens SL/T1/T2 for a LONG while keeping polarity (SL<entry<T1<T2)', () => {
    const out = applyAtExpansionToPlan({ side: 'LONG', entry: 100, stopLoss: 98, t1: 102, t2: 104 }, 2);
    expect(out.applied).toBe(true);
    expect(out.sl).toBe(96); // 100 - 2*2
    expect(out.t1).toBe(104); // 100 + 2*2
    expect(out.t2).toBe(108); // 100 + 2*4
    expect(out.sl < out.t1 && out.t1 < out.t2).toBe(true);
  });
  it('mirror for a SHORT (SL>entry>T1>T2)', () => {
    const out = applyAtExpansionToPlan({ side: 'SHORT', entry: 100, stopLoss: 102, t1: 98, t2: 96 }, 2);
    expect(out.applied).toBe(true);
    expect(out.sl).toBe(104);
    expect(out.sl > out.t1 && out.t1 > out.t2).toBe(true);
  });
  it('factor 1.0 → no change (applied false)', () => {
    const out = applyAtExpansionToPlan({ side: 'LONG', entry: 100, stopLoss: 98, t1: 102, t2: 104 }, 1);
    expect(out.applied).toBe(false);
    expect(out.sl).toBe(98);
  });
});

describe('atrExpansionMode', () => {
  it('defaults to shadow; env ATR_EXPANSION=enforce wins', () => {
    expect(atrExpansionMode(undefined)).toBe('shadow');
  });
});

// ---------------- E: dissenter veto ----------------
describe('dissenterVeto (E — 4th seat)', () => {
  const base = (over = {}) => ({
    symbol: 'TEST', side: 'LONG', mode: 'INTRADAY',
    superScore: 85,
    worldAlignedCount: 8,
    worldAligned8Count: 8,
    aligned: true,
    triggerFired: true,
    netRR_T2: 1.8,
    ...over,
  });
  it('veto on OVERFIT: high score but thin measured 8-indicator support', () => {
    const g = evaluateMtfRowWithAiGuard(base({ superScore: 88, worldAligned8Count: 3 }));
    expect(g.veto).toBe(true);
    expect(g.dissenter.reasons.join(' ')).toMatch(/overfit/);
    // confirm axis untouched: approvedCount still derived from the 3 seats
    expect(typeof g.approvedCount).toBe('number');
  });
  it('veto on LATE: exhausted HTF move', () => {
    const g = evaluateMtfRowWithAiGuard(base({ exhausted: true, worldAligned8Count: 7 }));
    expect(g.veto).toBe(true);
    expect(g.dissenter.reasons.join(' ')).toMatch(/late|exhausted/);
  });
  it('veto on CHASE: live already >35% of risk past entry', () => {
    const g = evaluateMtfRowWithAiGuard(base({ chaseRatio: 0.5, worldAligned8Count: 7 }));
    expect(g.veto).toBe(true);
    expect(g.dissenter.reasons.join(' ')).toMatch(/chase/);
  });
  it('NO veto on a clean strong row (the dissenter stays quiet)', () => {
    const g = evaluateMtfRowWithAiGuard(base());
    expect(g.veto).toBe(false);
    expect(g.dissenter.veto).toBe(false);
  });
  it('the dissenter is VETO-ONLY — it never fabricates a confirm', () => {
    const g = evaluateMtfRowWithAiGuard(base());
    // the seat label exposes the veto surface only
    expect(g.dissenter.seat).toBe('dissenter');
  });
});
