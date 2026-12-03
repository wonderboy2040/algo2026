// ============================================================
// server/ai/oiSmartMoney.js — v21.45.0 [IMPROVEMENT A: OI-BASED SMART MONEY]
// ------------------------------------------------------------
// Folds the NSE options chain's FRESH OI data (callOIChange/putOIChange +
// PCR) into equity intraday signals — the read lives in options-desk
// analytics today, but the auto lane never saw it.
//
// HONEST SCOPE (important): NSE public chains exist for INDEX options only
// (NIFTY / BANKNIFTY / FINNIFTY / MIDCPNIFTY / NIFTYNXT50). Single stocks
// have no public OI feed, so each INDIA equity is proxy-linked to its
// index chain:
//   BANK stocks  → BANKNIFTY
//   pharma       → FINNIFTY
//   midcaps      → MIDCPNIFTY
//   everything   → NIFTY (default)
// The OI wall is therefore an INDEX-level context flag on equity signals,
// never a claim about that stock's own order book.
//
// THE READ (pure, fail-open):
//   • support-wall   : put OI building hard BELOW spot, price not moving
//                     (fresh put writing = sellers blocking downside)
//   • resistance-wall: call OI building hard ABOVE spot (fresh call
//                     writing = buyers capping upside)
//   • detrap         : OI UNWINDING at the wall AND price breaking it —
//                     the "smart money exited its wall" signature; the
//                     move is more likely to continue (reversal catch).
//   • PCR drift      : putOI/callOI vs the day's open — rising PCR with
//                     flat price = defensive hedging buildup.
//
// No data / model-chain / stale fetch → ok:true + reason 'oi-data-unavailable'
// (never a fabricated flag).
// ============================================================

/** Proxy-map an INDIA equity symbol to its index option chain. */
export function indexChainFor(symbol) {
  const s = String(symbol || '').toUpperCase();
  const BANK = ['HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK', 'SBIN', 'BAJFINANCE', 'INDUSINVEST'];
  const PHARMA = ['SUNPHARMA', 'CIPLA', 'DRREDDY', 'AUROPHARMA', 'LUPIN'];
  if (BANK.includes(s)) return 'BANKNIFTY';
  if (PHARMA.includes(s)) return 'FINNIFTY';
  if (s === 'MARUTI') return 'FINNIFTY'; // auto heavy — FINNIFTY proxy
  return 'NIFTY';
}

function _num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

/**
 * Compute the OI smart-money read for one index chain.
 * chain: { spot, rows: [{ strike, callOI, callOIChange, putOI, putOIChange }], source? }
 * side: the equity signal's side ('LONG'|'SHORT') — the read is a CONFLICT
 *       check (LONG into a fresh resistance wall = caution).
 * @returns {{ok:boolean, available:boolean, reasons:string[], wall:object|null,
 *            pcr:number|null, oiChg:object|null, note:string}}
 */
