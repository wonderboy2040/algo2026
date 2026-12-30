// ============================================================
// test/premiumUpgrades.test.ts — Monetery-derived upgrades:
// day-open OI merge, Greeks merge, pre-session regime, FVG/OB
// lifecycle, premium-candle backtest harness (monetery rules).
// ============================================================
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../server/ai/angelOne.js', () => ({
  angelHistorical: vi.fn(async () => []),
  angelConnected: () => false,
  angelFeedEnabled: () => false,
  resolveAngelOptionContract: vi.fn(async () => null),
  getAngelContractTick: () => null,
}));
vi.mock('../server/ai/data.js', () => ({
  fetchYahooDailyCloses: vi.fn(async () => Array.from({ length: 60 }, (_, i) => 100 + i)),
  isNseOpen: () => false,
}));

import {
  sessionOpenDayKey, mergeDayOpenOi, mergeGreeks, preSessionRegime,
  fvgLifecycle, orderBlockLifecycle, premiumFeatures, premiumExits,
  runPremiumBacktest, summarizePremiumTrades, __clearOiOpenCacheForTests, __clearGreeksCacheForTests,
} from '../server/ai/premiumUpgrades.js';

beforeEach(() => { __clearOiOpenCacheForTests(); __clearGreeksCacheForTests(); });

const IST = 19800; // seconds
function premiumBars(days = 12, step = 0.12, range = 2) {
  const out = [];
  for (let d = 0; d < days; d++) {
    for (let k = 0; k < 72; k++) {
      const t = Date.UTC(2025, 0, 1, 0, 0, 0) / 1000 + d * 86400 + (555 + k * 5) * 60 - IST;
      const base = 100 + d * 1.5 + k * step;
      out.push({ time: t, open: base, high: base + range, low: base - range, close: base + 1, volume: 100 });
    }
  }
  return out;
}

describe('day-open OI', () => {
  it('session day: before 09:15 IST rolls back to previous trading day', () => {
    expect(sessionOpenDayKey(Date.UTC(2026, 11, 24, 2, 30))).toBe('2026-12-23'); // 08:00 IST
    expect(sessionOpenDayKey(Date.UTC(2026, 11, 24, 3, 45))).toBe('2026-12-24'); // 09:15 IST
    expect(sessionOpenDayKey(Date.UTC(2026, 11, 26, 4, 0))).toBe('2026-12-25'); // Saturday -> Friday
  });
  it('mergeDayOpenOi computes intraday change vs day open, keeps daily Δ untouched', () => {
    const rows = [{ strike: 25000, ce_oi: 1000, ce_oi_chg: 50, pe_oi: 800, pe_oi_chg: 40 }];
    const out = mergeDayOpenOi(rows, { 'ce:25000': 900, 'pe:25000': 750 });
    expect(out[0].ce_oi_intra_chg).toBe(100);
    expect(out[0].pe_oi_intra_chg).toBe(50);
    expect(out[0].ce_oi_source).toBe('day-open');
    expect(out[0].ce_oi_chg).toBe(50);
  });
  it('mergeGreeks attaches per-strike greeks, IV fallback preserved', () => {
    const rows = [{ strike: 25000, callIV: 13, putIV: 14 }];
    const out = mergeGreeks(rows, { 25000: { CE: { delta: 0.5, gamma: 0.01, theta: -1.2, vega: 2.1, iv: 13.5, tradeVolume: 10 }, PE: { delta: -0.5, gamma: 0.01, theta: -1.1, vega: 2.0, iv: 14.2, tradeVolume: 8 } } });
    expect(out[0].callGreeks.delta).toBe(0.5);
    expect(out[0].putGreeks.delta).toBe(-0.5);
    expect(out[0].callIV).toBe(13.5);
    expect(out[0].greeksLive).toBe(true);
  });
});

describe('pre-session regime (yesterday-close only)', () => {
  it('clean uptrend => UPTREND, trending, STRONG allowed', () => {
    const r = preSessionRegime(Array.from({ length: 60 }, (_, i) => 100 + i * 0.5), Array(60).fill(14));
    expect(r.regime).toBe('UPTREND');
    expect(r.trending).toBe(true);
    expect(r.allowStrong).toBe(true);
  });
  it('chop + VIX 19 => CHOP, STRONG blocked', () => {
    const r = preSessionRegime(Array.from({ length: 60 }, (_, i) => 100 + (i % 2 ? 1 : -1)), Array(60).fill(19));
    expect(r.regime).toBe('CHOP');
    expect(r.chop).toBe(true);
    expect(r.allowStrong).toBe(false);
  });
  it('insufficient history never blocks (honest degrade)', () => {
    const r = preSessionRegime([100, 101], null);
    expect(r.ok).toBe(false);
    expect(r.allowStrong).toBe(true);
  });
});

