// v21.54.1 — operator quota reset: fresh daily quota, full history preserved.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-quota-reset-'));
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;

import {
  __resetMtfAutoForTests, resetMtfAutoQuota, mtfAutoStatus, isSessionQuotaEntry,
} from '../server/ai/mtfAutoLink.js';
import { dayKeyFor, istDayKey } from '../server/intraday/time.js';

function row(sym, over = {}) {
  return {
    paperId: Math.floor(Math.random() * 1e6), symbol: sym, market: 'CRYPTO', execMarket: 'FUTURES',
    side: 'LONG', entry: 100, stopLoss: 99, t1: 102, t2: 104, qty: 1, notional: 100,
    executionMode: 'PAPER', traded: true, openedBy: 'AUTO', autoTrade: true,
    status: 'CLOSED', closeReason: 'SL_HIT', pnl: -1, ...over,
  };
}

describe('resetMtfAutoQuota (v21.54.1)', () => {
  it('waives only today auto rows, keeps history, and resets status counters', () => {
    const now = Date.now();
    const dk = dayKeyFor('CRYPTO', new Date(now));
    const today1 = row('BTC', { dayKey: dk, openedAt: now - 60_000 });
    const today2 = row('ETH', { dayKey: dk, openedAt: now - 30_000, pnl: 5, closeReason: 'T2_HIT' });
    const manual = row('SOL', { dayKey: dk, openedAt: now - 40_000, openedBy: 'MANUAL', autoTrade: false });
    const old = row('ADA', { dayKey: '2026-12-18', openedAt: now - 86_400_000 });
    __resetMtfAutoForTests({
      config: { enabled: true, executionMode: 'paper', maxTradesPerDay: 10, desks: { india: false, crypto: true } },
      state: { day: istDayKey(), dayCount: 2, book: [today1, today2, manual, old] },
    });
    expect(mtfAutoStatus().dayQuotaCount).toBe(2);

    const out = resetMtfAutoQuota(now);
    expect(out.ok).toBe(true);
    expect(out.waived).toBe(2);

    const st = mtfAutoStatus();
    expect(st.dayQuotaCount).toBe(0);
    expect(st.dayCount).toBe(0);
    // History is intact (rows still in the book, PnL untouched).
    expect(today1.status).toBe('CLOSED');
    expect(today1.pnl).toBe(-1);
    expect(today2.pnl).toBe(5);
    // Waived auto rows no longer count; manual + old were never quota rows.
    expect(isSessionQuotaEntry(today1)).toBe(false);
    expect(isSessionQuotaEntry(today2)).toBe(false);
    expect(today2.quotaResetWaived).toBe(true);
    expect(manual.quotaResetWaived).toBeUndefined();
    expect(old.quotaResetWaived).toBeUndefined();
  });

  it('rows opened after the reset count normally against the fresh quota', () => {
    const now = Date.now();
    const dk = dayKeyFor('CRYPTO', new Date(now));
    const before = row('BTC', { dayKey: dk, openedAt: now - 10_000 });
    __resetMtfAutoForTests({
      config: { enabled: true, executionMode: 'paper', maxTradesPerDay: 10, desks: { india: false, crypto: true } },
      state: { day: istDayKey(), dayCount: 5, book: [before] },
    });
    resetMtfAutoQuota(now);
    expect(mtfAutoStatus().dayQuotaCount).toBe(0);
    // A new AUTO row opened after the reset is not waived, so it counts
    // normally against the fresh quota (predicate shared by tick + status).
    const fresh = row('ETH', { dayKey: dk, openedAt: now + 1_000, status: 'OPEN', closedAt: null, pnl: null });
    expect(fresh.quotaResetWaived).toBeUndefined();
    expect(isSessionQuotaEntry(fresh)).toBe(true);
    expect(isSessionQuotaEntry(before)).toBe(false);
    expect(before.quotaResetWaived).toBe(true);
  });
});
