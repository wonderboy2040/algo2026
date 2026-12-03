// ============================================================
// server/ai/symbolProfiles.js — v21.46.5 per-symbol ENTRY / TP QUALITY LAYER
// ------------------------------------------------------------
// ADDITIVE QUALITY ONLY — koi enforce gate, SL logic, risk cap,
// position cap ya direction-certificate change NAHI hoti. Ye module
// sirf do cheezein deta hai, dono BOUNDED + fee-aware:
//
// 1. getSymbolProfile(symbol, market) — per-asset tuning knobs for
//    ultra-fast entry scoring (ultraClean5m lane me bounded boost):
//      • XAU/XAG (METALS): tight ATR sizing (atrSlMult low), LONGER
//        suggested hold (swing-grade carry), confluence-driven boost.
//      • BTC/ETH (CRYPTO): momentum-weighted EARLY-IGNITION —
//        trend-ignition + trigger-momentum confluence se boost.
//    Boost is data-driven (measured confluence / plan flags, never a
//    constant add) and stays under the existing 85 ultraClean5m cap.
//
// 2. optimizeTpTargets(plan, profile, side) — TP1/TP2 ATR/range-aware
//    re-sizing, always ADDITIVE to the planner's levels:
//      • TP1 is the NEARER of planner t1 vs profile t1Mult·risk
//        (partial profit earlier — runner ko 40% bachi rehti hai),
//      • TP2 is the FARTHER of planner t2 vs profile t2Mult·risk
//        (runner extended — swing-grade capture on metals),
//      • FEE-AWARE hard floor: T1 kabhi feeBreakevenFloor se neeche
//        nahi jaata (round-trip fees ke upar hi profit book hota hai),
//      • SANITY: LONG → SL < entry < T1 < T2 (SHORT mirror) — agar
//        profile level invariance tod de, wahi original planner level
//        wapas aa jata hai (no-op, `applied:false`).
// ============================================================
import { defaultRoundTripFeePct, feeBreakevenFloor } from '../exec/sizing.js';

// v21.46.5 profile params — terse data-driven knobs, sab bounded:
//   t1Mult/t2Mult : target sizing in R units (1R = |entry − SL|)
//   atrSlMult     : documented preferred stop width (R) — the planner
//                   keeps its own SL; this is advisory display + the
//                   TP optimizer re-anchors t1/t2 on measured risk,
//                   isliye ye SL logic change nahi.
//   holdSuggestMin: suggested hold window (metals = swing carry)
//   scoring       : how the ultraClean5m boost is earned (bounded, ≤ +2)
const _PROFILES = {
  // XAU/XAG — low-vol swing instruments: tighter ATR multipliers + longer hold
  XAU: { class: 'METALS', t1Mult: 0.9, t2Mult: 2.4, atrSlMult: 1.1, holdSuggestMin: 240,
         scoring: { kind: 'confluence', minW8: 6, minW8Hi: 7, base: 1, strong: 2 } },
  XAG: { class: 'METALS', t1Mult: 0.85, t2Mult: 2.6, atrSlMult: 1.1, holdSuggestMin: 240,
         scoring: { kind: 'confluence', minW8: 6, minW8Hi: 7, base: 1, strong: 2 } },
  // BTC/ETH — momentum-weighted early ignition: trend-ignition + live
  // trigger momentum (volRatio / roc / body) se boost, 8-ind confluence se.
  BTC: { class: 'CRYPTO', t1Mult: 0.95, t2Mult: 2.2, atrSlMult: 1.3, holdSuggestMin: 120,
         scoring: { kind: 'momentum', minW8: 5, base: 1, strong: 2, volRatio: 1.3, rocMin: 0.05 } },
  ETH: { class: 'CRYPTO', t1Mult: 0.95, t2Mult: 2.2, atrSlMult: 1.3, holdSuggestMin: 120,
         scoring: { kind: 'momentum', minW8: 5, base: 1, strong: 2, volRatio: 1.3, rocMin: 0.05 } },
};

