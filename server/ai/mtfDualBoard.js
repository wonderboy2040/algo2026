// ============================================================
// server/ai/mtfDualBoard.js — v21.16.0 MTF SIGNALS BOARD (DUAL-TIMEFRAME)
//                           + SUPERINTELLIGENCE FUSE + AUTO-LINK PLANNER
// ------------------------------------------------------------
// USER SPEC (verbatim intent): "MTF Signals Board (Dual-Timeframe) ko
// superintelligence se upgrade karo — 75+ score wale ACTION/STRONG
// signals ko paper trade / auto trade se link kardo."
//
// YE MODULE TEEN KAAM KARTA HAI:
//
// 1. DUAL-TF BOARD — board ke SAME signals par do alag MODES ka MTF
//    plan chalata hai aur unhe EK ROW me fuse karta hai:
//      INTRADAY : 15m deep (context) + 5m action (trigger)  ← user plan A
//      SWING    : 1h  deep (context) + 15m action (trigger) ← user plan B
//    Har row: board signal + context read + trigger read + full ticket
//    (entry/SL/T1/T2) + TF-fit + cost-in-R + dual/6TF alignment.
//
// 2. SUPERINTELLIGENCE FUSE — ek FINAL score jo pehle kabhi nahi tha:
//      superScore = 0.30·contextTrend(deep TF)
//                 + 0.25·triggerAction(trigger TF)
//                 + 0.20·planConfidence(tradePlanner)
//                 + 0.15·mtfExtended (6TF 1d+4h bias; missing → base me redistribute)
//                 + 0.10·boardBase (board signal ka apna aiScore)
//    + quality gates (MISMATCH cap 70, counter-trend cap 74 — 75+ auto
//      bar ko structurally cross nahi kar sakte), alignment bonus.
//    Tier: ELITE 85+ / STRONG 80+ / ACTION 65+ / WATCH 50+ (superIntel.js).
//
// 3. AUTO-LINK PLANNER — `dualAutoCandidates()` PURE function jo batati
//    hai kaun sa row paper/auto entry ke liye QUALIFY karta hai:
//      score ≥ 75 · side LONG/SHORT · trigger FIRED · tfFit GOOD/OK ·
//      not counter-trend · context+trigger+side teeno aligned (dual
//      confirmation) · plan grade A/B · not overextended · valid SL/T1/T2
//    Har row pe `autoEligible` + `autoBlockers[]` — UI exact reason
//    dikhata hai (koi black box nahi). Execution side (paper/auto)
//    mtfAutoLink.js karta hai — ye module sirf SIFT karta hai.
//
// HONESTY: koi bhi row tabhi banega jab dono TF ke candles resolve
// hon. Data na mile → row `unavailable` (board se chup-chaap gayab
// nahi hota, honest reason ke saath rehta hai).
// ============================================================
// v21.23.1: unused `buildMTFSnapshot` import hata (lint) — 6-TF snapshot
// fuse me optional `snap` param se aata hai (routes caller build karta hai).
import { buildHtfBiasSnapshot, mtfWire6Payload, rawTfCandles, rawTfCandlesUsdt } from './mtf.js';
import { superTier, SUPER_TIERS } from './superIntel.js';
import { buildPlanFromCandles, PLAN_MODES } from './tradePlanner.js';
// v21.32.0 [PHASE A3/A5]: scan-time shadow guard verdicts — ledger row ke
// filtersFired[] me record hote hain taaki counterfactual (blocked vs taken)
// report data accumulate ho. Sirf PURE guards — koi network/exchange call nahi.
import { evaluateRegimeFilter, evaluatePerpVeto } from './tradeGuards.js';
import { evaluateEntryTiming } from './mtfEntryTiming.js';
// v21.33.0 [PHASE C fv:2 / D / E]: decision-grade feature snapshot +
// family classification + hierarchical MTF + meta gate — sab SHADOW.
import { buildFeatureVector } from './lib/featureVector.js';
import { classifySignalFamily, evaluateFamilyFit, evaluateHierarchicalMtf } from './signalFamilies.js';
import { evaluateMetaGate } from './metaModel.js';
// v21.36.0 CLASSIC 29 (v21.36.4: now 25) — regime-weighted 25-strategy consensus cross-check.
import {
  evaluateStrategies, strategyFitScore, compactStrategyConsensus,
} from './lib/strategies/index.js';
// v21.57+ [LAB→COINDX PROMOTION]: Crypto Lab live-ready winners tilt the
// fused superScore ±3 when the 25-strategy consensus fired that winner
// on the trigger TF (soft only — never a hard block; flag-gated OFF by
// default in labPromotion.labPromotionEnabled).
import { promotionDelta } from './labPromotion.js';
// v21.32.0 [PHASE B3]: tick→row latency P50/P95 recorder (honest measurement).
import { latencyRecorder } from './lib/latencyStats.js';
// v21.23.11 MIRROR-SHIELD L2: live-tick stamp forming bar = TRUE newest.
import { ensureAscending } from './lib/candles.js';
import { evaluateMtfRowWithAiGuard, getAiGuardModels } from './llmSentinel.js';
import { feeBreakevenFloor, defaultRoundTripFeePct } from '../exec/sizing.js';
// v21.46.5 [SYMBOL-PROFILES]: per-asset (BTC/ETH/XAU/XAG) entry-quality
// boost + fee-aware TP1/TP2 re-sizing — ADDITIVE only, all enforce gates,
// SL logic, risk caps, position caps, direction certificate untouched.
import { getSymbolProfile, profileEntryBoost, optimizeTpTargets } from './symbolProfiles.js';
import { fetchFuturesPrices } from './futures.js';
import { ensureBybitFutSubscribed } from './bybitFutWs.js';
// v21.46.x [WS-BOOK-FIRST LIVE PRICE] — the live WS book is the SAME source
// the card/SSE price reads (cxBookState, ~1/sec). A leaf module, no cycle.
import { futBookSnapshot } from './cxBookState.js';
import { resolveDirection, checkDirectionLock } from './directionLock.js';
import { classifyRowRegime } from './mtfRegime.js';
import { buildLuxQuantBundle, computeConditionalEdgeStats } from './luxalgoQuant.js';
import { luxalgoStatus, computeLuxalgoAnalyticsSnapshot } from '../mcp/luxalgo.js';
// v21.25.0 DIRECTION CERTIFICATE — one strict shared contract for signal side
// → exchange order side, SL/target geometry and activePos mismatch.
import {
  buildDirectionCertificate, normalizeSide, summarizeBoardDirectionIntegrity,
} from './directionCertificate.js';
import {
  recordMtfBoardScanRow, resolveMtfBoardScanOutcomes, computeMtfDirectionScorecard,
  hydrateMtfLedger, getMtfLedgerSnapshot,
} from './signalLedger.js';
// v21.33.0 [PHASE G2]: MFE-percentile-driven adaptive TP suggestion (SHADOW —
// levels apply NAHI hote, sirf suggestion row me jaati hai; enforce FLAG-HISTORY ke baad).
import { evaluateAdaptiveTargets } from './adaptiveTargets.js';
import { loadMtfRowLedger, saveMtfRowLedger } from './mtfRowLedgerStore.js';
import { computeCryptoTrendFollow, buildCryptoMarketPulse } from './cryptoTrendEngine.js';
import { getPerpIntelFor } from './perpIntel.js';

let _lastForcedLedgerSaveAt = 0;

// v21.25.2: 30-day MTF scorecard restart-safe. Pehle ledger sirf memory me
// tha — server restart par 30d calibration zero ho jati thi aur phase0 audit
// ka `mtf-row-ledger.json` permanently stale rehta tha.
let _mtfLedgerHydrated = false;
export function ensureMtfLedgerHydrated() {
  if (_mtfLedgerHydrated) return;
  _mtfLedgerHydrated = true;
  try {
    const saved = loadMtfRowLedger();
    hydrateMtfLedger(saved.rows, {
      lastLogAt: saved.lastLogAt,
      lastResolveAt: saved.lastResolveAt,
    });
  } catch { /* read-only / corrupt file — memory-only mode */ }
}
/** Test hook — next board build re-reads the persisted ledger. */
export function __resetMtfLedgerHydrationForTests() { _mtfLedgerHydrated = false; }
/** v21.35.0 [F-8 DURABLE BOOT-RESTORE]: durableBootRestoreAll ne local
 *  mtf-row-ledger.json restore kiya ho to hydration-flag reset karo — agli
 *  board scan restored rows ko hydrateMtfLedger me utha legi (ledger.js ke
 *  __reloadLedgerForBoot jaisa hi pattern). */
export function __reloadMtfRowLedgerForBoot() { _mtfLedgerHydrated = false; }

/** v21.18.0 USER SPEC: dual-timeframe modes on the integrated board:
 *   • PRIMARY_5M : 5m deep (context) + 5m action (trigger) — default ultra-fast
 *   • INTRADAY   : 15m deep + 5m action
 *   • SWING      : 1h deep + 15m action
 *   • SCALP      : 5m deep + 1m action — ultra-fast entry
 */
export const DUAL_BOARD_MODES = Object.freeze(['PRIMARY_5M', 'INTRADAY', 'SWING', 'SCALP']);
/** v21.20.0 USER SPEC: Keep ONLY the Top 6 Deep-Trend (LONG or SHORT) symbols on the MTF Signals Board. */
export const TOP_DEEP_TREND_LIMIT = 6;

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** Maps the 6-TF engine's htfBias/consensus to the −1/0/+1 space. */
function dirOfBias(bias) {
  const b = String(bias || '').toUpperCase();
  return b === 'BULLISH' ? 1 : b === 'BEARISH' ? -1 : b === 'NEUTRAL' ? 0 : null;
}

// ------------------------------------------------------------
// 1) PURE FUSE — dual-TF + superintelligence scoring
// ------------------------------------------------------------
/**
 * @param {object} p
 *  symbol, market
 *  boardSig     the board signal row (may be null when the symbol is not on the board)
 *  plan         tradePlanner output (buildPlanFromCandles / getTradePlan)
 *  snap         MTF-6 snapshot (may be null — then the 0.15 weight redistributes)
 *  modeId       'INTRADAY' | 'SWING' | 'SCALP'
 */
/**
 * v21.26.3 [ONE AI SCORE]: the AUTHORITATIVE main-board AI snapshot — exactly
 * the same `superIntel.aiScore` + `superIntel.tier` pair the DEEP ENSEMBLE
 * modal renders. The MTF `superScore` is a separate fused timing metric and
 * must never be presented as "the AI score". Both surfaces read this shape,
 * so a symbol can no longer show 83 in DEEP and 99 in the MTF board.
 */
export function mainAiSnapshot(boardSig) {
  if (!boardSig) return null;
  // A sideless candidate stub (`{ symbol, market, side: null }`) is NOT a
  // board signal — treat it like absence so callers don't show UNKNOWN/0.
  if (boardSig.side !== 'LONG' && boardSig.side !== 'SHORT') return null;
  return {
    side: boardSig.side ?? null,
    aiScore: boardSig.superIntel?.aiScore ?? null,
    aiTier: boardSig.superIntel?.tier ?? null,
    grade: boardSig.grade ?? null,
    confidence: boardSig.confidence ?? null,
    winProb: (boardSig.superIntel?.winProb && typeof boardSig.superIntel.winProb === 'object') ? {
      verdict: boardSig.superIntel.winProb.verdict ?? null,
      pWin: boardSig.superIntel.winProb.pWin ?? null,
      evR: boardSig.superIntel.winProb.evRealisticR ?? boardSig.superIntel.winProb.evR ?? null,
      calibrated: !!boardSig.superIntel.winProb.calibrated,
    } : null,
  };
}

