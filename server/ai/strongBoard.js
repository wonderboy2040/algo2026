// ============================================================
// server/ai/strongBoard.js — SINGLE STRONG-TRADE BOARD (CoinDCX)
// ------------------------------------------------------------
// Replaces the 4-mode dual-TF board for the CoinDCX desk with ONE
// accuracy-first lane. Everything else (legacy dual board, NSE F&O,
// India desk) is untouched — this module is additive.
//
// STRUCTURE (measured choice, not taste):
//   15m CONTEXT (deep)  →  5m TRIGGER (action)
//   + 1h/4h/1d HTF bias (weighted vote, hard veto when opposed)
//   + 25-strategy consensus on the 5m trigger
//   + real-time trend-follow (SuperTrend/ADX/ER/chop + entry timing)
//
// SCORING (all components 0-100, renormalised when a source is missing):
//   0.35 context  + 0.30 trigger  + 0.20 HTF  + 0.15 strategies
//   Hard caps:  chop/ADX<15 → ≤74 · HTF opposed → ≤74 · counter-trend
//   → ≤74 · exhausted/late → ≤72 · trap/zone veto → ≤64 · not PAKKA → ≤79
//   STRONG = 80+, ELITE = 85+ (only with trigger fired + HTF aligned +
//   strong HTF agreement ≥72% + fee-thick T1 netRR ≥0.9). HTF aligned
//   with split agreement scores 62 (not 88); a NEUTRAL HTF scores 50
//   instead of being dropped (dropping inflated scores → 99 saturation).
//
// A row is TRADEABLE only when every hard gate passes. `blockers[]`
// names the exact reason — no black box. Auto-trade consumes
// `strongAutoCandidates()` (same contract as dualAutoCandidates).
// ============================================================

import { buildPlanFromCandles } from './tradePlanner.js';
import { superTier, SUPER_TIERS } from './superIntel.js';
import { evaluateStrategies, strategyFitScore } from './lib/strategies/index.js';
import { computeCryptoTrendFollow } from './cryptoTrendEngine.js';
import { buildHtfBiasSnapshot, rawTfCandlesUsdt } from './mtf.js';
import { ensureAscending } from './lib/candles.js';
import { tapeFlowStats } from './lib/indicators.js';
import { buildDirectionCertificate } from './directionCertificate.js';
import { getPerpIntelFor, perpIntelWire } from './perpIntel.js';
import { readDepth } from './orderFlowDepth.js';

export const STRONG_MODE = 'STRONG_15_5';
export const STRONG_MIN_SCORE = 80;
export const NON_CRYPTO_PERP_DENYLIST = new Set([
  'TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'GOOG', 'SPY', 'QQQ',
]);
export const STRONG_UNIVERSE = [
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK',
  'SUI', 'NEAR', 'INJ', 'ARB', 'OP', 'DOT', 'WLD', 'ZRO', 'LTC',
  'BCH', 'ETC', 'TRX', 'POL', 'AAVE', 'UNI', 'ATOM', 'FIL', 'APT',
  'TIA', 'LDO', 'MKR', 'ENA', 'IMX', 'JUP', 'PYTH', 'ORDI', 'SEI',
  'EIGEN', 'PEPE', 'SHIB', 'WIF', 'GRT', 'RNDR', 'FET', 'KAS', 'SNX',
  'BOND', 'XLM', 'ONDO', 'TRB', 'DYDX', 'PENDLE', 'MEME',
];
// v21.58 [TF-FIT FIX — MEASURED]: 45m (9×5m bars) caused TF-fit STRETCH (−6)
// on 7/7 (100%) of 2026-12-30 STRONG_15_5 trades once stopMinPct ≥ 0.7%.
// 90m (18×5m bars) matches PLAN_MODES.PRIMARY_5M.defaultHoldMin (tradePlanner.js)
// and stays well inside INTRADAY.maxHoldMin (180m).
export const STRONG_HOLD_MIN = 90;

const clamp = (v, lo = 1, hi = 99) => Math.max(lo, Math.min(hi, v));
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** 15m+5m plan from candle arrays (pure — unit-testable). */
export function buildStrongPlan({ symbol, ctxCandles, trigCandles, ltp = null }) {
  return buildPlanFromCandles({
    symbol: String(symbol || '').toUpperCase(),
    market: 'CRYPTO',
    mode: 'INTRADAY',
    holdMin: STRONG_HOLD_MIN,
    ltp: Number(ltp) > 0 ? Number(ltp) : undefined,
    ctxCandles: ensureAscending(ctxCandles),
    trigCandles: ensureAscending(trigCandles),
  });
}

/** Extract a compact BTC regime snapshot from a scored BTC row (pure). */
export function extractBtcRegime(btcRow) {
  if (!btcRow?.ok) return null;
  const ctxDir = Number(btcRow.context?.dir) || 0;
  const tfDir = Number(btcRow.trendFollow?.dir) || 0;
  const dir = ctxDir !== 0 ? ctxDir : tfDir;
  const adx = Number(btcRow.context?.adx);
  const isChop = Boolean(btcRow.chop || btcRow.trendFollow?.isChop);
  return {
    available: true,
    side: dir > 0 ? 'LONG' : dir < 0 ? 'SHORT' : 'FLAT',
    dir,
    adx: Number.isFinite(adx) ? adx : null,
    isChop,
    htfBias: btcRow.htfBias ?? null,
    strongOpposite: (s) => {
      const wantDir = s === 'LONG' ? 1 : s === 'SHORT' ? -1 : 0;
      const bHtfOk = !btcRow.htfBias || btcRow.htfBias === (dir > 0 ? 'BULLISH' : 'BEARISH');
      return Boolean(wantDir !== 0 && dir !== 0 && dir === -wantDir && !isChop && Number.isFinite(adx) && adx >= 28 && bHtfOk);
    },
  };
}

/**
 * Pure P0/P1/P2 enhancement scorer for STRONG_15_5 rows:
 *   - BTC leader regime alignment (alts skip fighting strong BTC impulse)
 *   - perpIntel (OI×Price matrix, funding bps, crowding, taker flow)
 *   - tapeFlowStats (POC position + CVD polarity from 5m bars)
 *   - orderFlowDepth (nearby opposing L2 wall + spoof risk)
 *   - side-aware LONG conviction guard in weak/bearish macro regimes
 *   - adaptive TP1 runner eligibility (60/40 vs 100% TP1)
 */
