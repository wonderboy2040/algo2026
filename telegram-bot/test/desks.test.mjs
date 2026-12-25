import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFnoArgs, parseTradeArgs, resolveCommand, isMarketArg, marketFromArgs } from '../lib/commands.mjs';
import { formatFnoBoard, formatFnoStatus, formatFuturesMarkets, formatCryptoPrices, formatWallet, formatAgentStatus, formatProTrader, formatExecStatus } from '../lib/format.mjs';
import { createAlertEngine } from '../lib/alerts.mjs';

test('resolveCommand routes fno/nse to fnoboard and fnoauto to fno', () => {
  assert.equal(resolveCommand('fno').name, 'fno');
  assert.equal(resolveCommand('nse').name, 'fnoboard');
  assert.equal(resolveCommand('fnoboard', 'fresh').name, 'fnoboard');
  assert.equal(resolveCommand('fnoauto').name, 'fno');
  assert.equal(resolveCommand('chain', 'SENSEX').name, 'chain');
});

test('isMarketArg rejects fno (it is not an MTF market)', () => {
  assert.equal(isMarketArg('fno'), false);
  assert.equal(isMarketArg('crypto'), true);
  assert.equal(marketFromArgs('fno', 'CRYPTO'), 'CRYPTO');
});

test('parseFnoArgs extracts fresh/on/off/mode/underlying/lots', () => {
  assert.deepEqual(parseFnoArgs('fresh'), { fresh: true, on: false, off: false, mode: null, underlying: null, paper: false, live: false, name: null, lots: null, watch: null });
  assert.equal(parseFnoArgs('on').on, true);
  assert.equal(parseFnoArgs('live').mode, 'live');
  assert.equal(parseFnoArgs('SENSEX 2').underlying, 'SENSEX');
  assert.equal(parseFnoArgs('SENSEX 2').lots, 2);
});

test('parseTradeArgs parses symbol/side/mode/margin/leverage', () => {
  const t = parseTradeArgs('BTC long paper 50 5x');
  assert.deepEqual(t, { symbol: 'BTC', side: 'LONG', mode: 'paper', marginUSDT: 50, leverage: 5, qtyINR: null });
  const t2 = parseTradeArgs('eth short live 100USDT 10x');
  assert.equal(t2.symbol, 'ETH'); assert.equal(t2.side, 'SHORT'); assert.equal(t2.mode, 'live');
  assert.equal(t2.marginUSDT, 100); assert.equal(t2.leverage, 10);
  assert.equal(parseTradeArgs('btc').side, null);
});

test('formatFnoBoard renders indices, trades and levels without inventing numbers', () => {
  const out = formatFnoBoard({
    ok: true, sessionOpen: false, today: '2026-12-25',
    indices: { NIFTY: { spot: 25280.4, spotChangePct: -0.96, pcr: 0.64, atmIV: 9.8, expiryLabel: '29Dec' } },
    trades: [{ name: 'Nifty50 29Dec 25300 PE', tier: 'STRONG', fusedScore: 86, strongBoardQualified: true, direction: 'SHORT', entry: 108.9, target: 150.55, stopLoss: 93.05, perLotCost: 7079, rr: 2.63, dte: 4 }],
  });
  assert.match(out, /NSE F&amp;O/);
  assert.match(out, /NIFTY/);
  assert.match(out, /25,280\.40/);
  assert.match(out, /25300 PE/);
  assert.match(out, /108\.90/);
});

test('formatFnoStatus shows mode, gates and open paper positions', () => {
  const out = formatFnoStatus({
    ok: true, angelConnected: true, sessionOpen: false,
    config: { enabled: true, mode: 'paper', underlyings: { NIFTY: true, SENSEX: true }, lotsPerTrade: 1, maxOpenPositions: 2, maxPerUnderlying: 1, dailyMaxTrades: 15, dailyMaxLossINR: 10000, minAiScore: 80, requireStrongBoard: true, sniperMode: true, trailEnabled: false },
    paperEntriesToday: 1, liveEntriesToday: 0, liveDayRealizedPnlINR: 0,
    paperOpen: [{ contract: 'Nifty50 29Dec 25300 PE', entryPrice: 104, lastLtp: 108, lots: 1, livePnlINR: 260, tickSource: 'angel-ws' }],
    liveOpen: [], paperClosedToday: [], events: [],
  });
  assert.match(out, /PAPER ON/);
  assert.match(out, /25300 PE/);
  assert.match(out, /angel-ws/);
});

test('formatFuturesMarkets filters and formats perp rows', () => {
  const out = formatFuturesMarkets({ count: 553, markets: [
    { pair: 'B-BTC_USDT', base: 'BTC', last: 49289.9, changePct: 4.45, volumeUSDT: 15152492757 },
    { pair: 'B-ETH_USDT', base: 'ETH', last: 1563.54, changePct: 2.06, volumeUSDT: 9161993227 },
  ] }, { filter: 'btc' });
  assert.match(out, /BTC/);
  assert.doesNotMatch(out, /ETH/);
});