describe('FVG / OB lifecycle', () => {
  it('bullish FVG untouched vs filled', () => {
    const bars = [
      { time: 1, open: 100, high: 101, low: 99, close: 100.5, volume: 1 },
      { time: 2, open: 100.5, high: 103, low: 100, close: 102.5, volume: 1 },
      { time: 3, open: 102.5, high: 104, low: 103.5, close: 103.5, volume: 1 },
      { time: 4, open: 103.5, high: 104, low: 102, close: 102, volume: 1 },
      { time: 5, open: 102, high: 103, low: 101, close: 101.5, volume: 1 },
    ];
    const fv = fvgLifecycle(bars);
    const bull = fv.find((g) => g.dir === 1);
    expect(bull?.lo).toBe(101);
    expect(bull?.hi).toBe(103.5);
    expect(bull?.status).toBe('filled'); // low 101 <= lo 101
    const untouched = fvgLifecycle(bars.slice(0, 3));
    expect(untouched.find((g) => g.dir === 1)?.status).toBe('untouched');
  });
  it('order block: untested / tested / broken', () => {
    const bars = [
      { time: 1, open: 105, high: 106, low: 104, close: 104.2, volume: 1 },
      { time: 2, open: 104.2, high: 104.5, low: 100, close: 103, volume: 1 }, // bearish candle (OB)
      { time: 3, open: 103, high: 108, low: 102.8, close: 107.5, volume: 1 }, // impulse up
      { time: 4, open: 107.5, high: 108, low: 106.5, close: 107, volume: 1 },
    ];
    const obs = orderBlockLifecycle(bars, [{ time: 3, dir: 1, type: 'BOS' }]);
    expect(obs[0]).toMatchObject({ dir: 1, status: 'untested', tested: false, broken: false });
    const retest = [...bars, { time: 5, open: 107, high: 107.5, low: 104.4, close: 106.5, volume: 1 }]; // low <= OB hi 104.5
    expect(orderBlockLifecycle(retest, [{ time: 3, dir: 1, type: 'BOS' }])[0].status).toBe('tested');
    // OB zone = bar 2 (bearish candle): lo 100, hi 104.5. Close below 100 breaks it.
    const broken = [...retest, { time: 6, open: 106.5, high: 107, low: 99.5, close: 99.8, volume: 1 }];
    expect(orderBlockLifecycle(broken, [{ time: 3, dir: 1, type: 'BOS' }])[0].status).toBe('broken');
  });
});

describe('premium backtest harness (monetery rules)', () => {
  it('premiumFeatures: EMA/VWAP/ATR aligned with bars', () => {
    const bars = premiumBars(3);
    const f = premiumFeatures(bars);
    expect(f.atr[10]).toBeGreaterThan(0);
    expect(f.ema9[10]).not.toBeNull();
    expect(f.vwap[10]).not.toBeNull();
    expect(f.rsi[20]).not.toBeNull();
  });
  it('rising premium series produces trades, exits evaluated simultaneously', () => {
    const bt = runPremiumBacktest(premiumBars(15));
    expect(bt.ok).toBe(true);
    expect(bt.count).toBeGreaterThan(0);
    const t = bt.trades[0];
    expect(Object.keys(t.exits).sort()).toEqual(['be2', 'eod', 'mfe', 'rr1', 'rr15', 'rr2', 'rr3', 'scale', 'trail']);
    expect(t.costR).toBeLessThanOrEqual(0.2); // cost<0.2R gate
    expect(t.mfe).toBeGreaterThanOrEqual(0);
  });
  it('flat premium produces zero trades (EMA/VWAP never align)', () => {
    const flat = [];
    for (let d = 0; d < 5; d++) for (let k = 0; k < 72; k++) {
      flat.push({ time: Date.UTC(2025, 0, 1) / 1000 + d * 86400 + (555 + k * 5) * 60 - IST, open: 100, high: 101, low: 99, close: 100, volume: 100 });
    }
    expect(runPremiumBacktest(flat).count).toBe(0);
  });
  it('premiumExits: ms timestamps evaluate bars beyond the entry bar (production fetch unit)', () => {
    // Production fetch paths return ms — a seconds-only assumption made
    // exitIdx break on the next bar, so exits saw only the entry bar.
    const t0 = Date.UTC(2025, 0, 1) * 1000 - IST * 1000; // 2025-01-01 09:15 IST, ms
    const bars = [
      { time: t0, open: 100, high: 101, low: 99.8, close: 100.5, volume: 1 },
      { time: t0 + 300_000, open: 100.5, high: 106, low: 99.8, close: 105, volume: 1 }, // high 106 > entry 100 + 2R (risk 0.5)
      { time: t0 + 600_000, open: 105, high: 107, low: 104, close: 106, volume: 1 },
    ];
    // stop 99.5, entry open 100 -> risk 0.5; bar 1 high 106 = +12R > rr1/rr2
    const ex = premiumExits(bars, 0, 99.5, ['rr1', 'rr2', 'eod']);
    expect(ex.rr1).toBe(1);
    expect(ex.rr2).toBe(2);
    expect(ex.eod).toBeGreaterThan(0);
  });

  it('premiumExits: stop-first bar returns -1 across RR exits', () => {
    const t0 = Date.UTC(2025, 0, 1) / 1000 - IST; // 2025-01-01 09:15 IST
    const bars = [
      { time: t0, open: 100, high: 101, low: 99, close: 100.5, volume: 1 },
      { time: t0 + 300, open: 100.5, high: 101, low: 98, close: 98.5, volume: 1 }, // stop 99.5 hit
      { time: t0 + 600, open: 98.5, high: 110, low: 98.4, close: 109, volume: 1 },
    ];
    const ex = premiumExits(bars, 0, 99.5, ['rr1', 'rr2', 'eod']);
    // stop checked before target in the same bar (conservative, monetery follow())
    expect(ex.rr1).toBe(-1);
    expect(ex.rr2).toBe(-1);
    expect(ex.eod).toBe(-1);
    expect(ex.mfe).toBeGreaterThanOrEqual(0);
  });
  it('summarizePremiumTrades: IS/OOS split by date', () => {
    const bt = runPremiumBacktest(premiumBars(15));
    const s = summarizePremiumTrades(bt.trades);
    expect(s.ok).toBe(true);
    expect(s.n).toBe(bt.count);
    expect(s.days).toBeGreaterThan(1);
    expect(s.all.n).toBe(bt.count * 8);
  });
});
