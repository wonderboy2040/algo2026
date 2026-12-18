// ============================================================
// test/eventLoopPerfHotfix.test.ts — v21.52 EVENT-LOOP STALL + SERVER-DOWN FIX
// ------------------------------------------------------------
// Locks all four optimizations that eliminated the 1.5s-1284s event-loop
// freezes & false "Server down" UI badge:
//   1) O(N) atrPercentile / stochRsi / bollingerWidthPercentile match the
//      exact naive prefix-.slice() formulas on trending, flat, and random series.
//   2) UTC+05:30 / UTC pure math in server/intraday/time.js matches Intl
//      Asia/Kolkata & UTC across midnight boundaries, leap years, and weekdays.
//   3) loadJSONReadOnly avoids structuredClone on cache hits and invalidates on
//      saveJSON; saveMtfRowLedger writes sync under test and async in prod.
//   4) useAuthState heartbeat requires 3 consecutive failures before flipping
//      live -> down, surviving transient 1-2 tick GC/proxy hiccups.
// ============================================================
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderHook, act } from '@testing-library/react';
import {
  atr,
  atrPercentile,
  rsi,
  stochRsi,
  sma,
  stochastic,
  bollinger,
  bollingerWidthPercentile,
} from '../server/ai/lib/indicators.js';
import { getISTParts, istDayKey, dayKeyFor } from '../server/intraday/time.js';
import { useAuthState } from '../src/hooks/useAuthState';

// Naive reference implementations (pre-v21.52) to guarantee exact parity.
function refAtrPercentile(candles: any[], period = 14, lookback = 60) {
  if (!Array.isArray(candles) || candles.length < lookback) return null;
  const values: number[] = [];
  for (let end = period + 1; end <= candles.length; end++) {
    const v = atr(candles.slice(0, end), period);
    if (v != null) values.push(v);
  }
  if (values.length < 10) return null;
  const current = values[values.length - 1];
  const below = values.filter(v => v < current).length;
  return (below / values.length) * 100;
}

function refStochRsi(closes: number[], { rsiPeriod = 14, stochPeriod = 14 } = {}) {
  if (!Array.isArray(closes) || closes.length < rsiPeriod + stochPeriod + 3) return null;
  const rsiVals: number[] = [];
  for (let i = rsiPeriod + 1; i <= closes.length; i++) {
    const v = rsi(closes.slice(0, i), rsiPeriod);
    if (v != null) rsiVals.push(v);
  }
  if (rsiVals.length < stochPeriod) return null;
  const kRaw: number[] = [];
  for (let i = stochPeriod - 1; i < rsiVals.length; i++) {
    const win = rsiVals.slice(i - stochPeriod + 1, i + 1);
    const lo = Math.min(...win);
    const hi = Math.max(...win);
    kRaw.push(hi > lo ? ((rsiVals[i] - lo) / (hi - lo)) * 100 : 50);
  }
  const k = kRaw.length >= 3 ? (kRaw[kRaw.length - 1] + kRaw[kRaw.length - 2] + kRaw[kRaw.length - 3]) / 3 : kRaw[kRaw.length - 1];
  const kPrev = kRaw.length >= 4 ? (kRaw[kRaw.length - 2] + kRaw[kRaw.length - 3] + kRaw[kRaw.length - 4]) / 3 : k;
  const d = (k + kPrev) / 2;
  const dir = (k > d && k >= 20 && k <= 88) ? 1 : (k < d && k <= 80 && k >= 12) ? -1 : k >= 55 ? 1 : k <= 45 ? -1 : 0;
  return { k: Math.round(k * 100) / 100, d: Math.round(d * 100) / 100, dir };
}

function refBollingerWidthPercentile(closes: number[], { period = 20, lookback = 100 } = {}) {
  if (!Array.isArray(closes) || closes.length < period + lookback) return null;
  const widths: number[] = [];
  const start = Math.max(period, closes.length - lookback);
  for (let end = start; end <= closes.length; end++) {
    const bb = bollinger(closes.slice(0, end), period);
    if (bb && Number.isFinite(bb.widthPct)) widths.push(bb.widthPct);
  }
  if (widths.length < 20) return null;
  const cur = widths[widths.length - 1];
  const below = widths.filter(w => w <= cur).length;
  return Math.round((below / widths.length) * 100);
}

function refStochastic(candles: any[], period = 14, smoothK = 3, smoothD = 3) {
  if (!Array.isArray(candles) || candles.length < period + smoothK + smoothD) return null;
  const raw: number[] = [];
  for (let i = period - 1; i < candles.length; i++) {
    const win = candles.slice(i - period + 1, i + 1);
    const hh = Math.max(...win.map(c => c.high));
    const ll = Math.min(...win.map(c => c.low));
    const c = candles[i].close;
    raw.push(hh > ll ? ((c - ll) / (hh - ll)) * 100 : 50);
  }
  const k = sma(raw.slice(-smoothK - 1), smoothK) ?? raw[raw.length - 1];
  const need = smoothK + smoothD - 1;
  const win = raw.slice(-need);
  const kSeries: number[] = [];
  for (let i = smoothK - 1; i < win.length; i++) {
    const seg = win.slice(i - smoothK + 1, i + 1);
    kSeries.push(seg.reduce((s, v) => s + v, 0) / seg.length);
  }
  const dSeg = kSeries.slice(-smoothD);
  const d = dSeg.length === smoothD ? dSeg.reduce((s, v) => s + v, 0) / smoothD : k;
  return { k, d };
}

