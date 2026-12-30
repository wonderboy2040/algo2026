// ============================================================
// test/nseFnoProGuardsAndProfitBook.test.ts
// Verifies:
//   1. CoinDCX-style 4 Auto Guard Pills in NSE F&O:
//      SNIPER (tick-triggered), SL-TRAIL (preTp1Trail),
//      APX (adverseProtectiveExit), UC-FLIP (ucFlipReverse)
//   2. NSE F&O Manual Profit Book per Lot (INR) auto-close for
//      BOTH LIVE Angel One & PAPER Weekly F&O positions
//   3. Auto Live vs Paper dailyMaxTrades quota isolation bugfix
//   4. NseFnoTab UI wiring pins for all 4 pills & Profit Book bar
// ============================================================
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(APP_ROOT, '.test-data-nsefno-guards');
process.env.NSE_FNO_SCRATCH = SCRATCH;

const mockOpenPaper = vi.fn(() => ({ ok: true, trade: { id: 910 } }));
const mockClosePaper = vi.fn((id: number, quotes: Record<string, { price: number }>, reason: string) => ({
  ok: true,
  trade: { id, closeReason: reason, realizedPnl: 650, netPnl: 610, closePrice: Object.values(quotes)[0]?.price },
}));
const mockUpdatePaperSl = vi.fn((_id: number, sl: number) => ({ ok: true, updated: true, stopLoss: sl }));
const mockPaperSummary = vi.fn(() => ({ open: [] as Record<string, unknown>[], closedToday: [] }));

vi.mock('../server/intraday/paperTrading.js', () => ({
  openPaperTrade: (...a: unknown[]) => mockOpenPaper(...a),
  closePaperTrade: (...a: unknown[]) => mockClosePaper(...(a as [number, Record<string, { price: number }>, string])),
  updatePaperTradeStopLoss: (...a: unknown[]) => mockUpdatePaperSl(...(a as [number, number])),
  getPaperSummary: () => mockPaperSummary(),
}));

const mockIsNseMarketOpen = vi.fn(() => true);
const mockFreshAllowed = vi.fn(() => true);
const mockIstMinutes = vi.fn(() => 11 * 60 + 10);
vi.mock('../server/intraday/time.js', () => ({
  isNseMarketOpen: () => mockIsNseMarketOpen(),
  freshEntriesAllowedFor: (...a: unknown[]) => mockFreshAllowed(...a),
  istMinutes: () => mockIstMinutes(),
  istDayKey: () => '2026-12-17',
}));

const mockAngelPlaceFno = vi.fn();
const mockAngelCancel = vi.fn();
const mockAngelStatus = vi.fn();
const mockAngelPositions = vi.fn();
const _angelTicks = new Map<string, { ltp: number; receivedAt: number; exchangeTime?: number }>();

// A simulated entry must not call the real exchange for divergence validation.
vi.mock('../server/ai/data.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../server/ai/data.js')>(),
  fetchNSEOptionChain: vi.fn(async () => ({ ok: true, expiry: '2026-12-17',
    rows: [{strike: 24800, CE: {ltp:120}, PE: {ltp:115}}] })),
}));

vi.mock('../server/ai/angelOne.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/angelOne.js')>();
  return {
    ...orig,
    angelConnected: () => true,
    angelFeedEnabled: () => true,
    angelPlaceFnoOrder: (...a: unknown[]) => mockAngelPlaceFno(...a),
    angelCancelOrder: (...a: unknown[]) => mockAngelCancel(...a),
    angelOrderStatus: (...a: unknown[]) => mockAngelStatus(...a),
    angelPositions: (...a: unknown[]) => mockAngelPositions(...a),
    // Wallet guard is fail-closed; fund the account so live entries pass.
    angelFunds: async () => ({ ok: true, available: 100000, used: 0, net: 100000, source: 'test', fetchedAt: Date.now() }),
    getAngelContractTick: (q: { tradingSymbol?: string; underlying?: string; expiry?: string; strike?: number; optType?: string }) => {
      if (q?.tradingSymbol && _angelTicks.has(q.tradingSymbol)) return _angelTicks.get(q.tradingSymbol);
      const k = `${q?.underlying}|${q?.expiry}|${Math.round(Number(q?.strike || 0))}|${q?.optType}`;
      return _angelTicks.get(k) || null;
    },
    getAngelTick: (sym: string) => _angelTicks.get(String(sym).toUpperCase()) || null,
  };
});

