// ============================================================
// test/nseFnoBoardAndEngine.test.ts — v21.53 ANGEL ONE F&O
// ------------------------------------------------------------
// Covers:
//   1. Angel One RFC-6238 TOTP, OpenAPIScripMaster NFO/BFO OPTIDX
//      & NSE -EQ parsing (paise strike normalization), holiday shifts,
//      and STOPLOSS_LIMIT order bodies.
//   2. Angel One WS 2.0 binary Mode-2 packet parser, tick hub, and
//      1m -> 5m bar stitching for live Market-Lab SMC/ORB15.
//   3. Strong Trade Board scoring, costR checks, and model caps.
//   4. Auto Live vs Paper execution via Angel One SmartAPI, live
//      WS option premium routing, and broker SL double-sell guard.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(APP_ROOT, '.test-data-nsefno-angel');
process.env.NSE_FNO_SCRATCH = SCRATCH;

// ---- Shared mocks ----
const mockOpenPaper = vi.fn(() => ({ ok: true, trade: { id: 901 } }));
const mockPaperSummary = vi.fn(() => ({ open: [], closedToday: [] }));
vi.mock('../server/intraday/paperTrading.js', () => ({
  openPaperTrade: (...a: unknown[]) => mockOpenPaper(...a),
  getPaperSummary: () => mockPaperSummary(),
}));

const mockIsNseMarketOpen = vi.fn(() => true);
const mockFreshAllowed = vi.fn(() => true);
const mockIstMinutes = vi.fn(() => 10 * 60 + 15);
vi.mock('../server/intraday/time.js', () => ({
  isNseMarketOpen: () => mockIsNseMarketOpen(),
  freshEntriesAllowedFor: (...a: unknown[]) => mockFreshAllowed(...a),
  istMinutes: () => mockIstMinutes(),
  istDayKey: () => '2026-12-15',
}));

const mockAngelPlaceFno = vi.fn();
const mockAngelCancel = vi.fn();
const mockAngelStatus = vi.fn();
const mockAngelPositions = vi.fn();
let _angelConnectedFlag = true;
let _angelFeedFlag = true;
const _angelTicks = new Map<string, { ltp: number; receivedAt: number; exchangeTime?: number; source?: string; tradingSymbol?: string }>();

vi.mock('../server/ai/angelOne.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/angelOne.js')>();
  return {
    ...orig,
    angelConnected: () => _angelConnectedFlag,
    angelFeedEnabled: () => _angelConnectedFlag && _angelFeedFlag,
    angelPlaceFnoOrder: (...a: unknown[]) => mockAngelPlaceFno(...a),
    angelCancelOrder: (...a: unknown[]) => mockAngelCancel(...a),
    angelOrderStatus: (...a: unknown[]) => mockAngelStatus(...a),
    angelPositions: (...a: unknown[]) => mockAngelPositions(...a),
    getAngelContractTick: (q: { tradingSymbol?: string; underlying?: string; expiry?: string; strike?: number; optType?: string }) => {
      if (q?.tradingSymbol && _angelTicks.has(q.tradingSymbol)) return _angelTicks.get(q.tradingSymbol);
      const k = `${q?.underlying}|${q?.expiry}|${Math.round(Number(q?.strike || 0))}|${q?.optType}`;
      return _angelTicks.get(k) || null;
    },
  };
});

let _nseChainQuote = 112;
let _bseChainQuote = 315;
vi.mock('../server/ai/data.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/data.js')>();
  return {
    ...orig,
    isNseOpen: () => mockIsNseMarketOpen(),
    fetchNSEOptionChain: vi.fn(async () => ({
      ok: true,
      source: 'nse',
      expiry: '2026-12-15',
      spot: 24850,
      rows: [{ strike: 24800, CE: { ltp: _nseChainQuote, iv: 13.5, oi: 250000 }, PE: { ltp: 82, iv: 14.1, oi: 180000 } }],
    })),
    fetchBSEOptionChain: vi.fn(async () => ({
      ok: true,
      source: 'bse',
      expiry: '2026-12-17',
      spot: 81600,
      rows: [{ strike: 81600, CE: { ltp: _bseChainQuote, iv: 14.0, oi: 90000 }, PE: { ltp: 280, iv: 14.4, oi: 75000 } }],
    })),
  };
});

vi.mock('../server/ai/coindcxOrders.js', () => ({
  loadConfig: vi.fn(() => ({ killSwitch: false, indiaMode: 'live' })),
  todayIST: vi.fn(() => '2026-12-15'),
}));

let _mockBoardTrades: Record<string, unknown>[] = [];
vi.mock('../server/ai/nseFnoBoard.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../server/ai/nseFnoBoard.js')>();
  return {
    ...orig,
    buildNseFnoBoard: vi.fn(async () => ({
      ok: true,
      asOf: Date.now(),
      today: '2026-12-15',
      sessionOpen: true,
      istMin: 615,
      marketStatusLabel: 'NSE/BSE LIVE SESSION',
      vix: 13.8,
      indices: {},
      trades: _mockBoardTrades,
      strongTrades: _mockBoardTrades.filter((t) => t.strongBoardQualified),
      strongCount: _mockBoardTrades.filter((t) => t.strongBoardQualified).length,
    })),
  };
});

