// ============================================================
// server/ai/atrExpansion.js — v21.45.0 [IMPROVEMENT C: VOL-REGIME ADAPTIVE TARGETS]
// ------------------------------------------------------------
// The ABR/targets today scale on a coarse vol-class (LOW/NORMAL/HIGH/
// EXTREME). This adds a FINER, per-symbol trigger: an ATR-expansion
// detector. When ATR suddenly jumps to ~2x its own recent baseline
// (earnings, a news spike, a genuine volatility regime change), a
// static SL/target gets wicked out and the profit is nuked. Here the
// stop AND the targets widen by the same expansion factor so the
// trade breathes with the volatility instead of dying on it.
//
// DESIGN (risk-neutral, fail-open):
//   • baseline = median ATR over the lookback window (robust to a
//     single spike); current = the latest ATR.
//   • expansion = current / baseline, clamped to [1, maxExpansion].
//   • expansion < triggerRatio (default 2.0) → factor 1.0 (NO change —
//     a normal day must not widen anything).
//   • SL widen = factor; T1/T2 widen = factor (same factor keeps the R
//     ratio structure — the stop and the targets stay proportionally
//     placed, only the whole geometry scales up with volatility).
//   • Missing/thin candles or baseline 0 → factor 1.0, available:false
//     (never a fabricated expansion).
//
// PURE — no IO. Candles come from the same feed the planner already
// loads (no new data source).
// ============================================================

export const ATR_EXPANSION_DEFAULTS = Object.freeze({
  mode: 'shadow',
  atrPeriod: 14,
  baselineLookback: 60,   // how many ATR samples to median over
  minBaseline: 8,         // fewer ATR samples → honest "insufficient"
  triggerRatio: 2.0,      // current ATR must be ≥ 2× baseline to fire
  maxExpansion: 3.0,      // hard cap — a 10× ATR spike must not triple-then-triple
  minExpansion: 1.0,
});

function _num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

function _median(sorted) {
  if (!sorted.length) return null;
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/** Mode resolver (off | shadow | enforce) — env ATR_EXPANSION wins. */
export function atrExpansionMode(raw, fallback = 'shadow') {
  const v = String(raw ?? process.env.ATR_EXPANSION ?? 'shadow').trim().toLowerCase();
  if (['enforce', 'on', '1', 'true'].includes(v)) return 'enforce';
  if (['off', '0', 'false', 'disabled'].includes(v)) return 'off';
  if (['shadow', 'observe', 'dry-run'].includes(v)) return 'shadow';
  return fallback;
}

export const ATR_EXPANSION_DEFAULTS2 = ATR_EXPANSION_DEFAULTS; // (alias, no-op)

// Returns an array of ATR values (oldest-first), nulls dropped.
function _atrSeries(candles, period = 14) {
  const out = [];
  const n = candles.length;
  if (n < period + 1) return out;
  let trSum = 0;
  let seeded = false;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const hi = _num(c?.high), lo = _num(c?.low), cl = _num(c?.close);
    const pc = i > 0 ? _num(candles[i - 1]?.close) : null;
    const tr = (hi != null && lo != null)
      ? (pc != null ? Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc)) : hi - lo)
      : null;
    if (tr == null || !(tr >= 0)) { trSum = 0; seeded = false; out.push(null); continue; }
    if (!seeded) {
      trSum += tr;
      if (i - (period - 1) === 0) { /* seed window just filled */ }
      if (i >= period - 1) { trSum = trSum; } // accumulate
    } else {
      trSum = trSum - (trSum / period) + tr; // Wilder smoothing
    }
    if (i >= period - 1) {
      out.push(trSum / period);
      seeded = true;
    } else {
      out.push(null);
    }
  }
  return out;
}

/**
 * Detect ATR expansion + return the widen factor.
 * candles: closed candles, oldest-first (the same shape tradePlanner reads).
 * @returns {{available:boolean, factor:number, atrNow:number|null,
 *            atrBaseline:number|null, expansion:number|null,
 *            fired:boolean, reason:string}}
 */
