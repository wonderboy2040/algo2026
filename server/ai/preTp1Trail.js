// ============================================================
// server/ai/preTp1Trail.js — v21.31.0 PRE-TP1 NO-LOSS SMART SL TRAIL
// ------------------------------------------------------------
// USER SPEC (verbatim intent): "Auto Trade lagne par AI Agent activate ho —
// highest volatility me smartly SL trail ho; TP1 tak wait na karna pade;
// SL no loss only profit ke hisaab se aage badhe; direction/trend realtime
// live market se fetch hota rahe."
//
// WHAT THIS MODULE OWNS
//   • A deterministic, exchange-independent pre-TP1 stop proposal.
//   • Fee-breakeven + volatility buffer as the FLOOR. Once armed, the stop is
//     never allowed back below that floor by this module.
//   • Ratchet-only behaviour: a proposal can only improve the current stop
//     (higher for LONG, lower for SHORT). It never loosens risk.
//   • Volatility class (LOW/NORMAL/HIGH/EXTREME) + momentum scaling: higher
//     volatility needs more room, so arm/giveback/buffer all widen.
//   • Signed live tick trend is used ONLY to tighten (adverse trend). A
//     favourable trend never widens an already-locked stop.
//   • Never proposes a stop at/through LTP (that would be an instant fill).
//
// WHAT IT DOES NOT OWN
//   • No exchange calls, no book writes, no closing decisions.
//   • No profit guarantee. Before the arm threshold the initial SL remains the
//     protection; a leveraged futures position can still lose money.
// ============================================================

export const PRE_TP1_TRAIL_MODES = Object.freeze(['enforce', 'shadow', 'off']);

// Higher volatility = wider stop. armR is the favourable excursion required
// before the fee-protected floor is locked; givebackR is the distance kept
// behind the favourable peak; bufferR is the profit cushion above the exact
// fee-breakeven level.
// v21.46.x [WIDER PRE-TP1 TRAIL] (user: "beech beech pullback me SL hit
// hota hai, highest profit book karo"): the pre-TP1 giveback room is widened
// armR values here are now FLOORS only — the binding arm threshold is
// feeR + 0.15R (see evaluatePreTp1NoLossTrail), so the trail locks as soon
// as the peak covers round-trip fees + a small buffer, not at a fixed
// 0.30–0.65R. The 2026-12-25 INJ audit: peak 0.31R reached fee-floor but
// NORMAL armR 0.38 blocked the lock for ~5 min, then a micro-pullback
// exited at +0.21R. feeR is ~0.11R on 1.18% ATR, so arming at 0.26R
// books the fee-cover before the round-trip can give it back.
export const PRE_TP1_VOL_PROFILE = Object.freeze({
  LOW: Object.freeze({ armR: 0.22, givebackR: 0.45, bufferR: 0.06 }),
  NORMAL: Object.freeze({ armR: 0.26, givebackR: 0.55, bufferR: 0.10 }),
  HIGH: Object.freeze({ armR: 0.34, givebackR: 0.75, bufferR: 0.16 }),
  EXTREME: Object.freeze({ armR: 0.45, givebackR: 1.00, bufferR: 0.22 }),
});

const MOMENTUM_FACTOR = Object.freeze({
  SURGING: 1.10,
  STEADY: 1.00,
  FADING: 0.80,
  UNKNOWN: 1.00,
});

const STRONG_ADVERSE_TREND_PCT = -0.02;

// v21.35.5 [SUPER-TRAIL UPGRADE] — user spec: "high volatality me bhi acha
// kaam kare, high profit BOOK ho, TP1/TP2 tak." Do deterministic gears, dono
// ratchet-only contract ke andar (candidate sirf profit-side tighten hota hai,
// kabhi loose nahi):
//
// 1. PROGRESSIVE PROFIT-LOCK — theek se ek choti aasan problem: HIGH/EXTREME
//    vol me givebackR (0.60-0.80R × momentum) itna wide hota hai ki 0.70R
//    peak pe SL sirf +0.28R par reh jata — pullback me 60%+ profit wapas
//    chala jaata tha. Ab peakR ke saath stepped profit-lock floor: jaise
//    jaise peak badega, wahi peak me se itna hi % lock hota jaayega.
//    Vol/momentum adjust the STEP THRESHOLD (nahi the lock % itself):
//      • HIGH/EXTREME → threshold late (bada pullback tolerance, whipsaw se
//        safe) but lock still compounds — "smooth" high-vol behaviour.
//      • SURGING → threshold late (runner ko space), FADING → early (book).
//
// 2. ULTRA-FAST ADVERSE GEAR — tick-trend -4% (strong reversal signature in
//    a 3s fast loop window) → giveback floor 0.10R: exit ki taraf se smart,
//    profit booking ko save karta hai bina noise par trigger huye (-2% gear
//    pehle se tha, -4% ab second gear hai).

/** [minPeakR, lockPct] steps — peak >= minPeakR (after vol/momentum shift)
 *  par peak-move ka lockPct × VOL_LOCK_SCALE × vol/momentum-gated lock hota
 *  hai. Monotone: higher step = higher %.
 *  v21.54 [PROFIT-PROTECTION TRAIL — audit fix]:
 *  Evidence: peak ~0.53R booked only +0.16R and peak ~0.85R booked +0.19R
 *  because early steps locked 30–45% of peak while giveback stayed wider
 *  than the peak itself. Trail now locks REAL profit:
 *    peak ~0.5R   → ~0.25–0.30R
 *    peak ~0.8–1R → ≥0.50R
 *  Runner steps (1.5R/2.0R/3.0R → 80/85/90%) stay unchanged. */
const PROGRESSIVE_LOCK_STEPS = Object.freeze([
  Object.freeze({ minPeakR: 0.45, lockPct: 0.55 }),
  Object.freeze({ minPeakR: 0.70, lockPct: 0.67 }),
  Object.freeze({ minPeakR: 1.00, lockPct: 0.72 }),
  Object.freeze({ minPeakR: 1.50, lockPct: 0.80 }),
  Object.freeze({ minPeakR: 2.00, lockPct: 0.85 }),
  Object.freeze({ minPeakR: 3.00, lockPct: 0.90 }),
]);
// Vol class now nudges the lock only modestly — the old wide shifts/scales
// let HIGH/EXTREME-vol winners round-trip toward zero. Fee+buffer floor
// still guarantees a no-loss stop.
const LOCK_THRESHOLD_VOL_SHIFT = Object.freeze({ LOW: -0.05, NORMAL: 0, HIGH: 0.05, EXTREME: 0.12 });
/** Lock scale by vol class. Ordering invariant: same peakR →
 *  NORMAL lock > HIGH lock > EXTREME lock (strictly, for momentum STEADY). */
