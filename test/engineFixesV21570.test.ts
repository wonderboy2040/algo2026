// ============================================================
// test/engineFixesV21570.test.ts
// Regression suite covering Phase A-D fixes from the 5-trade audit:
//   1) GEOMETRY_QUARANTINE never triggers on valid profit-trailed stops
//   2) paperTrading keeps mfeR/maeR anchored to initialStopLoss and
//      labels profitable trailed stops as TRAILED_SL_PROFIT_BOOKED
//   3) preTp1Trail blocks premature 14s +0.90R spikes when minAgeMs=90s
//   4) sniperEntryEngine normalizes FUT_/GLOB_/IN_/US_ keys and fires on
//      warm mtfDualBoard candidates via trigger handler
//   5) APX defaults to 'enforce' in MTF auto-link
//   6) UC-Flip opens dualAligned reversal even during transient WAIT_PULLBACK
// ============================================================
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-fixes-v21570-'));
process.env.SMARTAI_DATA_DIR = TMP_DATA;
process.env.MTF_AUTO_DATA_DIR = TMP_DATA;
process.env.PAPER_TRADES_SCRATCH = path.join(TMP_DATA, 'paper-trades.json');

vi.mock('../server/mcp/durable.js', () => ({
  durablePut: vi.fn(),
  decryptJSON: vi.fn(),
}));

