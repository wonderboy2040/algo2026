// ============================================================
// server/ai/optionsFlow.js — v21.42 OPTION-CHAIN FLOW READS
// ------------------------------------------------------------
// ONE pure module for the deterministic chain-direction tally and the
// card-side confluence score. Both the signal-card builder
// (optionsDesk.js) and the market-wide scanner (optionsScan.js) import
// from here, so there is exactly ONE engine and no import cycle.
//
//   directionRead(desk)        signed conviction tally
//   chainConfluence(desk, side) how strongly the live chain confirms CE/PE
// ============================================================

const r2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** v21.43: ONE card tier ladder shared by the card builder and the
 *  FreeLLMAPI confirm layer (85 / 80 / 65 — superIntel language). */
export function optionTier(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 'WATCH';
  return n >= 85 ? 'ELITE' : n >= 80 ? 'STRONG' : n >= 65 ? 'ACTION' : 'WATCH';
}

/**
 * PURE: deterministic direction read off the desk analytics.
 * Returns { pts, direction, why } — pts is a signed conviction tally:
 *   +1 puts being written (support)   · −1 calls being written (cap)
 *   +1 PCR > 1.2 (put-heavy = support floor) · −1 PCR < 0.7 (call chase)
 *   +1 spot above max-pain · −1 below
 *   +1 spot above gamma flip (positive-gamma zone) · −1 below
 */
export function directionRead(desk) {
  const a = desk?.analytics || {};
  const pts = [];
  const oiLean = a.flow?.oiLean;
  if (typeof oiLean === 'number' && Number.isFinite(oiLean)) {
    if (oiLean <= -0.15) pts.push(['PE writing — support ban raha hai', 1]);
    else if (oiLean >= 0.15) pts.push(['CE writing — upar cap lag raha hai', -1]);
  }
  const pcr = a.pcr;
  if (typeof pcr === 'number' && Number.isFinite(pcr)) {
    if (pcr >= 1.2) pts.push(['PCR ' + r2(pcr) + ' — put-heavy book (support floor)', 1]);
    else if (pcr <= 0.7) pts.push(['PCR ' + r2(pcr) + ' — call-heavy book (top pressure)', -1]);
  }
  if (typeof a.maxPain === 'number' && desk?.spot > 0 && a.maxPain > 0) {
    const off = (desk.spot - a.maxPain) / a.maxPain;
    if (off >= 0.005) pts.push(['spot max-pain ke upar — writers ko upar khinchne ka motive', 1]);
    else if (off <= -0.005) pts.push(['spot max-pain ke neeche — writers ko neeche khinchne ka motive', -1]);
  }
  const flip = a.gex?.gammaFlip;
  if (typeof flip === 'number' && desk?.spot > 0 && flip > 0) {
    const off = (desk.spot - flip) / flip;
    if (off >= 0.002) pts.push(['positive-GEX zone (gamma flip ke upar) — dealers move damp karte hain', 1]);
    else if (off <= -0.002) pts.push(['negative-GEX zone (gamma flip ke neeche) — move accelerate ho sakta hai', -1]);
  }
  const total = pts.reduce((s, [, v]) => s + v, 0);
  const direction = total >= 2 ? 'BULLISH' : total <= -2 ? 'BEARISH' : 'NEUTRAL';
  return { pts: total, direction, why: pts.map(([w]) => w) };
}

// ============================================================
// v21.46.2 [INDIA-WIN-RATE ENGINE] — per-strategy high-win-rate
// scoring for NSE/BSE weekly-expiry context. Pure, deterministic,
// ADDITIVE quality: it reads the desk analytics we ALREADY have
// (PCR band · IV-percentile band · GEX pin/flip regime · premium-
// selling delta band) and blends them with the strategy's own
// probability-of-profit (POP) into a 0-100 "win-rate" per strategy.
//
// HONESTY FIRST: every input that is missing degrades to "no-data"
// — the score is computed ONLY over the factors that actually have a
// value (weights re-normalized), and if the desk carries no usable
// chain data at all the whole thing returns dataStatus 'no-data'
// with a null score. Nothing is fabricated. Model-chain desks (no
// real OI → no PCR/GEX) simply compute over fewer factors, never a
// fake full one.
// ============================================================

// HONEST numeric guard: Number(null)===0 would let a MISSING field masquerade
// as a valid 0 (fabrication). null/undefined → null (no-data) explicitly.
const num = (v) => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** v21.46.2: PCR (put/call OI ratio) regime band. Higher = more put
 *  writing = a support floor (mean-reversion friendly for harvesting). */
