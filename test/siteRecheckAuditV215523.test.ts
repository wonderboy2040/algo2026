// Regression tests for the full-site recheck across NSE F&O, CoinDCX,
// Bot Lab, Premium Candles, and Crypto Lab.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const _disk = vi.hoisted(() => new Map<string, unknown>());
const _cxSub = vi.hoisted(() => ({ ensure: vi.fn(), release: vi.fn(), status: vi.fn() }));

vi.mock('../server/lib/store.js', () => ({
  loadJSON: (f: string, d: unknown, opts?: { readOnly?: boolean }) => {
    const val = _disk.has(f) ? _disk.get(f) : d;
    return opts?.readOnly ? val : structuredClone(val);
  },
  saveJSON: (f: string, v: unknown) => { _disk.set(f, structuredClone(v)); },
}));

vi.mock('../server/ai/cxRtStream.js', () => ({
  ensureCxRtSubscribed: _cxSub.ensure,
  releaseCxRtSubscribed: _cxSub.release,
  cxRtWsStatus: _cxSub.status,
}));

vi.mock('../server/ai/cxWsCandles.js', () => ({
  cxFutOverlayCandles: (_s: string, _t: string, a: unknown[]) => a,
  cxWsCandlesStatus: () => ({ enabled: true, books: { spotFresh: true, futFresh: true }, liveBar: { updated: 0, rolled: 0, skippedStale: 0, skippedSanity: 0 } }),
}));

vi.mock('../server/ai/cxBookState.js', () => ({
  futBookSnapshot: () => new Map(),
}));

import { ingestCoindcxOutcomes, loadFeedbackLedger } from '../server/ai/labFeedback.js';
import { getPromotionTable, _resetPromotionCacheForTest } from '../server/ai/labPromotion.js';
import { subscribeCryptoLabLive, releaseCryptoLabLive, getCryptoLabLiveStatus } from '../server/ai/cryptoLabLive.js';
import { scoreStrongRow, STRONG_BOARD_WEIGHTS } from '../server/ai/strongBoard.js';

beforeEach(() => {
  _disk.clear();
  _cxSub.ensure.mockReset();
  _cxSub.release.mockReset();
  _cxSub.status.mockReset();
  _resetPromotionCacheForTest();
  delete process.env.AI_LAB_PROMOTION;
  // Drain any leftover Crypto Lab live refcounts cleanly
  for (let i = 0; i < 5; i++) releaseCryptoLabLive();
  _cxSub.release.mockReset();
});

describe('site recheck regression locks', () => {
  it('labFeedback computes position R from riskUsdt/riskINR/qty*unitRisk without mutating readOnly cache', () => {
    const seeded = { entries: [], updatedAt: null };
    _disk.set('lab-feedback.json', seeded);
    const out = ingestCoindcxOutcomes([
      {
        id: 't1', symbol: 'BTC', market: 'FUTURES', ccy: 'USDT', status: 'CLOSED', closedAt: 1000,
        entry: 100, initialStopLoss: 98, qty: 5, originalQty: 5, riskUsdt: 10, pnl: 20,
        closeReason: 'TP1_TARGET_HIT_FULL_PROFIT',
      },
      {
        id: 't2', symbol: 'ETH', market: 'FUTURES', ccy: 'USDT', status: 'CLOSED', closedAt: 2000,
        entry: 100, initialStopLoss: 95, qty: 2, pnl: -10,
        closeReason: 'SL_HIT',
      },
    ]);
    expect(out.added).toBe(2);
    expect(seeded.entries).toHaveLength(0); // readOnly cached object not mutated
    const rows = loadFeedbackLedger().entries;
    expect(rows[0].r).toBe(2); // 20 / 10 (not 20 / 2)
    expect(rows[1].r).toBe(-1); // -10 / (5 * 2)
  });

  it('labPromotion rejects missing/invalid generatedAt timestamps instead of bypassing 48h freshness', () => {
    process.env.AI_LAB_PROMOTION = '1';
    _disk.set('fno-backtest-latest.json', {
      generatedAt: null,
      runs: [{
        ok: true, symbol: 'NIFTY', generatedAt: 'not-a-date',
        liveReady: [{ timeframe: '15m', strategy: 'monetery_donchian20', oos: { n: 20, winPct: 55, avgR: 0.3 } }],
      }],
    });
    expect(getPromotionTable().size).toBe(0);
  });

  it('cryptoLabLive preserves subscriptions across multi-tab unsubscribe and coerces ws.connected strictly to boolean', () => {
    _cxSub.status.mockReturnValue({ connected: undefined, state: 'disconnected', domains: { fut: 2 } });
    subscribeCryptoLabLive(['BTC', 'ETH']);
    subscribeCryptoLabLive(['BTC', 'ETH']);
    expect(getCryptoLabLiveStatus().ws?.connected).toBe(false);

    releaseCryptoLabLive();
    expect(_cxSub.release).not.toHaveBeenCalled();
    expect(getCryptoLabLiveStatus().subscribed).toEqual(['BTC', 'ETH']);
    expect(getCryptoLabLiveStatus().refcount).toBe(1);

    releaseCryptoLabLive();
    expect(_cxSub.release).toHaveBeenCalledWith({ fut: ['BTC', 'ETH'] });
    expect(getCryptoLabLiveStatus().subscribed).toEqual([]);
  });

  it('strongBoard preserves earlyIgnition flags and aligns documented chop/htfOpposed caps to 78', () => {
    const scored = scoreStrongRow({
      symbol: 'BTC',
      plan: {
        ok: true, side: 'LONG', directionVerified: true, triggerFired: true,
        context: { dir: 1, score: 82, adx: 28, rsi: 55, earlyIgnition: true },
        trigger: { dir: 1, score: 80, earlyIgnition: true },
        plan: { entry: 100, stopLoss: 98, t1: 104, t2: 108, netRR: { t1: 1.5 } },
      },
      htf: { ok: true, htfBias: 'BULLISH', agreementPct: 80 },
    });
    expect(scored?.context?.earlyIgnition).toBe(true);
    expect(scored?.trigger?.earlyIgnition).toBe(true);
    expect(STRONG_BOARD_WEIGHTS.caps.chop).toBe(78);
    expect(STRONG_BOARD_WEIGHTS.caps.htfOpposed).toBe(78);
  });
});
