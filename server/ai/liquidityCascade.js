// ============================================================
// server/ai/liquidityCascade.js — v21.44.3 [IMPROVEMENT B + D]
// ------------------------------------------------------------
// Two measured failure modes of the auto lane, as two PURE gates:
//
//   B — LIQUIDITY CASCADE: "the 15m trigger fired but the 1m impulse
//      never came." A breakout that prints thin volume and fights the
//      short-term structure is the hollow-breakout family: the board
//      scores it strong, price drifts, the wave reverts. This gate
//      cross-checks the trigger bar's volume impulse against the
//      structure level the trade needs to respect.
//
//   D — CROSS-DESK CORRELATED EXPOSURE: "three desks, one bet." The
//      auto book can hold a LONG crypto major + LONG India index +
//      LONG XAU at once — in a global risk-off they all bleed in the
//      same minute. This gate counts same-bias open trades across
//      desks and flags the correlated stack.
//
// Both are SHADOW-default and fail-open (missing data = no claim, no
// block) — they join the v21.44.0 entry-quality consensus as
// measure-only votes; the operator promotes them with
// LIQUIDITY_CASCADE / CROSS_DESK_CORR env flips (FLAG-HISTORY).
// ============================================================

export const LIQUIDITY_CASCADE_DEFAULTS = Object.freeze({
  mode: 'shadow',
  // B: the trigger bar's volume vs its 15m average (board trigger.volRatio).
  minVolRatio: 1.5,      // ≥ this = healthy impulse
  thinVolRatio: 0.75,    // < this = hollow-breakout flag
  structLookback: 8,     // 15m closed bars used to measure the swing level
  // D: how many open same-bias auto trades are tolerated before the
  // correlated-exposure flag fires (3 same-direction bets = the stack).
  maxSameBias: 2,
});

const _num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const _side = (v) => {
  const s = String(v ?? '').trim().toUpperCase();
  if (s === 'LONG' || s === 'BUY') return 'LONG';
  if (s === 'SHORT' || s === 'SELL') return 'SHORT';
  return null;
};

/**
 * Swing levels from recent closed 15m candles (oldest-first array).
 * Returns { hi, lo, n } or null when data is missing (fail-open).
 */
export function swingLevels(candles, lookback = LIQUIDITY_CASCADE_DEFAULTS.structLookback) {
  const bars = (Array.isArray(candles) ? candles : [])
    .filter((c) => c && Number(c?.close) > 0)
    .slice(-Math.max(1, Number(lookback) || 1));
  if (bars.length < 2) return null;
  const hi = Math.max(...bars.map((c) => Number(c.high) || 0));
  const lo = Math.min(...bars.map((c) => Number(c.low) || Infinity));
  if (!(hi > 0) || !(lo > 0)) return null;
  return { hi, lo, n: bars.length };
}

/**
 * B — LIQUIDITY CASCADE. Cross-checks the board trigger's volume impulse
 * against the 15m structure the side needs to respect.
 *
 *   • thin-impulse   : trigger volume < thinVolRatio× the 15m average —
 *                      the breakout has no hands behind it.
 *   • structure-broken: live price is beyond the swing level the side
 *                      must hold (LONG below the swing low / SHORT above
 *                      the swing high) — the impulse is fighting structure.
 *   • context-exhausted: the board's own HTF context flagged the trend
 *                        as exhausted.
 *
 * Fail-open: every check needs a real number; missing → no reason.
 * `ok=false` only on hard evidence of the hollow-breakout family.
 */
export function evaluateLiquidityCascade({
  side = null, row = {}, structCandles = null, livePrice = null, overrides = {},
} = {}) {
  const cfg = { ...LIQUIDITY_CASCADE_DEFAULTS, ...overrides };
  const s = _side(side ?? row?.side);
  const reasons = [];
  const metrics = { volRatio: null, impulseWeak: false, swingHi: null, swingLo: null, livePrice: _num(livePrice) ?? null };

  const volRatio = _num(row?.trigger?.volRatio);
  metrics.volRatio = volRatio;
  if (volRatio != null) {
    if (volRatio < cfg.thinVolRatio) {
      reasons.push(`thin-impulse: trigger volume ${volRatio.toFixed(2)}x of the 15m avg (<${cfg.thinVolRatio}x) — hollow-breakout risk`);
    } else if (volRatio < cfg.minVolRatio) {
      metrics.impulseWeak = true; // informational: weak but not hollow
    }
  }

  const lv = _num(livePrice) ?? (Number(row?.ltp) > 0 ? Number(row.ltp) : null);
  const sw = swingLevels(structCandles, cfg.structLookback);
  if (sw && lv != null && lv > 0) {
    metrics.swingHi = sw.hi; metrics.swingLo = sw.lo;
    if (s === 'LONG' && lv < sw.lo) {
      reasons.push(`structure-broken: live ${lv} below ${cfg.structLookback}×15m swing low ${sw.lo} — impulse fighting structure`);
    } else if (s === 'SHORT' && lv > sw.hi) {
      reasons.push(`structure-broken: live ${lv} above ${cfg.structLookback}×15m swing high ${sw.hi} — impulse fighting structure`);
    }
  }

  if (row?.context?.exhausted === true) reasons.push('context-exhausted: HTF context flagged the trend exhausted');

  return { ok: reasons.length === 0, reasons, metrics, thresholds: { ...cfg }, side: s };
}

/**
 * D — CROSS-DESK CORRELATED EXPOSURE. Counts how many open auto trades
 * already run the SAME net direction across desks; the candidate
 * would be the (n+1)-th same-bias bet — in a global risk-off that is
 * one correlated position, not several independent ones.
 *
 * Fail-open: no side or an empty book → ok. The count is returned
 * either way (visibility); the flag fires only at ≥ maxSameBias.
 */
export function correlatedExposureGate({
  openTrades = [], candidate = {}, maxSameBias = null,
} = {}) {
  const cap = Number(maxSameBias) > 0 ? Number(maxSameBias) : LIQUIDITY_CASCADE_DEFAULTS.maxSameBias;
  const side = _side(candidate?.side);
  if (!side) return { ok: true, reasons: [], side: null, sameBias: 0, maxSameBias: cap };
  const sameBias = (Array.isArray(openTrades) ? openTrades : [])
    .filter((t) => t && _side(t?.side) === side).length;
  const reasons = [];
  if (sameBias >= cap) {
    reasons.push(`correlated-exposure: ${sameBias} open trades already ${side} across desks — candidate is the ${sameBias + 1}-th same-direction bet (risk-on/off correlation)`);
  }
  return { ok: reasons.length === 0, reasons, side, sameBias, maxSameBias: cap };
}