import {
  generateAngelTotp,
  parseAngelScripMaster,
  resolveAngelOptionContract,
  angelFnoOrderBody,
  parseAngelBinaryPacket,
  ingestAngelParsedTick,
  getAngelTick,
  getAngelStitchedBars,
  __setAngelScripsForTests,
  __injectAngelTickForTests,
  __resetAngelForTests,
} from '../server/ai/angelOne.js';
import {
  computeMarketLabIndex,
  synthesizeTrendOptionCards,
  computeOptionCostEstimate,
  scoreFnoBoardCandidate,
} from '../server/ai/nseFnoBoard.js';
import {
  DEFAULT_NSE_FNO_CFG,
  updateNseFnoConfig,
  toggleNseFnoAuto,
  nseFnoAutoTick,
  executeNseFnoOrder,
  watchNseFnoLivePositions,
  nseFnoStatus,
  loadNseFnoState,
  saveNseFnoState,
  __resetNseFnoEngineForTests,
} from '../server/ai/nseFnoEngine.js';

function build5mSampleCandles({ bull = true } = {}) {
  const bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
  const prevBase = Date.parse('2026-12-14T03:45:00Z');
  for (let i = 0; i < 60; i++) {
    const px = 24700 + Math.sin(i / 5) * 40;
    bars.push({
      time: prevBase + i * 5 * 60_000,
      open: px - 5,
      high: px + 25,
      low: px - 25,
      close: px,
      volume: 1000,
    });
  }
  const curBase = Date.parse('2026-12-15T03:45:00Z');
  for (let i = 0; i < 40; i++) {
    const drift = bull ? i * 5 : -i * 5;
    const base = 24750 + drift;
    const o = base;
    const c = bull ? base + 8 : base - 8;
    bars.push({
      time: curBase + i * 5 * 60_000,
      open: o,
      high: Math.max(o, c) + 6,
      low: Math.min(o, c) - 6,
      close: c,
      volume: 1200 + i * 10,
    });
  }
  return bars;
}

/**
 * v21.54: the raw sample-candle market lab is deliberately stretched (RSI5m
 * 97.3, VWAP +4.9 ATR) — it now models a CHASE setup that the extension
 * penalty blocks. This helper keeps the same trend alignment but resets
 * momentum to a fresh, non-extended entry (RSI 58, BB%B 0.66, VWAP 0.4 ATR).
 */
function buildFreshQualifyingMl() {
  const base = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
  return {
    ...base,
    vwap: 24955,
    spot: 24965,
    indicators: {
      ...(base.indicators || {}),
      rsi5m: 58,
      bollinger5m: { ...((base.indicators?.bollinger5m as Record<string, unknown>) || {}), percentB: 0.66 },
      atr5m: 25,
    },
  };
}

const SAMPLE_LIVE_CARD = {
  kind: 'option-signal',
  name: 'Nifty50 15Dec 24800 CE',
  symbol: 'NIFTY',
  type: 'CE',
  strike: 24800,
  direction: 'LONG',
  expiry: '2026-12-15',
  expiryLabel: '15Dec',
  dte: 0,
  entry: 112,
  target: 146,
  stopLoss: 92,
  ltp: 112,
  delta: 0.52,
  theta: -14,
  iv: 13.5,
  lotSize: 75,
  perLotCost: 8400,
  perLotRisk: 1500,
  perLotReward: 2550,
  rr: 1.7,
  // Synthesized board cards always carry POP; keep the fixture realistic.
  pop: 62,
  aiScore: 84,
  tier: 'STRONG',
  strongSignal: true,
  venue: 'NSE',
  liveChain: true,
  chainFresh: true,
  chainAgeMs: 2500,
  chainConfluence: { aligned: true, opposed: false, pts: 6, direction: 'BULLISH', score: 78 },
  aiConfirm: { provider: 'freellmapi', verdict: 'CONFIRMED', confidence: 82, reason: 'Structure & OI aligned' },
  aiConflict: false,
  tradeable: true,
  source: 'nse',
  note: 'live',
};

