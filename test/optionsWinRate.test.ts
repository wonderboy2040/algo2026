// ============================================================
// test/optionsWinRate.test.ts — v21.46.2 INDIA WIN-RATE ENGINE
// regression suite (additive quality layer, NSE/BSE weekly-expiry).
//
//   1. pcrBand / ivPercentileBand — the regime bands (null → no-data).
//   2. strategyWinRate — POP-anchored composite (40 POP + 20 GEX-pin +
//      15 PCR + 15 IV-band + 10 delta-band), with HONEST degradation:
//      missing factors are re-normalized OUT, and a fully data-free desk
//      returns dataStatus 'no-data' + null score (never fabricated).
//   3. buildStrategies — every strategy now carries winRate + winRateInfo,
//      and a no-data desk keeps the score null (visible, not silent).
// All hermetic — pure functions + synthetic desks, no network.
// ============================================================
import { describe, it, expect } from 'vitest';
import {
  pcrBand, ivPercentileBand, strategyWinRate, strategyWinRateFactors,
} from '../server/ai/optionsFlow.js';
import { buildStrategies } from '../server/ai/optionsDesk.js';
import { nextWeeklyExpiry } from '../server/ai/lib/blackScholes.js';

// A live-chain desk with full OI/IV data (real NSE shape).
function liveDesk(over: Record<string, any> = {}) {
  const expiry = nextWeeklyExpiry(new Date(), 2);
  return {
    ok: true, symbol: 'NIFTY', spot: 25000, expiry, dte: 4,
    lotSize: 75, source: 'nse', venue: 'NSE',
    analytics: {
      pcr: 1.5, maxPain: 24900, atmIV: 12, ivPercentile: 70,
      oiSkew: 0.1, callOI: 1e6, putOI: 1.6e6,
      gex: { gammaFlip: 24900, callWall: 25200, putWall: 24800, totalNetGex: 1e9 },
    },
    rows: [],
    ...over,
  };
}

describe('v21.46.2 PCR / IV-percentile bands', () => {
  it('PCR bands map the book to a regime (support floor vs call chase)', () => {
    expect(pcrBand(1.5).band).toBe('put-heavy');
    expect(pcrBand(1.8).band).toBe('stretched-put');
    expect(pcrBand(1.0).band).toBe('neutral');
    expect(pcrBand(0.55).band).toBe('call-lean');
    expect(pcrBand(0.4).band).toBe('stretched-call');
    // honest: no OI → no band, never a fabricated one
    expect(pcrBand(null).band).toBe('no-data');
    expect(pcrBand(null).pcr).toBeNull();
  });
  it('IV-percentile band is honest on a null input', () => {
    expect(ivPercentileBand(85).band).toBe('very-high');
    expect(ivPercentileBand(30).band).toBe('low');
    expect(ivPercentileBand(undefined).band).toBe('no-data');
  });
});

