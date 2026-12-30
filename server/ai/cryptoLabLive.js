// ============================================================
// server/ai/cryptoLabLive.js — CRYPTO LAB LIVE FEED (CoinDCX WS)
// ------------------------------------------------------------
// Realtime ultrafast live market data for the Crypto Lab tab:
// CoinDCX futures WS book (wss://stream.coindcx.com, ~1s ticks)
// via the EXISTING cxRtStream/cxBookState infra — no new socket.
// REST history (Binance/Yahoo via fetchCryptoLabBars) stays the
// SERIES ANCHOR; the WS book overlays the forming bar in real
// time via cxFutOverlayCandles (same pattern as mtf.js ladder).
//
// • subscribeCryptoLabLive(symbols) — demand-driven subscription
//   (refcounted, released on unload). Metals XAU/XAG have no
//   CoinDCX futures book row → they stay on REST anchor only
//   (honest: live=false, source='rest').
// • getCryptoLabLiveFrame(symbol, tf) — REST anchor + WS overlay,
//   plus the raw tick (price/atMs) and book liveness.
// • getCryptoLabLiveStatus() — for the UI badge.
// ============================================================
import { fetchCryptoLabBarsRecent } from './cryptoBacktest.js';
import { promotionStatus } from './labPromotion.js';
import { cxFutOverlayCandles, cxWsCandlesStatus } from './cxWsCandles.js';
import { ensureCxRtSubscribed, releaseCxRtSubscribed, cxRtWsStatus } from './cxRtStream.js';
import { futBookSnapshot } from './cxBookState.js';

export const CRYPTO_LAB_LIVE_SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];
const LIVE_TFS = ['1m', '5m', '15m', '1h', '4h'];

const _subCounts = new Map();
let _refcount = 0;
let _subscribedAt = null;

/** Demand-driven WS subscription for the Crypto Lab tab. Metals
 *  (XAU/XAG) have no futures book — they subscribe nothing but
 *  are recorded as REST-only so the UI says so honestly. */
export function subscribeCryptoLabLive(symbols = ['BTC', 'ETH']) {
  const fut = [...new Set((symbols || []).map((s) => String(s).toUpperCase()).filter((s) => ['BTC', 'ETH'].includes(s)))];
  if (fut.length) {
    ensureCxRtSubscribed({ fut });
    for (const s of fut) _subCounts.set(s, (_subCounts.get(s) || 0) + 1);
    _refcount++;
    _subscribedAt = _subscribedAt || Date.now();
  }
  return { subscribed: [..._subCounts.keys()], restOnly: (symbols || []).filter((s) => ['XAU', 'XAG'].includes(String(s).toUpperCase())) };
}

export function releaseCryptoLabLive(symbols = null) {
  const list = Array.isArray(symbols) && symbols.length
    ? [...new Set(symbols.map((s) => String(s).toUpperCase()))]
    : [..._subCounts.keys()];
  const toRelease = [];
  for (const s of list) {
    const cur = _subCounts.get(s) || 0;
    if (cur <= 0) continue;
    if (cur === 1) {
      _subCounts.delete(s);
      toRelease.push(s);
    } else {
      _subCounts.set(s, cur - 1);
    }
  }
  if (toRelease.length) releaseCxRtSubscribed({ fut: toRelease });
  _refcount = Math.max(0, _refcount - 1);
  if (_refcount === 0) _subscribedAt = null;
}

function _bookTick(base) {
  const row = futBookSnapshot(45_000).get(`B-${base}_USDT`);
  const price = Number(row?.last) || 0;
  if (!(price > 0)) return null;
  const tsRaw = Number(row?.ts) || 0;
  const atMs = tsRaw > 0 && tsRaw < 1e12 ? tsRaw * 1000 : tsRaw;
  return { price, atMs: atMs > 0 ? atMs : null, source: 'coindcx-futures-ws', basis: 'last' };
}

export async function getCryptoLabLiveFrame(symbol, tf = '15m') {
  const sym = String(symbol || '').toUpperCase();
  if (!CRYPTO_LAB_LIVE_SYMBOLS.includes(sym) || !LIVE_TFS.includes(tf)) {
    return { ok: false, reason: `symbol must be ${CRYPTO_LAB_LIVE_SYMBOLS.join('/')} and tf one of ${LIVE_TFS.join('/')}` };
  }
  // Recent single-TF window only (30d) — the full 6-TF fetch took 50–60s
  // per poll and the live frame never refreshed. The WS overlay still
  // updates the forming bar from the futures book tick.
  const bars = await fetchCryptoLabBarsRecent(sym, tf).catch(() => null);
  if (!bars || !bars.frames[tf]?.length) return { ok: false, reason: 'no history available for frame' };
  const anchor = bars.frames[tf];
  const isCrypto = sym === 'BTC' || sym === 'ETH';
  const tick = isCrypto ? _bookTick(sym) : null;
  const overlaid = isCrypto ? cxFutOverlayCandles(sym, tf, anchor) : anchor;
  const last = overlaid.at(-1);
  const prev = overlaid.at(-2);
  const changePct = prev && prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : null;
  const overlaidApplied = overlaid !== anchor;
  return {
    ok: true,
    symbol: sym, tf,
    live: !!tick,
    source: isCrypto ? (tick ? 'coindcx-futures-ws' : 'rest-anchor') : 'rest-only',
    tick,
    candles: overlaid,
    last, prev,
    changePct: changePct == null ? null : Math.round(changePct * 100) / 100,
    bars: overlaid.length,
    overlaidApplied,
    coverage: bars.coverage?.[tf] ?? null,
    asOf: Date.now(),
  };
}

export function getCryptoLabLiveStatus() {
  const ws = (() => { try { return cxRtWsStatus(); } catch { return null; } })();
  const overlay = (() => { try { return cxWsCandlesStatus(); } catch { return null; } })();
  const promotion = (() => { try { return promotionStatus(); } catch { return null; } })();
  return {
    subscribed: [..._subCounts.keys()],
    refcount: _refcount,
    subscribedAt: _subscribedAt,
    metalsRestOnly: true,
    ws: ws ? { connected: ws.connected === true, futSubscribed: ws.domains?.fut ?? null } : null,
    overlay: overlay ? { enabled: overlay.enabled, spotFresh: overlay.books?.spotFresh, futFresh: overlay.books?.futFresh, liveBar: overlay.liveBar } : null,
    promotion,
    asOf: Date.now(),
  };
}