vi.mock('../server/ai/coindcxOrders.js', () => ({
  loadConfig: vi.fn(() => ({ killSwitch: false, indiaMode: 'live' })),
  todayIST: vi.fn(() => '2026-12-17'),
}));

let _mockBoard: Record<string, unknown> = {
  ok: true,
  asOf: Date.now(),
  today: '2026-12-17',
  sessionOpen: true,
  istMin: 670,
  indices: {},
  trades: [],
};

vi.mock('../server/ai/nseFnoBoard.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/nseFnoBoard.js')>();
  return {
    ...orig,
    buildNseFnoBoard: vi.fn(async () => ({ ..._mockBoard, asOf: Date.now() })),
    getCachedNseFnoBoard: vi.fn(() => ({ ..._mockBoard, asOf: Date.now() })),
  };
});

import { __setAngelScripsForTests, __resetAngelForTests } from '../server/ai/angelOne.js';
import {
  loadNseFnoConfig,
  updateNseFnoConfig,
  nseFnoAutoTick,
  watchNseFnoLivePositions,
  nseFnoStatus,
  __resetNseFnoEngineForTests,
} from '../server/ai/nseFnoEngine.js';

const CARD_CE = {
  kind: 'option-signal',
  name: 'Nifty50 17Dec 24800 CE',
  symbol: 'NIFTY',
  type: 'CE',
  strike: 24800,
  expiry: '2026-12-17',
  dte: 0,
  entry: 120,
  stopLoss: 96,
  target: 168,
  ltp: 120,
  iv: 13.5,
  lotSize: 75,
  fusedScore: 91,
  aiScore: 91,
  tier: 'ELITE',
  strongBoardQualified: true,
  liveEligibleNow: true,
  paperEligibleNow: true,
  liveChain: true,
  chainFresh: true,
  tradeable: true,
  marketLabTrigger: '5m SuperTrend+VWAP',
};

const CARD_PE = {
  ...CARD_CE,
  name: 'Nifty50 17Dec 24800 PE',
  type: 'PE',
  entry: 115,
  stopLoss: 92,
  target: 160,
  ltp: 115,
};