describe('v21.53 Angel One SmartAPI — TOTP, OpenAPIScripMaster & WS 2.0 binary parser', () => {
  beforeEach(() => {
    __resetAngelForTests();
  });

  it('generateAngelTotp computes RFC 6238 6-digit TOTP and rejects invalid Base32', () => {
    // Known RFC 6238 test secret JBSWY3DPEHPK3PXP at epoch 60 -> 6 digits
    const code = generateAngelTotp('JBSWY3DPEHPK3PXP', 60);
    expect(code).toMatch(/^\d{6}$/);
    expect(generateAngelTotp('jbsw y3dp ehpk 3pxp', 60)).toBe(code);
    expect(() => generateAngelTotp('NOT!VALID!BASE32', 60)).toThrow(/TOTP secret/);
  });

  it('parseAngelScripMaster parses NFO NIFTY, BFO SENSEX OPTIDX (paise strike / 100) and NSE -EQ', () => {
    const records = [
      { token: '2885', symbol: 'RELIANCE-EQ', name: 'RELIANCE', expiry: '', strike: '-1', lotsize: '1', instrumenttype: '', exch_seg: 'NSE', tick_size: '5.000000' },
      { token: '51001', symbol: 'NIFTY15DEC2624800CE', name: 'NIFTY', expiry: '15DEC2026', strike: '2480000.000000', lotsize: '75', instrumenttype: 'OPTIDX', exch_seg: 'NFO', tick_size: '5.000000' },
      { token: '88001', symbol: 'SENSEX26D1781600CE', name: 'SENSEX', expiry: '17DEC2026', strike: '8160000.000000', lotsize: '20', instrumenttype: 'OPTIDX', exch_seg: 'BFO', tick_size: '5.000000' },
      { token: '99999', symbol: 'RELIANCE15DEC261300CE', name: 'RELIANCE', expiry: '15DEC2026', strike: '130000.000000', lotsize: '500', instrumenttype: 'OPTSTK', exch_seg: 'NFO', tick_size: '5.000000' },
    ];
    const parsed = parseAngelScripMaster(records);
    expect(parsed.equityBySymbol.RELIANCE.token).toBe('2885');
    expect(parsed.fnoContracts).toHaveLength(2);
    expect(parsed.fnoByKey['NIFTY|2026-12-15|24800|CE'].exchange).toBe('NFO');
    expect(parsed.fnoByKey['NIFTY|2026-12-15|24800|CE'].lotSize).toBe(75);
    expect(parsed.fnoByKey['SENSEX|2026-12-17|81600|CE'].exchange).toBe('BFO');
    expect(parsed.fnoByKey['SENSEX|2026-12-17|81600|CE'].strike).toBe(81600);
  });

  it('resolveAngelOptionContract handles +/-2 day holiday expiry shift & angelFnoOrderBody builds STOPLOSS_LIMIT', async () => {
    __setAngelScripsForTests([
      {
        underlying: 'SENSEX',
        tradingSymbol: 'SENSEX26D1681600CE',
        token: '88005',
        exchange: 'BFO',
        expiry: '2026-12-16',
        strike: 81600,
        optType: 'CE',
        lotSize: 20,
        tickSize: 0.05,
      },
    ]);
    const c = await resolveAngelOptionContract({ underlying: 'SENSEX', expiry: '2026-12-17', strike: 81600, optType: 'CE' });
    expect(c?.token).toBe('88005');

    const sl = angelFnoOrderBody({
      tradingSymbol: 'SENSEX26D1681600CE',
      token: '88005',
      exchange: 'BFO',
      side: 'BUY',
      quantity: 20,
      kind: 'SL',
      triggerPrice: 250,
    });
    expect(sl.variety).toBe('STOPLOSS');
    expect(sl.ordertype).toBe('STOPLOSS_LIMIT');
    expect(sl.transactiontype).toBe('SELL');
    expect(sl.exchange).toBe('BFO');
    expect(sl.triggerprice).toBe('250');
    expect(Number(sl.price)).toBeLessThan(250);
  });

  it('parseAngelBinaryPacket decodes Mode-2 WS 2.0 binary packet & stitches live 5m bars', () => {
    const buf = Buffer.alloc(123);
    buf.writeUInt8(2, 0); // Mode 2 (Quote)
    buf.writeUInt8(1, 1); // NSE
    buf.write('99926000', 2, 'utf8');
    const tMs = BigInt(Date.parse('2026-12-15T04:46:00Z')); // 10:16 IST
    buf.writeBigInt64LE(tMs, 35);
    buf.writeBigInt64LE(2485055n, 43); // 24850.55 INR in paise
    buf.writeBigInt64LE(123456n, 67); // vol
    buf.writeBigInt64LE(2480000n, 91); // open
    buf.writeBigInt64LE(2489000n, 99); // high
    buf.writeBigInt64LE(2478000n, 107); // low
    buf.writeBigInt64LE(2472000n, 115); // prev close

    const parsed = parseAngelBinaryPacket(buf);
    expect(parsed?.token).toBe('99926000');
    expect(parsed?.ltp).toBeCloseTo(24850.55, 2);
    expect(parsed?.prev).toBeCloseTo(24720, 2);

    __injectAngelTickForTests({ key: 'NIFTY', exchangeType: 1, token: '99926000', ltp: 24840, prev: 24720, tSec: Number(tMs / 1000n) - 60 });
    expect(ingestAngelParsedTick(parsed!)).toBe(true);
    const live = getAngelTick('NIFTY');
    expect(live?.ltp).toBeCloseTo(24850.55, 2);
    expect(live?.source).toBe('angel-ws');

    const stitched = getAngelStitchedBars('NIFTY', 5, build5mSampleCandles({ bull: true }));
    expect(stitched.length).toBeGreaterThan(95);
    expect(stitched.some(b => b.close === 24850.55)).toBe(true);
  });
});