const LOCK_VOL_SCALE = Object.freeze({ LOW: 1.0, NORMAL: 1.0, HIGH: 0.90, EXTREME: 0.88 });
const ADVERSE_GEAR2_TICK_PCT = -0.04;    // strong reversal in 3s tick window
const ADVERSE_GEAR1_FACTOR = 0.65;       // legacy tighten factor
const ADVERSE_GEAR1_FLOOR_R = 0.15;      // legacy floor
const ADVERSE_GEAR2_FACTOR = 0.40;       // ultra-fast: tightest trail, book profit
const ADVERSE_GEAR2_FLOOR_R = 0.10;

/**
 * v21.35.5: stepped progressive profit-lock in R units.
 * Pure/deterministic: same peakR + volClass + momentumState → same lock.
 *
 * Thresholds shift: HIGH/EXTREME kick in later (wide-trail classes need the
 * peak to be clearly real before locking — fewer whipsaw stalls), LOW early.
 * Lock % scales down in HIGH/EXTREME (LOCK_VOL_SCALE) so a big runner keeps
 * most of its room — but the floor still compounds as the peak grows, which
 * is the "high vol me bhi high profit BOOK" behaviour.
 * Momentum: SURGING pushes the threshold later (give the runner space),
 * FADING earlier (book now).
 * @returns number (lock as fraction of peak move, in R units) — 0 when no
 *   step has tripped yet (below the first shifted threshold).
 */
export function progressiveProfitLockR(peakR, volClass, momentumState) {
  const vr = Number(peakR);
  if (!Number.isFinite(vr) || vr <= 0) return 0;
  const key = String(volClass || 'NORMAL').toUpperCase();
  const volShift = LOCK_THRESHOLD_VOL_SHIFT[key] ?? 0;
  const volScale = LOCK_VOL_SCALE[key] ?? 1.0;
  const momShift = String(momentumState || 'STEADY').toUpperCase() === 'SURGING' ? 0.15
    : String(momentumState || 'STEADY').toUpperCase() === 'FADING' ? -0.15 : 0;
  let lock = 0;
  for (const step of PROGRESSIVE_LOCK_STEPS) {
    const threshold = step.minPeakR + volShift + momShift;
    if (vr >= threshold) lock = Math.max(lock, step.lockPct * volScale * vr);
  }
  return lock;
}

function _num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function _mode(raw, fallback = 'shadow') {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'enforce' || v === 'on' || v === '1' || v === 'true' || v === 'active') return 'enforce';
  if (v === 'off' || v === '0' || v === 'false' || v === 'disabled' || v === 'none') return 'off';
  if (v === 'shadow' || v === 'dry-run' || v === 'dryrun' || v === 'observe') return 'shadow';
  // v21.32.0 [G10]: unknown → shadow (conservative) — bina LIVE-SMALL
  // #1–#2 proof ke SL replace/stack semantics par act nahi karte.
  return fallback === 'enforce' || fallback === 'off' ? fallback : 'shadow';
}

function _r6(v) {
  return +Number(v).toFixed(6);
}

function _round2(v) {
  return +Number(v).toFixed(2);
}

function _profile(volClass, momentumState, input = {}) {
  const key = String(volClass || 'NORMAL').toUpperCase();
  const base = PRE_TP1_VOL_PROFILE[key] || PRE_TP1_VOL_PROFILE.NORMAL;
  const factor = MOMENTUM_FACTOR[String(momentumState || 'STEADY').toUpperCase()]
    ?? MOMENTUM_FACTOR.STEADY;
  const volStepOffset = key === 'HIGH' ? 0.10 : key === 'EXTREME' ? 0.20 : key === 'NORMAL' ? 0.04 : 0;
  const minArmFloor = _num(input.minArmR, 0);
  const armFloor = minArmFloor > 0 ? (minArmFloor + volStepOffset) : 0;
  const minBufferFloor = _num(input.minBufferR, 0);
  return {
    volClass: PRE_TP1_VOL_PROFILE[key] ? key : 'NORMAL',
    momentumState: String(momentumState || 'STEADY').toUpperCase(),
    momentumFactor: factor,
    armR: _round2(Math.max(base.armR, armFloor)),
    givebackR: _round2(base.givebackR * factor),
    bufferR: _round2(Math.max(base.bufferR * factor, minBufferFloor)),
  };
}

/**
 * Pure pre-TP1 stop proposal.
 *
 * @param {object} input
 *   mode                enforce | shadow | off
 *   side                LONG | SHORT
 *   entry               entry price
 *   initialStopLoss     original protective stop (risk anchor)
 *   currentStopLoss     currently carried stop (ratchet base)
 *   peakPrice           favourable extreme since entry
 *   ltp                 live last traded price
 *   risk                |entry - initialStopLoss| (R)
 *   feeFloor            exact round-trip fee-breakeven price
 *   volClass            LOW | NORMAL | HIGH | EXTREME
 *   momentumState       SURGING | STEADY | FADING | UNKNOWN
 *   tickTrendPct        signed % trend over the live tick window (+ = with trade)
 *   tickTrendAdverse    true when the live tick trend is confirmed adverse
 *   allowMove           false = compute telemetry but never apply (stale quote)
 *
 * @returns {object} telemetry; `proposedSl` is the ratcheted candidate only
 *   when `applied` is true (enforce) — shadow reports what WOULD happen.
 */