describe('NSE F&O — 4 CoinDCX Guards + Manual Profit Book per Lot + Quota Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fs.mkdirSync(SCRATCH, { recursive: true });
    __resetNseFnoEngineForTests();
    __resetAngelForTests();
    _angelTicks.clear();
    __setAngelScripsForTests([
      { underlying: 'NIFTY', tradingSymbol: 'NIFTY17DEC2624800CE', token: '51001', exchange: 'NFO', expiry: '2026-12-17', strike: 24800, optType: 'CE', lotSize: 75, tickSize: 0.05 },
      { underlying: 'NIFTY', tradingSymbol: 'NIFTY17DEC2624800PE', token: '51002', exchange: 'NFO', expiry: '2026-12-17', strike: 24800, optType: 'PE', lotSize: 75, tickSize: 0.05 },
    ]);
    mockPaperSummary.mockReturnValue({ open: [], closedToday: [] });
    mockAngelPlaceFno.mockImplementation(async ({ kind }: { kind: string }) => ({
      ok: true,
      orderId: `ORD-${kind}-${Math.random().toString(36).slice(2, 6)}`,
      token: '51001',
      qty: 75,
      lotSize: 75,
    }));
    mockAngelStatus.mockImplementation(async (orderId: string) => {
      if (String(orderId || '').includes('-SL-')) return { orderStatus: 'TRIGGER PENDING' };
      return { orderStatus: 'TRADED', averageTradedPrice: 120 };
    });
    mockAngelCancel.mockResolvedValue(true);
    mockAngelPositions.mockResolvedValue([]);
    _mockBoard = {
      ok: true,
      asOf: Date.now(),
      today: '2026-12-17',
      sessionOpen: true,
      istMin: 670,
      indices: {
        NIFTY: {
          spot: 24850,
          marketLab: { dir: 1, vwap: 24800, indicators: { superTrend5m: { dir: 1 } }, trendFollow: { dir: 1, isChop: false } },
        },
      },
      trades: [CARD_CE],
    };
  });

  afterEach(() => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('1) persists SNIPER, SL-TRAIL, APX, UC-FLIP & Manual Profit Book per-lot INR cleanly', () => {
    const def = loadNseFnoConfig();
    expect(def.sniperMode).toBe(true);
    expect(def.preTp1Trail).toBe('enforce');
    expect(def.adverseProtectiveExit).toBe('enforce');
    expect(def.ucFlipReverse).toBe(true);
    expect(def.profitBookPerLotINR).toBe(600);

    const up = updateNseFnoConfig({
      sniperMode: false,
      preTp1Trail: 'off',
      adverseProtectiveExit: 'enforce',
      ucFlipReverse: false,
      profitBookPerLotINR: 550,
    });
    expect(up.ok).toBe(true);
    expect(up.config?.sniperMode).toBe(false);
    expect(up.config?.preTp1Trail).toBe('off');
    expect(up.config?.trailEnabled).toBe(false);
    expect(up.config?.adverseProtectiveExit).toBe('enforce');
    expect(up.config?.ucFlipReverse).toBe(false);
    expect(up.config?.profitBookPerLotINR).toBe(550);

    expect(updateNseFnoConfig({ profitBookPerLotINR: 0 }).config?.profitBookPerLotINR).toBe(0);
  });

  it('2) auto-closes LIVE Angel One & PAPER F&O trades cleanly when profit per lot >= profitBookPerLotINR', async () => {
    updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE', enabled: true, profitBookPerLotINR: 600 });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 120, receivedAt: Date.now(), exchangeTime: Date.now() });
    const entry = await nseFnoAutoTick({});
    expect(entry.ok).toBe(true);
    expect(entry.mode).toBe('live');

    // Option moves +9 pts -> 9 * 75 = ₹675/lot >= ₹600 target
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 129, receivedAt: Date.now(), exchangeTime: Date.now() });
    mockAngelStatus.mockImplementation(async (orderId: string) => {
      if (String(orderId || '').includes('-SL-')) return { orderStatus: 'TRIGGER PENDING' };
      return { orderStatus: 'TRADED', averageTradedPrice: 129 };
    });

    const closures = await watchNseFnoLivePositions();
    expect(closures).toHaveLength(1);
    expect(closures[0].reason).toMatch(/PROFIT_BOOK ₹600\/lot hit/);
    expect(mockAngelPlaceFno.mock.calls.some(c => c[0]?.kind === 'EXIT')).toBe(true);
    expect(mockAngelCancel).toHaveBeenCalled();

    // PAPER F&O open trade hitting ₹650/lot >= ₹600 target
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 501,
        symbol: 'NIFTY24800CE',
        underlying: 'NIFTY',
        expiry: '2026-12-17',
        strike: 24800,
        optType: 'CE',
        entry: 120,
        stopLoss: 96,
        target1: 145,
        target2: 170,
        qty: 1,
        lotSize: 75,
        lastPrice: 129,
        assetKind: 'OPTION',
        openedAt: new Date(Date.now() - 90_000).toISOString(),
      }],
      closedToday: [],
    });
    const paperClosures = await watchNseFnoLivePositions();
    expect(paperClosures).toHaveLength(1);
    expect(mockClosePaper).toHaveBeenCalledWith(501, expect.any(Object), 'PROFIT_BOOK');
  });

  it('3) SL-TRAIL ratchets PAPER SL when preTp1Trail=enforce & APX cuts early on Market-Lab flip', async () => {
    updateNseFnoConfig({ enabled: true, mode: 'paper', profitBookPerLotINR: 0, preTp1Trail: 'enforce', adverseProtectiveExit: 'shadow' });
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 701,
        symbol: 'NIFTY24800CE',
        underlying: 'NIFTY',
        expiry: '2026-12-17',
        strike: 24800,
        optType: 'CE',
        entry: 100,
        stopLoss: 80,
        initialStopLoss: 80,
        target1: 140,
        target2: 170,
        qty: 1,
        lotSize: 75,
        lastPrice: 118, // +0.90R green before T1
        mfePrice: 120,
        assetKind: 'OPTION',
        openedAt: new Date(Date.now() - 60_000).toISOString(),
      }],
      closedToday: [],
    });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 118, receivedAt: Date.now(), exchangeTime: Date.now() });
    await watchNseFnoLivePositions();
    expect(mockUpdatePaperSl).toHaveBeenCalled();
    expect(mockUpdatePaperSl.mock.calls[0][1]).toBeGreaterThan(80);

    // Flip index bearish & turn APX ON -> adverse trade (-0.4R) should cut early!
    updateNseFnoConfig({ adverseProtectiveExit: 'enforce', ucFlipReverse: false });
    _mockBoard = {
      ..._mockBoard,
      indices: {
        NIFTY: { spot: 24720, marketLab: { dir: -1, vwap: 24790, indicators: { superTrend5m: { dir: -1 } }, trendFollow: { dir: -1, isChop: false } } },
      },
      trades: [CARD_PE],
    };
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 702,
        symbol: 'NIFTY24800CE',
        underlying: 'NIFTY',
        expiry: '2026-12-17',
        strike: 24800,
        optType: 'CE',
        entry: 100,
        stopLoss: 80,
        initialStopLoss: 80,
        target1: 140,
        target2: 170,
        qty: 1,
        lotSize: 75,
        lastPrice: 91, // -0.45R adverse while market flipped bearish
        mfePrice: 101,
        assetKind: 'OPTION',
        openedAt: new Date(Date.now() - 65_000).toISOString(),
      }],
      closedToday: [],
    });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 91, receivedAt: Date.now(), exchangeTime: Date.now() });
    await watchNseFnoLivePositions();
    expect(mockClosePaper).toHaveBeenCalledWith(702, expect.any(Object), 'APX_CUT');
  });

  it('4) UC-FLIP ON exits stalled CE & automatically opens confirmed opposing STRONG PE; daily quotas stay isolated', async () => {
    updateNseFnoConfig({ enabled: true, mode: 'paper', profitBookPerLotINR: 0, ucFlipReverse: true, dailyMaxTrades: 1 });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 120, receivedAt: Date.now(), exchangeTime: Date.now() });
    const pTick = await nseFnoAutoTick({});
    expect(pTick.ok).toBe(true);
    expect(pTick.mode).toBe('paper');

    // Paper daily quota reached (1/1), yet LIVE mode quota MUST remain completely independent (0/1)!
    updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE', maxOrderNotionalINR: 50000 });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 120, receivedAt: Date.now(), exchangeTime: Date.now() });
    const liveTick = await nseFnoAutoTick({});
    expect(liveTick.ok).toBe(true);
    expect(liveTick.mode).toBe('live');

    // Now test UC-FLIP in paper mode when index reverses to bearish + STRONG PE exists
    updateNseFnoConfig({ mode: 'paper', dailyMaxTrades: 6, enabled: true, ucFlipReverse: true });
    mockOpenPaper.mockClear();
    mockClosePaper.mockClear();
    _mockBoard = {
      ..._mockBoard,
      indices: {
        NIFTY: { spot: 24700, marketLab: { dir: -1, vwap: 24780, indicators: { superTrend5m: { dir: -1 } }, trendFollow: { dir: -1, isChop: false } } },
      },
      trades: [CARD_PE],
    };
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 801,
        symbol: 'NIFTY24800CE',
        underlying: 'NIFTY',
        expiry: '2026-12-17',
        strike: 24800,
        optType: 'CE',
        entry: 120,
        stopLoss: 96,
        initialStopLoss: 96,
        target1: 150,
        target2: 180,
        qty: 1,
        lotSize: 75,
        lastPrice: 114,
        mfePrice: 122,
        assetKind: 'OPTION',
        openedAt: new Date(Date.now() - 80_000).toISOString(),
      }],
      closedToday: [],
    });
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 114, receivedAt: Date.now(), exchangeTime: Date.now() });
    _angelTicks.set('NIFTY|2026-12-17|24800|PE', { ltp: 116, receivedAt: Date.now(), exchangeTime: Date.now() });

    await watchNseFnoLivePositions();
    expect(mockClosePaper).toHaveBeenCalledWith(801, expect.any(Object), 'UC_FLIP');
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);
    expect((mockOpenPaper.mock.calls[0][0] as { optType?: string }).optType).toBe('PE');

    const st = await nseFnoStatus();
    expect(st.config.ucFlipReverse).toBe(true);

    // Structural UI check: all 4 CoinDCX-style pills + Manual Profit Book bar live in NseFnoTab.tsx ONLY
    const fnoTabSrc = fs.readFileSync(path.join(APP_ROOT, 'src', 'components', 'tabs', 'NseFnoTab.tsx'), 'utf8');
    expect(fnoTabSrc).toContain('fno-sniper-toggle');
    expect(fnoTabSrc).toContain('fno-sltrail-toggle');
    expect(fnoTabSrc).toContain('fno-apx-toggle');
    expect(fnoTabSrc).toContain('fno-ucflip-toggle');
    expect(fnoTabSrc).toContain('fno-profit-book-input');
    expect(fnoTabSrc).toContain('fno-profit-book-apply');
  });

  it('5) DEFAULT config (no explicit enforce) cuts a confirmed-contra red paper trade via APX before its initial SL', async () => {
    // 2026-12-25 audit: persisted config had APX shadow + trail off + UC-FLIP
    // off, so F&O trades bled to the -1R initial SL. This pins the DEFAULT
    // posture: APX enforce by default, so a -0.45R never-green CE with a
    // flipped (bearish) Market-Lab is cut at a bounded loss — never SL_HIT.
    // __resetNseFnoEngineForTests() restores DEFAULT_NSE_FNO_CFG in beforeEach.
    expect(loadNseFnoConfig().adverseProtectiveExit).toBe('enforce');
    expect(loadNseFnoConfig().preTp1Trail).toBe('enforce');
    expect(loadNseFnoConfig().trailEnabled).toBe(true);
    expect(loadNseFnoConfig().ucFlipReverse).toBe(true);
    // Flip-branch first: with a strong opposite PE on the board, UC-FLIP
    // exits (and reverse-enters) before APX is even consulted. Disable the
    // reverse entry so the SAME confirmed-contra red trade must fall through
    // to the APX bounded-loss cut — proving APX alone, not just UC-FLIP.
    updateNseFnoConfig({ ucFlipReverse: false });
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 903,
        symbol: 'NIFTY24800CE',
        underlying: 'NIFTY',
        expiry: '2026-12-17',
        strike: 24800,
        optType: 'CE',
        entry: 100,
        stopLoss: 80,
        initialStopLoss: 80,
        target1: 140,
        target2: 170,
        qty: 1,
        lotSize: 75,
        lastPrice: 91, // -0.45R: above initial SL 80, must NOT be an SL hit
        mfePrice: 101, // never green: peakR 0.05 < 0.12
        assetKind: 'OPTION',
        openedAt: new Date(Date.now() - 65_000).toISOString(),
      }],
      closedToday: [],
    });
    _mockBoard = {
      ..._mockBoard,
      indices: {
        NIFTY: { spot: 24720, marketLab: { dir: -1, vwap: 24790, indicators: { superTrend5m: { dir: -1 } }, trendFollow: { dir: -1, isChop: false } } },
      },
      trades: [CARD_PE],
    };
    _angelTicks.set('NIFTY|2026-12-17|24800|CE', { ltp: 91, receivedAt: Date.now(), exchangeTime: Date.now() });
    const closures = await watchNseFnoLivePositions();
    expect(closures).toHaveLength(1);
    expect(closures[0].reason).toContain('APX Guard cut');
    expect(mockClosePaper).toHaveBeenCalledWith(903, expect.any(Object), 'APX_CUT');
    // Never an SL hit: price 91 is well above the initial SL 80.
    expect(mockClosePaper.mock.calls.some(c => c[2] === 'FNO_GUARD')).toBe(false);
  });
});