describe('v21.53 NSE F&O — Market-Lab SMC + Strong Trade Board scoring', () => {
  it('computeMarketLabIndex identifies BULL ORB15 + Trend I + positive displacement', () => {
    const ml = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
    expect(ml.available).toBe(true);
    expect(ml.orb15?.state).toBe('BULL');
    expect(ml.trendI).toBe('BULL');
    expect(ml.dir).toBe(1);
    expect((ml.displacement ?? 0)).toBeGreaterThan(0);
    expect(ml.pdh).toBeGreaterThan(24700);
  });

  it('computeOptionCostEstimate flags micro-SL options with excessive costR', () => {
    const cheap = computeOptionCostEstimate({ venue: 'NSE', entry: 120, target: 155, lotSize: 75, perLotRisk: 1500 });
    expect(cheap.costOk).toBe(true);
    expect(cheap.costR).toBeLessThan(0.2);

    const toxic = computeOptionCostEstimate({ venue: 'NSE', entry: 120, target: 124, lotSize: 75, perLotRisk: 150 });
    expect(toxic.costOk).toBe(false);
    expect(toxic.costR).toBeGreaterThan(0.3);
  });

  it('scoreFnoBoardCandidate qualifies fresh aligned ELITE/STRONG while capping BS-model chains', () => {
    // v21.54 [EXTENSION-RISK PENALTY]: the raw sample-candle lab is stretched
    // (RSI5m 97.3, BB%B 0.91, VWAP +4.9 ATR) → severe chase, cannot qualify.
    const stretchedMl = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
    const stretched = scoreFnoBoardCandidate(SAMPLE_LIVE_CARD, stretchedMl, { sessionOpen: true, istMin: 615 });
    expect(stretched.strongBoardQualified).toBe(false);
    expect(stretched.extensionRisk.severe).toBe(true);
    expect(stretched.gates.extensionOk).toBe(false);
    expect(stretched.fusedScore).toBeLessThanOrEqual(79);

    // Fresh (non-extended) aligned setup still qualifies ELITE/STRONG.
    const bullMl = buildFreshQualifyingMl();
    const strong = scoreFnoBoardCandidate(SAMPLE_LIVE_CARD, bullMl, { sessionOpen: true, istMin: 615 });
    expect(strong.extensionRisk.penalty).toBe(0);
    expect(strong.strongBoardQualified).toBe(true);
    expect(strong.tier).toBe('ELITE');
    expect(strong.fusedScore).toBeGreaterThanOrEqual(85);
    expect(strong.gates.chainFresh).toBe(true);

    // v21.54 POP gate: low POP cannot qualify even with trend alignment.
    const lowPop = scoreFnoBoardCandidate({ ...SAMPLE_LIVE_CARD, pop: 25 }, bullMl, { sessionOpen: true, istMin: 615 });
    expect(lowPop.gates.popOk).toBe(false);
    expect(lowPop.strongBoardQualified).toBe(false);
    const highPop = scoreFnoBoardCandidate({ ...SAMPLE_LIVE_CARD, pop: 80 }, bullMl, { sessionOpen: true, istMin: 615 });
    expect(highPop.fusedScore).toBeGreaterThan(scoreFnoBoardCandidate({ ...SAMPLE_LIVE_CARD, pop: 35 }, bullMl, { sessionOpen: true, istMin: 615 }).fusedScore);

    const capped = scoreFnoBoardCandidate(
      { ...SAMPLE_LIVE_CARD, liveChain: false, chainFresh: false, source: 'bs-model-sensex-always', scoreCap: 74 },
      bullMl,
      { sessionOpen: true, istMin: 615 },
    );
    expect(capped.strongBoardQualified).toBe(false);
    expect(capped.fusedScore).toBeLessThanOrEqual(74);

    // Dual-trend alignment guard: if 5m SuperTrend flips opposite against CE even when neutral overall, never qualify STRONG TRADE
    const flipped5mMl = {
      ...bullMl,
      dir: 0,
      trendFollow: { ...(bullMl.trendFollow || {}), dir: 0, isChop: false },
      indicators: {
        ...(bullMl.indicators || {}),
        superTrend5m: { ...(bullMl.indicators?.superTrend5m || {}), dir: -1 },
      },
    };
    const flipped = scoreFnoBoardCandidate(SAMPLE_LIVE_CARD, flipped5mMl, { sessionOpen: true, istMin: 615 });
    expect(flipped.gates.dualTrendAligned).toBe(false);
    expect(flipped.strongBoardQualified).toBe(false);
  });
});

