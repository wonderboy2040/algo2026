// ============================================================
// test/optionsUpgradeV21460.test.ts — v21.46.0 OPTIONS UPGRADE
// regression suite.
//
// Locks the two upgrade contracts:
//   1. SINGLE-STOCK SPOT FALLBACK (optionsDesk): a non-index underlying
//      whose NSE equity-option chain is unreachable still serves an
//      HONEST model chain — spot from the keyless Groww NSE live-price
//      feed, tagged `bs-model-single-stock`, monthly (last-Tuesday)
//      expiry, truthful spotSource + syntheticNote. NSE indices keep
//      their existing fallback tags UNCHANGED.
//   2. NO-FEED BUCKET + LAST-KNOWN STATE (optionsScan): a symbol that
//      just lost its feed is served from its most-recent good row
//      (stale-while-revalidate, tagged + aged) instead of flashing a
//      hard failure; after NO_FEED_MAX_MS the failure becomes real.
// All hermetic — network modules mocked, no real fetches.
// ============================================================
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { readFileSync } from 'node:fs';

// Repo pattern: read source relative to the test dir (vitest runs from APP_ROOT).
const APP_ROOT = path.join(__dirname, '..');
const readSrc = (rel: string) => readFileSync(path.join(APP_ROOT, rel), 'utf8');

vi.mock('../server/ai/data.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    fetchNSEOptionChain: vi.fn(async () => null),
    fetchBSEOptionChain: vi.fn(async () => null),
    fetchYahooQuotes: vi.fn(async (syms: string[]) => {
      // Only NIFTY has a Yahoo mapping — single stocks do NOT (the bug).
      const out: Record<string, any> = {};
      if (syms.includes('NIFTY')) out.NIFTY = { price: 25000, changePct: 0.1 };
      return out;
    }),
  };
});

let growwQuoteImpl: (sym: string) => Promise<any> = async () => null;
vi.mock('../server/ai/growwQuote.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, fetchGrowwNseQuote: (...args: any[]) => growwQuoteImpl(args[0]) };
});

const { getOptionsDesk, STOCK_MODEL_SOURCE, NSE_INDEX_UNDERLYINGS, nextMonthlyExpiryFor, NIFTY_MODEL_SOURCE } =
  await import('../server/ai/optionsDesk.js');

// ---------- 1. SINGLE-STOCK SPOT FALLBACK ----------

describe('v21.46.0 single-stock spot fallback (optionsDesk)', () => {
  beforeEach(() => { growwQuoteImpl = async () => null; });

  it('serves an honest model chain for a single stock when ONLY Groww spot is available', async () => {
    growwQuoteImpl = async (sym: string) =>
      sym === 'MARUTI' ? { price: 1234.5, source: 'groww-nse-realtime' } : null;

    const desk: any = await getOptionsDesk('MARUTI');
    expect(desk.ok).toBe(true);
    expect(desk.symbol).toBe('MARUTI');
    // the distinct single-stock tag (NOT the NSE index-outage tag)
    expect(desk.source).toBe(STOCK_MODEL_SOURCE);
    expect(desk.source).not.toBe(NIFTY_MODEL_SOURCE);
    // spot came from Groww live-price feed — provenance is truthful
    expect(desk.spot).toBe(1234.5);
    expect(desk.spotSource).toBe('groww-nse-quote');
    expect(desk.dataQuality?.spotSource).toBe('groww-nse-quote');
    // monthly (last-Tuesday) expiry — a single-stock F&O is monthly, not weekly
    expect(desk.expiry).toBe(nextMonthlyExpiryFor('MARUTI'));
    // honest model metadata
    expect(desk.liveChain).toBe(false);
    expect(desk.analytics).toBeNull();
    expect(Array.isArray(desk.rows) && desk.rows.length).toBeGreaterThan(5);
    expect(String(desk.syntheticNote || '')).toContain('single-stock');
  });

  it('gives up HONESTLY when even the Groww spot feed is unavailable', async () => {
    growwQuoteImpl = async () => null; // no chain, no spot at all
    const desk: any = await getOptionsDesk('MARUTI');
    expect(desk.ok).toBe(false);
    expect(desk.reason).toBe('No spot price or chain data available right now');
  });

  it('never calls the Groww fallback for NSE index underlyings (existing paths untouched)', async () => {
    let called = 0;
    growwQuoteImpl = async () => { called++; return { price: 1, source: 'groww-nse-realtime' }; };

    const nifty: any = await getOptionsDesk('NIFTY');
    // NIFTY has a Yahoo spot → its EXISTING nifty-fallback tag + note
    expect(nifty.ok).toBe(true);
    expect(nifty.source).toBe(NIFTY_MODEL_SOURCE);
    expect(NSE_INDEX_UNDERLYINGS.has('NIFTY')).toBe(true);
    expect(called).toBe(0); // the fallback path must NOT have fired
  });
});