function makeCandles(n: number, seed = 1, mode: 'random' | 'flat' | 'trend' = 'random') {
  let x = seed;
  const rand = () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 0xffffffff;
  };
  const out = [];
  let price = 1000;
  for (let i = 0; i < n; i++) {
    const delta = mode === 'flat' ? 0 : mode === 'trend' ? (i * 0.4 - 15) * 0.08 + (rand() - 0.5) * 2 : (rand() - 0.49) * 12;
    const open = price;
    const close = Math.max(1, open + delta);
    const high = Math.max(open, close) + (mode === 'flat' ? 0 : rand() * 5);
    const low = Math.max(0.5, Math.min(open, close) - (mode === 'flat' ? 0 : rand() * 5));
    out.push({ open, high, low, close, volume: 1000 + i });
    price = close;
  }
  return out;
}

describe('v21.52 O(N) indicator optimization parity', () => {
  it('atrPercentile matches naive slice-per-bar implementation bit-for-bit', () => {
    expect(atrPercentile(makeCandles(40, 1), 14, 60)).toBeNull();
    for (const [len, seed, mode] of [
      [60, 11, 'random'],
      [120, 22, 'random'],
      [250, 33, 'trend'],
      [90, 44, 'flat'],
    ] as const) {
      const candles = makeCandles(len, seed, mode);
      expect(atrPercentile(candles, 14, 60)).toBe(refAtrPercentile(candles, 14, 60));
    }
  });

  it('stochRsi matches naive prefix-RSI implementation bit-for-bit', () => {
    expect(stochRsi(makeCandles(25, 2).map(c => c.close))).toBeNull();
    for (const [len, seed, mode] of [
      [31, 101, 'random'],
      [80, 202, 'random'],
      [200, 303, 'trend'],
      [90, 404, 'flat'],
    ] as const) {
      const closes = makeCandles(len, seed, mode).map(c => c.close);
      expect(stochRsi(closes)).toEqual(refStochRsi(closes));
    }
  });

  it('bollingerWidthPercentile matches naive rolling-slice implementation', () => {
    expect(bollingerWidthPercentile(makeCandles(119, 3).map(c => c.close))).toBeNull();
    for (const [len, seed, mode] of [
      [120, 501, 'random'],
      [180, 602, 'random'],
      [300, 703, 'trend'],
      [140, 804, 'flat'],
    ] as const) {
      const closes = makeCandles(len, seed, mode).map(c => c.close);
      expect(bollingerWidthPercentile(closes)).toBe(refBollingerWidthPercentile(closes));
    }
  });

  it('stochastic matches naive slice-and-map implementation bit-for-bit', () => {
    expect(stochastic(makeCandles(15, 4))).toBeNull();
    for (const [len, seed, mode] of [
      [25, 901, 'random'],
      [80, 902, 'random'],
      [200, 903, 'trend'],
      [40, 904, 'flat'],
    ] as const) {
      const candles = makeCandles(len, seed, mode);
      expect(stochastic(candles)).toEqual(refStochastic(candles));
    }
  });
});