describe('v21.53 NSE F&O — Angel One Auto Live & Paper modes + double-sell guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fs.mkdirSync(SCRATCH, { recursive: true });
    __resetNseFnoEngineForTests();
    // v21.54: honour the new risk caps while allowing the ₹1,500 SL-risk fixture
    // (per-trade ≤ 50% and combined ≤ 75% of dailyMaxLossINR).
    updateNseFnoConfig({ dailyMaxLossINR: 20000 });
    __resetAngelForTests();
    _angelTicks.clear();
    __setAngelScripsForTests([
      {
        underlying: 'NIFTY',
        tradingSymbol: 'NIFTY15DEC2624800CE',
        token: '51001',
        exchange: 'NFO',
        expiry: '2026-12-15',
        strike: 24800,
        optType: 'CE',
        lotSize: 75,
        tickSize: 0.05,
      },
    ]);
    _angelConnectedFlag = true;
    _angelFeedFlag = true;
    _nseChainQuote = 112;
    mockIsNseMarketOpen.mockReturnValue(true);
    mockFreshAllowed.mockReturnValue(true);
    mockIstMinutes.mockReturnValue(10 * 60 + 15);
    mockPaperSummary.mockReturnValue({ open: [], closedToday: [] });
    mockAngelPlaceFno.mockResolvedValue({ ok: true, orderId: 'ANG-101', token: '51001', qty: 75, lotSize: 75 });
    mockAngelStatus.mockResolvedValue({ orderStatus: 'TRADED', averageTradedPrice: 112 });
    mockAngelCancel.mockResolvedValue(true);
    mockAngelPositions.mockResolvedValue([]);

    _mockBoardTrades = [
      scoreFnoBoardCandidate(SAMPLE_LIVE_CARD, buildFreshQualifyingMl(), { sessionOpen: true, istMin: 615 }),
    ];
  });

  afterEach(() => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('requires typed LIVE confirmation + connected Angel One before arming live mode', () => {
    expect(updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'YES' }).ok).toBe(false);

    _angelConnectedFlag = false;
    expect(updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE' }).ok).toBe(false);

    _angelConnectedFlag = true;
    const armed = updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE' });
    expect(armed.ok).toBe(true);
    expect(armed.config?.mode).toBe('live');
  });

  it('auto paper mode prioritizes fresh Angel WS tick LTP for instant entry levels', async () => {
    _angelTicks.set('NIFTY|2026-12-15|24800|CE', { ltp: 114.5, receivedAt: Date.now(), exchangeTime: Date.now(), source: 'angel-ws' });
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('paper');
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);
    const [arg] = mockOpenPaper.mock.calls[0] as [Record<string, unknown>];
    expect(arg.entry).toBeCloseTo(114.5, 2);
    expect(arg.assetKind).toBe('OPTION');
  });

  it('priority #1: auto paper entry rejects a STALE exchange-time WS tick and falls back to REST chain quote', async () => {
    _angelTicks.set('NIFTY|2026-12-15|24800|CE', {
      ltp: 114.5, receivedAt: Date.now(), exchangeTime: Date.now() - 60_000, source: 'angel-ws',
    });
    _nseChainQuote = 106.25;
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('paper');
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);
    const [arg] = mockOpenPaper.mock.calls[0] as [Record<string, unknown>];
    expect(arg.entry).toBeCloseTo(106.25, 2);
  });

  it('priority #1: auto paper entry rejects a WS tick diverging >8% from the REST chain reference', async () => {
    _angelTicks.set('NIFTY|2026-12-15|24800|CE', {
      ltp: 140, receivedAt: Date.now(), exchangeTime: Date.now(), source: 'angel-ws',
    });
    _nseChainQuote = 112;
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);
    const [arg] = mockOpenPaper.mock.calls[0] as [Record<string, unknown>];
    expect(arg.entry).toBeCloseTo(112, 2);
  });

  it('priority #1: WS tick with missing exchange time is not trusted at entry (freshness unverified)', async () => {
    _angelTicks.set('NIFTY|2026-12-15|24800|CE', { ltp: 114.5, receivedAt: Date.now(), source: 'angel-ws' });
    _nseChainQuote = 109;
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    const [arg] = mockOpenPaper.mock.calls[0] as [Record<string, unknown>];
    expect(arg.entry).toBeCloseTo(109, 2);
  });

  it('priority #2: auto paper cooldown is measured from EXIT — SL exit 20m ago still blocks even with expired entry stamp', async () => {
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const now = Date.now();
    const st = loadNseFnoState();
    st.cooldowns['paper:NIFTY|CE'] = now - 25 * 60_000; // old entry-based stamp would have expired (15m)
    saveNseFnoState(st);
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{
        id: 445, assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE',
        source: 'nse-fno-auto-paper', closeReason: 'SL_HIT', closedAt: now - 20 * 60_000,
      }],
    });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();
  });

  it('priority #2: non-SL exit uses 15m cooldown from exit; post-SL lockout is 30m (and config clamps)', async () => {
    expect(DEFAULT_NSE_FNO_CFG.postSlLockoutMin).toBe(30);
    const clamped = updateNseFnoConfig({ postSlLockoutMin: 999 });
    expect(clamped.ok).toBe(true);
    expect(clamped.config.postSlLockoutMin).toBe(240);
    updateNseFnoConfig({ postSlLockoutMin: 30 });

    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const now = Date.now();
    // Non-SL exit 10 min ago -> 15m cooldown blocks
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{ assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE', source: 'nse-fno-auto-paper', closeReason: 'PROFIT_BOOK', closedAt: now - 10 * 60_000 }],
    });
    let res = await nseFnoAutoTick({});
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();

    // Non-SL exit 20 min ago -> 15m cooldown expired -> entry allowed
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{ assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE', source: 'nse-fno-auto-paper', closeReason: 'PROFIT_BOOK', closedAt: now - 20 * 60_000 }],
    });
    res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('paper');
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);

    // v21.54: reset engine state; SL exit 40m ago is past the 30m time lockout
    // BUT still blocked until a FRESH setup reset appears for NIFTY|CE.
    __resetNseFnoEngineForTests();
    updateNseFnoConfig({ dailyMaxLossINR: 20000 });
    mockOpenPaper.mockClear();
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{ assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE', source: 'nse-fno-auto-paper', closeReason: 'SL_TRAIL_HIT', closedAt: Date.now() - 40 * 60_000 }],
    });
    res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();
  });

  it('v21.54 post-SL re-entry requires the stale setup to disappear (reset) before a fresh setup can trade', async () => {
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const closedAt = Date.now() - 40 * 60_000;
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{
        assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE',
        source: 'nse-fno-auto-paper', closeReason: 'SL_HIT', closedAt,
      }],
    });
    // Stale setup still on the board → blocked despite expired lockout.
    let res = await nseFnoAutoTick({});
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();

    // Setup disappears once → reset observed and stamped.
    const saved = _mockBoardTrades;
    _mockBoardTrades = [];
    res = await nseFnoAutoTick({});
    expect(res.idle).toBe('no-qualified-setup');
    const resetAt = Number(loadNseFnoState().setupResets?.['paper:NIFTY|CE']);
    expect(resetAt).toBeGreaterThan(closedAt);

    // Fresh setup appears after the reset → entry allowed again.
    _mockBoardTrades = saved;
    res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('paper');
    expect(mockOpenPaper).toHaveBeenCalledTimes(1);
  });

  it('v21.54 paper mode enforces the daily loss cap (no new entries after −dailyMaxLossINR)', async () => {
    updateNseFnoConfig({ dailyMaxLossINR: 1000 });
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    mockPaperSummary.mockReturnValue({
      open: [],
      closedToday: [{
        assetKind: 'OPTION', underlying: 'NIFTY', optType: 'PE', source: 'nse-fno-auto-paper',
        closeReason: 'FNO_GUARD', realizedPnl: -1300, netPnl: -1350, closedAt: Date.now() - 5 * 60_000,
      }],
    });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.idle).toBe('daily-loss-cap');
    expect(mockOpenPaper).not.toHaveBeenCalled();
  });

  it('v21.54 paper auto entry blocks when SL risk exceeds the per-trade cap (default ₹1,000 daily cap → ₹500/trade)', async () => {
    __resetNseFnoEngineForTests();
    updateNseFnoConfig({ dailyMaxLossINR: 1000 });
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    mockPaperSummary.mockReturnValue({ open: [], closedToday: [] });
    // SAMPLE_LIVE_CARD SL risk = (112−92)×75 = ₹1,500 > ₹500 per-trade cap.
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();
  });

  it('v21.54 NIFTY open blocks a SENSEX auto entry (one correlated exposure bucket)', async () => {
    toggleNseFnoAuto({ enabled: true, mode: 'paper' });
    const saved = _mockBoardTrades;
    const sensexCard = {
      ...SAMPLE_LIVE_CARD,
      name: 'Sensex 81600 CE', symbol: 'SENSEX', type: 'CE', strike: 81600,
      entry: 315, stopLoss: 290, target: 400, ltp: 315, perLotCost: 6300,
      perLotRisk: 500, perLotReward: 1700, lotSize: 20,
    };
    _mockBoardTrades = [scoreFnoBoardCandidate(sensexCard, buildFreshQualifyingMl(), { sessionOpen: true, istMin: 615 })];
    mockPaperSummary.mockReturnValue({
      open: [{
        id: 77, assetKind: 'OPTION', underlying: 'NIFTY', optType: 'CE', strike: 24800,
        qty: 1, lotSize: 75, entry: 112, stopLoss: 92, source: 'nse-fno-auto-paper',
      }],
      closedToday: [],
    });
    const res = await nseFnoAutoTick({});
    expect(res.ok).toBe(true);
    expect(res.idle).toBe('no-qualified-setup');
    expect(mockOpenPaper).not.toHaveBeenCalled();
    _mockBoardTrades = saved;
  });

  it('auto live mode places Angel One NFO entry + STOPLOSS_LIMIT and prevents duplicate SELL when SL fills', async () => {
    updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE', maxOrderNotionalINR: 25000 });
    toggleNseFnoAuto({ enabled: true });

    let slCounter = 0;
    mockAngelPlaceFno.mockImplementation(async (args: { kind: string }) => {
      if (args.kind === 'SL') return { ok: true, orderId: `ANG-SL-${++slCounter}` };
      return { ok: true, orderId: 'ANG-ENT-777' };
    });

    const tick = await nseFnoAutoTick({});
    expect(tick.ok).toBe(true);
    expect(tick.mode).toBe('live');
    expect(mockAngelPlaceFno).toHaveBeenCalledTimes(2);
    expect(mockAngelPlaceFno.mock.calls[0][0].kind).toBe('ENTRY');
    expect(mockAngelPlaceFno.mock.calls[1][0].kind).toBe('SL');

    const st = await nseFnoStatus();
    expect(st.liveOpen).toHaveLength(1);
    expect(st.liveOpen[0].slOrderId).toBe('ANG-SL-1');

    // Simulate broker SL-L ALREADY executed on Angel One: watcher MUST settle WITHOUT duplicate SELL!
    mockAngelPlaceFno.mockClear();
    mockAngelStatus.mockResolvedValue({ orderStatus: 'TRADED', averageTradedPrice: 91.5 });
    const closures = await watchNseFnoLivePositions();
    expect(closures).toHaveLength(1);
    expect(closures[0].reason).toMatch(/Angel One SL-L executed/);
    expect(mockAngelPlaceFno).not.toHaveBeenCalled();

    // Priority #2: SL exit stamps exit cooldown (from exit time) and blocks immediate re-entry
    const afterClose = loadNseFnoState();
    expect(afterClose.exitCooldowns['live:NIFTY|CE']?.sl).toBe(true);
    afterClose.cooldowns['live:NIFTY|CE'] = Date.now() - 20 * 60_000; // old entry stamp already expired
    saveNseFnoState(afterClose);
    mockAngelPlaceFno.mockClear();
    const retry = await nseFnoAutoTick({});
    expect(retry.idle).toBe('no-qualified-setup');
    expect(mockAngelPlaceFno).not.toHaveBeenCalled();
  });

  it('manual LIVE order blocks non-qualified BS-model cards even when live mode is armed', async () => {
    updateNseFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE' });
    const ml = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
    _mockBoardTrades = [
      scoreFnoBoardCandidate(
        { ...SAMPLE_LIVE_CARD, liveChain: false, chainFresh: false, source: 'bs-model-nifty-fallback' },
        ml,
        { sessionOpen: true, istMin: 615 },
      ),
    ];
    const blocked = await executeNseFnoOrder({}, { mode: 'live', candidateName: SAMPLE_LIVE_CARD.name, lots: 1, confirmPhrase: 'LIVE' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/Strong Board qualification required/);
  });
});