export function pcrBand(pcr) {
  const n = num(pcr);
  if (n == null || n <= 0) return { pcr: null, band: 'no-data', favorable: null };
  if (n >= 1.7) return { pcr: r2(n), band: 'stretched-put', favorable: true };
  if (n >= 1.3) return { pcr: r2(n), band: 'put-heavy', favorable: true };
  if (n >= 0.7) return { pcr: r2(n), band: 'neutral', favorable: false };
  if (n >= 0.5) return { pcr: r2(n), band: 'call-lean', favorable: false };
  return { pcr: r2(n), band: 'stretched-call', favorable: true };
}

/** v21.46.2: IV-percentile band — which side of the vol range we are in. */
export function ivPercentileBand(ivPct) {
  const n = num(ivPct);
  if (n == null) return { ivPct: null, band: 'no-data' };
  if (n >= 80) return { ivPct: n, band: 'very-high' };
  if (n >= 60) return { ivPct: n, band: 'high' };
  if (n >= 40) return { ivPct: n, band: 'mid' };
  if (n >= 20) return { ivPct: n, band: 'low' };
  return { ivPct: n, band: 'very-low' };
}

/** GEX pin-zone quality for the spot. Positive-GEX regimes dampen
 *  moves (good for premium sellers); negative-GEX accelerate (good for
 *  long-gamma / breakout). */
export function gexPinQuality(desk) {
  const gex = desk?.analytics?.gex;
  const spot = desk?.spot;
  if (!gex || !(spot > 0)) return { regime: null, pinned: null };
  const regime = (gex.totalNetGex ?? 0) > 0 ? 'positive' : 'negative';
  let pinned = null;
  if (gex.putWall != null && gex.callWall != null && gex.putWall < gex.callWall) {
    pinned = spot >= gex.putWall && spot <= gex.callWall;
  }
  return { regime, pinned };
}

/** v21.46.2: the premium-selling delta sweet-spot (short legs ~0.15-0.30). */
export function deltaBandQuality(shortCallDelta, shortPutDelta) {
  const vals = [shortCallDelta, shortPutDelta].filter(v => Number.isFinite(Number(v)) && Number(v) > 0);
  if (vals.length === 0) return null;
  const avg = vals.reduce((a, b) => a + Number(b), 0) / vals.length;
  // 100 inside the 0.15-0.30 band, tapering off as it drifts toward ATM (0.5) or 0.
  let q;
  if (avg >= 0.15 && avg <= 0.30) q = 100;
  else if (avg > 0.30) q = Math.max(0, 100 - ((avg - 0.30) / 0.20) * 100); // 0.30→100, 0.50→0
  else q = Math.max(0, 100 - ((0.15 - avg) / 0.15) * 100);              // 0.15→100, 0.00→0
  return { delta: r2(avg), quality: Math.round(q) };
}

/**
 * v21.46.2: desk-level WIN-FACTORS (PCR / IV-percentile / GEX-pin) — the
 * context a UI needs to explain a strategy's win-rate. Pure + honest:
 * each absent input → its factor is null (never fabricated).
 */
export function strategyWinRateFactors(desk) {
  const a = desk?.analytics;
  const pcr = pcrBand(a?.pcr);
  const ivb = ivPercentileBand(a?.ivPercentile);
  const pin = gexPinQuality(desk);
  return {
    pcrBand: pcr.pcr != null ? pcr.band : null,
    pcr: pcr.pcr,
    ivBand: ivb.ivPct != null ? ivb.band : null,
    ivPercentile: ivb.ivPct,
    gexRegime: pin.regime,
    gexPinned: pin.pinned,
    liveChain: desk?.source === 'nse' || desk?.source === 'bse',
    // honest null-checks: a model chain's pcr/ivPercentile are null (no OI)
    // → chainData false, never a fabricated factor.
    chainData: Boolean(a && (num(a.pcr) != null || num(a.ivPercentile) != null || a.gex)),
  };
}

/**
 * v21.46.2: COMPOSITE WIN-RATE SCORE for one strategy (0-100, or null
 * on no-data). `kind` is 'credit' | 'condor' | 'long-gamma' |
 * 'directional'. Weights:
 *   40% base POP + 20% GEX pin + 15% PCR + 15% IV-band + 10% delta-band
 * Missing factors are re-normalized OUT of the total (honest), and a
 * fully data-free desk returns dataStatus 'no-data', score null.
 * `shortLegDeltas` (premium-selling legs, for credit/condor) feeds the
 * delta-band factor; debit/directional strategies skip it.
 */
