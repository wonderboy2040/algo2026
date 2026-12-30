// Lab→live promotion — pure-function tests (mocked persisted lab files).
import { describe, it, expect, beforeEach, vi } from 'vitest';

const _disk = vi.hoisted(() => new Map());
vi.mock('../server/lib/store.js', () => ({
  loadJSON: (f: string, d: unknown) => (_disk.has(f) ? structuredClone(_disk.get(f)) : structuredClone(d)),
  saveJSON: (f: string, v: unknown) => { _disk.set(f, v); },
}));

import { promotionDelta, getPromotionTable, _resetPromotionCacheForTest, promotionStatus } from '../server/ai/labPromotion.js';

const seedFno = () => {
  _disk.set('fno-backtest-latest.json', {
    generatedAt: new Date().toISOString(),
    runs: [{
      ok: true, symbol: 'NIFTY', generatedAt: new Date().toISOString(),
      liveReady: [{
        timeframe: '15m', strategy: 'monetery_donchian20',
        oos: { n: 13, winPct: 46.15, avgR: 0.17 },
      }],
    }],
  });
  _disk.set('crypto-lab-latest.json', {
    generatedAt: new Date().toISOString(),
    runs: [{
      ok: true, symbol: 'BTC', generatedAt: new Date().toISOString(),
      liveReady: [{
        timeframe: '1h', strategy: 'supertrend',
        oos: { n: 70, winPct: 52.86, avgR: 0.42 },
      }],
    }],
  });
};

beforeEach(() => {
  _disk.clear();
  _resetPromotionCacheForTest();
  delete process.env.AI_LAB_PROMOTION;
});

describe('labPromotion', () => {
  it('flag OFF (default): delta is 0 regardless of winners', () => {
    seedFno();
    expect(promotionDelta({ symbol: 'NIFTY', timeframe: '15m', sideSign: 1, dirById: { monetery_donchian20: 1 } })).toEqual({ delta: 0, hits: [] });
  });

  it('flag ON, winner aligned: +3', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    const out = promotionDelta({ symbol: 'NIFTY', timeframe: '15m', sideSign: 1, dirById: { monetery_donchian20: 1 } });
    expect(out.delta).toBe(3);
    expect(out.hits[0]).toMatchObject({ strategy: 'monetery_donchian20', relation: 'aligned' });
  });

  it('flag ON, winner opposed: -3', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    const out = promotionDelta({ symbol: 'NIFTY', timeframe: '15m', sideSign: 1, dirById: { monetery_donchian20: -1 } });
    expect(out.delta).toBe(-3);
    expect(out.hits[0].relation).toBe('opposed');
  });

  it('flag ON, different symbol/timeframe: no hit', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    expect(promotionDelta({ symbol: 'SENSEX', timeframe: '15m', sideSign: 1, dirById: { monetery_donchian20: 1 } }).delta).toBe(0);
    expect(promotionDelta({ symbol: 'NIFTY', timeframe: '1h', sideSign: 1, dirById: { monetery_donchian20: 1 } }).delta).toBe(0);
  });

  it('stale run (>48h) is skipped', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    const old = new Date(Date.now() - 72 * 3600_000).toISOString();
    _disk.set('fno-backtest-latest.json', { generatedAt: old, runs: [{ ok: true, symbol: 'NIFTY', generatedAt: old, liveReady: [{ timeframe: '15m', strategy: 'monetery_donchian20', oos: { n: 13, winPct: 46, avgR: 0.17 } }] }] });
    _resetPromotionCacheForTest();
    expect(getPromotionTable().size).toBe(1); // only BTC winner survives
    expect(promotionStatus().winners).toBe(1);
  });

  it('crypto winner promotes on BTC 1h', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    const out = promotionDelta({ symbol: 'BTC', timeframe: '1h', sideSign: -1, dirById: { supertrend: -1 } });
    expect(out.delta).toBe(3);
  });

  it('realized-feedback demotion: backtest winner with >=8 losing real trades is dropped', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    // BTC 1h supertrend lost money on 8 attributed real trades (avgR -0.5).
    _disk.set('lab-feedback.json', {
      updatedAt: new Date().toISOString(),
      entries: Array.from({ length: 8 }, (_, i) => ({
        key: `coindcx:BTC:${i}`, desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: 'supertrend',
        outcome: 'loss', r: -0.5, pnl: -5, closedAt: i + 1,
      })),
    });
    _resetPromotionCacheForTest();
    expect(getPromotionTable().size).toBe(1); // only the F&O winner remains
    expect(promotionDelta({ symbol: 'BTC', timeframe: '1h', sideSign: 1, dirById: { supertrend: 1 } }).delta).toBe(0);
  });

  it('realized-feedback guardrail: <8 real trades does not demote', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    _disk.set('lab-feedback.json', {
      updatedAt: new Date().toISOString(),
      entries: Array.from({ length: 7 }, (_, i) => ({
        key: `coindcx:BTC:${i}`, desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: 'supertrend',
        outcome: 'loss', r: -0.5, pnl: -5, closedAt: i + 1,
      })),
    });
    _resetPromotionCacheForTest();
    expect(getPromotionTable().size).toBe(2);
    expect(promotionDelta({ symbol: 'BTC', timeframe: '1h', sideSign: 1, dirById: { supertrend: 1 } }).delta).toBe(3);
  });

  it('mixed aligned + opposed winners cancel (net zero)', () => {
    process.env.AI_LAB_PROMOTION = '1';
    seedFno();
    // Add a second BTC 1h winner to the seed for this test only.
    const cryptoState = _disk.get('crypto-lab-latest.json');
    cryptoState.runs[0].liveReady.push({ timeframe: '1h', strategy: 'bollinger-squeeze', oos: { n: 16, winPct: 50, avgR: 0.5 } });
    _disk.set('crypto-lab-latest.json', cryptoState);
    _resetPromotionCacheForTest();
    const out = promotionDelta({ symbol: 'BTC', timeframe: '1h', sideSign: -1, dirById: { supertrend: -1, 'bollinger-squeeze': 1 } });
    // supertrend aligned (-1), bollinger-squeeze opposed (+1) → net 0
    expect(out.delta).toBe(0);
    expect(out.hits).toHaveLength(2);
  });
});