export function scoreStrongEnhancements({
  symbol = '', side = null, ctx = {}, trig = {}, htf = null,
  btcRegime = null, perpIntel = null, tapeFlow = null, depth = null,
  entry = null, costR = null,
} = {}) {
  const sym = String(symbol || '').toUpperCase();
  const dir = side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0;
  const drivers = [];
  const blockers = [];
  let delta = 0;
  let hardCap = null;
  const cap = (n, why) => {
    hardCap = hardCap == null ? n : Math.min(hardCap, n);
    blockers.push(why);
  };

  // 1) BTC regime alignment (altcoins only — skip BTC itself).
  // Hard-cap 78 ONLY on a strong confirmed BTC impulse (ADX ≥ 28 + HTF aligned);
  // mild BTC lean (ADX 20–27 or conflicting HTF) applies a soft −3 caution so
  // an ADX ~21 dip doesn't wipe out 40/52 altcoin setups.
  let btcAligned = null;
  let btcPenalty = 0;
  if (btcRegime?.available && sym !== 'BTC' && dir !== 0) {
    const bDir = Number(btcRegime.dir) || 0;
    const bAdx = Number(btcRegime.adx);
    const bHtfOk = !btcRegime.htfBias || btcRegime.htfBias === (bDir === 1 ? 'BULLISH' : 'BEARISH');
    if (bDir !== 0 && bDir === -dir && !btcRegime.isChop && Number.isFinite(bAdx) && bAdx >= 28 && bHtfOk) {
      btcAligned = false;
      cap(78, `BTC regime opposite (${btcRegime.side}, ADX ${r2(bAdx)}) — capped 78`);
    } else if (bDir !== 0 && bDir === -dir && !btcRegime.isChop && Number.isFinite(bAdx) && bAdx >= 20) {
      btcAligned = false;
      btcPenalty = -3;
      delta -= 3;
      drivers.push(`BTC mild opposite (${btcRegime.side}, ADX ${r2(bAdx)}) (−3)`);
    } else if (bDir !== 0 && bDir === dir && !btcRegime.isChop) {
      btcAligned = true;
      delta += 2;
      drivers.push(`BTC aligned ${btcRegime.side} (+2)`);
    }
  }

  // 2) perpIntel — Funding + OI×Price matrix + Taker buy/sell
  let perpOpposed = false;
  let perpMatrix = null;
  const pi = perpIntel?.ok ? perpIntel : (perpIntel?.read ? { ok: true, ...perpIntel } : null);
  if (pi && dir !== 0) {
    const matrix = pi.read?.matrix ?? null;
    perpMatrix = matrix;
    const fBps = Number.isFinite(Number(pi.fundingBps8h)) ? Number(pi.fundingBps8h) : null;
    const taker = Number.isFinite(Number(pi.takerRatio24h)) ? Number(pi.takerRatio24h) : null;
    if ((dir === 1 && matrix === 'LONGS_BUILDING') || (dir === -1 && matrix === 'SHORTS_BUILDING')) {
      delta += 3;
      drivers.push(`OI confirms ${matrix} (+3)`);
    } else if ((dir === 1 && matrix === 'SHORT_SQUEEZE') || (dir === -1 && matrix === 'LONG_UNWIND')) {
      delta -= 2;
      drivers.push(`OI caution ${matrix} (−2)`);
    }
    if ((dir === 1 && pi.read?.crowdedLongs) || (dir === -1 && pi.read?.crowdedShorts)) {
      perpOpposed = true;
      cap(78, `perp crowded ${side} (funding/L-S extreme) — capped 78`);
    } else if (fBps != null && ((dir === 1 && fBps >= 25) || (dir === -1 && fBps <= -25))) {
      perpOpposed = true;
      cap(78, `perp funding extreme ${r2(fBps)}bps against ${side} — capped 78`);
    }
    if (taker != null && ((dir === 1 && taker <= 0.88) || (dir === -1 && taker >= 1.12))) {
      perpOpposed = true;
      delta -= 3;
      drivers.push(`taker ratio ${r2(taker)} opposing ${side} (−3)`);
    }
  }

  // 3) tapeFlowStats — POC + tick-rule CVD (zero-network local 5m bars)
  let tapeAligned = null;
  if (tapeFlow && Number.isFinite(Number(tapeFlow.poc)) && Number.isFinite(Number(tapeFlow.cvd)) && dir !== 0) {
    const px = Number(entry);
    const poc = Number(tapeFlow.poc);
    const cvd = Number(tapeFlow.cvd);
    const abovePoc = Number.isFinite(px) && px > 0 ? px >= poc : null;
    if (abovePoc != null && ((dir === 1 && abovePoc && cvd >= 0) || (dir === -1 && !abovePoc && cvd <= 0))) {
      tapeAligned = true;
      delta += 2;
      drivers.push(`tape POC/CVD aligned (+2)`);
    } else if (abovePoc != null && ((dir === 1 && !abovePoc && cvd < 0) || (dir === -1 && abovePoc && cvd > 0))) {
      tapeAligned = false;
      delta -= 3;
      drivers.push(`tape POC/CVD opposing ${side} (−3)`);
    }
  }

  // 4) orderFlowDepth — near opposing L2 wall & spoof guard.
  // Normal spot-book resting orders (4–9× median) only apply a soft −2
  // caution; only a massive institutional wall (≥10× median within 0.20%)
  // hard-caps at 78.
  let depthWallBlocked = false;
  let depthWallPenalty = 0;
  if (depth?.ok && dir !== 0) {
    const oppWall = dir === 1 ? depth.nearAskWall : depth.nearBidWall;
    const dist = Number(oppWall?.distPct);
    const mult = Number(oppWall?.x) || 0;
    if (oppWall && Number.isFinite(dist) && dist >= 0 && dist <= 0.20 && mult >= 10) {
      depthWallBlocked = true;
      cap(78, `massive opposing L2 wall ${r2(dist)}% (${r2(mult)}×) ahead — capped 78`);
    } else if (oppWall && Number.isFinite(dist) && dist >= 0 && dist <= 0.45) {
      depthWallPenalty = -2;
      delta -= 2;
      drivers.push(`opposing L2 wall ${r2(dist)}% ahead (−2)`);
    }
    if (depth.spoofRisk === true) {
      depthWallPenalty -= 3;
      delta -= 3;
      drivers.push('L2 spoof risk (−3)');
    }
  }

  // 5) Side-aware LONG conviction guard when HTF/BTC is weak or bearish
  const htfBias = htf?.ok ? htf.htfBias : null;
  const htfAgree = htf?.ok && Number.isFinite(Number(htf.agreementPct)) ? Number(htf.agreementPct) : null;
  const macroWeakForLong = (htfBias === 'BEARISH') || (btcRegime?.available && Number(btcRegime.dir) === -1) || (htfAgree != null && htfAgree < 75);
  if (dir === 1 && macroWeakForLong) {
    const rsi = Number(trig.rsi);
    const volRatio = Number(trig.volRatio);
    const weakFollow = (Number.isFinite(rsi) && rsi < 55) || (Number.isFinite(volRatio) && volRatio < 1.1);
    if (weakFollow) {
      delta -= 3;
      drivers.push(`LONG weak follow-through in cautious macro (RSI ${Number.isFinite(rsi) ? r2(rsi) : '—'} / vol ${Number.isFinite(volRatio) ? r2(volRatio) : '—'}×) (−3)`);
    }
  }

  // 6) Adaptive TP1 runner eligibility (60/40 on strong trend vs 100% TP1)
  const ctxAdx = Number(ctx.adx);
  const htfAligned = htf?.ok && ((dir === 1 && htf.htfBias === 'BULLISH') || (dir === -1 && htf.htfBias === 'BEARISH'));
  const runnerEligible = Boolean(
    Number.isFinite(ctxAdx) && ctxAdx >= 25
    && htfAligned
    && (htfAgree == null || htfAgree >= 80)
    && !perpOpposed
    && !depthWallBlocked
    && (costR == null || Number(costR) <= 0.15)
  );

  return {
    delta, hardCap, drivers, blockers,
    btcAligned, btcPenalty, perpOpposed, perpMatrix, tapeAligned,
    depthWallBlocked, depthWallPenalty, runnerEligible,
    recommendedT1ClosePct: runnerEligible ? 0.6 : 1.0,
  };
}

