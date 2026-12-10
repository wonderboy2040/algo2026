// ============================================================
// server/ai/entryAnchor.js — v21.48 Entry-LIVE-PRICING Guard (F1)
// ------------------------------------------------------------
// Purpose: prevent instant SL hits from stale signal prices.
// Logic: quote must be within 15% adverse risk OR entry rejected.
// All SL/T1/SL shifts preserved proportionally from live quote.
// Exported functions:
//   entryWithLiveGuard({side, planEntry, planSl, planT1, planT2, liveQuote, atr})
//   -> {ok, entry, sl, t1, t2, metrics: {adverseRatio, chaseRatio, atrMult}}
// ============================================================

const PRE_ENTRY_MAX_ADVERSE_RISK_RATIO = 0.15; // 15% of 1R
const PRE_ENTRY_MAX_CHASE_RISK_RATIO  = 0.10;  // 10% of 1R
const ATR_MULT_MIN = 0.75;
const ATR_MULT_MAX = 2.20;

/**
 * Round a price to the crypto-ladder (4dp for INJ/WLD/etc).
 */
const pRoundLadder = (p) => {
  if (!Number.isFinite(p)) return null;
  const m = Math.pow(10, Math.floor(Math.abs(Math.log10(p)) - 3));
  return Math.round(p * m) / m;
};

/**
 * entryWithLiveGuard
 * @param {object} p
 *   side           'LONG' | 'SHORT'
 *   planEntry      signal/bar planned entry
 *   planSl, planT1, planT2  planned prices
 *   liveQuote      live mid-price (or last)
 *   atr            ATR(14) for context
 * @returns {object} {ok, entry, sl, t1, t2, metrics, reason}
 */
export function entryWithLiveGuard(p) {
  const { side, planEntry, planSl, planT1, planT2, liveQuote, atr } = p;
  if (!side || !planEntry || !planSl || !planT1 || !planT2 || liveQuote === undefined || !atr) {
    return { ok: false, reason: 'MISSING_INPUT' };
  }

  const risk = Math.abs(planEntry - planSl);
  if (risk === 0) return { ok: false, reason: 'ZERO_RISK' };

  // adverse ratio: how far live quote is past the planned entry
  const adverse = side === 'LONG' ? planEntry - liveQuote : liveQuote - planEntry;
  const adverseRatio = adverse / risk;

  // chase ratio: how far live quote chased past entry
  const chase = side === 'LONG' ? liveQuote - planEntry : planEntry - liveQuote;
  const chaseRatio = chase / risk;

  // ATR multiple validation
  const atrMult = risk / atr;

  // Gate 1: adverse too high (entry already past stop)
  if (adverseRatio >= PRE_ENTRY_MAX_ADVERSE_RISK_RATIO) {
    return { ok: false, reason: 'adverse_beyond_limit', metrics: { adverseRatio, chaseRatio, atrMult } };
  }

  // Gate 2: excessive chase
  if (chaseRatio > PRE_ENTRY_MAX_CHASE_RISK_RATIO) {
    return { ok: false, reason: 'excessive_chase', metrics: { adverseRatio, chaseRatio, atrMult } };
  }

  // Gate 3: ATR out of band
  if (atrMult < ATR_MULT_MIN || atrMult > ATR_MULT_MAX) {
    return { ok: false, reason: 'atr_out_of_band', metrics: { adverseRatio, chaseRatio, atrMult } };
  }

  // All gates passed — shift SL/T1/T2 from live quote
  const offset = liveQuote - planEntry;
  const entry = pRoundLadder(liveQuote);
  const sl = side === 'LONG' ? pRoundLadder(liveQuote - risk) : pRoundLadder(liveQuote + risk);
  const t1 = side === 'LONG' ? pRoundLadder(liveQuote + (planT1 - planEntry)) : pRoundLadder(liveQuote - (planEntry - planT1));
  const t2 = side === 'LONG' ? pRoundLadder(liveQuote + (planT2 - planEntry)) : pRoundLadder(liveQuote - (planEntry - planT2));

  return {
    ok: true,
    entry,
    sl,
    t1,
    t2,
    metrics: {
      adverseRatio: Number(adverseRatio.toFixed(4)),
      chaseRatio: Number(chaseRatio.toFixed(4)),
      atrMult: Number(atrMult.toFixed(2)),
    },
    reason: null,
  };
}

// Export for CommonJS compatibility (tests)
export default entryWithLiveGuard;