export function evaluatePreTp1NoLossTrail(input = {}) {
  // v21.32.0 [G10]: default shadow — enforce LIVE-SMALL #1–#2 ke baad.
  const mode = _mode(input.mode, 'shadow');
  const side = String(input.side || '').toUpperCase();
  const isLong = side === 'LONG';
  const entry = _num(input.entry);
  const initialSl = _num(input.initialStopLoss);
  const currentSl = _num(input.currentStopLoss, initialSl);
  const ltp = _num(input.ltp);
  const risk = _num(input.risk, Math.abs(entry - initialSl));
  const feeFloor = _num(input.feeFloor);
  const profile = _profile(input.volClass, input.momentumState, input);
  const trendPct = input.tickTrendPct == null ? null : _num(input.tickTrendPct);
  const trendAdverse = input.tickTrendAdverse === true
    || (trendPct != null && trendPct <= STRONG_ADVERSE_TREND_PCT);

  const base = {
    mode,
    available: mode !== 'off',
    active: false,
    armed: false,
    applied: false,
    reason: null,
    side: isLong ? 'LONG' : (side === 'SHORT' ? 'SHORT' : null),
    volClass: profile.volClass,
    momentumState: profile.momentumState,
    armR: profile.armR,
    armPrice: null,
    peakR: 0,
    currentR: 0,
    feeFloor: feeFloor > 0 ? _r6(feeFloor) : null,
    feeR: null,
    bufferR: profile.bufferR,
    givebackR: profile.givebackR,
    noLossSl: null,
    trailSl: null,
    proposedSl: null,
    currentStopLoss: currentSl > 0 ? _r6(currentSl) : null,
    lockedProfitR: null,
    trendPct: trendPct == null ? null : _num(trendPct),
    trendAdverse,
    trendTightened: false,
    ratchetOnly: true,
  };

  if (mode === 'off') return { ...base, reason: 'mode_off' };
  if (!isLong && side !== 'SHORT') return { ...base, reason: 'invalid_side' };
  if (!(entry > 0) || !(ltp > 0) || !(risk > 0)) return { ...base, reason: 'invalid_inputs' };
  if (!(feeFloor > 0)) return { ...base, reason: 'missing_fee_floor' };

  const rawPeak = _num(input.peakPrice, entry);
  const peak = isLong
    ? Math.max(rawPeak, entry, ltp)
    : Math.min(rawPeak > 0 ? rawPeak : entry, entry, ltp);
  const peakMove = isLong ? (peak - entry) : (entry - peak);
  const currentMove = isLong ? (ltp - entry) : (entry - ltp);
  const peakR = peakMove / risk;
  const currentR = currentMove / risk;
  const feeDistance = Math.abs(feeFloor - entry);
  const feeR = feeDistance / risk;
  const minAgeMs = Math.max(0, _num(input.minAgeMs, 0));
  const openedAt = _num(input.openedAt, 0);
  const nowTs = _num(input.now, 0);
  const ageMs = (openedAt > 0 && nowTs > 0) ? Math.max(0, nowTs - openedAt) : null;
  const minArmFloor = _num(input.minArmR, 0);
  // Arm only when the favourable excursion can pay the round-trip fee AND
  // leave the volatility buffer untouched. When minArmR is configured, raise
  // defensiveArmR proportionally so single-tick volatility flicks cannot lock
  // an ultra-tight breakeven stop in seconds.
  // Arm as soon as the peak covers round-trip fees + a small buffer.
  // The vol-class floor is retained, but the fee+pad term dominates for
  // typical feeR (0.10–0.15R), so NORMAL arms at ~0.26R instead of the
  // old fixed 0.38R that left fee-covered peaks unprotected.
  const feePadR = minArmFloor > 0 ? 0.20 : 0.15;
  const armR = _round2(Math.max(profile.armR, feeR + feePadR));
  const defensiveArmR = _round2(Math.max(feeR + 0.04, minArmFloor > 0 ? Math.max(armR * 0.85, 0.45) : 0.20));
  const peakCoveredFee = isLong ? peak > feeFloor : peak < feeFloor;
  const armedNormal = peakCoveredFee && peakR >= armR;
  const armedDefensive = peakCoveredFee && trendAdverse && peakR >= defensiveArmR;
  const armedRaw = armedNormal || armedDefensive;
  const ageBlocked = Boolean(minAgeMs > 0 && ageMs != null && ageMs < minAgeMs && peakR < Math.max(1.35, armR + 0.35));
  const armed = armedRaw && !ageBlocked;

  const noLossSl = isLong
    ? feeFloor + profile.bufferR * risk
    : feeFloor - profile.bufferR * risk;
  // v21.35.5 ULTRA-FAST ADVERSE GEAR — two tightening gears on the live tick
  // trend (only ever tightens; a favourable trend must never widen a locked
  // stop). Gear-1 (-2%): legacy. Gear-2 (-4%, strong reversal in the 3s
  // window): giveback floor 0.10R — book the profit, exit the other way.
  const adverseGear = trendAdverse
    ? (trendPct != null && trendPct <= ADVERSE_GEAR2_TICK_PCT ? 2 : 1)
    : 0;
  const adverseFactorR = adverseGear === 2 ? ADVERSE_GEAR2_FACTOR : ADVERSE_GEAR1_FACTOR;
  const adverseFloorR = adverseGear === 2 ? ADVERSE_GEAR2_FLOOR_R : ADVERSE_GEAR1_FLOOR_R;
  // v21.56+ [PULLBACK-PHASE]: a PULLBACK or RETEST phase is a normal
  // retest, not a reversal — widen the giveback band so the trail does
  // not snap shut on the first pullback bar. CONFIRMED (swing break /
  // through entry) keeps the normal band; EXPANSION/FLAT unchanged.
  // Adverse gears still dominate when a fast adverse tick is live.
  const pullbackPhase = String(input.pullbackPhase || '').toUpperCase();
  const phaseWidenR = pullbackPhase === 'RETEST' ? 0.25
    : pullbackPhase === 'PULLBACK' ? 0.20
    : 0;
  const givebackR = adverseGear > 0
    ? _round2(Math.max(adverseFloorR, profile.givebackR * adverseFactorR))
    : _round2(profile.givebackR + phaseWidenR);
  // A giveback wider than the peak itself would place the trail behind entry
  // (above the fee floor only by accident). Cap the effective trail room at
  // the peak so the trail never surrenders more than what the trade made.
  const effectiveGivebackR = _round2(Math.min(givebackR, Math.max(0, peakR)));
  const trailSl = isLong
    ? peak - effectiveGivebackR * risk
    : peak + effectiveGivebackR * risk;
  // v21.35.5 PROGRESSIVE PROFIT-LOCK — as the peak grows, lock a growing
  // fraction of the peak move (stepped, vol/momentum-shifted thresholds).
  // Profit-side only: it can only RAISE the candidate (LONG) / LOWER it
  // (SHORT) — a strict ratchet, never a loosening. This is the "high
  // volatility me bhi high profit book ho" gear: wide high-vol giveback
  // still rides the move, but the floor compounds instead of stalling.
  const progressiveLockR = progressiveProfitLockR(peakR, profile.volClass, profile.momentumState);
  const profitLockSl = isLong
    ? entry + progressiveLockR * risk
    : entry - progressiveLockR * risk;
  let candidate = isLong
    ? Math.max(noLossSl, trailSl, profitLockSl)
    : Math.min(noLossSl, trailSl, profitLockSl);

  // On a sharp adverse tick the peak lock may already be behind the quote.
  // Salvage a fee-covered floor only if it still clears every cushion/ratchet below.
  const fallbackLock = input.recoverFeeFloor === true && trendAdverse && (isLong ? candidate >= ltp : candidate <= ltp);
  if (fallbackLock) candidate = noLossSl;
  const armPrice = isLong ? entry + armR * risk : entry - armR * risk;
  const lockedProfitR = isLong ? (candidate - entry) / risk : (entry - candidate) / risk;

  const out = {
    ...base,
    active: true,
    armed,
    armR,
    defensiveArmR,
    armPrice: _r6(armPrice),
    peakR: _round2(peakR),
    currentR: _round2(currentR),
    feeR: _round2(feeR),
    givebackR: effectiveGivebackR,
    profileGivebackR: givebackR,
    adverseGear,
    progressiveLockR: _round2(progressiveLockR),
    profitLockSl: _r6(profitLockSl),
    fallbackLock,
    trendTightened: Boolean(trendAdverse && profile.givebackR > givebackR),
    pullbackPhase,
    phaseWidenR,
    noLossSl: _r6(noLossSl),
    trailSl: _r6(trailSl),
    lockedProfitR: _round2(lockedProfitR),
  };

  if (!armed) {
    return {
      ...out,
      reason: ageBlocked ? 'age_hold_guard' : (peakCoveredFee ? 'below_arm_threshold' : 'fee_not_covered'),
    };
  }

  // Never propose a stop at/through the live price: that is an instant fill,
  // not protection. Keep an honest gap (>= 2% of R and >= 5 bps of LTP, plus
  // optional minCushionR so micro-spread bounces do not self-stop a trade).
  const minCushionR = peakR < 1.0 ? Math.max(0, _num(input.minCushionR, 0)) : 0;
  // v21.56+ [FEE-COVER NET CUSHION]: a capped stop only books a profit that
  // actually covers the round-trip fee PLUS a net cushion. When the cap
  // would land below feeFloor + netCushionR (default 0.08R), the stop is
  // pure dust (gross > 0, net ~0.02R) — hold instead of arming a stop that
  // just donates both taker fees to CoinDCX. The un-capped candidate
  // path below is already protected by bufferR (feeFloor + bufferR),
  // so this gate only applies to the cushion-capped salvage.
  const netCushionR = Math.max(0, _num(input.minNetCushionR, 0.08));
  const netFloorSl = isLong
    ? entry + (feeR + netCushionR) * risk
    : entry - (feeR + netCushionR) * risk;
  const gap = Math.max(risk * 0.02, ltp * 0.0005, risk * minCushionR);
  const crossesLtp = isLong ? candidate >= (ltp - gap) : candidate <= (ltp + gap);
  if (crossesLtp) {
    // 2026-12-25 INJ regression: at the arm point the peak is only
    // 0.26-0.31R and LTP already retreated ~0.09R, so the no-loss floor
    // sits INSIDE the cushion gap. Holding (old behaviour) left the trade
    // exposed to the full initial SL. Instead propose a stop at ltp - gap
    // (LONG) — still above entry (profit locked), still a valid cushion
    // gap, so the ratchet applies safely and the next pullback exits at
    // no-loss instead of bleeding to the initial SL.
    // NET-CUSHION GATE: the capped stop must clear feeFloor + netCushionR,
    // else the exit would be a fee donation. When the 5bps-of-LTP gap
    // overshoots the net floor by a hair (100.199875 vs 100.20), snap to
    // the net floor instead of holding — it is still a valid cushion
    // (≥0.02R from LTP) and books a net-positive profit. Only hold when
    // the net floor itself is inside the cushion gap (no safe stop).
    let capped = isLong ? ltp - gap : ltp + gap;
    if (isLong ? capped < netFloorSl : capped > netFloorSl) {
      if (isLong ? netFloorSl < ltp - risk * 0.02 : netFloorSl > ltp + risk * 0.02) {
        capped = netFloorSl;
      } else {
        return { ...out, proposedSl: null, reason: 'armed_cushion_below_net_floor', netFloorSl: _r6(netFloorSl), netCushionR };
      }
    }
    if (capped > 0 && isLong ? capped > entry : capped < entry) {
      const improves = currentSl > 0
        ? (isLong ? capped > currentSl + 1e-9 : capped < currentSl - 1e-9)
        : true;
      if (improves && mode === 'enforce' && input.allowMove !== false) {
        return {
          ...out, applied: true, proposedSl: _r6(capped),
          reason: 'armed_cushion_capped', lockedProfitR: _round2(isLong ? (capped - entry) / risk : (entry - capped) / risk),
        };
      }
      return { ...out, proposedSl: null, reason: 'armed_cushion_capped_shadow' };
    }
    return { ...out, reason: minCushionR > 0 && Math.abs(ltp - candidate) >= Math.max(risk * 0.02, ltp * 0.0005) ? 'cushion_too_tight' : 'would_cross_ltp' };
  }
  if (!(candidate > 0)) return { ...out, reason: 'invalid_candidate' };

  const improves = currentSl > 0
    ? (isLong ? candidate > currentSl + 1e-9 : candidate < currentSl - 1e-9)
    : true;
  if (!improves) {
    return { ...out, reason: 'no_improvement', proposedSl: null };
  }

  const proposedSl = _r6(candidate);
  const applied = mode === 'enforce' && input.allowMove !== false;
  return {
    ...out,
    applied,
    proposedSl: applied ? proposedSl : null,
    wouldApplySl: applied ? null : proposedSl,
    reason: applied ? 'applied' : (input.allowMove === false ? 'move_not_allowed' : 'shadow'),
  };
}