/** v21.46.5: resolve the entry/TP profile for a symbol+market.
 *  Returns null (no profile → zero behavior change) for every symbol
 *  that is not explicitly tuned. Pure, no I/O, no env reads. */
export function getSymbolProfile(symbol, market = null) {
  const sym = String(symbol || '').toUpperCase().trim();
  if (!sym) return null;
  const mkt = String(market || '').toUpperCase();
  const bare = sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  const p = _PROFILES[bare] || null;
  if (!p) return null;
  // Class sanity (pure data check, no I/O): BTC/ETH rows run in the
  // CRYPTO source desk or the FUTURES exec domain (CoinDCX); XAU/XAG
  // rows live in the METALS lane (remapped from CRYPTO/FUTURES desks
  // in buildDualRow). An INDIA / GLOBALFUTURES market never picks up
  // a USD-desk profile — honest no-op.
  const okMkt = !mkt
    || (p.class === 'METALS' && (mkt === 'METALS' || mkt === 'CRYPTO' || mkt === 'FUTURES'))
    || (p.class === 'CRYPTO' && (mkt === 'CRYPTO' || mkt === 'FUTURES'));
  if (!okMkt) return null;
  return Object.freeze({ ...p, scoring: Object.freeze({ ...p.scoring }), symbol: bare });
}

/** v21.46.5: bounded ultra-fast entry boost for a row that ALREADY passed
 *  the ultraClean5m rule lane (clean structure + 5+/8 institutional
 *  confluence + trigger fired + no trap/wall/reversal/chase). The boost
 *  is DATA-DRIVEN (measured 8-ind confluence / trigger momentum) and is
 *  capped so the boosted score NEVER exceeds `maxCap` (caller passes
 *  the lane's existing cap, e.g. 85) — no unbounded score inflation.
 *  Returns 0 for every profile-missing / profile-unearned case. */
export function profileEntryBoost({ profile, w8 = null, earlyIgnition = false, trigger = null, plan = null } = {}) {
  if (!profile?.scoring) return 0;
  const sc = profile.scoring;
  const w = Number(w8);
  if (!Number.isFinite(w) || w < Number(sc.minW8 ?? 5)) return 0;
  let boost = Number(sc.base) || 0;
  if (w >= Number(sc.minW8Hi ?? 7)) boost += 1;
  if (sc.kind === 'momentum') {
    const m1 = earlyIgnition || Boolean(plan?.context?.earlyIgnition);
    const m2 = Number(trigger?.volRatio ?? 0) >= Number(sc.volRatio ?? 1.3);
    const m3 = Number(trigger?.roc1 ?? 0) >= Number(sc.rocMin ?? 0.05);
    if (m1 && (m2 || m3)) boost = Math.max(boost, Number(sc.strong));
  } else if (w >= 8 && earlyIgnition) {
    boost = Math.max(boost, Number(sc.strong));
  }
  return Math.min(boost, 2); // hard bound — lane cap (85) abhi bhi final word
}

/** v21.46.5 TP1/TP2 optimizer (pure). Fee-aware + direction-safe:
 *  LONG → sl < entry < t1 < t2 (SHORT mirror), t1 never below the
 *  round-trip-fee breakeven floor. Returns `{ t1, t2, applied, notes }`
 *  — `applied:false` = planner levels untouched (no-op passthrough). */