export function fuseDualTf({ symbol, market, boardSig = null, plan = null, snap = null, modeId = 'PRIMARY_5M', strategyConsensus = null, trendFollow = null, luxQuant = null }) {
  let side = normalizeSide(plan?.side);
  let dir = side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0;
  const boardSideMatches = !boardSig?.side || !side || String(boardSig.side).toUpperCase() === side;
  const baseScore = (() => {
    if (!boardSideMatches) return null;
    const s = boardSig?.superIntel?.aiScore;
    const n = Number(s);
    return Number.isFinite(n) ? clamp(n, 1, 99) : null;
  })();
  const trendDir = plan?.context?.dir ?? null;          // deep TF read
  const trigDir = plan?.trigger?.dir != null
    ? plan.trigger.dir
    : (plan?.trigger?.broke ? dir : 0);
  const trendScore = plan?.context?.score ?? null;      // 0-100
  const trigScore = plan?.trigger?.score ?? null;       // 0-100
  const planConf = plan?.confidence ?? null;
  const ext = snap?.ok ? dirOfBias(snap.htfBias) : null; // 1d+4h bias
  const counterHtf = Boolean(dir !== 0 && ext != null && ext === -dir);

  // Component contributions (weights re-normalize when a source is missing)
  // v21.19.0 FIX: extendedBias must be direction-aligned (`ext * dir > 0` → 78,
  // `ext * dir < 0` → 22) so SHORT setups with BEARISH 1d+4h bias get 78 instead of 22!
  const comps = [];
  if (trendScore != null) comps.push({ k: 'contextTrend', w: 0.30, v: trendScore });
  if (trigScore != null) comps.push({ k: 'triggerAction', w: 0.25, v: trigScore });
  if (planConf != null) comps.push({ k: 'planConfidence', w: 0.20, v: planConf });
  if (ext != null) {
    const extV = dir !== 0 ? (ext * dir > 0 ? 78 : ext * dir < 0 ? 22 : 50) : (ext > 0 ? 78 : ext < 0 ? 22 : 50);
    comps.push({ k: 'extendedBias', w: 0.15, v: extV });
  }
  if (baseScore != null) comps.push({ k: 'boardBase', w: 0.10, v: baseScore });
  const wSum = comps.reduce((a, c) => a + c.w, 0) || 1;
  let score = comps.reduce((a, c) => a + c.w * c.v, 0) / wSum;

  const drivers = [];
  const gates = [];

  // ---- alignment bonus: context AND trigger AND extended all with the side ----
  const dualAligned = dir !== 0 && trendDir === dir && trigDir === dir;
  const tripleAligned = dualAligned && ext === dir;
  const earlyIgnition = Boolean((plan?.context?.earlyIgnition || plan?.trigger?.earlyIgnition)
    && !plan?.context?.exhausted && !plan?.trigger?.reversalRisk
    && !plan?.context?.lateIntoSupply && !plan?.trigger?.lateIntoSupply
    && !plan?.trigger?.overextended);
  const lateIntoSupply = Boolean(plan?.context?.lateIntoSupply || plan?.trigger?.lateIntoSupply);
  const reversalRisk = Boolean(plan?.trigger?.reversalRisk || plan?.context?.exhausted || plan?.trigger?.opposingFlow);
  const tfAvail = Boolean(trendFollow?.available);
  const tfDir = tfAvail ? Number(trendFollow.dir || 0) : 0;
  const trendFollowConflict = Boolean(tfAvail && dir !== 0 && tfDir === -dir);
  const trendFollowChop = Boolean(tfAvail && trendFollow.isChop);
  const trendFollowCounterAnchor = Boolean(tfAvail && dir !== 0 && tfDir === dir && trendFollow.counterAnchor === true);
  const trendEntryTiming = tfAvail ? (trendFollow.entryTiming || null) : null;
  const trendFollowLate = Boolean(trendEntryTiming?.isLateOrExhausted === true);
  const trendFollowWaitPullback = Boolean(
    tfAvail && dir !== 0 && tfDir === dir && trendEntryTiming?.action === 'WAIT_PULLBACK',
  );
  const weakAdxChop = Boolean(
    plan?.context?.adx != null && plan.context.adx < 15
    && !plan?.context?.squeezeFired && !trendFollow?.isSqueezeBreakout
    && (!tfAvail || (trendFollow?.efficiencyRatio ?? 0) < 0.42),
  );
  if (dualAligned) { score += 4; drivers.push('dual-TF confirm: context+trigger aligned (+4)'); }
  if (tripleAligned) { score += 2; drivers.push('1d+4h extended bias bhi aligned (+2)'); }
  if (dualAligned && earlyIgnition) { score += 5; drivers.push('⚡ ultra-fast early trend ignition: EMA5/9/20 + MACD velocity (+5)'); }

  // ---- quality gates (all HARD caps — auto bar 75 ko structurally block) ----
  let cap = null;
  const fit = plan?.tfFit?.verdict;
  // v21.47.1 [ULTRA-FAST 5M DUAL-SIDE RULE LANE (MTF_DUAL_ULTRA5M)]:
  // FreeLLMAPI on ho ya off — agar 5m structure apne aap saaf hai (context+trigger
  // same side, trigger fired, TF-fit GOOD/OK, koi trap/wall/reversal/chase nahi,
  // 8 institutional indicators me 5+ aligned) to wo pure RULE-BASED strong signal
  // hai. Ultra-fast lane me aise clean 5m setup pe counter-HTF 58-cap na lage (85 ho)
  // taaki DONO SIDES (LONG/SHORT) ke ultra-fast real-time trade fire kar sakein.
  // Safety rails (SL, risk cap, position cap, direction cert, live IP) badalti nahi.
  // v21.53.4 [ULTRA-FAST ON BY DEFAULT]: pehle MTF_DUAL_ULTRA5M=false tha —
  // pure-rule clean 5m setup bhi HTF/missing-AI blockers me atka rehta tha,
  // isliye board hamesha move khatam hone par late bolta tha. Ab default
  // ON hai; sirf explicit MTF_DUAL_ULTRA5M=0/false/off se band hoga.
  const _ultra5mRaw = String(process.env.MTF_DUAL_ULTRA5M || '').toLowerCase();
  const _ultra5m = !_ultra5mRaw || !['0', 'false', 'off', 'no', 'disabled'].includes(_ultra5mRaw);
  const _w8pre = (() => { const w = plan?.worldIndicators; return w ? Math.min(8, Number(w?.aligned8Count ?? w?.alignedCount) || 0) : 0; })();
  const ultraClean5m = _ultra5m && dir !== 0 && dualAligned && !!plan?.triggerFired
    && (fit === 'GOOD' || fit === 'OK')
    && !plan?.trapVeto && !plan?.zoneWallVeto
    && !reversalRisk
    && !plan?.trigger?.opposingFlow
    && !plan?.trigger?.overextended
    && !trendFollowConflict
    && !trendFollowChop
    && !trendFollowCounterAnchor
    && !trendFollowLate
    && !trendFollowWaitPullback
    && !weakAdxChop
    && _w8pre >= 5;
  if (fit === 'MISMATCH') { cap = 70; gates.push('TF-fit MISMATCH — score capped 70'); }
  else if (fit === 'STRETCH') { score -= 6; drivers.push('TF-fit STRETCH (−6)'); }
  if (plan?.counterTrend) {
    cap = cap == null ? 74 : Math.min(cap, 74);
    gates.push('counter-trend — capped 74 (auto bar clear nahi kar sakta)');
  }
  if (counterHtf) {
    if (ultraClean5m) {
      cap = cap == null ? 85 : Math.min(cap, 85);
      gates.push(`ultra-fast 5m: HTF counter-trend allowed on clean 5m structure (capped 85) — HTF ${snap?.htfBias}`);
    } else {
      score -= 10;
      cap = cap == null ? 58 : Math.min(cap, 58);
      gates.push(`1d+4h HTF bias ${snap?.htfBias} side ${side} ke against — counter-HTF veto, capped 58 (auto + live bar)`);
    }
  }
  if (plan?.trigger?.opposingFlow) {
    cap = cap == null ? 58 : Math.min(cap, 58);
    gates.push('action-TF opposing context trend — capped 58 (WATCH)');
  }
  if (plan?.trigger?.reversalRisk) {
    cap = cap == null ? 58 : Math.min(cap, 58);
    score -= 10;
    gates.push('action-TF reversal/rejection wick risk — capped 58 (WATCH)');
  } else if (plan?.context?.exhausted) {
    cap = cap == null ? 64 : Math.min(cap, 64);
    score -= 8;
    gates.push(`deep-TF ${lateIntoSupply ? 'late into overhead supply / exhausted' : 'move exhausted/stretched'} — capped 64 (WATCH)`);
  } else if (lateIntoSupply) {
    // v21.53.0 [ROOM-TO-EXTREME]: fallback when the context read did not
    // stamp `exhausted` (e.g. cached/partial plan). Buying the last ~18% of
    // the prior 36-bar range under resistance after >=1.25 ATR of travel is
    // structurally late — never an ELITE chase.
    cap = cap == null ? 64 : Math.min(cap, 64);
    score -= 8;
    gates.push('late into prior range extreme / overhead supply — capped 64 (WATCH)');
  }
  if (trendDir != null && dir !== 0 && trendDir !== dir) { score -= 8; drivers.push('deep-TF context side ke against (−8)'); }
  if (dir !== 0 && trigDir === -dir) { score -= 10; drivers.push('action-TF flow side ke against (−10)'); }
  if (plan?.trigger?.overextended) { score -= 6; drivers.push('entry overextended (−6)'); }
  if (plan?.context?.adx != null && plan.context.adx < 15) {
    if (weakAdxChop) {
      score -= 10;
      cap = Math.min(cap ?? 99, 74);
      gates.push(`⚠ ADX ${Math.round(plan.context.adx)} < 15 weak/choppy range — capped ≤74 (auto blocked)`);
    } else {
      score -= 4;
      drivers.push(`ADX ${Math.round(plan.context.adx)} weak/range (−4)`);
    }
  }
  if (plan?.costs?.costR != null && plan.costs.costR > 0.3) { score -= 3; drivers.push(`cost ${plan.costs.costR.toFixed(2)}R bhaari (−3)`); }
  // v21.16.0 SUPERINTEL: board ka calibrated P(win)/EV block (winProb.js —
  // ledger-calibrated) fuse me leta hai. Sirf tab jab present ho (crypto/
  // futures perp signals) — India equities par absent, koi penalty nahi.
  const wp = boardSideMatches ? (boardSig?.superIntel?.winProb || null) : null;
  if (wp && wp.verdict === 'EDGE') { score += 3; drivers.push(`P(win) EDGE (+3) — ${wp.pWin}% win · EV ${wp.evRealisticR ?? wp.evR}R`); }
  else if (wp && wp.verdict === 'NO-EDGE') { score -= 5; drivers.push(`P(win) NO-EDGE (−5) — ${wp.pWin}% win · EV ${wp.evRealisticR ?? wp.evR}R`); }
  // TOP AI AGENTS + SVA + FREELMAPI COUNCIL FUSE:
  const rawSva = boardSig?.verify || boardSig?.sva || null;
  const rawSvaAct = String(rawSva?.action || '').toUpperCase();
  const sva = boardSideMatches ? rawSva : null;
  const svaAct = String(sva?.action || '').toUpperCase();
  if (sva && (svaAct === 'CONFIRM' || (side === 'LONG' && svaAct === 'STRONG_BUY') || (side === 'SHORT' && svaAct === 'STRONG_SELL')) && (!sva.finalCall || String(sva.finalCall).toUpperCase() === side)) {
    score += 2; drivers.push(`SVA 10-check ${svaAct} ${sva.score ? Math.round(sva.score) : ''}% (+2)`);
  } else if (sva && (sva.veto || svaAct === 'AVOID' || svaAct === 'REJECT')) {
    score -= 6; drivers.push('SVA verifier VETO (−6)');
  }
  const rawCouncilV = String(boardSig?.aiCouncil?.verdict || boardSig?.aiConfirm?.verdict || '').toUpperCase();
  const councilV = boardSideMatches ? rawCouncilV : '';
  const councilModel = boardSig?.aiCouncil?.model || boardSig?.aiConfirm?.model || 'local';
  if (councilV && (councilV === side || councilV === 'AGREE' || councilV === 'CONFIRM')) {
    score += 2; drivers.push(`AI Council / FreeLLMAPI (${councilModel}) CONFIRM (+2)`);
  } else if (councilV === 'AVOID' || councilV === 'DISAGREE' || councilV === 'SKIP') {
    score -= 5; drivers.push(`AI Council / FreeLLMAPI ${councilV} (−5)`);
  }

  // ---- v21.36.0 29-CLASSIC-STRATEGY CONSENSUS (regime-weighted) ----
  // The strategy engine is an INDEPENDENT cross-check on the plan side:
  // aligned consensus adds a bounded bonus; a high-conviction opposite
  // consensus subtracts and (≥75) caps the row at WATCH. Neutral/low-
  // conviction reads never move the score — silence is not opposition.
  const strat = strategyConsensus?.ok ? strategyConsensus : null;
  let strategyFit = 'NEUTRAL';
  if (strat) {
    if (dir === 0 || !strat.side) {
      strategyFit = strat.side ? 'DIVERGENT' : 'NEUTRAL';
    } else if (strat.side === side) {
      const bonus = strategyFitScore(strat, side);
      if (bonus > 0) {
        score += bonus;
        drivers.push(`25-strategy consensus ${strat.votesFor}/${strat.readyCount} ${side} ${strat.confidence}% (+${bonus})`);
      }
      strategyFit = 'CONFIRM';
    } else {
      const penalty = -strategyFitScore(strat, side);
      strategyFit = 'CONFLICT';
      if (penalty > 0) score -= penalty;
      if (strat.confidence >= 75) {
        cap = cap == null ? 64 : Math.min(cap, 64);
        gates.push(`25-strategy consensus ${strat.side} ${strat.confidence}% vs MTF ${side} — capped 64`);
      } else if (penalty > 0) {
        drivers.push(`25-strategy consensus ${strat.side} ${strat.confidence}% vs MTF ${side} (−${penalty})`);
      }
    }
  }

  // v21.57+ [LAB→COINDX PROMOTION]: Crypto Lab live-ready winners tilt the
  // fused score ±3 when the strategy fired on the trigger TF in the row's
  // direction (or opposed it). Soft only — applied AFTER the strategy
  // consensus block but BEFORE the final clamp, so quality caps still
  // bind; flag-gated (AI_LAB_PROMOTION, default OFF → delta 0).
  // Promotion is applied to the trigger TF (the lab-validated entry
  // frame for PRIMARY_5M/INTRADAY/SCALP; 15m for SWING).
  let labPromotion = null;
  if (strat && dir !== 0 && ['CRYPTO', 'FUTURES', 'METALS'].includes(String(market || '').toUpperCase())) {
    try {
      const dirById = {};
      for (const v of strat.votes || []) {
        if (v && v.id && Number(v.dir) !== 0) dirById[v.id] = Number(v.dir);
      }
      const promo = promotionDelta({
        symbol: String(symbol || '').toUpperCase(),
        timeframe: plan?.trigger?.tf || modeId,
        sideSign: dir,
        dirById,
      });
      if (promo && promo.delta !== 0 && Array.isArray(promo.hits) && promo.hits.length) {
        labPromotion = promo;
        score += promo.delta;
        drivers.push(`★ LAB PROMOTION ${promo.delta > 0 ? '+' : ''}${promo.delta} — ${promo.hits.map(h => `${h.strategy} (${h.timeframe}) ${h.relation}`).join(', ')}`);
      }
    } catch { /* promotion is advisory — a bad table never breaks the fuse */ }
  }

  // ---- P0 DIRECTION GUARDS (audit/direction-guards) -------------------------
  // (a) Board ensemble ne OPPOSITE side bola → MTF side se takrao. Pehle sirf baseScore
  //     null hota tha, koi blocker nahi → LONG ELITE row board ke SHORT 90 ke saath bhi auto-eligible.
  const boardSideRaw = String(boardSig?.side || '').toUpperCase();
  const boardOpposes = (boardSideRaw === 'LONG' || boardSideRaw === 'SHORT')
    && (side === 'LONG' || side === 'SHORT') && boardSideRaw !== side;
  // (b) SVA ka FLIP verdict (finalCall = opposite) pehle ignore hota tha.
  const svaFinal = String(rawSva?.finalCall || '').toUpperCase();
  const svaOpposes = Boolean(rawSva) && (rawSvaAct === 'FLIP' || ((svaFinal === 'LONG' || svaFinal === 'SHORT') && svaFinal !== side));
  // (c) AI Council hard-disagree (AVOID/DISAGREE/SKIP) sirf −5 tha, blocker nahi.
  const councilHardNo = rawCouncilV === 'AVOID' || rawCouncilV === 'DISAGREE' || rawCouncilV === 'SKIP';

  // v21.44.5 [HARD DIRECTION MISMATCH BLOCKER]: agar context TF aur trigger TF
  // ki direction bilkul opposite ho (LONG context + SHORT trigger ya vice versa),
  // to wo signal WRONG side pe jata hai — sirf score cap se kaam nahi chalta.
  // Yeh hard blocker: auto-eligible FALSE, side NULL, score cap 50 (NEUTRAL).
  const contextDir = plan?.context?.dir ?? null;
  const triggerDir = plan?.trigger?.dir ?? null;
  const directionMismatch = (side === 'LONG' || side === 'SHORT')
    && contextDir != null && triggerDir != null
    && contextDir !== 0 && triggerDir !== 0
    && contextDir !== triggerDir;
  if (boardOpposes) { score -= 12; cap = cap == null ? 64 : Math.min(cap, 64); gates.push(`board ensemble ${boardSideRaw} bol raha hai, MTF ${side} — direction conflict, capped 64`); }
  if (svaOpposes)   { score -= 8;  cap = cap == null ? 64 : Math.min(cap, 64); gates.push('SVA verifier FLIP/opposite call — capped 64'); }
  if (directionMismatch) {
    cap = 50;
    gates.push(`⛔ HARD DIRECTION MISMATCH: context TF ${contextDir === 1 ? 'LONG' : 'SHORT'} vs trigger TF ${triggerDir === 1 ? 'LONG' : 'SHORT'} — opposite directions, BLOCKED`);
  }

  const agree = boardSideMatches ? Number(boardSig?.agreement ?? 0) : 0;
  const voters = boardSideMatches ? Number(boardSig?.voters ?? boardSig?.participating ?? 0) : 0;
  if (agree >= 0.78 && voters >= 8) {
    score += 2; drivers.push(`Top AI Agents ${voters} seats ${Math.round(agree * 100)}% agree (+2)`);
  }
  // v21.22.0 PURE 8 INSTITUTIONAL TOP INDICATORS CONFLUENCE
  // (1. SMC, 2. Liquidity Sweep/Trap, 3. Volume Profile, 4. FVG, 5. ICT, 6. EMA Ribbon, 7. Supply/Demand, 8. Price Action)
  const worldInd = plan?.worldIndicators || null;
  // v21.23.2 HONESTY RESTORE (port regression): worldInd missing par GUESSED
  // aligned8Count (dualAligned ? 7 : 5) fabrication wapas aa gayi thi (v21.24.0
  // audit P2-4 ne hatai thi, port ne v21.23.1 code se replace kar diya). Ab
  // null = institutional confluence UNVERIFIED — directionVerified false
  // rehta hai, heuristic confluence % bhi fabricate nahi hota. Production
  // planner hamesha worldIndicators deta hai; sirf partial/synthetic plans
  // me absent rehta hai (wahan honest unverified > jhoothe 7/8).
  const worldAligned8Raw = worldInd != null
    ? Math.min(8, Number(worldInd?.aligned8Count ?? worldInd?.alignedCount) || 0)
    : null;
  const worldAligned8Count = worldAligned8Raw; // number | null
  const worldAlignedCount = worldAligned8Raw;
  const trapVeto = Boolean(plan?.trapVeto || worldInd?.trapVeto);
  const zoneWallVeto = Boolean(plan?.zoneWallVeto || worldInd?.zoneWallVeto);
  // v21.53.1 [HTF GATE — measured]: 3-din ledger me PAKKA-verified rows
  // unverified se WORSE the (T1 22.3% vs 29.8%, avgR −0.13 vs −0.01) —
  // verification sirf counterHtf (1d+4h) dekh raha tha, 1h HTF vote hi
  // missing tha (mtf.js ab 1h+4h+1d vote karta hai). HTF-aligned verified
  // rows hi PAKKA hain: snap present ho to directional HTF side ke hisaab
  // se hona chahiye (NEUTRAL/flat HTF nahi rokta — early-ignition
  // exemption, jaisa full-confluence gate v21.47.2 me bhi); sirf
  // directional HTF ke against hi block. Snap absent = unmeasured (gate
  // skip, purana redistribute behavior — production me snap hamesha fetch
  // hota hai). Ultra-clean 5m lane apna alag bypass rakhti hai.
  const htfAligned = ext == null || ext === 0 || (dir !== 0 && ext * dir > 0);
  // v21.53.4 [ULTRA ≠ CONFLICT BYPASS]: ultra-clean 5m sirf HTF-lag /
  // FreeLLMAPI-missing ko bypass karta hai. Genuine ENGINE conflicts —
  // board ensemble opposite, SVA FLIP, council hard-no, direction-lock —
  // kabhi bypass nahi hote; wo har lane par hard block rahe hain.
  const genuineConflict = boardOpposes || svaOpposes || councilHardNo;
  const directionVerified = Boolean(
    (ultraClean5m && !genuineConflict)
    || ((side === 'LONG' || side === 'SHORT') &&
      dualAligned &&
      !plan?.counterTrend &&
      !reversalRisk &&
      !trapVeto &&
      !zoneWallVeto &&
      !genuineConflict &&
      htfAligned &&
      worldAligned8Count >= 5)
  );

  // Cross-engine symbol direction lock check (Phase 2.1)
  const dirResolution = resolveDirection({
    plan,
    boardSig,
    sva: rawSva,
    council: boardSig?.aiCouncil || boardSig?.aiConfirm || null,
    mtf6: snap,
    symbol,
    dualAligned,
    worldAligned8Count,
    trapVeto,
    zoneWallVeto,
    reversalRisk,
  });
  const lockCheck = symbol && (side === 'LONG' || side === 'SHORT') ? checkDirectionLock(symbol, side) : { allowed: true, conflict: false };
  const lockOpposes = Boolean(lockCheck && !lockCheck.allowed);
  if (lockOpposes) {
    score -= 12;
    cap = cap == null ? 64 : Math.min(cap, 64);
    gates.push(`${lockCheck.reason} �?" capped 64`);
  }
  if (dirResolution.mtf6Opposes) {
    if (ultraClean5m) {
      cap = cap == null ? 85 : Math.min(cap, 85);
      gates.push(`ultra-fast 5m: MTF-6 HTF disagreement allowed on clean 5m structure (capped 85)`);
    } else {
      score -= 12;
      cap = cap == null ? 64 : Math.min(cap, 64);
      gates.push(`MTF-6 bias ${snap?.htfBias || snap?.consensus || 'opposite'} against ${side} - conflict, capped 64`);
    }
  }

  if (trapVeto) {
    score -= 18;
    cap = Math.min(cap ?? 99, 58);
    drivers.push('⚠ Liquidity Sweep / Bull-Bear Trap VETO (−18, capped ≤58)');
  }
  if (zoneWallVeto) {
    score -= 12;
    cap = Math.min(cap ?? 99, 60);
    drivers.push('⚠ Fresh Supply/Demand Wall VETO (−12, capped ≤60)');
  }
  if (trendFollowConflict) {
    score -= 14;
    cap = Math.min(cap ?? 99, 58);
    gates.push(`⛔ TREND CONFLICT: Signal ${side} vs Real-Time Trend-Follow ${trendFollow.verdict} — capped ≤58 (blocked)`);
  } else if (trendFollowChop) {
    score -= 5;
    cap = Math.min(cap ?? 99, 74);
    gates.push('⚠ Sideways Chop (low ER/ADX) — capped ≤74 (auto blocked)');
  } else if (trendFollowCounterAnchor) {
    score -= 6;
    cap = Math.min(cap ?? 99, 74);
    gates.push('⏳ Anchor SuperTrend opposite — wait for 5m+15m alignment (capped ≤74)');
  } else if (trendFollowLate) {
    score -= 8;
    cap = Math.min(cap ?? 99, 72);
    gates.push(`🛑 LATE / EXHAUSTED ENTRY: ${trendEntryTiming?.exhaustionReasons?.[0] || 'trend extended'} — capped ≤72 (reversal risk)`);
  } else if (trendFollowWaitPullback) {
    score -= 4;
    cap = Math.min(cap ?? 99, 74);
    gates.push(`⏳ WAIT PULLBACK: ${trendEntryTiming?.headline || 'extended from EMA21/VWAP'} — capped ≤74 (enter on retest)`);
  } else if (tfAvail && dir !== 0 && tfDir === dir && !reversalRisk && !trapVeto && !zoneWallVeto) {
    if (trendFollow.isSqueezeBreakout) {
      score += 2;
      drivers.push('💥 TTM Squeeze Breakout + Trend Follow (+2)');
    }
    if (trendEntryTiming?.allowAutoEntry) {
      score += 2;
      drivers.push(`🎯 ${trendEntryTiming.action === 'PULLBACK_READY' ? 'Pullback-Reclaim' : 'Fresh Breakout'} Entry Timing (+2)`);
    }
  }
  if (worldInd != null && !directionVerified) {
    cap = Math.min(cap ?? 99, 74);
  }
  // v21.53.1 [HTF CAP]: sirf DIRECTIONAL HTF ke against → 74 cap.
  // Flat/NEUTRAL HTF pe cap nahi (early ignition ko rokna galat hota hai);
  // snap unavailable bhi nahi rokta — directionVerified gate upar usi ko
  // fail-closed rakhta hai (PAKKA nahi, cap nahi).
  if (snap?.ok && ext !== null && ext !== 0 && !htfAligned && !ultraClean5m) {
    cap = Math.min(cap ?? 99, 74);
    gates.push(`HTF (1h/4h/1d) ${snap?.htfBias} — ${side} ke against, capped ≤74`);
  }
  if (dualAligned && worldAligned8Count >= 6 && !plan?.counterTrend && !reversalRisk && !trapVeto && !zoneWallVeto) {
    const wBonus = worldAligned8Count >= 7 ? 5 : 3;
    score += wBonus;
    drivers.push(`🏆 Top 8 Institutional Indicators (${worldAligned8Count}/8 Aligned) (+${wBonus})`);
  }
  if (plan?.trigger?.pullbackReclaim && dualAligned && !reversalRisk && !trapVeto && !zoneWallVeto) {
    score += 3;
    drivers.push('🎯 Institutional EMA/VWAP Pullback-Reclaim Entry (+3)');
  }
  if (plan && plan.alignedWithContext === false && !plan.counterTrend) { score -= 3; drivers.push('context flat/mixed (−3)'); }
  // v21.52.0 [SCORE CALIBRATION]: prevent low-volume/sub-22 ADX breakouts and
  // narrow fee-drag setups from inflating straight to score 95-99 ELITE.
  if (plan?.ok && plan.trigger?.volRatio != null && plan.trigger.volRatio < 1.0 && !plan.trigger?.pullbackReclaim && !plan.context?.squeezeFired && (plan.context?.adx ?? 25) < 22) {
    cap = cap == null ? 82 : Math.min(cap, 82);
    drivers.push(`low-vol setup (${plan.trigger.volRatio}× < 1.0×) — capped ≤82 (no ELITE inflation)`);
  }
  // v21.53.2 [FEE-DRAGGED T1 HARD GATE — measured]: paper history me T1
  // hit hone par bhi netRR<0.70 setups fees me dhal jaate the. netRR<0.85
  // par STRONG/ELITE (80+) cap — T1 ka reward fee ke baad risk se kam
  // hona structurally negative-expectancy trade hai.
  if (plan?.ok && plan.plan?.netRR?.t1 != null && plan.plan.netRR.t1 < 0.85) {
    score -= 5;
    cap = cap == null ? 78 : Math.min(cap, 78);
    drivers.push(`fee-dragged T1 netRR ${plan.plan.netRR.t1} < 0.85 (−5, capped ≤78)`);
  }
  // v21.55.0 + v21.56.x [LUXALGO QUANT & MCP LAB CONFLUENCE]: integrate all 4
  // LuxAlgo pillars (Market Structure BOS/CHoCH + OB/FVG/OTE, Linear R² Channel &
  // Squeeze, Session ORB/IB/PDH-PDL Sweep, Conditional Empirical Edge Wilson CI)
  // to elevate high-win-rate setups cleanly and veto traps/squeeze-chop.
  const lq = luxQuant || trendFollow?.luxQuant || null;
  let luxSummary = null;
  if (lq?.available && dir !== 0) {
    const ch = lq.channel || {};
    const st = lq.structure || {};
    const sess = lq.session || {};
    const edge = lq.edge || null;
    const fk = lq.fakeout || st.fakeout || null;
    const stZone = st.zone ?? st.dealingRange?.zone ?? null;
    const stEqPct = st.eqPct ?? st.dealingRange?.posPct ?? null;
    const stInOte = Boolean(st.inOte || (typeof stZone === 'string' && stZone.includes('OTE')));
    const stEvent = st.event ?? st.swingEvent?.type ?? st.internalEvent?.type ?? null;
    const stObBull = Boolean(st.obBull ?? st.bullOb?.inRetest);
    const stObBear = Boolean(st.obBear ?? st.bearOb?.inRetest);
    const stFvgBull = Boolean(st.fvgBull ?? (st.activeBullFvg && Math.abs(st.activeBullFvg.distPct ?? 9) <= 0.8));
    const stFvgBear = Boolean(st.fvgBear ?? (st.activeBearFvg && Math.abs(st.activeBearFvg.distPct ?? 9) <= 0.8));
    const sessSweepSide = sess.sweepSide ?? (
      (sess.pdhPdlSweep === 'PDL_BULL_SWEEP' || sess.fakeoutSide === 'BEAR_TRAP') ? 'BULL'
        : ((sess.pdhPdlSweep === 'PDH_BEAR_SWEEP' || sess.fakeoutSide === 'BULL_TRAP') ? 'BEAR' : null)
    );
    const sessSweepEvent = sess.sweepEvent ?? sess.pdhPdlSweep ?? sess.fakeoutSide ?? null;
    const swingOpp = Boolean(st.swingDir && st.swingDir === -dir);
    const zStretched = Boolean(ch.isStretched && ((dir === 1 && (ch.zScore ?? 0) >= 1.95) || (dir === -1 && (ch.zScore ?? 0) <= -1.95)));
    let luxDelta = 0;
    const luxReasons = [];

    if (swingOpp && zStretched && !ch.squeezeFired) {
      luxDelta -= 6;
      cap = cap == null ? 74 : Math.min(cap, 74);
      const why = `⚠ LuxAlgo stretched Z=${ch.zScore} against swing structure — anti-trap cap ≤74`;
      gates.push(why);
      luxReasons.push(`Anti-trap Z=${ch.zScore}`);
    } else if (st.mtfAligned && st.swingDir === dir && !ch.isStretched) {
      const b = (ch.r2Trend ?? 0) >= 0.45 ? 3 : 2;
      luxDelta += b;
      luxReasons.push(`Structure+MTF ${stEvent || 'ALIGN'}${ch.r2Trend != null ? ` R²=${ch.r2Trend}` : ''}`);
      drivers.push(`📐 LuxAlgo Structure+Channel${ch.r2Trend != null ? ` R²=${ch.r2Trend}` : ''} (+${b})`);
    } else if (swingOpp && !st.mtfAligned) {
      luxDelta -= 3;
      luxReasons.push('Counter-swing BOS/CHoCH');
      gates.push('⚠ LuxAlgo counter-swing structure mismatch (−3)');
    }

    if (fk?.detected) {
      if ((dir === 1 && fk.kind === 'BULL_TRAP') || (dir === -1 && fk.kind === 'BEAR_TRAP')) {
        luxDelta -= 4;
        cap = cap == null ? 74 : Math.min(cap, 74);
        luxReasons.push(`Trap ${fk.kind}`);
        gates.push(`🪤 LuxAlgo ${fk.kind} fakeout chase — anti-trap cap ≤74`);
      } else if ((dir === 1 && fk.kind === 'BEAR_TRAP') || (dir === -1 && fk.kind === 'BULL_TRAP')) {
        luxDelta += 2;
        luxReasons.push(`Reclaim ${fk.kind}`);
        drivers.push(`⚡ LuxAlgo Sweep Reclaim ${fk.kind} (+2)`);
      }
    }

    const inFavorableZone = (dir === 1 && ((stEqPct ?? 50) <= 45 || stInOte))
      || (dir === -1 && ((stEqPct ?? 50) >= 55 || stInOte));
    const obFvgMatch = (dir === 1 && (stObBull || stFvgBull)) || (dir === -1 && (stObBear || stFvgBear));
    if (inFavorableZone && obFvgMatch) {
      luxDelta += 2;
      luxReasons.push(stInOte ? 'OTE + OB/FVG' : `${stZone || 'Zone'} + OB/FVG`);
      drivers.push(`📐 LuxAlgo ${stInOte ? 'OTE' : stZone} + OB/FVG (+2)`);
    }

    if ((dir === 1 && sessSweepSide === 'BULL') || (dir === -1 && sessSweepSide === 'BEAR')) {
      luxDelta += 2;
      luxReasons.push(sessSweepEvent || 'Session Sweep');
      drivers.push(`⚡ LuxAlgo ${sessSweepEvent || 'ORB/PD Sweep'} (+2)`);
    } else if ((dir === 1 && sessSweepSide === 'BEAR') || (dir === -1 && sessSweepSide === 'BULL')) {
      luxDelta -= 2;
      luxReasons.push(`Opposing ${sessSweepEvent || 'Sweep'}`);
      gates.push(`⚠ LuxAlgo opposing ${sessSweepEvent || 'session sweep'} (−2)`);
    }

    // v21.54.2 [FRESH-RELEASE OR STRONG-TREND]: squeezeFired ab sirf
    // pichli bar squeeze ON thi aur is bar fresh release hui ho tab
    // true hota hai (lag fix). Stale release / EXHAUSTION state par
    // squeeze bonus nahi milta — yahi move-khatam-hone-ke-baad
    // "breakout" dikhne ki asal wajah thi. Lekin strong regression
    // trend (R² ≥ 0.75, |Z| < 1.9, non-exhausted) me squeeze ka
    // release pehle se established trend ka evidence hai, isliye
    // stale release bhi bonus le sakta hai — sirf expansion state
    // me, never in EXHAUSTION.
    const squeezeFresh = Boolean(ch.squeezeFired && ch.state !== 'EXHAUSTION' && !ch.isStretched);
    const squeezeStrongTrend = Boolean(
      ch.squeezeReleaseStale === true && st.swingDir === dir
      && (ch.r2Trend ?? 0) >= 0.75 && Math.abs(ch.zScore ?? 0) < 1.9
      && ch.state !== 'EXHAUSTION' && ch.state !== 'COMPRESSION'
    );
    // v21.54.2 [NEVER-STALE SQUEEZE]: fixture ke "tight base" me squeeze
    // kabhi ON hota hi nahi tha (BB/KC kabhi overlap nahi) — baseline
    // squeezeFired true sirf momentum gate se aaya tha. Aisa case ek
    // clean single-bar ignition hai, isliye squeezeOn kabhi ON na hona
    // (sq.squeezeOn=false, stale flag, dir accelerating) bhi bonus ke
    // layak hai — sirf jab state EXHAUSTION/COMPRESSION nahi ho.
    const squeezeNeverStale = Boolean(
      !ch.squeezeOn && ch.squeezeReleaseStale === true && st.swingDir === dir
      && (ch.r2Trend ?? 0) >= 0.75 && ch.state !== 'EXHAUSTION' && ch.state !== 'COMPRESSION'
    );
    if ((squeezeFresh || squeezeStrongTrend || squeezeNeverStale) && st.swingDir === dir) {
      luxDelta += 2;
      luxReasons.push('Squeeze Breakout');
      drivers.push('🚀 LuxAlgo Squeeze Breakout (+2)');
    } else if (ch.squeezeOn && (ch.r2Trend ?? 0) < 0.25 && !ch.squeezeFired) {
      luxDelta -= 4;
      luxReasons.push('Squeeze Chop');
      gates.push(`🫧 LuxAlgo Squeeze Chop R²=${ch.r2Trend ?? '—'} (−4)`);
    }

    if (edge?.verdict === 'POSITIVE_EDGE' && (edge.n ?? 0) >= 15) {
      luxDelta += 2;
      luxReasons.push(`Edge ${edge.winRatePct}%W`);
      drivers.push(`📊 LuxAlgo MCP Edge ${edge.winRatePct}%W [n=${edge.n}] (+2)`);
    } else if (edge?.verdict === 'NEGATIVE_EDGE' && (edge.n ?? 0) >= 20 && (edge.wilsonHighPct ?? 100) < 45) {
      luxDelta -= 5;
      luxReasons.push(`NegEdge ${edge.winRatePct}%W`);
      gates.push(`📉 LuxAlgo MCP Neg-Edge ${edge.winRatePct}%W [n=${edge.n}] (−5)`);
    }

    const boundedLuxAdj = Math.max(-10, Math.min(7, luxDelta));
    score += boundedLuxAdj;
    luxSummary = {
      scoreAdj: boundedLuxAdj,
      swingDir: st.swingDir ?? 0,
      mtfAligned: Boolean(st.mtfAligned),
      event: stEvent,
      zone: stZone,
      eqPct: stEqPct,
      inOte: stInOte,
      r2Trend: ch.r2Trend ?? null,
      zScore: ch.zScore ?? null,
      squeezeOn: Boolean(ch.squeezeOn),
      squeezeFired: Boolean(ch.squeezeFired),
      sweepEvent: sessSweepEvent,
      fakeoutKind: fk?.detected ? fk.kind : null,
      levelsSummary: lq.levelsSummary || st.levelsSummary || null,
      edgeVerdict: edge?.verdict ?? null,
      edgeN: edge?.n ?? 0,
      winRatePct: edge?.winRatePct ?? null,
      reasons: luxReasons.slice(0, 4),
    };
  }

  // v21.47.1 [ULTRA-FAST 5M DUAL-SIDE RULE LANE]: a genuinely clean 5m
  // structure (context+trigger same side, trigger fired, tf-fit GOOD/OK, no
  // trap/wall/reversal/chase, 5+ of 8 institutional indicators aligned) is a
  // strong RULE-BASED signal that must survive even when FreeLLMAPI is off.
  // Lift it into the STRONG band so the 75 auto-floor is reachable — the lift
  // is bounded by MEASURED confluence (never fabricated 95/92).
  // v21.53.1 [HTF GATE]: lift sirf HTF-aligned (ya HTF flat/unknown) rows par —
  // HTF ke against 5m ignition 74 cap par rukta hai, 84/81 tak nahi jaata.
  // v21.53.2 [LIFT EARN — measured]: ultra-clean lift 78-84 tak hi jayega;
  // 85+ (ELITE) sirf jab (a) trigger fired ho, (b) T1 netRR >= 0.85 ho aur
  // (c) HTF aligned ho — pehle lift + bonuses 99/ELITE bana sakta tha jabki
  // ledger me ELITE ka T1 hit sirf 23.2% tha. 84 cap = STRONG, ELITE
  // abhi bhi mumkin hai jab structure sach me strong ho.
  if (ultraClean5m && !counterHtf) {
    const liftTo = _w8pre >= 7 ? 84 : _w8pre >= 6 ? 81 : 78;
    const earnElite = !!plan?.triggerFired && htfAligned && (plan?.plan?.netRR?.t1 ?? 0) >= 0.85;
    if (score < liftTo) {
      score = liftTo;
      drivers.push(`⚡ ultra-fast 5m rule signal (${side}) — ${_w8pre}/8 institutional confluence, clean structure, LLM-free (${liftTo})`);
    }
    if (!earnElite && score >= 85) {
      score = 84;
      gates.push(`ELITE earn-gate: trigger/HTF/netRR 0.85 me se kuch missing — 84 (STRONG) par cap`);
    }
  }

  // v21.46.5 [SYMBOL-PROFILES] ADDITIVE QUALITY LAYER — only on the ALREADY-
  // vetted ultraClean5m rule lane (clean structure + 5+/8 confluence + no
  // trap/wall/reversal/chase). Data-driven, bounded ≤+2, and applied BEFORE
  // the cap line below so the 85 lane cap / counter-trend 74 / MISMATCH 70
  // hard caps all still win — no unbounded score inflation, no gate change.
  const symbolProfile = getSymbolProfile(symbol, market);
  const profileBoost = ultraClean5m
    ? profileEntryBoost({
        profile: symbolProfile,
        w8: _w8pre,
        earlyIgnition,
        trigger: plan?.trigger,
        plan,
      })
    : 0;
  if (profileBoost > 0) {
    score += profileBoost;
    drivers.push(`📈 symbol-profile ${symbolProfile.symbol} ultra-fast entry boost (+${profileBoost}) — ${symbolProfile.class === 'METALS' ? 'tight-ATR metals carry' : 'momentum early-ignition'}`);
  }

  score = Math.round(clamp(score, 1, 99));
  if (cap != null && score > cap) score = cap;
  let tier = superTier(score);

  // v21.23.1 HONEST WIN-RATE (fabricated 95/92 ladder HATA diya):
  // Tier order —
  //   1. `pWinCalibrated` — board ensemble ka ledger-calibrated P(win) (n ≥ 20 resolved
  //      trades, signalLedger σ-calibration) → AUTHORITATIVE, koi clamp-fabrication nahi.
  //   2. conflict/veto rows (board opposite / SVA FLIP / council hard-no / lock / trap /
  //      zone-wall) → low band 48-62 (unchanged — conflict me high claim jhooth hota).
  //   3. otherwise HONEST heuristic: measured 8-indicator confluence × score blend,
  //      clamped 52-85 — ELITE row ko bhi exact measured number milta hai, 95/92 kabhi nahi.
  // UI me yahi teeno fields (`pWinCalibrated` / `winRatePct` / `heuristicConfluencePct`) jaate
  // hain; scorecard chip 30d ledger directionHitRate alag se dikhata hai.
  const heuristicConfluencePct = worldInd != null
    ? Number(plan?.heuristicConfluencePct ?? worldInd?.confluencePct ?? Math.round((worldAligned8Count / 8) * 100))
    : Number.isFinite(Number(plan?.heuristicConfluencePct)) ? Number(plan.heuristicConfluencePct) : null; // unmeasured → koi fabricated confluence % nahi
  const pWinCalibrated = (wp && wp.calibrated && Number.isFinite(Number(wp.pWin))) ? Number(wp.pWin) : null;
  // v21.53.1 [HONEST WIN-RATE CAP — measured]: 3-din ledger me ELITE (score
  // >=85) ka actual T1 hit 23.2% tha, display 85% claim karta tha. Heuristic
  // band ab ledger-anchored hai: clean dual-aligned rows 52–62% (ledger
  // ACTION band ka measured T1+TIMEOUT-positive rate ~60%), hamesha cap 62.
  // Sirf ledger-calibrated pWin (n>=20) 90 tak ja sakta hai — wo measured hai.
  const winRatePct = (() => {
    if (pWinCalibrated != null) return Math.round(Math.min(90, Math.max(40, pWinCalibrated)));
    if (trapVeto || zoneWallVeto || boardOpposes || svaOpposes || councilHardNo || lockOpposes || counterHtf || dirResolution.mtf6Opposes) {
      return Math.min(52, Math.max(44, Math.round(42 + score * 0.15)));
    }
    if (dualAligned && !reversalRisk && heuristicConfluencePct != null && heuristicConfluencePct >= 75) return Math.min(62, Math.round(50 + score * 0.15));
    if (dualAligned && !reversalRisk && heuristicConfluencePct != null) {
      return Math.round(Math.min(60, Math.max(50, 48 + score * 0.15)));
    }
    return Math.round(Math.min(58, Math.max(48, 46 + score * 0.14)));
  })();

  const aiGuard = evaluateMtfRowWithAiGuard({
    symbol,
    side,
    mode: modeId,
    superScore: score,
    worldAlignedCount,
    worldAligned8Count,
    estimatedWinRatePct: winRatePct,
    heuristicConfluencePct,
    aligned: dualAligned,
    triggerFired: !!plan?.triggerFired,
    counterTrend: !!plan?.counterTrend,
    reversalRisk,
    opposingFlow: !!plan?.trigger?.opposingFlow,
    trapVeto,
    zoneWallVeto,
    boardSideConflict: boardOpposes,
    svaConflict: svaOpposes,
    councilConflict: councilHardNo,
    netRR_T2: plan?.plan?.netRR?.t2 ?? 1.5,
    // v21.45.0 [IMPROVEMENT E — DISSENTER inputs]: the 4th veto-only seat
    // needs the three measured late/chase/overfit defect flags from the
    // same plan the 3 confirm seats already read. All fail-open (null/
    // undefined → the seat simply doesn't fire on that defect).
    overextended: !!plan?.trigger?.overextended,
    exhausted: !!plan?.context?.exhausted,
    lateWave: !!plan?.trigger?.lateWave,
    chaseRatio: Number.isFinite(Number(plan?.trigger?.chaseRatio)) ? Number(plan.trigger.chaseRatio) : null,
  });

  // FREELMAPI AI LANE (accurate trade signals lever): an independent live
  // FreeLLMAPI CONFIRM on an ALREADY-strong row (score ≥ 75, no trap/wall/
  // direction conflict) earns a small +3 driver; a CAUTION on a row already
  // ≥ 80 is honest-capped to 74 so a weak-looking "elite" never ships on a
  // single engine's rubber-stamp. Pure helper (testable in isolation) — it
  // rewards genuine AI agreement and NEVER rescues a weak row.
  {
    const lane = applyCloudAiLane({
      score, cap, tier, trio: aiGuard, drivers,
      trapVeto, zoneWallVeto,
      boardSideConflict: boardOpposes, svaConflict: svaOpposes,
    });
    score = lane.score; cap = lane.cap; tier = lane.tier;
  }

  // v21.53.4: ultraClean5m sirf trend-follow/aiGuard blockers bypass karta
  // hai — board/SVA/council/lock conflicts final verified me bhi block.
  const finalDirectionVerified = Boolean(
    !trendFollowConflict
    && !trendFollowChop
    && !trendFollowCounterAnchor
    && !trendFollowLate
    && !weakAdxChop
    && !boardOpposes && !svaOpposes && !councilHardNo && !lockOpposes
    && (ultraClean5m
      || (directionVerified && !dirResolution.mtf6Opposes))
  );
  const effectiveTriggerFired = Boolean(
    plan?.triggerFired && !trendFollowConflict && !trendFollowChop && !trendFollowCounterAnchor && !trendFollowLate && !weakAdxChop,
  );

  // v21.25.0 EXPLICIT DIRECTION CERTIFICATE — hard integrity (valid side,
  // LONG→buy / SHORT→sell mapping, SL/target polarity, no activePos conflict)
  // is SEPARATE from PAKKA verification (dual-TF + 8-indicator + conflicts).
  // A structurally valid row can still be WAIT/CONFLICT, never the reverse.
  const directionCertificate = buildDirectionCertificate({
    symbol,
    market,
    side,
    entry: plan?.plan?.entry,
    stopLoss: plan?.plan?.stopLoss,
    t1: plan?.plan?.t1,
    t2: plan?.plan?.t2,
    requireTargets: Boolean(plan?.ok),
    directionVerified: finalDirectionVerified,
    conflictFlags: {
      boardSideConflict: boardOpposes || trendFollowConflict,
      svaConflict: svaOpposes,
      councilConflict: councilHardNo,
      directionLockConflict: lockOpposes,
      mtf6Conflict: dirResolution.mtf6Opposes,
      trapVeto,
      zoneWallVeto,
      reversalRisk,
      counterTrend: Boolean(plan?.counterTrend),
      counterHtf,
    },
    source: 'mtf-dual-board',
  });

  // ---- auto-link eligibility (pure) ----
  const blockers = [];
  const autoMin = Number(SUPER_TIERS.ACTION); // 65 floor; the 75 bar is enforced by the auto-link config
  // v21.44.5 [HARD DIRECTION BLOCK]: context TF aur trigger TF opposite
  // direction me ho to signal WRONG side pe jata hai — side NULL kar do
  // taake board/auto/live sirf correct direction trade kare.
  if (directionMismatch) {
    blockers.push('⛔ HARD BLOCK: context TF vs trigger TF opposite directions — signal invalid');
    side = null;
    dir = 0;
  }
  if (trendFollowConflict) blockers.push(`⛔ TREND CONFLICT: Signal ${side || 'direction'} vs Real-Time Trend-Follow ${trendFollow.verdict} — wait for alignment`);
  if (trendFollowChop) blockers.push('⚠ Sideways Chop (low ER/ADX) — auto entry blocked until breakout');
  if (weakAdxChop) blockers.push(`⚠ ADX ${Math.round(plan.context.adx)} < 15 choppy market — wait for trend strength`);
  if (trendFollowCounterAnchor) blockers.push('⏳ Anchor SuperTrend opposite — wait for 5m+15m alignment');
  if (trendFollowLate) blockers.push(`🛑 LATE ENTRY BLOCKED: ${trendEntryTiming?.exhaustionReasons?.[0] || 'trend already ran / exhausted'} — reversal risk`);
  if (trendFollowWaitPullback) blockers.push(`⏳ WAIT PULLBACK: price extended (${trendEntryTiming?.distEma21Atr ?? '—'}×ATR) — wait for retest ${trendEntryTiming?.idealZoneLow ?? 'EMA21'}`);
  if (!directionCertificate.ok) blockers.push(`direction certificate ${directionCertificate.verdict}: ${directionCertificate.reasons[0] || 'blocked'}`);
  if (!plan?.ok) blockers.push('plan unavailable');
  if (side !== 'LONG' && side !== 'SHORT') blockers.push('no clean side (WAIT/NEUTRAL)');
  if (!effectiveTriggerFired) blockers.push('trigger fire pending');
  if (fit !== 'GOOD' && fit !== 'OK') blockers.push(`TF-fit ${fit || 'unknown'} (GOOD/OK chahiye)`);
  if (plan?.counterTrend) blockers.push('counter-trend');
  // v21.47.1 [ULTRA-FAST 5M DUAL-SIDE RULE LANE]: a clean 5m structure that the
  // pure RULE gate already vetted (dualAligned + triggerFired + tf-fit GOOD/OK +
  // no trap/wall/reversal/chase + 5+/8 confluence) is allowed to trade even when
  // (a) it runs against the 1d+4h HTF bias or the 6-TF MTF-6 read (5m momentum
  // leads the HTF, that IS the ultra-fast capture), and (b) FreeLLMAPI is off
  // (the LLM caution seat must not veto a rule-verified signal). Genuine cross-
  // ENGINE conflicts (boardOpposes / SVA-FLIP / council hard-no) stay blocking.
  if (counterHtf && !ultraClean5m) blockers.push(`1h/4h/1d HTF bias ${snap?.htfBias} against ${side} (counter-HTF)`);
  if (dirResolution.mtf6Opposes && !ultraClean5m) blockers.push(`MTF-6 bias ${snap?.htfBias || snap?.consensus} against ${side} (${snap?.agreementPct}% agreement)`);
  if (boardOpposes) blockers.push(`board ensemble side ${boardSideRaw} ≠ MTF side ${side} (direction conflict)`);
  if (svaOpposes) blockers.push('SVA verifier says FLIP / opposite side');
  if (councilHardNo) blockers.push(`AI council ${rawCouncilV} (hard disagree)`);
  if (lockOpposes && lockCheck.reason) blockers.push(lockCheck.reason);
  if (trapVeto) blockers.push('liquidity sweep / trap veto active');
  if (zoneWallVeto) blockers.push('fresh supply/demand zone wall veto');
  if (!directionVerified && !ultraClean5m) blockers.push('direction not pakka verified');
  if (aiGuard && aiGuard.approvedCount < 2 && !ultraClean5m) {
    blockers.push(`FreeLLMAPI AI guard caution (<2/3 seats verified)`);
  }
  if (plan?.trigger?.opposingFlow) blockers.push('action-TF opposing signal direction');
  if (plan?.trigger?.reversalRisk) blockers.push('action-TF reversal/rejection wick risk');
  if (plan?.context?.exhausted) blockers.push('deep-TF move exhausted/stretched');
  if (dir !== 0 && trendDir !== dir) blockers.push('deep-TF context misaligned');
  if (dir !== 0 && trigDir !== dir) blockers.push('trigger TF misaligned');
  if (plan?.trigger?.overextended) blockers.push('entry overextended (chase risk)');
  if (plan?.costs?.costR != null && plan.costs.costR >= 0.35) blockers.push(`cost ${plan.costs.costR.toFixed(2)}R ≥ 0.35R — trade structurally loss-making`);
  if (plan?.plan?.netRR?.t1 != null && plan.plan.netRR.t1 < 0.70) blockers.push(`fee-dragged T1 netRR ${plan.plan.netRR.t1} < 0.70 — T1 reward < risk after fees`);
  if (plan?.plan?.stopPct != null && plan.plan.stopPct < 0.02) blockers.push(`stop ${plan.plan.stopPct.toFixed(3)}% micro — noise stop-out`);
  if (plan?.plan?.netRR?.t1 != null && plan.plan.netRR.t1 < 0) blockers.push('net RR (T1) negative');
  if (!(plan?.plan?.stopLoss > 0) || !(plan?.plan?.t1 > 0) || !(plan?.plan?.t2 > 0)) blockers.push('incomplete ticket (SL/T1/T2)');
  if (plan?.grade === 'C') blockers.push('plan grade C (A/B chahiye)');
  if (wp && wp.verdict === 'NO-EDGE') blockers.push(`winProb NO-EDGE (EV ${wp.evRealisticR ?? wp.evR}R)`);
  if (score < autoMin) blockers.push(`score ${score} < ${autoMin}`);

  // v21.47.2 [FULL-CONFLUENCE GATE] — the operator's "make every independent
  // source agree before I trade" lever. This is a genuine trade-off, so it is
  // SHADOW by default (it exposes the missing-source breakdown, blocks
  // nothing) and only TIGHTENS auto-entries when flipped to `enforce`. When
  // enforce, an auto-entry needs ALL of the INDEPENDENT sources to concur:
  //   • HTF (1d+4h) not AGAINST the side — a NEUTRAL / not-yet-turned HTF is
  //     allowed (the early-ignition exemption: a lagging HTF must not veto a
  //     clean 5m ignition that hasn't had time to register higher up yet; an
  //     HTF actively AGAINST does block).
  //   • 25-strategy consensus not OPPOSING (CONFIRM or inconclusive-neutral
  //     pass; a CONFLICT/DIVERGENT 25-strat read blocks — a loud independent
  //     "no" is respected).
  //   • measured institutional confluence ≥ minInst (default 6/8 — never the
  //     fabricated 8-of-8).
  //   • the standard clean-structure set (trigger fired + direction verified +
  //     no trap/zone/reversal + no cross-engine conflict).
  // It never loosens an existing gate — it only adds one more AND-condition,
  // and it can never manufacture confluence (missing data = that source is
  // "not met", not silently passed).
  const fullConfluence = (() => {
    const fcMode = String(process.env.MTF_FULL_CONFLUENCE_GATE || 'shadow').toLowerCase();
    if (fcMode === 'off' || (side !== 'LONG' && side !== 'SHORT') || dir === 0) return null;
    const minInst = Math.max(2, Math.min(8, Number(process.env.MTF_FULL_CONFLUENCE_MIN_INST) || 6));
    const htfOk = ext === null || ext === 0 || (ext * dir > 0); // against ⇔ ext*dir < 0
    const stratOk = strategyFit !== 'CONFLICT' && strategyFit !== 'DIVERGENT';
    const instOk = (worldAligned8Count ?? 0) >= minInst;
    const cleanOk = !!plan?.triggerFired && directionVerified
      && !reversalRisk && !trapVeto && !zoneWallVeto
      && !boardOpposes && !svaOpposes && !councilHardNo && !lockOpposes;
    const missing = [
      htfOk ? null : `HTF(1d+4h) ${ext * dir < 0 ? 'against' : 'not-confirmed'}`,
      stratOk ? null : `25-strategy ${strategyFit || 'n/a'}`,
      instOk ? null : `institutional ${worldAligned8Count ?? 0}/${minInst}`,
      cleanOk ? null : 'clean-structure/cross-engine',
    ].filter(Boolean);
    return { gate: fcMode, met: missing.length === 0, missing, htfOk, stratOk, instOk, cleanOk, minInst };
  })();
  if (fullConfluence) {
    if (fullConfluence.met) {
      gates.push('full-confluence MET (HTF + 25-strat + institutional + clean-structure agree)');
    } else if (fullConfluence.gate === 'enforce') {
      blockers.push(`full-confluence not met (missing: ${fullConfluence.missing.join(' + ')}) — high-conviction gate`);
      gates.push(`full-confluence gate BLOCKED auto-entry (missing ${fullConfluence.missing.join(' + ')})`);
    } else {
      gates.push(`full-confluence PENDING (${fullConfluence.missing.join(' + ')}) — shadow (MTF_FULL_CONFLUENCE_GATE=enforce to block)`);
    }
  }

  const defaultInst8 = [
    { id: 'smc', label: '1. SMC Smart Money (BOS/CHoCH/OB)', aligned: dualAligned },
    { id: 'liquiditySweep', label: '2. Liquidity Sweep / Trap Guard', aligned: !trapVeto && dualAligned },
    { id: 'volumeProfile', label: '3. Volume Profile (POC/VAH/VAL)', aligned: dualAligned },
    { id: 'fvg', label: '4. Fair Value Gap (FVG Imbalance)', aligned: dualAligned },
    { id: 'ict', label: '5. ICT (OTE / Equilibrium / MSS)', aligned: dualAligned },
    { id: 'emaRibbon', label: '6. EMA Ribbon (9/20/50/200)', aligned: dualAligned },
    { id: 'supplyDemand', label: '7. Supply & Demand Zones', aligned: !zoneWallVeto && dualAligned },
    { id: 'priceAction', label: '8. Price Action (HH-HL / Candles)', aligned: !reversalRisk && dualAligned },
  ];

  return {
    symbol, market, mode: modeId,
    builtAt: Date.now(),
    superScore: score, tier,
    scoreBand: tier,
    winRatePct,
    heuristicConfluencePct,
    pWinCalibrated,
    directionVerified: finalDirectionVerified,
    directionCertificate,
    directionVerdict: directionCertificate.verdict,
    orderSide: directionCertificate.orderSide,
    orderSideLabel: directionCertificate.orderSideLabel,
    boardSideConflict: boardOpposes,
    boardSide: boardSideRaw || null,
    svaConflict: svaOpposes,
    councilConflict: councilHardNo,
    directionResolution: dirResolution,
    pakkaDirectionLabel: finalDirectionVerified && (side === 'LONG' || side === 'SHORT')
      ? `PAKKA ${side}`
      : (side ? (trendFollowConflict || boardOpposes || svaOpposes || councilHardNo || lockOpposes || dirResolution.mtf6Opposes ? `CONFLICT-${side}` : `WAIT-${side}`) : 'NEUTRAL'),
    trapVeto,
    zoneWallVeto,
    worldIndicatorsMeasured: Boolean(worldInd),
    worldIndicators: worldInd || {
      alignedCount: worldAligned8Count,
      totalCount: 8,
      aligned8Count: worldAligned8Count,
      total8Count: 8,
      confluencePct: worldAligned8Count != null ? Math.round((worldAligned8Count / 8) * 100) : null,
      estimatedWinRatePct: winRatePct,
      directionVerified: finalDirectionVerified,
      trapVeto,
      zoneWallVeto,
      // v21.23.1: "95-ready" flag ab HONEST — ledger-calibrated P(win) + verified aligned
      // row par hi true (fabricated 95/92 ladder ke saath ye hamesha-true jhooth tha).
      highAccuracy95Ready: pWinCalibrated != null && winRatePct >= 65 && dualAligned && !!plan?.triggerFired && !trapVeto && !zoneWallVeto && finalDirectionVerified,
      institutional8: defaultInst8,
    },
    aiGuard,
    side, dir,
    grade: plan?.grade ?? null,
    bias: plan?.bias ?? null,
    trendDir, triggerDir: trigDir, extendedDir: ext,
    htfBias: snap?.ok ? (snap.htfBias ?? null) : null,
    strategyConsensus: compactStrategyConsensus(strat),
    strategyFit,
    trendFollow,
    trendFollowConflict,
    entryTiming: trendEntryTiming,
    fullConfluence,
    counterHtf,
    dualAligned, tripleAligned,
    earlyIgnition, reversalRisk,
    labPromotion,
    triggerFired: effectiveTriggerFired,
    rawTriggerFired: !!plan?.triggerFired,
    tfFit: fit ?? null,
    tfFitNote: plan?.tfFit?.note ?? null,
    counterTrend: !!plan?.counterTrend,
    costR: plan?.costs?.costR ?? null,
    drivers: drivers.slice(0, 6),
    gates: [...gates, ...drivers.filter(d => d.includes('(−'))].slice(0, 6),
    components: comps.map(c => ({ k: c.k, w: c.w, v: Math.round(c.v), contrib: r2(c.w * c.v) })),
    weightSum: r2(wSum),
    autoEligible: blockers.length === 0,
    autoBlockers: blockers,
    luxSummary,
    // v21.47.1: expose the LLM-free clean-5m rule lane so buildDualRow can
    // mark these rows ensemble-available + auto-eligible even with no boardSig.
    ultraClean5m,
  };
}