test('formatCryptoPrices renders INR spot rows with source', () => {
  const out = formatCryptoPrices([{ market: 'BTCINR', last_price: '4841363.8', change_24_hour: '4.11', feed: 'coindcx-spot-ws' }]);
  assert.match(out, /BTC/);
  assert.match(out, /48,41,363\.80/);
  assert.match(out, /coindcx-spot-ws/);
});

test('formatWallet surfaces scope and errors honestly', () => {
  const out = formatWallet({ connected: true, equityINR: 0, deployableFuturesINR: 0, spot: { inr: { free: 0, locked: 0, total: 0 } }, futures: { usdt: { free: 0, locked: 0, total: 0 }, scope: 'no_scope', error: 'no futures permission' } });
  assert.match(out, /no_scope/);
  assert.match(out, /no futures permission/);
});

test('formatAgentStatus / ProTrader / ExecStatus render state', () => {
  assert.match(formatAgentStatus({ ok: true, engine: 'AGENT', config: { enabled: true, mode: 'paper', minAiScore: 75, minConfidence: 70, maxTradesPerDay: 10, riskPerTradePct: 1.5, maxLeverage: 10, dailyLossCapPct: 3 }, state: { running: true }, openPositions: [], picks: [] }, 'crypto'), /AGENT/);
  assert.match(formatProTrader({ ok: true, running: false, mode: 'paper', config: { enabled: false, desks: { crypto: true, india: true }, stakeINR: 500 }, gates: { minAiScore: 75, minConfidence: 65, minVerifiedScore: 70 } }), /PRO TRADER AUTO/);
  assert.match(formatExecStatus({ ok: true, execMode: 'api', execNode: 'laptop', leader: { isLeader: true }, kill: { level: 0, isKilled: false, canEnterNew: true }, ram: { state: 'GREEN', freeGB: 9.8, rssMB: 366 } }), /Kill: L0/);
});

test('alert engine seeds on first cycle without pushing backlog', async () => {
  const sent = [];
  const api = {
    fnoBoard: async () => ({ trades: [{ name: 'Nifty50 29Dec 25300 PE', strongBoardQualified: true, tier: 'STRONG', fusedScore: 86, entry: 108.9, target: 150, stopLoss: 93, rr: 2.6, dte: 4, signalLabel: 'ELITE PE' }] }),
    fnoAutoStatusFresh: async () => ({ events: [{ at: 1000, kind: 'PAPER_OPEN', contract: 'X', entry: 10 }] }),
    mtfAutoStatusFresh: async () => ({ book: [{ paperId: 1, symbol: 'TRX', side: 'LONG', execMarket: 'FUTURES', executionMode: 'PAPER', entry: 0.28 }] }),
    execStatus: async () => ({ ok: true, kill: { level: 0, isKilled: false }, ram: { state: 'GREEN', freeGB: 9 } }),
  };
  const tg = { send: async (chatId, text) => { sent.push(text); return { message_id: 1 }; } };
  const store = {};
  const state = { get: (k, fb) => store[k] ?? fb, set: (k, v) => { store[k] = v; } };
  const engine = createAlertEngine({ api, tg, config: { ownerIds: ['1'], alerts: { enabled: true, intervalMs: 30000, fnoBoardMs: 60000 } }, state, clock: () => 5000 });
  await engine.runOnce();
  assert.equal(sent.length, 0, 'seed cycle must not alert');
  assert.equal(engine.status().seeded, true);
  // Second cycle: same data -> still no alerts.
  await engine.runOnce();
  assert.equal(sent.length, 0);
});

test('alert engine pushes a genuinely new F&O strong trade', async () => {
  const sent = [];
  let boardTrades = [{ name: 'OLD', strongBoardQualified: true, tier: 'STRONG', fusedScore: 80, entry: 10, target: 12, stopLoss: 9, rr: 2, dte: 4 }];
  const api = {
    fnoBoard: async () => ({ trades: boardTrades }),
    fnoAutoStatusFresh: async () => ({ events: [] }),
    mtfAutoStatusFresh: async () => ({ book: [] }),
    execStatus: async () => ({ ok: true, kill: { level: 0 }, ram: { state: 'GREEN' } }),
  };
  const tg = { send: async (_c, text) => { sent.push(text); return { message_id: 1 }; } };
  const store = {};
  const state = { get: (k, fb) => store[k] ?? fb, set: (k, v) => { store[k] = v; } };
  let now = 5000;
  const engine = createAlertEngine({ api, tg, config: { ownerIds: ['1'], alerts: { enabled: true, intervalMs: 30000, fnoBoardMs: 60000 } }, state, clock: () => now });
  await engine.runOnce(); // seed
  now += 61_000; // advance past the F&O board gate
  boardTrades = [...boardTrades, { name: 'NEW PE', strongBoardQualified: true, tier: 'STRONG', fusedScore: 90, entry: 20, target: 30, stopLoss: 18, rr: 2.5, dte: 2 }];
  await engine.runOnce();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /NEW PE/);
});