// ============================================================
// v21.53.0 [SMART 2-LAYER SL TRAIL] — user-approved design
// ------------------------------------------------------------
// 1. TWO LAYERS:
//   • HARD catastrophic SL = wider of initial SL and 1.2×ATR from entry
//     (fixed backstop; only ever wider than initial, never tighter).
//   • SOFT trail SL = updated ONLY on a newly closed trigger candle (5m in
//     PRIMARY_5M):  peak − max(0.6×ATR, givebackR×R)  (SHORT mirror).
//     Ratchet-only in normal conditions; pullback-hold / confirmed-reversal
//     are the only explicit exceptions.
// 2. PULLBACK-AWARE HOLD:
//   • `classifyPullbackVsReversal` verdict PULLBACK + price inside the
//     structure/ATR band → keep the soft SL BELOW structure low (above
//     structure high for SHORT) with a small ATR buffer. Do NOT drag it up
//     to the fee floor (that caused premature fee-floor stop-outs).
//   • CONFIRMED_REVERSAL → bypass hysteresis/cooldown and tighten to the
//     no-loss floor; exit ladder handles the reversal close.
// 3. NOISE BAND + HYSTERESIS:
//   • no-loss floor = feeFloor + max(0.15R, 0.25×ATR, 2×spread)
//   • arm only when peakR ≥ max(0.6R, feeR+0.20R) OR TP1 hit
//   • SL move minimum step ≥ 0.08R and cooldown between moves
// 4. VOL / REGIME ADAPTIVE:
//   • existing HIGH/EXTREME wider giveback table + ATR percentile (≥80th →
//     ×1.20 wider, ≤25th → ×0.90)
//   • falling-volume pullback → HOLD (no tighten)
//   • rising-volume breakdown → tighten giveback ×0.70
// 5. OPTIONAL PARTIAL BOOKING:
//   • at +0.75R or TP1 hit → plan books 25–33% (default 30%); runner stays
//     on the structure trail. Execution is paper-only & opt-in.
//
// PURE module: no exchange calls, no book writes. Enforce/shadow/off mode is
// resolved by the caller (LIVE is forced to shadow by the engine).
// ============================================================

export const SMART_SL_TRAIL_MODES = Object.freeze(['enforce', 'shadow', 'off']);