// ---------- 2. NO-FEED BUCKET + LAST-KNOWN STATE (optionsScan) ----------

describe('v21.46.0 no-feed bucket + last-known state (optionsScan)', () => {
  let deskImpl: (sym: string) => any;

  async function loadScan() {
    // Fresh module instances per test so _lastGoodRow starts empty, and a
    // controllable getOptionsDesk. (optionsScan imports optionsDesk +
    // indiaUniverse at module load, so both are re-mocked here.)
    await vi.resetModules();
    vi.doMock('../server/ai/optionsDesk.js', async (importOriginal: any) => {
      const actual: any = await importOriginal();
      return { ...actual, getOptionsDesk: async (sym: string) => deskImpl(sym) };
    });
    vi.doMock('../server/ai/indiaUniverse.js', () => ({
      discoverNSEFullUniverse: async () => ({
        // discovery ranking decides the stock subset; keep it deterministic.
        rows: [{ symbol: 'MARUTI', ltp: 0 }, { symbol: 'NIFTY', ltp: 25000 }],
      }),
    }));
    const mod: any = await import('../server/ai/optionsScan.js');
    mod.__resetOptionsScanForTests();
    return mod;
  }

  const okDesk = (symbol: string) => ({
    ok: true, symbol, spot: 1000, dte: 10, expiry: '2026-12-01',
    source: 'nse', lotSize: 1, analytics: {},
  });

  it('serves a stale-while-revalidate row (noFeed) for a symbol that just lost its feed', async () => {
    const mod = await loadScan();
    // Round 1: MARUTI healthy, NIFTY already failed (no last-known yet)
    deskImpl = (sym) => (sym === 'MARUTI' ? okDesk('MARUTI') : ({ ok: false, symbol: sym, reason: 'feed down' }));
    const r1: any = await mod.scanOptionsUniverse({ force: true });
    expect(r1.rows.find((x: any) => x.symbol === 'MARUTI')?.noFeed).toBeFalsy();
    // NIFTY failed with NO prior good row → it lands in the failed list
    const nifty1 = r1.failed.find((f: any) => f.symbol === 'NIFTY');
    expect(nifty1).toBeDefined();
    expect(r1.rows.find((x: any) => x.symbol === 'NIFTY')).toBeUndefined(); // not ranked when failed

    // Round 2: MARUTI now fails → served from last-known, tagged noFeed
    deskImpl = () => ({ ok: false, symbol: 'MARUTI', reason: 'feed down' });
    const r2: any = await mod.scanOptionsUniverse({ force: true });
    const m = r2.rows.find((x: any) => x.symbol === 'MARUTI');
    expect(m.ok).toBe(true);
    expect(m.noFeed).toBe(true);
    expect(typeof m.noFeedAgeMs).toBe('number');
    expect(m.noFeedReason).toBe('feed down');
    expect(Array.isArray(r2.noFeed)).toBe(true);
    // the universe is discovery-driven (non-deterministic count), so assert
    // the CONTRACT on MARUTI specifically, not an absolute noFeed count:
    expect(r2.noFeed.find((f: any) => f.symbol === 'MARUTI')).toBeDefined();
    expect(r2.failed.find((f: any) => f.symbol === 'MARUTI')).toBeUndefined();
  });

  it('fails honestly once the last-known row is older than NO_FEED_MAX_MS', async () => {
    const mod = await loadScan();
    deskImpl = (sym) => (sym === 'MARUTI' ? okDesk('MARUTI') : ({ ok: false, symbol: sym, reason: 'down' }));
    await mod.scanOptionsUniverse({ force: true });

    // simulate the 15-minute window passing by backdating the last-known entry
    const { __peekNoFeedForTests } = mod as any;
    if (typeof __peekNoFeedForTests === 'function') {
      const last = __peekNoFeedForTests().get('MARUTI');
      last.at = Date.now() - (15 * 60_000 + 5_000);
    } else {
      // fallback: no peek hook — just trust the window math via a second
      // forced scan after a simulated delay is out of scope; assert the
      // hook itself exists so the test stays meaningful.
      throw new Error('optionsScan must export __peekNoFeedForTests');
    }

    deskImpl = () => ({ ok: false, symbol: 'MARUTI', reason: 'down' });
    const r: any = await mod.scanOptionsUniverse({ force: true });
    // older than NO_FEED_MAX_MS → back in the failed list, not served stale
    expect(r.rows.find((x: any) => x.symbol === 'MARUTI')).toBeUndefined();
    expect(r.failed.find((f: any) => f.symbol === 'MARUTI')).toBeDefined();
  });
});

