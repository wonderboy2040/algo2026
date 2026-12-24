// ============================================================
// test/fnoHtfAndChartTfs.test.ts - v21.56 TF ADDITIONS
// ------------------------------------------------------------
// Covers:
//   1. CoinDCX/shared chart accepts 4h (server whitelist + tfMs)
//   2. NSE F&O index chart serves 1m (Yahoo 1m) + 4h (local
//      session-aligned resample of Yahoo 1h)
//   3. NSE F&O higher-timeframe (4h/1d) trend read helper:
//      aligned / opposed / mixed / missing-data honesty.
// Hermetic: global fetch is stubbed; no real network.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  computeIndexHtfTrend,
  computeMarketLabIndex,
  indexSpotChart,
  __clearNseFnoBoardCacheForTests,
} from '../server/ai/nseFnoBoard.js';
import { chartCandles, __clearMtfCaches } from '../server/ai/mtf.js';
import { __clearBinanceFutKlineCacheForTest } from '../server/ai/futures.js';

const H = 3_600_000;
const M = 60_000;
const D = 86_400_000;

type Bar = { time: number; open: number; high: number; low: number; close: number; volume: number };

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function yahooChartResponse(bars: Bar[]) {
  return jsonResponse({
    chart: {
      result: [{
        timestamp: bars.map(b => Math.floor(b.time / 1000)),
        indicators: {
          quote: [{
            open: bars.map(b => b.open),
            high: bars.map(b => b.high),
            low: bars.map(b => b.low),
            close: bars.map(b => b.close),
            volume: bars.map(b => b.volume),
          }],
        },
      }],
    },
  });
}

function makeTrendBars(count: number, stepMs: number, dir: 1 | -1 | 0, start = Date.parse('2026-01-05T00:00:00Z')): Bar[] {
  const bars: Bar[] = [];
  let px = 25000;
  for (let i = 0; i < count; i++) {
    if (dir === 1) px += 12;
    else if (dir === -1) px -= 12;
    const open = dir === 0 ? px : px - dir * 2;
    bars.push({
      time: start + i * stepMs,
      open,
      high: Math.max(open, px) + 5,
      low: Math.min(open, px) - 5,
      close: px,
      volume: 1000,
    });
  }
  return bars;
}

describe('v21.56 HTF 4h/1d trend read', () => {
  it('reads aligned 4h + 1d bull/bear trends', () => {
    const bull4h = makeTrendBars(120, 4 * H, 1);
    const bull1d = makeTrendBars(120, D, 1);
    const bull = computeIndexHtfTrend(bull4h, bull1d);
    expect(bull.available).toBe(true);
    expect(bull.dir).toBe(1);
    expect(bull.label).toBe('BULL');
    expect(bull.parts?.['4h']?.label).toBe('BULL');
    expect(bull.parts?.['1d']?.label).toBe('BULL');
    expect(bull.availableTfs).toEqual(['4h', '1d']);

    const bear = computeIndexHtfTrend(makeTrendBars(120, 4 * H, -1), makeTrendBars(120, D, -1));
    expect(bear.available).toBe(true);
    expect(bear.dir).toBe(-1);
    expect(bear.label).toBe('BEAR');
    expect(bear.parts?.['4h']?.label).toBe('BEAR');
  });

  it('weighs 1d heavier than 4h: direct conflict degrades to NEUTRAL', () => {
    const mixed = computeIndexHtfTrend(makeTrendBars(120, 4 * H, 1), makeTrendBars(120, D, -1));
    expect(mixed.available).toBe(true);
    expect(mixed.parts?.['4h']?.dir).toBe(1);
    expect(mixed.parts?.['1d']?.dir).toBe(-1);
    expect(mixed.dir).toBe(0);
    expect(mixed.label).toBe('NEUTRAL');
    expect(mixed.score).toBeCloseTo(-0.5, 2);
  });

  it('uses a single available timeframe when the other is missing', () => {
    const only4h = computeIndexHtfTrend(makeTrendBars(120, 4 * H, 1), []);
    expect(only4h.available).toBe(true);
    expect(only4h.dir).toBe(1);
    expect(only4h.parts?.['1d']).toBeNull();
    expect(only4h.availableTfs).toEqual(['4h']);

    const only1d = computeIndexHtfTrend([], makeTrendBars(120, D, -1));
    expect(only1d.available).toBe(true);
    expect(only1d.dir).toBe(-1);
    expect(only1d.availableTfs).toEqual(['1d']);
  });

  it('flat tape reads NEUTRAL and missing/short data degrades honestly', () => {
    const flat = computeIndexHtfTrend(makeTrendBars(120, 4 * H, 0), makeTrendBars(120, D, 0));
    expect(flat.available).toBe(true);
    expect(flat.dir).toBe(0);
    expect(flat.label).toBe('NEUTRAL');

    const none = computeIndexHtfTrend([], []);
    expect(none.available).toBe(false);
    expect(none.dir).toBe(0);
    expect(none.label).toBe('NO DATA');
    expect(none.parts?.['4h']).toBeNull();

    const thin = computeIndexHtfTrend(makeTrendBars(12, 4 * H, 1), makeTrendBars(20, D, 1));
    expect(thin.available).toBe(false);
    expect(thin.dir).toBe(0);
  });

  it('computeMarketLabIndex carries the HTF read onto the marketLab snapshot', () => {
    const bars5m: Bar[] = [];
    const base = Date.parse('2026-12-15T03:45:00Z');
    for (let i = 0; i < 60; i++) {
      const px = 24900 + i * 4;
      bars5m.push({ time: base + i * 5 * M, open: px, high: px + 5, low: px - 5, close: px + 2, volume: 1000 });
    }
    const htf = computeIndexHtfTrend(makeTrendBars(120, 4 * H, 1), makeTrendBars(120, D, 1));
    const ml = computeMarketLabIndex('NIFTY', bars5m, [], 25150, null, htf);
    expect(ml.available).toBe(true);
    expect(ml.htf?.available).toBe(true);
    expect(ml.htf?.dir).toBe(1);
    expect(ml.htf?.parts?.['1d']?.label).toBe('BULL');
  });
});

