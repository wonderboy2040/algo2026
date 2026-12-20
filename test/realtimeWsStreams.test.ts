import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const TEST_SCRATCH = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartai-ws-test-'));
  process.env.SMARTAI_DATA_DIR = dir;
  process.env.NSE_FNO_SCRATCH = dir;
  return dir;
});

const mockGetOptionsDesk = vi.fn();
vi.mock('../server/ai/optionsDesk.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/optionsDesk.js')>();
  return {
    ...orig,
    getOptionsDesk: (...args: unknown[]) => mockGetOptionsDesk(...args),
  };
});

const mockFetchCoinDcxTickers = vi.fn(async () => []);
vi.mock('../server/cryptoStream.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/cryptoStream.js')>();
  return {
    ...orig,
    fetchCoinDcxTickers: (...args: unknown[]) => mockFetchCoinDcxTickers(...args),
  };
});

const mockFetchFuturesPrices = vi.fn(async () => [{ pair: 'B-BTC_USDT', last: 40000 }]);
const mockFetchUsdInr = vi.fn(async () => 85);
vi.mock('../server/ai/futures.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/futures.js')>();
  return {
    ...orig,
    fetchFuturesPrices: (...args: unknown[]) => mockFetchFuturesPrices(...args),
    fetchUsdInr: (...args: unknown[]) => mockFetchUsdInr(...args),
  };
});

const mockFetchGlobalLtpMap = vi.fn(async () => new Map());
vi.mock('../server/ai/globalFutures.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/globalFutures.js')>();
  return {
    ...orig,
    fetchGlobalLtpMap: (...args: unknown[]) => mockFetchGlobalLtpMap(...args),
  };
});

import {
  classifyMtfDomain,
  computeLiveTradeR,
  normWatchSymbol,
  resolveMtfLivePrice,
} from '../src/utils/mtfLivePrices';
import {
  __injectAngelTickForTests,
  __resetAngelForTests,
  __setAngelForTests,
  __setAngelScripsForTests,
  angelPublicStatus,
  ensureAngelWeeklyChainSubscribed,
  getAngelContractTick,
  getAngelStitchedBars,
  refreshAngelOptionTicksIfIdle,
} from '../server/ai/angelOne.js';
import {
  getNseFnoChainSnapshot,
  getNseFnoLiveTicksSnapshot,
  nseFnoStatus,
  nseFnoStreamHandler,
} from '../server/ai/nseFnoEngine.js';
import { applyLiveAngelOverlay } from '../server/ai/nseFnoBoard.js';
import {
  openPaperTrade,
  backfillOptionPaperContract,
  updateOptionPaperLiveMark,
  getPaperSummary,
  _resetForTests as resetPaperTrading,
} from '../server/intraday/paperTrading.js';
import { setTick, _resetLiveFeedForTests as resetLiveFeed } from '../server/liveFeed.js';
import {
  __resetForTests as resetOrders,
  __setJournalForTests as setOrdersJournal,
  getPositionsWithPnl,
} from '../server/ai/coindcxOrders.js';