export const SMART_SL_DEFAULTS = Object.freeze({
  minArmR: 0.60,
  feeArmPadR: 0.20,
  hardAtrMult: 1.2,
  trailAtrMult: 0.6,
  noiseArmR: 0.15,
  noiseAtrMult: 0.25,
  noiseSpreadMult: 2,
  minStepR: 0.08,
  cooldownMs: 60_000,
  structureLookback: 8,
  structureBufferAtr: 0.15,
  pullbackMaxGivebackAtr: 3.0,
  pullbackBreakAtr: 0.25,
  atrPercentileWide: 80,
  atrPercentileLow: 25,
  atrPercentileWideMult: 1.20,
  atrPercentileLowMult: 0.90,
  risingVolRatio: 1.25,
  fallingVolRatio: 0.85,
  risingVolTightenMult: 0.70,
  partialAtR: 0.75,
  partialPctMin: 0.25,
  partialPctMax: 0.33,
});

function _normCandleRow(c) {
  if (!c || typeof c !== 'object') return null;
  const pick = (keys) => {
    for (const k of keys) {
      const v = Number(c[k]);
      if (Number.isFinite(v)) return v;
    }
    return null;
  };
  const close = pick(['close', 'c', 'last', 'closePrice']);
  if (!(close > 0)) return null;
  const open = pick(['open', 'o', 'openPrice']);
  const high = pick(['high', 'h']);
  const low = pick(['low', 'l']);
  const volume = pick(['volume', 'v', 'vol', 'base_volume']);
  const tsRaw = pick(['ts', 'time', 't', 'open_time', 'openTime', 'timestamp']);
  const ts = tsRaw != null && tsRaw > 0 ? (tsRaw < 1e11 ? tsRaw * 1000 : tsRaw) : null;
  const o = open != null && open > 0 ? open : close;
  const h = high != null && high > 0 ? high : Math.max(o, close);
  const l = low != null && low > 0 ? low : Math.min(o, close);
  return {
    ts, open: o, high: h, low: l, close,
    volume: volume != null && volume >= 0 ? volume : null,
  };
}

/** Alias-tolerant, ascending, timestamp-de-duplicated closed-candle list. */
export function normalizeClosedCandles(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const out = [];
  for (const r of rows) {
    const c = _normCandleRow(r);
    if (c) out.push(c);
  }
  if (out.length === 0) return [];
  if (out.some(c => c.ts != null)) {
    const byTs = new Map();
    for (const c of out) {
      const k = c.ts != null ? String(c.ts) : `nots-${byTs.size}`;
      byTs.set(k, c);
    }
    return [...byTs.values()].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  }
  return out;
}

function _trueRanges(bars) {
  const trs = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (i === 0) { trs.push(Math.max(0, b.high - b.low)); continue; }
    const pc = bars[i - 1].close;
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)));
  }
  return trs;
}

function _mean(arr) {
  if (!arr.length) return null;
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

/** Simple Wilder-style ATR (mean true range) from closed candles; null if <2 bars. */
export function atrFromClosedCandles(rows, period = 14) {
  const bars = normalizeClosedCandles(rows);
  if (bars.length < 2) return null;
  const trs = _trueRanges(bars);
  const n = Math.max(2, Math.min(Math.max(1, Number(period) || 14), trs.length));
  return _mean(trs.slice(-n));
}

/** Where today's ATR sits in its recent distribution (0..100); null if thin data. */
export function atrPercentileFromCandles(rows, period = 14, lookback = 96) {
  const bars = normalizeClosedCandles(rows);
  if (bars.length < Math.max(period + 6, 20)) return null;
  const p = Math.max(2, Number(period) || 14);
  const trs = _trueRanges(bars);
  const series = [];
  for (let i = p - 1; i < trs.length; i++) {
    const atr = _mean(trs.slice(i - p + 1, i + 1));
    if (atr > 0) series.push(atr);
  }
  if (series.length < 12) return null;
  const current = series[series.length - 1];
  const window = series.slice(-Math.min(series.length, Math.max(12, Number(lookback) || 96)));
  let atOrBelow = 0;
  for (const v of window) if (v <= current) atOrBelow++;
  return Math.round((atOrBelow / window.length) * 100);
}

function _structureFromBars(bars, isLong, atrAbs, spreadAbs, lookback) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const n = Math.max(2, Math.min(Math.max(2, Number(lookback) || 8), bars.length));
  const win = bars.slice(-n);
  const priorWin = bars.length >= 2 ? bars.slice(-n - 1, -1) : win;
  const lows = win.map(b => b.low).filter(v => v > 0);
  const highs = win.map(b => b.high).filter(v => v > 0);
  if (!lows.length || !highs.length) return null;
  const swingLow = Math.min(...lows);
  const swingHigh = Math.max(...highs);
  const priorLows = priorWin.map(b => b.low).filter(v => v > 0);
  const priorHighs = priorWin.map(b => b.high).filter(v => v > 0);
  const priorLow = priorLows.length ? Math.min(...priorLows) : swingLow;
  const priorHigh = priorHighs.length ? Math.max(...priorHighs) : swingHigh;
  const last = bars[bars.length - 1];
  const buffer = Math.max(atrAbs > 0 ? atrAbs * SMART_SL_DEFAULTS.structureBufferAtr : 0, spreadAbs || 0);
  return {
    lookback: n,
    swingLow: _r6(swingLow),
    swingHigh: _r6(swingHigh),
    priorLow: _r6(priorLow),
    priorHigh: _r6(priorHigh),
    buffer: _r6(buffer),
    structureSl: _r6(isLong ? swingLow - buffer : swingHigh + buffer),
    closedBreak: isLong ? (last.close < priorLow) : (last.close > priorHigh),
  };
}

function _volumeRegime(bars, isLong) {
  if (!Array.isArray(bars) || bars.length < 3) return { regime: 'normal', volRatio: null, adverse: false };
  const last = bars[bars.length - 1];
  if (!(last.volume > 0)) return { regime: 'normal', volRatio: null, adverse: false };
  const prevVols = bars.slice(Math.max(0, bars.length - 11), bars.length - 1)
    .map(b => b.volume).filter(v => v > 0);
  if (prevVols.length < 2) return { regime: 'normal', volRatio: null, adverse: false };
  const avg = _mean(prevVols);
  if (!(avg > 0)) return { regime: 'normal', volRatio: null, adverse: false };
  const volRatio = +(last.volume / avg).toFixed(2);
  const refClose = bars.length >= 2 ? bars[bars.length - 2].close : last.open;
  const adverse = isLong ? last.close < refClose : last.close > refClose;
  let regime = 'normal';
  if (adverse && volRatio >= SMART_SL_DEFAULTS.risingVolRatio) regime = 'rising_volume_breakdown';
  else if (adverse && volRatio <= SMART_SL_DEFAULTS.fallingVolRatio) regime = 'falling_volume_pullback';
  else if (!adverse && volRatio >= SMART_SL_DEFAULTS.risingVolRatio) regime = 'rising_volume_continuation';
  return { regime, volRatio, adverse };
}

