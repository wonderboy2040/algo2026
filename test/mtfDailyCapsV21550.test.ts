// ============================================================
// test/mtfDailyCapsV21550.test.ts — v21.55.0 FIXED ₹ DAILY
// PROFIT-BOOK + LOSS CAP
// ------------------------------------------------------------
// Pure + hermetic: computeEffectiveRiskCaps lane resolution,
// bookPnlToINR conversion, evaluateDailyCaps against a seeded
// book (paper vs live ledgers, OPEN rows excluded, fx honesty).
// ============================================================
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeEffectiveRiskCaps,
  bookPnlToINR,
  evaluateDailyCaps,
  __resetMtfAutoForTests,
} from '../server/ai/mtfAutoLink.js';
import { dayKeyFor } from '../server/intraday/time.js';

let tmpDir: string;
const NOW = Date.parse('2026-12-26T10:00:00+05:30');

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-daily-caps-'));
  process.env.MTF_AUTO_DATA_DIR = tmpDir;
  __resetMtfAutoForTests();
});

afterEach(() => {
  delete process.env.MTF_AUTO_DATA_DIR;
  __resetMtfAutoForTests();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function seedBook(book: unknown[]) {
  __resetMtfAutoForTests({ state: { day: null, dayCount: 0, book } });
}

describe('v21.55.0 — computeEffectiveRiskCaps fixed ₹ caps', () => {
  it('shared daily* applies to both lanes when lane-specific unset', () => {
    const caps = computeEffectiveRiskCaps({ dailyProfitBookINR: 500, dailyLossCapINR: 300 }, 10000);
    expect(caps.paperDailyProfitBookINR).toBe(500);
    expect(caps.liveDailyProfitBookINR).toBe(500);
    expect(caps.paperDailyLossCapINR).toBe(300);
    expect(caps.liveDailyLossCapINR).toBe(300);
  });

  it('lane-specific values override the shared ones', () => {
    const caps = computeEffectiveRiskCaps({
      dailyProfitBookINR: 500, dailyLossCapINR: 300,
      paperDailyProfitBookINR: 200, liveDailyLossCapINR: 100,
    }, 10000);
    expect(caps.paperDailyProfitBookINR).toBe(200);
    expect(caps.liveDailyProfitBookINR).toBe(500);
    expect(caps.liveDailyLossCapINR).toBe(100);
    expect(caps.paperDailyLossCapINR).toBe(300);
  });

  it('unset caps stay null (no accidental stop)', () => {
    const caps = computeEffectiveRiskCaps({}, 10000);
    expect(caps.paperDailyProfitBookINR).toBeNull();
    expect(caps.liveDailyLossCapINR).toBeNull();
    expect(caps.dailyLossCapINR).toBeNull();
  });
});

describe('v21.55.0 — bookPnlToINR', () => {
  it('INR rows pass through; USDT rows convert at fxUsed', () => {
    expect(bookPnlToINR({ pnl: 250, ccy: 'INR' })).toBe(250);
    expect(bookPnlToINR({ pnl: 10, ccy: 'USDT', fxUsed: 95 })).toBe(950);
    expect(bookPnlToINR({ pnl: 10, ccy: 'USDC', fxRate: 94 })).toBe(940);
  });

  it('unknown fx → null (exclude, never fabricate ₹); unknown pnl → 0', () => {
    expect(bookPnlToINR({ pnl: 10, ccy: 'USDT' })).toBeNull();
    expect(bookPnlToINR({ pnl: null, ccy: 'INR' })).toBe(0);
    expect(bookPnlToINR({})).toBe(0);
  });
});

describe('v21.55.0 — evaluateDailyCaps', () => {
  const dk = dayKeyFor('CRYPTO', new Date(NOW));
  const cfg = { dailyProfitBookINR: 1000, dailyLossCapINR: 500, walletAmountINR: 10000 };

  it('returns null when no cap is set', () => {
    expect(evaluateDailyCaps({}, { liveOnly: false, now: NOW })).toBeNull();
  });

  it('profit target hit stops the paper lane only', () => {
    seedBook([
      { status: 'CLOSED', market: 'CRYPTO', dayKey: dk, pnl: 1200, ccy: 'INR' },
      { status: 'CLOSED', market: 'CRYPTO', dayKey: dk, pnl: 900, ccy: 'INR', executionMode: 'LIVE' },
    ]);
    const paper = evaluateDailyCaps(cfg, { liveOnly: false, now: NOW });
    const live = evaluateDailyCaps(cfg, { liveOnly: true, now: NOW });
    expect(paper?.realizedINR).toBe(1200);
    expect(paper?.profitHit).toBe(true);
    expect(paper?.stopped).toBe(true);
    expect(live?.realizedINR).toBe(900);
    expect(live?.stopped).toBe(false);
  });

  it('loss cap hit stops; OPEN rows and other-day rows do not count', () => {
    seedBook([
      { status: 'CLOSED', market: 'CRYPTO', dayKey: dk, pnl: -600, ccy: 'INR' },
      { status: 'OPEN', market: 'CRYPTO', dayKey: dk, pnl: -9999, ccy: 'INR' },
      { status: 'CLOSED', market: 'CRYPTO', dayKey: '2026-12-25', pnl: -9999, ccy: 'INR' },
    ]);
    const paper = evaluateDailyCaps(cfg, { liveOnly: false, now: NOW });
    expect(paper?.realizedINR).toBe(-600);
    expect(paper?.lossHit).toBe(true);
    expect(paper?.stopped).toBe(true);
  });

  it('USDT rows convert via fxUsed into the ₹ realized total', () => {
    seedBook([
      { status: 'CLOSED', market: 'CRYPTO', dayKey: dk, pnl: 11, ccy: 'USDT', fxUsed: 95 },
    ]);
    const paper = evaluateDailyCaps(cfg, { liveOnly: false, now: NOW });
    expect(paper?.realizedINR).toBe(1045);
    expect(paper?.profitHit).toBe(true);
  });
});
