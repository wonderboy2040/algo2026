import { describe, it, expect } from 'vitest';
import {
  evaluateLiquidityCascade,
  correlatedExposureGate,
  swingLevels,
  LIQUIDITY_CASCADE_DEFAULTS,
} from '../server/ai/liquidityCascade.js';

// v21.44.3 [IMPROVEMENT B + D] — the two new pure entry-quality gates.
// B (liquidity cascade) and D (cross-desk correlated exposure) are
// SHADOW-default measure-only votes: they must FAIL-OPEN on missing data
// and only flag real evidence. The auto lane joins them to the v21.44.0
// quality consensus, so a single new-gate flag can never brick a live
// entry on its own (consensus=2 needs a second agreeing gate).

const C = (o: Record<string, unknown> = {}) => [
  { high: 101, low: 99, close: 100, time: 0, volume: 100 },
  { high: 103, low: 100, close: 102, time: 1, volume: 120 },
  { high: 105, low: 102, close: 104, time: 2, volume: 150 },
  { high: 107, low: 104, close: 106, time: 3, volume: 180 },
  { high: 109, low: 106, close: 108, time: 4, volume: 210 },
  { high: 111, low: 108, close: 110, time: 5, volume: 240 },
  { high: 113, low: 110, close: 112, time: 6, volume: 270 },
  { high: 115, low: 112, close: 114, time: 7, volume: 300 },
  { high: 116, low: 114, close: 115, time: 8, volume: 320 },
  { ...o },
];

describe('swingLevels (structure truth)', () => {
  it('computes the 8×15m swing high/low from recent closed candles', () => {
    const bars = Array.from({ length: 20 }, (_, i) => ({ high: 100 + i, low: 98 + i, close: 99 + i }));
    const sw = swingLevels(bars, 8);
    // last 8 bars: highs 98..105 (i=12..19 → high=112..119)? recompute: bar i high=100+i, i=12..19 → 112..119
    expect(sw?.n).toBe(8);
    expect(sw?.hi).toBe(119);
    expect(sw?.lo).toBe(110);
  });
  it('returns null when < 2 candles (fail-open)', () => {
    expect(swingLevels([])).toBeNull();
    expect(swingLevels([C({} as never)])).toBeNull();
  });
});

describe('evaluateLiquidityCascade (B)', () => {
  it('PASS: healthy impulse + price respecting structure + no exhaustion', () => {
    const bars = C();
    const out = evaluateLiquidityCascade({
      side: 'LONG',
      row: { side: 'LONG', trigger: { volRatio: 2.0 }, ltp: 112, context: {} },
      structCandles: bars,
      livePrice: 112,
    });
    expect(out.ok).toBe(true);
    expect(out.reasons.length).toBe(0);
  });
  it('FLAG: thin-impulse hollow breakout (trigger vol < 0.75× avg)', () => {
    const out = evaluateLiquidityCascade({
      side: 'LONG',
      row: { side: 'LONG', trigger: { volRatio: 0.4 }, ltp: 112, context: {} },
      structCandles: C(),
      livePrice: 112,
    });
    expect(out.ok).toBe(false);
    expect(out.reasons[0]).toMatch(/thin-impulse/);
  });
  it('FLAG: structure-broken — LONG but live already below the 8×15m swing low', () => {
    // swing low of the last 8 C() bars = 100; live at 98 = below structure
    const out = evaluateLiquidityCascade({
      side: 'LONG',
      row: { side: 'LONG', trigger: { volRatio: 1.6 }, ltp: 98, context: {} },
      structCandles: C(),
      livePrice: 98,
    });
    expect(out.ok).toBe(false);
    expect(out.reasons.some((r) => r.startsWith('structure-broken'))).toBe(true);
  });
  it('FLAG: context-exhausted from the board HTF context', () => {
    const out = evaluateLiquidityCascade({
      side: 'SHORT',
      row: { side: 'SHORT', trigger: { volRatio: 1.9 }, ltp: 108, context: { exhausted: true } },
      structCandles: C(),
      livePrice: 108,
    });
    expect(out.ok).toBe(false);
    expect(out.reasons.some((r) => r.startsWith('context-exhausted'))).toBe(true);
  });
  it('FAIL-OPEN: no volRatio + no candles + no ltp → ok=true, zero claims', () => {
    const out = evaluateLiquidityCascade({ side: 'LONG', row: { side: 'LONG' }, structCandles: null, livePrice: null });
    expect(out.ok).toBe(true);
    expect(out.reasons.length).toBe(0);
  });
  it('unknown side → no structure check, healthy impulse → ok=true', () => {
    // structure-broken needs a known side; a healthy impulse (volRatio 2.0)
    // with no structure data yields zero reasons.
    const out = evaluateLiquidityCascade({ side: 'MAYBE', row: { trigger: { volRatio: 2.0 } } });
    expect(out.ok).toBe(true);
    expect(out.side).toBeNull();
  });
});

describe('correlatedExposureGate (D)', () => {
  const open = [
    { side: 'LONG', symbol: 'BTC' },
    { side: 'LONG', symbol: 'ETH' },
    { side: 'SHORT', symbol: 'SOL' },
  ];
  it('PASS: candidate LONG, only 1 other LONG open (< cap 2)', () => {
    const out = correlatedExposureGate({ openTrades: open.slice(0, 1), candidate: { side: 'LONG' } });
    expect(out.ok).toBe(true);
    expect(out.sameBias).toBe(1);
  });
  it('FLAG: candidate LONG, 2 other LONG already open (≥ cap)', () => {
    const out = correlatedExposureGate({ openTrades: open, candidate: { side: 'LONG' } });
    expect(out.ok).toBe(false);
    expect(out.sameBias).toBe(2);
    expect(out.reasons[0]).toMatch(/correlated-exposure/);
  });
  it('respects a raised cap via override', () => {
    const out = correlatedExposureGate({ openTrades: open, candidate: { side: 'LONG' }, maxSameBias: 3 });
    expect(out.ok).toBe(true); // 2 < 3
  });
  it('FAIL-OPEN: no candidate side → ok, no count claim', () => {
    const out = correlatedExposureGate({ openTrades: open, candidate: {} });
    expect(out.ok).toBe(true);
    expect(out.side).toBeNull();
  });
  it('counts BUY/SHORT aliases into the same net direction', () => {
    const out = correlatedExposureGate({
      openTrades: [{ side: 'BUY' }, { side: 'SHORT' }, { side: 'sell' }],
      candidate: { side: 'SHORT' },
    });
    expect(out.sameBias).toBe(2); // SHORT + sell
    expect(out.ok).toBe(false);
  });
});

describe('defaults + config shape', () => {
  it('B + D ship SHADOW-default (measure-only, no live behaviour change)', () => {
    expect(LIQUIDITY_CASCADE_DEFAULTS.mode).toBe('shadow');
  });
});
