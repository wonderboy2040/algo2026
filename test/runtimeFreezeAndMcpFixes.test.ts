// ============================================================
// test/runtimeFreezeAndMcpFixes.test.ts
// Regression tests for:
//   1) server/mcp/routes.js /api/mcp/luxalgo/analytics `getMtfLedgerSnapshot` import
//   2) server/ai/nseMcp.js circuit-breaker fail-fast + single-flight ensureSession
//   3) server/ai/lib/indicators.js supertrendDirections exact parity vs prefix supertrend()
//   4) server/ai/mtfDualBoard.js single-flight coalescing + yield + LuxAlgo memo
//   5) src/components/aitrading/MTFDualBoardPanel.tsx poll throttle + no SSE storm + non-blanking guard
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

describe('Runtime Freeze & MCP Error Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('1) /api/mcp/luxalgo/analytics resolves getMtfLedgerSnapshot cleanly (no TypeError)', async () => {
    const routesSrc = fs.readFileSync(path.resolve('server/mcp/routes.js'), 'utf8');
    expect(routesSrc).toContain("import('../ai/signalLedger.js')");
    expect(routesSrc).not.toContain("import('../ai/mtfRowLedgerStore.js')");

    const { default: mcpRouter } = await import('../server/mcp/routes.js');
    const app = express();
    app.use(mcpRouter);

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as { port: number };
      const r = await fetch(`http://127.0.0.1:${addr.port}/api/mcp/luxalgo/analytics`);
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.ok).toBe(true);
      expect(body.cryptoLeakage).toBeTruthy();
      expect(body.monteCarloCrypto).toBeTruthy();
      expect(body.edgeByRegime).toBeTruthy();
      expect(body.mcp).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('2) nseMcp coalesces parallel initialize calls and trips circuit breaker fail-fast', async () => {
    const {
      callNseMcpTool,
      nseMcpHealth,
      __resetNseMcpForTests,
    } = await import('../server/ai/nseMcp.js');
    __resetNseMcpForTests();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    // Fire 6 parallel tool calls before any session exists — single-flight ensures
    // they do not fire 6 concurrent initialize waves and trip breaker fast.
    const wave1 = await Promise.all([
      callNseMcpTool('nse_candles', { symbol: 'NIFTY', timeframe: '5m', limit: 20 }, 1000),
      callNseMcpTool('nse_candles', { symbol: 'BANKNIFTY', timeframe: '5m', limit: 20 }, 1000),
      callNseMcpTool('nse_candles', { symbol: 'RELIANCE', timeframe: '5m', limit: 20 }, 1000),
      callNseMcpTool('nse_candles', { symbol: 'TCS', timeframe: '5m', limit: 20 }, 1000),
      callNseMcpTool('nse_candles', { symbol: 'SBIN', timeframe: '5m', limit: 20 }, 1000),
      callNseMcpTool('nse_candles', { symbol: 'INFY', timeframe: '5m', limit: 20 }, 1000),
    ]);
    expect(wave1.every(x => x === null)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second wave trips BREAKER_FAILS = 2 and opens circuit breaker
    await callNseMcpTool('nse_candles', { symbol: 'HDFCBANK', timeframe: '5m', limit: 20 }, 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(nseMcpHealth().available).toBe(false);

    // Subsequent calls fail-fast with 0 fetch calls while breaker is open
    const wave3 = await Promise.all([
      callNseMcpTool('nse_quote', { symbol: 'RELIANCE' }, 1000),
      callNseMcpTool('nse_market_status', {}, 1000),
    ]);
    expect(wave3).toEqual([null, null]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls.length).toBeLessThanOrEqual(1);
    __resetNseMcpForTests();
  });

  it('3) supertrendDirections matches supertrend(candles.slice(0, k)) at every trailing bar', async () => {
    const { supertrend, supertrendDirections } = await import('../server/ai/lib/indicators.js');
    const candles = [];
    const t0 = Date.UTC(2026, 11, 15, 0, 0, 0);
    let px = 100;
    for (let i = 0; i < 65; i++) {
      const wave = Math.sin(i / 6) * 2.5 + (i > 35 ? -0.35 : 0.45);
      const o = px;
      const c = Math.max(10, o + wave);
      candles.push({
        time: t0 + i * 300_000,
        open: +o.toFixed(4),
        high: +(Math.max(o, c) + 0.6).toFixed(4),
        low: +(Math.min(o, c) - 0.55).toFixed(4),
        close: +c.toFixed(4),
        volume: 1000 + i * 25,
      });
      px = c;
    }

    const dirs = supertrendDirections(candles, 10, 3);
    expect(dirs).toHaveLength(candles.length);
    for (let offset = 0; offset < 24; offset++) {
      const prefix = offset === 0 ? candles : candles.slice(0, candles.length - offset);
      const single = supertrend(prefix, 10, 3);
      expect(dirs![candles.length - 1 - offset]).toBe(single!.direction);
    }
  });

  it('4) MTFDualBoardPanel uses in-flight dedupe, non-blanking guard, and throttled polling', () => {
    const uiSrc = fs.readFileSync(path.resolve('src/components/aitrading/MTFDualBoardPanel.tsx'), 'utf8');
    const dualSrc = fs.readFileSync(path.resolve('server/ai/mtfDualBoard.js'), 'utf8');
    const routesSrc = fs.readFileSync(path.resolve('server/ai/routes.js'), 'utf8');

    expect(uiSrc).toContain('boardInflightRef');
    expect(uiSrc).toContain('b.ok !== false');
    expect(uiSrc).not.toContain('scheduleScan');
    expect(uiSrc).toContain('4_000');
    expect(dualSrc).toContain('_inflightBoards');
    expect(dualSrc).toContain('yieldMacrotask');
    expect(dualSrc).toContain('_luxAnalyticsMemo');
    expect(routesSrc).toContain('coldWaitMs');

    const mtfSrc = fs.readFileSync(path.resolve('server/ai/mtf.js'), 'utf8');
    const fnoBoardSrc = fs.readFileSync(path.resolve('server/ai/nseFnoBoard.js'), 'utf8');
    const angelSrc = fs.readFileSync(path.resolve('server/ai/angelOne.js'), 'utf8');

    expect(mtfSrc).toContain('_globalUsCandles');
    expect(mtfSrc).not.toContain("return await _indiaCandles(sym, tf, 'GLOBALFUTURES')");
    expect(fnoBoardSrc).toContain('withBoardBudget');
    expect(angelSrc).toContain('SCRIP_CACHE_FILE');
  });
});