export function atrExpansionFactor({
  candles = null,
  atrPeriod = ATR_EXPANSION_DEFAULTS.atrPeriod,
  baselineLookback = ATR_EXPANSION_DEFAULTS.baselineLookback,
  minBaseline = ATR_EXPANSION_DEFAULTS.minBaseline,
  triggerRatio = ATR_EXPANSION_DEFAULTS.triggerRatio,
  maxExpansion = ATR_EXPANSION_DEFAULTS.maxExpansion,
  mode = ATR_EXPANSION_DEFAULTS.mode,
} = {}) {
  const base = { available: false, factor: 1.0, atrNow: null, atrBaseline: null, expansion: null, fired: false, reason: '' };
  const bars = (Array.isArray(candles) ? candles : []).filter((c) => c && _num(c?.close) > 0);
  if (bars.length < minBaseline + atrPeriod + 1) {
    return { ...base, reason: `insufficient candles (n=${bars.length}) — factor 1.0 (no change)` };
  }
  const series = _atrSeries(bars, atrPeriod).filter((v) => v != null && v > 0);
  if (series.length < minBaseline) {
    return { ...base, reason: `insufficient ATR samples (${series.length} < ${minBaseline}) — factor 1.0` };
  }
  // baseline = median over the lookback EXCLUDING the most recent sample
  // (so the current spike is not averaged into its own baseline); the
  // current sample is the last value.
  const cur = series[series.length - 1];
  const baseWindow = series.slice(-baselineLookback, -1);
  const baselineSamples = baseWindow.length >= minBaseline ? baseWindow : series.slice(0, -1);
  const baseline = _median(baselineSamples.slice().sort((a, b) => a - b));
  const atrNow = cur;
  const atrBaseline = baseline;
  base.atrNow = atrNow; base.atrBaseline = baseline;
  if (!(baseline > 0)) return { ...base, reason: 'baseline ATR 0/invalid — factor 1.0 (fail-open)' };
  const expansion = cur / baseline;
  base.expansion = +expansion.toFixed(3);
  const fired = expansion >= triggerRatio;
  base.fired = fired;
  if (!fired) {
    return { ...base, available: true, factor: 1.0, reason: `ATR ${(expansion).toFixed(2)}× baseline (<${triggerRatio}×) — no widening` };
  }
  const factor = +Math.min(maxExpansion, Math.max(1, expansion)).toFixed(3);
  return { ...base, available: true, factor, reason: `ATR-expanded: current ${atrNow.toFixed(4)} = ${expansion.toFixed(2)}× baseline ${baseline.toFixed(4)} → SL/T1/T2 ×${factor}` };
}

/** Apply the widen factor to a plan's { stopLoss, t1, t2 } around entry.
 *  Pure geometry — the factor scales the RISK DISTANCE from entry on both
 *  the stop side and the target side, keeping SL/entry/T1/T2 polarity intact.
 *  Returns { sl, t1, t2 } (price, or null when a level is missing) + the
 *  original values for shadow reporting. */
export function applyAtExpansionToPlan(plan = {}, factor = 1.0) {
  const f = Number(factor) > 1 ? Number(factor) : 1;
  if (f <= 1) return { applied: false, factor: 1, reason: 'no expansion (factor 1.0)', sl: plan.stopLoss ?? null, t1: plan.t1 ?? null, t2: plan.t2 ?? null, original: { sl: plan.stopLoss ?? null, t1: plan.t1 ?? null, t2: plan.t2 ?? null } };
  const entry = _num(plan.entry);
  const sl = _num(plan.stopLoss);
  const t1 = _num(plan.t1);
  const t2 = _num(plan.t2);
  const side = plan.side === 'SHORT' ? 'SHORT' : 'LONG';
  const widen = (dist) => dist * f;
  const ns = sl != null && entry != null ? (side === 'LONG' ? entry - widen(Math.abs(entry - sl)) : entry + widen(Math.abs(sl - entry))) : sl;
  const nt1 = t1 != null && entry != null ? (side === 'LONG' ? entry + widen(Math.abs(t1 - entry)) : entry - widen(Math.abs(entry - t1))) : t1;
  const nt2 = t2 != null && entry != null ? (side === 'LONG' ? entry + widen(Math.abs(t2 - entry)) : entry - widen(Math.abs(entry - t2))) : t2;
  return {
    applied: true, factor: f,
    original: { sl, t1, t2 },
    sl: ns, t1: nt1, t2: nt2,
    reason: `ATR-expansion applied ×${f} to SL/T1/T2 (risk-geometry scaled with volatility)`,
  };
}
