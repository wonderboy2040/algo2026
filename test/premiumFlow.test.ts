// ============================================================
// test/premiumFlow.test.ts — Monetery port (premiumFlow.js):
// buildup labels, PCR, Max Pain, Scalper V3, flow/spurts,
// premium-candle Angel gate.
// ============================================================
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../server/ai/optionsDesk.js', () => ({
  getOptionsDesk: vi.fn(async () => ({ ok: true, symbol: 'NIFTY', spot: 25000, expiry: '2026-12-29', source: 'nse', liveChain: true, chainFresh: true, lotSize: 75,
    analytics: { pcr: 0.8, maxPain: 25000, atmIV: 13, ivPercentile: null, oiSkew: null, callOI: 1000, putOI: 800, gex: null, skew: null,
      flow: { callVolume: 100, putVolume: 90, callPutVolRatio: 1.1, oiLean: 1, oiLeanRead: 'CE' } },
    rows: [
      { strike: 24950, expiry: '2026-12-29', callOI: 100, callOIChange: 50, callIV: 13, callLTP: 120, callVolume: 10, putOI: 80, putOIChange: -10, putIV: 14, putLTP: 90, putVolume: 8 },
      { strike: 25000, expiry: '2026-12-29', callOI: 200, callOIChange: 30, callIV: 13, callLTP: 110, callVolume: 20, putOI: 180, putOIChange: 40, putIV: 13, putLTP: 100, putVolume: 18 },
      { strike: 25050, expiry: '2026-12-29', callOI: 90, callOIChange: -20, callIV: 14, callLTP: 60, callVolume: 5, putOI: 300, putOIChange: 60, putIV: 15, putLTP: 130, putVolume: 30 },
    ] })),
  nextWeeklyExpiryFor: (s: string) => (s === 'SENSEX' ? '2026-12-24' : '2026-12-29'),
}));
vi.mock('../server/ai/angelOne.js', () => ({
  angelHistorical: vi.fn(async () => []),
  angelHistoricalSingleFlight: vi.fn(async () => []),
  angelHistoricalThrottled: () => false,
  angelHistoricalCooldownSecs: () => 0,
  angelConnected: () => false,
  angelFeedEnabled: () => false,
  resolveAngelOptionContract: vi.fn(async () => null),
  getAngelContractTick: () => null,
}));
vi.mock('../server/ai/data.js', () => ({
  fetchYahooQuotes: vi.fn(async () => ({ NIFTY: { price: 25000, changePct: 0.4 }, SENSEX: { price: 80000, changePct: -0.2 } })),
  isNseOpen: () => false,
}));
vi.mock('../server/ai/signals.js', () => ({
  fetchYahoo5mCandles: vi.fn(async () => Array.from({ length: 60 }, (_, i) => ({ time: (i + 1) * 300000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 100 }))),
  fetchYahooIntradayCandles: vi.fn(async () => null),
}));

import { buildupLabel, computeMaxPain, computePcr, scalperVerdict, getPremiumFlow, getOiSpurts, getPremiumCandles, __clearPremiumFlowCacheForTests } from '../server/ai/premiumFlow.js';

const mkBars = (n: number, start: number, step: number) => Array.from({ length: n }, (_, i) => ({
  time: (i + 1) * 300_000, open: start + i * step, high: start + i * step + 1, low: start + i * step - 1, close: start + i * step + 0.5, volume: 100,
}));

describe('premiumFlow — monetery buildup math', () => {
  it('labels all four OI/premium quadrants', () => {
    expect(buildupLabel(5, 2)).toEqual({ dir: 1, label: 'Long Buildup' });
    expect(buildupLabel(5, -2)).toEqual({ dir: -1, label: 'Short Buildup' });
    expect(buildupLabel(-5, 2)).toEqual({ dir: 1, label: 'Short Covering' });
    expect(buildupLabel(-5, -2)).toEqual({ dir: -1, label: 'Long Unwinding' });
    expect(buildupLabel(0, 2).label).toBe('');
    expect(buildupLabel(null, 2).label).toBe('');
  });
  it('PCR = PE OI / CE OI, null when CE OI is 0', () => {
    expect(computePcr([{ callOI: 100, putOI: 120 }])).toBe(1.2);
    expect(computePcr([{ callOI: 0, putOI: 10 }])).toBeNull();
  });
  it('Max Pain minimises total payoff', () => {
    expect(computeMaxPain([{ strike: 100, callOI: 10, putOI: 0 }, { strike: 110, callOI: 0, putOI: 10 }], 105)).toBe(100);
    expect(computeMaxPain([], 105)).toBeNull();
  });
});

describe('premiumFlow — Scalper V3', () => {
  it('rising spot + PCR<0.9 => BULLISH with entry below target', () => {
    const v = scalperVerdict(mkBars(60, 100, 1), { pcr: 0.8 });
    expect(v.direction).toBe('BULLISH');
    expect(v.stopLoss!).toBeLessThan(v.entry!);
    expect(v.target!).toBeGreaterThan(v.entry!);
  });
  it('falling spot + PCR>1.1 => BEARISH with stop above entry', () => {
    const v = scalperVerdict(mkBars(60, 160, -1), { pcr: 1.3 });
    expect(v.direction).toBe('BEARISH');
    expect(v.stopLoss!).toBeGreaterThan(v.entry!);
    expect(v.target!).toBeLessThan(v.entry!);
  });
  it('flat spot => NEUTRAL, too few bars => not ok', () => {
    expect(scalperVerdict(mkBars(60, 100, 0), {}).direction).toBe('NEUTRAL');
    expect(scalperVerdict(mkBars(10, 100, 1), {}).ok).toBe(false);
  });
});

describe('premiumFlow — flow / spurts / candles gate', () => {
  beforeEach(() => __clearPremiumFlowCacheForTests());
  it('flow windows to ATM±6 strikes, computes PCR/Max Pain/tape shape', async () => {
    const f = await getPremiumFlow('NIFTY');
    expect(f.ok).toBe(true);
    expect(f.symbol).toBe('NIFTY');
    expect(f.rows.length).toBeGreaterThanOrEqual(3);
    expect(f.pcr).not.toBeNull();
    expect(f.max_pain).not.toBeNull();
    const atmRow = f.rows.find((r) => r.strike === f.atm);
    expect(atmRow).toBeDefined();
    expect(['Long Buildup', 'Short Buildup', 'Short Covering', 'Long Unwinding', '']).toContain(atmRow!.ce_label);
  });
  it('OI spurts flag >=3% relative moves with direction kind', async () => {
    const s = await getOiSpurts('NIFTY');
    expect(s.ok).toBe(true);
    expect(s.spurts.length).toBeGreaterThan(0);
    expect(s.spurts[0].kind).toBe('OI-INCREASE');
    expect(s.spurts[0].oiChg).not.toBe(0);
  });
  it('premium candles refuse without Angel One (honest 503, never model candles)', async () => {
    await expect(getPremiumCandles({ symbol: 'NIFTY', expiry: '2026-12-29', strike: 25000, side: 'CE', interval: '5' }))
      .rejects.toMatchObject({ status: 503 });
  });
});