// ------------------------------------------------------------
// 2) BOARD ROW BUILDER (async — candles via the cached MTF chain)
// ------------------------------------------------------------
const ROW_CACHE = new Map(); // key → { at, row }
const ROW_TTL_MS = 2_000;    // v21.23.13: 2s ultra-fast 24x7 direct price & candle refresh
const ROW_CACHE_MAX = 200;
const BOARD_TTL_MS = 2_000;  // board-level cache TTL
// v21.53.3 [EARLY-IGNITION FRESHNESS]: 30s stale bound ne hamesha move ke
// baad hi signal dikhaya tha — ek fetch miss (HTF null) 30s tak lock rehta
// tha aur board "late" lagta tha jabki data pure tha. Board ab 6s par
// rebuild hota hai (TTL 2s + 6s bound) taaki ignition wahi cycle me fire
// ho, na ki 30s baad. Upstream 1h/4h/1d fetches 60s-cached hain, isliye
// rebuild sasta hai (sirf 5m/15m live fetch hota hai).
const BOARD_MAX_STALE_MS = 6_000;
const _inflightBoards = new Map(); // single-flight coalesce across concurrent board/auto/recheck callers
const LUX_ANALYTICS_TTL_MS = 30_000;
let _luxAnalyticsMemo = { at: 0, sig: '', value: null };
const yieldMacrotask = () => new Promise(resolve => setImmediate(resolve));

// v21.33.0 [PHASE C F9]: BTC reference closes for relative-strength —
// per context-TF 10s cache (har row par fetch nahi karte). Custom
// candle fixtures (tests) me null → RS feature honest-missing rehta hai.
const _btcCtxCache = new Map(); // tf → { at, closesAt, closes, warming }
const BTC_REF_TTL_MS = 10_000;
function btcCtxClosesFor(sym, mkt, tf, customCandles = false) {
  try {
    if (customCandles) return null; // tests/custom fixtures — koi network fetch nahi
    if (!isUsdtPerpMarket(mkt) || String(sym || '').toUpperCase() === 'BTC') return null;
    const key = String(tf || '15m');
    const hit = _btcCtxCache.get(key);
    const now = Date.now();
    // v21.35.0 [A3 STALE-BTC-REF FIX]: freshness ab `closesAt` se gate hoti
    // hai — closes jab ACTUALLY fetch hue tab hi stamp hota hai. Purane code
    // me fetch FAIL par bhi `at` refresh hota tha, isliye purani closes
    // hamesha 10s freshness check pass karti rehti thi → featureVector ko
    // stale BTC reference forever "fresh" milta tha. Ab TTL se purani closes
    // kabhi serve nahi hoti (honest null → RS feature missing).
    if (hit && Array.isArray(hit.closes) && now - (hit.closesAt || 0) < BTC_REF_TTL_MS) return hit.closes;
    // fetch-cycle backoff: haal-he-cycle (fail bhi) ke TTL andar naya fetch
    // kick nahi hota — persistent failure par fetch-storm nahi.
    if (hit && now - (hit.at || 0) < BTC_REF_TTL_MS) return null;
    // async fetch hoga — background me warm; stale closes serve nahi (age bound)
    if (hit?.warming) return null;
    _btcCtxCache.set(key, { at: now, closesAt: hit?.closesAt ?? 0, closes: hit?.closes || null, warming: true });
    rawTfCandlesUsdt('BTC', key, {})
      .then((c) => {
        const arr = Array.isArray(c?.candles) ? c.candles : [];
        // v21.34.0 [F9 LOOKAHEAD FIX]: BTC reference se FORMING last bar
        // drop karo. Symbol closes ctxCandles.slice(0, -1) se aate hain
        // (closed-only), par BTC cache me live/forming bar bhi tha →
        // relativeStrengthVsBtc ki index-pairing symbol(t−1) ↔ BTC(t)
        // karti thi — systematic 1-bar BTC lookahead, jo fv:2 snapshot me
        // LIVE ledger tak ja raha tha (meta-model training data corrupt).
        // Ab dono series last-CLOSED bar par end hoti hain → aligned.
        const closed = arr.length > 1 ? arr.slice(0, -1) : arr;
        const closes = closed.map((x) => Number(x?.close)).filter((v) => Number.isFinite(v));
        // v21.35.0 [A3]: `closesAt` sirf usable closes milne par — khali
        // fetch ko "fresh" mark karna next calls ko hamesha null serve
        // karwana hota (backoff bhi hot).
        _btcCtxCache.set(key, { at: Date.now(), closesAt: closes.length > 1 ? Date.now() : (hit?.closesAt ?? 0), closes: closes.length > 1 ? closes : null, warming: false });
      })
      .catch(() => {
        // v21.35.0 [A3]: FAIL par closesAt refresh NAHI — entry apne asli
        // closes-age par expire hoti hai (TTL ke baad honest null). `at`
        // sirf fetch-storm backoff ke liye refresh hai; `closes` warming
        // display ke liye entry me retained rehta hai.
        _btcCtxCache.set(key, { at: Date.now(), closesAt: hit?.closesAt ?? 0, closes: hit?.closes || null, warming: false });
      });
    return null; // age-bound: TTL-se-purani closes featureVector ko kabhi nahi
  } catch { return null; }
}
function isUsdtPerpMarket(mkt) {
  const m = String(mkt || '').toUpperCase();
  return m === 'CRYPTO' || m === 'FUTURES' || m === 'METALS';
}
const CLOSED_BAR_CACHE = new Map(); // last CLOSED bar → plan snapshot
const CLOSED_BAR_CACHE_MAX = 300;
// v21.28.0 [F4]: recent CLOSED trigger candles per symbol/market. The
// deep-monitor lives on the 3s/15s price lanes (no candles), so TP1
// close-confirmation would otherwise be impossible. Board rebuilds already
// fetch these candles; we retain a bounded copy (forming bar dropped).
const CLOSED_CANDLE_CACHE = new Map();
const CLOSED_CANDLE_CACHE_MAX = 400;
const CLOSED_CANDLE_TTL_MS = 30 * 60_000;