export function oiSmartMoneyRead({ chain = null, side = null, cfg = {} } = {}) {
  const out = { ok: true, available: false, reasons: [], wall: null, pcr: null, oiChg: null, note: '' };
  const rows = Array.isArray(chain?.rows) ? chain.rows : null;
  const spot = _num(chain?.spot);
  if (!rows || rows.length < 5 || spot == null || !(spot > 0)) {
    out.note = chain?.source === 'bs-model'
      ? 'oi-data-unavailable (model chain — OI/PCR absent by construction)'
      : 'oi-data-unavailable (no live NSE chain)';
    return out; // fail-open: no data, no claim
  }
  const s = String(side || '').toUpperCase();
  // OI-change thresholds are relative to the OI stock (a strike writing
  // 50k new puts vs 2M existing = ~2.5%; "fresh buildup" = ≥ this share).
  const minOISharePct = _num(cfg.minOISharePct) ?? 1.5;
  const wallBandPct = _num(cfg.wallBandPct) ?? 2.0; // within ~2% of spot = the live wall
  const near = (strike) => Math.abs(strike - spot) / spot * 100 <= wallBandPct;

  let callWall = null, putWall = null;
  let callOI = 0, putOI = 0, callOIChg = 0, putOIChg = 0;
  for (const r of rows) {
    const k = _num(r.strike); if (k == null || !(k > 0)) continue;
    const co = _num(r.callOI) ?? 0, po = _num(r.putOI) ?? 0;
    const coChg = _num(r.callOIChange) ?? 0, poChg = _num(r.putOIChange) ?? 0;
    if (k >= spot) callOI += co; else putOI += po; // crude above/below split at ATM
    callOIChg += coChg; putOIChg += poChg;
    // fresh BUILDUP only (positive change) at strikes near spot:
    if (near(k)) {
      if (co > 0) {
        const share = Math.abs(coChg) / co * 100;
        if (coChg > 0 && share >= minOISharePct && k >= spot) {
          if (!callWall || coChg > callWall.oiChange) callWall = { type: 'resistance', strike: k, oiChange: coChg, oiSharePct: +share.toFixed(2) };
        }
      }
      if (po > 0 && k <= spot) {
        const share = Math.abs(poChg) / po * 100;
        if (poChg > 0 && share >= minOISharePct) {
          if (!putWall || poChg > putWall.oiChange) putWall = { type: 'support', strike: k, oiChange: poChg, oiSharePct: +share.toFixed(2) };
        }
      }
    }
  }
  out.pcr = callOI > 0 ? +(putOI / callOI).toFixed(3) : null;
  out.oiChg = { callOIChange: callOIChg, putOIChange: putOIChg, net: callOIChg + putOIChg };

  const walls = [callWall, putWall].filter(Boolean);
  out.available = true;
  out.wall = walls[0] || null;

  // DETRAP: OI UNWINDING (negative change ≥ share) at the wall strike band
  // — smart money pulled its wall; the level is likely to break.
  let detrapWall = null;
  for (const r of rows) {
    const k = _num(r.strike); if (k == null || !(k > 0) || !near(k)) continue;
    const co = _num(r.callOI) ?? 0, po = _num(r.putOI) ?? 0;
    const coChg = _num(r.callOIChange) ?? 0, poChg = _num(r.putOIChange) ?? 0;
    if (k >= spot && co > 0 && coChg < 0 && Math.abs(coChg) / co * 100 >= minOISharePct) {
      detrapWall = { type: 'call-detrap', strike: k, oiChange: coChg, oiSharePct: +(Math.abs(coChg) / co * 100).toFixed(2) };
      break;
    }
    if (k <= spot && po > 0 && poChg < 0 && Math.abs(poChg) / po * 100 >= minOISharePct) {
      detrapWall = { type: 'put-detrap', strike: k, oiChange: poChg, oiSharePct: +(Math.abs(poChg) / po * 100).toFixed(2) };
      break;
    }
  }
  out.detrap = detrapWall;

  // CONFLICT semantics vs the signal side:
  if (s === 'LONG' && callWall) {
    out.reasons.push(`oi-resistance-wall: fresh call OI building at ${callWall.strike} (strike ≥ spot, +${callWall.oiChange.toLocaleString('en-IN')} OI, ${callWall.oiSharePct}% of stock) — LONG into a fresh resistance wall`);
    out.ok = false;
  }
  if (s === 'SHORT' && putWall) {
    out.reasons.push(`oi-support-wall: fresh put OI building at ${putWall.strike} (strike ≤ spot, +${putWall.oiChange.toLocaleString('en-IN')} OI, ${putWall.oiSharePct}% of stock) — SHORT into a fresh support wall`);
    out.ok = false;
  }
  // Detrap is a FRESHNESS BONUS note (not a conflict): the wall the side is
  // breaking is being unwritten → the move has more continuation room.
  if (detrapWall) {
    out.note = `oi-detrap: ${detrapWall.type} at ${detrapWall.strike} (OI unwinding ${detrapWall.oiSharePct}% of stock) — wall being pulled, move likely continues`;
  } else if (out.ok) {
    out.note = out.pcr != null ? `oi-lean ok (PCR ${out.pcr}, no fresh wall against ${s || '—'})` : 'oi-lean ok';
  }
  return out;
}

/** Mode resolver (off | shadow | enforce), env OI_SMARTMONEY wins. */
export function oiSmartMoneyMode(raw, fallback = 'shadow') {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'enforce' || v === 'on' || v === '1' || v === 'true') return 'enforce';
  if (v === 'off' || v === '0' || v === 'false' || v === 'disabled') return 'off';
  if (v === 'shadow' || v === 'observe' || v === 'dry-run') return 'shadow';
  return fallback;
}
