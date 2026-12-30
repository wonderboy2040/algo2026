// Lab feedback loop — desk isolation, outcome classification,
// dedupe ingest, strategy feedback + demotion guardrail.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const _disk = vi.hoisted(() => new Map());
vi.mock('../server/lib/store.js', () => ({
  loadJSON: (f: string, d: unknown) => (_disk.has(f) ? structuredClone(_disk.get(f)) : structuredClone(d)),
  saveJSON: (f: string, v: unknown) => { _disk.set(f, v); },
}));

import {
  outcomeClass, coindcxDeskFor, attributeCoindcxRow,
  ingestCoindcxOutcomes, ingestFnoOutcomes, loadFeedbackLedger,
  computeStrategyFeedback, demotedStrategies, feedbackSummary,
} from '../server/ai/labFeedback.js';

beforeEach(() => { _disk.clear(); });

describe('labFeedback — desk isolation', () => {
  it('coindcxDeskFor: CRYPTO/METALS/FUTURES only, INDIA excluded', () => {
    expect(coindcxDeskFor({ market: 'CRYPTO' })).toBe('coindcx');
    expect(coindcxDeskFor({ market: 'METALS' })).toBe('coindcx');
    expect(coindcxDeskFor({ market: 'FUTURES' })).toBe('coindcx');
    expect(coindcxDeskFor({ market: 'INDIA' })).toBeNull();
    expect(coindcxDeskFor({})).toBeNull();
  });

  it('coindcx ingest skips INDIA rows and open rows', () => {
    const out = ingestCoindcxOutcomes([
      { id: 1, symbol: 'BTC', market: 'CRYPTO', status: 'CLOSED', closedAt: 1000, entry: 100, initialStopLoss: 99, pnl: 1.5, closeReason: 'TP1_TARGET_HIT_FULL_PROFIT' },
      { id: 2, symbol: 'TESTCO', market: 'INDIA', status: 'CLOSED', closedAt: 1001, entry: 100, stopLoss: 99, pnl: -1, closeReason: 'SL' },
      { id: 3, symbol: 'ETH', market: 'CRYPTO', status: 'OPEN', entry: 100, stopLoss: 99 },
    ]);
    expect(out.added).toBe(1);
    expect(loadFeedbackLedger().entries[0]).toMatchObject({ desk: 'coindcx', symbol: 'BTC', outcome: 'profit' });
  });

  it('fno ingest dedupes by id+closedAt and is idempotent', () => {
    const pos = { id: 'fno-1', underlying: 'NIFTY', status: 'CLOSED', closedAt: 2000, closeReason: 'Angel One SL-L executed', netPnlINR: -500, openedAt: 1000 };
    expect(ingestFnoOutcomes([pos]).added).toBe(1);
    expect(ingestFnoOutcomes([pos]).added).toBe(0);
    expect(loadFeedbackLedger().entries[0]).toMatchObject({ desk: 'fno', symbol: 'NIFTY', outcome: 'loss', strategy: null });
  });
});

describe('labFeedback — outcome classification', () => {
  it('profit vs loss vs other', () => {
    expect(outcomeClass('TRAILED_SL_PROFIT_BOOKED')).toBe('profit');
    expect(outcomeClass('TP1_TARGET_HIT_FULL_PROFIT')).toBe('profit');
    expect(outcomeClass('ADVERSE_PROTECTIVE_LOSS_EXIT')).toBe('loss');
    expect(outcomeClass('TIME_STOP 90m')).toBe('loss');
    expect(outcomeClass('Angel One SL-L executed')).toBe('loss');
    expect(outcomeClass('MANUAL')).toBe('other');
  });
});

describe('labFeedback — attribution honesty', () => {
  it('LAB PROMOTION driver attributes strategy + tf; consensus driver does not fabricate', () => {
    expect(attributeCoindcxRow({ mode: 'SWING', drivers: ['★ LAB PROMOTION +3 — supertrend (1h) aligned'] }))
      .toEqual({ strategy: 'supertrend', tf: '1h', relation: 'aligned' });
    expect(attributeCoindcxRow({ mode: 'PRIMARY_5M', drivers: ['25-strategy consensus 3/4 LONG 60% (+3)'] })).toBeNull();
  });

  it('computeStrategyFeedback only groups attributed trades', () => {
    const entries = [
      { desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: 'supertrend', outcome: 'profit', r: 1.2, pnl: 10, closedAt: 1 },
      { desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: 'supertrend', outcome: 'loss', r: -0.4, pnl: -5, closedAt: 2 },
      { desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: null, outcome: 'loss', r: -1, pnl: -9, closedAt: 3 },
    ];
    const g = computeStrategyFeedback(entries, { desk: 'coindcx' });
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ strategy: 'supertrend', n: 2, wins: 1, winPct: 50 });
    expect(g[0].avgR).toBe(0.4);
  });

  it('demotedStrategies: >=8 attributed trades with negative avgR only', () => {
    const mk = (n, r) => Array.from({ length: n }, (_, i) => ({
      desk: 'coindcx', symbol: 'BTC', tf: '1h', strategy: 'supertrend', outcome: r >= 0 ? 'profit' : 'loss', r, pnl: r, closedAt: i + 1,
    }));
    expect(demotedStrategies(mk(8, -0.5)).has('coindcx|BTC|1h|supertrend')).toBe(true);
    expect(demotedStrategies(mk(7, -0.5)).size).toBe(0);
    expect(demotedStrategies(mk(8, 0.5)).size).toBe(0);
  });
});

describe('labFeedback — summary', () => {
  it('feedbackSummary counts wins/losses per desk', () => {
    const s = feedbackSummary([
      { desk: 'coindcx', outcome: 'profit', pnl: 10, strategy: 'supertrend' },
      { desk: 'coindcx', outcome: 'loss', pnl: -4, strategy: null },
      { desk: 'fno', outcome: 'loss', pnl: -500, strategy: null },
    ]);
    expect(s.find(d => d.desk === 'coindcx')).toMatchObject({ n: 2, wins: 1, losses: 1, pnl: 6, attributed: 1 });
    expect(s.find(d => d.desk === 'fno')).toMatchObject({ n: 1, losses: 1 });
  });
});