export function optimizeTpTargets(plan, profile, side, { market = null } = {}) {
  const s = String(side || '').toUpperCase();
  const e = Number(plan?.entry) > 0 ? Number(plan.entry) : NaN;
  const sl = Number(plan?.stopLoss) > 0 ? Number(plan.stopLoss) : NaN;
  const t1o = Number(plan?.t1) > 0 ? Number(plan.t1) : NaN;
  const t2o = Number(plan?.t2) > 0 ? Number(plan.t2) : NaN;
  if (!(e > 0) || !(sl > 0) || !(t1o > 0) || !(t2o > 0) || (s !== 'LONG' && s !== 'SHORT') || !profile) {
    return { t1: Number.isFinite(t1o) ? t1o : null, t2: Number.isFinite(t2o) ? t2o : null, applied: false, notes: ['no-profile / incomplete ticket → planner levels unchanged'] };
  }
  const d = s === 'LONG' ? 1 : -1;
  // sanity: planner ladder must already be strictly ordered, else we
  // touch NOTHING (never "fix" a broken ticket silently).
  if (s === 'LONG' && !(sl < e && e < t1o && t1o <= t2o)) {
    return { t1: t1o, t2: t2o, applied: false, notes: ['ladder invariance violated → no-op'] };
  }
  if (s === 'SHORT' && !(sl > e && e > t1o && t1o >= t2o)) {
    return { t1: t1o, t2: t2o, applied: false, notes: ['ladder invariance violated → no-op'] };
  }
  const risk = Math.abs(e - sl);
  if (!(risk > 0)) return { t1: t1o, t2: t2o, applied: false, notes: ['zero risk → no-op'] };
  const feePct = defaultRoundTripFeePct(market === 'INDIA' ? 'INDIA' : 'FUTURES');
  const beFloor = feeBreakevenFloor({ entry: e, side: s, market: market === 'INDIA' ? 'INDIA' : 'FUTURES', roundTripFeePct: feePct });
  // Price-precision rounding (entry's own decimals, min 2) — no float noise
  const _dp = (() => { const i = String(e).indexOf('.'); const n = i < 0 ? 2 : String(e).length - i + 1; return Math.min(6, Math.max(2, n)); })();
  const t1c = Number(((d > 0 ? e + risk * Number(profile.t1Mult ?? 0.9) : e - risk * Number(profile.t1Mult ?? 0.9)).toFixed(_dp)));
  const t2c = Number(((d > 0 ? e + risk * Number(profile.t2Mult ?? 2.2) : e - risk * Number(profile.t2Mult ?? 2.2)).toFixed(_dp)));
  const notes = [];
  let t1n = t1o, t2n = t2o;
  // TP1 CLOSER (partial profit): only pull t1 IN when it stays fee-safe + past entry
  const t1FeeSafe = beFloor != null && (d > 0 ? t1c > beFloor : t1c < beFloor);
  if ((d > 0 && t1c < t1n - 1e-9) || (d < 0 && t1c > t1n - 1e-9)) {
    if (t1FeeSafe) { t1n = t1c; notes.push(`TP1 closer (t1Mult ${profile.t1Mult}) — partial profit, fees covered`); }
    else { notes.push('TP1 kept — profile T1 falls under fee-breakeven floor (fee-aware)'); }
  }
  // TP2 FARTHER (runner): only push t2 OUT (never pull it in).
  if ((d > 0 && t2c > t2n + 1e-9) || (d < 0 && t2c < t2n - 1e-9)) {
    t2n = t2c; notes.push(`TP2 extended (t2Mult ${profile.t2Mult}) — swing-grade runner`);
  }
  // final fee + ordering sanity (belt: t2 must stay on the far side of t1)
  const valid = s === 'LONG'
    ? (sl < e && e < t1n && t1n <= t2n && (beFloor == null || t1n >= beFloor))
    : (sl > e && e > t1n && t1n >= t2n && (beFloor == null || t1n <= beFloor));
  if (!valid) return { t1: t1o, t2: t2o, applied: false, notes: notes.concat(['invariance/fee check failed → reverted']) };
  const changed = t1n !== t1o || t2n !== t2o;
  return { t1: t1n, t2: t2n, applied: changed, notes };
}

export const SYMBOL_PROFILES = Object.freeze({ ..._PROFILES });