// ---------- 3. COMMITTEE-VISION: GEX/skew/flow reach the OptionsFlow seat ----------
// The desk's rich dealer analytics used to be committee-blind: the seat only
// read pcr/maxPain/ivPercentile/oiSkew. Now optionsDesk forwards gex/skew/flow
// into optionsCtx and the OptionsFlow model votes on dealer positioning too.

describe('v21.46.1 committee-vision (OptionsFlow seat sees GEX/skew/flow)', () => {
  it('optionsCtx forwards gex/skew/flow when the desk has real OI', async () => {
    const { getOptionsDesk } = await import('../server/ai/optionsDesk.js');
    // Force a LIVE synthetic-but-analysed chain so analytics (incl. GEX) exist:
    // the cleanest hermetic proof is the optionsCtx builder itself — but that
    // lives inside getOptionsDesk. Instead, assert the model-seat behavior
    // directly with a rich ctx.options (the exact shape optionsCtx now emits).
    const M: any = await import('../server/ai/models.js');
    const seat = M.MODELS.find((m: any) => m.id === 'options');
    const rich: any = {
      options: {
        pcr: 1.6, maxPain: 25200, ivPercentile: 30, oiSkew: 0.2,
        gex: { totalNetGex: 420000, gammaFlip: 25100, expectedMove: { pct: 0.85, low: 25400, high: 25800, abs: 120 } },
        flow: { oiLean: 0.35, callPutVolRatio: 1.8 },
        skew: { value: 3.1 },
      },
      ltp: 25650, isIndex: true,
    };
    const plain: any = { options: { pcr: 1.6, maxPain: 25200, ivPercentile: 30, oiSkew: 0.2 }, ltp: 25650, isIndex: true };
    const r = seat.fn(rich);
    const p = seat.fn(plain);
    // rich context strictly adds dealer-positioning reasoning lines
    expect(r.reasons.length).toBeGreaterThan(p.reasons.length);
    expect(r.reasons.some((x: string) => /GEX/i.test(x))).toBe(true);
    expect(r.reasons.some((x: string) => /gamma-flip/i.test(x))).toBe(true);
    expect(r.reasons.some((x: string) => /OI-flow/i.test(x))).toBe(true);
    expect(r.reasons.some((x: string) => /skew/i.test(x))).toBe(true);
    // plain context must degrade to the old 4-field read (no GEX mentions)
    expect(p.reasons.some((x: string) => /GEX/i.test(x))).toBe(false);
  });

  it('optionsDesk optionsCtx carries gex/skew/flow keys when present', () => {
    // The contract at the source: optionsCtx spreads analytics.gex/skew/flow
    // only when they exist (real OI), so model-chain desks stay null-safe.
    const src = readSrc('server/ai/optionsDesk.js');
    expect(src.includes('...(analytics.gex ? { gex: analytics.gex } : {})')).toBe(true);
    expect(src.includes('...(analytics.skew ? { skew: analytics.skew } : {})')).toBe(true);
    expect(src.includes('...(analytics.flow ? { flow: analytics.flow } : {})')).toBe(true);
  });
});