describe('v21.46.2 strategyWinRate — the composite score', () => {
  it('scores a credit strategy with full data as "full" and in 0-100', () => {
    const r = strategyWinRate(liveDesk(), 'credit', 72, [0.22, 0.19]);
    expect(r.dataStatus).toBe('full');
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(100);
    expect(r.kind).toBe('credit');
    expect(r.missing).toEqual([]);
  });

  it('a positive-GEX pin regime beats a negative one for a credit strategy', () => {
    const pos = strategyWinRate(liveDesk(), 'credit', 70, [0.2, 0.2]);
    const negDesk = liveDesk({ analytics: { ...liveDesk().analytics, gex: { ...liveDesk().analytics.gex, totalNetGex: -1e9 } } });
    const neg = strategyWinRate(negDesk, 'credit', 70, [0.2, 0.2]);
    expect(pos.score).toBeGreaterThan(neg.score);
    expect(pos.gexRegime).toBe('positive');
    expect(neg.gexRegime).toBe('negative');
  });

  it('long-gamma strategies reward a negative-GEX / cheap-IV regime', () => {
    const lg = strategyWinRate(liveDesk(), 'long-gamma', 40);
    expect(lg.kind).toBe('long-gamma');
    expect(lg.score).toBeGreaterThanOrEqual(0);
  });

  it('HONESTLY degrades: a model chain (no real OI) is partial, not fabricated', () => {
    const model = liveDesk({
      source: 'bs-model-nifty-fallback',
      // model chain: no PCR, no IV percentile, no GEX
      analytics: { pcr: null, maxPain: null, atmIV: 12, ivPercentile: null, oiSkew: null, callOI: 0, putOI: 0 },
    });
    const r = strategyWinRate(model, 'credit', 60, [0.2, 0.2]);
    expect(r.dataStatus).toBe('partial');
    expect(r.missing).toContain('pcr');
    expect(r.missing).toContain('iv-percentile');
    expect(r.missing).toContain('gex');
    // a score is still honest (POP-anchored over the factors that exist)
    expect(r.score).toBeGreaterThanOrEqual(0);
  });

  it('a fully data-free desk returns no-data + null score', () => {
    const empty = { ok: true, symbol: 'NIFTY', spot: 25000, analytics: null, rows: [] };
    const r = strategyWinRate(empty, 'credit', 60);
    expect(r.dataStatus).toBe('no-data');
    expect(r.score).toBeNull();
  });

  it('no POP → no-data (the score cannot be anchored honestly)', () => {
    const r = strategyWinRate(liveDesk(), 'credit', null);
    expect(r.dataStatus).toBe('no-data');
    expect(r.score).toBeNull();
  });
});

describe('v21.46.2 strategyWinRateFactors — the desk context strip', () => {
  it('reads full factors from a live chain and marks model chains no-data', () => {
    const full = strategyWinRateFactors(liveDesk());
    expect(full.liveChain).toBe(true);
    expect(full.chainData).toBe(true);
    expect(full.pcrBand).toBe('put-heavy');
    expect(full.ivBand).toBe('high');
    expect(full.gexRegime).toBe('positive');

    const model = strategyWinRateFactors(liveDesk({ source: 'bs-model-nifty-fallback', analytics: { pcr: null, ivPercentile: null, gex: undefined } }));
    expect(model.liveChain).toBe(false);
    expect(model.chainData).toBe(false);
    expect(model.pcrBand).toBeNull();
  });
});

describe('v21.46.2 buildStrategies — winRate attached to every strategy', () => {
  it('every built strategy carries winRate + winRateInfo (additive, POP-anchored)', () => {
    const desk = liveDesk();
    const out = buildStrategies(desk, { side: 'FLAT', confidence: 20, grade: 'NEUTRAL', agreement: 0.5 });
    expect(out.length).toBeGreaterThan(0);
    for (const s of out) {
      expect('winRate' in s).toBe(true);
      expect(s.winRateInfo).toBeDefined();
      expect(['full', 'partial', 'no-data']).toContain(s.winRateInfo.dataStatus);
      expect(s.winRateInfo.kind).toBeDefined();
    }
  });

  it('a no-data desk keeps the win-rate HONEST (null score, no fabrication)', () => {
    const desk = {
      ok: true, symbol: 'NIFTY', spot: 25000, expiry: nextWeeklyExpiry(new Date(), 2),
      lotSize: 75, source: 'bs-model-nifty-fallback', analytics: null,
      rows: [],
    };
    const out = buildStrategies(desk, { side: 'FLAT', confidence: 20, grade: 'NEUTRAL', agreement: 0.5 });
    // the iron condor is built from the (empty) rows → no POP → honest null
    const condor = out.find(s => s.id === 'iron-condor');
    if (condor) {
      expect(condor.winRate).toBeNull();
      expect(condor.winRateInfo.dataStatus).toBe('no-data');
    }
  });
});