export function strategyWinRate(desk, kind = 'credit', basePop, shortLegDeltas) {
  const a = desk?.analytics;
  // no desk context at all (no analytics object, no rows) → nothing honest to
  // score. A model chain DOES carry an analytics object (its factors are just
  // null) and a real POP anchor, so it computes an honest PARTIAL score over
  // the factors that exist — never a fake full one.
  const hasContext = a != null || (desk?.rows && desk.rows.length > 0);
  const base = num(basePop);
  if (!hasContext || base == null) {
    return { score: null, dataStatus: 'no-data', kind, missing: ['desk-chain-data', 'pop'] };
  }
  const credit = kind === 'credit' || kind === 'condor';
  const w = { base: 40, gex: 20, pcr: 15, iv: 15, delta: 10 };
  const parts = []; // [weight, value0to100]
  const missing = [];

  parts.push([w.base, Math.max(0, Math.min(100, base))]); // POP anchors the score

  // GEX pin regime
  const pin = gexPinQuality(desk);
  if (pin.regime != null) {
    let gv = 50;
    if (credit) {
      if (pin.regime === 'positive') gv = pin.pinned ? 100 : 70;
      else gv = 20; // negative-GEX accelerates moves — bad for harvesters
    } else {
      gv = pin.regime === 'negative' ? 100 : (kind === 'long-gamma' ? 30 : 50);
    }
    parts.push([w.gex, gv]);
  } else missing.push('gex');

  // PCR band
  const pcr = pcrBand(a?.pcr);
  if (pcr.pcr != null) {
    let pv = 50;
    if (credit) pv = pcr.favorable ? (pcr.band === 'stretched-put' ? 85 : 100) : pcr.band === 'neutral' ? 60 : 40;
    else pv = pcr.band === 'neutral' ? 70 : 50; // long-gamma / directional: neutral book fine
    parts.push([w.pcr, pv]);
  } else missing.push('pcr');

  // IV-percentile band
  const ivb = ivPercentileBand(a?.ivPercentile);
  if (ivb.ivPct != null) {
    let ivv = 50;
    if (credit) {
      ivv = ivb.band === 'very-high' ? 100 : ivb.band === 'high' ? 85 :
        ivb.band === 'mid' ? 55 : ivb.band === 'low' ? 35 : 20;
    } else {
      // long-gamma / breakout: cheap vol is what pays
      ivv = ivb.band === 'very-low' ? 100 : ivb.band === 'low' ? 80 :
        ivb.band === 'mid' ? 50 : ivb.band === 'high' ? 30 : 15;
    }
    parts.push([w.iv, ivv]);
  } else missing.push('iv-percentile');

  // Delta band (premium sellers only, when the short legs' deltas exist)
  const dQ = credit ? deltaBandQuality(...(Array.isArray(shortLegDeltas) ? shortLegDeltas : [])) : null;
  if (credit) {
    if (dQ != null) parts.push([w.delta, dQ.quality]);
    else missing.push('delta-band');
  }

  const totalW = parts.reduce((s, [wgt]) => s + wgt, 0);
  const total = parts.reduce((s, [wgt, v]) => s + wgt * v, 0);
  const score = Math.round(total / totalW);
  const dataStatus = missing.length === 0 ? 'full' : 'partial';
  return {
    score, dataStatus, kind, missing,
    pcr: pcr.band, ivBand: ivb.band, gexRegime: pin.regime,
    delta: dQ ? dQ.delta : null,
  };
}

/**
 * v21.42: how strongly the LIVE option chain confirms a CE (LONG) or
 * PE (SHORT) card. Deterministic and explainable — every point traces
 * to PCR / OI-lean / max-pain / gamma-flip. Model chains return zero
 * (no OI, no honest confluence) with a warning instead of a fake score.
 */
export function chainConfluence(desk, side) {
  const liveChain = desk?.source === 'nse' || desk?.source === 'bse';
  if (!liveChain) {
    return {
      liveChain: false, aligned: false, opposed: false, pts: 0,
      direction: 'NEUTRAL', checks: [], score: 0,
      warnings: ['model-chain: OI/PCR/GEX unavailable — no chain confluence'],
    };
  }
  if (!desk?.analytics) {
    return {
      liveChain: true, aligned: false, opposed: false, pts: 0,
      direction: 'NEUTRAL', checks: [], score: 0,
      warnings: ['chain analytics unavailable — confluence neutral'],
    };
  }
  const read = directionRead(desk);
  const want = side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0;
  const signed = read.pts * want;
  const aligned = want !== 0 && signed >= 1;
  const opposed = want !== 0 && signed <= -1;
  // Aligned conviction adds up to +10; an opposed chain subtracts 10.
  // Neutral chains neither help nor hurt — silence is not confirmation.
  const score = aligned ? Math.min(10, 3 + Math.abs(read.pts) * 2) : opposed ? -10 : 0;
  return {
    liveChain: true,
    aligned, opposed,
    pts: read.pts,
    direction: read.direction,
    checks: read.why,
    score,
    warnings: opposed ? ['chain read card ke against hai — signal strength capped'] : [],
  };
}