/**
 * Score a built plan + HTF + strategy consensus into a STRONG row.
 * Pure function. Returns null when the plan itself failed.
 */
export function scoreStrongRow({
  symbol, plan, htf = null, strategyConsensus = null, trendFollow = null,
  btcRegime = null, perpIntel = null, tapeFlow = null, depth = null,
}) {
  if (!plan?.ok || !(plan.side === 'LONG' || plan.side === 'SHORT')) return null;
  const dir = plan.side === 'LONG' ? 1 : -1;
  const ctx = plan.context || {};
  const trig = plan.trigger || {};
  const ctxScore = Number(ctx.score);
  const trigScore = Number(trig.score);
  const strat = strategyConsensus?.ok ? strategyConsensus : null;
  const htfDir = htf?.ok ? (htf.htfBias === 'BULLISH' ? 1 : htf.htfBias === 'BEARISH' ? -1 : 0) : 0;
  const htfAligned = htfDir !== 0 && htfDir === dir;
  const htfOpposed = htfDir !== 0 && htfDir === -dir;
  // v21.56+ [HTF AGREEMENT]: buildHtfBiasSnapshot returns agreementPct
  // (weighted share of the 1h/4h/1d votes on the winning side). A 1-of-3
  // HTF win is NOT the same conviction as 3-of-3 — the paper ledger's
  // 99-saturation (43/68 trades at score 99, net −5.18 USDT) came from
  // treating both as 88. Split HTF now scores 62; strong agreement ≥72%
  // keeps 88. Unknown (legacy/test payloads without agreementPct) → 88
  // (honest degrade, no invented penalty).
  const htfAgreementPct = htf?.ok && Number.isFinite(Number(htf.agreementPct)) ? Number(htf.agreementPct) : null;
  const htfAgreementStrong = htfAgreementPct != null && htfAgreementPct >= 72;

  const comps = [];
  if (Number.isFinite(ctxScore)) comps.push({ k: 'context15m', w: 0.35, v: ctxScore });
  if (Number.isFinite(trigScore)) comps.push({ k: 'trigger5m', w: 0.30, v: trigScore });
  if (htf?.ok) {
    // NEUTRAL HTF (net vote inside ±0.2) scores 50 — dropping the 0.20
    // weight entirely inflated the composite toward 99 on flat HTF.
    comps.push({ k: 'htf1h4h1d', w: 0.20, v: htfDir === 0 ? 50 : (htfAligned ? (htfAgreementStrong || htfAgreementPct == null ? 88 : 62) : 22) });
  }
  if (strat && strat.side) comps.push({ k: 'strategies25', w: 0.15, v: strat.side === plan.side ? 50 + (Number(strat.confidence) || 0) * 0.5 : 50 - (Number(strat.confidence) || 0) * 0.5 });
  const wSum = comps.reduce((a, c) => a + c.w, 0) || 1;
  let score = Math.round(comps.reduce((a, c) => a + c.w * c.v, 0) / wSum);

  const drivers = [];
  const blockers = [];
  const cap = (n, why) => { blockers.push(why); };
  let hardCap = null;
  const applyCap = (n) => { hardCap = hardCap == null ? n : Math.min(hardCap, n); };

  // Hard quality gates — every one is a real failure mode measured in the
  // paper ledger (chops, counter-HTF, exhausted waves, traps).
  // Chop is a regime flag, not a quality failure for PAPER: a fired+verified
  // row at score 74+ with a valid plan still trades in paper simulation.
  // Cap 78 (was 74 — made minScore 74 unreachable in chop markets).
  if (trendFollow?.isChop || (Number(ctx.adx) < 15 && !ctx.squeezeFired)) {
    applyCap(78); cap(0, `chop / ADX ${ctx.adx ?? 'n/a'} < 15 — wait for breakout`);
  }
  // HTF opposed is a regime flag (higher-TF bias vs entry side), not a
  // quality failure for PAPER: a fired+verified row with a valid plan
  // still trades in paper simulation. Cap 78 (was 74).
  if (htfOpposed) { applyCap(78); cap(0, `HTF (1h/4h/1d) ${htf.htfBias} against ${plan.side} — capped 78`); }
  if (plan.counterTrend) { applyCap(74); cap(0, 'counter-trend — capped 74'); }
  if (ctx.exhausted || trig.reversalRisk || trig.postPeakTrap) {
    applyCap(72); cap(0, 'exhausted / reversal / post-peak trap — capped 72');
  }
  if (plan.trapVeto || plan.zoneWallVeto) {
    applyCap(64); cap(0, plan.trapVeto ? 'liquidity trap veto' : 'supply/demand wall veto');
  }
  if (trig.opposingFlow) { applyCap(64); cap(0, 'action-TF opposing flow'); }
  if (trig.lateIntoSupply || ctx.lateIntoSupply) { applyCap(72); cap(0, 'late into supply — wave already run'); }
  if (trig.overextended) { applyCap(74); cap(0, 'entry overextended — wait for pullback'); }
  if (trendFollow?.entryTiming?.isLateOrExhausted) { applyCap(72); cap(0, 'late/exhausted entry timing'); }
  // WAIT_PULLBACK is a timing preference (extended from EMA21/VWAP),
  // not a quality failure — cap 78 so a fired+verified 74+ row can
  // still clear a lowered paper floor (was 74, which made minScore 74
  // unreachable for every extended row).
  if (trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') { applyCap(78); cap(0, 'WAIT PULLBACK — extended from EMA21/VWAP'); }
  // Anchor conflict (15m SuperTrend vs 5m) is a regime flag, not a
  // quality failure for PAPER: a fired+verified 74+ row with a valid
  // plan still trades in paper simulation. Cap 78 (was 74).
  if (trendFollow?.counterAnchor) { applyCap(78); cap(0, 'anchor SuperTrend opposite — wait alignment'); }
  if (trendFollow && trendFollow.dir !== 0 && trendFollow.dir === -dir) { applyCap(74); cap(0, `trend-follow ${trendFollow.verdict || 'opposite'} vs ${plan.side}`); }
  if (plan.directionVerified !== true) { applyCap(79); cap(0, 'direction not PAKKA verified'); }
  if (plan.triggerFired !== true) { applyCap(79); cap(0, 'trigger fire pending'); }
  if (plan.tfFit?.verdict === 'MISMATCH') { applyCap(70); cap(0, 'TF-fit MISMATCH — hold window too short for T1'); }
  if (plan.tfFit?.verdict === 'STRETCH') { score -= 6; drivers.push('TF-fit STRETCH (−6)'); }
  if (plan.plan?.netRR?.t1 != null && plan.plan.netRR.t1 < 0.85) {
    score -= 5; applyCap(78); cap(0, `fee-dragged T1 netRR ${plan.plan.netRR.t1} < 0.85`);
  }
  if (plan.costs?.costR != null && plan.costs.costR > 0.3) { score -= 3; drivers.push(`cost ${plan.costs.costR.toFixed(2)}R (−3)`); }
  if (strat) {
    const fit = strategyFitScore(strat, plan.side);
    if (fit > 0) { score += fit; drivers.push(`25-strategy consensus ${strat.side} ${strat.confidence}% (+${fit})`); }
    else if (fit < 0) {
      score += fit;
      // v21.56+: a 60%+ opposing consensus is a real conflict, not noise —
      // the ledger's APX/UC_FLIP losses were trades entered against a
      // majority of the 25-strategy playbook. Cap 74 (was: only ≥75 capped).
      if (strat.confidence >= 60) { applyCap(74); cap(0, `25-strategy consensus ${strat.side} ${strat.confidence}% vs ${plan.side} — capped 74`); }
      else drivers.push(`25-strategy consensus ${strat.side} ${strat.confidence}% (${fit})`);
    }
  }
  if (ctx.earlyIgnition && !ctx.exhausted && trig.earlyIgnition) {
    score = Math.min(96, Math.max(score + 5, 80));
    drivers.push('⚡ early ignition — 15m+5m aligned, fresh move');
  }
  const enh = scoreStrongEnhancements({
    symbol, side: plan.side, ctx, trig, htf,
    btcRegime, perpIntel, tapeFlow, depth,
    entry: plan.plan?.entry, costR: plan.costs?.costR,
  });
  score += enh.delta;
  if (enh.drivers.length) drivers.push(...enh.drivers);
  if (enh.blockers.length) blockers.push(...enh.blockers);
  if (enh.hardCap != null) applyCap(enh.hardCap);
  if (hardCap != null && score > hardCap) score = hardCap;
  score = clamp(score, 1, 99);

  // ELITE only when the setup earned it: trigger fired + HTF aligned +
  // strong HTF agreement (when known) + fee-thick T1.
  if (score >= SUPER_TIERS.ELITE && (!plan.triggerFired || !htfAligned)) {
    score = SUPER_TIERS.STRONG + 4; // 84 — STRONG, not ELITE
    blockers.push('ELITE earn-gate: trigger/HTF missing — capped 84 STRONG');
  }
  if (score >= SUPER_TIERS.ELITE && htfAgreementPct != null && !htfAgreementStrong) {
    score = SUPER_TIERS.STRONG + 4;
    blockers.push(`ELITE earn-gate: HTF agreement ${htfAgreementPct}% < 72 (split higher-TF) — capped 84 STRONG`);
  }
  if (score >= SUPER_TIERS.ELITE && plan.plan?.netRR?.t1 != null && plan.plan.netRR.t1 < 0.9) {
    score = SUPER_TIERS.STRONG + 4;
    blockers.push(`ELITE earn-gate: T1 netRR ${plan.plan.netRR.t1} < 0.9 (fee-thin) — capped 84 STRONG`);
  }
  const tier = superTier(score);

  const entry = plan.plan?.entry;
  const sl = plan.plan?.stopLoss;
  const stopPct = entry > 0 && sl > 0 ? Math.abs(entry - sl) / entry * 100 : null;

  return {
    symbol: String(symbol || '').toUpperCase(),
    market: 'CRYPTO',
    assetClass: 'CRYPTO',
    mode: STRONG_MODE,
    label: '15m Deep + 5m Action',
    contextTf: '15m',
    triggerTf: '5m',
    holdMin: STRONG_HOLD_MIN,
    ok: true,
    error: null,
    superScore: score,
    tier,
    scoreBand: tier,
    side: plan.side,
    dir,
    entry, stopLoss: sl, t1: plan.plan?.t1, t2: plan.plan?.t2,
    stopPct: stopPct != null ? r2(stopPct) : null,
    triggerFired: plan.triggerFired === true,
    directionVerified: plan.directionVerified === true,
    htfBias: htf?.ok ? htf.htfBias : null,
    htfAgreementPct,
    htfAligned, htfOpposed,
    chop: Boolean(trendFollow?.isChop),
    reversalRisk: Boolean(plan.reversalRisk || trig.reversalRisk || ctx.exhausted),
    trapVeto: Boolean(plan.trapVeto),
    zoneWallVeto: Boolean(plan.zoneWallVeto),
    counterTrend: Boolean(plan.counterTrend),
    overextended: Boolean(trig.overextended),
    lateIntoSupply: Boolean(trig.lateIntoSupply || ctx.lateIntoSupply),
    costR: plan.costs?.costR ?? null,
    netRR: plan.plan?.netRR ?? null,
    tfFit: plan.tfFit ?? null,
    context: { dir: ctx.dir ?? 0, score: ctxScore ?? null, adx: ctx.adx ?? null, rsi: ctx.rsi ?? null, supertrend: ctx.supertrend ?? null, exhausted: Boolean(ctx.exhausted), earlyIgnition: Boolean(ctx.earlyIgnition), atrPct: ctx.atrPct ?? null },
    trigger: { dir: trig.dir ?? 0, score: trigScore ?? null, volRatio: trig.volRatio ?? null, bodyPct: trig.bodyPct ?? null, rsi: trig.rsi ?? null, overextended: Boolean(trig.overextended), earlyIgnition: Boolean(trig.earlyIgnition) },
    strategyConsensus: strat ? { side: strat.side, confidence: strat.confidence, votesFor: strat.votesFor, votesAgainst: strat.votesAgainst, fit: strategyFitScore(strat, plan.side) > 0 ? 'CONFIRM' : strategyFitScore(strat, plan.side) < 0 ? 'CONFLICT' : 'NEUTRAL' } : null,
    // Pass the FULL trendFollow object through — MTFDualBoardPanel reads
    // tf.levels, tf.bullishPct/bearishPct, tf.netScore, tf.indicatorChecklist,
    // tf.efficiencyRatio etc. A trimmed shape crashed the desk render.
    trendFollow: trendFollow || null,
    btcRegime: btcRegime ? { side: btcRegime.side, dir: btcRegime.dir, adx: btcRegime.adx, isChop: btcRegime.isChop, aligned: enh.btcAligned } : null,
    perpIntel: perpIntel?.ok ? perpIntelWire(perpIntel) : null,
    fundingBps8h: perpIntel?.ok ? (perpIntel.fundingBps8h ?? null) : null,
    longShortRatio: perpIntel?.ok ? (perpIntel.topLongShortRatio ?? null) : null,
    basisPct: perpIntel?.ok ? (perpIntel.basisPct ?? null) : null,
    tapeFlow: tapeFlow ? { ...tapeFlow, aligned: enh.tapeAligned } : null,
    depthSummary: depth?.ok ? { spreadPct: depth.spreadPct, imbalanceTop5: depth.imbalanceTop5, imbalanceTop20: depth.imbalanceTop20, spoofRisk: depth.spoofRisk, nearBidWall: depth.nearBidWall, nearAskWall: depth.nearAskWall } : null,
    runnerEligible: enh.runnerEligible,
    recommendedT1ClosePct: enh.recommendedT1ClosePct,
    drivers: drivers.slice(0, 8),
    blockers,
    strongEligible: tier === 'ELITE' || tier === 'STRONG',
  };
}

/**
 * Filter scored rows to STRONG auto-trade candidates (score >= 80,
 * all hard gates cleared, stop >= minStopPct). Same contract as
 * dualAutoCandidates: returns every row with `autoPickBlockers`
 * (empty = eligible), eligible first, best score first.
 */
// v21.58 [TREND-FLIP PAUSE — CRYPTO]: a fresh SuperTrend flip on the
// 5m trigger (or the 15m context) or a spot-vs-ST/VWAP flip against
// the plan side means the regime just changed — pause NEW entries
// for flipPauseMin (default 10) instead of chasing the flip bar.
// Pure helper (unit-testable); rows carry trendFollow.levels from
// computeCryptoTrendFollow.
export function strongTrendFlipPause(row, cfg = {}) {
  const pauseMin = Number(cfg?.flipPauseMin);
  if (!(pauseMin > 0) || !row?.trendFollow?.levels) return { paused: false, reason: null };
  const dir = row.side === 'LONG' ? 1 : row.side === 'SHORT' ? -1 : 0;
  if (!dir) return { paused: false, reason: null };
  const lv = row.trendFollow.levels;
  const freshFlip = Boolean(lv.stTrigFreshFlip || lv.stCtxFreshFlip);
  const spot = Number(lv.spot) > 0 ? Number(lv.spot) : null;
  const stLine = Number(lv.stTrigLine) > 0 ? Number(lv.stTrigLine) : null;
  const vwap = Number(lv.vwapLine) > 0 ? Number(lv.vwapLine) : null;
  const bothOpposite = spot != null && stLine != null && vwap != null && (
    (dir === 1 && spot < stLine * 0.9997 && spot < vwap * 0.9997)
    || (dir === -1 && spot > stLine * 1.0003 && spot > vwap * 1.0003)
  );
  const tfDir = Number(row.trendFollow.dir) || 0;
  const tfOpposite = tfDir !== 0 && tfDir === -dir && row.trendFollow.isChop !== true;
  if (!bothOpposite && !tfOpposite && !freshFlip) return { paused: false, reason: null };
  return {
    paused: true,
    freshFlip,
    reason: freshFlip
      ? `trend flip: fresh SuperTrend flip on ${row.side} entry — paused ${pauseMin}m`
      : (bothOpposite
        ? `trend flip: spot ${spot} opposite ST(5m) ${stLine} & VWAP ${vwap} — paused ${pauseMin}m`
        : `trend flip: trendFollow.dir ${tfDir} opposite ${row.side} — paused ${pauseMin}m`),
  };
}

export function strongAutoCandidates(rows, cfg = {}, ctx = {}) {
  // LIVE keeps the hard 80–95 STRONG floor. PAPER honours the operator's
  // configured minScore (65–95, ACTION-tier allowed) so a lowered floor
  // actually widens the paper pool instead of silently clamping to 80.
  const minScore = cfg?.executionMode === 'live'
    ? clamp(Number(cfg.minScore) || STRONG_MIN_SCORE, 80, 95)
    : clamp(Number(cfg.minScore) || STRONG_MIN_SCORE, 65, 95);
  const minStopPct = Number.isFinite(Number(cfg.futuresStopMinPct)) ? Number(cfg.futuresStopMinPct) : 1.0;
  const openSymbols = ctx.openSymbols instanceof Set ? ctx.openSymbols : new Set(ctx.openSymbols || []);
  const lastEntryAt = ctx.lastEntryAt || {};
  const now = Number(ctx.now) || Date.now();
  const cooldownMs = clamp(Number(cfg.cooldownMin) || 10, 5, 720) * 60_000;
  const flipPauseMin = Number(cfg?.flipPauseMin) > 0 ? Number(cfg.flipPauseMin) : 0;
  // Mutable stamp store (Map) — callers pass a Map when they want
  // the pause to persist across ticks; plain-object reads still work.
  const flipPauses = ctx.flipPauses instanceof Map
    ? { get: (k) => ctx.flipPauses.get(k) }
    : (ctx.flipPauses && typeof ctx.flipPauses === 'object' ? ctx.flipPauses : {});
  const out = [];
  for (const row of rows || []) {
    const reasons = [];
    if (!row?.ok) reasons.push('plan unavailable');
    if (!(row?.superScore >= minScore)) reasons.push(`score ${row?.superScore ?? '—'} < ${minScore}`);
    // strongEligible is a tier flag (STRONG/ELITE only). In PAPER with a
    // lowered floor, ACTION-tier rows (75-79) must still be candidates —
    // the score gate above already enforces minScore. LIVE keeps the
    // strict tier check.
    if (cfg?.executionMode === 'live' && row?.strongEligible !== true) reasons.push('not STRONG/ELITE');
    // In PAPER, WAIT_PULLBACK (extended from EMA21) is a timing
    // preference, not a hard veto — the plan is still valid. LIVE
    // keeps every blocker hard.
    const blockers = (row?.blockers || []).filter(b => {
      // PAPER softens regime caps (WAIT_PULLBACK, chop, HTF opposed):
      // they cap score to 78 but a fired+verified 74+ row with a valid
      // plan still trades. LIVE keeps every blocker hard.
      if (cfg?.executionMode !== 'live' && (/^WAIT PULLBACK/.test(String(b)) || /^chop \/ ADX/.test(String(b)) || /^HTF \(1h\/4h\/1d\).*capped 78/.test(String(b)) || /^anchor SuperTrend opposite/.test(String(b)))) return false;
      return true;
    });
    if (blockers.length) reasons.push(...blockers);
    // v21.58 [TREND-FLIP PAUSE]: regime change on the entry bar —
    // pause new entries for flipPauseMin; fresh flips block outright.
    // A sustained flip stamps ctx.flipPauses (mutable Map) so the
    // next ticks keep the symbol blocked even if the line re-joins.
    if (flipPauseMin && row?.ok) {
      const d = strongTrendFlipPause(row, { flipPauseMin });
      const symKey = String(row?.symbol || '').toUpperCase();
      if (d.paused) {
        const until = Number(typeof flipPauses.get === 'function' ? flipPauses.get(symKey) : flipPauses[symKey]) || 0;
        if (until > now) {
          reasons.push(`trend flip pause (${Math.ceil((until - now) / 60_000)}m left)`);
        } else {
          reasons.push(d.reason || 'trend flip pause');
          if (ctx.flipPauses && typeof ctx.flipPauses.set === 'function') {
            ctx.flipPauses.set(symKey, now + flipPauseMin * 60_000);
          }
        }
      }
    }
    // v21.56+ [ELITE-ONLY FEE/AGREEMENT GATE]: ELITE rows must carry a
    // fee-thick T1 (netRR >= 0.9) and, when HTF agreement is known, a
    // strong HTF agreement. scoreStrongRow downgrades such rows to 84
    // STRONG, but a row built elsewhere (or a stale snapshot) must never
    // slip through at ELITE — the ledger's score-99 bleed was exactly
    // fee-thin, split-HTF entries. STRONG rows are unaffected.
    if (row?.tier === 'ELITE') {
      if (row?.netRR?.t1 != null && Number(row.netRR.t1) < 0.9) {
        reasons.push(`ELITE T1 netRR ${row.netRR.t1} < 0.9 (fee-thin)`);
      }
      if (Number.isFinite(Number(row?.htfAgreementPct)) && Number(row.htfAgreementPct) < 72) {
        reasons.push(`ELITE HTF agreement ${row.htfAgreementPct}% < 72 (split higher-TF)`);
      }
    }
    if (minStopPct > 0 && Number(row?.stopPct) > 0 && row.stopPct < minStopPct) {
      reasons.push(`FUTURES stop too tight: ${row.stopPct.toFixed(2)}% < ${minStopPct}%`);
    }
    if (openSymbols.has(String(row?.symbol || '').toUpperCase())) reasons.push('already open');
    const last = lastEntryAt[String(row?.symbol || '').toUpperCase()] || 0;
    if (last && now - last < cooldownMs) reasons.push(`cooldown (${Math.ceil((cooldownMs - (now - last)) / 60_000)}m left)`);
    out.push({ ...row, autoPickBlockers: [...new Set(reasons)] });
  }
  out.sort((a, b) => (a.autoPickBlockers.length ? 1 : 0) - (b.autoPickBlockers.length ? 1 : 0) || (b.superScore ?? 0) - (a.superScore ?? 0));
  return out;
}

/** Build one STRONG row for a symbol (15m + 5m candles, pure fetch). */
export async function buildStrongRow({
  symbol, candlesFor = null, ltp = null,
  btcRegime = null, perpIntel = null, depth = null,
}) {
  const sym = String(symbol || '').toUpperCase().trim();
  if (!sym) return null;
  let ctxCandles = null, trigCandles = null;
  try {
    if (typeof candlesFor === 'function') {
      const [c, t] = await Promise.all([
        Promise.resolve(candlesFor(sym, '15m', 'CRYPTO')).catch(() => null),
        Promise.resolve(candlesFor(sym, '5m', 'CRYPTO')).catch(() => null),
      ]);
      ctxCandles = Array.isArray(c) ? c : c?.candles || null;
      trigCandles = Array.isArray(t) ? t : t?.candles || null;
    } else {
      const [c, t] = await Promise.all([
        rawTfCandlesUsdt(sym, '15m').catch(() => null),
        rawTfCandlesUsdt(sym, '5m').catch(() => null),
      ]);
      ctxCandles = c?.candles || null;
      trigCandles = t?.candles || null;
    }
  } catch { /* honest degrade below */ }
  if (!Array.isArray(ctxCandles) || !Array.isArray(trigCandles)) {
    return { symbol: sym, market: 'CRYPTO', ok: false, error: 'candles unavailable', superScore: null, tier: 'NEUTRAL', side: null, blockers: ['candles unavailable'] };
  }
  const plan = buildStrongPlan({ symbol: sym, ctxCandles, trigCandles, ltp });
  if (!plan?.ok) {
    return { symbol: sym, market: 'CRYPTO', ok: false, error: plan?.error || 'plan failed', superScore: null, tier: 'NEUTRAL', side: plan?.side ?? null, blockers: [plan?.error || 'plan failed'] };
  }
  let htf = null;
  try { htf = await buildHtfBiasSnapshot(sym, 'CRYPTO'); } catch { htf = null; }
  let strategyConsensus = null;
  try {
    const bars = Array.isArray(trigCandles) && trigCandles.length >= 60 ? trigCandles : ctxCandles;
    if (Array.isArray(bars) && bars.length >= 40) {
      strategyConsensus = evaluateStrategies(bars, { side: plan.side ?? null, market: 'CRYPTO', symbol: sym, modeId: STRONG_MODE });
    }
  } catch { strategyConsensus = null; }
  let trendFollow = null;
  try {
    trendFollow = computeCryptoTrendFollow({
      symbol: sym, contextTf: '15m', triggerTf: '5m',
      ctxCandles, trigCandles,
      liveLtp: Number(ltp) > 0 ? Number(ltp) : plan.ltp,
      strategyConsensus, htfBias: htf?.ok ? htf.htfBias : null,
      worldIndicators: plan.worldIndicators || null,
    });
  } catch { trendFollow = null; }

  let tapeFlow = null;
  try {
    if (Array.isArray(trigCandles) && trigCandles.length >= 10) {
      tapeFlow = tapeFlowStats(trigCandles.slice(-48));
    }
  } catch { tapeFlow = null; }

  const scored = scoreStrongRow({ symbol: sym, plan, htf, strategyConsensus, trendFollow, btcRegime, perpIntel, tapeFlow, depth });
  if (!scored) {
    return { symbol: sym, market: 'CRYPTO', ok: false, error: 'no clean side', superScore: null, tier: 'NEUTRAL', side: null, blockers: ['no clean LONG/SHORT side'] };
  }
  const cert = (() => {
    try {
      return buildDirectionCertificate({
        symbol: sym, market: 'CRYPTO', side: scored.side, declaredSide: scored.side,
        entry: scored.entry, stopLoss: scored.stopLoss, t1: scored.t1, t2: scored.t2,
        directionVerified: scored.directionVerified === true,
        source: 'strong-board',
      });
    } catch { return null; }
  })();
  return {
    ...scored,
    plan: {
      entry: scored.entry, stopLoss: scored.stopLoss, t1: scored.t1, t2: scored.t2,
      entryZoneLow: plan.plan?.entryZoneLow ?? null, entryZoneHigh: plan.plan?.entryZoneHigh ?? null,
      pullbackEntry: plan.plan?.pullbackEntry ?? null, breakoutEntry: plan.plan?.breakoutEntry ?? null,
      triggerLevel: plan.plan?.triggerLevel ?? null, stopPct: scored.stopPct,
      netRR: scored.netRR, qty: plan.plan?.qty ?? null,
    },
    directionCertificate: cert,
    directionVerified: cert ? cert.directionVerified === true : scored.directionVerified,
    ltp: plan.ltp ?? null,
    quoteCcy: 'USDT',
    // UI compatibility: MTFDualBoardPanel reads autoEligible/autoBlockers
    // plus dual-board-only fields. STRONG rows use `blockers` +
    // `strongEligible`; mirror them so the panel renders AUTO-READY /
    // blocked reasons instead of crashing on undefined.
    autoEligible: scored.strongEligible === true && (scored.blockers || []).length === 0,
    autoBlockers: scored.blockers || [],
    // `ensembleSignalAvailable` is an availability flag, not a tier gate:
    // it means the plan carries a real trigger/direction (not a
    // placeholder). Tying it to ELITE/STRONG tier made ACTION-tier rows
    // (74-79) never auto-tradeable even when fired+verified with a valid
    // plan. Tier is already enforced separately in strongAutoCandidates
    // (paper: score floor; live: strongEligible).
    ensembleSignalAvailable: Boolean(scored.triggerFired) && scored.directionVerified === true,
    orderSide: cert?.orderSide ?? null,
    orderSideLabel: cert?.orderSideLabel ?? null,
    directionVerdict: cert?.verdict ?? null,
    // Dual-board field mirrors (panel reads these directly).
    trendDir: scored.context?.dir ?? null,
    triggerDir: scored.trigger?.dir ?? null,
    extendedDir: scored.htfAligned ? scored.dir : scored.htfOpposed ? -scored.dir : 0,
    dualAligned: scored.context?.dir === scored.dir && scored.trigger?.dir === scored.dir,
    tripleAligned: scored.context?.dir === scored.dir && scored.trigger?.dir === scored.dir && scored.htfAligned,
    tfFit: plan.tfFit?.verdict ?? null,
    tfFitNote: plan.tfFit?.note ?? null,
    tfFitRatio: plan.tfFit?.ratioT1 ?? null,
    suggestedHoldMin: plan.tfFit?.suggestHoldMin ?? null,
    expectedTravelPct: plan.tfFit?.expectedTravelPct ?? null,
    earlyIgnition: Boolean(scored.context?.earlyIgnition || scored.trigger?.earlyIgnition),
    grade: plan.grade ?? null,
    bias: scored.side,
    counterHtf: scored.htfOpposed,
  };
}

// Board-level cache: a full 50-symbol scan is ~1-2s; the forming bar is
// already live via the WS overlay, so re-scoring the same candles every
// request is pure waste. 12s TTL + in-flight dedup (concurrent callers
// share one scan). `fresh: true` bypasses the cache (manual refresh).
const _strongBoardCache = { at: 0, payload: null };
let _strongBoardInflight = null;
const STRONG_BOARD_TTL_MS = 12_000;
const STRONG_SCAN_CONCURRENCY = 8;

async function _scanStrongUniverse(candlesFor = null, opts = {}) {
  const rows = [];
  const perpMap = opts.perpMap instanceof Map ? opts.perpMap : null;
  for (let i = 0; i < STRONG_UNIVERSE.length; i += STRONG_SCAN_CONCURRENCY) {
    const batch = STRONG_UNIVERSE.slice(i, i + STRONG_SCAN_CONCURRENCY);
    const built = await Promise.all(batch.map((sym) => buildStrongRow({
      symbol: sym,
      candlesFor,
      perpIntel: perpMap ? (perpMap.get(sym) || null) : null,
    }).catch(() => null)));
    for (const row of built) if (row) rows.push(row);
  }
  return rows;
}

async function _scanStrongBoard() {
  // Fetch perp positioning (funding / OI×Price / taker / L-S) in parallel
  // with a 2.5s hard deadline — honest degrade to cached/null on slow net.
  const perpPromise = getPerpIntelFor(STRONG_UNIVERSE, 2500).catch(() => new Map());
  const perpMap = await perpPromise;
  const baseRows = await _scanStrongUniverse(null, { perpMap });
  const btcRow = baseRows.find(r => r.symbol === 'BTC' && r.ok) || null;
  const btcRegime = extractBtcRegime(btcRow);

  // Depth check ONLY for top 8 strong candidates (bounded 1.8s) to detect
  // near opposing L2 walls & spoof risk without hammering endpoints.
  const topCandidates = [...baseRows]
    .filter(r => r.ok && (r.superScore ?? 0) >= 75)
    .sort((a, b) => (b.superScore ?? 0) - (a.superScore ?? 0))
    .slice(0, 8);
  const depthMap = new Map();
  if (topCandidates.length > 0) {
    const depthBatch = Promise.allSettled(
      topCandidates.map(async (r) => {
        const d = await readDepth('CRYPTO', r.symbol, { ltp: r.ltp, levels: 20, domain: 'USDT' });
        if (d?.ok) depthMap.set(r.symbol, d);
      }),
    );
    let timer = null;
    await Promise.race([
      depthBatch,
      new Promise(resolve => { timer = setTimeout(resolve, 1800); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
  }

  // Re-apply BTC leader regime + L2 depth onto scanned rows (pure math, <1ms).
  const rows = baseRows.map((r) => {
    if (!r?.ok) return r;
    const depth = depthMap.get(r.symbol) || null;
    const hasBtcDelta = Boolean(btcRegime?.available && r.symbol !== 'BTC');
    if (!hasBtcDelta && !depth) return { ...r, btcRegime: r.btcRegime ?? null };
    const enh = scoreStrongEnhancements({
      symbol: r.symbol, side: r.side, ctx: r.context, trig: r.trigger,
      htf: r.htfBias ? { ok: true, htfBias: r.htfBias, agreementPct: r.htfAgreementPct } : null,
      btcRegime, perpIntel: r.perpIntel ? { ok: true, ...r.perpIntel } : null,
      tapeFlow: r.tapeFlow, depth, entry: r.entry, costR: r.costR,
    });
    let nextScore = r.superScore;
    // Only apply the incremental BTC/depth adjustments (perp/tape/macro already scored in buildStrongRow).
    const alreadyCapped = (r.blockers || []).some(b => /capped|ELITE earn-gate|chop|HTF|WAIT PULLBACK|trigger fire|PAKKA|trap|wall/i.test(String(b)));
    const boost = !alreadyCapped && enh.btcAligned === true ? 2 : 0;
    const depthPenalty = Number(enh.depthWallPenalty) || 0;
    const btcMildPenalty = Number(enh.btcPenalty) || 0;
    nextScore = clamp(nextScore + boost + btcMildPenalty + depthPenalty, 1, 99);
    if (enh.hardCap != null && nextScore > enh.hardCap) nextScore = enh.hardCap;
    const newBlockers = [...new Set([...(r.blockers || []), ...enh.blockers])];
    const newDrivers = [...new Set([...(r.drivers || []), ...enh.drivers])].slice(0, 8);
    const tier = superTier(nextScore);
    const strongEligible = (tier === 'ELITE' || tier === 'STRONG');
    return {
      ...r,
      superScore: nextScore,
      tier,
      scoreBand: tier,
      strongEligible,
      autoEligible: strongEligible && newBlockers.length === 0,
      autoBlockers: newBlockers,
      blockers: newBlockers,
      drivers: newDrivers,
      btcRegime: btcRegime ? { side: btcRegime.side, dir: btcRegime.dir, adx: btcRegime.adx, isChop: btcRegime.isChop, aligned: enh.btcAligned } : null,
      depthSummary: depth?.ok ? { spreadPct: depth.spreadPct, imbalanceTop5: depth.imbalanceTop5, imbalanceTop20: depth.imbalanceTop20, spoofRisk: depth.spoofRisk, nearBidWall: depth.nearBidWall, nearAskWall: depth.nearAskWall } : r.depthSummary,
      runnerEligible: enh.runnerEligible,
      recommendedT1ClosePct: enh.recommendedT1ClosePct,
    };
  });

  rows.sort((a, b) => (a.strongEligible === true ? 0 : 1) - (b.strongEligible === true ? 0 : 1) || (b.superScore ?? 0) - (a.superScore ?? 0));
  const strong = rows.filter(r => r.strongEligible === true);
  const counts = {
    rows: rows.length,
    overBar: rows.filter(r => (r.superScore ?? 0) >= STRONG_MIN_SCORE).length,
    eligible: strong.length,
    strong: strong.length,
    fired: rows.filter(r => r.triggerFired === true).length,
    unavailable: rows.filter(r => !r.ok).length,
    perpLoaded: perpMap instanceof Map ? perpMap.size : 0,
    depthChecked: depthMap.size,
  };
  return {
    ok: true,
    market: 'CRYPTO',
    mode: STRONG_MODE,
    label: 'STRONG 15m Deep + 5m Action',
    asOf: Date.now(),
    scanned: rows.length,
    strongCount: strong.length,
    minScore: STRONG_MIN_SCORE,
    btcRegime: btcRegime ? { side: btcRegime.side, dir: btcRegime.dir, adx: btcRegime.adx, isChop: btcRegime.isChop } : null,
    counts,
    rows: rows.slice(0, 12),
    strongRows: strong.slice(0, 12),
    scanRows: rows,
  };
}

/** Full STRONG board: scan universe, score every symbol, top-N STRONG first. */
export async function getStrongBoard({ limit = 6, candlesFor = null, fresh = false } = {}) {
  const maxRows = Math.max(1, Math.min(12, Number(limit) || 6));
  // Test/fixture path: injected candlesFor never touches the cache.
  if (typeof candlesFor === 'function') {
    const rows = await _scanStrongUniverse(candlesFor);
    rows.sort((a, b) => (a.strongEligible === true ? 0 : 1) - (b.strongEligible === true ? 0 : 1) || (b.superScore ?? 0) - (a.superScore ?? 0));
    const strong = rows.filter(r => r.strongEligible === true);
    return {
      ok: true, market: 'CRYPTO', mode: STRONG_MODE, label: 'STRONG 15m Deep + 5m Action',
      asOf: Date.now(), scanned: rows.length, strongCount: strong.length, minScore: STRONG_MIN_SCORE,
      counts: { rows: rows.length, overBar: rows.filter(r => (r.superScore ?? 0) >= STRONG_MIN_SCORE).length, eligible: strong.length, strong: strong.length, fired: rows.filter(r => r.triggerFired === true).length, unavailable: rows.filter(r => !r.ok).length },
      rows: rows.slice(0, maxRows), strongRows: strong.slice(0, maxRows), scanRows: rows,
    };
  }
  if (!fresh && _strongBoardCache.payload && Date.now() - _strongBoardCache.at < STRONG_BOARD_TTL_MS) {
    const p = _strongBoardCache.payload;
    return { ...p, rows: p.rows.slice(0, maxRows), strongRows: p.strongRows.slice(0, maxRows) };
  }
  if (!_strongBoardInflight) {
    _strongBoardInflight = _scanStrongBoard()
      .then((p) => { _strongBoardCache.at = Date.now(); _strongBoardCache.payload = p; return p; })
      .catch(() => null)
      .finally(() => { _strongBoardInflight = null; });
  }
  const payload = await _strongBoardInflight;
  if (!payload) {
    return { ok: false, error: 'strong board scan failed', asOf: Date.now(), rows: [], strongRows: [], scanRows: [], scanned: 0, strongCount: 0 };
  }
  return { ...payload, rows: payload.rows.slice(0, maxRows), strongRows: payload.strongRows.slice(0, maxRows) };
}

/** Test hook — drop the strong-board cache. */
export function __clearStrongBoardCache() { _strongBoardCache.at = 0; _strongBoardCache.payload = null; _strongBoardInflight = null; }

export const STRONG_BOARD_WEIGHTS = {
  context15m: 0.35, trigger5m: 0.30, htf1h4h1d: 0.20, strategies25: 0.15,
  caps: { chop: 78, htfOpposed: 78, counterTrend: 74, exhausted: 72, trap: 64, notPakka: 79, triggerPending: 79, eliteEarn: 84 },
};