/**
 * Pure smart 2-layer SL evaluator.
 *
 * @param {object} input (see SMART_SL_DEFAULTS +):
 *   mode, side, entry, initialStopLoss, currentStopLoss, peakPrice, ltp, risk,
 *   feeFloor, volClass, momentumState, atrPct?, atrAbs?, closedCandles?,
 *   state? (previous persisted smart state), pullbackVerdict?,
 *   pullbackConfirmed?, spread?, spreadPct?, t1?, tp1Hit?, allowMove?,
 *   openedAt?, now?, minArmR?, minBufferR?, minAgeMs?, minCushionR?,
 *   minStepR?, cooldownMs?, partialEnabled?, partialBooked?, partialAtR?,
 *   partialPct?
 */
export function evaluateSmartSlTrail(input = {}) {
  const D = SMART_SL_DEFAULTS;
  const mode = _mode(input.mode, 'off');
  const side = String(input.side || '').toUpperCase();
  const isLong = side === 'LONG';
  const entry = _num(input.entry);
  const initialSl = _num(input.initialStopLoss);
  const currentSl = _num(input.currentStopLoss, initialSl);
  const ltp = _num(input.ltp);
  const risk = _num(input.risk, Math.abs(entry - initialSl));
  const feeFloor = _num(input.feeFloor);
  const profile = _profile(input.volClass, input.momentumState, input);
  const now = _num(input.now, 0);
  const openedAt = _num(input.openedAt, 0);
  const prevState = (input.state && typeof input.state === 'object') ? input.state : {};

  const bars = normalizeClosedCandles(input.closedCandles);
  const lastBar = bars.length ? bars[bars.length - 1] : null;
  const lastCandleTs = lastBar?.ts != null ? Number(lastBar.ts) : 0;
  const lastCandleKey = lastBar
    ? (lastCandleTs > 0 ? String(lastCandleTs) : `${bars.length}:${lastBar.open}:${lastBar.high}:${lastBar.low}:${lastBar.close}`)
    : null;
  const prevCandleKey = prevState.closedCandleKey || (Number(prevState.closedCandleTs) > 0 ? String(Number(prevState.closedCandleTs)) : null);
  const newClosedCandle = Boolean(lastBar && lastCandleKey !== prevCandleKey);

  const atrPctIn = _num(input.atrPct, 0);
  let atrAbs = _num(input.atrAbs, 0);
  let atrSource = atrAbs > 0 ? 'explicit' : null;
  if (!(atrAbs > 0) && atrPctIn > 0 && entry > 0) {
    atrAbs = entry * atrPctIn / 100;
    atrSource = 'atrPct';
  }
  if (!(atrAbs > 0)) {
    const computed = atrFromClosedCandles(bars, 14);
    if (computed > 0) { atrAbs = computed; atrSource = 'closed_candles'; }
  }
  if (!(atrAbs > 0)) { atrAbs = 0; atrSource = null; }

  const spreadAbs = _num(input.spread, 0) > 0
    ? _num(input.spread, 0)
    : (_num(input.spreadPct, 0) > 0 && entry > 0 ? entry * _num(input.spreadPct, 0) / 100 : 0);

  const base = {
    version: 'smart-sl-v1',
    mode,
    available: mode !== 'off',
    active: false,
    armed: false,
    applied: false,
    side: isLong ? 'LONG' : (side === 'SHORT' ? 'SHORT' : null),
    volClass: profile.volClass,
    momentumState: profile.momentumState,
    atrAbs: atrAbs > 0 ? _r6(atrAbs) : null,
    atrPct: atrAbs > 0 && entry > 0 ? +((atrAbs / entry) * 100).toFixed(3) : (atrPctIn > 0 ? +atrPctIn.toFixed(3) : null),
    atrSource,
    atrPercentile: null,
    spreadAbs: spreadAbs > 0 ? _r6(spreadAbs) : null,
    peakR: 0,
    currentR: 0,
    feeR: null,
    armR: 0,
    armPrice: null,
    armReason: null,
    armBlockedByAge: false,
    hardSl: null,
    hardSlSource: null,
    hardAtrMult: D.hardAtrMult,
    softSl: null,
    prevSoftSl: null,
    effectiveSl: null,
    noLossSl: null,
    noiseBandR: null,
    noiseTerms: null,
    givebackR: null,
    baseGivebackR: profile.givebackR,
    trailDist: null,
    trailDistAtr: null,
    trailDistR: null,
    regime: 'normal',
    volumeRegime: 'normal',
    volumeRatio: null,
    atrPercentileMult: 1,
    volumeMult: 1,
    pullbackVerdict: null,
    pullbackHeld: false,
    structure: null,
    closedCandleTs: lastCandleTs || null,
    newClosedCandle,
    softReason: null,
    hysteresis: {
      minStepR: _num(input.minStepR, D.minStepR),
      cooldownMs: _num(input.cooldownMs, D.cooldownMs),
      blocked: null,
    },
    stepDeltaR: null,
    proposedSl: null,
    appliedSl: null,
    wouldApplySl: null,
    slChanged: false,
    changeKind: 'none',
    stateChanged: false,
    state: null,
    reason: null,
    partialPlan: { enabled: input.partialEnabled === true, shouldBook: false, qtyPct: null, atR: null, reason: 'not_armed' },
  };

  if (mode === 'off') return { ...base, reason: 'mode_off' };
  if (!isLong && side !== 'SHORT') return { ...base, reason: 'invalid_side' };
  if (!(entry > 0) || !(ltp > 0) || !(risk > 0)) return { ...base, reason: 'invalid_inputs' };
  if (!(feeFloor > 0)) return { ...base, reason: 'missing_fee_floor' };

  const rawPeak = _num(input.peakPrice, entry);
  const peak = isLong
    ? Math.max(rawPeak, entry, ltp)
    : Math.min(rawPeak > 0 ? rawPeak : entry, entry, ltp);
  const peakMove = isLong ? (peak - entry) : (entry - peak);
  const currentMove = isLong ? (ltp - entry) : (entry - ltp);
  const peakR = peakMove / risk;
  const currentR = currentMove / risk;
  const feeR = Math.abs(feeFloor - entry) / risk;
  const peakCoveredFee = isLong ? peak > feeFloor : peak < feeFloor;
  const feeCovered = isLong ? ltp > feeFloor : ltp < feeFloor;

  // minArmR is an explicit operator override (config smartSlArmR): it can
  // LOWER the arm floor below the 0.60 default (0.40 since v21.56+) as well
  // as raise it — previously Math.max(D.minArmR, ...) silently floored it
  // at 0.60, so the config change never took effect. Fee + profile floors
  // still bind underneath, so an override can never arm below fee-cover.
  const minArmInput = _num(input.minArmR, null);
  const armR = _round2(Math.max(
    minArmInput != null && Number.isFinite(minArmInput) ? minArmInput : D.minArmR,
    feeR + D.feeArmPadR, profile.armR,
  ));
  const t1 = _num(input.t1, 0);
  const tp1Hit = input.tp1Hit === true || (t1 > 0 && (isLong ? peak >= t1 : peak <= t1));
  const minAgeMs = Math.max(0, _num(input.minAgeMs, 0));
  const ageMs = (openedAt > 0 && now > 0) ? Math.max(0, now - openedAt) : null;
  const ageBlocked = Boolean(
    minAgeMs > 0 && ageMs != null && ageMs < minAgeMs
    && peakR < Math.max(1.35, armR + 0.35) && !tp1Hit
  );
  const armReason = tp1Hit
    ? 'tp1_hit'
    : (peakCoveredFee && peakR >= armR)
      ? 'peak_threshold'
      : (!peakCoveredFee ? 'fee_not_covered' : 'below_arm_threshold');
  const armed = Boolean(((peakCoveredFee && peakR >= armR - 1e-9) || tp1Hit) && !ageBlocked);

  const atrPercentile = atrPercentileFromCandles(bars, 14, 96);
  const volumeInfo = _volumeRegime(bars, isLong);
  let atrPercentileMult = 1;
  if (atrPercentile != null) {
    if (atrPercentile >= D.atrPercentileWide) atrPercentileMult = D.atrPercentileWideMult;
    else if (atrPercentile <= D.atrPercentileLow) atrPercentileMult = D.atrPercentileLowMult;
  }
  const volumeMult = volumeInfo.regime === 'rising_volume_breakdown' ? D.risingVolTightenMult : 1;
  const baseGivebackR = profile.givebackR;
  const givebackR = +(baseGivebackR * atrPercentileMult * volumeMult).toFixed(3);
  const trailDist = Math.max(atrAbs > 0 ? D.trailAtrMult * atrAbs : 0, givebackR * risk);
  const trailDistAtr = atrAbs > 0 ? +(trailDist / atrAbs).toFixed(3) : null;
  const trailDistR = +(trailDist / risk).toFixed(3);

  const structure = bars.length ? _structureFromBars(bars, isLong, atrAbs, spreadAbs, input.structureLookback) : null;
  const pbVerdict = String(input.pullbackVerdict || '').toUpperCase() || 'UNKNOWN';
  const bandAtr = atrAbs > 0 ? atrAbs : risk * 0.5;
  const pullbackBandOk = Boolean(
    structure
    && !structure.closedBreak
    && (isLong
      ? (ltp >= structure.swingLow - D.pullbackBreakAtr * bandAtr && (peak - ltp) <= D.pullbackMaxGivebackAtr * bandAtr)
      : (ltp <= structure.swingHigh + D.pullbackBreakAtr * bandAtr && (ltp - peak) <= D.pullbackMaxGivebackAtr * bandAtr))
  );
  const structureHold = Boolean(pbVerdict === 'PULLBACK' && structure && pullbackBandOk);
  const confirmedReversal = Boolean(pbVerdict === 'CONFIRMED_REVERSAL' || input.pullbackConfirmed === true);

  // Hard catastrophic SL: wider of initial SL and 1.2×ATR from entry.
  const hardSlRaw = atrAbs > 0
    ? (isLong ? Math.min(initialSl, entry - D.hardAtrMult * atrAbs) : Math.max(initialSl, entry + D.hardAtrMult * atrAbs))
    : initialSl;
  const hardSl = _r6(hardSlRaw);
  const hardSlSource = Math.abs(hardSl - initialSl) < 1e-9 ? 'initial' : 'atr_1.2x';

  // Noise band around fee-floor: max(0.15R, 0.25×ATR, 2×spread).
  const noiseTerms = {
    armR: D.noiseArmR,
    atrR: atrAbs > 0 ? +((D.noiseAtrMult * atrAbs) / risk).toFixed(4) : 0,
    spreadR: spreadAbs > 0 ? +((D.noiseSpreadMult * spreadAbs) / risk).toFixed(4) : 0,
    floorR: Math.max(0, _num(input.minBufferR, 0)),
  };
  const noiseBandR = +Math.max(noiseTerms.armR, noiseTerms.atrR, noiseTerms.spreadR, noiseTerms.floorR).toFixed(3);
  const noLossSl = _r6(isLong ? feeFloor + noiseBandR * risk : feeFloor - noiseBandR * risk);

  const prevSoftSl = _num(prevState.softSl, 0) > 0 ? _num(prevState.softSl, 0) : 0;
  let softSl = prevSoftSl;
  let softReason = 'awaiting_arm';
  let softAction = 'hold';
  let movedThisCall = false;
  let candidate = prevSoftSl;
  let stepDeltaR = null;
  let hysteresisBlocked = null;
  let pullbackHeld = structureHold;

  const minStepR = Math.max(0, _num(input.minStepR, D.minStepR));
  const cooldownMs = Math.max(0, _num(input.cooldownMs, D.cooldownMs));
  const prevMoveAt = _num(prevState.lastMoveAt, 0);
  const minCushionR = peakR < 1.0 ? Math.max(0, _num(input.minCushionR, 0)) : 0;
  const gap = Math.max(risk * 0.02, ltp * 0.0005, risk * minCushionR, spreadAbs || 0);

  if (armed) {
    const canEvaluate = newClosedCandle || prevSoftSl <= 0;
    if (!canEvaluate) {
      softReason = 'same_closed_candle';
    } else if (structureHold && structure) {
      // Pullback-aware structure hold: keep SL at/below structure low (above
      // structure high for SHORT) instead of dragging it up to the fee-floor
      // noise band. Strict ratchet: never loosen below an already-locked soft
      // SL (paper/exchange stop update is ratchet-only too).
      candidate = isLong
        ? Math.max(prevSoftSl, structure.structureSl)
        : Math.min(prevSoftSl > 0 ? prevSoftSl : structure.structureSl, structure.structureSl);
      softAction = 'structure_hold';
    } else if (volumeInfo.regime === 'falling_volume_pullback' && prevSoftSl > 0 && !confirmedReversal) {
      candidate = prevSoftSl;
      softAction = 'falling_volume_hold';
      pullbackHeld = true;
    } else {
      const trail = isLong ? peak - trailDist : peak + trailDist;
      candidate = isLong ? Math.max(noLossSl, trail) : Math.min(noLossSl, trail);
      softAction = confirmedReversal ? 'confirmed_reversal_tighten' : 'closed_candle_trail';
    }
    if (canEvaluate && softAction !== 'falling_volume_hold') {
      candidate = isLong ? Math.max(hardSl, candidate) : Math.min(hardSl, candidate);
      const crossesLtp = isLong ? candidate >= (ltp - gap) : candidate <= (ltp + gap);
      const delta = prevSoftSl > 0 ? (isLong ? candidate - prevSoftSl : prevSoftSl - candidate) : null;
      stepDeltaR = delta != null ? +(delta / risk).toFixed(3) : null;
      const tightens = delta != null && delta > 1e-9;
      const loosens = delta != null && delta < -1e-9;
      const stepOk = delta == null || Math.abs(delta) >= minStepR * risk - 1e-9;
      const cooldownOk = !prevMoveAt || !cooldownMs || (now > 0 && (now - prevMoveAt) >= cooldownMs);
      const bypassHysteresis = confirmedReversal || softAction === 'structure_hold';
      let accept = false;
      let rejectReason = null;
      if (crossesLtp) {
        rejectReason = (minCushionR > 0 && Math.abs(ltp - candidate) >= Math.max(risk * 0.02, ltp * 0.0005))
          ? 'cushion_too_tight' : 'would_cross_ltp';
      } else if (prevSoftSl <= 0) {
        accept = true;
      } else if (tightens) {
        if (bypassHysteresis) accept = true;
        else if (!stepOk) rejectReason = 'min_step_not_met';
        else if (!cooldownOk) rejectReason = 'cooldown';
        else accept = true;
      } else if (loosens) {
        // Strict ratchet: smart trail never loosens a locked soft SL.
        rejectReason = 'no_improvement';
      } else {
        rejectReason = 'no_improvement';
      }
      if (accept) {
        softSl = _r6(candidate);
        movedThisCall = true;
        softReason = softAction;
        hysteresisBlocked = null;
      } else {
        softSl = prevSoftSl;
        softReason = rejectReason || 'hold';
        hysteresisBlocked = rejectReason;
        if (!loosens) pullbackHeld = pullbackHeld && prevSoftSl > 0;
      }
    } else if (canEvaluate) {
      softReason = 'falling_volume_hold';
    }
  } else {
    softSl = prevSoftSl;
    softReason = ageBlocked ? 'age_hold_guard' : armReason;
  }

  const effectiveSlNum = softSl > 0
    ? (isLong ? Math.max(hardSl, softSl) : Math.min(hardSl, softSl))
    : hardSl;
  const effectiveSl = _r6(effectiveSlNum);
  const currentSlNum = currentSl > 0 ? currentSl : initialSl;
  const slChanged = currentSlNum > 0 ? Math.abs(effectiveSl - currentSlNum) > 1e-9 : true;
  const changeKind = !slChanged
    ? 'none'
    : ((isLong ? effectiveSl > currentSlNum : effectiveSl < currentSlNum) ? 'tighten' : 'loosen');

  const allow = input.allowMove !== false;
  const applied = mode === 'enforce' && allow && armed;
  const nextState = {
    ...prevState,
    softSl: softSl > 0 ? _r6(softSl) : null,
    hardSl,
    closedCandleTs: lastCandleTs || prevState.closedCandleTs || null,
    closedCandleKey: lastCandleKey || prevCandleKey || null,
    lastMoveAt: movedThisCall ? now : (_num(prevState.lastMoveAt, 0) || null),
    armedAt: _num(prevState.armedAt, 0) || (armed && now > 0 ? now : null),
    partialBooked: prevState.partialBooked === true || input.partialBooked === true,
  };
  // Hysteresis/candle state is ONLY consumed when the engine is enforcing
  // with move permission. Shadow / read-only evaluations stay side-effect-free.
  const stateChanged = Boolean(applied && (
    (nextState.softSl ?? null) !== (prevState.softSl ?? null)
    || nextState.closedCandleKey !== (prevState.closedCandleKey ?? null)
    || nextState.hardSl !== (prevState.hardSl ?? null)
    || (nextState.lastMoveAt ?? null) !== (prevState.lastMoveAt ?? null)
    || (nextState.partialBooked === true) !== (prevState.partialBooked === true)
  ));

  // Optional partial booking plan (executed paper-only by the caller).
  const partialEnabled = input.partialEnabled === true;
  const partialAtR = _num(input.partialAtR, D.partialAtR);
  const partialPctRaw = _num(input.partialPct, 0.30);
  const partialPct = +Math.max(D.partialPctMin, Math.min(D.partialPctMax, partialPctRaw)).toFixed(2);
  let partialPlan = { enabled: partialEnabled, shouldBook: false, qtyPct: partialPct, atR: partialAtR, reason: 'disabled' };
  if (partialEnabled) {
    const already = prevState.partialBooked === true || input.partialBooked === true;
    if (already) partialPlan = { ...partialPlan, reason: 'already_booked' };
    else if (input.allowMove === false) partialPlan = { ...partialPlan, reason: 'move_not_allowed' };
    else if (!armed) partialPlan = { ...partialPlan, reason: armReason };
    else if (!applied) partialPlan = { ...partialPlan, reason: 'not_enforced' };
    else if (tp1Hit || currentR >= partialAtR) {
      partialPlan = {
        ...partialPlan,
        shouldBook: true,
        reason: tp1Hit ? 'tp1_hit' : 'partial_r_target',
        currentR: +currentR.toFixed(2),
        peakR: +peakR.toFixed(2),
      };
    } else {
      partialPlan = { ...partialPlan, reason: 'below_partial_target', currentR: +currentR.toFixed(2), peakR: +peakR.toFixed(2) };
    }
  }

  const reason = applied
    ? (slChanged ? `applied_${changeKind}` : (softReason || 'hold'))
    : (mode === 'shadow' ? 'shadow' : (allow ? (softReason || 'hold') : 'move_not_allowed'));

  return {
    ...base,
    active: true,
    armed,
    armR,
    armPrice: _r6(isLong ? entry + armR * risk : entry - armR * risk),
    armReason,
    armBlockedByAge: ageBlocked,
    hardSl,
    hardSlSource,
    softSl: softSl > 0 ? _r6(softSl) : null,
    prevSoftSl: prevSoftSl > 0 ? _r6(prevSoftSl) : null,
    effectiveSl,
    noLossSl,
    noiseBandR,
    noiseTerms,
    givebackR,
    baseGivebackR,
    trailDist: _r6(trailDist),
    trailDistAtr,
    trailDistR,
    peakR: _round2(peakR),
    currentR: _round2(currentR),
    feeR: _round2(feeR),
    atrPercentile,
    atrPercentileMult,
    volumeMult,
    volumeRegime: volumeInfo.regime,
    volumeRatio: volumeInfo.volRatio,
    regime: `${profile.volClass}${atrPercentile != null ? ` · ATR p${atrPercentile}` : ''}${volumeInfo.regime !== 'normal' ? ` · ${volumeInfo.regime}` : ''}`,
    pullbackVerdict: pbVerdict,
    pullbackHeld,
    structureHold,
    structure,
    pullbackBandOk,
    confirmedReversal,
    newClosedCandle,
    softAction,
    softReason,
    stepDeltaR,
    hysteresis: { ...base.hysteresis, blocked: hysteresisBlocked },
    applied,
    proposedSl: applied ? effectiveSl : null,
    appliedSl: applied ? effectiveSl : null,
    wouldApplySl: (armed && !applied) ? effectiveSl : null,
    slChanged,
    changeKind,
    stateChanged,
    state: applied ? nextState : (prevState && Object.keys(prevState).length ? prevState : null),
    fusion: { feeCovered, peakCoveredFee, tp1Hit, currentSlNum },
    partialPlan,
    reason,
  };
}