function buildSidewaysChop5mCandles() {
  const bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
  const prevBase = Date.parse('2026-12-14T03:45:00Z');
  for (let i = 0; i < 60; i++) {
    const px = 24750 + (i % 2 === 0 ? 4 : -4);
    bars.push({
      time: prevBase + i * 5 * 60_000,
      open: px - 1,
      high: px + 4,
      low: px - 4,
      close: px,
      volume: 1000,
    });
  }
  const curBase = Date.parse('2026-12-15T03:45:00Z');
  for (let i = 0; i < 40; i++) {
    const px = 24750 + (i % 2 === 0 ? 3 : -3);
    bars.push({
      time: curBase + i * 5 * 60_000,
      open: px,
      high: px + 3,
      low: px - 3,
      close: px + (i % 4 === 0 ? 1 : -1),
      volume: 1050,
    });
  }
  return bars;
}

describe('v21.54 NSE F&O — Real-Time Trend-Follow Engine & Signal Synthesis', () => {
  it('computeMarketLabIndex evaluates Bullish & Bearish SuperTrend, ADX, EMA, and 25-Strategy Ensemble', () => {
    const bullMl = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
    expect(bullMl.available).toBe(true);
    expect(bullMl.trendFollow?.available).toBe(true);
    expect(bullMl.trendFollow?.dir).toBe(1);
    expect(bullMl.trendFollow?.verdict).toMatch(/BULLISH/);
    expect(bullMl.indicators?.superTrend5m?.dir).toBe(1);
    expect((bullMl.trendFollow?.indicatorChecklist || []).length).toBeGreaterThanOrEqual(8);
    expect(bullMl.trendFollow?.strategies5m?.votesFor).toBeGreaterThanOrEqual(0);

    const bearMl = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: false }), [], 24535);
    expect(bearMl.available).toBe(true);
    expect(bearMl.trendFollow?.dir).toBe(-1);
    expect(bearMl.trendFollow?.verdict).toMatch(/BEARISH/);
    expect(bearMl.indicators?.superTrend5m?.dir).toBe(-1);
    expect((bearMl.trendFollow?.bearishPct ?? 0)).toBeGreaterThan(bullMl.trendFollow?.bearishPct ?? 0);
  });

  it('detects sideways chop regime and blocks STRONG qualification during choppy markets', () => {
    const chopMl = computeMarketLabIndex('NIFTY', buildSidewaysChop5mCandles(), [], 24750);
    expect(chopMl.available).toBe(true);
    expect(chopMl.trendFollow?.isChop).toBe(true);
    expect(chopMl.trendFollow?.dir).toBe(0);

    const blocked = scoreFnoBoardCandidate(SAMPLE_LIVE_CARD, chopMl, { sessionOpen: true, istMin: 615 });
    expect(blocked.gates.nonChopRegime).toBe(false);
    expect(blocked.strongBoardQualified).toBe(false);
    expect(blocked.fusedScore).toBeLessThanOrEqual(74);
  });

  it('synthesizeTrendOptionCards generates ITM/ATM/OTM CE cards on live bullish desk and caps BS-model chain', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-15T07:03:00Z'));
      const bullMl = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
      const liveDesk = {
        ok: true,
        source: 'nse',
        venue: 'NSE',
        expiry: '2026-12-15',
        lotSize: 75,
        spot: 24965,
        chainFetchedAt: Date.now(),
        analytics: { pcr: 1.24, atmIV: 13.5, maxPain: 24900, flow: { oiLean: 0.45, oiLeanRead: 'PUT WRITING' } },
        rows: [
          { strike: 24900, callLTP: 158, putLTP: 72, callIV: 13.4, putIV: 13.8, callOI: 120000, putOI: 260000 },
          { strike: 24950, callLTP: 118, putLTP: 95, callIV: 13.5, putIV: 14.0, callOI: 160000, putOI: 220000 },
          { strike: 25000, callLTP: 84, putLTP: 132, callIV: 13.6, putIV: 14.2, callOI: 210000, putOI: 175000 },
        ],
      };

      const cards = synthesizeTrendOptionCards('NIFTY', liveDesk, bullMl, 24965);
      expect(cards.length).toBe(3);
      expect(cards.every(c => c.type === 'CE' && c.origin === 'trend-follow')).toBe(true);
      for (const c of cards) {
        expect(c.stopLoss).toBeLessThan(c.entry);
        expect(c.target).toBeGreaterThan(c.entry);
        expect(c.exitPlan?.t1).toBeGreaterThan(c.entry);
        expect(c.rr ?? 0).toBeGreaterThan(0);
      }

      const modelCards = synthesizeTrendOptionCards('NIFTY', { ...liveDesk, source: 'bs-model-nifty', chainFetchedAt: undefined }, bullMl, 24965);
      expect(modelCards.length).toBe(3);
      expect(modelCards.every(c => c.aiScore <= 74 && c.strongSignal === false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('patchLiveSpotIntoBars applies live intraday Spot to SuperTrend, dayHigh & ORB15 during session hours', () => {
    vi.useFakeTimers();
    try {
      // Last bar of build5mSampleCandles is 07:00 UTC (12:30 IST); test at 12:33 IST
      vi.setSystemTime(new Date('2026-12-15T07:03:00Z'));
      const bars = build5mSampleCandles({ bull: true });
      const baseMl = computeMarketLabIndex('NIFTY', bars, [], null);
      const patchedMl = computeMarketLabIndex('NIFTY', bars, [], 25040);

      expect(patchedMl.available).toBe(true);
      expect(patchedMl.dayHigh).toBe(25040);
      expect(patchedMl.dayHigh ?? 0).toBeGreaterThan(baseMl.dayHigh ?? 0);
      expect(patchedMl.orb15?.state).toBe('BULL');
      expect(patchedMl.trendFollow?.dir).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlocks liveChain/chainFresh on BS-model fallback when Angel WS contract ticks are live, and synthesizes non-empty Watch cards in sideways/chop', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-15T07:03:00Z'));
      const bullMl = computeMarketLabIndex('NIFTY', build5mSampleCandles({ bull: true }), [], 24965);
      const chopMl = computeMarketLabIndex('NIFTY', buildSidewaysChop5mCandles(), [], 24750);
      const modelDesk = {
        ok: true,
        source: 'angel-ws-chain',
        venue: 'NSE',
        // v21.54: use a non-expiry weekly contract — the new POP-weighted score
        // deliberately cannot mark a near-zero-POP 0DTE lottery card ELITE.
        expiry: '2026-12-22',
        lotSize: 75,
        spot: 24965,
        rows: [
          { strike: 24900, callLTP: 158, putLTP: 72, callIV: 13.4, putIV: 13.8 },
          { strike: 24950, callLTP: 118, putLTP: 95, callIV: 13.5, putIV: 14.0 },
          { strike: 25000, callLTP: 84, putLTP: 132, callIV: 13.6, putIV: 14.2 },
        ],
      };

      // Inject live Angel WS ticks on NIFTY CE contracts
      const now = Date.now();
      _angelTicks.set('NIFTY|2026-12-22|24900|CE', { ltp: 161.2, receivedAt: now, tradingSymbol: 'NIFTY22DEC2624900CE', token: '51101' } as any);
      _angelTicks.set('NIFTY|2026-12-22|24950|CE', { ltp: 121.5, receivedAt: now, tradingSymbol: 'NIFTY22DEC2624950CE', token: '51102' } as any);
      _angelTicks.set('NIFTY|2026-12-22|25000|CE', { ltp: 86.0, receivedAt: now, tradingSymbol: 'NIFTY22DEC2625000CE', token: '51103' } as any);

      const cards = synthesizeTrendOptionCards('NIFTY', modelDesk, bullMl, 24965);
      expect(cards.length).toBe(3);
      expect(cards.every(c => c.liveChain === true && c.chainFresh === true && c.tickSource === 'angel-ws')).toBe(true);
      const freshMl = buildFreshQualifyingMl();
      const scored = cards.map(c => scoreFnoBoardCandidate(c, freshMl, { sessionOpen: true, istMin: 615 }));
      // v21.54: the raw stretched lab would be extension-blocked; on a fresh
      // non-extended lab the unlocked live-chain cards qualify STRONG/ELITE.
      expect(scored.some(s => s.strongBoardQualified === true && (s.tier === 'STRONG' || s.tier === 'ELITE'))).toBe(true);

      // Sideways chop with allowNeutralWatch returns Watch cards (never blank) while keeping strongBoardQualified false
      const watchCards = synthesizeTrendOptionCards('NIFTY', { ...modelDesk, spot: 24750, rows: [{ strike: 24750, callLTP: 95, putLTP: 92, callIV: 13.5, putIV: 13.5 }] }, chopMl, 24750, { allowNeutralWatch: true });
      expect(watchCards.length).toBe(2);
      expect(watchCards.every(c => c.tradeable === false && c.origin === 'angel-watch')).toBe(true);
      const watchScored = watchCards.map(c => scoreFnoBoardCandidate(c, chopMl, { sessionOpen: true, istMin: 615 }));
      expect(watchScored.every(w => w.strongBoardQualified === false)).toBe(true);

      // Holiday-shifted +/-3d expiry lookup in getAngelWeeklyOptionContracts
      __setAngelScripsForTests([
        { underlying: 'NIFTY', tradingSymbol: 'NIFTY16DEC2624950CE', token: '51200', exchange: 'NFO', expiry: '2026-12-16', strike: 24950, optType: 'CE', lotSize: 75, tickSize: 0.05 },
      ]);
      const shifted = await (await import('../server/ai/angelOne.js')).getAngelWeeklyOptionContracts('NIFTY', '2026-12-15', 24965, 2);
      expect(shifted.length).toBe(1);
    } finally {
      _angelTicks.clear();
      vi.useRealTimers();
    }
  });
});
