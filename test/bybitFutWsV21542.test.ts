// v21.54.2 — Bybit linear 100ms WS accelerator: ticks, book, health, lifecycle.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  ensureBybitFutSubscribed, bybitFutStatus, bybitFutHealthy,
  _setBybitFutWsFactoryForTest, _setBybitFutWsEnabledForTest, _feedBybitMessageForTest, _resetBybitFutWsForTest,
} from '../server/ai/bybitFutWs.js';
import { futBookSnapshot, futBookRow, mergeFutBook, _resetFutBookForTest } from '../server/ai/cxBookState.js';
import { getTick } from '../server/liveFeed.js';
import { watchTrades, recentTrade, tradeBar, resetTrades } from '../server/ai/cxTrades.js';

class FakeWs extends EventEmitter {
  readyState = 0;
  sent = [];
  send(s) { this.sent.push(s); }
  terminate() { this.readyState = 3; }
}

describe('bybitFutWs — 100ms linear ticker accelerator', () => {
  beforeEach(() => { _resetBybitFutWsForTest(); _resetFutBookForTest(); });
  afterEach(() => { _resetBybitFutWsForTest(); _resetFutBookForTest(); });

  it('opens one public linear socket and subscribes tickers.<BASE>USDT on open', () => {
    const sockets: FakeWs[] = [];
    _setBybitFutWsFactoryForTest(() => { const w = new FakeWs(); sockets.push(w); return w; });
    _setBybitFutWsEnabledForTest(true);
    ensureBybitFutSubscribed(['BTC', 'ETH', 'FUT_SOL', 'XAU']);
    expect(sockets.length).toBe(1);
    sockets[0].readyState = 1;
    sockets[0].emit('open');
    const topics = sockets[0].sent.map(s => JSON.parse(s)).filter(m => m.op === 'subscribe').flatMap(m => m.args).sort();
    expect(topics).toEqual(['tickers.BTCUSDT', 'tickers.ETHUSDT', 'tickers.XAUUSDT', 'tickers.SOLUSDT'].sort());
    expect(bybitFutStatus().connected).toBe(true);
    expect(bybitFutStatus().universe).toBe(4);
    expect(bybitFutStatus().subscribed).toBe(4);
  });

  it('snapshot + delta frames feed FUT_ tick and the shared fut book (source bybit-fut-ws)', () => {
    _setBybitFutWsEnabledForTest(false);
    ensureBybitFutSubscribed(['BTC']); // desired only (no socket while disabled)
    _setBybitFutWsEnabledForTest(true);
    const now = Date.now();
    _feedBybitMessageForTest({
      topic: 'tickers.BTCUSDT', type: 'snapshot', ts: now,
      data: { symbol: 'BTCUSDT', lastPrice: '47000.5', markPrice: '46999', price24hPcnt: '0.0123',
        highPrice24h: '47500', lowPrice24h: '46000', volume24h: '123.5', ts: now },
    });
    let t = getTick('FUT_BTC')!;
    expect(t.price).toBe(47000.5);
    expect(t.source).toBe('bybit-fut-ws');
    expect(t.change).toBeCloseTo(1.23, 6);
    let book = futBookSnapshot(5000).get('B-BTC_USDT')!;
    expect(book.last).toBe(47000.5);
    expect(book.source).toBe('bybit-fut-ws');
    expect(book.base).toBe('BTC');

    _feedBybitMessageForTest({
      topic: 'tickers.BTCUSDT', type: 'delta', ts: now + 100,
      data: { symbol: 'BTCUSDT', lastPrice: '47001.5', ts: now + 100 },
    });
    t = getTick('FUT_BTC')!;
    expect(t.price).toBe(47001.5);
    expect(t.source).toBe('bybit-fut-ws');
    expect(futBookSnapshot(5000).get('B-BTC_USDT')!.last).toBe(47001.5);

    // Volume-only delta (no lastPrice) must NOT overwrite the last price.
    _feedBybitMessageForTest({
      topic: 'tickers.BTCUSDT', type: 'delta', ts: now + 200,
      data: { symbol: 'BTCUSDT', volume24h: '130', ts: now + 200 },
    });
    expect(getTick('FUT_BTC')!.price).toBe(47001.5);
    expect(futBookSnapshot(5000).get('B-BTC_USDT')!.volume).toBe(130);
  });

  it('ignores symbols that were never requested', () => {
    _setBybitFutWsEnabledForTest(false);
    ensureBybitFutSubscribed(['BTC']);
    _feedBybitMessageForTest({ topic: 'tickers.ETHUSDT', type: 'snapshot', ts: Date.now(), data: { symbol: 'ETHUSDT', lastPrice: '1550' } });
    expect(getTick('FUT_ETH')?.source).not.toBe('bybit-fut-ws');
    expect(futBookSnapshot(5000).get('B-ETH_USDT')).toBeFalsy();
  });

  it('CoinDCX WS priority: a fresh CoinDCX book print is not overwritten by Bybit; stale/dark CoinDCX falls back to Bybit', () => {
    _setBybitFutWsEnabledForTest(false);
    ensureBybitFutSubscribed(['BTC']);
    const now = Date.now();
    // Fresh CoinDCX book row (source 'ws-book' from cxRtStream._landWsTick).
    mergeFutBook({ 'B-BTC_USDT': { ls: 47010, mp: 47010, pc: 1 } }, now, { source: 'ws-book' });
    _feedBybitMessageForTest({ topic: 'tickers.BTCUSDT', type: 'delta', ts: now + 100, data: { symbol: 'BTCUSDT', lastPrice: '47123.4', ts: now + 100 } });
    expect(futBookRow('B-BTC_USDT')!.last).toBe(47010); // CoinDCX stays canonical
    expect(futBookRow('B-BTC_USDT')!.source).toBe('ws-book');
    expect(getTick('FUT_BTC')?.price).not.toBe(47123.4);
    // Same Bybit snapshot lands in _byBase; once CoinDCX row is stale (>3s), Bybit fills.
    mergeFutBook({ 'B-BTC_USDT': { ls: 47010 } }, now - 4000, { source: 'ws-book' });
    // Age the row: mergeFutBook stamps `at` at Date.now(), so simulate staleness directly.
    const row = futBookRow('B-BTC_USDT')!; row.at = Date.now() - 4000;
    _feedBybitMessageForTest({ topic: 'tickers.BTCUSDT', type: 'delta', ts: now + 200, data: { symbol: 'BTCUSDT', lastPrice: '47123.4', ts: now + 200 } });
    expect(futBookRow('B-BTC_USDT')!.last).toBe(47123.4);
    expect(futBookRow('B-BTC_USDT')!.source).toBe('bybit-fut-ws');
    expect(getTick('FUT_BTC')?.source).toBe('bybit-fut-ws');
  });

  it('v21.55.3: Bybit lastPrice feeds the trade-bar grids (chart forming-bar source while CoinDCX trades channel is dark)', () => {
    _setBybitFutWsEnabledForTest(false);
    ensureBybitFutSubscribed(['BTC']); // desired only (no socket while disabled)
    watchTrades(['BTC'], [], null, 1); // cx=100 client watching BTC
    const now = Date.now();
    _feedBybitMessageForTest({
      topic: 'tickers.BTCUSDT', type: 'snapshot', ts: now,
      data: { symbol: 'BTCUSDT', lastPrice: '47000.5', ts: now },
    });
    expect(recentTrade('B-BTC_USDT', now)?.price).toBe(47000.5);
    expect(tradeBar('B-BTC_USDT', 60000)).toMatchObject({ time: Math.floor(now / 60000) * 60000, open: 47000.5, high: 47000.5, low: 47000.5 });
    _feedBybitMessageForTest({
      topic: 'tickers.BTCUSDT', type: 'delta', ts: now + 100,
      data: { symbol: 'BTCUSDT', lastPrice: '47001.5', ts: now + 100 },
    });
    expect(tradeBar('B-BTC_USDT', 60000)).toMatchObject({ high: 47001.5, low: 47000.5 });
    expect(tradeBar('B-BTC_USDT', 900000)).toMatchObject({ high: 47001.5 });
    // un-watched pairs must not be fed (acceptBybitTrade subscription gate)
    _feedBybitMessageForTest({
      topic: 'tickers.ETHUSDT', type: 'snapshot', ts: now,
      data: { symbol: 'ETHUSDT', lastPrice: '1550', ts: now },
    });
    expect(recentTrade('B-ETH_USDT', now)).toBeNull();
    watchTrades(['BTC'], [], null, -1);
    resetTrades();
  });

  it('healthy only while connected AND a real lastPrice tick is fresh', () => {
    expect(bybitFutHealthy()).toBe(false);
    const sockets: FakeWs[] = [];
    _setBybitFutWsFactoryForTest(() => { const w = new FakeWs(); sockets.push(w); return w; });
    _setBybitFutWsEnabledForTest(true);
    ensureBybitFutSubscribed(['BTC']);
    sockets[0].readyState = 1;
    sockets[0].emit('open');
    expect(bybitFutHealthy()).toBe(false); // connected alone is not proof
    _feedBybitMessageForTest({ topic: 'tickers.BTCUSDT', type: 'snapshot', ts: Date.now(), data: { symbol: 'BTCUSDT', lastPrice: '47100' } });
    expect(bybitFutHealthy()).toBe(true);
    expect(bybitFutStatus().healthy).toBe(true);
  });
});