describe('v21.56 chart timeframe additions', () => {
  beforeEach(() => {
    __clearMtfCaches();
    __clearBinanceFutKlineCacheForTest();
    __clearNseFnoBoardCacheForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('chartCandles accepts 4h for futures/crypto and reports 14.4M ms', async () => {
    const step = 14_400_000;
    const lastStart = Math.floor(Date.now() / step) * step;
    const klines = Array.from({ length: 240 }, (_, k) => {
      const t = lastStart - (239 - k) * step;
      const px = 100 + k * 0.5;
      return [t, String(px), String(px + 1), String(px - 0.5), String(px + 0.4), '100'];
    });
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes('fapi.binance.com/fapi/v1/klines')) return jsonResponse(klines);
      if (u.includes('api.bybit.com')) return jsonResponse({}, 503);
      if (u.includes('coindcx.com')) return jsonResponse({}, 500);
      throw new Error(`unexpected fetch: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await chartCandles('T4HTEST', 'FUTURES', '4h', { bars: 60 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.tf).toBe('4h');
    expect(out.tfMs).toBe(14_400_000);
    expect(out.candles).toHaveLength(60);
    expect(out.candles[1].time - out.candles[0].time).toBe(step);
    expect(out.candles[1].time - out.candles[0].time).toBe(out.tfMs);
    const binanceCall = fetchMock.mock.calls.map(c => String(c[0])).find(u => u.includes('fapi.binance.com'));
    expect(binanceCall).toContain('interval=4h');

    const bad = await chartCandles('T4HTEST', 'FUTURES', '3h', { bars: 60 });
    expect(bad.ok).toBe(false);
    expect(String((bad as { error?: string }).error)).toContain('1m/5m/15m/1h/4h/1d');
  });

  it('indexSpotChart serves 1m from Yahoo 1m (unavailable interval becomes supported)', async () => {
    const dayStart = Date.parse('2026-12-23T03:45:00Z'); // 09:15 IST
    const m1: Bar[] = Array.from({ length: 241 }, (_, i) => {
      const px = 25000 + i;
      return { time: dayStart + i * M, open: px, high: px + 2, low: px - 2, close: px + 1, volume: 10 };
    });
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes('query1.finance.yahoo.com') && u.includes('interval=1m') && u.includes('range=1d')) {
        return yahooChartResponse(m1);
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await indexSpotChart('NIFTY', '1m');
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.tf).toBe('1m');
    expect(out.candles).toHaveLength(96);
    expect(out.candles[0].time).toBe(m1[241 - 96].time);
    expect(out.candles.at(-1)?.close).toBe(m1.at(-1)?.close);
    expect(out.candles[2].time - out.candles[1].time).toBe(M);
  });

  it('indexSpotChart serves session-aligned 4h resampled locally from Yahoo 1h', async () => {
    // 25 weekdays x 7 hourly bars (09:15..15:15 IST) => 50 clean 4h bars (2 per session).
    const hourly: Bar[] = [];
    let addedDays = 0;
    for (let d = 0; addedDays < 25; d++) {
      const date = new Date(Date.parse('2026-11-02T00:00:00Z') + d * D);
      const dow = date.getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const dayStr = date.toISOString().slice(0, 10);
      const dayBase = Date.parse(`${dayStr}T03:45:00Z`);
      for (let h = 0; h < 7; h++) {
        const px = 25000 + addedDays * 20 + h * 3;
        hourly.push({ time: dayBase + h * H, open: px, high: px + 6, low: px - 4, close: px + 1, volume: 1000 + h });
      }
      addedDays++;
    }
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes('query1.finance.yahoo.com') && u.includes('interval=1h') && u.includes('range=3mo')) {
        return yahooChartResponse(hourly);
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await indexSpotChart('NIFTY', '4h');
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.tf).toBe('4h');
    expect(out.candles).toHaveLength(50);
    expect(out.candles[0].time).toBe(hourly[0].time);
    expect(out.candles[0].open).toBe(hourly[0].open);
    expect(out.candles[0].close).toBe(hourly[3].close);
    expect(out.candles[0].high).toBe(Math.max(...hourly.slice(0, 4).map(b => b.high)));
    expect(out.candles[0].low).toBe(Math.min(...hourly.slice(0, 4).map(b => b.low)));
    expect(out.candles[1].time).toBe(hourly[0].time + 4 * H);
    expect(out.candles[1].close).toBe(hourly[6].close);
    expect(out.candles[2].time - out.candles[0].time).toBe(D);
    expect(out.candles.at(-1)?.close).toBe(hourly.at(-1)?.close);

    const unsupported = await indexSpotChart('NIFTY', '2h');
    expect(unsupported.ok).toBe(false);
  });
});