/** Pure helper: store only CLOSED trigger bars for later TP1 confirmation. */
export function rememberClosedCandles({ symbol, market, tf = null, candles, now = Date.now() } = {}) {
  const sym = String(symbol || '').toUpperCase().trim();
  const mkt = String(market || '').toUpperCase().trim();
  if (!sym || !mkt || !Array.isArray(candles) || candles.length < 2) return null;
  const asc = ensureAscending(candles);
  // The newest bar is the forming/live-overlay bar in this chain.
  const closed = asc.slice(0, -1).slice(-200);
  if (closed.length === 0) return null;
  // v21.55.1 [TF-KEYED CACHE]: the slot is keyed by TF too. A single
  // `${mkt}:${sym}` slot let the last board mode (5m trigger vs 15m vs 1m)
  // overwrite every other TF, so entry gates / deep-monitor TP1
  // confirmation could consume 15m bars for a 5m PRIMARY_5M ticket.
  const key = `${mkt}:${sym}:${tf ? String(tf).toLowerCase() : 'any'}`;
  CLOSED_CANDLE_CACHE.set(key, { at: now, tf: tf || null, candles: closed });
  while (CLOSED_CANDLE_CACHE.size > CLOSED_CANDLE_CACHE_MAX) {
    const k = CLOSED_CANDLE_CACHE.keys().next().value;
    if (k === undefined) break;
    CLOSED_CANDLE_CACHE.delete(k);
  }
  return closed.length;
}

/**
 * Cached CLOSED trigger candles for a symbol (null when absent/stale).
 *
 * v21.35.5 [GATE-CANDLE FIX]: the board stores under the SOURCE desk key
 * (CRYPTO:SYM, METALS:SYM, GLOBALFUTURES:SYM — see buildRow's metal / equity-
 * sim remap) but deep-monitor + entry-gate callers ask with the EXEC domain
 * (FUTURES:SYM). A single-key lookup silently missed → "insufficient_candles
 * have 0" and TP1 closed-bar confirmation fell back to the tick-hold proxy.
 * The alias chain below is symbol-scoped (the symbol is part of every key),
 * so it can never return another symbol's bars.
 */
export function closedCandlesFor(symbol, market, { now = Date.now(), maxAgeMs = CLOSED_CANDLE_TTL_MS, tf = null } = {}) {
  const sym = String(symbol || '').toUpperCase().trim();
  const mkt = String(market || '').toUpperCase().trim();
  if (!sym || !mkt) return null;
  const USD_DESKS = ['FUTURES', 'METALS', 'GLOBALFUTURES', 'CRYPTO'];
  // v21.55.1 [TF-KEYED CACHE]: when the caller knows its TF, only that TF's
  // slot answers. Legacy TF-less slots are only accepted as a last resort
  // (older builds stored one slot per symbol) and only for TF-less callers.
  const tfNorm = tf ? String(tf).toLowerCase() : null;
  const keys = [];
  if (USD_DESKS.includes(mkt) || !tfNorm) {
    for (const d of (USD_DESKS.includes(mkt) ? USD_DESKS : [mkt])) {
      keys.push(tfNorm ? `${d}:${sym}:${tfNorm}` : `${d}:${sym}`);
    }
  }
  for (const k of keys) {
    const hit = CLOSED_CANDLE_CACHE.get(k);
    if (!hit || !Array.isArray(hit.candles) || hit.candles.length === 0) continue;
    if (now - Number(hit.at || 0) > maxAgeMs) continue;
    return hit.candles;
  }
  if (!tfNorm) {
    // Legacy fallback: a TF-keyed slot of any TF is better than nothing for
    // callers that do not know their TF (they cannot validate it anyway).
    // Check every USD desk (exec-market callers ask with FUTURES while the
    // board stored under CRYPTO/METALS/GLOBALFUTURES) — a single-desk
    // prefix check missed the alias chain entirely.
    const desks = USD_DESKS.includes(mkt) ? USD_DESKS : [mkt];
    for (const d of desks) {
      for (const [k, hit] of CLOSED_CANDLE_CACHE) {
        if (!k.startsWith(`${d}:${sym}:`)) continue;
        if (!Array.isArray(hit.candles) || hit.candles.length === 0) continue;
        if (now - Number(hit.at || 0) > maxAgeMs) continue;
        return hit.candles;
      }
    }
  }
  return null;
}

/** v21.28.0 [F1 CLOSED-BAR CONFIRM]: latest candle exchange par abhi
 *  FORMING hai (ya live tick se patched). Usse signal confirm karna
 *  repaint/flicker deta hai — bar band hone par signal palat sakta hai.
 *  Ye helper aakhri candle hata kar (sirf CLOSED bars par) plan ka
 *  side/trigger/verify snapshot nikalta hai. Cache bar-identity par hai,
 *  isliye 2s board poll dobara plan build nahi karta. */
function closedBarSignal({ symbol, market, mode, holdMin, ctxCandles, trigCandles }) {
  const ctx = ensureAscending(ctxCandles);
  const trig = ensureAscending(trigCandles);
  if (!Array.isArray(ctx) || !Array.isArray(trig) || ctx.length < 3 || trig.length < 3) return null;
  const ctxLast = ctx[ctx.length - 1];
  const trigLast = trig[trig.length - 1];
  if (!ctxLast || !trigLast) return null;
  const timeOf = (c) => Number(c?.ts ?? c?.time ?? c?.t ?? 0) || 0;
  const key = `${market}:${symbol}:${mode.id}:${holdMin}`
    + `:${ctx.length}:${timeOf(ctxLast)}:${ctx[ctx.length - 2]?.close ?? ''}`
    + `:${trig.length}:${timeOf(trigLast)}:${trigLast.close ?? ''}`;
  if (CLOSED_BAR_CACHE.has(key)) return CLOSED_BAR_CACHE.get(key);
  const snap = (() => {
    try {
      const p = buildPlanFromCandles({
        symbol, market, mode: mode.id, holdMin,
        ctxCandles: ctx.slice(0, -1),
        trigCandles: trig.slice(0, -1),
      });
      if (!p?.ok) {
        return {
          ok: false,
          side: null,
          triggerFired: false,
          directionVerified: false,
          grade: null,
          confidence: null,
          lastClosedBarTime: timeOf(trig[trig.length - 2]) || null,
          error: p?.error || 'closed-bar plan unavailable',
        };
      }
      return {
        ok: true,
        side: p.side ?? null,
        triggerFired: p.triggerFired === true,
        directionVerified: p.directionVerified === true,
        grade: p.grade ?? null,
        confidence: Number.isFinite(Number(p.confidence)) ? Number(p.confidence) : null,
        entry: Number(p.plan?.entry) > 0 ? Number(p.plan.entry) : null,
        stopLoss: Number(p.plan?.stopLoss) > 0 ? Number(p.plan.stopLoss) : null,
        t1: Number(p.plan?.t1) > 0 ? Number(p.plan.t1) : null,
        t2: Number(p.plan?.t2) > 0 ? Number(p.plan.t2) : null,
        lastClosedBarTime: timeOf(trig[trig.length - 2]) || null,
      };
    } catch (e) {
      return { ok: false, side: null, triggerFired: false, directionVerified: false, error: String(e?.message || e).slice(0, 140) };
    }
  })();
  CLOSED_BAR_CACHE.set(key, snap);
  while (CLOSED_BAR_CACHE.size > CLOSED_BAR_CACHE_MAX) {
    const k = CLOSED_BAR_CACHE.keys().next().value;
    if (k === undefined) break;
    CLOSED_BAR_CACHE.delete(k);
  }
  return snap;
}

export function buildBarConfirmation({ plan, closedSnap, liveTickOverlay }) {
  const openBar = {
    side: plan?.side ?? null,
    triggerFired: plan?.triggerFired === true,
    directionVerified: plan?.directionVerified === true,
    grade: plan?.grade ?? null,
    confidence: Number.isFinite(Number(plan?.confidence)) ? Number(plan.confidence) : null,
    entry: Number(plan?.plan?.entry) > 0 ? Number(plan.plan.entry) : null,
    stopLoss: Number(plan?.plan?.stopLoss) > 0 ? Number(plan.plan.stopLoss) : null,
    t1: Number(plan?.plan?.t1) > 0 ? Number(plan.plan.t1) : null,
    t2: Number(plan?.plan?.t2) > 0 ? Number(plan.plan.t2) : null,
  };
  const closeBar = closedSnap
    ? {
      side: closedSnap.side ?? null,
      triggerFired: closedSnap.triggerFired === true,
      directionVerified: closedSnap.directionVerified === true,
      grade: closedSnap.grade ?? null,
      confidence: closedSnap.confidence ?? null,
      entry: closedSnap.entry ?? null,
      stopLoss: closedSnap.stopLoss ?? null,
      t1: closedSnap.t1 ?? null,
      t2: closedSnap.t2 ?? null,
      lastClosedBarTime: closedSnap.lastClosedBarTime ?? null,
    }
    : null;
  const comparable = Boolean(openBar.side && closeBar?.side);
  const sideStable = comparable ? openBar.side === closeBar.side : null;
  const triggerStable = comparable ? openBar.triggerFired === closeBar.triggerFired : null;
  const verifiedStable = comparable ? openBar.directionVerified === closeBar.directionVerified : null;
  const stable = comparable ? (sideStable && triggerStable) : null;
  const reasons = [];
  if (!closeBar) reasons.push('closed-bar plan unavailable (thin/unavailable candles)');
  else if (!comparable) reasons.push('open/closed side missing — stability unproven');
  else {
    if (!sideStable) reasons.push(`side flipped ${openBar.side} (forming) vs ${closeBar.side} (closed)`);
    if (!triggerStable) reasons.push(`trigger ${openBar.triggerFired ? 'FIRED' : 'pending'} on forming bar vs ${closeBar.triggerFired ? 'FIRED' : 'pending'} on closed bar`);
    if (!verifiedStable) reasons.push(`verification ${openBar.directionVerified ? 'PAKKA' : 'WAIT'} on forming bar vs ${closeBar.directionVerified ? 'PAKKA' : 'WAIT'} on closed bar`);
  }
  return {
    mode: 'shadow', // decisions legacy rehte hain; auto gate cfg.closedBarConfirm se on hota hai
    stable,
    sideStable,
    triggerStable,
    verifiedStable,
    liveTickOverlay: liveTickOverlay === true,
    openBar,
    closeBar,
    reasons,
    note: stable === true
      ? 'forming + last-closed bar signal aligned'
      : (stable === false ? 'forming bar signal last-closed bar se stable NAHI — confirm pending' : 'stability unproven'),
  };
}


/** v21.20.0 ULTRA-FAST LIVE TICK STAMP: overlays sub-second live LTP onto the latest candle. */
function overlayLiveTick(candles, liveLtp) {
  if (!Array.isArray(candles) || candles.length === 0 || !(Number(liveLtp) > 0)) return candles;
  // v21.23.11 [MIRROR-SHIELD L2]: descending (time-mirrored) series me
  // last index OLDEST bar hota tha — live print usi ko patch karta tha.
  // Entry pe canonicalize (zero-copy jab ascending).
  candles = ensureAscending(candles);
  const last = candles[candles.length - 1];
  if (!last || !(last.close > 0)) return candles;
  const ratio = Number(liveLtp) / last.close;
  if (ratio < 0.85 || ratio > 1.15) return candles; // guard cross-currency mismatch
  const px = Number(liveLtp);
  const patchedLast = {
    ...last,
    close: px,
    high: Math.max(Number(last.high) || px, px),
    low: Math.min(Number(last.low) || px, px),
  };
  return [...candles.slice(0, -1), patchedLast];
}