describe('v21.57.0 4-Engine Audit Fixes (Sniper, SL-Trail, APX, UC-Flip)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('1) ticketGeometryError & _loadState preserve profit-trailed LONG/SHORT stops (no GEOMETRY_QUARANTINE)', async () => {
    const {
      ticketGeometryError,
      __resetMtfAutoForTests,
      mtfAutoStatus,
    } = await import('../server/ai/mtfAutoLink.js');

    // Initial invalid stop still rejected
    expect(ticketGeometryError({ side: 'LONG', entry: 0.2794, stopLoss: 0.280259, t1: 0.2827 })).toContain('not below entry');

    // Profit-trailed stop with valid initialStopLoss is VALID
    expect(ticketGeometryError({
      side: 'LONG', entry: 0.2794, stopLoss: 0.280259, initialStopLoss: 0.2772, t1: 0.2827,
    })).toBeNull();
    expect(ticketGeometryError({
      side: 'SHORT', entry: 1480.01, stopLoss: 1477.6705, initialStopLoss: 1491.2, t1: 1465,
    })).toBeNull();

    // Reloading persisted state with profit-trailed OPEN trade keeps it OPEN (not GEOMETRY_QUARANTINE)
    __resetMtfAutoForTests({
      config: { enabled: true },
      state: {
        book: [{
          paperId: 439, symbol: 'TRX', market: 'CRYPTO', execMarket: 'FUTURES', ccy: 'USDT',
          side: 'LONG', entry: 0.279412, initialStopLoss: 0.2772, stopLoss: 0.280259,
          trailedStopLoss: 0.280259, t1: 0.2827, t2: 0.2851, qty: 257.9166,
          status: 'OPEN', closeReason: null, openedAt: Date.now() - 120_000, dayKey: '2026-12-17',
        }],
      },
    });
    const st = mtfAutoStatus();
    expect(st.bookAudit.geometryViolations).toBe(0);
    expect(st.bookAudit.quarantined).toBe(0);
    expect(st.bookAudit.openRows).toBe(1);
    expect(st.book.find((b) => b.paperId === 439)?.status).toBe('OPEN');
  });

  it('2) paperTrading anchors mfeR to initialStopLoss and labels profit-trailed hits as TRAILED_SL_PROFIT_BOOKED', async () => {
    const {
      openPaperTrade,
      updatePaperTradeStopLoss,
      evaluatePaper,
      getPaperSummary,
    } = await import('../server/intraday/paperTrading.js');

    const res = openPaperTrade({
      symbol: 'NEARTEST',
      direction: 'LONG',
      entry: 2.321,
      stopLoss: 2.3025, // 1R = 0.0185
      target1: 2.3487,
      target2: 2.368,
      qty: 47.6839,
      market: 'FUTURES',
      source: 'mtf-auto',
    });
    expect(res.ok).toBe(true);
    const id = res.trade.id;
    expect(res.trade.initialStopLoss).toBe(2.3025);

    // Price reaches 2.332 (+0.59R on initialStopLoss)
    evaluatePaper({ 'FUTURES|NEARTEST': { price: 2.332, src: 'coindcx-fut-rt' } }, []);
    // Trail SL past entry to 2.326575 (profit lock)
    updatePaperTradeStopLoss(id, 2.326575, 'FUTURES');
    // Pullback closes at 2.326 (> entry 2.321)
    evaluatePaper({ 'FUTURES|NEARTEST': { price: 2.326, src: 'coindcx-fut-rt' } }, []);

    const closed = getPaperSummary().closedToday.find((t) => t.id === id);
    expect(closed).toBeTruthy();
    expect(closed.mfeR).toBeCloseTo(0.59, 2); // NOT 1.97R!
    expect(closed.closeReason).toBe('TRAILED_SL_PROFIT_BOOKED');
  });

  it('3) preTp1Trail minAgeMs=90s blocks 14s +0.90R spikes (ZRO #423 guard)', async () => {
    const { evaluatePreTp1NoLossTrail } = await import('../server/ai/preTp1Trail.js');
    const now = Date.now();
    const zroSpike = evaluatePreTp1NoLossTrail({
      mode: 'enforce',
      side: 'LONG',
      entry: 0.6594,
      initialStopLoss: 0.6536,
      currentStopLoss: 0.6536,
      peakPrice: 0.6646, // +0.90R
      ltp: 0.6646,
      risk: 0.0058,
      feeFloor: 0.66019,
      volClass: 'LOW',
      momentumState: 'STEADY',
      openedAt: now - 14_000, // 14 seconds old
      now,
      minArmR: 0.65,
      minBufferR: 0.15,
      minAgeMs: 90_000,
      minCushionR: 0.28,
    });
    expect(zroSpike.armed).toBe(false);
    expect(zroSpike.applied).toBe(false);
    expect(zroSpike.reason).toBe('age_hold_guard');
  });

  it('4) sniperEntryEngine normalizes liveFeed keys accurately and fires on warm mtfDualBoard candidates', async () => {
    const {
      parseLiveFeedTickKey,
      evaluateSniperTick,
      __resetSniperForTests,
    } = await import('../server/ai/sniperEntryEngine.js');
    const { __resetMtfAutoForTests } = await import('../server/ai/mtfAutoLink.js');

    expect(parseLiveFeedTickKey('FUT_BTC')).toEqual({ symbol: 'BTC', market: 'CRYPTO' });
    expect(parseLiveFeedTickKey('GLOB_NVDA')).toEqual({ symbol: 'NVDA', market: 'CRYPTO' });
    expect(parseLiveFeedTickKey('IN_RELIANCE', { source: 'angel' })).toEqual({ symbol: 'RELIANCE', market: 'INDIA' });
    expect(parseLiveFeedTickKey('IN_BTC', { source: 'coindcx' })).toEqual({ symbol: 'BTC', market: 'CRYPTO_SPOT' });
    expect(parseLiveFeedTickKey('US_AAPL')).toEqual({ symbol: 'AAPL', market: 'US' });

    __resetSniperForTests();
    __resetMtfAutoForTests({
      config: { enabled: true, sniperMode: true, minScore: 75, desks: { crypto: true, india: true } },
      state: { book: [] },
    });

    const triggers: Array<Record<string, unknown>> = [];
    const warmBoard = [{
      ok: true,
      market: 'CRYPTO',
      mode: 'PRIMARY_5M',
      rows: [{
        ok: true,
        symbol: 'BTC',
        market: 'CRYPTO',
        mode: 'PRIMARY_5M',
        side: 'LONG',
        superScore: 88,
        directionVerified: true,
        autoEligible: true,
        triggerFired: true,
        plan: { entry: 95000, stopLoss: 94200, t1: 96200, t2: 97000, atr: 350 },
      }],
    }];

    const res = await evaluateSniperTick({
      symbol: 'BTC',
      market: 'CRYPTO',
      ltp: 95010,
      boards: warmBoard,
      triggerFn: async (payload) => { triggers.push(payload); },
    });
    expect(res.fired).toBe(true);
    expect(triggers).toHaveLength(1);
    expect(triggers[0].symbol).toBe('BTC');
    __resetSniperForTests();
  });

  it('5) APX enforces when configured in runtime and UC-Flip executes dualAligned reverse during WAIT_PULLBACK', async () => {
    const {
      adverseProtectiveExitMode,
      mtfAutoTick,
      __resetMtfAutoForTests,
    } = await import('../server/ai/mtfAutoLink.js');

    const prevEnv = process.env.ADVERSE_PROTECTIVE_EXIT;
    delete process.env.ADVERSE_PROTECTIVE_EXIT;
    try {
      __resetMtfAutoForTests({
        config: { enabled: true, desks: { crypto: true, india: false }, executionMode: 'paper', adverseProtectiveExit: 'enforce', ucFlipReverse: true, pullbackReversalGate: 'enforce' },
        state: {
          book: [{
            paperId: 801,
            symbol: 'ETC',
            market: 'CRYPTO',
            execMarket: 'FUTURES',
            ccy: 'USDT',
            side: 'SHORT',
            entry: 100,
            stopLoss: 102,
            initialStopLoss: 102,
            trailedStopLoss: 102,
            t1: 97,
            t2: 95,
            qty: 1,
            leverage: 10,
            score: 85,
            tier: 'ELITE',
            status: 'OPEN',
            openedAt: Date.now() - 120_000,
            dayKey: new Date().toLocaleDateString('sv-SE', { timeZone: 'UTC' }),
          }],
        },
      });
      expect(adverseProtectiveExitMode()).toBe('enforce');

      const openPaper: Array<Record<string, unknown>> = [{
        id: 801, symbol: 'ETC', market: 'FUTURES', direction: 'SHORT', status: 'OPEN',
      }];
      const opened: Array<Record<string, unknown>> = [];
      const closed: unknown[] = [];
      const fakePaper = {
        openPaperTrade: vi.fn((input) => {
          opened.push(input);
          const tr = { id: 802, ...input, status: 'OPEN' };
          openPaper.push(tr);
          return { ok: true, trade: tr };
        }),
        closePaperTrade: vi.fn((id) => {
          closed.push(id);
          const idx = openPaper.findIndex((x) => x.id === id);
          if (idx >= 0) openPaper.splice(idx, 1);
          return { ok: true, trade: { id, realizedPnl: -0.6 } };
        }),
        getPaperSummary: vi.fn(() => ({ open: openPaper })),
        updatePaperTradeT1ClosePct: vi.fn(),
      };

      const flippedLongWithWaitPullback = {
        ok: true,
        symbol: 'ETC',
        market: 'CRYPTO',
        mode: 'PRIMARY_5M',
        side: 'LONG',
        dir: 1,
        superScore: 86,
        tier: 'ELITE',
        triggerFired: true,
        dualAligned: true,
        directionVerified: true,
        ensembleSignalAvailable: true,
        autoEligible: false,
        htfBias: 'BULLISH',
        context: { dir: 1 },
        triggerDir: 1,
        trendFollow: { dir: 1, isChop: false, entryTiming: { action: 'WAIT_PULLBACK', isLateOrExhausted: false } },
        plan: { entry: 100.6, stopLoss: 99.6, t1: 102.1, t2: 103.5 },
        ltp: 100.6,
      };

      await mtfAutoTick({
        boards: { CRYPTO: { ok: true, market: 'CRYPTO', rows: [flippedLongWithWaitPullback] } },
        paper: fakePaper,
        quotes: { 'FUTURES|ETC': { price: 100.6 }, ETC: { price: 100.6 } },
        usdtQuotes: new Map([['ETC', 100.6]]),
        walletEquityINR: 5000,
        fx: 106,
      });

      expect(closed).toContain(801);
      expect(opened).toHaveLength(1);
      expect(opened[0].direction).toBe('LONG');
      expect(opened[0].source).toBe('uc-flip-reverse');
    } finally {
      if (prevEnv !== undefined) process.env.ADVERSE_PROTECTIVE_EXIT = prevEnv;
    }
  });
});
