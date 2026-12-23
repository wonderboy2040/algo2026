// ============================================================
// test/moneteryFeatures.test.ts — Monetery feature pack
// (lab/features.py port): CPR/pivots, OR15/OR30 masking, PDH,
// NR7, RVOL, RSI2, DI trend mask, Monetery strategy pack,
// nseFnoBoard integration (moneteryPack / moneteryStrategies).
// ============================================================
import { describe, it, expect } from 'vitest';
import { sessionFeatures, centralPivotRange, dailyContext, relativeStrength, donchianChannel, keltnerBands, crossUpLevel } from '../server/ai/lib/sessionLevels.js';
import { evaluateMoneteryStrategies, MONETERY_STRATEGIES, orb15Strategy, cprBreakStrategy } from '../server/ai/lib/strategies/monetery.js';
import { computeMarketLabIndex } from '../server/ai/nseFnoBoard.js';

const IST = 19_800_000;
function dayBars(dayOffset: number, base: number, step: number, range = 2, vol = 100) {
  const out = [];
  for (let k = 0; k < 78; k++) {
    const t = Date.UTC(2025, 0, 1, 0, 0, 0) + dayOffset * 86_400_000 + (555 + k * 5) * 60_000 - IST;
    const v = base + k * step;
    out.push({ time: t, open: v, high: v + range / 2, low: v - range / 2, close: v + step / 2, volume: vol });
  }
  return out;
}
const twoDays = () => [...dayBars(0, 100, 0.1), ...dayBars(1, 110, 0.1)];

describe('sessionLevels — Monetery feature pack', () => {
  it('CPR: narrow range when prev day tight, R1/S1 from pivot', () => {
    const cpr = centralPivotRange(101, 99, 100);
    expect(cpr.p).toBe(100);
    // BC = 100, alt = 2P-BC = 100 -> top==bottom==100 (perfectly balanced day)
    expect(cpr.top).toBe(100);
    expect(cpr.bottom).toBe(100);
    expect(cpr.r1).toBe(101);
    expect(cpr.s1).toBe(99);
    // BC=100, alt=100 too — wide prev day still yields top>=BC, bottom<=BC
    const wide = centralPivotRange(102, 98, 100);
    expect(wide.top).toBeGreaterThanOrEqual(100);
    expect(wide.bottom).toBeLessThanOrEqual(100);
  });
  it('OR15 masked before 09:30, known after; PDH only from day 2', () => {
    const F = sessionFeatures(twoDays());
    expect(F.or15h[2]).toBeNull(); // 09:25 bar — window not closed
    expect(F.or15h[5]).toBeGreaterThan(0); // 09:40 bar
    expect(F.pdh[0]).toBeNull();
    expect(F.pdh[78]).toBeCloseTo(108.7, 1); // day-0 max high: 100+77*0.1+1
    expect(F.k[0]).toBe(0);
    expect(F.k[78]).toBe(0);
  });
  it('dailyContext: EMA20>EMA50 + close above => up', () => {
    const ctx = dailyContext(Array.from({ length: 60 }, (_, i) => 100 + i * 0.5));
    expect(ctx.up).toBe(true);
    expect(ctx.stack).toBe(1);
    expect(dailyContext([100, 101])).toBeNull();
  });
  it('relativeStrength = symbol 5d return minus index 5d return', () => {
    expect(relativeStrength(Array.from({ length: 6 }, (_, i) => 100 + i), Array(6).fill(100))).toBeCloseTo(5, 5);
    expect(relativeStrength([100], [100, 101])).toBeNull();
  });
  it('donchian excludes current bar; keltner bands around EMA20', () => {
    const bars = dayBars(0, 100, 0.1).slice(0, 30);
    const ch = donchianChannel(bars, 20);
    expect(ch.high).toBe(Math.max(...bars.slice(9, 29).map((b) => b.high))); // bars[-21:-1] window
    expect(ch.low).toBe(Math.min(...bars.slice(9, 29).map((b) => b.low)));
    const kb = keltnerBands(bars, { period: 20, mult: 1.5, atrPeriod: 10 });
    expect(kb.upper).toBeGreaterThan(kb.mid);
    expect(kb.lower).toBeLessThan(kb.mid);
    expect(crossUpLevel(99, 101, 100)).toBe(true);
    expect(crossUpLevel(101, 102, 100)).toBe(false);
  });
});

describe('Monetery strategy pack', () => {
  it('pack registers 14 entry+stop voters', () => {
    expect(MONETERY_STRATEGIES.length).toBe(14);
  });
  it('ORB15 fires when close breaks the opening range high', () => {
    const bars = dayBars(0, 100, 0.1).slice(0, 30);
    // OR15 = first 3 bars (09:15-09:29). Last bar must close above it:
    // rising series close 102.9 < OR high 101.2? No — OR high is 100.9+1=101.9.
    // Force a real break: lift the last close above the OR high (first 3 highs max).
    const orHi = Math.max(...bars.slice(0, 3).map((b) => b.high));
    // previous bar inside the range, last bar breaks it (cross_up semantics)
    bars[28] = { ...bars[28], close: orHi - 0.5, high: orHi - 0.4, low: orHi - 1.2 };
    bars[29] = { ...bars[29], close: orHi + 3, high: orHi + 3, low: orHi + 2 };
    const v = orb15Strategy(bars);
    expect(v.dir).toBe(1);
    expect(v.levels).toBeTruthy();
  });
  it('evaluateMoneteryStrategies returns consensus shape on enough bars', () => {
    const ev = evaluateMoneteryStrategies(twoDays());
    expect(ev.ok).toBe(true);
    expect(ev.readyCount).toBeGreaterThan(0);
    expect(ev.totalStrategies).toBe(14);
    expect([ -1, 0, 1 ]).toContain(ev.dir);
  });
  it('CPR break requires narrow CPR', () => {
    const bars = twoDays();
    const v = cprBreakStrategy(bars);
    // prev day range is wide (7.8) => CPR wide => no trade
    expect(v.dir).toBe(0);
  });
});

describe('nseFnoBoard — Monetery integration', () => {
  it('computeMarketLabIndex exposes moneteryPack + moneteryStrategies', () => {
    const bars = twoDays();
    const ml = computeMarketLabIndex('NIFTY', bars, [], 118, null, null);
    expect(ml.available).toBe(true);
    expect(ml.moneteryPack).toBeTruthy();
    expect(ml.moneteryPack.or30).toBeTruthy();
    expect(ml.moneteryPack.cpr).toBeTruthy();
    expect(ml.moneteryStrategies).toBeTruthy();
    expect(ml.moneteryStrategies.ready5).toBeGreaterThan(0);
    expect(['BULL', 'BEAR', 'NEUTRAL']).toContain(ml.trendDI);
    expect(ml.trendFollow.indicatorChecklist.some((c) => c.id.startsWith('monetery_'))).toBe(true);
  });
});