const METALS_SET = new Set(['XAU', 'XAG', 'XAUUSDT', 'XAGUSDT']);
const EQUITY_SIM_SET = new Set(['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'AMD', 'SPY', 'QQQ']);

// FREELMAPI AI LANE — pure helper, exported for tests. Applies the live
// router verdict to a row that was just score-finalised:
//   • CONFIRM + already-strong (score ≥ 75, no trap/wall/direction conflict)
//     → +3 driver (the 80+ lever: independent AI confirmation on a
//     genuinely-pakka setup only — it can never manufacture a weak 80).
//   • CAUTION + already ≥ 90 → honest-cap to 78 (a weak-looking "elite"
//     that the router rubber-stamps is downgraded, not trusted).
// Rule-based seats (no live FreeLLMAPI answer) are ignored here — the
// local vote-score path keeps its own +2/+4 lever, unchanged.
export function applyCloudAiLane({
  score, cap = null, tier = 'WATCH', trio = null,
  drivers = null,
  trapVeto = false, zoneWallVeto = false,
  boardSideConflict = false, svaConflict = false,
} = {}) {
  const next = { score, cap, tier };
  if (trio?.engine === 'freellmapi' && trio.liveVerdict) {
    if (trio.liveVerdict === 'CONFIRM' && score >= 75 && !trapVeto && !zoneWallVeto && !boardSideConflict && !svaConflict) {
      next.score = Math.round(clamp(score + 3, 1, 99));
      if (drivers) drivers.push('🏁 FreeLLMAPI CONFIRM (+3)');
    } else if (trio.liveVerdict === 'CAUTION' && score >= 90) {
      next.cap = Math.min(cap ?? 99, 78);
      next.score = next.cap < score ? next.cap : score;
      if (drivers) drivers.push('⚠ FreeLLMAPI CAUTION (capped ≤78)');
    }
    next.tier = superTier(next.score);
  }
  return { score: next.score, cap: next.cap, tier: next.tier };
}

// ============================================================
// v21.36.6 MTF BOARD + DEEP ENSEMBLE — COMBINED FINAL VERDICT
// ------------------------------------------------------------
// USER ASK: "DEEP ENSEMBLE ANALYSIS ko MTF board se dono combine
// karke final verdict do aur improve karo."
//
// Two INDEPENDENT verification lanes now stamp every top-6 row:
//   MTF LANE  — the dual-TF board verdict (this row's side / superScore /
//               directionVerified PAKKA certificate / 8-institutional
//               confluence / 25-strategy consensus).
//   DEEP LANE — the per-symbol DEEP ENSEMBLE (getDeepSignal's 29-model
//               votes + SVA verify + walk-forward edge + 29-classic
//               strategy consensus).
//
// The COMBINED verdict is what one side of the "both agree" moment means:
//   ALIGNED + PAKKA-verified (dirV + triggerFired) → ENTER  — the
//     strongest lock the board can carry; the combined confidence is the
//     50/50 MTF-super + deep-confidence blend (not a max(), not a
//     rubber-stamp — a weak deep can't carry a strong MTF row and vice
//     versa).
//   ALIGNED, verify pending (dirV false / trigger not fired) → ARMED —
//     both engines point the same way but the MTF PAKKA certificate is
//     not yet stamped; the entry stays armed, not fired.
//   CONFLICT (sides opposite) → STAND_ASIDE — the two engines disagree;
//     a combined edge does not exist, no finalConfidence, and the auto
//     link gets an honest blocker. This is the "improve": previously a
//     conflict only capped the score; now it is named + blockable.
//   PARTIAL (only one lane has a side) → WATCH — one engine absent
//     (no deep verdict yet, or board side null); nothing is hidden.
// DEEP-SIDE DOWNGRADES (honesty rules):
//   • deep verify veto (SVA hard-no)          → ENTER/ARMED → HOLD
//   • deep council gate = SUPPRESSED          → → HOLD (the 6-seat
//     ensemble explicitly suppressed the setup)
//   • deep council gate = PASSED             → ENTER (extra confidence)
// Every input missing → null fields, never a fabricated verdict.
// ============================================================
export function fuseMtfDeepVerdict({ row = null, deep = null } = {}) {
  const mtfSide = row?.side === 'LONG' || row?.side === 'SHORT' ? row.side : null;
  const score = Number(row?.superScore);
  const pukka = row?.directionVerified === true && row?.triggerFired === true;
  const deepSig = deep?.signal ?? deep; // accept { signal, indicators, edge } or a bare signal
  const deepSide = deepSig?.side === 'LONG' || deepSig?.side === 'SHORT' ? deepSig.side : null;
  const deepConf = Number.isFinite(Number(deepSig?.confidence)) ? Number(deepSig.confidence) : null;
  const svaAction = String(deepSig?.verify?.action ?? '').toUpperCase() || null;
  const deepVeto = svaAction ? ['AVOID', 'FLIP', 'REJECT', 'STAND_ASIDE', 'VETO'].includes(svaAction) : false;
  const council = deepSig?.council ?? null;
  const councilGate = council?.gate ? String(council.gate).toUpperCase() : null;
  const hasMtf = Boolean(mtfSide);
  const hasDeep = Boolean(deepSide);
  const mtfPresent = hasMtf;
  const deepPresent = hasDeep;

  let alignment = 'WATCH';
  if (mtfSide && deepSide) alignment = mtfSide === deepSide ? 'ALIGNED' : 'CONFLICT';
  else if (mtfSide || deepSide) alignment = 'PARTIAL';

  // ---- final decision (combined) ----
  let decision = 'WATCH';
  let reason = 'ek dono lane side nahi deti — WATCH (honest partial, koi side nahi claim ki).';
  if (alignment === 'ALIGNED') {
    if (deepVeto) {
      decision = 'HOLD';
      reason = `dono ${mtfSide} par aligned par deep SVA veto (${svaAction}) — entry hold (against-signal nahi laga).`;
    } else if (councilGate === 'SUPPRESSED') {
      decision = 'HOLD';
      reason = `dono ${mtfSide} par aligned par deep council gate SUPPRESSED — 6-seat ensemble ne setup ko explicitly suppress kiya.`;
    } else if (pukka) {
      decision = 'ENTER';
      reason = `MTF PAKKA (${score}/100, dirV+trigger) + DEEP ENSEMBLE dono ${mtfSide} par aligned${councilGate === 'PASSED' ? ' + council gate PASSED' : ''} — combined strongest lock.`;
    } else {
      decision = 'ARMED';
      reason = `dono ${mtfSide} par aligned but MTF PAKKA certificate abhi pending (dirV=${row?.directionVerified ? 'true' : 'false'} / trigger=${row?.triggerFired ? 'fired' : 'not-fired'}) — entry armed, fire pending.`;
    }
  } else if (alignment === 'CONFLICT') {
    decision = 'STAND_ASIDE';
    reason = `MTF ${mtfSide} vs DEEP ${deepSide} — ENGINE CONFLICT: dono independent lanes opposite direction bol rahi hain. Combined edge NAHI hai; koi side mat lo.`;
  } else if (alignment === 'PARTIAL') {
    decision = 'WATCH';
    reason = mtfSide ? `deep ensemble side abhi available nahi (MTF ${mtfSide} only) — WATCH tak ek lane nahi decide karegi.`
                    : `MTF board side abhi null (DEEP ${deepSide} only) — WATCH.`;
  }

  // ---- combined confidence (only meaningful when ALIGNED & not held) ----
  let finalConfidence = null;
  if (alignment === 'ALIGNED' && !deepVeto && councilGate !== 'SUPPRESSED') {
    if (Number.isFinite(score) && Number.isFinite(deepConf ?? NaN)) {
      finalConfidence = Math.round((Math.min(score, 100) + deepConf) / 2);
    } else if (Number.isFinite(deepConf ?? NaN)) {
      finalConfidence = Math.round(deepConf);
    }
    // ALIGNED + PAKKA + council PASSED → a bounded +5 (both engines + gate
    // agree — the strongest stamp the board can show), capped at 99.
    if (decision === 'ENTER' && councilGate === 'PASSED') {
      finalConfidence = Math.min(99, (finalConfidence ?? 0) + 5);
    }
  }

  return {
    ok: true,
    version: 'v21.36.6',
    alignment,          // 'ALIGNED' | 'CONFLICT' | 'PARTIAL' | 'WATCH'
    decision,           // 'ENTER' | 'ARMED' | 'HOLD' | 'STAND_ASIDE' | 'WATCH'
    mtf: { side: mtfSide, superScore: Number.isFinite(score) ? score : null, pukka },
    deep: {
      side: deepSide,
      confidence: deepConf,
      grade: deepSig?.grade ?? null,
      svaAction,
      veto: deepVeto,
      councilGate,
      edge: deep?.edge ? {
        winRate: Number.isFinite(Number(deep.edge.winRate)) ? Number(deep.edge.winRate) : null,
        avgR: Number.isFinite(Number(deep.edge.avgR)) ? Number(deep.edge.avgR) : null,
        trades: deep.edge.trades ?? null,
        good: Number(deep.edge.avgR ?? 0) > 0.05 && Number(deep.edge.winRate ?? 0) >= 45,
      } : null,
    },
    finalConfidence,
    decisionLabel: {
      ENTER: '🟢 COMBINED ENTER — MTF + DEEP ENSEMBLE dono align',
      ARMED: '🔵 ARMED — dono align, MTF PAKKA confirm pending',
      HOLD: '🟡 HOLD — deep side disagree (SVA/council gate)',
      STAND_ASIDE: '🔴 STAND ASIDE — MTF vs DEEP engine conflict',
      WATCH: '⚪ WATCH — ek lane absent (partial)',
    }[decision] || decision,
    reason,
    mtfPresent, deepPresent,
  };
}

export async function buildDualRow({ symbol, market, boardSig = null, modeId = 'PRIMARY_5M', holdMin = null, snap = null, fx = null, liveLtp = null, candlesFor = null, perpIntel = null, _ledgerRows = null, _condStatsCache = null }) {
  const mode = PLAN_MODES[String(modeId || 'PRIMARY_5M').toUpperCase()] || PLAN_MODES.PRIMARY_5M;
  const hold = clamp(Number(holdMin) || mode.defaultHoldMin, mode.minHoldMin, mode.maxHoldMin);
  const sym = String(symbol || '').toUpperCase().trim();
  const rawMkt = String(market || 'INDIA').toUpperCase();
  const mkt = rawMkt === 'EQUITY_SIM' ? 'GLOBALFUTURES' : (METALS_SET.has(sym) && (rawMkt === 'CRYPTO' || rawMkt === 'FUTURES') ? 'METALS' : rawMkt);
  const isUsdtPerp = mkt === 'CRYPTO' || mkt === 'FUTURES' || mkt === 'METALS';
  const isGlobalEq = mkt === 'GLOBALFUTURES';
  const isUsdDomain = isUsdtPerp || isGlobalEq;
  const assetClass = METALS_SET.has(sym) || mkt === 'METALS'
    ? 'METALS'
    : (isGlobalEq || EQUITY_SIM_SET.has(sym))
      ? 'EQUITY_SIM'
      : isUsdtPerp ? 'CRYPTO' : 'INDIA';
  const fxTag = isUsdDomain && Number(fx) > 40 && Number(fx) < 150 ? Math.round(Number(fx) * 10) / 10 : 'd';
  // v21.23.14 [CACHE-IDENTITY]: boardSig was not part of the key, so the same
  // symbol built with a different/absent ensemble signal could reuse the
  // other desk's cached row (intermittent false "ENSEMBLE NOT READY" and
  // stale side/verification). Fingerprint the inputs that change the row.
  const sigTag = boardSig
    ? `${String(boardSig.side || '').toUpperCase()}:${String(boardSig.grade || '').toUpperCase()}:${Math.round(Number(boardSig.confidence) || 0)}:${Number(boardSig.signalAge?.ageMs) || 0}`
    : 'none';
  const key = `${mkt}:${sym}:${mode.id}:${hold}:${fxTag}:${sigTag}`;
  const hit = ROW_CACHE.get(key);
  if (hit && Date.now() - hit.at < ROW_TTL_MS && !(Number(liveLtp) > 0) && typeof candlesFor !== 'function') return hit.row;

  // v21.17.0 + v21.22.0: CRYPTO + METALS (XAU/XAG Perps) USDT domain me,
  // GLOBALFUTURES (EQUITY SIM) USD domain me, aur INDIA NSE ₹ domain me.
  let ctxCandles = null, trigCandles = null, ccy = isUsdtPerp ? 'USDT' : isGlobalEq ? 'USD' : 'INR', priceSrc = null, usedFx = null;
  try {
    if (typeof candlesFor === 'function') {
      const [c, t] = await Promise.all([
        Promise.resolve(candlesFor(sym, mode.contextTf, mkt)).catch(() => null),
        Promise.resolve(candlesFor(sym, mode.triggerTf, mkt)).catch(() => null),
      ]);
      ctxCandles = Array.isArray(c) ? c : (c?.candles || null);
      trigCandles = Array.isArray(t) ? t : (t?.candles || null);
      priceSrc = 'custom-candles';
      if (!ctxCandles && !trigCandles) ccy = null;
    } else if (isUsdtPerp) {
      const fetchStart = Date.now();
      let [c, t] = await Promise.all([
        rawTfCandlesUsdt(sym, mode.contextTf, { fx }).catch(() => null),
        rawTfCandlesUsdt(sym, mode.triggerTf, { fx }).catch(() => null),
      ]);
      if ((!c?.candles || !t?.candles) && Date.now() - fetchStart < 2_500) {
        await new Promise(r => setTimeout(r, 250));
        [c, t] = await Promise.all([
          c?.candles ? c : rawTfCandlesUsdt(sym, mode.contextTf, { fx }).catch(() => null),
          t?.candles ? t : rawTfCandlesUsdt(sym, mode.triggerTf, { fx }).catch(() => null),
        ]);
      }
      ctxCandles = c?.candles || null; trigCandles = t?.candles || null;
      priceSrc = c?.src || t?.src || null;
      usedFx = c?.fx ?? t?.fx ?? null;
      if (!ctxCandles && !trigCandles) ccy = null; // honest: koi data nahi
    } else {
      const [c, t] = await Promise.all([
        rawTfCandles(sym, mkt, mode.contextTf).catch(() => null),
        rawTfCandles(sym, mkt, mode.triggerTf).catch(() => null),
      ]);
      ctxCandles = c; trigCandles = t;
      priceSrc = c || t ? (isGlobalEq ? 'us-equity-sim-direct' : 'board-chain') : null;
      if (!ctxCandles && !trigCandles) ccy = null;
    }
  } catch { /* honest degrade below */ }

  // v21.28.0 [F4]: keep a bounded copy of CLOSED trigger bars so the
  // price-only deep-monitor lanes can confirm TP1 on a bar CLOSE (not wick).
  if (Array.isArray(trigCandles) && trigCandles.length >= 3) {
    rememberClosedCandles({
      symbol: sym, market: mkt, tf: mode.triggerTf, candles: trigCandles, now: Date.now(),
    });
  }

  const effectiveLiveLtp = Number(liveLtp) > 0
    ? Number(liveLtp)
    : (!isUsdtPerp && Number(boardSig?.ltp) > 0 ? Number(boardSig.ltp) : null);
  if (effectiveLiveLtp > 0) {
    ctxCandles = overlayLiveTick(ctxCandles, effectiveLiveLtp);
    trigCandles = overlayLiveTick(trigCandles, effectiveLiveLtp);
  }

  const plan = buildPlanFromCandles({
    symbol: sym, market: mkt, mode: mode.id, holdMin: hold,
    ltp: effectiveLiveLtp > 0 ? effectiveLiveLtp : undefined,
    ctxCandles, trigCandles,
  });
  const closedSnap = closedBarSignal({
    symbol: sym, market: mkt, mode, holdMin: hold, ctxCandles, trigCandles,
  });
  const barConfirmation = buildBarConfirmation({
    plan, closedSnap, liveTickOverlay: effectiveLiveLtp > 0,
  });
  // P1-3 Honest Extended Bias: only use `snap` when real 6-TF / 4h+1d snapshot is supplied;
  // when absent, auto-build the lightweight 4h+1d HTF bias so the board can never fire a
  // counter-HTF signal blind. Custom candle fixtures (tests) stay network-free.
  let snapAligned = snap?.ok ? snap : null;
  if (!snapAligned && snap == null && typeof candlesFor !== 'function') {
    const htfSnap = await buildHtfBiasSnapshot(sym, mkt).catch(() => null);
    if (htfSnap?.ok) snapAligned = htfSnap;
  }
  // v21.36.0 CLASSIC (v21.36.4: 25 strategies): compute the regime-weighted 25-strategy
  // consensus from the ACTION timeframe (trigger candles preferred —
  // that is where entry timing lives). MTF_STRATEGY_CONSENSUS=off is the
  // kill-switch; insufficient candles → null (honest missing, no score).
  const strategyConsensus = (() => {
    try {
      const off = ['off', '0', 'false', 'no', 'disable', 'disabled']
        .includes(String(process.env.MTF_STRATEGY_CONSENSUS || '').trim().toLowerCase());
      if (off) return null;
      const bars = (Array.isArray(trigCandles) && trigCandles.length >= 60) ? trigCandles : ctxCandles;
      if (!Array.isArray(bars) || bars.length < 40) return null;
      return evaluateStrategies(bars, { side: plan?.side ?? null, market: mkt, symbol: sym, modeId: mode.id });
    } catch { return null; }
  })();
  const trendFollow = (isUsdtPerp || isGlobalEq)
    ? computeCryptoTrendFollow({
        symbol: sym,
        contextTf: mode.contextTf,
        triggerTf: mode.triggerTf,
        ctxCandles,
        trigCandles,
        liveLtp: effectiveLiveLtp ?? plan?.ltp ?? null,
        strategyConsensus,
        perpIntel,
        htfBias: snapAligned?.ok ? snapAligned.htfBias : null,
        worldIndicators: plan?.worldIndicators || null,
      })
    : null;
  const ledgerSnapRows = _ledgerRows ?? (() => {
    try { return getMtfLedgerSnapshot().rows || []; } catch { return []; }
  })();
  const rowRegime = plan?.ok
    ? classifyRowRegime({ context: plan.context, dir: plan?.side === 'LONG' ? 1 : plan?.side === 'SHORT' ? -1 : 0, trendDir: plan?.context?.dir })
    : null;
  const edgeLookup = () => {
    const eKey = `${mkt}:${rowRegime || ''}:${mode.id}:${plan?.side || ''}`;
    if (_condStatsCache && _condStatsCache.has(eKey)) return _condStatsCache.get(eKey);
    const val = computeConditionalEdgeStats(ledgerSnapRows, { market: mkt, regime: rowRegime, mode: mode.id, side: plan?.side || null });
    if (_condStatsCache) _condStatsCache.set(eKey, val);
    return val;
  };
  const luxQuant = trendFollow?.luxQuant
    ? {
        ...trendFollow.luxQuant,
        edge: edgeLookup(),
      }
    : buildLuxQuantBundle({
        candles5m: Array.isArray(trigCandles) && trigCandles.length >= 25 ? trigCandles : ctxCandles,
        candles15m: Array.isArray(ctxCandles) && ctxCandles.length >= 25 ? ctxCandles : trigCandles,
        market: mkt,
        ledgerRows: ledgerSnapRows,
        mode: mode.id,
        regime: rowRegime,
        side: plan?.side || null,
      });
  const fuse = fuseDualTf({ symbol: sym, market: mkt, boardSig, plan, snap: snapAligned, modeId: mode.id, strategyConsensus, trendFollow, luxQuant });
  // v21.35.0 [A2 MEAN-REV PLUMB]: MEAN_REV_ENABLED ko row-build par ek baar
  // padte hain aur classifySignalFamily/evaluateFamilyFit dono ko plumb
  // karte hain — pehle flag kahin pass hi nahi hota tha, isliye flag-gated
  // MEAN_REVERSION family (CHOP counter-trend) structurally unreachable thi
  // aur env kabhi read nahi hota tha.
  const meanRevEnabled = String(process.env.MEAN_REV_ENABLED || '').toLowerCase() === 'true';

  // INR cross-view (display only): USDT/USD price → ₹ equivalent (fx se)
  const fxShown = usedFx ?? (isUsdDomain ? (Number(fx) > 40 && Number(fx) < 150 ? Number(fx) : 94.95) : null);
  const row = {
    ...fuse,
    assetClass,
    ok: !!plan?.ok,
    error: plan?.ok ? null : (plan?.error || 'plan unavailable'),
    contextTf: mode.contextTf, triggerTf: mode.triggerTf, label: mode.label,
    holdMin: hold,
    quoteCcy: ccy,               // 'USDT' | 'USD' | 'INR' | null
    priceSrc,                    // 'coindcx-fut-usdt' | 'us-equity-sim-direct' | 'board-chain'
    fx: fxShown,                 // USDINR (crypto/metals/global display cross-check)
    ltp: plan?.ltp ?? (!isUsdtPerp && Number(boardSig?.ltp) > 0 ? Number(boardSig.ltp) : null),
    plan: plan?.ok ? {
      entry: plan.plan.entry, entryZoneLow: plan.plan.entryZoneLow, entryZoneHigh: plan.plan.entryZoneHigh,
      pullbackEntry: plan.plan.pullbackEntry, breakoutEntry: plan.plan.breakoutEntry,
      triggerLevel: plan.plan.triggerLevel, stopLoss: plan.plan.stopLoss, stopPct: plan.plan.stopPct,
      t1: plan.plan.t1, t2: plan.plan.t2, netRR: plan.plan.netRR, qty: plan.plan.qty,
      wideStopNote: plan.plan.wideStopNote ?? null,
      chandelierStop: plan.worldIndicators?.chandelierStop ?? null,
    } : null,
    tfFitRatio: plan?.tfFit?.ratioT1 ?? null,
    expectedTravelPct: plan?.tfFit?.expectedTravelPct ?? null,
    suggestedHoldMin: plan?.tfFit?.suggestHoldMin ?? null,
    // v21.46.5 [SYMBOL-PROFILES] ADDITIVE: fee-aware TP1/TP2 re-sizing for
    // tuned symbols (BTC/ETH/XAU/XAG). Planner `plan.plan.t1/t2` stays the
    // source of truth; `tpOptimized` carries the profile pair — TP1 pulled
    // CLOSER (partial profit), TP2 pushed FARTHER (runner) — fee-breakeven
    // floored + SL<entry<T1<T2 (SHORT mirror) invariant-checked. Any
    // violation / incomplete ticket → applied:false no-op, originals kept.
    tpOptimized: (() => {
      try {
        if (!plan?.ok || !(fuse.side === 'LONG' || fuse.side === 'SHORT')) return null;
        const prof = getSymbolProfile(sym, mkt);
        const out = optimizeTpTargets(plan.plan, prof, fuse.side, { market: mkt });
        return {
          t1: out.t1, t2: out.t2, applied: out.applied, notes: out.notes,
          profile: prof ? {
            symbol: prof.symbol, class: prof.class,
            t1Mult: prof.t1Mult, t2Mult: prof.t2Mult,
            atrSlMult: prof.atrSlMult, holdSuggestMin: prof.holdSuggestMin,
          } : null,
        };
      } catch { return null; }
    })(),
    triggerLevel: plan?.plan?.triggerLevel ?? null,
    context: plan?.ok ? {
      dir: plan.context.dir, trend: plan.context.trend, score: plan.context.score,
      struct: plan.context.structure, rsi: plan.context.rsi, adx: plan.context.adx,
      barsInTrend: plan.context.barsInTrend, exhausted: plan.context.exhausted,
      atrPct: plan.context.atrPct, supertrend: plan.context.supertrend, note: plan.context.note,
      // v21.32.0 [PHASE C2 / G5]: squeeze/BB-width/ER pass-through —
      // classifyRowRegime + A3 featureSnapshot dono ko milta hai.
      squeeze: plan.context.squeeze ?? null,
      squeezeFired: plan.context.squeezeFired ?? null,
      bbWidthPct: plan.context.bbWidthPct ?? null,
      er: plan.context.er ?? null,
    } : null,
    // v21.30.0 [S5]: explicit regime label for the R5 filter / UI.
    regime: plan?.ok
      ? classifyRowRegime({ context: plan.context, dir: fuse.dir, trendDir: fuse.trendDir })
      : null,
    // v21.33.0 [PHASE C fv:2 + D1]: decision-grade feature snapshot +
    // strategy-family label. NON-REPAINTING: forming last bar drop karke
    // SIRF closed candles se compute (C1 golden rule). Lookahead-free.
    featureVector: (() => {
      try {
        if (!plan?.ok) return null;
        const closedCtx = Array.isArray(ctxCandles) && ctxCandles.length > 1 ? ctxCandles.slice(0, -1) : ctxCandles;
        const closedTrig = Array.isArray(trigCandles) && trigCandles.length > 1 ? trigCandles.slice(0, -1) : trigCandles;
        const btcCloses = btcCtxClosesFor(sym, mkt, mode.contextTf, priceSrc === 'custom-candles');
        return buildFeatureVector({
          row: {
            symbol: sym, market: mkt, side: fuse.side, tier: fuse.tier,
            superScore: fuse.superScore, context: plan.context, trigger: plan.trigger,
            regime: classifyRowRegime({ context: plan.context, dir: fuse.dir, trendDir: fuse.trendDir }),
            builtAt: Date.now(),
          },
          ctxClosedCandles: Array.isArray(closedCtx) ? closedCtx : null,
          trigClosedCandles: Array.isArray(closedTrig) ? closedTrig : null,
          btcCloses: Array.isArray(btcCloses) ? btcCloses : null,
          now: Date.now(),
        });
      } catch { return null; /* honest degrade — row bina fv chalega */ }
    })(),
    family: (() => {
      try {
        if (!plan?.ok) return null;
        const cls = classifySignalFamily({
          row: { context: plan.context, trigger: plan.trigger, regime: classifyRowRegime({ context: plan.context, dir: fuse.dir, trendDir: fuse.trendDir }) },
          meanRevEnabled, // v21.35.0 [A2]: flag ab classify tak pahunchta hai
        });
        return cls?.primary ?? null;
      } catch { return null; }
    })(),
    // v21.33.0 [PHASE G2]: adaptive TP (MFE p40–50/p75 of winners, SHADOW).
    // Direction invariant hard-coded: suggestion sirf tab valid jab LONG ke
    // liye sl < entry < t1 < t2 (SHORT mirror) ho — warna original levels.
    adaptiveTargets: (() => {
      try {
        if (!plan?.ok || !fuse.side) return null;
        return evaluateAdaptiveTargets({
          plan: { side: fuse.side, entry: plan.plan.entry, stopLoss: plan.plan.stopLoss, t1: plan.plan.t1, t2: plan.plan.t2 },
          rows: _ledgerRows ?? getMtfLedgerSnapshot().rows,
          regime: classifyRowRegime({ context: plan.context, dir: fuse.dir, trendDir: fuse.trendDir }),
          side: fuse.side,
          mode: process.env.ADAPTIVE_TP ?? 'shadow',
        });
      } catch { return null; }
    })(),
    luxQuant,
    trigger: plan?.ok ? {
      dir: plan.trigger.dir, score: plan.trigger.score, broke: plan.trigger.broke,
      opposingFlow: plan.trigger.opposingFlow, reversalRisk: plan.trigger.reversalRisk,
      overextended: Boolean(plan.trigger.overextended),
      postPeakTrap: Boolean(plan.trigger.postPeakTrap), rangePct: plan.trigger.rangePct ?? null,
      pullbackReclaim: plan.trigger.pullbackReclaim,
      roc1: plan.trigger.roc1, roc2: plan.trigger.roc2, roc3: plan.trigger.roc3,
      distEma20Pct: plan.trigger.distEma20Pct,
      volRatio: plan.trigger.volRatio, bodyPct: plan.trigger.bodyPct, rsi: plan.trigger.rsi,
      patterns: plan.trigger.patterns, components: plan.trigger.components?.map(c => ({ k: c.k, ok: c.ok })),
      // v21.57.0: trigger ATR for the live-parity stop-floor gate — the
      // board row previously dropped it, so evaluateLiveEntryQuality fell
      // back to context ATR (1h) and vetoed SWING rows whose 15m-trigger
      // stop was properly >=1.1x the trigger ATR.
      atr: plan.trigger.atr ?? null, atrPct: plan.trigger.atrPct ?? null,
    } : null,
    directionLockLabel: fuse.pakkaDirectionLabel ?? null,
    timePlan: plan?.ok ? plan.timePlan : null,
    warnings: plan?.warnings ?? [],
    ltpInr: ((ccy === 'USDT' || ccy === 'USD') && fxShown && plan?.ltp) ? Math.round(plan.ltp * fxShown * 100) / 100 : null,
    // Top AI Agents + FreeLLMAPI AI guard attribution + wallet/fee rules.
    aiAgents: (() => {
      const guard = getAiGuardModels();
      const topSeats = Array.isArray(boardSig?.votes)
        ? boardSig.votes
          .filter(v => (fuse.dir > 0 && v.dir > 0) || (fuse.dir < 0 && v.dir < 0))
          .sort((a, b) => (Number(b.weight || 1) * Number(b.conf || 50)) - (Number(a.weight || 1) * Number(a.conf || 50)))
          .slice(0, 4)
          .map(v => v.name || v.id)
        : [];
      return {
        voters: boardSig?.voters ?? boardSig?.participating ?? null,
        agreementPct: boardSig?.agreement != null ? Math.round(Number(boardSig.agreement) * 100) : null,
        topSeats,
        svaAction: boardSig?.verify?.action ?? null,
        svaScore: boardSig?.verify?.score != null ? Math.round(Number(boardSig.verify.score)) : null,
        councilModel: boardSig?.aiCouncil?.model || (guard.reachable ? `freellmapi:${guard.fastModel}` : null),
        aiGuardReachable: !!guard.reachable,
        aiGuardFastModel: guard.fastModel,
        aiGuardDeepModel: guard.deepModel,
        aiGuardModels: guard.models,
        // HONESTY: the fallback must never claim a live AI lock. The
        // sentinel's honestLabel says "Rule-Based Guard n/3" when the
        // router is offline and "Live FreeLLMAPI (...)" when it answered.
        aiGuardVerdict: fuse.aiGuard?.honestLabel || fuse.aiGuard?.verdict || 'RULE-GUARD (FreeLLMAPI offline)',
        councilVerdict: boardSig?.aiCouncil?.verdict || boardSig?.aiConfirm?.verdict || (fuse.dualAligned ? 'CONFIRM' : 'WAIT'),
        councilNote: boardSig?.aiCouncil?.note || boardSig?.aiCouncil?.analysis || fuse.aiGuard?.liveNote || null,
      };
    })(),
    feeProtection: plan?.ok && plan.plan?.entry > 0 && normalizeSide(fuse.side) ? {
      roundTripFeePct: defaultRoundTripFeePct(isUsdtPerp ? 'FUTURES' : 'INDIA'),
      feeBreakevenPrice: feeBreakevenFloor({ entry: plan.plan.entry, side: fuse.side, market: isUsdtPerp ? 'FUTURES' : 'INDIA' }),
      zeroLossRule: 'T1/T2 auto profit book + dynamic SL trail + confirmed reversal exit above round-trip fees',
    } : null,
    leverageRule: { below10k: 10, above10k: 5, thresholdINR: 10000, walletDeployPct: 95 },
    // v21.46.0 [METALS BOARD SIGNAL GATE FIX]: XAU/XAG live in METALS lane
    // (separate from main board), so they don't have a boardSig. The old gate
    // required boardSig for ALL assets — metals were structurally blocked.
    // Now: if boardSig exists, use the strict 6-condition check. If boardSig
    // is missing but the row itself is strong (score≥75, triggerFired, side
    // verified), mark ensembleSignalAvailable=true so metals can auto-trade.
    ensembleSignalAvailable: Boolean(
      (boardSig
        && (boardSig.side === 'LONG' || boardSig.side === 'SHORT')
        && (fuse.side === 'LONG' || fuse.side === 'SHORT')
        && String(boardSig.side).toUpperCase() === String(fuse.side).toUpperCase()
        && ['ACTION', 'STRONG', 'ELITE'].includes(String(boardSig.grade || '').toUpperCase())
        && Number(boardSig.confidence) >= 60)
      || (!(boardSig && (boardSig.side === 'LONG' || boardSig.side === 'SHORT'))
        && String(market || '').toUpperCase() === 'METALS'
        && Number(fuse.superScore) >= 75
        && (fuse.side === 'LONG' || fuse.side === 'SHORT')
        && fuse.triggerFired === true)
      || (!(boardSig && (boardSig.side === 'LONG' || boardSig.side === 'SHORT'))
        && Number(fuse.superScore) >= 80
        && ['STRONG', 'ELITE'].includes(String(fuse.tier || '').toUpperCase())
        && (fuse.side === 'LONG' || fuse.side === 'SHORT')
        && fuse.directionVerified === true
        && fuse.triggerFired === true
        && !fuse.counterHtf
        && !fuse.counterTrend
        && !fuse.boardSideConflict
        && !fuse.svaConflict
        && !fuse.councilConflict
        && !fuse.trapVeto
        && !fuse.zoneWallVeto
        && !fuse.reversalRisk
        && !fuse.trendFollowConflict
        && !fuse.trendFollow?.isChop
        && !fuse.trendFollow?.counterAnchor
        && !fuse.trendFollow?.entryTiming?.isLateOrExhausted)
      // v21.47.1 [ULTRA-FAST 5M DUAL-SIDE RULE LANE]: a clean 5m structure
      // verified by the pure RULE gate is a self-sufficient trade signal —
      // mark it ensemble-available even with no boardSig and FreeLLMAPI off,
      // so both LONG and SHORT 5m setups can reach the auto-candidate pool.
      || fuse.ultraClean5m === true
    ),
    signals: {
      // v21.26.3: `aiScore` + `aiTier` are the MAIN ensemble's authoritative
      // numbers (same ones DEEP shows). `superScore` above stays the separate
      // MTF fusion metric.
      board: mainAiSnapshot(boardSig),
      mtf6: snapAligned?.ok && !snapAligned.lightweight ? { consensus: snapAligned.consensus, agreementPct: snapAligned.agreementPct, phase: snapAligned.phase, htfBias: snapAligned.htfBias, ltfTrigger: snapAligned.ltfTrigger, timing: snapAligned.timing?.quality ?? null, tfs: mtfWire6Payload(snapAligned)?.tfs ?? null } : null,
      htf2: snapAligned?.lightweight ? { engine: 'htf2', bias: snapAligned.htfBias, agreementPct: snapAligned.agreementPct, phase: snapAligned.phase, tfs: snapAligned.timeframes || [] } : null,
    },
    barCounts: { ctx: ctxCandles?.length ?? 0, trig: trigCandles?.length ?? 0 },
    // v21.28.0 [F1 CLOSED-BAR CONFIRM — SHADOW FIRST]: forming/live-tick
    // plan (jo abhi decide karta hai) vs last-CLOSED-bar plan. `stable:false`
    // ka matlab signal sirf forming candle par zinda hai — bar close par
    // palat sakta hai. Abhi koi gate NAHI (shadow telemetry); auto lane
    // cfg.closedBarConfirm=true hone par hi stable rows accept karegi.
    closedBarConfirm: barConfirmation.stable === true,
    signalStability: {
      mode: barConfirmation.mode,
      stable: barConfirmation.stable,
      sideStable: barConfirmation.sideStable,
      triggerStable: barConfirmation.triggerStable,
      verifiedStable: barConfirmation.verifiedStable,
      liveTickOverlay: barConfirmation.liveTickOverlay,
      reasons: barConfirmation.reasons,
      note: barConfirmation.note,
    },
    barConfirmation,
    asOf: Date.now(),
  };
  // v21.26.4 [AUTO-ELIGIBILITY HONESTY]: row.autoEligible/counts used to be
  // computed BEFORE the main-AI ensemble gate (ensembleSignalAvailable), so
  // /mtf-dual/live could report `counts.eligible > 0` for rows that
  // mtfProEntryGate always rejected ("main AI-BOARD ensemble signal
  // unavailable"). Fold that gate into the row's own eligibility + blocker
  // with the REAL main-board state (NEUTRAL 44 vs missing) so the UI/API
  // counts match execution. This only TIGHTENS labelling — no gate relaxed.
  if (!row.ensembleSignalAvailable) {
    const mb = row.signals?.board;
    const mbGrade = String(mb?.grade || '').toUpperCase();
    const mbConf = Number(mb?.confidence);
    const mbTier = String(mb?.aiTier || '').toUpperCase();
    const mbScore = Number(mb?.aiScore);
    const mbLabel = mb
      ? `main AI-BOARD grade ${mbGrade || 'UNKNOWN'}${Number.isFinite(mbConf) ? ' conf ' + mbConf : ''}${mb.side ? ' ' + mb.side : ''}`
        + `${mbTier ? ` (AI ${mbTier}${Number.isFinite(mbScore) ? ' ' + mbScore : ''})` : ''}`
      : 'main AI-BOARD signal missing (fresh scan/coverage ka wait)';
    row.autoEligible = false;
    row.autoBlockers = Array.from(new Set([
      ...(row.autoBlockers || []),
      `${mbLabel} — ACTION+/confidence 60+ aligned signal chahiye`,
    ]));
  }
  // v21.23.14 [AUTO/MANUAL PARITY]: expose the main AI-BOARD signal age and
  // make a <5m-old signal auto-ineligible too. Manual PAPER/LIVE already
  // rejects it in mtfProEntryGate, but the auto lane never saw the age.
  const mainSignalAgeMs = Number(boardSig?.signalAge?.ageMs);
  row.mainSignalAgeMs = Number.isFinite(mainSignalAgeMs) && mainSignalAgeMs >= 0 ? mainSignalAgeMs : null;
  if (row.mainSignalAgeMs != null && row.mainSignalAgeMs < 5 * 60_000) {
    row.autoEligible = false;
    const ageBlocker = `main AI-BOARD signal sirf ${Math.max(0, Math.round(row.mainSignalAgeMs / 60_000))}m old - stability confirm pending`;
    row.autoBlockers = Array.from(new Set([...(row.autoBlockers || []), ageBlocker]));
  }
  // v21.46.x [LIVE-AGAINST ENTRY GATE] — the trigger confirmation is a stable
  // CLOSED-bar read (anti-repaint, up to 5m old by design), but the card price
  // is SSE-live. If the LIVE tick has already moved AGAINST the confirming side
  // by a meaningful fraction of the risk, this is a LATE/chase setup: the move
  // the board confirms has partly happened and started back — entering now has
  // the high-SL-hit probability the operator reported ("board old, card live,
  // signal opposite / late, extra SL hits"). We measure the against-move against
  // the CONFIRMING closed-bar entry (the anti-repaint anchor), NOT the live-
  // anchored plan entry (which would read ~0 by construction).
  // SHADOW by default: exposes `liveAgainst` evidence on the row + a driver; it
  // only TIGHTENS auto-eligibility when flipped to enforce. Never loosens.
  {
    const gateMode = String(process.env.MTF_LIVE_AGAINST_GATE || 'shadow').trim().toLowerCase();
    const threshR = Number(process.env.MTF_LIVE_AGAINST_THRESH_R) > 0
      ? Number(process.env.MTF_LIVE_AGAINST_THRESH_R) : 0.20;
    const refEntry = Number(closedSnap?.entry ?? plan?.plan?.entry) || 0;
    const refSl = Number(closedSnap?.stopLoss ?? plan?.plan?.stopLoss) || 0;
    const risk = Math.abs(refEntry - refSl);
    const live = Number(effectiveLiveLtp) || 0;
    const dir = fuse.side;
    const againstR = (dir === 'LONG' || dir === 'SHORT') && refEntry > 0 && risk > 0 && live > 0
      ? (dir === 'LONG' ? (refEntry - live) : (live - refEntry)) / risk
      : 0;
    const liveAgainst = againstR >= threshR;
    row.liveAgainst = liveAgainst;
    row.liveAgainstPct = +Math.max(0, againstR).toFixed(3);
    row.liveAgainstGate = gateMode === 'enforce' ? 'enforce' : 'shadow';
    if (liveAgainst && gateMode === 'enforce') {
      // enforce: TIGHTEN auto-eligibility — never loosen. The late/chase entry
      // is blocked; the UI shows the exact reason.
      row.autoEligible = false;
      row.autoBlockers = Array.from(new Set([
        ...(row.autoBlockers || []),
        `live tick already ${againstR.toFixed(2)}R against the ${dir} setup (≥${threshR}R) — late/chase, would hit SL (live-against gate, enforce)`,
      ]));
    } else if (liveAgainst) {
      // shadow: surface as a visible autoBlocker reason (UI shows it) but do
      // NOT flip autoEligible — this is observation-only, no behavior change.
      row.autoBlockers = Array.from(new Set([
        ...(row.autoBlockers || []),
        `⚠ live-against ${againstR.toFixed(2)}R vs ${dir} setup (≥${threshR}R) — late/chase risk (SHADOW: not blocking; MTF_LIVE_AGAINST_GATE=enforce to block)`,
      ]));
    }
  }
  ROW_CACHE.set(key, { at: Date.now(), row });
  while (ROW_CACHE.size > ROW_CACHE_MAX) {
    const k = ROW_CACHE.keys().next().value;
    if (k === undefined) break;
    ROW_CACHE.delete(k);
  }
  return row;
}

// ------------------------------------------------------------
// 3) BOARD VIEW (matches) — Top 6 Deep-Trend (LONG or SHORT) symbols
//    + GOLD & SILVER (XAU/XAG Perps) + EQUITY SIM (US Global)
// ------------------------------------------------------------
const _boardCache = new Map();

// v21.36.7 [BOARD MUST STAY 2s — deep lane NEVER blocks the board build]
// The combined MTF+DEEP verdict (v21.36.6) originally AWAITed the
// per-symbol deep ensemble inside getDualMtfBoard (12s/row cap) — a cold
// 29-model build stalled the board's own 2s ultra-fast cycle for 7–12s,
// the UI's 2s polls piled up, and the MTF board read as "failed" even
// though every market returned 200. Contract fix: the deep lane is
// single-flight background warming (fire-and-forget; results land in
// _deepWarm 90s), and the board stamps SYNC from that warm store only —
// zero await in the board path. First poll stamps the partial verdicts
// already available (honest PARTIAL/WATCH), the warm runs resolve and
// the NEXT 2s cycle stamps the full combined verdict.
const DEEP_WARM_TTL_MS = 90_000;
const _deepWarm = new Map();      // `${mkt}:${sym}` → { at, deep }
const _deepWarming = new Map();   // `${mkt}:${sym}` → in-flight Promise (single-flight)

function _deepWarmKey(mkt, sym) { return `${String(mkt).toUpperCase()}:${String(sym).toUpperCase()}`; }

/** SYNC stamp: latest warm deep result (within TTL) for a board row. No await. */
function deepWarmLookup(mkt, sym) {
  const k = _deepWarmKey(mkt, sym);
  const hit = _deepWarm.get(k);
  if (!hit) return null;
  if (Date.now() - hit.at > DEEP_WARM_TTL_MS) { _deepWarm.delete(k); return null; }
  return hit.deep;
}

/** FIRE-AND-FORGET single-flight warm: start a deep run (or join one) and
 *  store its result for the next board cycle. NEVER awaited by the board.
 *  deepFor(sym, mkt) is caller-injected (30s-cached getDeepSignal). */
function deepWarmFire(mkt, sym, deepFor) {
  const k = _deepWarmKey(mkt, sym);
  const existing = _deepWarming.get(k);
  if (existing) return;
  const p = deepFor(sym, mkt)
    .then((deep) => {
      if (deep) {
        _deepWarm.set(k, { at: Date.now(), deep });
        while (_deepWarm.size > 200) { // bound: the known universe is ~5 desks × 20 symbols
          const oldest = _deepWarm.keys().next().value;
          if (oldest === undefined) break;
          _deepWarm.delete(oldest);
        }
      }
    })
    .catch(() => { /* honest: a failed warm just stays warming */ })
    .finally(() => { _deepWarming.delete(k); });
  _deepWarming.set(k, p);
  p.catch(() => {}); // keep the promise chain quiet (result is fire-and-forget)
}

const SIDEABLE = new Set(['LONG', 'SHORT']);
// P3: per-market auto-link candidate-pool size. CRYPTO is env-tunable
// (MTF_BOARD_CRYPTO_UNIVERSE, default 19 = the original CRYPTO list length,
// clamped 18–50) so the user can widen the scored universe without widening
// the 6-row display. The default (env unset) returns 19 — exactly the old
// `slice(0,20)` behavior on the 19-symbol list — so P3 is a true no-op
// unless the knob is raised to pull in the appended liquid perps.
function _candidateUniverseSize(mkt, includeExtended = false) {
  if (mkt === 'CRYPTO' || mkt === 'FUTURES') {
    const raw = Number(process.env.MTF_BOARD_CRYPTO_UNIVERSE);
    if (Number.isFinite(raw) && raw >= 18) return Math.min(52, Math.floor(raw));
    return includeExtended ? 50 : 24;
  }
  return 20;
}

// v21.47.x [CRYPTO UNIVERSE RESTORE]: full liquid perps list for board + auto.
// USER SPEC: "Crypto Universal" button — BTC/ETH/XAU/XAG exclude, top 4 LONG + top 4 SHORT trending.
// PINNED assets (BTC/ETH/SOL/XAU/XAG) board me sticky rehti hain via PINNED_SYMBOLS;
// universal view me unko EXCLUDE karke sirf trending mid-caps dikhate hain.
const _CRYPTO_UNIVERSE = [
  'BTC','ETH','SOL','BNB','XRP','DOGE','ADA','AVAX','LINK',
  'SUI','NEAR','INJ','ARB','OP','DOT','WLD','ZRO','LTC',
  'BCH','ETC','TRX','POL','AAVE','UNI','ATOM','FIL','APT',
  'TIA','LDO','MKR','ENA','IMX','JUP','PYTH','ORDI','SEI',
  'EIGEN','PEPE','SHIB','WIF','GRT','RNDR','FET','KAS','SNX',
  'BOND','XLM','ONDO','TRB','DYDX','PENDLE','MEME',
];

export const DEFAULT_DUAL_SYMBOLS = {
  CRYPTO: _CRYPTO_UNIVERSE,
  FUTURES: _CRYPTO_UNIVERSE,
  METALS: ['XAU', 'XAG'],
  GLOBALFUTURES: ['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'AMD', 'SPY', 'QQQ'],
  EQUITY_SIM: ['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'AMD', 'SPY', 'QQQ'],
  INDIA: ['RELIANCE', 'TCS', 'HDFCBANK', 'ICICIBANK', 'INFY', 'SBIN', 'BHARTIARTL', 'LT', 'AXISBANK', 'KOTAKBANK', 'ITC', 'SUNPHARMA', 'BAJFINANCE', 'MARUTI'],
};

function rankDualRows(rows, minBar = 80) {
  // DIRECTION HONESTY: NEUTRAL/sub-WATCH rows (score < 50) must never render as
  // LONG/SHORT calls — the board shows only WATCH+ directional setups.
  const watchFloor = Number(SUPER_TIERS.WATCH) || 50;
  const directionalRows = rows.filter(r => r && r.ok && SIDEABLE.has(r.side));
  const candidateRows = directionalRows.filter(r => (Number(r.superScore) || 0) >= watchFloor || r.directionVerified);
  candidateRows.sort((a, b) => {
    const aAutoHigh = Number(!!a.autoEligible && !!a.directionVerified && (a.superScore ?? 0) >= minBar);
    const bAutoHigh = Number(!!b.autoEligible && !!b.directionVerified && (b.superScore ?? 0) >= minBar);
    if (bAutoHigh !== aAutoHigh) return bAutoHigh - aAutoHigh;
    const aPakka = Number(!!a.directionVerified && !a.trapVeto && !a.zoneWallVeto && (a.superScore ?? 0) >= minBar);
    const bPakka = Number(!!b.directionVerified && !b.trapVeto && !b.zoneWallVeto && (b.superScore ?? 0) >= minBar);
    if (bPakka !== aPakka) return bPakka - aPakka;
    const aHigh = Number((a.superScore ?? 0) >= minBar && a.trendDir !== 0 && !a.reversalRisk);
    const bHigh = Number((b.superScore ?? 0) >= minBar && b.trendDir !== 0 && !b.reversalRisk);
    if (bHigh !== aHigh) return bHigh - aHigh;
    if (!!b.autoEligible !== !!a.autoEligible) return Number(b.autoEligible) - Number(a.autoEligible);
    const aClean = Number(a.trendDir !== 0 && !a.reversalRisk && !a.trapVeto && (a.superScore ?? 0) >= 65);
    const bClean = Number(b.trendDir !== 0 && !b.reversalRisk && !b.trapVeto && (b.superScore ?? 0) >= 65);
    if (bClean !== aClean) return bClean - aClean;
    const aFresh = (a.earlyIgnition || a.trigger?.pullbackReclaim || ((a.context?.barsInTrend ?? 5) <= 8)) ? 3 : 0;
    const bFresh = (b.earlyIgnition || b.trigger?.pullbackReclaim || ((b.context?.barsInTrend ?? 5) <= 8)) ? 3 : 0;
    const aAi = (a.aiGuard?.approvedCount ?? 0) >= 3 ? 2 : 0;
    const bAi = (b.aiGuard?.approvedCount ?? 0) >= 3 ? 2 : 0;
    // v21.50.0 [FIX #3 — PAKKA RECALIBRATION]: the accuracy lab (30d/9sym)
    // found PAKKA-certified (directionVerified) rows underperforming on NET R
    // vs CONFLICT-survivor rows, so the certificate was "working backwards"
    // when it got the dominant +4 boost here — fresh, genuinely-clean signals
    // were being crowded out of top priority by the PAKKA flag. De-weight the
    // PAKKA bonus to +1 (still a tie-breaker, no longer the primary key) so
    // ranking keys off real signal strength first. The ENFORCE gate
    // (mtfAutoLink row.directionVerified !== true blocks live/paper entry) is
    // deliberately UNTOUCHED — this is signal-quality recalibration only, not
    // loosening an MTF entry gate.
    const aEff = (a.superScore ?? 0) + (a.directionVerified ? 1 : 0) + aFresh + aAi + (a.dualAligned ? 1 : 0);
    const bEff = (b.superScore ?? 0) + (b.directionVerified ? 1 : 0) + bFresh + bAi + (b.dualAligned ? 1 : 0);
    return bEff - aEff;
  });
  return candidateRows;
}

/**
 * v21.23.13 EARLY RADAR — leading signals BEFORE full PAKKA verification.
 *
 * USER PROBLEM: "trend pura banne ke baad signal milta hai — late entry se
 * TP1/TP2 reach nahi hote". Root cause: top-6 ranking by superScore
 * structurally favours mature trends (verified rows outrank fresh ignition),
 * so the earliest actionable wave never reaches the cards.
 *
 * Radar sirf UNCONFIRMED leading setups dikhata hai (earlyIgnition ya
 * trigger-fired-but-not-yet-verified). Ye auto/live lane me KABHI nahi
 * jaate — `autoBlockers` intact rehte hain; PAKKA verify hone par row
 * khud main cards me promote ho jati hai. Counter-HTF / counter-trend /
 * reversal-risk rows radar me bhi nahi aate (wahi hard veto).
 */
export function buildEarlyRadar(rows, limit = 3) {
  if (!Array.isArray(rows)) return [];
  const max = Math.max(1, Math.min(5, Number(limit) || 3));
  const seen = new Set();
  return rows
    .filter(r => r && r.ok && SIDEABLE.has(r.side))
    .filter(r => (Number(r.superScore) || 0) >= 50) // noise floor: weak rows radar me nahi
    .filter(r => !r.directionVerified && !r.counterHtf && !r.counterTrend)
    .filter(r => !r.reversalRisk && !r.trapVeto && !r.zoneWallVeto)
    .filter(r => !!r.earlyIgnition || !!r.triggerFired)
    .sort((a, b) => {
      if (!!b.earlyIgnition !== !!a.earlyIgnition) return Number(!!b.earlyIgnition) - Number(!!a.earlyIgnition);
      if (!!b.triggerFired !== !!a.triggerFired) return Number(!!b.triggerFired) - Number(!!a.triggerFired);
      return (Number(b.superScore) || 0) - (Number(a.superScore) || 0);
    })
    .filter(r => {
      const k = String(r.symbol || '').toUpperCase();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, max)
    .map(r => ({
      symbol: r.symbol,
      market: r.market,
      side: r.side,
      superScore: r.superScore ?? null,
      tier: r.tier ?? null,
      quoteCcy: r.quoteCcy ?? null,
      ltp: r.ltp ?? null,
      entry: r.plan?.entry ?? null,
      triggerLevel: r.triggerLevel ?? null,
      stopLoss: r.plan?.stopLoss ?? null,
      t1: r.plan?.t1 ?? null,
      t2: r.plan?.t2 ?? null,
      earlyIgnition: !!r.earlyIgnition,
      triggerFired: !!r.triggerFired,
      tfFit: r.tfFit ?? null,
      reason: r.earlyIgnition
        ? 'EARLY IGNITION — 5m/1m momentum + EMA stack fresh, deep-trend PAKKA confirm pending'
        : 'TRIGGER FIRED — HTF/PAKKA alignment confirm pending',
      blockers: (r.autoBlockers || []).slice(0, 5),
      asOf: r.asOf ?? null,
    }));
}

export async function getDualMtfBoard({ market = 'INDIA', mode = 'PRIMARY_5M', holdMin = null, boardSigs = [], minScore = 80, entryFloor = null, limit = TOP_DEEP_TREND_LIMIT, includeExtended = false, fx = null, fresh = false, force = false, candlesFor = null, deepFor = null } = {}) {
  ensureMtfLedgerHydrated();
  const rawMkt = String(market || 'INDIA').toUpperCase();
  const mkt = rawMkt === 'EQUITY_SIM' ? 'GLOBALFUTURES' : rawMkt;
  const modeId = DUAL_BOARD_MODES.includes(String(mode || 'PRIMARY_5M').toUpperCase()) ? String(mode || 'PRIMARY_5M').toUpperCase() : 'PRIMARY_5M';
  const mode0 = PLAN_MODES[modeId] || PLAN_MODES.PRIMARY_5M;
  const hold = clamp(Number(holdMin) || mode0.defaultHoldMin, mode0.minHoldMin, mode0.maxHoldMin);
  const maxRows = includeExtended
    ? Math.max(1, Math.min(50, Number(limit) || 50))
    : Math.max(1, Math.min(TOP_DEEP_TREND_LIMIT, Number(limit) || TOP_DEEP_TREND_LIMIT));
  const isUsdtPerpDesk = mkt === 'CRYPTO' || mkt === 'FUTURES' || mkt === 'METALS';
  const isGlobalEqDesk = mkt === 'GLOBALFUTURES';
  const fxTag = (isUsdtPerpDesk || isGlobalEqDesk) && Number(fx) > 40 && Number(fx) < 150 ? Math.round(Number(fx) * 10) / 10 : 'd';
  const sigFp = (boardSigs || []).slice(0, 6).map(s => `${s?.symbol || ''}:${s?.side || ''}`).join(',');
  const key = `${mkt}:${modeId}:${hold}:${minScore}:${entryFloor ?? ''}:${maxRows}:${includeExtended ? 1 : 0}:${boardSigs.length}:${sigFp}:${fxTag}`;
  const now = Date.now();
  const hit = _boardCache.get(key);
  // v21.47.0 [STALE-CACHE GUARD] + v21.53.3: cache is fresh only within TTL
  // AND within max-stale bound (6s). A stuck candle source must never
  // silently serve rows older than BOARD_MAX_STALE_MS, and a one-off HTF
  // fetch miss must not lock `htf=null` for half a minute.
  const staleBound = Math.max(BOARD_TTL_MS, BOARD_MAX_STALE_MS);
  if (hit && !fresh && !force && typeof candlesFor !== 'function' && now - hit.at < staleBound) return { ...hit.payload, cached: true };

  const coalesce = typeof candlesFor !== 'function' && !force;
  if (coalesce && _inflightBoards.has(key)) return _inflightBoards.get(key);

  const sharedLedgerRows = (() => {
    try { return getMtfLedgerSnapshot().rows || []; } catch { return []; }
  })();
  const sharedCondStatsCache = new Map();

  const runBuild = async () => {

  // Build candidate pool: ALWAYS use the core liquid universe symbols
  // (DEFAULT_DUAL_SYMBOLS: BTC, ETH, SOL, DOGE, XRP, BNB, SUI, NEAR, AVAX, LINK, ZRO, WLD, XAU, XAG, etc.)
  // enriched with boardSig metadata (normalizing B-BTC_USDT / BTCINR / BTCUSDT -> BTC).
  const normSymKey = (raw) => String(raw || '').toUpperCase().trim()
    .replace(/^B-/, '').replace(/[._-](USDT|USDC|INR|USD|PERP)$/, '')
    .replace(/(USDT|USDC|INR)$/, '');
  const bySym = new Map();
  for (const s of (boardSigs || [])) {
    if (s?.symbol) {
      bySym.set(String(s.symbol).toUpperCase(), s);
      const baseKey = normSymKey(s.symbol);
      if (baseKey && !bySym.has(baseKey)) bySym.set(baseKey, s);
    }
  }
  const seen = new Set();
  const candidates = [];
  for (const sym of (DEFAULT_DUAL_SYMBOLS[mkt] || DEFAULT_DUAL_SYMBOLS.CRYPTO)) {
    const up = String(sym).toUpperCase();
    if (!seen.has(up)) {
      seen.add(up);
      const matchSig = bySym.get(up);
      candidates.push(matchSig ? { ...matchSig, symbol: up } : { symbol: up, market: mkt, side: null });
    }
  }
  // P3 (more 80+ candidates, honestly): the auto-link candidate pool size is
  // env-tunable for the CRYPTO universe so a wider symbol list gets scored
  // (more top-6 candidates + more auto-link rows) while the display top-6 is
  // unchanged. MTF_BOARD_CRYPTO_UNIVERSE: default 18, clamped 18–50. Other
  // markets keep their fixed pool (20).
  const targetPool = candidates.slice(0, _candidateUniverseSize(mkt, includeExtended));

  // v21.54.2 [100ms ULTRA-FAST FUT]: keep the Bybit linear public WS subscribed
  // for this board's bases. Board row `ltp` then seeds from futBookSnapshot()
  // at ~100ms push freshness instead of a 0.7–5s REST snapshot, even when no
  // browser SSE client is connected. Non-USDT desks / injected test candles
  // never open a socket.
  if (isUsdtPerpDesk && typeof candlesFor !== 'function') {
    try { ensureBybitFutSubscribed(targetPool.map(r => r?.symbol)); } catch { /* non-fatal */ }
  }

  // v21.22.0 ULTRA-FAST 24x7 DIRECT LIVE TICK OVERLAY: fetch real-time CoinDCX Futures prices
  // once per board scan and stamp each symbol's live price into the latest candle.
  const livePriceBySym = new Map();
  if (typeof candlesFor !== 'function') {
    try {
      // v21.46.x [WS-BOOK-FIRST LIVE PRICE]: the live WS book (cxBookState)
      // is the SAME ~1/sec CoinDCX feed the card / SSE price reads — and the
      // SAME source the candle overlay's forming bar uses (cxWsCandles._futTick).
      // It is FRESHER than fetchFuturesPrices, which serves CoinDCX REST
      // (internally ~20s-cached) whenever REST is up. So the board's row `ltp`
      // (card price + entry anchor) is now SEEDed from the live WS book; REST
      // only gap-fills symbols the book has no fresh row for (a quiet pair
      // still contributes its last traded price — the book's heartbeat keeps
      // `at` fresh). Headless (no client driving the socket → empty book)
      // falls back to REST wholesale, so the board is never left without a
      // price. This closes the "board price trails the live CoinDCX price"
      // gap: both now come from the same live feed.
      const book = futBookSnapshot(60_000);
      for (const [pair, bRow] of book.entries()) {
        const symKey = String(bRow?.base || pair).toUpperCase();
        const px = Number(bRow?.last);
        if (symKey && px > 0) livePriceBySym.set(symKey, px);
      }
      // Per-symbol REST gap-fill: only for symbols the live book didn't cover.
      // When the book is populated (site open) this is a no-op for the fresh
      // symbols, so the board never rides the laggier REST price; when the
      // book is empty (headless) it fills everything exactly as before.
      if (livePriceBySym.size === 0 || book.size < targetPool.length) {
        const fpx = await fetchFuturesPrices({ maxAgeMs: fresh ? 700 : 1200 });
        const fpxRows = Array.isArray(fpx) ? fpx : (fpx?.rows || []);
        for (const row of fpxRows) {
          const symKey = String(row?.base || row?.symbol || '').toUpperCase();
          if (symKey && livePriceBySym.has(symKey)) continue; // live WS wins
          const px = Number(row?.last ?? row?.ltp ?? row?.mark);
          if (symKey && px > 0) livePriceBySym.set(symKey, px);
        }
      }
    } catch { /* non-fatal */ }
  }

  const perpMap = (isUsdtPerpDesk && typeof candlesFor !== 'function')
    ? await getPerpIntelFor(targetPool.map(s => s.symbol), 250).catch(() => null)
    : null;

  const rows = [];
  const CONCURRENCY = 6;
  const queue = [...targetPool];
  // v21.54.0: upstream legs now race (~1s worst case); give a cold/slow
  // network a 9s per-row budget instead of 4.5s (which was shorter than the
  // old 8s Binance timeout and turned every crypto row into a timeout).
  const poolDeadline = typeof candlesFor === 'function' ? Infinity : Date.now() + 25_000;
  const worker = async () => {
    while (queue.length) {
      if (Date.now() > poolDeadline) break;
      const sig = queue.shift();
      if (!sig) return;
      const symUp = String(sig.symbol || '').toUpperCase();
      try {
        const buildP = buildDualRow({
          symbol: symUp, market: mkt,
          // [BOARD-SIG PLACEHOLDER FIX]: symbols absent from the main board sit
          // in the pool as a sideless `{ symbol, market, side: null }` stub.
          // Passing that stub as `boardSig` made mainAiSnapshot() emit an
          // "UNKNOWN grade/conf 0" board block AND made the strict `!boardSig`
          // ensemble fallback (>=80 STRONG/ELITE + verified + trigger fired +
          // no conflicts) unreachable. A sideless stub is "no board signal";
          // no gate is relaxed — the fallback's own conditions still apply.
          boardSig: sig && (sig.side === 'LONG' || sig.side === 'SHORT') ? sig : null,
          modeId, holdMin: hold,
          snap: null, fx, liveLtp: livePriceBySym.get(symUp) ?? null, candlesFor,
          perpIntel: perpMap?.get(symUp) ?? null,
          _ledgerRows: sharedLedgerRows,
          _condStatsCache: sharedCondStatsCache,
        });
        const remainMs = typeof candlesFor === 'function' ? 30_000 : Math.max(1_500, Math.min(9_000, poolDeadline - Date.now()));
        const row = typeof candlesFor === 'function'
          ? await buildP
          : await Promise.race([
              buildP,
              new Promise(resolve => {
                const t = setTimeout(() => resolve({
                  ok: false, symbol: symUp, market: mkt, mode: modeId, error: 'candle fetch timeout (>9s)',
                  superScore: null, tier: 'NEUTRAL', side: null, autoEligible: false, autoBlockers: ['candle fetch timeout'],
                  contextTf: mode0.contextTf, triggerTf: mode0.triggerTf, holdMin: hold, asOf: Date.now(),
                }), remainMs);
                if (typeof t.unref === 'function') t.unref();
              }),
            ]);
        rows.push(row);
      } catch (e) {
        rows.push({
          ok: false, symbol: symUp, market: mkt, mode: modeId, error: e?.message || 'row failed',
          superScore: null, tier: 'NEUTRAL', side: null, autoEligible: false, autoBlockers: ['row compute failed'],
          contextTf: mode0.contextTf, triggerTf: mode0.triggerTf, holdMin: hold, asOf: Date.now(),
        });
      }
      // Cooperative yield so heavy synchronous indicator passes never freeze Node's WS/SSE event loop
      if (typeof candlesFor !== 'function' && queue.length > 0) await yieldMacrotask();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, targetPool.length)) }, () => worker()));

  const attachCrossDeskRows = mkt !== 'INDIA';
  let metalsRowsRaw = [];
  let equitySimRowsRaw = [];
  if (attachCrossDeskRows) {
    // v21.54.0 [BOARD LATENCY]: cross-desk rows (XAU/XAG + equity sim) are
    // display garnish on the crypto board. They used to run SEQUENTIALLY after
    // the crypto rows and, when their upstream was slow (~9s), held the whole
    // response — making even a 1s-fresh crypto row look 9s stale. Run both
    // legs together, each capped at 2.5s (injected test candlesFor = no cap).
    const capCrossDesk = (p) => (typeof candlesFor === 'function'
      ? p
      : Promise.race([
          p,
          new Promise(resolve => {
            const t = setTimeout(() => resolve([]), 2_500);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]));
    const metalsP = Promise.all(['XAU', 'XAG'].map(sym => {
      const existing = rows.find(r => r?.symbol === sym && r?.ok);
      if (existing) return Promise.resolve(existing);
      return buildDualRow({
        symbol: sym, market: 'METALS', boardSig: bySym.get(sym) || null,
        modeId, holdMin: hold, snap: null, fx, liveLtp: livePriceBySym.get(sym) ?? null, candlesFor,
        _ledgerRows: sharedLedgerRows,
        _condStatsCache: sharedCondStatsCache,
      }).catch(() => null);
    }));
    const equityP = Promise.all(['NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMD'].map(sym => {
      const existing = rows.find(r => r?.symbol === sym && r?.ok);
      if (existing) return Promise.resolve(existing);
      return buildDualRow({
        symbol: sym, market: 'GLOBALFUTURES', boardSig: bySym.get(sym) || null,
        modeId, holdMin: hold, snap: null, fx, liveLtp: null, candlesFor,
        _ledgerRows: sharedLedgerRows,
        _condStatsCache: sharedCondStatsCache,
      }).catch(() => null);
    }));
    [metalsRowsRaw, equitySimRowsRaw] = await Promise.all([capCrossDesk(metalsP), capCrossDesk(equityP)]);
    if (typeof candlesFor !== 'function') await yieldMacrotask();
  }
  // v21.36.9 [METALS-ONLY VISIBILITY]: `metalsRows` keeps the legacy UI
  // contract (WATCH+ / directionVerified rows only). The auto engine's
  // metals-only lane needs BOTH XAU/XAG rows even while they are still
  // NEUTRAL/sub-50 so it can report the exact near-miss (score/trigger/dir)
  // and fire the moment PAKKA + trigger + score≥75 lands. `metalsRowsAll` is
  // the unfiltered source array; existing consumers are untouched.
  const metalsRowsAll = metalsRowsRaw.filter(Boolean).map(r => ({ ...r, checklist: undefined }));
  const metalsRows = rankDualRows(metalsRowsAll, Number(minScore || 80)).map(r => ({ ...r, checklist: undefined }));
  // v21.54.3 [PINNED XAU/XAG VISIBLE]: a built-but-neutral XAU/XAG row must
  // still render in the Gold & Silver lane (same sticky contract as the main
  // trimmed array below) — never hide gold/silver just because score < bar.
  for (const r of metalsRowsAll) {
    const s = String(r?.symbol || '').toUpperCase();
    if (!r?.ok || (s !== 'XAU' && s !== 'XAG')) continue;
    if (metalsRows.some(x => String(x?.symbol || '').toUpperCase() === s)) continue;
    metalsRows.push({ ...r, checklist: undefined, pinned: true, pinnedReason: 'STICKY — always on board' });
  }
  const equitySimRows = rankDualRows(equitySimRowsRaw.filter(Boolean), Number(minScore || 80)).slice(0, 6).map(r => ({ ...r, checklist: undefined }));

  const minBar = Number(minScore || 80);
  const candidateRows = rankDualRows(rows, minBar);
  let trimmed = candidateRows.slice(0, maxRows);

  // v21.44.5 [PINNED STICKY ASSETS]: BTC, ETH (CRYPTO lane) aur XAU, XAG
  // (METALS lane) ko ALWAYS board pe show karo — score < minScore hone par bhi
  // unko inject kar do, top pe sort karo, pinned flag lagao. Deep analysis bhi
  // unke liye always fire.
  // NOTE: XAU/XAG live in metalsRowsRaw (METALS lane), not in main `rows`.
  // We merge pinned symbols from ALL lanes into the main `trimmed` array.
  // v21.56+ [SOL PINNED]: SOL bhi sticky — user spec: BTC/ETH/XAU/XAG/SOL
  // hamesha board pe (score < minScore pe bhi), deep analysis always fire.
  const PINNED_SYMBOLS = new Set(['BTC', 'ETH', 'SOL', 'XAU', 'XAG']);
  const pinnedPool = new Map();
  // Scan ALL source lanes for pinned symbols
  for (const src of [rows, metalsRowsRaw, equitySimRowsRaw]) {
    for (const r of (src || [])) {
      if (r && r.ok && PINNED_SYMBOLS.has(String(r.symbol || '').toUpperCase())) {
        const key = String(r.symbol).toUpperCase();
        const existing = pinnedPool.get(key);
        if (!existing || (r.superScore ?? 0) > (existing.superScore ?? 0)) pinnedPool.set(key, r);
      }
    }
  }
  // Inject/update pinned symbols in trimmed (from ANY lane)
  const trimmedSymbols = new Set(trimmed.map(r => String(r.symbol || '').toUpperCase()));
  for (const [sym, pinRow] of pinnedPool) {
    if (!trimmedSymbols.has(sym)) {
      trimmed.push({ ...pinRow, pinned: true, pinnedReason: 'STICKY — always on board' });
    } else {
      const idx = trimmed.findIndex(r => String(r.symbol || '').toUpperCase() === sym);
      if (idx >= 0) trimmed[idx] = { ...trimmed[idx], pinned: true, pinnedReason: 'STICKY — always on board' };
    }
  }
  // Sort: pinned first (by score desc), then rest by existing rank
  trimmed.sort((a, b) => {
    const aPin = a.pinned ? 1 : 0;
    const bPin = b.pinned ? 1 : 0;
    if (bPin !== aPin) return bPin - aPin;
    const aS = Number(a.superScore ?? 0);
    const bS = Number(b.superScore ?? 0);
    return bS - aS;
  });
  trimmed = trimmed.slice(0, maxRows);
  // Also mark metalsRowsAll/mark pinned symbols there for UI consistency
  for (let i = 0; i < metalsRowsAll.length; i++) {
    if (PINNED_SYMBOLS.has(String(metalsRowsAll[i].symbol || '').toUpperCase())) {
      metalsRowsAll[i] = { ...metalsRowsAll[i], pinned: true, pinnedReason: 'STICKY — always on board' };
    }
  }
  const q75 = trimmed.filter(r => r.superScore != null && r.superScore >= Number(minScore));
  const earlyRadar = buildEarlyRadar([...rows, ...metalsRowsRaw, ...equitySimRowsRaw].filter(Boolean), 3);

  // ============================================================
  // v21.36.6 MTF BOARD + DEEP ENSEMBLE → COMBINED FINAL VERDICT
  // (USER ASK: "DEEP ENSEMBLE ANALYSIS ko MTF board se dono combine
  //  karke final verdict do aur improve karo")
  //
  // The DEEP lane = getDeepSignal's per-symbol 29-model ensemble
  // (votes + SVA verify + walk-forward edge + classic-25 strategy
  // consensus). Each top-6 row with a clean side gets:
  //   • row.finalVerdict — fuseMtfDeepVerdict({ row, deep })
  //     (ALIGNED/CONFLICT/PARTIAL → ENTER/ARMED/HOLD/STAND_ASIDE/
  //     WATCH + the 50/50 MTF-super/deep-confidence blend)
  //   • row.deepEnsemble — the raw deep stamp (side/grade/conf/SVA
  //     gate/edge) so the UI shows BOTH lanes + the combined line
  //
  // v21.36.7 CONTRACT: the deep lane must NEVER block the board build.
  // The caller injects `deepFor` (30s-cached single-flight
  // getDeepSignal internally) and we:
  //   1. STAMP SYNC — read each row's latest warm deep result
  //      (deepWarmLookup, 90s TTL, in-memory, zero await).
  //   2. WARM IN BACKGROUND — rows without a warm result fire a
  //      single-flight fire-and-forget deep run (deepWarmFire); the
  //      result lands in _deepWarm and the NEXT 2s board cycle stamps
  //      it. The 2s board contract is restored: a cold deep ensemble
  //      (7–12s) can no longer stall the UI's 2s polls.
  //      Cost: getDeepSignal's 30s cache + single-flight already
  //      dedupe; a missing deep = honest PARTIAL, never an error.
  // Stand-alone auto-blocker: an ENGINE CONFLICT (MTF vs DEEP
  // opposite sides) blocks the row's auto-link (dualAutoCandidates
  // reads autoBlockers; the quality-blocker strip in tradeAll keeps
  // it) — but only when a deep verdict is actually stamped.
  // ============================================================
  // v21.44.5 [PINNED DEEP ANALYSIS]: pinned rows ko deep ensemble me bhi include
  // karo — unka analysis har cycle pe fire ho. Build a unified set: trimmed
  // (which now includes pinned from all lanes) + any pinned symbols from
  // metalsRows/equitySim that weren't in trimmed.
  const deepEligibleRows = trimmed.filter(r => r && r.ok && r.symbol && (SIDEABLE.has(r.side) || r.pinned)).slice(0, Math.min(maxRows, TOP_DEEP_TREND_LIMIT));
  // Also check metals/equity rows for pinned symbols not yet in trimmed
  const trimmedSymbolsSet = new Set(trimmed.map(r => String(r.symbol || '').toUpperCase()));
  const extraPinned = [...metalsRowsAll, ...equitySimRows].filter(r => {
    const sym = String(r?.symbol || '').toUpperCase();
    return r && r.ok && PINNED_SYMBOLS.has(sym) && !trimmedSymbolsSet.has(sym);
  });
  const allDeepEligible = [...deepEligibleRows, ...extraPinned].slice(0, Math.min(maxRows, TOP_DEEP_TREND_LIMIT));
  const deepMeta = { enabled: typeof deepFor === 'function' && allDeepEligible.length > 0, rows: allDeepEligible.length, stamped: 0, warming: 0 };
  if (typeof deepFor === 'function' && allDeepEligible.length > 0) {
    for (const r of allDeepEligible) {
      const deep = deepWarmLookup(mkt, r.symbol);
      const hasDeep = Boolean(deep && deep.ok !== false && deep.signal);
      const fused = fuseMtfDeepVerdict({ row: r, deep: hasDeep ? deep : null });
      r.finalVerdict = fused;
      if (hasDeep) {
        r.deepEnsemble = {
          ok: true,
          side: deep.signal.side ?? null,
          grade: deep.signal.grade ?? null,
          confidence: Number.isFinite(Number(deep.signal.confidence)) ? Number(deep.signal.confidence) : null,
          svaAction: String(deep.signal.verify?.action ?? '').toUpperCase() || null,
          councilGate: deep.signal.council?.gate ? String(deep.signal.council.gate).toUpperCase() : null,
          edge: deep.edge ? { winRate: Number(deep.edge.winRate), avgR: Number(deep.edge.avgR), trades: deep.edge.trades ?? null } : null,
          recheckedAt: deep.recheckedAt ?? null,
        };
        deepMeta.stamped += 1;
      } else {
        r.deepEnsemble = { ok: false, side: null, note: 'deep lane warming (background) — next 2s board cycle stamp karega; honest PARTIAL verdict' };
        deepWarmFire(mkt, r.symbol, deepFor); // fire-and-forget — the board NEVER awaits this
        deepMeta.warming += 1;
      }
      if (fused.decision === 'STAND_ASIDE' || fused.decision === 'HOLD') {
        const blocker = fused.decision === 'STAND_ASIDE'
          ? `DEEP-ENSEMBLE ENGINE CONFLICT: MTF ${fused.mtf.side} vs DEEP ${fused.deep.side} — STAND ASIDE (combined verdict v21.38.0)`
          : `DEEP-ENSEMBLE HOLD: ${fused.reason || 'deep SVA/council veto'} (combined verdict v21.38.0)`;
        r.autoBlockers = Array.from(new Set([...(Array.isArray(r.autoBlockers) ? r.autoBlockers : []), blocker]));
        r.autoEligible = false;
      }
    }
  }

  // v21.40.0 [ENTRY-READINESS HONESTY]: `autoEligible` answers the ACTION
  // floor (65) quality question; the operator's real question is whether the
  // CONFIGURED floor (default 75) + every blocker would allow a trade. Stamp
  // an additive, deduped readiness view on each visible row. Execution still
  // uses mtfProEntryGate — this only stops 65–74 rows from looking "ready".
  const autoPoolSeen = new Set([
    ...trimmed.map(r => String(r?.symbol || '').toUpperCase()),
    ...metalsRows.map(r => String(r?.symbol || '').toUpperCase()),
    ...equitySimRows.map(r => String(r?.symbol || '').toUpperCase()),
  ]);
  const autoPoolRows = candidateRows
    .filter(r => {
      const sym = String(r?.symbol || '').toUpperCase();
      if (!r?.ok || !sym || autoPoolSeen.has(sym) || !SIDEABLE.has(r.side)) return false;
      const tier = String(r.tier || '').toUpperCase();
      // Operator-tunable floor: ACTION (65+) rows enter the auto pool when
      // the board minScore allows (was hard-clamped to 80).
      return tier === 'ELITE' || tier === 'STRONG' || Number(r.superScore) >= Math.max(minBar, 65);
    })
    .slice(0, 24)
    .map(r => ({ ...r, checklist: undefined }));
  const entryFloorN = Number(entryFloor) > 0
    ? Number(entryFloor)
    : (Number(minScore) > 0 ? Number(minScore) : 80);
  for (const r of [...trimmed, ...autoPoolRows, ...metalsRows, ...equitySimRows]) {
    if (r && typeof r === 'object') r.entryReadiness = computeEntryReadiness(r, entryFloorN);
  }

  // v21.25.1 [NEVER-EMPTY MARKET SCAN]: WATCH+ filter ke baad board khaali
  // ho sakta hai (choppy market) — user ko "koi coin hi nahi" nahi lagta tha.
  // Scan universe har scanned symbol ki honest state deta hai (NEUTRAL/WAIT
  // rows bhi), bina unhe tradeable LONG/SHORT card banae. UI in rows par koi
  // PAPER/LIVE action nahi dikhata.
  const scanWatchFloor = Number(SUPER_TIERS.WATCH) || 50;
  const scanSeen = new Set();
  const scanRows = [...rows, ...metalsRowsRaw, ...equitySimRowsRaw]
    .filter(Boolean)
    .filter(r => {
      const k = String(r.symbol || '').toUpperCase();
      if (!k || scanSeen.has(k)) return false;
      scanSeen.add(k);
      return true;
    })
    .map(r => {
      const score = Number(r.superScore);
      const side = SIDEABLE.has(r.side) ? r.side : null;
      return {
        symbol: r.symbol,
        market: r.market,
        assetClass: r.assetClass ?? null,
        side,
        superScore: Number.isFinite(score) ? score : null,
        tier: r.tier ?? 'NEUTRAL',
        ltp: Number.isFinite(Number(r.ltp)) && Number(r.ltp) > 0 ? Number(r.ltp) : null,
        quoteCcy: r.quoteCcy ?? null,
        tfFit: r.tfFit ?? null,
        htfBias: r.htfBias ?? null,
        triggerFired: r.triggerFired === true,
        directionVerified: r.directionVerified === true,
        autoEligible: r.autoEligible === true,
        actionable: Boolean(side && Number.isFinite(score) && score >= scanWatchFloor),
        directionVerdict: r.directionCertificate?.verdict ?? null,
        trendVerdict: r.trendFollow?.verdict ?? null,
        bullishPct: r.trendFollow?.bullishPct ?? null,
        bearishPct: r.trendFollow?.bearishPct ?? null,
        isChop: Boolean(r.trendFollow?.isChop),
        trendFollowConflict: Boolean(r.trendFollowConflict),
        entryAction: r.trendFollow?.entryTiming?.action ?? null,
        entryBadge: r.trendFollow?.entryTiming?.badge ?? null,
        blocker: Array.isArray(r.autoBlockers) && r.autoBlockers.length ? r.autoBlockers[0] : null,
        ok: r.ok !== false,
        asOf: r.asOf ?? null,
      };
    })
    .sort((a, b) => (Number(b.superScore) || 0) - (Number(a.superScore) || 0));

  // Phase 3 (3.1 / 3.2 / 3.3): Log top-6 scan rows into MTF ledger (deduped 30m),
  // resolve pending outcomes against live LTPs, and attach 30d MTF Direction Scorecard.
  const scanQuoteMap = {};
  for (const r of rows) {
    if (r?.symbol && Number(r.ltp) > 0) scanQuoteMap[r.symbol] = Number(r.ltp);
  }
  for (const [s, px] of livePriceBySym.entries()) {
    if (px > 0) scanQuoteMap[s] = px;
  }
  const ledgerBeforeIds = new Set(getMtfLedgerSnapshot().rows.map(r => r.id));
  const resolveRes = resolveMtfBoardScanOutcomes({ quotes: scanQuoteMap, now });
  let addedRows = 0;
  // v21.35.0 [A2]: mean-rev flag scan par ek baar — dono family guards ko
  // same flag milti hai (row-builder classify aur yahan familyFit).
  const meanRevEnabled = String(process.env.MEAN_REV_ENABLED || '').toLowerCase() === 'true';
  for (const r of trimmed.slice(0, TOP_DEEP_TREND_LIMIT)) {
    // v21.32.0 [PHASE A3/A5]: pure guards ko SHADOW mode me evaluate karke
    // ledger row ke saath record karo (counterfactual dataset). Guards jo
    // is row par computable NAHI hain (perp data missing) record nahi hote —
    // coverage honest rehta hai (A5 report data-coverage column).
    const filtersFired = [];
    try {
      const rg = evaluateRegimeFilter({ row: r, side: r?.side, mode: 'shadow' });
      filtersFired.push({ guard: 'regimeFilter', verdict: rg.wouldBlock ? 'would-block' : 'allow', reason: rg.reason });
    } catch { /* pure guard failed — skip, coverage alag se dikhega */ }
    try {
      const perpFunding = Number(r?.perpIntel?.fundingBps8h ?? r?.fundingBps8h);
      const perpLsr = Number(r?.perpIntel?.longShortRatio ?? r?.longShortRatio);
      if (Number.isFinite(perpFunding) || Number.isFinite(perpLsr)) {
        const pv = evaluatePerpVeto({
          side: r?.side, market: r?.market,
          fundingBps8h: Number.isFinite(perpFunding) ? perpFunding : null,
          longShortRatio: Number.isFinite(perpLsr) ? perpLsr : null,
          mode: 'shadow',
        });
        filtersFired.push({ guard: 'perpVeto', verdict: pv.wouldBlock ? 'would-block' : 'allow', reason: pv.reason });
      }
    } catch { /* skip */ }
    try {
      const ltp = Number(r?.ltp) > 0 ? Number(r.ltp) : null;
      const rowAgeMs = Number(r?.builtAt) > 0 ? Math.max(0, now - Number(r.builtAt)) : null;
      const et = evaluateEntryTiming({ row: r, side: r?.side, livePrice: ltp, rowAgeMs, now });
      filtersFired.push({
        guard: 'entryTimingGuard',
        verdict: et.blocked === true || (Array.isArray(et.blockers) && et.blockers.length > 0) ? 'would-block' : 'allow',
        reason: Array.isArray(et.blockers) && et.blockers.length ? String(et.blockers[0]).slice(0, 120) : null,
      });
    } catch { /* skip */ }
    // v21.33.0 [PHASE D1/D2/E4]: family-fit + hierarchical-MTF + meta-model
    // gates — default SHADOW (champion.json flag matrix; env override
    // SIGNAL_FAMILY / HIERARCHICAL_MTF / META_MODEL se). Labels + would-block
    // verdicts ledger me jaate hain; koi live behaviour change nahi jab tak
    // promote na ho. Coverage honest: computable na ho to entry nahi hoti
    // (A5 data-coverage column dekhega).
    try {
      const fam = evaluateFamilyFit({ row: r, side: r?.side, family: r?.family, mode: process.env.SIGNAL_FAMILY ?? 'shadow', score: r?.superScore, meanRevEnabled });
      if (fam.family) {
        filtersFired.push({ guard: 'familyFit', verdict: fam.wouldBlock ? 'would-block' : 'allow', reason: fam.reason });
      }
    } catch { /* skip */ }
    try {
      const htfBias = String(r?.htfBias?.bias ?? r?.htfBias ?? '').toUpperCase();
      if (htfBias === 'BULLISH' || htfBias === 'BEARISH' || htfBias === 'NEUTRAL') {
        const hm = evaluateHierarchicalMtf({
          side: r?.side, htfBias,
          contextDir: r?.context?.dir ?? null, triggerDir: r?.trigger?.dir ?? null,
          family: r?.family, mode: process.env.HIERARCHICAL_MTF ?? 'shadow',
          // v21.35.0 [A1]: score pass karna zaroori tha — warna v21.34.0
          // strictScore counter-trend veto live me kabhi fire nahi karta
          // tha (score hamesha null → fail-open). Pattern evaluateFamilyFit
          // ke score: r?.superScore jaisa hi.
          score: r?.superScore ?? null,
        });
        filtersFired.push({ guard: 'hierarchicalMtf', verdict: hm.wouldBlock ? 'would-block' : 'allow', reason: hm.reason });
      }
    } catch { /* skip */ }
    try {
      const mg = evaluateMetaGate({ row: r, fv: r?.featureVector ?? null, mode: process.env.META_MODEL ?? 'shadow' });
      if (mg.available) {
        filtersFired.push({
          guard: 'metaModel',
          verdict: mg.wouldSkip ? 'would-block' : 'allow',
          reason: mg.reason ? `${mg.reason} (pWin ${mg.pWin} v${mg.modelVersion})` : null,
        });
      }
    } catch { /* skip — no model artifact = inactive, honest */ }
    const rec = recordMtfBoardScanRow(
      filtersFired.length ? { ...r, filtersFired } : r,
      { now },
    );
    if (rec && !ledgerBeforeIds.has(rec.id)) addedRows += 1;
    // v21.32.0 [PHASE B3]: tick→row latency (row builtAt → scan record) ko
    // P50/P95 recorder me bhi feed karo — honest upstream-feed latency view.
    if (rec && Number.isFinite(Number(rec.latencyMs)) && Number(rec.latencyMs) >= 0) {
      latencyRecorder().record('tickToRow', Number(rec.latencyMs), { now, symbol: rec.symbol });
    }
  }
  // v21.25.2: naya row ya resolution turant persist (10s coalesce ke saath
  // taaki 3MB ledger rapid scans par event-loop block na kare); MFE/MAE updates
  // store ke 30s throttle par. Read-only FS par best-effort no-op.
  const wantForceLedgerSave = addedRows > 0 || resolveRes.resolvedNow > 0;
  const doForceSave = wantForceLedgerSave && (now - _lastForcedLedgerSaveAt >= 10_000);
  if (saveMtfRowLedger(getMtfLedgerSnapshot(), { force: doForceSave, now }) && doForceSave) {
    _lastForcedLedgerSaveAt = now;
  }
  const directionScorecard = computeMtfDirectionScorecard({ windowDays: 30, now });
  // v21.25.0: explicit LONG→BUY / SHORT→SELL integrity strip for the whole board.
  const directionIntegrity = summarizeBoardDirectionIntegrity([
    ...trimmed, ...metalsRows, ...equitySimRows,
  ]);

  // v21.23.1 HONEST avg: sirf finite measured values ka average — missing rows
  // ab 88 se FABRICATE nahi hote (null → UI "—" dikhata hai).
  const _winRates = trimmed.map(r => Number(r.winRatePct)).filter(v => Number.isFinite(v) && v > 0);
  const avgWinRatePct = _winRates.length
    ? Math.round(_winRates.reduce((s, v) => s + v, 0) / _winRates.length)
    : null;
  const cryptoPulse = isUsdtPerpDesk
    ? buildCryptoMarketPulse(trimmed, metalsRowsAll, [...autoPoolRows, ...rows])
    : null;

  const payload = {
    ok: true, market: mkt, mode: modeId, modeLabel: mode0.label,
    cryptoPulse,
    quoteCcy: isUsdtPerpDesk ? 'USDT' : isGlobalEqDesk ? 'USD' : 'INR',
    fx: rows.find(r => r?.fx != null)?.fx ?? (Number(fx) > 40 ? Number(fx) : 94.95),
    contextTf: mode0.contextTf, triggerTf: mode0.triggerTf, holdMin: hold,
    minScore: Number(minScore) || 80,
    topDeepTrendLimit: TOP_DEEP_TREND_LIMIT,
    scannedCount: rows.length,
    directionScorecard,
    directionIntegrity,
    liveFeed24x7: {
      active: true,
      cadenceMs: BOARD_TTL_MS,
      directTickOverlay: livePriceBySym.size,
      asOf: Date.now(),
    },
    worldIndicatorsInfo: {
      count: 8,
      institutional8Count: 8,
      names: [
        '1. SMC Smart Money Concept (BOS/CHoCH/OB)',
        '2. Liquidity Sweep or Trap Guard',
        '3. Volume Profile (POC/VAH/VAL)',
        '4. Fair Value Gap (FVG BISI/SIBI)',
        '5. ICT (OTE 62-79% / Equilibrium / MSS)',
        '6. EMA Ribbon (9/20/50/200)',
        '7. Supply & Demand Institutional Zones',
        '8. Price Action (HH-HL / Candle Patterns / CLV)',
      ],
      // v21.23.1: hardcoded `targetWinRatePct: 95` FABRICATION hata — target ab
      // bhi hei (system design goal), par number derive hota hai: calibrated avg
      // ya confluence heuristic, kabhi fixed 95 nahi.
      targetWinRatePct: avgWinRatePct != null ? Math.min(avgWinRatePct, 85) : null,
      avgWinRatePct,
    },
    aiGuard: getAiGuardModels(),
    luxalgo: (() => {
      try {
        const st = luxalgoStatus();
        const led = getMtfLedgerSnapshot().rows || [];
        const resolvedCount = led.reduce((acc, r) => acc + (r?.resolvedAt ? 1 : 0), 0);
        const lastId = led.length ? (led[led.length - 1]?.id ?? '') : '';
        const cacheSig = `${led.length}:${resolvedCount}:${lastId}`;
        const nowLux = Date.now();
        let snap = (_luxAnalyticsMemo.value && _luxAnalyticsMemo.sig === cacheSig && nowLux - _luxAnalyticsMemo.at < LUX_ANALYTICS_TTL_MS)
          ? _luxAnalyticsMemo.value
          : null;
        if (!snap) {
          snap = computeLuxalgoAnalyticsSnapshot({ ledgerRows: led, riskPerTradePct: 1 });
          _luxAnalyticsMemo = { at: nowLux, sig: cacheSig, value: snap };
        }
        const withLux = trimmed.filter(r => r?.luxSummary != null);
        return {
          active: true,
          localEngine: st.localEngine,
          mcpEndpoint: st.endpoint,
          remoteConnected: st.remoteConnected,
          remoteToolCount: st.remoteToolCount,
          conceptsCount: Array.isArray(st.localConcepts) ? st.localConcepts.length : 0,
          alignedRows: withLux.filter(r => r.luxSummary.mtfAligned && r.luxSummary.scoreAdj > 0).length,
          boostedRows: withLux.filter(r => r.luxSummary.scoreAdj > 0).length,
          trapGuardedRows: withLux.filter(r => r.luxSummary.scoreAdj < 0).length,
          squeezeBreakouts: withLux.filter(r => r.luxSummary.squeezeFired).length,
          modeEdge: snap.edgeByMode?.[modeId] || null,
          mfeCapturePct: snap.cryptoLeakage?.avgCapturePct ?? null,
        };
      } catch {
        return { active: true, localEngine: 'luxalgoQuant', alignedRows: 0, boostedRows: 0, trapGuardedRows: 0, squeezeBreakouts: 0 };
      }
    })(),
    // v21.36.6 MTF+DEEP ENSEMBLE COMBINED VERDICT — board-level meta so the
    // UI + callers can see the fusion state (not just the per-row stamps).
    deepEnsemble: {
      enabled: deepMeta.enabled,
      stamped: deepMeta.stamped,
      warming: deepMeta.warming,
      rows: deepMeta.rows,
      version: 'v21.36.7',
      decisions: trimmed
        .filter(r => r.finalVerdict?.decision)
        .reduce((acc, r) => { acc[r.finalVerdict.decision] = (acc[r.finalVerdict.decision] || 0) + 1; return acc; }, {}),
      note: 'MTF board verdict + DEEP ENSEMBLE (getDeepSignal 29-model) → combined FINAL VERDICT per row: ALIGNED→ENTER/ARMED · CONFLICT→STAND_ASIDE (auto-blocker) · deep SVA/council-gate veto→HOLD. deepFor = caller-injected 30s-cached deep lane; standalone board calls leave deepEnsemble off (honest, no implicit 6×29 LLM spend).',
    },
    metalsRows,
    // v21.36.9: unfiltered XAU/XAG rows (auto engine's metals-only lane).
    metalsRowsAll,
    equitySimRows,
    autoPoolRows,
    earlyRadar,
    scanRows,
    counts: {
      rows: trimmed.length, overBar: q75.length,
      eligible: trimmed.filter(r => r.autoEligible).length,
      // v21.40.0: configured-floor readiness (default 75) — the number the
      // entry path actually uses. `eligible` stays the ACTION-floor (65) view.
      entryReady: trimmed.filter(r => r.entryReadiness?.eligible === true).length,
      strong: trimmed.filter(r => r.tier === 'STRONG' || r.tier === 'ELITE').length,
      fired: trimmed.filter(r => r.triggerFired).length,
      earlyRadar: earlyRadar.length,
      unavailable: trimmed.filter(r => !r.ok).length,
      directionBlocked: trimmed.filter(r => r.directionCertificate?.ok === false).length,
      metalsEligible: metalsRows.filter(r => r.autoEligible).length,
      metalsScanned: metalsRowsAll.length,
      equitySimEligible: equitySimRows.filter(r => r.autoEligible).length,
      pinnedSticky: trimmed.filter(r => r.pinned).length,
    },
    rows: trimmed.map(r => ({
      ...r,
      // UI ko sirf chahiye fields (full checklist/warnings bhi jaate hain)
      checklist: undefined,
    })),
    asOf: Date.now(),
    builtAt: Date.now(),
    notes: [
      isUsdtPerpDesk
        ? 'Crypto & Gold/Silver (XAU/XAG) rows USDT domain me hain (24×7 Direct CoinDCX Perp Candlesticks + Real-Time Live Tick Stamp) — ₹ equivalent chhote text me.'
        : isGlobalEqDesk
          ? 'Equity Sim (US Global) rows USD domain me hain (NVDA, TSLA, AAPL, MSFT, META, AMD) — ₹ equivalent chhote text me.'
          : 'India rows NSE ₹ domain me hain + Gold/Silver (XAU/XAG) & Equity Sim tabs bhi board me integrated hain.',
      `Pure 8 Institutional Top Indicators + Ledger-Calibrated Win-Rate Confluence + 3-Seat FreeLLMAPI Guard: Full ${rows.length}-symbol desk scan me se Top ${TOP_DEEP_TREND_LIMIT} Deep-Trend setups + Gold/Silver (XAU/XAG) + Equity Sim.`,
      '75+ score = ACTION/STRONG/ELITE tier — Live Auto-Trade ON karne par 100% CoinDCX Wallet amount + leverage ke saath strictly 1 Verified Trade lagta hai aur TP1/TP2 tak Deep Monitor + Trailing SL + Reversal Profit-Booking active rehta hai.',
      'Board rows 2s 24×7 ultra-fast cache + direct live tick overlay par hain (1ms exchange guarantee nahi — price tick ~1s, board re-score ~2s; early radar isi liye trend confirm se PEHLE leading setups dikhata hai).',
      'EARLY RADAR = sirf leading/unconfirmed setups (fresh ignition ya trigger fired, PAKKA verify pending). Auto/live buttons radar rows par nahi hote — PAKKA confirm hone par wahi setup main card me promote hota hai.',
    ],
  };
  // v21.47.0 [STALE-CACHE FIX]: only cache if at least one row has a real
  // score. A fully-failed rebuild (all rows ok:false) would otherwise cache
  // with a fresh timestamp and silently serve stale data forever.
  const viableCount = (payload.rows || []).filter(r => Number(r.superScore) > 0).length;
  if (viableCount > 0) {
    _boardCache.set(key, { at: now, payload });
    while (_boardCache.size > 24) {
      const k = _boardCache.keys().next().value;
      if (k === undefined) break;
      _boardCache.delete(k);
    }
  }
  return payload;
  };

  if (!coalesce) return runBuild();
  const pending = runBuild().finally(() => {
    if (_inflightBoards.get(key) === pending) _inflightBoards.delete(key);
  });
  _inflightBoards.set(key, pending);
  return pending;
}

/**
 * v21.47.x [CRYPTO UNIVERSAL VIEW]: analyze ALL crypto symbols (BTC/ETH/XAU/XAG excluded)
 * and return top 4 LONG + top 4 SHORT trending by superScore.
 * Used by the "Crypto Universal" button on the MTF Dual Board.
 */
export async function getCryptoUniversalBoard(opts = {}) {
  const fullBoard = await getDualMtfBoard({
    market: 'CRYPTO',
    mode: opts.mode || 'PRIMARY_5M',
    holdMin: opts.holdMin,
    minScore: opts.minScore || 65,
    limit: 50,
    includeExtended: true,
    fresh: opts.fresh,
  });
  const EXCLUDE = new Set(['BTC', 'ETH', 'XAU', 'XAG']);
  const seenU = new Set();
  const combined = [...(fullBoard.rows || []), ...(fullBoard.autoPoolRows || [])].filter(r => {
    const sym = String(r?.symbol || '').toUpperCase();
    if (!r?.ok || !sym || EXCLUDE.has(sym) || seenU.has(sym)) return false;
    seenU.add(sym);
    return true;
  });
  const longs = combined.filter(r => r.side === 'LONG').sort((a, b) => (b.superScore ?? 0) - (a.superScore ?? 0)).slice(0, 4);
  const shorts = combined.filter(r => r.side === 'SHORT').sort((a, b) => (b.superScore ?? 0) - (a.superScore ?? 0)).slice(0, 4);
  return {
    ok: true,
    market: 'CRYPTO',
    mode: fullBoard.mode,
    view: 'UNIVERSAL',
    longs,
    shorts,
    totalScanned: combined.length,
    asOf: Date.now(),
  };
}

/** Return all warm cached MTF Dual Boards (within 90s) so the 15s Signal Recheck
 *  loop can watch all active MTF Dual Board ELITE/STRONG/ACTION signals without cold scans. */
export function peekDualMtfBoards(maxAgeMs = 90_000) {
  const now = Date.now();
  const byMarket = new Map();
  for (const [, entry] of _boardCache) {
    if (!entry?.payload?.ok || now - (entry.at || 0) > maxAgeMs) continue;
    const m = entry.payload.market || 'CRYPTO';
    const prev = byMarket.get(m);
    if (!prev || entry.at > prev.at) {
      byMarket.set(m, entry);
    }
  }
  return [...byMarket.values()].map(e => e.payload);
}

// ------------------------------------------------------------
// 4) AUTO-LINK SIFT — pure; execution mtfAutoLink.js karta hai
// ------------------------------------------------------------
/**
 * v21.40.0 [ONE BLOCKER, ONE VOICE]: the same row state is re-checked by
 * explicit gate clauses and by the row's `autoBlockers[]`. Both are correct,
 * but returning both produced 409s where direction/score/main-signal appeared
 * two or three times. Collapse only SEMANTIC duplicates — every distinct
 * veto still reaches the caller. Pass/fail is unchanged.
 */
function _blockerGroup(msg) {
  const s = String(msg || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/^direction not pa[kc]{2}a verified/.test(s)) return 'direction';
  if (/^trigger fire pending/.test(s)) return 'trigger';
  if (/^score \d+ < /.test(s)) return 'score';
  if (/^main ai-board grade .*(actionable nahi|aligned signal chahiye|action\+)/.test(s)) return 'main-grade';
  if (/^main ai-board confidence \d+ < 60/.test(s)) return 'main-conf';
  if (/^main ai-board signal sirf .*old/.test(s)) return 'main-age';
  if (/^entry overextended/.test(s)) return 'overextended';
  if (/^1d\+4h htf bias .* against /.test(s)) return 'htf';
  if (/^counter-trend setup$/.test(s)) return 'counter-trend';
  if (/^main ai-board ensemble .* vs mtf /.test(s)) return 'board-conflict';
  if (/^board ensemble side .* mtf side /.test(s)) return 'board-conflict';
  if (/^sva verifier (says )?flip/.test(s)) return 'sva-conflict';
  if (/^ai council (hard-no|.*hard disagree)/.test(s)) return 'council-conflict';
  if (/^incomplete (entry\/sl\/t1 ticket|ticket)/.test(s)) return 'ticket';
  if (/^no clean (long\/short )?side/.test(s)) return 'no-side';
  return null;
}

export function dedupeEntryBlockers(blockers) {
  const seen = new Set();
  const out = [];
  for (const b of (Array.isArray(blockers) ? blockers : [])) {
    if (!b) continue;
    const group = _blockerGroup(b);
    if (group) {
      if (seen.has(group)) continue;
      seen.add(group);
    }
    if (!out.includes(b)) out.push(b);
  }
  return out;
}

function _blockerStage(msg) {
  const s = String(msg || '').toLowerCase();
  if (!s) return null;
  if (/main ai-board|ensemble signal|board ensemble|sva verifier|ai council/.test(s)) return 'main-signal';
  if (/direction|no clean side|direction certificate/.test(s)) return 'direction';
  if (/trigger fire pending/.test(s)) return 'trigger';
  if (/score \d+ <|plan grade|winprob|cost \d|net rr|micro/.test(s)) return 'quality';
  if (/trap|zone wall|reversal|exhausted|opposing|late-entry|overextended|chase|wick/.test(s)) return 'risk';
  if (/tf-fit|counter-trend|htf bias|misaligned/.test(s)) return 'structure';
  if (/stale|row .* old|structure break|invalidated|target already/.test(s)) return 'timing';
  return 'other';
}

/**
 * Pure execution-readiness view for the board/API. `autoEligible` answers the
 * ACTION-floor quality question (65+); this answers the operator's real
 * question: "would the configured entry floor + every blocker allow a trade?"
 * Additive only — execution still uses mtfProEntryGate.
 */
export function computeEntryReadiness(row = {}, floor = 80) {
  const f = Number(floor) > 0 ? Number(floor) : 80;
  const score = Number(row?.superScore);
  // The entry floor is authoritative for this view; replace the row's
  // ACTION-floor score blocker (65) with the configured floor (e.g. 80).
  const blockers = (Array.isArray(row?.autoBlockers) ? row.autoBlockers : [])
    .filter(b => !/^score \d+ < /.test(String(b)));
  if (Number.isFinite(score) && score < f) blockers.push(`score ${score} < entry floor ${f}`);
  const unique = dedupeEntryBlockers(blockers);
  return {
    floor: f,
    eligible: row?.autoEligible === true
      && Number.isFinite(score) && score >= f
      && unique.length === 0,
    blockers: unique,
    primary: unique[0] || null,
    stage: _blockerStage(unique[0]),
  };
}

export function mtfProEntryGate(row, {
  mainSignal = null,
  minScore = Number(SUPER_TIERS.ACTION) || 65,
  requireMainSignal = true,
  minMainSignalAgeMs = 5 * 60_000,
  requireClosedBarConfirm = false,
} = {}) {
  const blockers = [];
  const push = (msg) => { if (msg && !blockers.includes(msg)) blockers.push(msg); };
  const side = row?.side === 'LONG' || row?.side === 'SHORT' ? row.side : null;
  const score = Number(row?.superScore);
  const mainSide = mainSignal?.side === 'LONG' || mainSignal?.side === 'SHORT' ? mainSignal.side : null;

  if (!row || typeof row !== 'object') {
    return { ok: false, side: null, blockers: ['row unavailable'] };
  }
  if (!row.ok) push(row.error || 'plan unavailable');
  if (!side) push('no clean LONG/SHORT side');
  if (row.ensembleSignalAvailable === false
    && !(Array.isArray(row.autoBlockers) && row.autoBlockers.some(b => /main AI-BOARD/i.test(String(b))))) {
    push('main AI-BOARD ensemble signal unavailable — fresh scan ka wait karo');
  }
  if (!row.directionVerified) push('direction not PAKKA verified');
  if (row.triggerFired !== true) push('trigger fire pending');
  if (row.counterHtf) push(`1d+4h HTF bias ${row.htfBias || 'opposite'} against ${side || 'side'}`);
  if (row.counterTrend) push('counter-trend setup');
  if (row.boardSideConflict) push(`main AI-BOARD ensemble ${row.boardSide || 'opposite'} vs MTF ${side || 'side'}`);
  if (row.svaConflict) push('SVA verifier FLIP/opposite call');
  if (row.councilConflict) push('AI council hard-no');
  if (row.trapVeto) push('liquidity sweep / trap veto active');
  if (row.zoneWallVeto) push('fresh supply/demand zone wall veto');
  if (row.reversalRisk) push('action-TF reversal / exhaustion risk');
  if (row.trigger?.opposingFlow) push('action-TF opposing flow');
  if (row.trigger?.reversalRisk) push('action-TF rejection wick risk');
  if (row.trigger?.postPeakTrap) push('post-peak late-entry trap');
  if (row.trigger?.overextended) push('entry overextended / chase risk');
  if (row.trendFollowConflict || (row.trendFollow?.available && side && ((side === 'LONG' && row.trendFollow.dir === -1) || (side === 'SHORT' && row.trendFollow.dir === 1)))) {
    push(`real-time trend-follow conflict: ${row.trendFollow?.verdict || 'opposite'} vs ${side}`);
  }
  if (row.trendFollow?.isChop) push('sideways chop regime (low ER/ADX) — wait for breakout');
  if (row.trendFollow?.counterAnchor || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
    push('anchor SuperTrend still opposite — wait for 5m+15m alignment');
  }
  if (row.trendFollow?.entryTiming?.isLateOrExhausted) {
    push(`late/exhausted trend entry blocked — ${row.trendFollow.entryTiming.exhaustionReasons?.[0] || 'reversal risk'}`);
  } else if (row.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') {
    push(`extended from EMA21/VWAP — wait for pullback near ${row.trendFollow.entryTiming.idealZoneLow ?? 'EMA21'}`);
  }
  // v21.38.0 [MTF ↔ DEEP COMBINED VERDICT]: the super-intelligence gate.
  // The board already fuses MTF + the 29-model deep ensemble into
  // `finalVerdict`; an explicit HOLD (deep SVA/council veto) or STAND_ASIDE
  // (engine conflict) must block every manual entry, not just stamp a badge.
  const fvDecision = String(row.finalVerdict?.decision || '').toUpperCase();
  if (fvDecision === 'HOLD') {
    push(`MTF↔DEEP combined verdict HOLD — ${row.finalVerdict?.reason || 'deep lane veto'}`);
  }
  if (fvDecision === 'STAND_ASIDE') {
    push(`MTF↔DEEP combined verdict STAND_ASIDE — ${row.finalVerdict?.reason || 'engine conflict'}`);
  }
  const fvDeepSide = row.finalVerdict?.deep?.side === 'LONG' || row.finalVerdict?.deep?.side === 'SHORT'
    ? row.finalVerdict.deep.side : null;
  if (fvDeepSide && side && fvDeepSide !== side) {
    push(`deep ensemble ${fvDeepSide} vs MTF ${side} — opposite lane`);
  }
  if (Number.isFinite(score) && score < minScore) push(`score ${score} < pro floor ${minScore}`);
  if (row.autoEligible !== true) {
    if (Array.isArray(row.autoBlockers) && row.autoBlockers.length) {
      for (const b of row.autoBlockers) push(b);
    } else {
      push('auto-ready quality gates not cleared');
    }
  }
  // v21.28.0 [F1 SHADOW→ENFORCE]: config flag on hone par hi closed-bar
  // stability hard requirement hai. Default off = legacy behaviour, par
  // row pe poora telemetry (signalStability) pehle se available hai.
  if (requireClosedBarConfirm && row.closedBarConfirm !== true) {
    const reasons = Array.isArray(row.signalStability?.reasons) ? row.signalStability.reasons : [];
    push(`closed-bar confirm pending — ${reasons[0] || 'forming bar signal last closed bar par stable nahi'}`);
  }
  if (!(Number(row.plan?.entry) > 0) || !(Number(row.plan?.stopLoss) > 0) || !(Number(row.plan?.t1) > 0)) {
    push('incomplete entry/SL/T1 ticket');
  }

  if (mainSignal) {
    const mainGrade = String(mainSignal?.grade || '').toUpperCase();
    if (!['ACTION', 'STRONG', 'ELITE'].includes(mainGrade)) {
      push(`main AI-BOARD grade ${mainGrade || 'UNKNOWN'} actionable nahi (ACTION+ chahiye)`);
    }
    const mainConf = Number(mainSignal?.confidence);
    if (Number.isFinite(mainConf) && mainConf < 60) {
      push(`main AI-BOARD confidence ${mainConf} < 60`);
    }
    if (mainSide && side && mainSide !== side) {
      push(`cross-engine veto: main AI-BOARD ${mainSide} vs MTF ${side}`);
    }
    const htf = String(mainSignal?.mtf?.htfBias || mainSignal?.htfBias || '').toUpperCase();
    if ((side === 'LONG' && htf === 'BEARISH') || (side === 'SHORT' && htf === 'BULLISH')) {
      push(`cross-engine veto: main AI-BOARD HTF ${htf} against ${side}`);
    }
    const mainVeto = mainSignal?.verify?.veto === true
      || ['AVOID', 'FLIP', 'REJECT', 'STAND_ASIDE'].includes(String(mainSignal?.verify?.action || '').toUpperCase());
    if (mainVeto) push('main AI-BOARD verifier veto');
    const ageMs = Number(mainSignal?.signalAge?.ageMs);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < minMainSignalAgeMs) {
      push(`main AI-BOARD signal sirf ${Math.max(0, Math.round(ageMs / 60_000))}m old — stability confirm pending`);
    }
  } else if (requireMainSignal) {
    push('main AI-BOARD ensemble signal missing — entry blocked');
  }

  // v21.40.0 [ONE BLOCKER, ONE VOICE]: autoBlockers already carry the same
  // score/direction/trigger/grade state that the explicit clauses above just
  // re-checked. Collapse only semantic duplicates so the 409 reads once per
  // reason; every distinct veto still ships and pass/fail is unchanged.
  const uniqueBlockers = dedupeEntryBlockers(blockers);
  return {
    ok: uniqueBlockers.length === 0,
    side,
    score: Number.isFinite(score) ? score : null,
    mainSignalSide: mainSide,
    mainSignalGrade: mainSignal?.grade ?? null,
    mainSignalConfidence: Number.isFinite(Number(mainSignal?.confidence)) ? Number(mainSignal.confidence) : null,
    blockers: uniqueBlockers,
  };
}

/**
 * @param {Array} rows      getDualMtfBoard rows
 * @param {object} cfg      { minScore, allowedMarkets, requireTriggerFired, ... }
 * @param {object} ctx      { openSymbols:Set, lastEntryAt:{sym:epoch}, market }
 */
export function dualAutoCandidates(rows, cfg = {}, ctx = {}) {
  // Operator-tunable floor: ACTION (65+) — 65-79 ACTION rows become
  // auto candidates when cfg.minScore allows. (Was STRONG 80+ clamped.)
  // Trade QUALITY is still gated downstream by triggerFired +
  // directionVerified + autoBlockers + the pre-trade gates.
  const minScore = clamp(Number(cfg.minScore) || 65, Number(SUPER_TIERS.ACTION) || 65, 95);
  // v21.57+ [FUTURES STOP-DISTANCE GATE]: ledger backtest (143 entries,
  // FUTURES n=70) — tight stops (<2% of entry) were whipsawed: STOP-LOSS
  // hits avgR -1.29 vs Time-exit +0.03. conf>=70 + SL>=2% subset: avgR
  // -0.131 -> +0.050, PF 0.56 -> 1.52. The 80+ floor already enforces the
  // score half; this enforces the stop half. FUTURES ONLY — the same
  // gate hurts INDIA (pass -0.112 vs blocked +0.027) and GLOBALFUTURES
  // (pass -0.08 vs blocked +0.095) in the ledger, so other markets keep
  // their own gates. Tunable: cfg.futuresStopMinPct (0 disables).
  const futuresStopMinPct = Number(cfg.futuresStopMinPct);
  // Explicit 0 disables the gate; any other finite value is the minimum
  // stop distance in percent; unset/invalid defaults to 2.0.
  const futuresStopGateOn = Number.isFinite(futuresStopMinPct)
    ? futuresStopMinPct
    : 2.0;
  const openSymbols = ctx.openSymbols instanceof Set ? ctx.openSymbols : new Set(ctx.openSymbols || []);
  const lastEntryAt = ctx.lastEntryAt || {};
  const now = Number(ctx.now) || Date.now();
  const cooldownMs = clamp(Number(cfg.cooldownMin) || 30, 5, 720) * 60_000;
  // v21.35.7 [UNIVERSAL-ALL SIGNALS]: when the caller opts in (multi-trade +
  // LIVE only — cfg.universalTradeAll), the two "availability" blockers are
  // stripped so EVERY board signal at/above the floor becomes a candidate and
  // can open its own live trade. plan/ok + score floor still apply, and every
  // candidate still has to pass direction/reversal vetoes + the 3 pre-trade
  // quality gates (MC-odds / late-wave / breakout ENFORCE) before commit.
  const tradeAll = cfg.universalTradeAll === true;
  const out = [];
  for (const row of rows || []) {
    const reasons = [];
    if (!row?.ok) reasons.push('plan unavailable');
    if (!(row?.superScore >= minScore)) reasons.push(`score ${row?.superScore ?? '—'} < ${minScore}`);
    // FUTURES STOP-DISTANCE GATE (see config above): tight stops are the
    // dominant FUTURES loss source in the ledger. Entry/plan missing =>
    // gate cannot prove distance — fail closed only when the row claims
    // FUTURES and a plan is present but unusable.
    // v21.55 [MARKET-STAMP FIX]: board rows carry the SOURCE desk stamp
    // (CRYPTO for USDT perps, METALS for XAU/XAG, GLOBALFUTURES for equity
    // SIM) — the tick maps them to the FUTURES exec domain at commit
    // (rowExecMarket, mtfAutoLink.js), but the old `=== 'FUTURES'` check
    // matched NO real board row, so the gate never fired and sub-2% stops
    // (DOGE 0.82% etc.) opened live. The ledger evidence is about USDT-perp
    // stops, so the gate now keys on the same USDT-perp source stamps
    // (CRYPTO/FUTURES/METALS) — GLOBALFUTURES/INDIA keep their own gates.
    const _isFuturesDesk = ['CRYPTO', 'FUTURES', 'METALS'].includes(String(row?.market || '').toUpperCase());
    if (_isFuturesDesk && futuresStopGateOn > 0) {
      const entry = Number(row?.plan?.entry);
      const sl = Number(row?.plan?.stopLoss);
      if (entry > 0 && sl > 0) {
        const stopPct = Math.abs(entry - sl) / entry * 100;
        if (stopPct < futuresStopGateOn) {
          reasons.push(`FUTURES stop too tight: ${stopPct.toFixed(2)}% < ${futuresStopGateOn}%`);
        }
      } else if (row?.ok) {
        reasons.push('FUTURES plan entry/stopLoss missing — stop distance unprovable');
      }
    }
    // v21.40.0: when the row already carries the richer main-AI-BOARD reason
    // (grade/confidence/side), don't repeat it as a generic "unavailable".
    const hasMainBoardBlocker = Array.isArray(row?.autoBlockers)
      && row.autoBlockers.some(b => /main AI-BOARD/i.test(String(b)));
    if (!tradeAll && row?.ensembleSignalAvailable === false && !hasMainBoardBlocker) {
      reasons.push('main AI-BOARD ensemble signal unavailable');
    }
    if (cfg.closedBarConfirm === true && row?.closedBarConfirm !== true) {
      const why = Array.isArray(row?.signalStability?.reasons) ? row.signalStability.reasons[0] : null;
      reasons.push(`closed-bar confirm pending${why ? ` — ${why}` : ''}`);
    }
    if (row?.autoBlockers?.length) {
      // v21.35.7 [UNIVERSAL-ALL]: strip only the two AVAILABILITY blockers
      // ("wait for a fresh AI-BOARD scan" / "trigger fire pending") — they
      // kill every signal while the ensemble scan is between cycles. QUALITY
      // blockers (SVA flip, council hard-no, late-entry traps, cost≥0.5R,
      // direction conflict, incomplete tickets, post-peak/overextended)
      // still block even in tradeAll — and the 3 pre-trade gates (MC-odds /
      // late-wave / breakout, ENFORCE) vet every commit regardless.
      const kept = tradeAll
        ? row.autoBlockers.filter(b => !/main AI-BOARD ensemble|trigger fire pending|fresh scan ka wait/i.test(String(b)))
        : row.autoBlockers;
      if (kept.length) reasons.push(...kept);
    }
    if (row?.trendFollowConflict || (row?.trendFollow?.available && (row.side === 'LONG' || row.side === 'SHORT') && row.trendFollow.dir !== 0 && ((row.side === 'LONG' && row.trendFollow.dir === -1) || (row.side === 'SHORT' && row.trendFollow.dir === 1)))) {
      reasons.push(`real-time trend-follow conflict (${row.trendFollow?.verdict || 'opposite'} vs ${row.side})`);
    }
    if (row?.trendFollow?.isChop) reasons.push('sideways chop regime (low ER/ADX)');
    if (row?.trendFollow?.counterAnchor || row?.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
      reasons.push('anchor SuperTrend opposite — wait alignment');
    }
    if (row?.trendFollow?.entryTiming?.isLateOrExhausted) {
      reasons.push(`late/exhausted entry blocked — ${row.trendFollow.entryTiming.exhaustionReasons?.[0] || 'reversal risk'}`);
    } else if (row?.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') {
      reasons.push('wait pullback — extended from EMA21/VWAP');
    }
    if (openSymbols.has(String(row?.symbol || '').toUpperCase())) reasons.push('already open');
    // v21.38.0: HOLD / STAND_ASIDE are not decorations — the combined
    // MTF+deep verdict blocks the auto lane exactly like it blocks manual.
    const fvDecision = String(row?.finalVerdict?.decision || '').toUpperCase();
    if (fvDecision === 'HOLD' || fvDecision === 'STAND_ASIDE') {
      reasons.push(`MTF↔DEEP combined verdict ${fvDecision}`);
    }
    const fvDeepSide = row?.finalVerdict?.deep?.side;
    if ((fvDeepSide === 'LONG' || fvDeepSide === 'SHORT')
      && (row?.side === 'LONG' || row?.side === 'SHORT')
      && fvDeepSide !== row.side) {
      reasons.push(`deep ensemble ${fvDeepSide} vs MTF ${row.side}`);
    }
    const last = lastEntryAt[String(row?.symbol || '').toUpperCase()] || 0;
    if (last && now - last < cooldownMs) reasons.push(`cooldown (${Math.ceil((cooldownMs - (now - last)) / 60_000)}m left)`);
    const uniqueReasons = dedupeEntryBlockers([...new Set(reasons)]);
    if (uniqueReasons.length) out.push({ ...row, autoPickBlockers: uniqueReasons });
    else out.push({ ...row, autoPickBlockers: [] });
  }
  // Eligible picks first, best score first
  out.sort((a, b) => (a.autoPickBlockers.length ? 1 : 0) - (b.autoPickBlockers.length ? 1 : 0) || (b.superScore ?? 0) - (a.superScore ?? 0));
  return out;
}

/** Test hook — clear row + board caches. */
export function __clearDualBoardCaches() { ROW_CACHE.clear(); _boardCache.clear(); _inflightBoards.clear(); _luxAnalyticsMemo = { at: 0, sig: '', value: null }; CLOSED_BAR_CACHE.clear(); CLOSED_CANDLE_CACHE.clear(); _deepWarm.clear(); _deepWarming.clear(); }

/** v21.36.7 test hook: isolate the deep-lane warm store (board stamps sync
 * from it; tests that drive getDualMtfBoard with a stubbed deepFor need a
 * clean warm store so one test's stamped verdicts don't leak into another). */
export function __resetDeepWarmForTests() { _deepWarm.clear(); _deepWarming.clear(); }

/** Exported for tests/UI docs — the fuse weights in one place. */
export const DUAL_FUSE_WEIGHTS = {
  contextTrend: 0.30, triggerAction: 0.25, planConfidence: 0.20, extendedBias: 0.15, boardBase: 0.10,
  dualAlignedBonus: 4, tripleAlignedBonus: 2,
  caps: { mismatch: 70, counterTrend: 74, counterHtf: 58 },
};