describe('Real-Time Angel One & CoinDCX WS Pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLiveFeed();
    resetOrders();
    resetPaperTrading();
    __resetAngelForTests();
  });

  afterAll(async () => {
    const fs = await import('node:fs');
    try { fs.rmSync(TEST_SCRATCH, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('normalizes MTF/CoinDCX symbols and resolves strictly within domain without INR/USDT mixing', () => {
    expect(normWatchSymbol('FUT_BTC')).toBe('BTC');
    expect(normWatchSymbol('B-EIGEN_USDT')).toBe('EIGEN');
    expect(normWatchSymbol('GLOB_NVDA')).toBe('NVDA');
    expect(normWatchSymbol('SOLINR')).toBe('SOL');
    expect(normWatchSymbol('SUI')).toBe('SUI');
    expect(normWatchSymbol('XAU')).toBe('XAU');

    expect(classifyMtfDomain('CRYPTO', { execMarket: 'GLOBALFUTURES', quoteCcy: 'USD' })).toBe('glob');
    expect(classifyMtfDomain('CRYPTO', { market: 'FUTURES', quoteCcy: 'USDT' })).toBe('fut');
    expect(classifyMtfDomain('CRYPTO', { market: 'CRYPTO', quoteCcy: 'INR' })).toBe('spot');
    expect(classifyMtfDomain('INDIA', { market: 'INDIA' })).toBe('india');

    const liveMap = {
      FUT_BTC: { price: 45123.5, src: 'coindcx-fut-ws' },
      'CRYPTO|BTC': { price: 4510000, src: 'coindcx-spot-ws' },
      'GLOBALFUTURES|NVDA': { price: 141.25, src: 'coindcx-glob-rt' },
    };
    const futRes = resolveMtfLivePrice(liveMap, undefined, 'CRYPTO', { symbol: 'BTC', market: 'FUTURES', quoteCcy: 'USDT' });
    expect(futRes).toEqual({ price: 45123.5, src: 'coindcx-fut-ws' });
    const spotRes = resolveMtfLivePrice(liveMap, undefined, 'CRYPTO', { symbol: 'BTC', market: 'CRYPTO', quoteCcy: 'INR' });
    expect(spotRes).toEqual({ price: 4510000, src: 'coindcx-spot-ws' });
    const globRes = resolveMtfLivePrice(liveMap, undefined, 'CRYPTO', { symbol: 'NVDA', execMarket: 'GLOBALFUTURES', quoteCcy: 'USD' });
    expect(globRes).toEqual({ price: 141.25, src: 'coindcx-glob-rt' });

    expect(computeLiveTradeR('LONG', 100, 95, 110, 0)).toBe(2);
    expect(computeLiveTradeR('SHORT', 100, 105, 92.5, 0)).toBe(1.5);
  });

  it('subscribes weekly option strikes automatically & overlays live Angel WS ticks onto NSE F&O chain snapshot', async () => {
    __setAngelForTests();
    const expiry = '2099-12-29';
    __setAngelScripsForTests([
      { underlying: 'NIFTY', tradingSymbol: 'NIFTY29DEC9925750CE', token: '64067', exchange: 'NFO', exchangeType: 2, expiry, strike: 25750, optType: 'CE', lotSize: 75 },
      { underlying: 'NIFTY', tradingSymbol: 'NIFTY29DEC9925750PE', token: '64068', exchange: 'NFO', exchangeType: 2, expiry, strike: 25750, optType: 'PE', lotSize: 75 },
      { underlying: 'SENSEX', tradingSymbol: 'SENSEX99D2483800CE', token: '88001', exchange: 'BFO', exchangeType: 4, expiry: '2099-12-24', strike: 83800, optType: 'CE', lotSize: 20 },
    ]);

    __injectAngelTickForTests({ key: 'NIFTY', exchangeType: 1, token: '99926000', ltp: 25755, kind: 'INDEX' });
    __injectAngelTickForTests({ key: 'SENSEX', exchangeType: 3, token: '99919000', ltp: 83810, kind: 'INDEX' });

    const added = await ensureAngelWeeklyChainSubscribed();
    expect(added).toBeGreaterThanOrEqual(2);
    expect(angelPublicStatus().subscribed).toBeGreaterThanOrEqual(2);

    __injectAngelTickForTests({
      key: 'OPT:NIFTY29DEC9925750CE',
      exchangeType: 2,
      token: '64067',
      ltp: 184.65,
      kind: 'OPTIDX',
      tradingSymbol: 'NIFTY29DEC9925750CE',
      underlying: 'NIFTY',
      strike: 25750,
      optType: 'CE',
      expiry,
    });
    __injectAngelTickForTests({
      key: 'OPT:NIFTY29DEC9925750PE',
      exchangeType: 2,
      token: '64068',
      ltp: 141.2,
      kind: 'OPTIDX',
      tradingSymbol: 'NIFTY29DEC9925750PE',
      underlying: 'NIFTY',
      strike: 25750,
      optType: 'PE',
      expiry,
    });

    expect(getAngelContractTick({ underlying: 'NIFTY', expiry, strike: 25750, optType: 'CE' })?.ltp).toBe(184.65);

    mockGetOptionsDesk.mockResolvedValueOnce({
      ok: true,
      symbol: 'NIFTY',
      spot: 25700,
      expiry,
      source: 'nse-rest-stale',
      rows: [
        { strike: 25750, callLTP: 150, putLTP: 120, callOI: 100000, putOI: 90000 },
      ],
    });

    const chain = await getNseFnoChainSnapshot('NIFTY');
    expect(chain.spot).toBe(25755);
    expect(chain.spotSource).toBe('angel-ws');
    expect(chain.rows[0].callLTP).toBe(184.65);
    expect(chain.rows[0].putLTP).toBe(141.2);
    expect(chain.rows[0].callSource).toBe('angel-ws');
    expect(chain.rows[0].putSource).toBe('angel-ws');
  });

  it('does not let pre-tick empty warmup or NIFTY warmup block SENSEX weekly option subscriptions', async () => {
    __setAngelForTests();
    const nExp = '2099-12-29';
    const sExp = '2099-12-24';
    __setAngelScripsForTests([
      { underlying: 'NIFTY', tradingSymbol: 'NIFTY29DEC9925750CE', token: '64067', exchange: 'NFO', exchangeType: 2, expiry: nExp, strike: 25750, optType: 'CE', lotSize: 65 },
      { underlying: 'SENSEX', tradingSymbol: 'SENSEX99D2483800CE', token: '88001', exchange: 'BFO', exchangeType: 4, expiry: sExp, strike: 83800, optType: 'CE', lotSize: 20 },
    ]);

    // Pre-tick call when spots are still absent must return 0 and NOT lock out subsequent calls
    expect(await ensureAngelWeeklyChainSubscribed()).toBe(0);

    // First NIFTY spot arrives -> subscribes NIFTY options only
    __injectAngelTickForTests({ key: 'NIFTY', exchangeType: 1, token: '99926000', ltp: 25755, kind: 'INDEX' });
    expect(await ensureAngelWeeklyChainSubscribed()).toBe(1);

    // Moments later SENSEX spot arrives -> must ALSO subscribe SENSEX without 20s lockout
    __injectAngelTickForTests({ key: 'SENSEX', exchangeType: 3, token: '99919000', ltp: 83810, kind: 'INDEX' });
    expect(await ensureAngelWeeklyChainSubscribed()).toBe(1);
    expect(angelPublicStatus().subscribed).toBeGreaterThanOrEqual(4);
  });

  it('prices open FUTURES / GLOBALFUTURES / CRYPTO positions directly from fresh WS liveFeed ticks before REST fallbacks', async () => {
    setOrdersJournal({
      entries: [],
      positions: [
        { id: 'f1', status: 'OPEN', market: 'FUTURES', symbol: 'BTC', pair: 'B-BTC_USDT', side: 'LONG', entryPrice: 44000, qty: 0.1 },
        { id: 'g1', status: 'OPEN', market: 'GLOBALFUTURES', symbol: 'NVDA', pair: 'B-NVDA_USDC', side: 'SHORT', entryPrice: 145, qty: 2 },
        { id: 's1', status: 'OPEN', market: 'CRYPTO', symbol: 'SOL', pair: 'SOLINR', side: 'LONG', entryPrice: 12000, qty: 1 },
      ],
    });

    setTick('FUT_BTC', { price: 45200, time: Date.now() }, 'coindcx-fut-ws');
    setTick('GLOB_NVDA', { price: 140, time: Date.now() }, 'coindcx-glob-rt');
    setTick('IN_SOL', { price: 12450, time: Date.now() }, 'coindcx-spot-ws');

    const res = await getPositionsWithPnl();
    const byId = Object.fromEntries(res.positions.map((p: { id: string }) => [p.id, p]));

    expect(byId.f1.ltp).toBe(45200);
    expect(byId.f1.priceSource).toBe('coindcx-fut-ws');
    // (45200 - 44000) * 0.1 * 85 = 10200 INR
    expect(byId.f1.unrealizedPnlINR).toBe(10200);

    expect(byId.g1.ltp).toBe(140);
    expect(byId.g1.priceSource).toBe('coindcx-glob-rt');
    // SHORT: (145 - 140) * 2 * 85 = 850 INR
    expect(byId.g1.unrealizedPnlINR).toBe(850);

    expect(byId.s1.ltp).toBe(12450);
    expect(byId.s1.priceSource).toBe('coindcx-spot-ws');
    expect(byId.s1.unrealizedPnlINR).toBe(450);

    // Since all open positions had fresh WS ticks, slower REST feeds were not redundantly queried
    expect(mockFetchFuturesPrices).not.toHaveBeenCalled();
    expect(mockFetchGlobalLtpMap).not.toHaveBeenCalled();
    expect(mockFetchCoinDcxTickers).not.toHaveBeenCalled();
  });

  it('chunks >50 stale NFO+BFO contracts without starving SENSEX & coalesces concurrent chain warmup', async () => {
    __setAngelForTests();
    const nExp = '2099-12-29';
    const sExp = '2099-12-24';
    const contracts = [];
    for (let i = -10; i <= 10; i++) {
      const nStrike = 25800 + i * 50;
      contracts.push(
        { underlying: 'NIFTY', tradingSymbol: `NIFTY29DEC99${nStrike}CE`, token: String(50000 + i + 20), exchange: 'NFO', exchangeType: 2, expiry: nExp, strike: nStrike, optType: 'CE', lotSize: 65 },
        { underlying: 'NIFTY', tradingSymbol: `NIFTY29DEC99${nStrike}PE`, token: String(51000 + i + 20), exchange: 'NFO', exchangeType: 2, expiry: nExp, strike: nStrike, optType: 'PE', lotSize: 65 },
      );
      const sStrike = 83800 + i * 100;
      contracts.push(
        { underlying: 'SENSEX', tradingSymbol: `SENSEX99D24${sStrike}CE`, token: String(80000 + i + 20), exchange: 'BFO', exchangeType: 4, expiry: sExp, strike: sStrike, optType: 'CE', lotSize: 20 },
        { underlying: 'SENSEX', tradingSymbol: `SENSEX99D24${sStrike}PE`, token: String(81000 + i + 20), exchange: 'BFO', exchangeType: 4, expiry: sExp, strike: sStrike, optType: 'PE', lotSize: 20 },
      );
    }
    __setAngelScripsForTests(contracts);
    __injectAngelTickForTests({ key: 'NIFTY', exchangeType: 1, token: '99926000', ltp: 25805, kind: 'INDEX' });
    __injectAngelTickForTests({ key: 'SENSEX', exchangeType: 3, token: '99919000', ltp: 83810, kind: 'INDEX' });

    // Concurrent warmup calls for NIFTY & SENSEX must both register cleanly (42 + 42 = 84 options + 2 indices)
    const [a1, a2] = await Promise.all([
      ensureAngelWeeklyChainSubscribed({ NIFTY: 25805 }),
      ensureAngelWeeklyChainSubscribed({ SENSEX: 83810 }),
    ]);
    expect(a1 + a2).toBeGreaterThanOrEqual(84);

    const quoteCalls: Array<{ NFO?: string[]; BFO?: string[] }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const exchTokens = (body?.exchangeTokens || {}) as { NFO?: string[]; BFO?: string[] };
      quoteCalls.push(exchTokens);
      const fetched = [
        ...(exchTokens.NFO || []).map(tok => ({ exchange: 'NFO', symbolToken: tok, ltp: 135.5, close: 130 })),
        ...(exchTokens.BFO || []).map(tok => ({ exchange: 'BFO', symbolToken: tok, ltp: 642.25, close: 620 })),
      ];
      return new Response(JSON.stringify({ status: true, data: { fetched } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const prioritySensex = contracts.find(c => c.tradingSymbol === 'SENSEX99D2483800CE')!;
      const updated = await refreshAngelOptionTicksIfIdle(null, 0, [prioritySensex]);
      expect(updated).toBe(84);
      expect(quoteCalls.length).toBe(2);
      // Every chunk is <= 50 tokens AND first chunk must cover BFO ATM priority + interleaved NIFTY/SENSEX
      expect((quoteCalls[0].NFO?.length || 0) + (quoteCalls[0].BFO?.length || 0)).toBeLessThanOrEqual(50);
      expect(quoteCalls[0].BFO?.length || 0).toBeGreaterThan(15);

      expect(getAngelContractTick({ underlying: 'SENSEX', expiry: sExp, strike: 83800, optType: 'CE' })?.ltp).toBe(642.25);
      expect(getAngelContractTick({ underlying: 'NIFTY', expiry: nExp, strike: 25800, optType: 'CE' })?.ltp).toBe(135.5);
      const st = angelPublicStatus();
      expect(st.optionTicks).toBe(84);
      expect(st.optionRefresh?.ok).toBe(2);
      expect(st.optionRefresh?.lastErr).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('persists option contract metadata on paper trades and syncs live Angel ticks to nseFnoStatus + live-ticks snapshot', async () => {
    __setAngelForTests();
    const expiry = '2099-12-24';
    __setAngelScripsForTests([
      { underlying: 'SENSEX', tradingSymbol: 'SENSEX99D2483900CE', token: '825856', exchange: 'BFO', exchangeType: 4, expiry, strike: 83900, optType: 'CE', lotSize: 20 },
    ]);

    const opened = openPaperTrade({
      symbol: 'SENSEX83900CE',
      direction: 'LONG',
      entry: 550,
      qty: 1,
      stopLoss: 480,
      target1: 620,
      target2: 700,
      market: 'INDIA',
      assetKind: 'OPTION',
      underlying: 'SENSEX',
      strike: 83900,
      optType: 'CE',
      expiry,
      iv: 13.5,
      lotSize: 20,
    });
    expect(opened.ok).toBe(true);
    expect(opened.trade.token).toBeUndefined();

    const changed = backfillOptionPaperContract(opened.trade.id, {
      tradingSymbol: 'SENSEX99D2483900CE',
      token: '825856',
      exchange: 'BFO',
    });
    expect(changed).toBe(true);

    __injectAngelTickForTests({
      key: 'OPT:SENSEX99D2483900CE',
      exchangeType: 4,
      token: '825856',
      ltp: 615.4,
      kind: 'OPTIDX',
      tradingSymbol: 'SENSEX99D2483900CE',
      underlying: 'SENSEX',
      strike: 83900,
      optType: 'CE',
      expiry,
    });

    expect(updateOptionPaperLiveMark(opened.trade.id, 615.4, 'angel-ws')).toBe(true);
    const sum = getPaperSummary('INDIA');
    const row = sum.open.find((r: { id: number }) => r.id === opened.trade.id);
    expect(row?.tradingSymbol).toBe('SENSEX99D2483900CE');
    expect(row?.token).toBe('825856');
    expect(row?.exchange).toBe('BFO');
    expect(row?.lastPrice).toBe(615.4);
    expect(row?.unrealizedPnl).toBe(1308);

    const status = await nseFnoStatus();
    expect(status.angelFeed.optionTicks).toBeGreaterThanOrEqual(1);
    expect(status.paperOpen[0].tradingSymbol).toBe('SENSEX99D2483900CE');
    expect(status.paperOpen[0].lastPrice).toBe(615.4);
    expect(status.paperOpen[0].tickSource).toBe('angel-ws');

    const delta = await getNseFnoLiveTicksSnapshot(-1);
    expect(delta.ok).toBe(true);
    expect(delta.ticks['OPT:SENSEX99D2483900CE']?.ltp).toBe(615.4);
  });

  it('applyLiveAngelOverlay invalidates STRONG CE card when live Angel WS spot breaches Spot SL', () => {
    __setAngelForTests();
    __injectAngelTickForTests({
      key: 'NIFTY',
      exchangeType: 1,
      token: '99926000',
      ltp: 24780,
      kind: 'INDEX',
    });
    const payload = {
      ok: true,
      indices: { NIFTY: { symbol: 'NIFTY', spot: 24920, spotChangePct: 0.4, marketLab: { vwap: 24880, indicators: { superTrend5m: { line: 24890 } } } } },
      trades: [
        {
          symbol: 'NIFTY',
          name: 'NIFTY 24900 CE',
          type: 'CE',
          expiry: '2099-12-24',
          strike: 24900,
          entry: 120,
          stopLoss: 90,
          target: 180,
          lotSize: 75,
          tradeable: true,
          strongBoardQualified: true,
          liveEligibleNow: true,
          paperEligibleNow: true,
          indexLevels: { spot: 24920, stopLoss: 24820, target1: 25020 },
        },
      ],
    };
    const next = applyLiveAngelOverlay(payload);
    expect(next.indices.NIFTY.spot).toBe(24780);
    expect(next.trades[0].spotInvalidated).toBe(true);
    expect(next.trades[0].strongBoardQualified).toBe(false);
    expect(next.trades[0].liveEligibleNow).toBe(false);
    expect(next.strongCount).toBe(0);
  });

  it('nseFnoStreamHandler emits snapshot on connect and pushes leading live Angel WS tick within 100ms', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-06-15T10:01:12+05:30'));
    __setAngelForTests();
    const writes: string[] = [];
    const handlers: Record<string, Array<() => void>> = {};
    const req = {
      on: (ev: string, fn: () => void) => { (handlers[ev] = handlers[ev] || []).push(fn); },
    };
    const res = {
      writeHead: () => {},
      flushHeaders: () => {},
      write: (chunk: string) => { writes.push(chunk); return true; },
      end: () => {},
      socket: { writableLength: 0 },
    };
    nseFnoStreamHandler(req as never, res as never);
    try {
      expect(writes.some(w => w.includes('event: snapshot'))).toBe(true);
      const before = writes.length;
      __injectAngelTickForTests({
        key: 'NIFTY',
        exchangeType: 1,
        token: '99926000',
        ltp: 24955.5,
        kind: 'INDEX',
      });
      expect(writes.length).toBeGreaterThan(before);
      expect(writes.slice(before).some(w => w.includes('event: tick') && w.includes('24955.5'))).toBe(true);
      const count = writes.length;
      for (const ltp of [24960, 24951, 24958]) __injectAngelTickForTests({key:'NIFTY', ltp});
      vi.advanceTimersByTime(99);
      expect(writes.length).toBe(count);
      vi.advanceTimersByTime(1);
      expect(writes.length).toBe(count + 1);
      expect(writes.at(-1)).toContain('24958');
      for (const tf of [1,5,15]) {
        expect(getAngelStitchedBars('NIFTY', tf).at(-1)).toMatchObject({
          open:24955.5, high:24960, low:24951, close:24958,
        });
      }
    } finally {
      vi.useRealTimers();
      (handlers.close || []).forEach(fn => fn());
    }
  });
});