describe('v21.52 fast UTC+05:30 IST/UTC time parity', () => {
  it('matches Intl Asia/Kolkata & UTC day keys across boundary timestamps', () => {
    const samples = [
      '2024-02-29T18:29:59.000Z', // leap day 23:59:59 IST
      '2024-02-29T18:30:00.000Z', // leap rollover 00:00:00 IST -> 2024-03-01
      '2026-08-29T18:29:59.000Z',
      '2026-08-29T18:30:00.000Z',
      '2026-08-29T23:59:59.000Z',
      '2026-12-31T18:30:00.000Z', // year rollover in IST
      '2026-12-18T03:45:00.000Z', // NSE open 09:15 IST
      '2026-12-19T12:00:00.000Z', // weekend Sat
      '2026-12-20T12:00:00.000Z', // weekend Sun
    ];
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    for (const iso of samples) {
      const d = new Date(iso);
      const intlParts = fmt.formatToParts(d);
      const get = (t: string) => intlParts.find(p => p.type === t)?.value || '';
      expect(getISTParts(d)).toEqual({
        hour: parseInt(get('hour'), 10) % 24,
        minute: parseInt(get('minute'), 10),
        weekday: get('weekday'),
      });
      expect(istDayKey(d)).toBe(d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' }));
      expect(dayKeyFor('CRYPTO', d)).toBe(d.toLocaleDateString('sv-SE', { timeZone: 'UTC' }));
      expect(dayKeyFor('INDIA', d)).toBe(d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' }));
    }
  });
});

describe('v21.52 loadJSONReadOnly & async mtfRowLedgerStore', () => {
  let sandboxDir = '';
  let prevSmartAiDir: string | undefined;
  let prevMtfDir: string | undefined;
  let prevVitest: string | undefined;
  let prevNodeEnv: string | undefined;

  beforeAll(() => {
    prevSmartAiDir = process.env.SMARTAI_DATA_DIR;
    prevMtfDir = process.env.MTF_AUTO_DATA_DIR;
    prevVitest = process.env.VITEST;
    prevNodeEnv = process.env.NODE_ENV;
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartai-perf-test-'));
  });

  afterAll(() => {
    if (prevSmartAiDir === undefined) delete process.env.SMARTAI_DATA_DIR;
    else process.env.SMARTAI_DATA_DIR = prevSmartAiDir;
    if (prevMtfDir === undefined) delete process.env.MTF_AUTO_DATA_DIR;
    else process.env.MTF_AUTO_DATA_DIR = prevMtfDir;
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('loadJSONReadOnly serves cached reads without mutation and refreshes on saveJSON', async () => {
    process.env.SMARTAI_DATA_DIR = sandboxDir;
    vi.resetModules();
    const store = await import('../server/lib/store.js');
    store.__clearLoadCacheForTests();
    expect(store.saveJSON('ro-sample.json', { a: 1, arr: [10, 20] })).toBe(true);
    const r1 = store.loadJSONReadOnly('ro-sample.json', {});
    const r2 = store.loadJSONReadOnly('ro-sample.json', {});
    const rOpts = store.loadJSON('ro-sample.json', {}, { readOnly: true });
    expect(r1).toEqual({ a: 1, arr: [10, 20] });
    expect(r2).toBe(r1); // cache hit skips structuredClone
    expect(rOpts).toBe(r1); // opts.readOnly bypasses structuredClone while staying mock-compatible
    expect(store.saveJSON('ro-sample.json', { a: 2, arr: [30] })).toBe(true);
    const r3 = store.loadJSONReadOnly('ro-sample.json', {});
    expect(r3).toEqual({ a: 2, arr: [30] });
    expect(r3).not.toBe(r1);
  });

  it('saveMtfRowLedger writes sync in test env and async single-flight in production env', async () => {
    process.env.SMARTAI_DATA_DIR = sandboxDir;
    process.env.MTF_AUTO_DATA_DIR = sandboxDir;
    vi.resetModules();
    const ledgerStore = await import('../server/ai/mtfRowLedgerStore.js');
    ledgerStore.__resetMtfRowLedgerStoreForTests();
    const row1 = { id: 'mtf-1', resolved: false, risk: 10, peakFavPrice: 100, peakAdvPrice: 95, side: 'LONG' };
    expect(ledgerStore.saveMtfRowLedger({ rows: [row1], lastLogAt: 1000 }, { force: true })).toBe(true);
    const p = path.join(sandboxDir, ledgerStore.MTF_ROW_LEDGER_FILE);
    expect(JSON.parse(fs.readFileSync(p, 'utf8')).rows).toHaveLength(1);

    // Simulate production non-blocking mode
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    const row2 = { id: 'mtf-2', resolved: true, risk: 12, peakFavPrice: 105, peakAdvPrice: 98, side: 'SHORT' };
    expect(ledgerStore.saveMtfRowLedger({ rows: [row1, row2], lastLogAt: 2000 }, { force: true })).toBe(true);
    await vi.waitFor(() => {
      const saved = JSON.parse(fs.readFileSync(p, 'utf8'));
      expect(saved.rows).toHaveLength(2);
    }, { timeout: 2000 });
    // Restore VITEST right away
    process.env.VITEST = prevVitest ?? 'true';
    process.env.NODE_ENV = prevNodeEnv ?? 'test';
  });
});

describe('v21.52 useAuthState heartbeat resilience', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('tolerates 2 consecutive transient /api/ping failures before marking Server down', async () => {
    let pingCount = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/api/ping')) {
        pingCount++;
        if (pingCount === 1) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, v: '21.51.0' }), { status: 200 }));
        }
        if (pingCount <= 3) {
          return Promise.resolve(new Response('busy', { status: 503 }));
        }
        if (pingCount === 4) {
          return Promise.reject(new Error('network abort'));
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true, v: '21.51.0' }), { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useAuthState());

    // Initial ping -> live
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(result.current.backend).toBe('live');

    // Fail #1 (30s later, 503) -> stays live, schedules fast 1s retry
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(pingCount).toBe(2);
    expect(result.current.backend).toBe('live');

    // Fail #2 (1s later, 503) -> still stays live, schedules 3s retry
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(pingCount).toBe(3);
    expect(result.current.backend).toBe('live');

    // Fail #3 (3s later, network error) -> flips to down
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(pingCount).toBe(4);
    expect(result.current.backend).toBe('down');

    // Recovery ping (3s later, 200 ok) -> recovers to live
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(pingCount).toBe(5);
    expect(result.current.backend).toBe('live');

    unmount();
  });
});
