import { entryBlock, unstable } from './executionPrecision.js';
// ============================================================
// server/ai/mtfAutoLink.js — v21.16.0 MTF AUTO-LINK (paper/auto)
// ------------------------------------------------------------
// USER SPEC (verbatim intent): "75+ score wale ACTION/STRONG signals
// ko paper trade aur auto trade se link kardo."
//
// YE MODULE WAHI KARTA HAI — aur sirf wahi:
//
//   1. Dual-TF board (mtfDualBoard.js) ke rows mein se wo rows uthata
//      hai jo FULL confirm karte hain:
//        • superScore ≥ minScore (default 75 — SQL user bar)
//        • tier ACTION/STRONG/ELITE (superIntel tiers)
//        • side LONG/SHORT · trigger FIRED · TF-fit GOOD/OK
//        • not counter-trend · dual-TF aligned · grade A/B
//   2. Unhe REAL paper engine (server/intraday/paperTrading.js) mein
//      kholta hai — WAHI engine jo manual paper button + options
//      auto-entry use karta hai (T1 50% book + BE-lock, T2 full close,
//      SL watcher, EOD square-off — sab pehle se battle-tested).
//   3. Risk-based qty: riskPerTradeINR ÷ |entry − SL| (India int qty,
//      crypto 4dp), + notional budget (maxPositionsINR) + per-trade
//      notional cap — leverage blow-up impossible.
//   4. TIME-STOP (v21.15.0 planner ka rule live): jo trade apne plan
//      hold window ke andar T1 touch nahi karta, use close kar deta
//      hai — "capital idle rakhna bhi cost hai".
//   5. Har action ek append-only event log + telegram notify (agar
//      configured) — auto kuch bhi chupke nahi karta.
//
// SAFETY (deliberate, non-negotiable):
//   • PAPER ONLY. Ye module broker/exec gauntlet ko kabhi touch nahi
//     karta — live orders ke raaste (executeSignal / Dhan / CoinDCX)
//     yahan se bilkul disconnected hain.
//   • Default OFF. User toggle (UI/API) ke bina kuch nahi khulta.
//   • Market gates: INDIA → NSE open + 15:00 fresh-entry cutoff;
//     CRYPTO → 24×7. Trades/day quota + per-symbol cooldown + max
//     concurrent + INR budget — sab hard caps.
//   • Kill-switch aware: caller (routes loop) global killSwitch pass
//     karta hai → tick turant no-op.
//
// STATE: server/data/mtf-auto-config.json (user config)
//        server/data/mtf-auto-state.json  (day counters + linked book + events)
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNseMarketOpen, freshEntriesAllowedFor, dayKeyFor, istDayKey } from '../intraday/time.js';
import { dualAutoCandidates, closedCandlesFor, ensureMtfLedgerHydrated } from './mtfDualBoard.js';
import { strongAutoCandidates, NON_CRYPTO_PERP_DENYLIST } from './strongBoard.js';
import { PLAN_MODES } from './tradePlanner.js';
// v21.55.1 [TF-KEYED CLOSED CANDLE CACHE]: a closed-bar set is only valid
// for the TF it was fetched on — a 15m series must never feed a 5m
// PRIMARY_5M gate / TP1 confirmation. Resolve the trigger TF from the
// trade's mode (book rows stamp `mode`) and ask the cache for that TF.
function _triggerTfForMode(mode) {
  return PLAN_MODES[String(mode || 'PRIMARY_5M').toUpperCase()]?.triggerTf || '5m';
}
import { getMtfLedgerSnapshot } from './signalLedger.js';
import { SUPER_TIERS } from './superIntel.js';
// v21.41.0 [ENTRY QUOTE FRESHNESS] — shared liveFeed ingest-age probe.
import { quoteFreshness, entryFeedKeys } from '../liveFeed.js';
import { walletLeverageForEquityINR, feeBreakevenFloor, defaultRoundTripFeePct, evaluateFeeAwareReversalExit } from '../exec/sizing.js';
import { computeSuperSizingPlan } from './superSizingAgent.js';
// v21.23.15 [PHASE-3 PERSISTENCE]: config + state ab encrypted durable
// mirror par bhi jaate hain — Render spin-down se auto-config (enabled /
// desk scope / live mode) aur day counters reset nahi hote.
import { durablePut } from '../mcp/durable.js';
// v21.23.1: release ab DO authoritative jagah se hota hai: (1) paperTrading.js
// `_closePart` central close hook (har paper trade close pe immediate, symbol-flat
// check ke saath), (2) routes.js 60s watcher `reconcileDirectionLocks()` sweep.
// v21.23.8 UC FLIP-REVERSE: confirmed board-flip par trade close + IMMEDIATE
// reverse entry ek hi atomic transaction hai — isliye flip path purana lock
// yahin release karke naya opposite-side lock acquire karta hai (LIVE adopted
// positions jinka koi paper _closePart hook nahi hota us case ke liye zaroori;
// paper close ke baad dobara release idempotent hai).
import {
  acquireDirectionLock, checkDirectionLock, releaseDirectionLock, __resetDirectionLocksForTests,
} from './directionLock.js';
// v21.23.7 VOLATILITY-ADAPTIVE SUPER SMART SL TRAIL: stage thresholds /
// chandelier / giveback tolerance / reversal-hint lock / TP1 partial pct —
// sab ATR% volatility class (LOW/NORMAL/HIGH/EXTREME) + live momentum
// (SURGING/STEADY/FADING) se derive hote hain (user: "trade volatile me
// sl trail ko improvement karo — TP1/TP2 tak reach nahi ho raha").
import {
  trailProfileResolved, tp1ClosePctFor, classifyVolatility,
  momentumStateOf, VOL_CLASS, MOMENTUM,
} from './volTrail.js';
// v21.31.0 PRE-TP1 NO-LOSS SMART TRAIL: fee-floor + volatility-classed buffer
// and ratchet-only giveback, armed before TP1. Pure module; this file owns the
// wiring into the PRO ladder. Trend is used only to tighten, never to loosen.
import { evaluatePreTp1NoLossTrail, evaluateSmartSlTrail } from './preTp1Trail.js';
import { simulateMonteCarloRisk } from './luxalgoQuant.js';
import { evaluateLimits } from './drawdownBreaker.js';
import { detectRegime } from './macroRegime.js';
// v21.24.0 SMART TRAIL v2: noise-aware ratchet + rolling TP2 (shadow default; SMART_TRAIL_V2=enforce to act).
import { smartTrailMode, smartTrailConfig, smartTrailPlan, smartExtendTarget } from './smartTrail.js';
// v21.25.0 DIRECTION CERTIFICATE — strict side vocabulary + explicit
// LONG→buy / SHORT→sell certificate shared with board/live routes/UI.
import {
  normalizeSide, oppositeSideOf, resolveActivePosSide,
  buildDirectionCertificate, summarizeBoardDirectionIntegrity,
} from './directionCertificate.js';
// v21.29.0 [R2 RISK ARM] — live-arm blockers, typed override, consecutive-loss
// pause, and risk-sizing labels. Pure helpers; this module owns persistence and
// the tick-time gate.
import {
  RISK_ACK_PHRASE, evaluateLiveArmRisk, evaluateConsecutiveLossPause,
  computeRiskBasedSizing,
} from './riskArm.js';
// v21.29.0 [R3–R9 TRADE GUARDS] — pure filters/exit helpers. Modes default
// shadow/off; nothing here can block or close until an operator flips a flag.
import {
  normalizeGuardMode, evaluateEntryGuards, evaluateReversalGuardV2,
  evaluateRunnerAfterTp2, evaluateStallExit, buildScoreCalibration,
  evaluateAdverseProtectiveExit, classifyPullbackVsReversal, classifyPullbackPhase,
} from './tradeGuards.js';
// v21.29.0 [R11 VALIDATION HARNESS] — shadow evidence + acceptance gates.
import { recordShadowDecision, shadowHarnessView } from './shadowHarness.js';
import { evaluateEntryTiming } from './mtfEntryTiming.js';
// v21.38.0 [PRE-ENTRY RECHECK] — pure, cycle-free gate shared by the auto
// lane and both manual routes. Real ATR + risk-ratio + deep-verdict aware.
import { preEntryRecheck, measuredRowAtr } from './preEntryGate.js';
// v21.44.0 [ENTRY QUALITY CONSENSUS] — safety gates stay hard; independent
// quality gates must agree before they block. One over-strict quality gate is
// a warning, two distinct gates are a veto. Pure + dependency-free.
import {
  combineQualityVerdicts,
  normalizeQualityMode,
  resolveQualityPolicy,
  isPreEntryQualityBlocker,
  isEntryTimingQualityBlocker,
  isLiveQualityQualityBlocker,
  preEntryVetoIsForced,
} from './entryQualityConsensus.js';
// v21.35.4 [PRE-TRADE HIGHER-PROFIT GATES] — deterministic entry-quality gates:
// Monte-Carlo odds ("time machine" on the symbol's own closed bars) +
// wick-immune last-closed-bar breakout confirmation.
import { evaluateMonteCarloOddsGate, evaluateBreakoutConfirmGate, evaluateLateWaveGate } from './entryGates.js';
// v21.45.0 [IMPROVEMENT A + E] — OI smart-money read (A) + dissenter veto
// consumption (E). Both are pure helpers; the OI read pulls the NSE index
// chain that options-desk already fetches/caches (no new data source).
import { oiSmartMoneyRead, indexChainFor } from './oiSmartMoney.js';
import { evaluateLiquidityCascade, correlatedExposureGate } from './liquidityCascade.js';
import { getPerpIntelFor, perpIntelEnabled } from './perpIntel.js';
import { eventGuardCheck } from './eventGuard.js';
// v21.33.0 [PHASE F-g]: entry dedup by symbol:side:barTime — ek hi closed-bar
// signal par double-entry fire nahi hogi (idempotency tradeActionLog ke saath
// complementary — ye SIGNAL-bar level par hai, wo ORDER-action level par).
import { entryDedupKey, claimEntryDedup } from './signalLifecycle.js';
// v21.37.0 [SIGNAL FIDELITY + LOSS-CHURN] — evidence-driven pre-entry gates.
// signalFidelity.js documents the resolved-ledger basis (CHOP/TRANSITION,
// familyFit=would-block, RSI dead-zone/exhaustion, unstable/pullback-less
// signals, and the same-side churn after minimal-loss closes).
import { evaluateSignalFidelity, evaluateLossChurnLock } from './signalFidelity.js';
import { evaluateFamilyFit, evaluateHierarchicalMtf } from './signalFamilies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
// v21.16.0 FIX (pro-level recheck): paths LAZY resolve hote hain + test ke
// liye env override (MTF_AUTO_DATA_DIR). Pehle module-scope constant paths
// the — vitest suite REAL server/data/ me config/state likh deti thi aur
// boot ke waqt user ka saved auto-config uda sakti thi. Ab: runtime data
// kabhi test se touch nahi hota; suite apna tmp dir set karti hai.
// v21.27.1 FIX (pro-level recheck): SMARTAI_DATA_DIR bhi honor karo. Pehle
// sirf MTF_AUTO_DATA_DIR dekha jata tha, isliye hermetic boot jo sirf
// SMARTAI_DATA_DIR set karta hai REAL server/data/mtf-auto-config.json +
// state ko likh deta tha (live auto-trade toggle pollution).
const _dataDir = () =>
  process.env.MTF_AUTO_DATA_DIR ||
  (process.env.SMARTAI_DATA_DIR ? path.resolve(process.env.SMARTAI_DATA_DIR) : DATA_DIR);
const CFG_FILE = () => path.join(_dataDir(), 'mtf-auto-config.json');
const STATE_FILE = () => path.join(_dataDir(), 'mtf-auto-state.json');

export const MTF_AUTO_TICK_SEC = 60;
const MAX_EVENTS = 200;
const TIME_STOP_GRACE_MS = 4 * 60_000; // watcher ko SL/T1/T2 ka mauka do

/**
 * Time-stop sweep shared by mtfAutoTick and the 3s fast paper loop.
 * Kept standalone on purpose: a slow/offline network call earlier in the
 * tick must never postpone a purely local time-window exit (observed live:
 * BTC/LTC time-stops slipped 9–38m during DNS/Telegram outages because the
 * 60s tick was awaiting network before reaching this sweep).
 */
export function mtfAutoTimeStopSweep({
  paper = {}, quotes = null, now = Date.now(), cfg = loadMtfAutoConfig(), notify = null,
} = {}) {
  const out = { closed: [] };
  if (!cfg?.timeStopEnabled || typeof paper?.closePaperTrade !== 'function') return out;
  const summary = cfg.timeStopSkipAfterT1 === true && typeof paper.getPaperSummary === 'function'
    ? paper.getPaperSummary()
    : null;
  for (const b of _openLinked()) {
    // v21.22.0: Never time-stop a LIVE CoinDCX position by timer (let Deep Monitor TP1/TP2/Trail control it)
    if (b.executionMode === 'LIVE') continue;
    // v21.52.0: Do not kill a winning runner that has already secured TP1
    if (cfg.timeStopSkipAfterT1 === true) {
      const lpRow = (summary?.open || []).find(t => t.id === b.paperId);
      if (b.t1Hit === true || lpRow?.t1Hit === true) continue;
    }
    if (!b.holdMin || !b.openedAt) continue;
    const ageMs = now - b.openedAt;
    if (ageMs < b.holdMin * 60_000 + TIME_STOP_GRACE_MS) continue;
    const timeStopReason = `TIME_STOP ${b.holdMin}m`;
    const r = paper.closePaperTrade(b.paperId, quotes || {}, timeStopReason);
    if (r?.ok) {
      const ccyPrefix = b.ccy === 'USDT' ? '$' : '₹';
      b.status = 'CLOSED';
      b.closeReason = timeStopReason;
      b.closedAt = now;
      b.pnl = r.trade?.realizedPnl ?? null;
      out.closed.push({ symbol: b.symbol, market: b.market, reason: b.closeReason, pnl: b.pnl });
      _logEvent('time-exit', `TIME-STOP ${b.symbol} after ${Math.round(ageMs / 60000)}m (window ${b.holdMin}m) — pnl ${ccyPrefix}${b.pnl ?? '—'}`);
      if (typeof notify === 'function') {
        try {
          const res = notify(`⏱ MTF AUTO time-stop: ${b.symbol} ${b.side} closed at ${b.holdMin}m window — pnl ${ccyPrefix}${b.pnl ?? '—'}`);
          if (res && typeof res.catch === 'function') res.catch(() => {});
        } catch { /* non-fatal */ }
      }
    }
  }
  if (out.closed.length > 0) _persistState();
  return out;
}

export const CORE_4_UNIVERSE = Object.freeze(['BTC', 'ETH', 'XAU', 'XAG']);

export const MTF_AUTO_DEFAULTS = {
  enabled: false,                  // opt-in — default OFF (paper only)
  // v21.24.0 PHASE 0 [LIVE ENTRY PAUSE]: existing LIVE positions ka deep
  // monitor / exchange SL sync CHALTA rehta hai — sirf NAYE live entries aur
  // UC flip-reverse entries rukte hain. `executionMode` ko chhedne ki zaroorat
  // nahi (paper kar dene se open LIVE position ka management bhi badal jata).
  liveEntryPaused: false,
  // v21.24.0 PHASE 0 [RISK CAPS]: 0 = legacy behaviour (backward compatible);
  // production config me 1% target / 2% hard cap / 5x max leverage /
  // 25% max wallet deploy / 1.5% daily loss stop explicitly set hote hain.
  riskPerTradePct: 0,              // target % of live wallet per trade (0 = off)
  maxRiskPerTradePct: 2,           // HARD ceiling jab pct-based risk active ho
  maxLeverage: 0,                  // 0 = wallet-tier leverage as-is; >0 = hard cap
  maxWalletDeployPct: 0,           // 0 = config walletDeployPct as-is; >0 = hard cap
  dailyLossPct: 0,                 // 0 = off; >0 = new-entry stop after -X% day
  // v21.55.0 [FIXED ₹ DAILY PROFIT-BOOK + LOSS CAP — CoinDCX paper & live]:
  // user spec: wallet amount set karo, phir FIXED ₹ profit-book target aur
  // FIXED ₹ today-loss cap; dono me se koi bhi hit hote hi NAYI entries
  // (auto + manual + UC flip) band — khule positions ka deep monitor/SL
  // management chalta rehta hai (jo profit/loss pehle se pakka ho raha hai).
  // 0 = off (legacy % cap / no target). PAPER aur LIVE alag-alag ledger:
  // paper caps sirf paper rows (virtual wallet), live caps sirf LIVE rows.
  // P&L hamesha ₹ me convert hota hai (USDT/USDC rows: pnl × fxUsed).
  dailyProfitBookINR: 0,           // 0 = off; >0 = target profit ₹ (day hit → stop)
  dailyLossCapINR: 0,              // 0 = off; >0 = fixed today-loss ₹ (hit → stop)
  paperDailyProfitBookINR: 0,       // PAPER (virtual wallet) target, 0 = shared dailyProfitBookINR
  paperDailyLossCapINR: 0,         // PAPER loss cap, 0 = shared dailyLossCapINR
  liveDailyProfitBookINR: 0,       // LIVE target, 0 = shared dailyProfitBookINR
  liveDailyLossCapINR: 0,          // LIVE loss cap, 0 = shared dailyLossCapINR
  mode: 'PRIMARY_5M',           // 5m → 5m primary (both context + trigger on 5m)
  holdMin: null,                // null → mode ka default (PRIMARY_5M 30 / INTRADAY 45 / SWING 120 / SCALP 25)
  // v21.51.0 [LIQUID-UNIVERSE + PAKKA FILTER — CONFIG-PLUMBED]: dono keys pehle
  // sirf read hoti thi (allowlist sanitizer unko drop kar deta tha), isliye
  // operator ka saved value runtime par pahunchta hi nahi tha aur status me
  // dikhta bhi nahi tha. Ab ye MTF_AUTO_DEFAULTS ka hissa hain: POST
  // /api/ai/mtf-auto/config se settable, persisted, aur status me visible.
  //   liquidUniverseRestrict: true → auto lane sirf `liquidUniverse` symbols.
  //   mtfStrictFilter: true → strict PAKKA candidate filter (ELITE · bias-
  //     aligned · not-CONFLICT · PAKKA cert); false = permissive legacy floor.
  liquidUniverseRestrict: false,
  liquidUniverse: ['BTC', 'ETH', 'XAU', 'XAG', 'SOL', 'XRP'],
  cryptoUniverseMode: 'ALL_CRYPTO', // 'CORE_4' | 'ALL_CRYPTO'
  superSizingEnabled: false,        // CoinDCX MTF Board UI arms true; legacy tests keep false unless set
  paperWalletAmountINR: null,       // Manual Virtual Paper Wallet INR (null = fallback to walletAmountINR)
  mtfStrictFilter: true,
  minScore: 65,                    // operator-tunable floor (ACTION 65+); lowered from 80
  // v21.41.0 [STRONG/ELITE-ONLY AUTO]: default ON — auto entries (paper AND
  // live) require tier STRONG/ELITE (or superScore >= 80). `false` restores
  // the legacy floor-only eligibility (env MTF_AUTO_STRONG_ONLY=0 window).
  autoStrongOnly: false,           // operator: ACTION-tier (65+) rows tradeable when minScore allows
  // v21.57+ [FUTURES STOP-DISTANCE GATE]: dualAutoCandidates blocks FUTURES
  // rows whose stop is < this % of entry (ledger: tight stops = dominant
  // STOP-LOSS loss source). Default 2.0; 0 disables. FUTURES only.
  futuresStopMinPct: 2.0,
  // v21.44.2 [LEAN ENTRY LANE] (operator decision 2026-11-24): one switch that
  // simplifies the auto-trade entry lane — the measured over-blocking was
  // concentrated in the candidate AND-bar (aiGuard/trap/zone/counterTrend
  // checks) + 7 stacked quality gates, not in the structural safety core.
  // When ON (default):
  //   • candidate pool drops aiGuard>=2 / !trapVeto / !zoneWallVeto /
  //     !counterTrend (reversal-family flags still stay hard at commit time);
  //   • the STRONG/ELITE tier gate is bypassed and the live floor widens to
  //     75 (ACTION tier 75-79 becomes tradeable — resolveLeanLaneModes().leanFloor);
  //   • every secondary QUALITY gate (MC-odds / breakout / late-wave /
  //     signal-fidelity / entry-timing quality / pre-entry-recheck quality /
  //     live-entry-quality + the consensus layer) runs measure-only (shadow)
  //     — it still logs its would-blocks, it can never veto a clean signal;
  //   • hard safety stays blocking: direction-verified, SL/target not done,
  //     row/quote freshness, trap/zone/reversal row flags, risk caps,
  //     loss-churn lock, direction-lock, entry dedup, quotas.
  // `false` = full legacy gate stack (every check + every default restored).
  // v21.52.0 [DEFAULT REVERTED TO OFF]: the lean lane shipped default-ON
  // (2026-11-24) but live evidence 2026-12-19 showed it bypassed every
  // quality gate (negative MC EV, counter-HTF fidelity, structure-break,
  // late-wave) and let weak entries through to SL. Now opt-in only
  // (`leanEntryLane: true` or MTF_LEAN_ENTRY_LANE=1 re-enables it).
  // v21.56+ [SINGLE-LANE]: lean no longer shadows quality gates (see
  // resolveLeanLaneModes), so default stays OFF — a single unified lane:
  // 80+ floor, STRONG/ELITE tier, all gates at operator mode.
  leanEntryLane: false,
  riskPerTradeINR: 2000,           // per-trade risk budget (qty = risk ÷ |entry−SL|)
  maxPositionsINR: 100000,         // total OPEN notional budget (linked trades)
  maxNotionalPerTradeINR: 50000,   // single trade notional cap
  maxTradesPerDay: 5,
  maxOpenPositions: 1,             // v21.22.0: 1 session = strictly 1 active trade at a time (next trade only after current trade finishes)
  // v21.35.6 UNIVERSAL MULTI-TRADE: OFF by default (legacy 1-trade/session).
  // multiTradeMode ON → every eligible signal (all markets, all symbols) can
  // open its OWN individual trade simultaneously, up to maxConcurrentTrades.
  // Wallet is SPLIT across the trades being opened this tick (qty scale =
  // 1/planned) so total margin stays within the same deploy budget.
  multiTradeMode: false,
  maxConcurrentTrades: 3,
  // v21.36.9 [METALS-ONLY XAU/XAG]: operator-specified lane. When ON the
  // auto engine ignores every non-XAU/XAG row, uses the per-symbol leverage
  // overrides below (CoinDCX dynamic ceiling, not the 10x static metadata
  // clamp), and may hold XAU + XAG concurrently (one per symbol) with the
  // wallet split by `metalsWalletDeployPct`.
  //   metalsOnly            : hard scope switch (desks forced to crypto only)
  //   metalsLeverage        : XAU 50x / XAG 25x (user spec)
  //   metalsMaxConcurrent   : max simultaneous metals positions (XAU + XAG = 2)
  //   metalsWalletDeployPct : ~45% wallet each → both fit in a small wallet
  //   gate                  : PAKKA (directionVerified, no trap/zone veto)
  //                           + triggerFired + superScore ≥ minScore (75)
  metalsOnly: false,
  // v21.46.x [CORE-4 SYMBOL LEVERAGE]: user spec — BTC 20x / ETH 20x
  // (full wallet deploy) on every session (live + paper), metals keep the
  // metalsLeverage map (XAU 50 / XAG 25). Executor re-validates against
  // CoinDCX's per-symbol dynamic ceiling (exchange reject > silent clamp).
  symbolLeverage: { BTC: 20, ETH: 20 },
  metalsLeverage: { XAU: 50, XAG: 25 },
  metalsMaxConcurrent: 2,
  metalsWalletDeployPct: 45,
  // v21.35.7 [UNIVERSAL-LIVE FLOOR]: the live auto-path score floor. Legacy
  // default 80 (ELITE/STRONG only). Lower to 50 to let ALL board signals
  // (WATCH+ tier) attempt their own live trade — the pre-trade quality gates
  // (MC-odds / late-wave / breakout, directionVerified, triggerFired,
  // autoBlockers) still gate every entry, so widening eligibility never
  // widens trade QUALITY.
  universalLiveFloor: 80,
  // v21.35.7 [UNIVERSAL-ALL SIGNALS]: multi-trade + LIVE only. When true,
  // the two "availability" blockers (main AI-BOARD ensemble signal
  // unavailable + trigger fire pending) are stripped so EVERY board signal
  // at/above universalLiveFloor opens its own live trade. The 3 pre-trade
  // quality gates (MC-odds / late-wave / breakout, ENFORCE in prod) +
  // risk caps still gate every commit — this knob widens eligibility,
  // never trade quality. Safe default OFF.
  universalTradeAll: false,
  cooldownMin: 30,                 // per symbol
  flipPauseMin: 10,                // v21.58: trend-flip pause (STRONG board) — 0 = OFF
  desks: { india: true, crypto: true },
  timeStopEnabled: true,
  // v21.17.0: crypto rows ab USDT domain me hain (MTF board fix) — risk ₹
  // budget ko USDT qty me convert karne ke liye CoinDCX USDT/INR rate (₹106).
  inrPerUsdt: 106,
  // v21.18.0 LIVE MODE + WALLET-TIER LEVERAGE + FEE-AWARE REVERSAL EXIT:
  //   • executionMode: 'paper' (default) | 'live' (ELITE/STRONG auto-order)
  //   • walletAmountINR < ₹10,000 → 10x leverage · ≥ ₹10,000 → 5x leverage
  //   • feeAwareReversalExit: confirmed reversal exits ONLY when round-trip fees are covered
  executionMode: 'paper',
  autoSyncSiteLive: true,
  walletAmountINR: 10000,
  walletDeployPct: 100,            // v21.22.0: 100% of CoinDCX Wallet deployed into trade with Leverage
  belowTenKLeverage: 10,
  aboveTenKLeverage: 5,
  feeAwareReversalExit: true,
  deepMonitorEnabled: true,        // v21.22.0: Realtime Active-Trade Deep Monitor + Trailing SL + Reversal Profit Book
  // v21.26.1 PRO TRADER EXIT POLICY (user spec): "TP1 reach hone se pehle SL
  // trail bilkul nahi hona chahiye - normal pullback ko reversal mat samjho.
  // TP1 ke baad SL entry/fee-breakeven par, TP2 ke karib SL TP1 par, TP2 hit
  // par full close. TP1 se pehle pakka reversal ho to fees cover hone par
  // no-loss scratch." true = pro ladder; false = legacy v1/v2 stage trail
  // (kept only as an explicit diagnostic escape hatch).
  proExitPolicy: true,
  closeAtTp1: true,
  paperWalletLeverageSizing: true,
  // v21.31.0 PRE-TP1 NO-LOSS SMART TRAIL (user spec: "TP1 tak wait nahi kar
  // sakte — SL no loss only profit ke hisaab se smartly trail ho"). This
  // supersedes the old "no trail before TP1" lock while KEEPING the PRO
  // post-TP1 ladder. `enforce` = act on the pre-TP1 proposal; `shadow` =
  // telemetry only; `off` = exact v21.30.0 behaviour. Env: PRE_TP1_TRAIL.
  // v21.32.0 [MASTER PLAN / G10]: default **shadow** jab tak LIVE-SMALL
  // CHECKLIST #1–#2 (SL open-orders visibility + replace-vs-stack) live
  // proof pass na ho (FLAG-HISTORY.md entry 2026-10-31). Operator env
  // PRE_TP1_TRAIL=enforce se wapas enforce kar sakta hai.
  // v21.45.1 [OPERATOR DECISION]: LIVE-SMALL #1–#2 (SL open-orders
  // visibility + replace-vs-stack via liveUpdateSl throttle/retry) ab
  // verified hain, isliye trail ENFORCE default hai — pre-TP1 no-loss
  // trail placed trades par actually arm + SL ratchet hota hai (G10 se
  // pehle se hi ENFORCE semantics implement + tested thi; shadow sirf
  // off-switch tha jo trail kabhi apply nahi kar rahi thi). Ye FLIP
  // hai, nayi SL logic nahi — ratchet-only floor, LTP-cross guard,
  // stale-quote block sab unchanged. Shadow/off ab operator override
  // (config `preTp1Trail` ya env PRE_TP1_TRAIL).
  preTp1Trail: 'enforce',
  // v21.28.0 F1: closed-bar stability auto/manual gate (default OFF = shadow).
  closedBarConfirm: false,
  // v21.35.4 [PRE-TRADE HIGHER-PROFIT GATES] (user spec: "higher trade signals
  // aur higher profit"): do deterministic entry-quality gates. DONO default
  // `shadow` — sirf evidence record (shadowHarness), kuch block nahi. Enforce
  // tab tak nahi jab tak shadow data (n≥30 per-bucket wins) aapke risk pe
  // nahi jaaye — same discipline jaise preTp1Trail ko:
  //   • mcOddsGate: pre-trade Monte-Carlo "time machine" — aapke apne closed
  //     trigger-TF bars ko N resampled scenarios me chala kar fee-aware EV
  //     + stop/target odds nikaalta hai. Negative-EV / stop-heavy setups pe
  //     (enforce me) entry block. Kam data (sabse kam 40 usable bars) par
  //     HONEST fail-open — kabhi fabricated odds nahi.
  //   • breakoutConfirmGate: aakhri CLOSED bar ki close-based confirm
  //     (wick-immune) — trade ke against close hui bar = fake-out signature →
  //     block (enforce me). STALE confirming bar (freshMin se pehle) bhi block.
  //   v21.36.3 [OPERATOR DECISION — LIVE-SITE RECHECK]: dono ab ENFORCE
  //   default hain. v21.35.4–.5 me shadow-first rollout (n≥30 evidence)
  //   hamesha aaya hi nahi, aur live shadow stats pehle se batate the:
  //   monteCarloOdds 7 decisions me 3 would-block (neg-edge+stop-heavy),
  //   lateWave 1 would-block — matlab weak/late entries aage ja rahi thin,
  //   jo user ke saamne "trade against-signal" dikhta tha (signal side sahi
  //   hoti thi — candles/board/FreeLLMAPI teeno aligned; GALAT entry QUALITY
  //   thi: overextended/late-wave/neg-EV/chop). Enforce me in teeno gates
  //   (mcOdds + breakoutConfirm + lateWave) ka fail-open design same hai:
  //   missing/stale data par entry BLOCK nahi hoti, sirf pakke bad-signal
  //   signatures hi rokti hain. Shadow/enforce ab operator override hai
  //   (config ya env — MC_ODDS_GATE / LATE_WAVE_GATE / BREAKOUT_CONFIRM_GATE).
  mcOddsGate: 'enforce',
  breakoutConfirmGate: 'enforce',
  mcOddsMinEvR: 0.1,
  mcOddsMaxPStopPct: 55,
  mcOddsScenarios: 4000,
  breakoutFreshMin: 60,
  // v21.35.5 [LATE-WAVE / EXHAUSTION GATE]: user-report: "95% trades me
  // trend over hone ke baad entry hoti hai, thoda chalne ke baad reversal."
  // Sirf trend-end ke closed-bar signatures par entry ko (enforce me)
  // block karta hai: wave range ka >=85% consume, ya live price se T1 zone
  // par pehle se <0.5R reha aur wave mid/ke aage. Flat/chop par fail-open.
  // v21.36.3: ENFORCE default (upare mcOdds note dekho) — "trend over hone ke
  // baad entry" user-reported failure mode ki seedhi bandish.
  lateWaveGate: 'enforce',
  lateWaveMaxProgressPct: 85,
  lateWaveMinT1RemainR: 0.5,
  // v21.44.3 [IMPROVEMENT B] — liquidity-cascade gate (thin-impulse /
  // hollow-breakout + 15m structure cross-check). SHADOW default:
  // measure-only quality vote; operator promotes via LIQUIDITY_CASCADE=enforce.
  liquidityCascade: 'shadow',
  // v21.44.3 [IMPROVEMENT D] — cross-desk correlated-exposure gate (Nth
  // same-direction open auto trade). SHADOW default (visibility + vote);
  // CROSS_DESK_CORR=enforce to act.
  crossDeskCorr: 'shadow',
  // v21.45.0 [IMPROVEMENT A] — OI smart-money gate on the NSE index chain
  // that proxies each INDIA equity (fresh OI wall against the side = one
  // quality-consensus vote; a detrap = freshness bonus). SHADOW default;
  // OI_SMARTMONEY=enforce to act.
  oiSmartMoney: 'shadow',
  // v21.45.0 [IMPROVEMENT E] — dissenter veto seat: whether to consume the
  // 4th AI seat's `aiGuard.veto` flag (overfit/late/chase) as a
  // quality-consensus vote. SHADOW default; DISSENTER_VETO=enforce to act.
  dissenterVeto: 'shadow',
  // v21.30.0 [SIGNAL TIMING + DIRECTION]: fail-open entry-timing guard.
  // `enforce` (default) blocks clear late/reversal/direction-disagreement
  // entries; `shadow` records only; `off` disables. Env: ENTRY_TIMING_GUARD.
  entryTimingGuard: 'enforce',
  // v21.38.0 [PRE-ENTRY RECHECK] — the measured paper/live failure mode:
  // 13 of 30 losing MTF paper trades never worked (MFE < 0.1R) and were
  // entered after the move had already reversed. This pure gate (same module
  // for auto + manual paper + manual live) blocks:
  //   STALE · INVALIDATED · TARGET_DONE · REVERSAL (>=20% risk adverse) ·
  //   WEAKENING (>=0.75 ATR adverse) · STRUCTURE_BREAK · LATE_CHASE (>25%
  //   of risk past entry) · deep-ensemble conflict/HOLD/STAND_ASIDE ·
  //   direction not PAKKA (when required) · trap/zone/reversal veto flags.
  // Missing data FAILS OPEN. `shadow` records would-blocks; env:
  // PRE_ENTRY_RECHECK.
  preEntryRecheck: 'enforce',
  preEntryMaxChaseRiskRatio: 0.10,  // v21.48.0: max 10% past entry = no chasing
  preEntryMaxAdverseRiskRatio: 0.15, // v21.48.0: max 15% adverse = early reversal block
  preEntryMaxRowAgeMs: 90_000,       // 90s max age accommodates 50-symbol scans while quote freshness stays 5s
  // v21.44.0 [ENTRY QUALITY CONSENSUS]: the auto lane's seven independent
  // quality vetoes (entry timing, pre-entry timing, fidelity, MC odds,
  // breakout, late wave, live entry quality) now vote. A single quality gate
  // is a warning; two DISTINCT gates must agree before the entry is blocked.
  // Safety blockers (direction/stale/SL-through/target-done/trap/zone/deep
  // conflict/risk locks) are never part of this vote. `single` restores the
  // legacy any-veto-blocks behaviour; `shadow`/`off` are telemetry-only.
  // Env: ENTRY_QUALITY_CONSENSUS / ENTRY_QUALITY_CONSENSUS_MIN.
  //
  // v21.44.1 [MEASURE-FIRST DEFAULT]: default is now `shadow` — every quality
  // veto keeps RUNNING and keeps logging its would-block to state.shadowStats
  // (guards.telemetry), but quality evidence NEVER blocks an entry anymore.
  // Only the hard safety core above + loss-churn + caps can stop a trade.
  // Why: seven stacked quality layers blocked more good setups than bad ones
  // (board showed STRONG + direction right, still nothing opened) — and the
  // operator asked for fewer, BETTER trades decided by data. Run it a few
  // sessions, then read the per-gate would-block counts against the settled
  // ledger: re-arm the gate that actually predicted wins via
  // ENTRY_QUALITY_CONSENSUS=consensus (or single / per-gate env knobs like
  // MC_ODDS_GATE / LATE_WAVE_GATE). This key stays operator-settable, so a
  // persisted config or env value always wins over the default.
  // v21.52.0: safe middle is now the DEFAULT — one quality gate warns, two
  // independent gates veto. `shadow` (measure-only) is opt-in for tuning.
  entryQualityConsensus: 'consensus',
  entryQualityConsensusMin: 2,
  // v21.41.0 [QUOTE FRESHNESS]: the board row can be fresh while the liveFeed
  // tick it is priced against is stale (dead WS / silent REST leg). 5s.
  preEntryMaxQuoteAgeMs: 5_000,
  // v21.38.0 [PAPER/LIVE PARITY] — the paper lane used to bypass the live
  // fidelity / loss-churn / entry-quality gates (BNB paper opened seconds
  // after the live lane blocked the same setup). Default ON: paper now runs
  // the SAME pre-entry gates. `false` restores the legacy paper lane.
  paperLiveParity: true,
  // v21.28.0 F2: LIVE TP1 partial parity with the paper engine. Default OFF
  // until CoinDCX reduce-only/partial behavior is verified on a small position.
  liveTp1Partial: false,
  // 0 = UNLIMITED daily trades (user spec). Finite values keep the old hard
  // cap. The 1-session/1-open-trade lock still applies regardless.
  // (maxTradesPerDay default 5 below stays the conservative default.)
  // v21.23.6 USER SPEC: "jab trade successful close hone LIVE Auto trade 5 min ka
  // cooldown lagake then phir auto trade signals me ELITE top trade verify karke
  // trade lagna chahiye" — successful close ke baad LIVE re-entry sirf
  // 5-minute cooldown ke BAAD, elite-verified signal pe.
  postSuccessCooldownMin: 5,
  // v21.23.8 USER SPEC (UC FLIP-AND-REVERSE): "jab UC ne LONG se SHORT pakka hone
  // pe status update karta hai tab minimal loss ke sath vo long trade close karke
  // IMMEDIATELY wahi trade short me lagna chahiye" — confirmed board-flip par
  // trade minimal-loss/protective close + same-symbol IMMEDIATE reverse entry.
  // "Thoda pullback" kabhi flip nahi hota (board row same-side hi rehta hai) —
  // flip SIRF pakka opposite-side confirmation (triggerFired || score>=65) pe.
  ucFlipReverse: true,
  // v21.26.0 AI SUPER INTELLIGENCE PER-TRADE AGENT:
  // AUTO entry hote hi ek dedicated tick-driven agent us trade ka full control
  // leta hai — WebSocket liveFeed tick par (koi 3s/15s polling wait nahi)
  // TP1/TP2 monitor, SL ratchet, minimal-loss protective exit, confirmed
  // opposite-direction flip-reverse, aur TP2 ke baad IDLE.
  superAgentEnabled: true,
  // Confirmed adverse move par full -1R SL se PEHLE minimal-loss exit.
  // -0.35R = risk ka sirf 35% (very low loss) — board flip ya tick-velocity
  // confirmation ke bina ye kabhi fire nahi hota (whipsaw guard).
  superAgentMinimalLossExit: true,
  superAgentMinLossR: -0.35,
  // v21.29.0 [R2 RISK ARM] — default ON:
  //   • consecutiveLossPauseAfter: 3 losing LIVE trades in a row → new LIVE
  //     entries pause for `consecutiveLossPauseMin` (0 disables).
  //   • riskCapsAcknowledged/AckPhrase: persisted typed override for a config
  //     that intentionally runs without the required caps. Never auto-set.
  consecutiveLossPauseAfter: 3,
  consecutiveLossPauseMin: 120,
  riskCapsAcknowledged: false,
  riskCapsAckPhrase: null,
  riskCapsAckAt: null,
  // v21.29.0 [R3–R9] — new behaviour defaults to observe-only, EXCEPT
  // REVERSAL_GUARD_V2 which is ENFORCE since the 2026-12-25 paper audit:
  // 86 closed trades showed 2/33 CoinDCX trades ever trailed while every
  // pakka reversal still waited for the far initial SL. RV2 tier>=3 needs
  // 3 independent closed-bar/structure/board classes (see tradeGuards.js) so
  // a routine pullback never cuts — it only ever tightens/exits EARLIER.
  //   REVERSAL_GUARD_V2=enforce tiered closed-bar reversal exit
  //   EVENT_SESSION_FILTER=shadow macro-event blackout + session micro-windows
  //   REGIME_FILTER=shadow       no counter-regime / chop entries
  //   PERP_VETO=shadow           funding / long-short / basis extremes
  //   CLUSTER_GUARD=shadow       correlated-cluster concentration cap
  //   SCORE_CALIBRATION=off      per-bucket settled win-rate gate
  //   RUNNER_AFTER_TP2=off       keep a runner after TP2 (paper first)
  //   STALL_EXIT=off             no-progress time stop
  reversalGuardV2: 'enforce',
  eventSessionFilter: 'shadow',
  eventSessionFilterSessions: true,
  eventSessionUsOpenBlackout: false,
  symbolAutoThrottle: false,
  symbolThrottleWindow: 8,
  symbolThrottleMinN: 5,
  symbolThrottleMinPf: 0.7,
  adaptiveTp1Runner: false,
  pullbackLimitEntries: false,
  regimeFilter: 'shadow',
  regimeBlockChop: true,
  regimeBlockHighVol: false,
  perpVeto: 'shadow',
  perpFundingVetoBps: 30,
  perpRatioVeto: 3,
  perpBasisVetoPct: 1,
  clusterGuard: 'shadow',
  clusterGuardMax: 2,
  clusterGuardSameMarketOnly: true,
  scoreCalibration: 'off',
  calibrationMinN: 30,
  calibrationMinWinProb: 55,
  runnerAfterTp2: 'off',
  runnerTrailR: 0.75,
  runnerQtyPct: 25,
  stallExit: 'off',
  stallExitMin: 45,
  stallExitMinPeakR: 0.25,
  // v21.46.x [ADVERSE-PROTECTIVE EXIT] — cuts a red trade (peakR<1.0, no
  // profit to lock) EARLY at a bounded loss when a confirmed contra-signal
  // (RV2 tier / board-flip) is present, instead of riding to the far −1R
  // stop. SHADOW by default (logs `wouldExit`, acts on nothing) — flip to
  // `enforce` to act, `off` to disable. Bounded + additive: the exchange
  // stop is still the backstop; it only ever cuts EARLIER, never loosens.
  adverseProtectiveExit: 'shadow',
  adverseProtectiveThresholdR: -0.35,
  adverseProtectiveNeverGreenR: -0.20,
  adverseProtectiveFloorR: -1.0,
  adverseProtectivePeakRMax: 0.5,
  // v21.56+ [APX VELOCITY GEAR]: super-agent 12s-window adverse velocity
  // relaxes the APX cut line one gear (default −0.18R) instead of waiting
  // for board/RV2 contra-signal. Opt-out via `false`; threshold must stay
  // earlier (less negative) than adverseProtectiveThresholdR.
  adverseProtectiveVelocityGear: true,
  adverseProtectiveVelocityThresholdR: -0.18,
  // v21.52.0 [SUPERINTEL PROFITABILITY TUNING]: opt-in pre-TP1 arm/buffer/
  // age/cushion overrides + runner time-stop shield + entry fee-cost cap.
  // Neutral defaults keep pure unit-test baselines untouched; runtime config
  // engages these safeguards to prevent 4s–5m premature stop-outs and 0-pnl
  // fee-loss whipsaws.
  preTp1ArmRFloor: 0,
  preTp1BufferRFloor: 0,
  preTp1MinAgeMs: 0,
  preTp1MinCushionR: 0,
  // v21.56+ [FEE-COVER NET CUSHION]: capped trail stops must clear
  // feeFloor + this R (default 0.08) — below it the exit donates both
  // taker fees for a dust gross profit (live evidence: 14 TRAILED_SL
  // exits, fee ate 54% of gross). Set 0 to restore legacy behavior.
  preTp1MinNetCushionR: 0.08,
  // v21.53.0 [SMART 2-LAYER SL TRAIL] — user-approved 5-point design. Separate
  // flag from legacy `preTp1Trail` (stays untouched): hard catastrophic SL +
  // closed-candle soft trail with pullback structure-hold, noise band /
  // hysteresis, ATR-percentile + volume regime, optional partial booking.
  // `off` default preserves every legacy test/value; `shadow` logs proposals;
  // `enforce` applies ratchet-only on PAPER (LIVE remains shadow-gated).
  smartSlTrail: 'off',
  smartSlPartialBook: false,
  smartSlArmR: 0.60,
  smartSlMinStepR: 0.08,
  smartSlCooldownMs: 60_000,
  smartSlPartialPct: 0.30,
  timeStopSkipAfterT1: false,
  maxEntryCostR: 0,
  // v21.46.x [FAST-EXIT TRIPWIRE] — closes the 3s-vs-30s desync: on the 3s
  // SL-trail lane, DETECT an already-approved exit condition (reversal-guard-
  // close / reversal profit-book / APX) on the fresh LTP and kick the existing
  // tested close lane EARLY instead of waiting for the 30s board-recheck.
  // Reuses the same conditions the slow lane approves — no new risk logic,
  // just an earlier detect. SHADOW default (logs `wouldExit`, no early close)
  // — flip to `enforce` to cut reversals in ~3s. The close still runs through
  // the normal path (live-close verdict-check + dedup + reverse entry).
  fastExitLane: 'shadow',
  // v21.46.x [PULLBACK-vs-REVERSAL DISCRIMINATOR] — the advance-level fix
  // for the flip-churn: only a structurally-CONFIRMED reversal (1d+4h HTF
  // against / pakka opposing fused score >= 65 / dual-TF agreement) drives
  // flip-reverse + minimal-loss + APX. A single-TF pullback flick is HELD,
  // and the SL trail manages it — the engine no longer flip-reverses a still-
  // valid trade on a dip. ENFORCE = the protection is active (bug fixed).
  // SHADOW = log the classification but keep legacy acting. OFF = pure legacy.
  // Holding a pullback is strictly SAFER than cutting it, so ENFORCE is the
  // safe default (never removes the SL-trail backstop; only stops bad cuts).
  pullbackReversalGate: 'enforce',
  pullbackReversalMinScore: 65,
  // v21.37.0 [SIGNAL-FIDELITY GATE] — evidence-driven pre-entry filter built
  // from 178 live-ish resolved ledger rows (directionVerified + score ≥75 +
  // triggerFired, 2.8 days):
  //   CHOP/TRANSITION ..... 29% win, avgR -0.32, 65% stop-hit
  //   familyFit=block ..... 29% win, avgR -0.35, 65% stop-hit
  //   RSI dead zone ....... 33% win, avgR -0.13
  //   overbought LONG ..... 0/10 win
  //   unstable signal ..... 39% win vs 53% stable
  // Hard vetoes + ≥1 genuine soft confirmation. Missing evidence FAILS OPEN.
  // Scope `live` keeps paper/site behaviour and backtests byte-identical;
  // `all` applies it to paper too. Env: SIGNAL_FIDELITY / SIGNAL_FIDELITY_SCOPE.
  signalFidelity: 'enforce',
  // v21.56+ [FIDELITY HARD ENFORCE]: when true, a fidelity wouldBlock is
  // a FORCE veto — it blocks entry ALONE (even under leanEntryLane, which
  // otherwise forces every quality gate to measure-only shadow). Set
  // false to restore lean/consensus behavior (fidelity votes only).
  fidelityGateEnforce: false,
  signalFidelityScope: 'live',
  signalFidelityMinSoft: 1,
  signalFidelityAdxFloor: 20,
  signalFidelityRsiLongMin: 55,
  signalFidelityRsiLongMax: 75,
  signalFidelityRsiShortMin: 25,
  signalFidelityRsiShortMax: 45,
  // v21.37.0 [LOSS-CHURN LOCK] — the book showed repeated same-price XAU/XAG
  // same-side entries minutes after a non-profit close (each with tiny peakR).
  // A same-side non-profit close now locks re-entry for `cooldownMin`; two
  // non-profit closes within `windowMin` lock BOTH sides for `streakLockMin`.
  // Profitable closes never lock; manual rows are ignored; a confirmed flip
  // may bypass the single-loss lock but never the loss-streak lock.
  // Scope `live` (paper untouched). Env: LOSS_CHURN_LOCK / LOSS_CHURN_SCOPE.
  lossChurnLock: 'enforce',
  lossChurnScope: 'live',
  lossChurnCooldownMin: 20,
  lossChurnWindowMin: 120,
  lossChurnStreak: 2,
  lossChurnStreakLockMin: 60,
  // v21.37.0 [ENTRY SNIPER]: tick-triggered entry mode (sub-second entry-zone
  // hit vs the 60s cycle). Default OFF — the 60s mtf-auto loop remains the
  // baseline; sniper only fires when mtf-auto is itself enabled.
  sniperMode: false,
};
// v21.23.8 flip churn guards — ek symbol ke liye din me sirf itni flip-reverse
// entries (whipsaw market me zyada flip = fees + churn; protective minimal-loss
// EXIT hamesha allowed hai, sirf REVERSE-ENTRY pe cap lagta hai).
const UC_FLIP_MAX_PER_SYMBOL_PER_DAY = 4;
const UC_FLIP_MIN_AGE_MS_LIVE = 60_000;   // LIVE: order-fill latency + instant noise guard
const UC_FLIP_MIN_AGE_MS_PAPER = 30_000;  // paper: thoda kam strict
const CLAMPS = {
  // Score floor is operator-tunable down to ACTION (65): 65-79 ACTION
  // rows can be auto-tradeable when the operator lowers minScore.
  // (Was clamped to STRONG 80 — lowered by operator request.)
  minScore: [Number(SUPER_TIERS.ACTION) || 65, 95],
  riskPerTradeINR: [100, 25000],
  riskPerTradePct: [0, 2],
  maxRiskPerTradePct: [0.1, 2],
  maxLeverage: [0, 20],
  maxWalletDeployPct: [0, 100],
  dailyLossPct: [0, 10],
  dailyProfitBookINR: [0, 10000000],
  dailyLossCapINR: [0, 10000000],
  paperDailyProfitBookINR: [0, 10000000],
  paperDailyLossCapINR: [0, 10000000],
  liveDailyProfitBookINR: [0, 10000000],
  liveDailyLossCapINR: [0, 10000000],
  maxPositionsINR: [1000, 1000000],
  maxNotionalPerTradeINR: [1000, 500000],
  maxTradesPerDay: [0, 25],         // 0 = unlimited (user spec)
  maxOpenPositions: [1, 10],        // paper engine ka apna 10-open guard bhi hai
  maxConcurrentTrades: [1, 8],      // v21.35.6: multi-trade mode ke liye per-session cap
  metalsMaxConcurrent: [1, 4],      // v21.36.9: XAU + XAG concurrent cap
  metalsWalletDeployPct: [10, 100], // v21.36.9: per-metals-trade wallet split
  universalLiveFloor: [50, 95],      // v21.35.7: 50 = all board signals eligible; 95 = elite-only
  cooldownMin: [5, 720],
  flipPauseMin: [0, 60],
  inrPerUsdt: [40, 150],
  walletAmountINR: [500, 10000000],
  walletDeployPct: [5, 100],
  belowTenKLeverage: [1, 20],
  aboveTenKLeverage: [1, 20],
  postSuccessCooldownMin: [0, 120],   // v21.23.6: 0 = cooldown OFF; max 2h
  superAgentMinLossR: [-0.90, -0.10], // v21.26.0: confirmed adverse par minimal-loss line
  futuresStopMinPct: [0, 10], // v21.55: 0 = stop-distance gate OFF; default 2.0 (dualAutoCandidates)
  adverseProtectiveThresholdR: [-0.90, -0.10],
  adverseProtectiveNeverGreenR: [-0.85, -0.05],
  adverseProtectiveVelocityThresholdR: [-0.40, -0.05],
  preTp1ArmRFloor: [0, 1.5],
  preTp1BufferRFloor: [0, 0.6],
  preTp1MinNetCushionR: [0, 0.4],
  preTp1MinAgeMs: [0, 600_000],
  preTp1MinCushionR: [0, 0.8],
  smartSlArmR: [0.30, 2.0],
  smartSlMinStepR: [0.02, 0.50],
  smartSlCooldownMs: [0, 600_000],
  smartSlPartialPct: [0.25, 0.33],
  maxEntryCostR: [0, 1.0],
  consecutiveLossPauseAfter: [0, 20],   // v21.29.0 R2: 0 = pause OFF
  consecutiveLossPauseMin: [0, 1440],   // max 24h
  // v21.29.0 R3–R9 numeric thresholds
  perpFundingVetoBps: [5, 200],
  perpRatioVeto: [1.2, 10],
  perpBasisVetoPct: [0.1, 10],
  clusterGuardMax: [1, 10],
  calibrationMinN: [10, 500],
  calibrationMinWinProb: [10, 95],
  runnerTrailR: [0.25, 3],
  runnerQtyPct: [5, 50],
  stallExitMin: [5, 1440],
  stallExitMinPeakR: [0, 2],
  // v21.35.4 pre-trade higher-profit gate thresholds
  mcOddsMinEvR: [-1, 2],
  mcOddsMaxPStopPct: [10, 90],
  mcOddsScenarios: [200, 100000],
  breakoutFreshMin: [5, 360],
  // v21.35.5 late-wave gate thresholds
  lateWaveMaxProgressPct: [40, 99],
  lateWaveMinT1RemainR: [0.1, 3],
  // v21.37.0 signal-fidelity + loss-churn thresholds
  signalFidelityMinSoft: [0, 4],
  signalFidelityAdxFloor: [0, 60],
  signalFidelityRsiLongMin: [0, 100],
  signalFidelityRsiLongMax: [0, 100],
  signalFidelityRsiShortMin: [0, 100],
  signalFidelityRsiShortMax: [0, 100],
  lossChurnCooldownMin: [0, 1440],
  lossChurnWindowMin: [5, 10080],
  lossChurnStreak: [1, 20],
  lossChurnStreakLockMin: [0, 10080],
};
const MODES = new Set(['PRIMARY_5M', 'INTRADAY', 'SWING', 'SCALP']);

let _cfg = null;
let _state = null;
let _mtfAutoTickInFlight = false;
// v21.23.15 boot provenance — shown honestly in the UI status so "auto is
// enabled" never silently means "defaults after a wiped disk".
let _bootedAt = Date.now();
let _restoredFromDurable = false;
let _restoredConfigFromDurable = false;
let _restoredStateFromDurable = false;
let _cfgSavedAt = null;
// Durable restore runs BEFORE the port opens, but it is bounded by an 8s
// race. Any pre-restore writer (or a status poll during a slow restore) must
// not stamp a newer default config/state over the backup. Direct module
// consumers/tests start unblocked; server/index calls __beginMtfAutoBoot().
let _bootPersistenceReady = true;
let _bootPersistenceTimer = null;

/** Called by server/index immediately before durableBootRestoreAll(). */
export function __beginMtfAutoBoot() {
  _bootPersistenceReady = false;
  if (_bootPersistenceTimer) clearTimeout(_bootPersistenceTimer);
  _bootPersistenceTimer = setTimeout(() => {
    _bootPersistenceReady = true;
    _bootPersistenceTimer = null;
  }, 15_000);
  _bootPersistenceTimer.unref?.();
}

const clampN = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};

// P2.1 [LIVE-MIN-ACTION-FLOOR] — safety gate for a live-money system.
// `universalLiveFloor` can be STORED down to 50 (WATCH tier) so a paper
// backtest / dry run can evaluate every board signal. But in LIVE mode we
// never open a real order on a WATCH-tier (50–64) signal: the effective
// live floor is always raised to SUPER_TIERS.ACTION (65). This is a
// BEHAVIOR gate — it clamps what the live commit branch will accept, it
// does NOT rewrite the stored mtf-auto-config.json value. Paper mode
// honours the stored value untouched, so backtests stay byte-identical.
const LIVE_MIN_ACTION_FLOOR = Number(SUPER_TIERS.ACTION) || 65;
export const liveMinActionFloor = () => LIVE_MIN_ACTION_FLOOR;
/**
 * Effective live-commit floor for one tick.
 * @param {object} cfg sanitized config (reads cfg.universalLiveFloor)
 * @param {boolean} liveActive true only when this tick is on the live path
 * @returns {number} stored floor in paper; max(stored floor, 65) in live
 */
export function effectiveLiveFloor(cfg, liveActive) {
  const stored = Number(cfg?.universalLiveFloor) || 80;
  return liveActive ? Math.max(stored, LIVE_MIN_ACTION_FLOOR) : stored;
}

// v21.41.0 [STRONG/ELITE-ONLY AUTO]: user spec — auto trade sirf STRONG (80+)
// ya ELITE (85+) directional signals par lage, PAPER aur LIVE dono me. Tier
// authoritative hai; tier missing ho to superScore >= STRONG floor. Explicit
// opt-out: config `autoStrongOnly:false` ya env MTF_AUTO_STRONG_ONLY=0 (legacy
// floor-only behaviour).
const AUTO_STRONG_FLOOR = Number(SUPER_TIERS.STRONG) || 80;
export const autoStrongFloor = () => AUTO_STRONG_FLOOR;
export function isStrongSignal(row) {
  const tier = String(row?.tier || '').toUpperCase();
  if (tier === 'ELITE' || tier === 'STRONG') return true;
  return Number(row?.superScore) >= AUTO_STRONG_FLOOR;
}
export function autoStrongOnlyEnabled(cfg) {
  if (String(process.env.MTF_AUTO_STRONG_ONLY || '').trim() === '0') return false;
  return cfg?.autoStrongOnly !== false;
}

function _save(file, obj) {
  // Boot window: local+durable writes are suppressed until the durable
  // restore has had its chance. Skipping only local persistence is not
  // enough — durablePut would itself make this process the newest writer.
  if (!_bootPersistenceReady) return;
  try {
    fs.mkdirSync(_dataDir(), { recursive: true });
    // v21.44.2 CRASH-SAFETY: temp+rename atomic write (lib/store.js
    // convention). The old plain writeFileSync left the auto-lane state
    // 100% zero-filled on a torn/crash write (143KB of 0x00 on disk,
    // every boot re-seeded day-count/cooldowns/book — the user's open
    // live-trade book silently reset).
    // Compact JSON avoids ~45% whitespace overhead on ~400KB+ auto-book writes.
    const json = JSON.stringify(obj);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // best-effort: a failed atomic attempt leaves the PREVIOUS good file
    // intact (rename only lands after a complete write) — state stays in
    // memory, no zeroed/corrupt file is ever left behind.
  }
  // v21.23.15: durable mirror is best-effort; basename keeps the backup
  // namespace identical to the boot-restore file names. Tests that point
  // MTF_AUTO_DATA_DIR at a tmp dir still write local state only (durable is
  // disabled unless a backup repo + encryption key are configured).
  try { durablePut(path.basename(file), obj); } catch { /* durable optional */ }
}

export function loadMtfAutoConfig() {
  if (_cfg) return _cfg;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CFG_FILE(), 'utf8')); } catch { raw = {}; }
  _cfgSavedAt = Number(raw.updatedAt) || null;
  _cfg = _sanitizeCfg({ ...MTF_AUTO_DEFAULTS, ...raw, desks: { ...MTF_AUTO_DEFAULTS.desks, ...(raw.desks || {}) } });
  return _cfg;
}

/** v21.23.15 boot hook — durableBootRestoreAll writes the disk files AFTER
 * this module captured `_cfg`/`_state` at module-eval; drop both caches so
 * the next status/tick reads the hydrated files. */
export function __reloadMtfAutoForBoot(meta = {}) {
  _cfg = null;
  _state = null;
  _bootedAt = Date.now();
  _deepMonitorHb = _freshDeepMonitorHb(); // v21.28.0 F9: no pre-restore heartbeat survives
  _restoredFromDurable = meta?.restored === true
    || meta?.configRestored === true || meta?.stateRestored === true;
  _restoredConfigFromDurable = meta?.configRestored === true;
  _restoredStateFromDurable = meta?.stateRestored === true;
  // Restore attempt is over (success, no-op or not configured) — allow
  // persistence again even when the 8s boot race timed out and the restore
  // itself is still finishing in the background.
  _bootPersistenceReady = true;
  if (_bootPersistenceTimer) { clearTimeout(_bootPersistenceTimer); _bootPersistenceTimer = null; }
  const cfg = loadMtfAutoConfig();
  const state = _loadState();
  return {
    config: cfg,
    stateLoaded: !!state,
    bootedAt: _bootedAt,
    restoredFromDurable: _restoredFromDurable,
    restoredConfigFromDurable: _restoredConfigFromDurable,
    restoredStateFromDurable: _restoredStateFromDurable,
  };
}

/**
 * v21.23.14 [SITE-LIVE DESK SCOPE]: one global `siteLiveActive` boolean let an
 * India-only live session arm CRYPTO live auto (and vice-versa). Routes supply
 * `siteLiveByDesk`; the boolean stays as a backwards-compatible fallback.
 * SIM books are never live.
 */
function siteLiveForDesk(p = {}, market = 'CRYPTO') {
  const m = String(market || '').toUpperCase();
  if (m === 'GLOBALFUTURES' || m === 'EQUITY_SIM') return false;
  if (p.siteLiveByDesk && typeof p.siteLiveByDesk === 'object') {
    return m === 'INDIA' ? p.siteLiveByDesk.india === true : p.siteLiveByDesk.crypto === true;
  }
  return Boolean(p.siteLiveActive);
}

function _sanitizeCfg(cfg) {
  // v21.23.10 [F10-DEAD-KEYS]: pehle `{ ...cfg }` passthrough spread config ke
  // HAR dead key ko persist karta tha — `markets` (['CRYPTO']) aur
  // `liveExecution` dono repo me KAHIN bhi read nahi hote (grep-verified),
  // jabki user 'markets:[CRYPTO]' dekh kar samajhta tha sirf crypto hi
  // chalega (real switch `desks` hai). Allowlist = MTF_AUTO_DEFAULTS keys —
  // legacy keys ab sanitize par drop ho kar save me se bhi gayab ho jayenge.
  const out = {};
  for (const k of Object.keys(MTF_AUTO_DEFAULTS)) out[k] = cfg[k];
  out.enabled = Boolean(cfg.enabled);
  out.mode = MODES.has(String(cfg.mode).toUpperCase()) ? String(cfg.mode).toUpperCase() : 'INTRADAY';
  out.holdMin = (() => {
    const n = Number(cfg.holdMin);
    return Number.isFinite(n) && n > 0 ? Math.max(5, Math.min(600, Math.round(n))) : null;
  })();
  for (const [k, [lo, hi]] of Object.entries(CLAMPS)) out[k] = clampN(cfg[k], lo, hi, MTF_AUTO_DEFAULTS[k]);
  out.desks = { india: cfg.desks?.india !== false, crypto: cfg.desks?.crypto !== false };
  out.timeStopEnabled = cfg.timeStopEnabled !== false;
  out.executionMode = String(cfg.executionMode || 'paper').toLowerCase() === 'live' ? 'live' : 'paper';
  // v21.35.6: universal multi-trade opt-in (safe default OFF = 1-trade/session).
  out.multiTradeMode = cfg.multiTradeMode === true;
  // v21.36.9: metals-only XAU/XAG lane. Hard scope: when ON the engine can
  // only see the crypto desk (XAU/XAG live on CoinDCX perps) — India/equity
  // desks are forced OFF so no other symbol can ever be traded by this mode.
  out.metalsOnly = cfg.metalsOnly === true;
  out.metalsMaxConcurrent = clampN(cfg.metalsMaxConcurrent, 1, 4, 2);
  out.metalsWalletDeployPct = clampN(cfg.metalsWalletDeployPct, 10, 100, 45);
  out.metalsLeverage = {
    XAU: clampN(cfg.metalsLeverage?.XAU, 1, 125, 50),
    XAG: clampN(cfg.metalsLeverage?.XAG, 1, 75, 25),
  };
  // v21.46.x: BTC/ETH 20x defaults (user spec); XAU/XAG stay in metalsLeverage.
  out.symbolLeverage = {
    BTC: clampN(cfg.symbolLeverage?.BTC, 1, 50, 20),
    ETH: clampN(cfg.symbolLeverage?.ETH, 1, 50, 20),
  };
  if (out.metalsOnly) out.desks = { india: false, crypto: true };
  // v21.35.7: fire EVERY floor+ signal (strips availability blockers);
  // safe default OFF. Quality gates + risk caps remain the enforcement layer.
  out.universalTradeAll = cfg.universalTradeAll === true;
  out.autoSyncSiteLive = cfg.autoSyncSiteLive !== false;
  out.liveEntryPaused = cfg.liveEntryPaused === true;
  out.feeAwareReversalExit = cfg.feeAwareReversalExit !== false;
  out.deepMonitorEnabled = cfg.deepMonitorEnabled !== false;
  // v21.26.1 PRO TRADER EXIT POLICY - default ON; explicit opt-out only.
  out.proExitPolicy = cfg.proExitPolicy !== false;
  out.closeAtTp1 = cfg.closeAtTp1 !== false;
  out.paperWalletLeverageSizing = cfg.paperWalletLeverageSizing !== false;
  // v21.31.0: pre-TP1 no-loss trail. Unknown values fail into the
  // documented default. v21.45.1: that default is ENFORCE (LIVE-SMALL
  // #1–#2 proof passed; v21.32.0 G10 shadow default is now the operator
  // opt-out, not the default).
  out.preTp1Trail = normalizeGuardMode(cfg.preTp1Trail, 'enforce');
  // v21.53.0 smart 2-layer SL trail — separate opt-in; unknown/off => off.
  out.smartSlTrail = normalizeGuardMode(cfg.smartSlTrail, 'off');
  out.smartSlPartialBook = cfg.smartSlPartialBook === true;
  // v21.28.0 [F1/F2 NEW FLAGS — SAFE DEFAULTS]:
  //   closedBarConfirm = false → shadow telemetry only (forming-bar signal
  //     still trades). true → auto/manual entry requires last closed bar par
  //     side+trigger stable.
  //   liveTp1Partial = false → LIVE TP1 par full position manage hoti hai
  //     (legacy). true → volatility-sized partial reduce (CoinDCX verify ke
  //     baad hi enable karna — [VERIFY-LIVE]).
  out.closedBarConfirm = cfg.closedBarConfirm === true;
  out.liveTp1Partial = cfg.liveTp1Partial === true;
  // v21.30.0: timing guard default enforce (this is the late-reversal fix).
  out.entryTimingGuard = normalizeGuardMode(cfg.entryTimingGuard, 'enforce');
  // v21.38.0 [PRE-ENTRY RECHECK + PARITY]
  out.preEntryRecheck = normalizeGuardMode(cfg.preEntryRecheck, 'enforce');
  out.preEntryMaxChaseRiskRatio = clampN(cfg.preEntryMaxChaseRiskRatio, 0.05, 0.75, 0.25);
  out.preEntryMaxAdverseRiskRatio = clampN(cfg.preEntryMaxAdverseRiskRatio, 0.05, 0.75, 0.20);
  out.preEntryMaxRowAgeMs = clampN(cfg.preEntryMaxRowAgeMs, 15_000, 900_000, 120_000);
  out.preEntryMaxQuoteAgeMs = clampN(
    process.env.MTF_PRE_ENTRY_MAX_QUOTE_AGE_MS || cfg.preEntryMaxQuoteAgeMs,
    1_000, 120_000, 5_000,
  );
  // v21.44.0 [ENTRY QUALITY CONSENSUS] — consensus is the safe middle:
  // one quality gate warns, two independent gates veto. `single` = legacy.
  out.entryQualityConsensus = normalizeQualityMode(cfg.entryQualityConsensus, 'consensus');
  out.entryQualityConsensusMin = clampN(
    process.env.ENTRY_QUALITY_CONSENSUS_MIN || cfg.entryQualityConsensusMin,
    1, 5, 2,
  );
  out.autoStrongOnly = cfg.autoStrongOnly !== false
    && String(process.env.MTF_AUTO_STRONG_ONLY || '').trim() !== '0';
  // v21.51.0 [LIQUID UNIVERSE + PAKKA FILTER] — explicit normalization so a
  // saved value actually reaches the runtime (the allowlist spread alone would
  // pass it through, but arrays/strings need shape validation: a typo'd list
  // must never brick the auto lane).
  out.liquidUniverseRestrict = cfg.liquidUniverseRestrict === true;
  {
    const list = Array.isArray(cfg.liquidUniverse)
      ? cfg.liquidUniverse
      : MTF_AUTO_DEFAULTS.liquidUniverse;
    const norm = list
      .map((x) => String(x || '').trim().toUpperCase())
      .filter((s) => /^[A-Z0-9]{2,12}$/.test(s));
    out.liquidUniverse = norm.length
      ? Array.from(new Set(norm)).slice(0, 40)
      : [...MTF_AUTO_DEFAULTS.liquidUniverse];
  }
  {
    const rawU = String(cfg.cryptoUniverseMode || '').trim().toUpperCase();
    if (rawU === 'CORE_4') {
      out.cryptoUniverseMode = 'CORE_4';
      out.liquidUniverseRestrict = true;
      out.liquidUniverse = [...CORE_4_UNIVERSE];
    } else if (rawU === 'ALL_CRYPTO') {
      out.cryptoUniverseMode = 'ALL_CRYPTO';
      out.liquidUniverseRestrict = false;
    } else {
      const isCore4Restrict = out.liquidUniverseRestrict === true
        && out.liquidUniverse.length > 0
        && out.liquidUniverse.length <= CORE_4_UNIVERSE.length
        && out.liquidUniverse.every(s => CORE_4_UNIVERSE.includes(s));
      out.cryptoUniverseMode = isCore4Restrict ? 'CORE_4' : 'ALL_CRYPTO';
    }
  }
  out.superSizingEnabled = cfg.superSizingEnabled === true;
  out.paperWalletAmountINR = (cfg.paperWalletAmountINR != null && Number(cfg.paperWalletAmountINR) > 0)
    ? clampN(cfg.paperWalletAmountINR, 500, 100_000_000, 10000)
    : null;
  out.mtfStrictFilter = cfg.mtfStrictFilter !== false;
  out.paperLiveParity = cfg.paperLiveParity !== false;
  // v21.44.2 [LEAN ENTRY LANE] — default ON; explicit opt-out only. Env
  // MTF_LEAN_ENTRY_LANE=0 restores the full legacy gate stack (the same
  // env-wins-over-config rollout convention as MTF_AUTO_STRONG_ONLY).
  const leanEnv = String(process.env.MTF_LEAN_ENTRY_LANE || '').trim().toLowerCase();
  out.leanEntryLane = leanEnv
    ? !['0', 'false', 'off', 'no', 'disabled'].includes(leanEnv)
    : cfg.leanEntryLane === true;
  // v21.29.0 [R3–R9] mode allowlist. Unknown/legacy values never silently
  // become enforce — each falls back to its documented default.
  out.reversalGuardV2 = normalizeGuardMode(cfg.reversalGuardV2, 'enforce');
  out.eventSessionFilter = normalizeGuardMode(cfg.eventSessionFilter, 'shadow');
  out.regimeFilter = normalizeGuardMode(cfg.regimeFilter, 'shadow');
  out.perpVeto = normalizeGuardMode(cfg.perpVeto, 'shadow');
  out.clusterGuard = normalizeGuardMode(cfg.clusterGuard, 'shadow');
  out.scoreCalibration = normalizeGuardMode(cfg.scoreCalibration, 'off');
  out.runnerAfterTp2 = normalizeGuardMode(cfg.runnerAfterTp2, 'off');
  out.stallExit = normalizeGuardMode(cfg.stallExit, 'off');
  // v21.46.x [ADVERSE-PROTECTIVE EXIT] — shadow baseline; runtime config enables 'enforce'.
  out.adverseProtectiveExit = normalizeGuardMode(cfg.adverseProtectiveExit, 'shadow');
  out.adverseProtectiveVelocityGear = cfg.adverseProtectiveVelocityGear !== false;
  // v21.46.x [FAST-EXIT TRIPWIRE] — shadow default (detect-only, no early close).
  out.fastExitLane = normalizeGuardMode(cfg.fastExitLane, 'shadow');
  // v21.46.x [PULLBACK-vs-REVERSAL DISCRIMINATOR] — ENFORCE default (the
  // protection is on; holding a pullback is strictly safer than cutting it).
  out.pullbackReversalGate = normalizeGuardMode(cfg.pullbackReversalGate, 'enforce');
  out.pullbackReversalMinScore = clampN(cfg.pullbackReversalMinScore, 50, 95, 65);
  // v21.35.4 [PRE-TRADE HIGHER-PROFIT GATES] — v21.36.3: ENFORCE default.
  // Explicit operator values (shadow/off/enforce) are always honored; an
  // unknown/legacy value now falls back to the enforce default (the live
  // recheck decision — see the defaults block note), not to observe-only.
  out.mcOddsGate = normalizeGuardMode(cfg.mcOddsGate, 'enforce');
  out.breakoutConfirmGate = normalizeGuardMode(cfg.breakoutConfirmGate, 'enforce');
  // v21.35.5 [LATE-WAVE GATE] — v21.36.3: enforce default (same note).
  out.lateWaveGate = normalizeGuardMode(cfg.lateWaveGate, 'enforce');
  // v21.44.3 [IMPROVEMENT B + D] — both new gates are SHADOW-default:
  // measure-only quality votes; env / config flip promotes to enforce.
  out.liquidityCascade = normalizeGuardMode(cfg.liquidityCascade, 'shadow');
  out.crossDeskCorr = normalizeGuardMode(cfg.crossDeskCorr, 'shadow');
  // v21.45.0 [IMPROVEMENT A + E] — OI smart-money + dissenter-veto, both
  // SHADOW-default quality votes (env / config flip promotes to enforce).
  out.oiSmartMoney = normalizeGuardMode(cfg.oiSmartMoney, 'shadow');
  out.dissenterVeto = normalizeGuardMode(cfg.dissenterVeto, 'shadow');
  // v21.37.0 [SIGNAL FIDELITY + LOSS-CHURN] — scope is a strict two-value
  // allowlist: unknown/legacy values fall back to `live`, so paper and the
  // site's manual lane can never be blocked by accident.
  out.signalFidelity = normalizeGuardMode(cfg.signalFidelity, 'enforce');
  out.fidelityGateEnforce = cfg.fidelityGateEnforce === true;
  out.signalFidelityScope = String(cfg.signalFidelityScope || 'live').trim().toLowerCase() === 'all' ? 'all' : 'live';
  out.lossChurnLock = normalizeGuardMode(cfg.lossChurnLock, 'enforce');
  out.lossChurnScope = String(cfg.lossChurnScope || 'live').trim().toLowerCase() === 'all' ? 'all' : 'live';
  out.timeStopSkipAfterT1 = cfg.timeStopSkipAfterT1 === true;
  // v21.37.0 [ENTRY SNIPER]: tick-triggered entry — default OFF.
  out.sniperMode = cfg.sniperMode === true;
  // A crossed RSI band would veto every entry; repair it to the documented
  // defaults instead of silently bricking the lane.
  if (!(out.signalFidelityRsiLongMin < out.signalFidelityRsiLongMax)) {
    out.signalFidelityRsiLongMin = MTF_AUTO_DEFAULTS.signalFidelityRsiLongMin;
    out.signalFidelityRsiLongMax = MTF_AUTO_DEFAULTS.signalFidelityRsiLongMax;
  }
  if (!(out.signalFidelityRsiShortMin < out.signalFidelityRsiShortMax)) {
    out.signalFidelityRsiShortMin = MTF_AUTO_DEFAULTS.signalFidelityRsiShortMin;
    out.signalFidelityRsiShortMax = MTF_AUTO_DEFAULTS.signalFidelityRsiShortMax;
  }
  out.eventSessionFilterSessions = cfg.eventSessionFilterSessions !== false;
  out.eventSessionUsOpenBlackout = cfg.eventSessionUsOpenBlackout === true;
  out.symbolAutoThrottle = cfg.symbolAutoThrottle === true;
  out.symbolThrottleWindow = clampN(cfg.symbolThrottleWindow, 3, 50, 8);
  out.symbolThrottleMinN = clampN(cfg.symbolThrottleMinN, 3, 30, 5);
  out.symbolThrottleMinPf = clampN(cfg.symbolThrottleMinPf, 0.1, 2.0, 0.7);
  out.adaptiveTp1Runner = cfg.adaptiveTp1Runner === true;
  out.pullbackLimitEntries = cfg.pullbackLimitEntries === true;
  out.regimeBlockChop = cfg.regimeBlockChop !== false;
  out.regimeBlockHighVol = cfg.regimeBlockHighVol === true;
  out.clusterGuardSameMarketOnly = cfg.clusterGuardSameMarketOnly !== false;
  // v21.23.8: UC FLIP-AND-REVERSE — default ON; config se OFF ho sakta hai
  // (ucFlipReverse:false → confirmed flip par sirf protective close, reverse
  // entry nahi — user ka explicit opt-out).
  out.ucFlipReverse = cfg.ucFlipReverse !== false;
  // v21.26.0 per-trade AI SUPER AGENT — default ON, explicit opt-out possible.
  out.superAgentEnabled = cfg.superAgentEnabled !== false;
  out.superAgentMinimalLossExit = cfg.superAgentMinimalLossExit !== false;
  // v21.29.0 [R2 RISK ARM] — typed acknowledgement is a one-way persisted
  // fact. It is accepted ONLY as the exact phrase; a half-typed/wrong phrase
  // is stored as NOT acknowledged (never silently normalised to true).
  const ackPhrase = String(cfg.riskCapsAckPhrase || '').trim();
  out.riskCapsAcknowledged = cfg.riskCapsAcknowledged === true
    && ackPhrase.toUpperCase() === RISK_ACK_PHRASE;
  out.riskCapsAckPhrase = out.riskCapsAcknowledged ? RISK_ACK_PHRASE : null;
  out.riskCapsAckAt = out.riskCapsAcknowledged && Number(cfg.riskCapsAckAt) > 0
    ? Number(cfg.riskCapsAckAt)
    : null;
  return out;
}

/**
 * v21.18.0 USER SPEC:
 *   • Wallet amount < ₹10,000 → 10x Leverage
 *   • Wallet amount ≥ ₹10,000 → 5x Leverage
 */
export function computeMtfWalletLeverage(walletINR, cfg = MTF_AUTO_DEFAULTS) {
  return walletLeverageForEquityINR(walletINR, {
    thresholdINR: 10000,
    belowLev: cfg?.belowTenKLeverage ?? 10,
    aboveLev: cfg?.aboveTenKLeverage ?? 5,
  });
}

// ============================================================
// v21.36.9 [METALS-ONLY XAU/XAG LANE]
// ------------------------------------------------------------
// User spec: "sirf XAU aur XAG ke live trades — XAU 50x, XAG 25x; PAKKA +
// trigger fired + score ≥75 ho jaye jab entry lagao."
//
// These helpers are pure so the exact gate is unit-testable and identical in
// the 60s sweep, the 15s deep tick, the 10s probe and the status route. The
// gate intentionally ignores the generic availability blockers
// (`ensembleSignalAvailable`, `aiGuard`, `autoEligible`, `autoBlockers`) — the
// user's contract is PAKKA direction + fired trigger + score floor. Safety
// vetoes that PAKKA itself encodes (trap / zone-wall / side conflict) and the
// anti-late trigger flags remain hard.
// ============================================================
export const METALS_ONLY_SYMBOLS = Object.freeze(['XAU', 'XAG']);

/** Normalize any XAU/XAG spelling (XAU, XAUUSDT, B-XAU_USDT) to the base. */
export function metalsSymbolOf(symbol, market = 'CRYPTO') {
  const raw = String(symbol || '').toUpperCase().trim().replace(/^B-/, '');
  const s = normalizeLinkSymbol(raw, market);
  return s === 'XAU' || s === 'XAG' ? s : null;
}

/** v21.46.x CORE-4 per-symbol leverage — the ONE resolver every session
 *  (live + paper, metals-only + mixed) uses: BTC/ETH from cfg.symbolLeverage
 *  (20x default), XAU/XAG from cfg.metalsLeverage (50/25). Null when the
 *  symbol has no override → caller keeps the wallet-tier leverage. */
export function symbolLeverageFor(cfg = MTF_AUTO_DEFAULTS, symbol = '') {
  const raw = String(symbol || '').toUpperCase().trim().replace(/^B-/, '');
  const s = normalizeLinkSymbol(raw, 'FUTURES');
  if (s === 'BTC') return clampN(cfg?.symbolLeverage?.BTC, 1, 50, 20);
  if (s === 'ETH') return clampN(cfg?.symbolLeverage?.ETH, 1, 50, 20);
  return metalsLeverageFor(cfg, raw); // XAU/XAG (or null for everything else)
}

/** Per-symbol leverage override (XAU 50 / XAG 25 by default). */
export function metalsLeverageFor(cfg = MTF_AUTO_DEFAULTS, symbol = '') {
  const sym = metalsSymbolOf(symbol);
  if (!sym) return null;
  const dflt = sym === 'XAU' ? 50 : 25;
  const hi = sym === 'XAU' ? 125 : 75;
  return clampN(cfg?.metalsLeverage?.[sym], 1, hi, dflt);
}

/**
 * Exact user gate: PAKKA + triggerFired + superScore ≥ minScore (80+).
 * PAKKA = directionVerified && no trap/zone-wall/side-conflict veto.
 * Returns reasons for the UI/lastTick near-miss line.
 */
export function metalsEntryGate(row, cfg = MTF_AUTO_DEFAULTS) {
  const score = Number(row?.superScore);
  // Operator-tunable floor: cfg.minScore (clamped to ACTION 65+ in CLAMPS).
  const minScore = Math.max(65, Number(cfg?.minScore) || 80);
  const side = String(row?.side || '').toUpperCase();
  const pakka = (side === 'LONG' || side === 'SHORT')
    && row?.directionVerified === true
    && row?.trapVeto !== true
    && row?.zoneWallVeto !== true
    && row?.boardSideConflict !== true;
  const reasons = [];
  if (!pakka) {
    reasons.push(`direction not PAKKA verified${row?.directionVerdict ? ` (${row.directionVerdict})` : ''}`);
  }
  if (row?.triggerFired !== true) reasons.push('trigger fire pending');
  if (!(score >= minScore)) reasons.push(`score ${Number.isFinite(score) ? score : '—'} < ${minScore}`);
  // Existing anti-late-entry doctrine: never enter after the wave completed.
  if (row?.trigger?.postPeakTrap) reasons.push('post-peak trap');
  if (row?.trigger?.overextended) reasons.push('trigger overextended');
  // v21.36.11 [DEFENCE-IN-DEPTH]: the board already folds reversalRisk /
  // opposingFlow into `directionVerified`, but a cached or reconstructed row
  // must never reach the exchange while its own trigger still flags an
  // opposing wave. The generic lane has always hard-blocked these hints.
  if (row?.trigger?.reversalRisk) reasons.push('trigger reversal risk');
  if (row?.trigger?.opposingFlow) reasons.push('trigger opposing flow');
  if (row?.context?.exhausted) reasons.push('context exhausted');
  if (row?.trendFollowConflict || (row?.trendFollow?.available && (side === 'LONG' || side === 'SHORT') && row.trendFollow.dir !== 0 && ((side === 'LONG' && row.trendFollow.dir === -1) || (side === 'SHORT' && row.trendFollow.dir === 1)))) {
    reasons.push(`real-time trend-follow opposite (${row?.trendFollow?.verdict || 'conflict'} vs ${side})`);
  }
  if (row?.trendFollow?.isChop) reasons.push('sideways chop (low ER/ADX)');
  if (row?.trendFollow?.counterAnchor || row?.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') reasons.push('anchor SuperTrend opposite (wait 5m+15m alignment)');
  if (row?.trendFollow?.entryTiming?.isLateOrExhausted) reasons.push(`late/exhausted trend (${row.trendFollow.entryTiming.exhaustionReasons?.[0] || 'reversal risk'})`);
  else if (row?.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') reasons.push('wait pullback retest');
  return {
    ok: reasons.length === 0,
    reasons,
    pakka,
    triggerFired: row?.triggerFired === true,
    score: Number.isFinite(score) ? score : null,
    minScore,
    side: side || null,
  };
}

/**
 * Metals-only candidate builder. Same contract shape as
 * `dualAutoCandidates` (autoPickBlockers) but scoped to XAU/XAG and driven by
 * the exact PAKKA+trigger+score gate. Open-symbol / cooldown / failed-live
 * backoff blockers are still enforced here (never bypassed).
 */
export function metalsAutoCandidates(rows, cfg = MTF_AUTO_DEFAULTS, ctx = {}) {
  const openSymbols = ctx.openSymbols instanceof Set ? ctx.openSymbols : new Set(ctx.openSymbols || []);
  const lastEntryAt = ctx.lastEntryAt || {};
  const failMap = ctx.failMap || {};
  const now = Number(ctx.now) || Date.now();
  const cooldownMs = clampN(cfg?.cooldownMin, 5, 720, 30) * 60_000;
  const out = [];
  const seen = new Set();
  for (const row of rows || []) {
    const sym = metalsSymbolOf(row?.symbol);
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    const reasons = [];
    if (!row?.ok) reasons.push('plan unavailable');
    reasons.push(...metalsEntryGate(row, cfg).reasons);
    if (openSymbols.has(sym)) reasons.push('already open');
    const last = Number(lastEntryAt[sym]) || 0;
    if (last && now - last < cooldownMs) {
      reasons.push(`cooldown (${Math.ceil((cooldownMs - (now - last)) / 60_000)}m left)`);
    }
    const f = failMap[sym];
    if (f) {
      const leftMs = _liveFailBackoffMs(f.count) - (now - Number(f.at || 0));
      if (leftMs > 0) reasons.push(`live-attempt backoff (${Math.ceil(leftMs / 60_000)}m left · #${f.count})`);
    }
    out.push({ ...row, autoPickBlockers: [...new Set(reasons)] });
  }
  out.sort((a, b) => (a.autoPickBlockers.length ? 1 : 0) - (b.autoPickBlockers.length ? 1 : 0)
    || (Number(b.superScore) || 0) - (Number(a.superScore) || 0));
  return out;
}

/**
 * v21.24.0 PHASE 0 — single source of truth for EFFECTIVE risk caps.
 * Sab entry paths (normal + UC flip-reverse) aur status isi se sizing karte
 * hain, taaki UI/config/audit me ek hi number dikhe.
 *
 *   riskPerTradePct 0  → pct cap OFF, legacy riskPerTradeINR budget
 *   maxRiskPerTradePct → hard ceiling (default 2%) jab pct cap active ho
 *   maxLeverage 0      → wallet-tier leverage as-is
 *   maxWalletDeployPct 0 → configured walletDeployPct as-is
 *   dailyLossPct 0     → daily loss stop OFF
 */
export function computeEffectiveRiskCaps(cfg = MTF_AUTO_DEFAULTS, walletINR = null) {
  const wallet = Number(walletINR) > 0
    ? Number(walletINR)
    : (Number(cfg?.walletAmountINR) > 0 ? Number(cfg.walletAmountINR) : 10000);
  const targetPct = clampN(cfg?.riskPerTradePct, 0, 2, 0);
  const hardPct = clampN(cfg?.maxRiskPerTradePct, 0.1, 2, 2);
  const activePct = targetPct > 0 ? Math.min(targetPct, hardPct) : 0;
  // Half-up paisa rounding: `(wallet * pct/100).toFixed(2)` can round DOWN on
  // binary-FP artefacts (₹1385 × 1.5% = 20.775 → "20.77"). Money caps must
  // never under-round, so multiply first and round at the paisa level.
  const riskCapINR = activePct > 0 ? Math.round(wallet * activePct) / 100 : null;
  const configuredRisk = clampN(cfg?.riskPerTradeINR, 100, 25000, 2000);
  const effectiveRiskINR = riskCapINR != null
    ? Math.min(configuredRisk, riskCapINR)
    : configuredRisk;

  const tierLeverage = computeMtfWalletLeverage(wallet, cfg);
  const levCap = clampN(cfg?.maxLeverage, 0, 20, 0);
  const effectiveLeverage = levCap > 0 ? Math.min(tierLeverage, levCap) : tierLeverage;

  const configuredDeploy = clampN(cfg?.walletDeployPct ?? 100, 5, 100, 100);
  const deployCap = clampN(cfg?.maxWalletDeployPct, 0, 100, 0);
  const effectiveWalletDeployPct = deployCap > 0
    ? Math.min(configuredDeploy, deployCap)
    : configuredDeploy;

  const dailyLossPct = clampN(cfg?.dailyLossPct, 0, 10, 0);
  const dailyLossCapINR = dailyLossPct > 0 ? Math.round(wallet * dailyLossPct) / 100 : null;
  // v21.55.0: fixed ₹ caps — wallet % se independent. Lane-specific value
  // (live*/paper*) set ho to wahi; warna shared daily* value dono lanes ko.
  const dailyProfitBookINR = clampN(cfg?.dailyProfitBookINR, 0, 10000000, 0) || null;
  const fixedDailyLossCapINR = clampN(cfg?.dailyLossCapINR, 0, 10000000, 0) || null;
  const laneFixed = (lane) => {
    const profit = lane === 'live'
      ? (clampN(cfg?.liveDailyProfitBookINR, 0, 10000000, 0) || dailyProfitBookINR)
      : (clampN(cfg?.paperDailyProfitBookINR, 0, 10000000, 0) || dailyProfitBookINR);
    const loss = lane === 'live'
      ? (clampN(cfg?.liveDailyLossCapINR, 0, 10000000, 0) || fixedDailyLossCapINR)
      : (clampN(cfg?.paperDailyLossCapINR, 0, 10000000, 0) || fixedDailyLossCapINR);
    return { profit: profit || null, loss: loss || null };
  };
  const laneFixedPaper = laneFixed('paper');
  const laneFixedLive = laneFixed('live');

  return {
    walletINR: +wallet.toFixed(2),
    riskPerTradePct: targetPct,
    maxRiskPerTradePct: hardPct,
    activeRiskPct: activePct,
    riskCapINR,
    riskPerTradeINR: configuredRisk,
    effectiveRiskINR: +effectiveRiskINR.toFixed(2),
    tierLeverage,
    maxLeverage: levCap,
    effectiveLeverage,
    walletDeployPctConfigured: configuredDeploy,
    maxWalletDeployPct: deployCap,
    effectiveWalletDeployPct,
    dailyLossPct,
    dailyLossCapINR,
    dailyProfitBookINR,
    fixedDailyLossCapINR,
    paperDailyProfitBookINR: laneFixedPaper.profit,
    paperDailyLossCapINR: laneFixedPaper.loss,
    liveDailyProfitBookINR: laneFixedLive.profit,
    liveDailyLossCapINR: laneFixedLive.loss,
  };
}

/** Convert a book row's realized pnl (native ccy) to ₹. USDT/USDC rows
 *  carry `fxUsed` (₹ per USDT at entry); INR rows are already ₹. */
export function bookPnlToINR(b) {
  if (b?.pnl == null || !Number.isFinite(Number(b.pnl))) return 0; // unknown pnl → no contribution
  const pnl = Number(b.pnl);
  const ccy = String(b?.ccy || '').toUpperCase();
  if (ccy === 'USDT' || ccy === 'USDC') {
    const fx = Number(b?.fxUsed) > 0 ? Number(b.fxUsed) : (Number(b?.fxRate) > 0 ? Number(b.fxRate) : null);
    return fx ? pnl * fx : null; // unknown fx → exclude, never fabricate ₹
  }
  return pnl;
}

/** v21.55.0: CLOSED rows ka ₹ realized P&L — session-aware, desk-day aware.
 *  PAPER ledger = non-LIVE rows; LIVE ledger = isLiveSessionEntry rows.
 *  Open rows kabhi count nahi hote (realized hi cap lagata hai — unrealized
 *  profit pe entry band karna premature hota, loss pe bhi sirf booked loss). */
function _dailyRealizedPnlINRForSession({ liveOnly = false, now = Date.now(), excludeRow = null } = {}) {
  let sum = 0;
  for (const b of _loadState().book || []) {
    if (String(b?.status || '').toUpperCase() !== 'CLOSED') continue;
    if (liveOnly && !isLiveSessionEntry(b)) continue;
    if (!liveOnly && isLiveSessionEntry(b)) continue;
    if (b.dayKey !== dayKeyFor(b.market, new Date(now))) continue;
    // v21.56+ [FLIP CLOSE-AWARE]: the just-closed protective-exit row is
    // excluded by identity when a flip-reverse asks "am I over the cap?"
    // — its loss is what justified the flip, not a fresh entry risk.
    if (excludeRow && excludeRow.paperId != null && b.paperId != null && String(b.paperId) === String(excludeRow.paperId)) continue;
    if (excludeRow && Number(excludeRow.openedAt) > 0 && String(b.symbol || '').toUpperCase() === String(excludeRow.symbol || '').toUpperCase() && Number(b.openedAt) === Number(excludeRow.openedAt)) continue;
    const inr = bookPnlToINR(b);
    if (inr == null) continue;
    sum += inr;
  }
  return Math.round(sum * 100) / 100;
}

/** v21.55.0: daily caps state for one lane. `caps` = computeEffectiveRiskCaps
 *  output (already lane-agnostic fixed values); lane picked by caller.
 *  Returns null when neither fixed ₹ cap nor % loss cap is set.
 *  `stopped` = profit target hit OR loss cap hit (either stops NEW entries). */
export function evaluateDailyCaps(cfg = loadMtfAutoConfig(), { liveOnly = false, now = Date.now(), excludeRow = null } = {}) {
  const wallet = liveOnly
    ? (Number(cfg?.walletAmountINR) > 0 ? Number(cfg.walletAmountINR) : 10000)
    : (Number(cfg?.paperWalletAmountINR) > 0 ? Number(cfg.paperWalletAmountINR) : (Number(cfg?.walletAmountINR) > 0 ? Number(cfg.walletAmountINR) : 10000));
  const caps = computeEffectiveRiskCaps(cfg, wallet);
  const profitTarget = liveOnly ? caps.liveDailyProfitBookINR : caps.paperDailyProfitBookINR;
  const fixedLossCap = liveOnly ? caps.liveDailyLossCapINR : caps.paperDailyLossCapINR;
  const pctLossCap = liveOnly ? caps.dailyLossCapINR : null; // % cap is a LIVE-wallet concept
  if (profitTarget == null && fixedLossCap == null && pctLossCap == null) return null;
  const realizedINR = _dailyRealizedPnlINRForSession({ liveOnly, now, excludeRow });
  const profitHit = profitTarget != null && realizedINR >= profitTarget;
  const fixedLossHit = fixedLossCap != null && realizedINR <= -fixedLossCap;
  const pctLossHit = pctLossCap != null && realizedINR <= -pctLossCap;
  const lossHit = fixedLossHit || pctLossHit;
  const stopped = profitHit || lossHit;
  return {
    liveOnly: !!liveOnly,
    dayKey: dayKeyFor('CRYPTO', new Date(now)),
    walletINR: wallet,
    realizedINR,
    profitTargetINR: profitTarget,
    fixedLossCapINR: fixedLossCap,
    pctLossCapINR: pctLossCap,
    profitHit,
    lossHit,
    fixedLossHit,
    pctLossHit,
    stopped,
    reason: profitHit
      ? `profit-book target hit (₹${realizedINR.toFixed(2)} >= ₹${profitTarget})`
      : lossHit
        ? `daily loss cap hit (₹${realizedINR.toFixed(2)} <= -₹${fixedLossHit ? fixedLossCap : pctLossCap})`
        : null,
  };
}

/** v21.36.8 [LIVE ENTRY QUALITY] — real-money entries must not sit inside
 *  the entry-time noise band. Two independent board facts are checked before
 *  ANY live order (paper is untouched):
 *
 *    • STOP FLOOR: |entry − SL| / entry must be ≥ 1.1 × entry ATR%. DOT/WLD
 *      (12 Nov) went live with 0.81× / 0.79× 15m ATR stops and were stopped
 *      out by a routine bounce before the signal could work.
 *    • MOMENTUM FADE: momentumStateOf(side,row) === FADING means the last
 *      closed trigger bar already moved against the trade (late/exhausted
 *      entry). Both losing entries carried FADING at entry time.
 *
 *  Fail-open on MISSING ATR (no data ≠ bad data) — momentum still gates.
 *  Exported pure for tests/audit. */
export const LIVE_ENTRY_MIN_SL_ATR_MULT = 1.1;

export function evaluateLiveEntryQuality(row, {
  entry, stopLoss, atrPct, atr: atrAbs = null, minSlAtrMult = LIVE_ENTRY_MIN_SL_ATR_MULT,
} = {}) {
  const e = Number(entry);
  const sl = Number(stopLoss);
  // v21.40.0 [ONE ATR]: prefer the measured absolute ATR (the same number
  // preEntryRecheck uses). The old path only read atrPct, so a row carrying
  // both `context.atr` and `context.atrPct` could be judged against two
  // different volatility reads in the same entry attempt.
  const measuredAbs = Number(atrAbs) > 0 ? Number(atrAbs) : null;
  const atr = measuredAbs != null && e > 0
    ? measuredAbs / e * 100
    : (Number(atrPct) > 0 ? Number(atrPct) : null);
  const slDistPct = e > 0 && sl > 0 ? Math.abs(e - sl) / e * 100 : null;
  const slAtrMult = slDistPct != null && atr != null && atr > 0
    ? slDistPct / atr
    : null;
  const floor = Number(minSlAtrMult) > 0 ? Number(minSlAtrMult) : LIVE_ENTRY_MIN_SL_ATR_MULT;
  const momentumState = momentumStateOf(row?.side, row);
  const reasons = [];
  if (slAtrMult != null && slAtrMult + 1e-9 < floor) {
    reasons.push(
      `stop ${slDistPct.toFixed(2)}% = ${slAtrMult.toFixed(2)}× ATR < ${floor}× floor (noise stop-out)`,
    );
  }
  if (momentumState === MOMENTUM.FADING) {
    reasons.push(`momentum FADING (1-bar already against ${String(row?.side || 'trade').toUpperCase()})`);
  }
  return {
    blocked: reasons.length > 0,
    reasons,
    momentumState,
    slDistPct: slDistPct != null ? +slDistPct.toFixed(3) : null,
    atrPct: atr,
    slAtrMult: slAtrMult != null ? +slAtrMult.toFixed(3) : null,
    minSlAtrMult: floor,
  };
}

/**
 * v21.29.0 [R2] — single read-only risk-arm telemetry bundle shared by the
 * status route and GET /api/ai/mtf-auto/risk-arm. The SAFE preset is returned
 * as a suggestion only; nothing here writes config.
 */
export function mtfAutoRiskArmState(cfg = loadMtfAutoConfig()) {
  const st = _loadState();
  const liveArm = evaluateLiveArmRisk(cfg);
  const consecutiveLoss = evaluateConsecutiveLossPause({
    closedRows: st.book,
    liveOnly: true,
    pauseAfter: cfg?.consecutiveLossPauseAfter,
    pauseMin: cfg?.consecutiveLossPauseMin,
  });
  // v21.39.0 [MANUAL LANE PARITY]: the live-only streak above is correct for
  // real-money arm state, but it reported streak 0 while the PAPER lane was
  // churning 5 losses in a row. Surface the paper-scoped streak separately so
  // the UI cannot claim "no pause" when manual paper entries are paused.
  const consecutiveLossPaper = cfg?.paperLiveParity === true
    ? evaluateConsecutiveLossPause({
      closedRows: st.book.filter(b => b && b.status !== 'OPEN'
        && String(b.executionMode || '').toUpperCase() !== 'LIVE'),
      liveOnly: false,
      pauseAfter: cfg?.consecutiveLossPauseAfter,
      pauseMin: cfg?.consecutiveLossPauseMin,
    })
    : null;
  return {
    liveArm,
    liveArmBlocked: !liveArm.ok,
    liveArmBlockers: liveArm.blockers,
    consecutiveLoss,
    consecutiveLossPaper,
    consecutiveLossPauseAfter: Number(cfg?.consecutiveLossPauseAfter) || 0,
    consecutiveLossPauseMin: Number(cfg?.consecutiveLossPauseMin) || 0,
    ackPhrase: RISK_ACK_PHRASE,
    presetOnly: true,
  };
}

/**
 * v21.39.0 [MANUAL BOARD LANE PARITY] — the 🧪 PAPER / ⚡ LIVE board buttons
 * are manual entries, but they only ran PRO + pre-entry + direction gates.
 * The auto lane's evidence-driven entry gates were never applied:
 *
 *   • PAKKA direction (v21.36.8)         → paper parity requires VERIFIED
 *   • ATR stop floor + FADING momentum   → the 0.77×ATR AVAX ticket the auto
 *                                          lane explicitly vetoed on 17 Nov
 *   • signal fidelity (CHOP/TRANSITION…) → v21.37.0 ledger's worst bucket
 *   • loss-churn lock                    → re-entry after a fresh non-profit
 *   • consecutive-loss pause             → PAPER closes count under parity
 *   • maxOpenPositions / maxConcurrent   → manual clicks cannot exceed the
 *                                          book cap the engine enforces
 *
 * One composer so routes.js never re-implements the sequence, and every
 * evaluator stays the SAME pure function the auto tick uses. `paperLiveParity`
 * (default ON) is the switch: false restores the old paper-exempt behaviour.
 * Never throws; missing data fails OPEN exactly like the auto lane.
 *
 * @returns {{ok:boolean, blocked:boolean, lane:string, blockers:string[],
 *            warnings:string[], telemetry:object, at:number}}
 */
export function evaluateManualEntryGates({
  row = null, side = null, market = 'CRYPTO', lane = 'PAPER',
  entry = null, stopLoss = null, atrPct = null,
  cfg = null, now = Date.now(),
  extraQualityVetoes = [],
} = {}) {
  const c = cfg || loadMtfAutoConfig();
  const isLiveLane = String(lane || 'PAPER').toUpperCase() === 'LIVE';
  const laneLbl = isLiveLane ? 'LIVE' : 'PAPER';
  const parity = c?.paperLiveParity === true;
  const sym = normalizeLinkSymbol(row?.symbol, market)
    || String(row?.symbol || '').toUpperCase()
    || '—';
  const sideNorm = normalizeSide(side || row?.side);
  const blockers = [];
  // v21.44.0 [ENTRY QUALITY CONSENSUS]: stop-floor / fading momentum and
  // fidelity are quality evidence — they vote. Direction, churn, loss pause
  // and book caps stay hard and are pushed straight to `blockers`.
  const qualityVetoes = [];
  const telemetry = {
    lane: laneLbl,
    parity,
    directionVerified: row?.directionVerified === true,
    entryQuality: null,
    fidelity: null,
    quality: null,
    churn: null,
    lossPause: null,
    caps: null,
  };

  // 1) PAKKA direction — parity extends the live lane's requirement to paper.
  if ((isLiveLane || parity) && row?.directionVerified !== true) {
    const verdict = row?.directionVerdict
      || `WAIT-${String(sideNorm || row?.side || '').toUpperCase()}`;
    blockers.push(`direction not PAKKA verified (${verdict})`);
  }
  if (row?.trendFollowConflict === true || (row?.trendFollow?.available && sideNorm && row.trendFollow.dir !== 0 && ((sideNorm === 'LONG' && row.trendFollow.dir === -1) || (sideNorm === 'SHORT' && row.trendFollow.dir === 1)))) {
    blockers.push(`real-time trend-follow opposite (${row?.trendFollow?.verdict || 'conflict'} vs ${sideNorm})`);
  }
  // PAPER: chop is a regime flag, not a hard veto (live keeps it hard).
  if (row?.trendFollow?.isChop === true && isLiveLane) {
    blockers.push('sideways chop regime (low ER/ADX) — wait for clean breakout');
  }
  if (row?.trendFollow?.counterAnchor === true || row?.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
    blockers.push('anchor SuperTrend opposite — wait for 5m+15m trend alignment');
  }
  if (row?.trendFollow?.entryTiming?.isLateOrExhausted === true) {
    blockers.push(`late/exhausted trend move blocked — ${row.trendFollow.entryTiming.exhaustionReasons?.[0] || 'reversal risk'}`);
  } else if (row?.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') {
    blockers.push(`extended from EMA21/VWAP — wait for pullback near ${row.trendFollow.entryTiming.idealZoneLow ?? 'EMA21'}`);
  }

  // 2) Entry quality — stop must clear the entry-time noise band and the
  //    trigger momentum must not already be FADING against the trade.
  if (isLiveLane || parity) {
    const q = evaluateLiveEntryQuality(row, {
      entry,
      stopLoss,
      atrPct,
      atr: measuredRowAtr({ ...row, entry, stopLoss }),
    });
    telemetry.entryQuality = q;
    const hardQ = q.reasons.filter(r => !isLiveQualityQualityBlocker(r));
    const softQ = q.reasons.filter(isLiveQualityQualityBlocker);
    if (hardQ.length > 0) blockers.push(`entry quality: ${hardQ.join(' | ')}`);
    if (softQ.length > 0) qualityVetoes.push({ filter: 'entryQuality', reason: softQ.join(' | ') });
  }

  // 3) Signal fidelity — identical scope rule as the auto lane.
  const fidMode = signalFidelityMode();
  const fidActiveForLane = parity || gateScopeApplies(c?.signalFidelityScope, isLiveLane);
  if (fidMode !== 'off' && fidActiveForLane) {
    try {
      const ctx = fidelityContextFor(row);
      const fid = evaluateSignalFidelity({
        row,
        side: sideNorm,
        mode: fidMode,
        familyFit: ctx.familyFit,
        hierarchicalMtf: ctx.hierarchicalMtf,
        cfg: c,
        meanRevEnabled: ctx.meanRevEnabled,
      });
      telemetry.fidelity = {
        filter: fid.filter, mode: fid.mode, wouldBlock: fid.wouldBlock,
        reasons: fid.reasons, regime: fid.regime, rsi: fid.rsi, adx: fid.adx,
        softPoints: fid.softPoints, availableSoft: fid.availableSoft,
      };
      // shadow = telemetry only; enforce = quality vote (consensus below).
      if (fid.wouldBlock && fidMode !== 'shadow') {
        qualityVetoes.push({
          filter: fid.filter || 'signalFidelity',
          reason: fid.reasons.join(' | ') || 'fidelity-veto',
        });
      }
    } catch { /* fail-open: a crashed evaluator must not fabricate a veto */ }
  }

  // 4) Loss-churn lock. LIVE keeps the operator's manual-close exemption;
  //    the PAPER lane must see its own manual closes — that is precisely the
  //    churn signature the 17 Nov sequence produced (BNB → BTC → DOGE re-entries).
  const churnMode = lossChurnLockMode();
  const churnActiveForLane = parity || gateScopeApplies(c?.lossChurnScope, isLiveLane);
  if (churnMode !== 'off' && churnActiveForLane) {
    try {
      const churnCfg = isLiveLane ? c : { ...c, lossChurnIgnoreManual: false };
      const churn = evaluateLossChurnLock({
        symbol: sym,
        side: sideNorm,
        closedRows: _loadState().book,
        now,
        mode: churnMode,
        cfg: churnCfg,
        flipConfirmed: false,
      });
      telemetry.churn = {
        filter: churn.filter, mode: churn.mode, wouldLock: churn.wouldLock,
        reason: churn.reason, lossStreak: churn.lossStreak,
        lastLossSide: churn.lastLossSide, lastCloseReason: churn.lastCloseReason,
      };
      if (churn.wouldLock && churnMode !== 'shadow') {
        blockers.push(`loss-churn lock: ${churn.reason || 'recent non-profit close on this side'}`);
      }
    } catch { /* fail-open */ }
  }

  // 5) Consecutive-loss pause — LIVE stays live-only; PAPER parity counts
  //    PAPER closes (the old liveOnly:true meant 5 paper losses never paused).
  if (isLiveLane || parity) {
    try {
      const closed = _loadState().book.filter(b => b && b.status !== 'OPEN');
      const closedRows = isLiveLane
        ? closed
        : closed.filter(b => String(b.executionMode || '').toUpperCase() !== 'LIVE');
      const pause = evaluateConsecutiveLossPause({
        closedRows,
        liveOnly: isLiveLane,
        pauseAfter: c?.consecutiveLossPauseAfter,
        pauseMin: c?.consecutiveLossPauseMin,
        now,
      });
      telemetry.lossPause = pause;
      if (pause.blocked) blockers.push(pause.reason);
    } catch { /* fail-open */ }
  }

  // 0) v21.55.0 DAILY PROFIT-BOOK / LOSS-CAP — manual clicks bhi nayi entry
  //    hain: fixed ₹ target ya loss cap hit ho to manual PAPER/LIVE dono
  //    band. (Auto tick ke 1a gate jaisa hi, lane = click ki lane.)
  {
    const cap = evaluateDailyCaps(c, { liveOnly: isLiveLane, now });
    if (cap?.stopped) {
      blockers.push(`daily ${laneLbl} stop: ${cap.reason} — no new entries today (${cap.dayKey})`);
    }
  }

  // 6) Concurrency cap — manual PAPER clicks respect the same book cap the
  //    auto tick uses (maxConcurrentTrades in multi-trade, else maxOpenPositions).
  //    LIVE keeps its stricter 1-session-1-trade lock in routes.js.
  if (!isLiveLane) {
    const multiTrade = c?.multiTradeMode === true;
    const cap = Math.max(1, Number(
      multiTrade ? c?.maxConcurrentTrades : c?.maxOpenPositions,
    ) || (multiTrade ? 3 : 1));
    const openPaper = _openLinked().filter(b => !isLiveSessionEntry(b));
    telemetry.caps = { open: openPaper.length, cap, multiTrade };
    if (openPaper.length >= cap) {
      blockers.push(`max open PAPER positions ${openPaper.length}/${cap} — close an open trade first`);
    }
  }

  // v21.44.0 [ONE QUALITY DECISION] — the same vote as the auto tick, now
  // including any quality evidence carried from the fresh-quote pre-entry
  // gate. One gate warns; two distinct gates (or a forced extreme ratio) block.
  const qPolicy = resolveQualityPolicy(c);
  const quality = combineQualityVerdicts(
    [...(Array.isArray(extraQualityVetoes) ? extraQualityVetoes : []), ...qualityVetoes],
    { mode: qPolicy.mode, minVetoes: qPolicy.minVetoes },
  );
  telemetry.quality = quality;
  if (quality.blocked) {
    blockers.push(`entry quality consensus (${quality.count}/${quality.minVetoes}${quality.forced ? ' forced' : ''}) — ${quality.summary}`);
  }

  const ok = blockers.length === 0;
  _logEvent(
    'manual-entry-gate',
    `${sym}: ${laneLbl} ${ok ? 'parity gates passed' : `blocked — ${blockers.join(' | ')}`}${quality.count > 0 ? ` · quality ${quality.count}/${quality.minVetoes}${quality.blocked ? ' BLOCK' : ' pass'} — ${quality.summary}` : ''}`,
  );
  return { ok, blocked: !ok, lane: laneLbl, blockers, warnings: quality.warnings, telemetry, quality, at: now };
}

/** Resolved MTF scan-ledger rows for score calibration (hydrates persisted
 *  ledger lazily so telemetry/gates don't depend on a board build having run). */
function _mtfCalibrationLedgerRows() {
  try {
    ensureMtfLedgerHydrated();
    return getMtfLedgerSnapshot().rows || [];
  } catch { return []; }
}

/**
 * Closed-paper lookup for book reconciliation. Prefers the engine's full-history
 * lookup (`getPaperTradeById`) so a trade opened on a previous UTC/IST day and
 * closed today is found with its real closeReason/realizedPnl; falls back to
 * the legacy summary.closedToday list for older/fake paper injectors.
 */
function _findClosedPaperTrade(paper, summary, paperId) {
  if (paperId == null) return null;
  if (typeof paper?.getPaperTradeById === 'function') {
    try {
      const hit = paper.getPaperTradeById(paperId);
      if (hit) return hit;
    } catch { /* fall through to summary */ }
  }
  const want = String(paperId);
  return (Array.isArray(summary?.closedToday) ? summary.closedToday : [])
    .find(t => String(t?.id) === want) || null;
}

/**
 * v21.29.0 [R10/R11] — read-only guard telemetry shared by status + the
 * deep-monitor payload. This is the UI's single source for:
 *   • which guards are off/shadow/enforce
 *   • shadow would-block evidence + acceptance gates
 *   • per-bucket score calibration from settled book rows + resolved MTF ledger
 * Nothing here writes config or blocks anything.
 */
export function mtfAutoGuardTelemetry(cfg = loadMtfAutoConfig()) {
  const st = _loadState();
  const ledgerRows = _mtfCalibrationLedgerRows();
  const calibration = buildScoreCalibration(
    [...(Array.isArray(st.book) ? st.book : []), ...ledgerRows],
    { minN: cfg?.calibrationMinN, source: 'book+resolved-mtf-ledger' },
  );
  const harness = shadowHarnessView(st.shadowStats || {});
  return {
    ok: true,
    modes: {
      reversalGuardV2: reversalGuardV2Mode(),
      eventSessionFilter: eventSessionFilterMode(),
      regimeFilter: regimeFilterMode(),
      perpVeto: perpVetoMode(),
      clusterGuard: clusterGuardMode(),
      scoreCalibration: scoreCalibrationMode(),
      runnerAfterTp2: runnerAfterTp2Mode(),
      stallExit: stallExitMode(),
      entryTimingGuard: entryTimingGuardMode(),
      preTp1Trail: preTp1TrailMode(),
      smartSlTrail: smartSlTrailMode(),
      exitPolicyV3: exitPolicyV3Mode(),
      tp1ConfirmFallback: tp1ConfirmFallbackMode(),
      // v21.35.4 — pre-trade higher-profit gates (commit-time entry-quality filters).
      mcOddsGate: mcOddsGateMode(),
      breakoutConfirmGate: breakoutConfirmGateMode(),
      lateWaveGate: lateWaveGateMode(),
      // v21.44.3 [IMPROVEMENT B + D] — shadow-default quality votes.
      liquidityCascade: liquidityCascadeMode(),
      crossDeskCorr: crossDeskCorrMode(),
      // v21.45.0 [IMPROVEMENT A + E] — OI smart-money + dissenter veto.
      oiSmartMoney: oiSmartMoneyLaneMode(),
      dissenterVeto: dissenterVetoMode(),
      // v21.37.0 — evidence-driven pre-entry fidelity + loss-churn locks.
      signalFidelity: signalFidelityMode(),
      lossChurnLock: lossChurnLockMode(),
      // v21.38.0 — fresh-quote thesis revalidation + paper/live parity.
      preEntryRecheck: preEntryRecheckMode(),
      // v21.44.0 — safety hard, quality 2-of-N consensus.
      entryQualityConsensus: entryQualityConsensusMode(),
    },
    scopes: {
      signalFidelity: String(cfg?.signalFidelityScope || 'live').toLowerCase() === 'all' || cfg?.paperLiveParity === true ? 'all' : 'live',
      lossChurnLock: String(cfg?.lossChurnScope || 'live').toLowerCase() === 'all' || cfg?.paperLiveParity === true ? 'all' : 'live',
      preEntryRecheck: 'all',
    },
    paperLiveParity: cfg?.paperLiveParity === true,
    thresholds: {
      clusterGuardMax: Number(cfg?.clusterGuardMax) || 2,
      calibrationMinN: Number(cfg?.calibrationMinN) || 30,
      calibrationMinWinProb: Number(cfg?.calibrationMinWinProb) || 55,
      runnerTrailR: Number(cfg?.runnerTrailR) || 0.75,
      runnerQtyPct: Number(cfg?.runnerQtyPct) || 25,
      stallExitMin: Number(cfg?.stallExitMin) || 45,
      stallExitMinPeakR: Number(cfg?.stallExitMinPeakR) || 0.25,
      // v21.35.4 — gate tuning knobs (clamped in _sanitizeCfg).
      mcOddsMinEvR: Number(cfg?.mcOddsMinEvR) > 0 ? Number(cfg.mcOddsMinEvR) : 0.1,
      mcOddsMaxPStopPct: Number(cfg?.mcOddsMaxPStopPct) > 0 ? Number(cfg.mcOddsMaxPStopPct) : 55,
      mcOddsScenarios: Number(cfg?.mcOddsScenarios) >= 200 ? Number(cfg.mcOddsScenarios) : 4000,
      breakoutFreshMin: Number(cfg?.breakoutFreshMin) >= 5 ? Number(cfg.breakoutFreshMin) : 60,
      // v21.35.5 — late-wave / exhaustion gate knobs (clamped in _sanitizeCfg).
      lateWaveMaxProgressPct: Number(cfg?.lateWaveMaxProgressPct) >= 40 ? Number(cfg.lateWaveMaxProgressPct) : 85,
      lateWaveMinT1RemainR: Number(cfg?.lateWaveMinT1RemainR) > 0 ? Number(cfg.lateWaveMinT1RemainR) : 0.5,
      // v21.37.0 — fidelity + churn knobs (clamped in _sanitizeCfg).
      signalFidelityMinSoft: Number.isFinite(Number(cfg?.signalFidelityMinSoft)) ? Number(cfg.signalFidelityMinSoft) : 1,
      signalFidelityAdxFloor: Number.isFinite(Number(cfg?.signalFidelityAdxFloor)) ? Number(cfg.signalFidelityAdxFloor) : 20,
      signalFidelityRsiLongMin: Number.isFinite(Number(cfg?.signalFidelityRsiLongMin)) ? Number(cfg.signalFidelityRsiLongMin) : 55,
      signalFidelityRsiLongMax: Number.isFinite(Number(cfg?.signalFidelityRsiLongMax)) ? Number(cfg.signalFidelityRsiLongMax) : 75,
      signalFidelityRsiShortMin: Number.isFinite(Number(cfg?.signalFidelityRsiShortMin)) ? Number(cfg.signalFidelityRsiShortMin) : 25,
      signalFidelityRsiShortMax: Number.isFinite(Number(cfg?.signalFidelityRsiShortMax)) ? Number(cfg.signalFidelityRsiShortMax) : 45,
      lossChurnCooldownMin: Number.isFinite(Number(cfg?.lossChurnCooldownMin)) ? Number(cfg.lossChurnCooldownMin) : 20,
      lossChurnWindowMin: Number.isFinite(Number(cfg?.lossChurnWindowMin)) ? Number(cfg.lossChurnWindowMin) : 120,
      lossChurnStreak: Number.isFinite(Number(cfg?.lossChurnStreak)) ? Number(cfg.lossChurnStreak) : 2,
      lossChurnStreakLockMin: Number.isFinite(Number(cfg?.lossChurnStreakLockMin)) ? Number(cfg.lossChurnStreakLockMin) : 60,
      // v21.38.0 — pre-entry recheck knobs (pure gate in preEntryGate.js).
      preEntryMaxChaseRiskRatio: Number(cfg?.preEntryMaxChaseRiskRatio) > 0 ? Number(cfg.preEntryMaxChaseRiskRatio) : 0.25,
      preEntryMaxAdverseRiskRatio: Number(cfg?.preEntryMaxAdverseRiskRatio) > 0 ? Number(cfg.preEntryMaxAdverseRiskRatio) : 0.20,
      // v21.44.0 — independent quality gates required to block.
      entryQualityConsensusMin: entryQualityConsensusMin(),
      preEntryMaxRowAgeMs: Number(cfg?.preEntryMaxRowAgeMs) > 0 ? Number(cfg.preEntryMaxRowAgeMs) : 120_000,
      preEntryMaxQuoteAgeMs: Number(cfg?.preEntryMaxQuoteAgeMs) > 0 ? Number(cfg.preEntryMaxQuoteAgeMs) : 5_000,
      autoStrongOnly: autoStrongOnlyEnabled(cfg),
      // v21.44.2 [LEAN ENTRY LANE] — the effective lane the tick actually used:
      // which quality gates are measure-only + the widened floor the pool
      // admits. Never silent: a lean lane reports leanFloor 75 + shadow modes
      // even when the persisted per-gate config still says `enforce`.
      leanEntryLane: resolveLeanLaneModes(cfg),
    },
    calibration,
    calibrationCoverage: {
      bookRows: Array.isArray(st.book) ? st.book.length : 0,
      ledgerRows: ledgerRows.length,
      ledgerResolved: ledgerRows.filter(r => r?.resolved === true).length,
      validation: calibration?.validation || null,
    },
    shadowHarness: harness,
    note: 'Shadow modes never block/close. Enforce requires the R11 gates + manual review (paper first).',
  };
}

/**
 * v21.22.0 USER SPEC #1:
 * "MTF Dual-Timeframe Signal Board se Jab Auto Trade lagta hai tho Coindcx ka Wallet
 *  Fetch hotye hi 100% wallet amount Trade me Lagna chahiye as per Wallet amount and Leverage ke sath."
 *
 * Calculates the exact 100% wallet deployment (INR & USDT), leveraged buying power,
 * and the exchange-safe initial margin so CoinDCX's total lock (initial + safety + fee)
 * utilizes 100% of the fetched wallet without triggering `[400] Insufficient funds`.
 */
export function computeWallet95Deployment({
  walletINR = 10000,
  freeUsdt = null,
  leverage = null,
  fxRate = 106,
  safetyPct = 2.0,
  deployPct = null,
  cfg = MTF_AUTO_DEFAULTS,
} = {}) {
  const fx = clampN(fxRate, 40, 150, 106);
  const wINR = Number(walletINR) > 0
    ? Number(walletINR)
    : (Number(freeUsdt) > 0 ? Number(freeUsdt) * fx : (Number(cfg?.walletAmountINR) || 10000));
  const wUSDT = Number(freeUsdt) > 0 ? Number(freeUsdt) : +(wINR / fx).toFixed(4);
  const pct = clampN(deployPct ?? cfg?.walletDeployPct ?? 100, 5, 100, 100);
  const lev = Number(leverage) > 0 ? Number(leverage) : computeMtfWalletLeverage(wINR, cfg);
  const deployedWalletINR = +(wINR * (pct / 100)).toFixed(2);
  const deployedWalletUSDT = +(wUSDT * (pct / 100)).toFixed(4);
  const buyingPowerINR = +(deployedWalletINR * lev).toFixed(2);
  const buyingPowerUSDT = +(deployedWalletUSDT * lev).toFixed(4);

  // CoinDCX locks `(1/lev + safetyPct/100 + 2*takerFee) * notional` from the futures wallet.
  // `deployedWalletINR` & `deployedWalletUSDT` represent 100% wallet deployment (executed by `executeMtfDualLiveOrder`),
  // while `exchangeSafeInitialMarginUSDT` keeps a conservative initial-margin floor (`<= 72%` of wallet).
  const totalRatePerNotional = (1 / lev) + (Math.max(0, Number(safetyPct) || 2.0) / 100) + 0.003;
  const maxSafeNotionalUSDT = (deployedWalletUSDT * 0.992) / totalRatePerNotional;
  const exchangeSafeInitialMarginUSDT = +Math.min(wUSDT * 0.72, maxSafeNotionalUSDT / lev).toFixed(4);
  const exchangeSafeInitialMarginINR = +(exchangeSafeInitialMarginUSDT * fx).toFixed(2);

  return {
    walletDeployPct: pct,
    walletTotalINR: +wINR.toFixed(2),
    walletTotalUSDT: +wUSDT.toFixed(4),
    deployedWalletINR,
    deployedWalletUSDT,
    leverage: lev,
    buyingPowerINR,
    buyingPowerUSDT,
    exchangeSafeInitialMarginUSDT,
    exchangeSafeInitialMarginINR,
    fxRate: fx,
  };
}
export const computeWallet100Deployment = computeWallet95Deployment;

/**
 * Virtual Paper Wallet accounting for MTF Auto Paper (CoinDCX Crypto/Metals).
 * Tracks user-configured manual paper capital minus margin locked by open
 * virtual paper positions so Auto Paper only deploys within available virtual funds.
 */
export function getVirtualPaperWalletSnapshot(cfg = MTF_AUTO_DEFAULTS, stateArg = null) {
  const st = stateArg || _loadState();
  const customConfigured = cfg?.paperWalletAmountINR != null && Number(cfg.paperWalletAmountINR) > 0;
  const configuredINR = customConfigured
    ? Number(cfg.paperWalletAmountINR)
    : (Number(cfg?.walletAmountINR) > 0 ? Number(cfg.walletAmountINR) : 10000);
  const openPaperCrypto = (st?.book || []).filter(b =>
    b && b.status === 'OPEN'
    && String(b.executionMode || '').toUpperCase() !== 'LIVE'
    && String(b.market || '').toUpperCase() !== 'INDIA'
  );
  let lockedMarginINR = 0;
  for (const b of openPaperCrypto) {
    const dep = Number(b.deployedWalletINR);
    if (Number.isFinite(dep) && dep > 0) {
      lockedMarginINR += dep;
    } else {
      const m = Number(b.marginINR);
      if (Number.isFinite(m) && m > 0) lockedMarginINR += m;
    }
  }
  lockedMarginINR = +lockedMarginINR.toFixed(2);
  const availableINR = Math.max(0, +(configuredINR - lockedMarginINR).toFixed(2));
  const fx = clampN(cfg?.inrPerUsdt, 40, 150, 106);
  return {
    customConfigured,
    configuredINR: +configuredINR.toFixed(2),
    lockedMarginINR,
    availableINR,
    availableUSDT: +(availableINR / fx).toFixed(4),
    openCount: openPaperCrypto.length,
    fxRate: fx,
  };
}

/**
 * v21.22.0 USER SPEC #3 & #4:
 * Dedicated Realtime Active-Trade Deep Monitor + Dynamic Multi-Stage SL Trailing +
 * Bullish/Bearish Reversal Profit-Booking Superintelligence.
 *
 * v21.23.7 VOLATILITY-ADAPTIVE SUPER SMART UPGRADE (user: "trade volatile me
 * sl trail ko improvement karo — TP1/TP2 tak reach nahi ho raha, bahut kam
 * profit book karke trade exit ho raha hai"): har stage threshold, chandelier
 * width, giveback tolerance, reversal-hint lock aur TP1 partial pct ab
 * LIVE ATR% volatility class (LOW/NORMAL/HIGH/EXTREME) + momentum state
 * (SURGING widens / FADING tightens) se derive hote hain — volTrail.js.
 *   • LOW (ATR<0.8%)     → v21.23.6-identical ya TIGHTER (no regression)
 *   • NORMAL (0.8–1.8%)   → standard (default jab ATR data nahi)
 *   • HIGH (1.8–3.5%)     → WIDE — noise-level pullbacks trail trigger nahi karte
 *   • EXTREME (≥3.5%)     → ULTRA-WIDE — max room, TP1 partial bhi 35% (bada runner)
 * Vol source: boardRow.context.atrPct (LIVE) → trade.atrPct (open-stamp)
 *   → trade.volClass (15s-tick stamp) → NORMAL.
 *
 * Monitors any active auto-trade from Entry until TP1 or TP2 hits:
 *   • Stage 0: Initial Guard (SL at initial stopLoss)
 *   • Stage 1 Early (profile.stage1EarlyR): Ultra-Fast Micro-Shield — SL −0.65R
 *   • Stage 1 (profile.stage1R): Risk Halved — SL −0.45R / fee-cover pe BE shield
 *   • Stage 2 (profile.stage2R): Fee-Free Breakeven Lock (ZERO LOSS)
 *   • Stage 3 (profile.stage3R): Pre-TP1 Profit Ratchet (peak − stage3GivebackR)
 *   • Stage 4 (>= +1.00R / TP1 Hit): TP1 partial (profile.tp1ClosePct) Booked +
 *     Runner SL trailed to +0.65R floor (peak − stage4GivebackR ratchet) → TP2
 *   • Stage 5 (>= +1.40R -> TP2): Runner SL = TP1 floor + profile.stage5ChandelierR
 *     chandelier until TP2 (2.0R) full exit
 *   • Reversal Guard v21.23.6: book ONLY on a CONFIRMED flip (board side actually
 *     flipped + trigger fired / superScore >= 65) or a DEEP giveback
 *     (>=profile.givebackRatioPct% of peak AND >= profile.givebackAbsFloorR absolute).
 *     Risk hints (reversalRisk / context.exhausted / opposingFlow) ab SIRF SL
 *     profit-lock tighten karte hain (peak − profile.hintGivebackR), book NAHI.
 */

// v21.23.10 [BOARD-ROTATION CACHE]: live boards har 6-15s re-rank hoti hain
// (top-6 trim) — ek OPEN trade ka symbol mid-trade top-6 se BAHAR chala
// jaye to boardRow null ho jata tha → UC-flip / reversal detection SILENT
// dead (trade poora −1R ride karta tha — exact wahi scenario jiske liye
// flip banaya gaya tha). Last-seen row ka halka snapshot (120s TTL, memory
// only — persisted book me nahi jata) detection zinda rakhta hai.
const _lastBoardRowSeenMap = new Map();
// v21.33.0 [F-g]: bounded entry-dedup store (market:SYMBOL:SIDE:barTime).
// Purane keys FIFO-drop hote hain — 4096 entries ~ 2 hafte @ 300 signals/day.
const _entryDedupStore = (() => {
  const s = new Set();
  s._ordered = [];
  const origAdd = s.add.bind(s);
  s.add = (k) => { s._ordered.push(k); origAdd(k); return s; };
  return s;
})();
const BOARD_ROW_SNAPSHOT_TTL_MS = 120_000;
// v21.56+ [APX VELOCITY GEAR — SWEEP LANE]: record one fresh quote per open
// position per sweep tick, then test whether the last 60s moved against
// the trade's side with the same hard/soft+consecutive shape the super-agent
// uses on its 12s window (hard 0.35% outright, or 0.18% + ≥3 consecutive
// adverse steps over ≥30s). The gear only RELAXES the APX cut line one
// notch (−0.20R → velocityThresholdR) — never a standalone exit, and only
// when cfg.adverseProtectiveVelocityGear !== false.
function _recordSweepVelocitySample(market, symbol, price, now) {
  if (!(Number(price) > 0) || !Number.isFinite(Number(now))) return;
  const key = `${String(market || '').toUpperCase()}|${String(symbol || '').toUpperCase()}`;
  const arr = _sweepPriceHistory.get(key) || [];
  arr.push({ at: Number(now), price: Number(price) });
  while (arr.length > SWEEP_VELOCITY_MAX_SAMPLES) arr.shift();
  while (arr.length > 2 && now - arr[0].at > SWEEP_VELOCITY_WINDOW_MS) arr.shift();
  _sweepPriceHistory.set(key, arr);
  if (_sweepPriceHistory.size > 64) {
    const firstKey = _sweepPriceHistory.keys().next().value;
    if (firstKey !== undefined) _sweepPriceHistory.delete(firstKey);
  }
}
function _sweepVelocityAdverse(market, symbol, side, now) {
  const arr = _sweepPriceHistory.get(`${String(market || '').toUpperCase()}|${String(symbol || '').toUpperCase()}`);
  if (!arr || arr.length < 3) return false;
  const recent = arr.filter(s => now - s.at <= SWEEP_VELOCITY_WINDOW_MS);
  if (recent.length < 3) return false;
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!(first.price > 0)) return false;
  const spanMs = last.at - first.at;
  if (spanMs < SWEEP_VELOCITY_MIN_SPAN_MS) return false;
  const isLong = String(side || '').toUpperCase() === 'LONG';
  const movePct = isLong
    ? (first.price - last.price) / first.price
    : (last.price - first.price) / first.price;
  if (!(movePct > 0)) return false;
  if (movePct >= SWEEP_VELOCITY_HARD_MOVE_PCT) return true;
  if (movePct < SWEEP_VELOCITY_MIN_MOVE_PCT) return false;
  let consecutive = 0;
  for (let i = recent.length - 1; i > 0; i--) {
    const adverseStep = isLong ? recent[i].price < recent[i - 1].price : recent[i].price > recent[i - 1].price;
    if (!adverseStep) break;
    consecutive++;
  }
  return consecutive >= SWEEP_VELOCITY_CONSECUTIVE;
}
// v21.26.0 AI SUPER AGENT runtime (memory only — never persisted):
//   • exit locks stop the 15s/60s deep-monitor sweep from double-closing a
//     position while the tick agent is already mid-close;
//   • per-trade throttle book keeps disk writes / exchange calls bounded even
//     when a Binance WS symbol ticks 20×/second.
const _superAgentExitLocks = new Set();
const _superAgentRuntime = new Map();
let _superAgentLastPersistAt = 0;
// v21.56+ [APX VELOCITY GEAR — SWEEP LANE]: per-symbol price history for the
// 15s sweep's velocity confirmation (the super-agent's 12s rolling window
// does not exist on this lane — each sweep tick only sees ONE fresh quote).
// Bounded: newest sample per (market|symbol), FIFO-pruned to the window.
// Memory only — never persisted, reset with the module state on restart.
const _sweepPriceHistory = new Map(); // `${market}|${symbol}` → [{ at, price }]
const SWEEP_VELOCITY_WINDOW_MS = 60_000; // 15s sweep ⇒ ~4 samples per window
const SWEEP_VELOCITY_MIN_SPAN_MS = 30_000; // need ≥2 intervals of evidence
const SWEEP_VELOCITY_MIN_MOVE_PCT = 0.0018; // 0.18% adverse (matches super-agent)
const SWEEP_VELOCITY_HARD_MOVE_PCT = 0.0035; // 0.35% adverse = confirmed outright
const SWEEP_VELOCITY_CONSECUTIVE = 3; // ≥3 consecutive adverse steps
const SWEEP_VELOCITY_MAX_SAMPLES = 8;
function _rememberBoardRow(symbol, row, now) {
  const key = String(symbol || '').toUpperCase();
  if (!key || !row) return;
  _lastBoardRowSeenMap.set(key, {
    at: now,
    side: String(row.side || '').toUpperCase(),
    triggerFired: Boolean(row.triggerFired),
    superScore: Number(row.superScore) || 0,
    triggerDir: Number(row.triggerDir) || 0,
    contextDir: Number(row.context?.dir) || 0,
    atrPct: Number(row.context?.atrPct) > 0 ? Number(row.context.atrPct) : null,
    directionVerified: row.directionVerified === true,
    ensembleSignalAvailable: row.ensembleSignalAvailable !== false,
    autoEligible: row.autoEligible === true,
    // v21.26.0 AI SUPER AGENT: reverse-entry readiness ab tick handler ke paas
    // bhi chahiye (15s board rebuild ka wait nahi). Same fields jo
    // _tryOpenUcFlipReverse ka reverseReady gate padhta hai.
    trapVeto: row.trapVeto === true,
    zoneWallVeto: row.zoneWallVeto === true,
    counterTrend: row.counterTrend === true,
    counterHtf: row.counterHtf === true,
    reversalRisk: row.reversalRisk === true,
    opposingFlow: row.trigger?.opposingFlow === true,
    exhausted: row.context?.exhausted === true,
    tier: row.tier || null,
    plan: row.plan && typeof row.plan === 'object' ? { ...row.plan } : null,
  });
  if (_lastBoardRowSeenMap.size > 64) {
    const firstKey = _lastBoardRowSeenMap.keys().next().value;
    if (firstKey !== undefined) _lastBoardRowSeenMap.delete(firstKey);
  }
}
function _snapshotRowFor(symbol, now) {
  const key = String(symbol || '').toUpperCase();
  const s = _lastBoardRowSeenMap.get(key);
  if (!s || now - Number(s.at || 0) > BOARD_ROW_SNAPSHOT_TTL_MS) return null;
  return {
    symbol: key,
    side: s.side,
    triggerFired: s.triggerFired,
    superScore: s.superScore,
    triggerDir: s.triggerDir,
    directionVerified: s.directionVerified === true,
    ensembleSignalAvailable: s.ensembleSignalAvailable !== false,
    autoEligible: s.autoEligible === true,
    // v21.26.0 AI SUPER AGENT: reverse-entry readiness fields (see
    // _rememberBoardRow) so a tick can drive the flip-reverse gate without
    // waiting for the next 15s/60s board rebuild.
    trapVeto: s.trapVeto === true,
    zoneWallVeto: s.zoneWallVeto === true,
    counterTrend: s.counterTrend === true,
    counterHtf: s.counterHtf === true,
    reversalRisk: s.reversalRisk === true,
    opposingFlow: s.opposingFlow === true,
    exhausted: s.exhausted === true,
    tier: s.tier || null,
    plan: s.plan && typeof s.plan === 'object' ? { ...s.plan } : null,
    trigger: { opposingFlow: s.opposingFlow === true },
    context: {
      dir: s.contextDir,
      ...(s.atrPct != null ? { atrPct: s.atrPct } : {}),
      ...(s.exhausted ? { exhausted: true } : {}),
    },
    __snapshot: true,
  };
}

// ------------------------------------------------------------
// v21.28.0 [F4 EXIT_POLICY_V3] — shadow-first upgrade of the PRO ladder.
// ------------------------------------------------------------
// Defect F4: TP1 was latched from the FAVOURABLE EXTREME (a wick/peak above
// T1), then the SL jumped to raw fee-breakeven. A wick that never closes above
// T1 therefore moved the stop into the noise band and the runner was scratched
// before TP2. V3:
//   • TP1 counts for the ladder only when a CLOSED bar closes beyond T1
//     (or the caller stamps tp1CloseConfirmed).
//   • post-TP1 stop = fee-breakeven + a volatility-classed buffer (not raw BE).
//   • mode `shadow` (default) computes/report everything, decisions unchanged;
//     `enforce` makes V3 the decider. Rollout = shadow → paper → live-small.
//   • `off` restores pre-V3 behaviour exactly.
export function exitPolicyV3Mode() {
  const raw = String(process.env.EXIT_POLICY_V3 ?? 'shadow').trim().toLowerCase();
  if (raw === 'enforce' || raw === 'on' || raw === '1' || raw === 'true') return 'enforce';
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'disabled') return 'off';
  return 'shadow';
}

// v21.29.0 [R0b TP1 MISSING-CANDLE FALLBACK]
// When the closed-candle feed is unavailable (cache expired, new listing, feed
// outage), enforce-mode TP1 confirmation previously stayed unknown forever and
// the runner never locked. Fallback = a price-hold proxy ONLY while candles are
// missing: the favourable extreme must stay beyond T1 for >= 2 evaluations and
// >= 5 seconds. If ANY closed candle series exists, this fallback is disabled —
// a wick must never confirm TP1. `off` restores strict candle-only behaviour.
export function tp1ConfirmFallbackMode() {
  const raw = String(process.env.TP1_CONFIRM_FALLBACK ?? 'tick-hold').trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'disabled') return 'off';
  return 'tick-hold';
}

export const TP1_FALLBACK_MIN_MS = 5_000;
export const TP1_FALLBACK_MIN_TICKS = 2;

// v21.29.0 [R3–R9 MODE RESOLUTION] — env wins over the persisted config so a
// rollout can be rehearsed without rewriting the operator's config file.
function _guardMode(key, envName, fallback) {
  const env = process.env[envName];
  if (env != null && String(env).trim() !== '') return normalizeGuardMode(env, fallback);
  return normalizeGuardMode(loadMtfAutoConfig()?.[key], fallback);
}
export function reversalGuardV2Mode() { return _guardMode('reversalGuardV2', 'REVERSAL_GUARD_V2', 'enforce'); }
export function eventSessionFilterMode() { return _guardMode('eventSessionFilter', 'EVENT_SESSION_FILTER', 'shadow'); }
export function regimeFilterMode() { return _guardMode('regimeFilter', 'REGIME_FILTER', 'shadow'); }
export function perpVetoMode() { return _guardMode('perpVeto', 'PERP_VETO', 'shadow'); }
export function clusterGuardMode() { return _guardMode('clusterGuard', 'CLUSTER_GUARD', 'shadow'); }
export function scoreCalibrationMode() { return _guardMode('scoreCalibration', 'SCORE_CALIBRATION', 'off'); }
export function runnerAfterTp2Mode() { return _guardMode('runnerAfterTp2', 'RUNNER_AFTER_TP2', 'off'); }
export function stallExitMode() { return _guardMode('stallExit', 'STALL_EXIT', 'off'); }
// v21.46.x [ADVERSE-PROTECTIVE EXIT] — SHADOW baseline (runtime config enforces).
export function adverseProtectiveExitMode() { return _guardMode('adverseProtectiveExit', 'ADVERSE_PROTECTIVE_EXIT', 'shadow'); }
// v21.46.x [FAST-EXIT TRIPWIRE] — SHADOW default (detect-only).
export function fastExitLaneMode() { return _guardMode('fastExitLane', 'FAST_EXIT_LANE', 'shadow'); }
// v21.46.x [PULLBACK-vs-REVERSAL DISCRIMINATOR] — ENFORCE default (bug fix
// stays on; hold a pullback, only cut a structurally-confirmed reversal).
export function pullbackReversalGateMode() { return _guardMode('pullbackReversalGate', 'PULLBACK_REVERSAL_GATE', 'enforce'); }
export function entryTimingGuardMode() { return _guardMode('entryTimingGuard', 'ENTRY_TIMING_GUARD', 'enforce'); }
// v21.35.4 — pre-trade higher-profit gates. v21.36.3: ENFORCE default (live
// recheck decision — weak/late entries were the user-visible "against-signal"
// loss source; the direction side was correct all along). An operator can
// still dial any of these back to shadow via config or env (MC_ODDS_GATE /
// LATE_WAVE_GATE / BREAKOUT_CONFIRM_GATE).
export function mcOddsGateMode() { return _guardMode('mcOddsGate', 'MC_ODDS_GATE', 'enforce'); }
export function breakoutConfirmGateMode() { return _guardMode('breakoutConfirmGate', 'BREAKOUT_CONFIRM_GATE', 'enforce'); }
// v21.35.5 — late-wave / exhaustion gate (trend-end entry blocker). v21.36.3:
// enforce default (same note). Env: LATE_WAVE_GATE.
export function lateWaveGateMode() { return _guardMode('lateWaveGate', 'LATE_WAVE_GATE', 'enforce'); }
// v21.44.3 [IMPROVEMENT B] — liquidity-cascade gate (thin-impulse /
// hollow-breakout + structure-broken cross-check of the trigger volume
// against 15m swing structure). SHADOW default: measure-only, joins the
// entry-quality consensus; operator promotes via LIQUIDITY_CASCADE=enforce.
export function liquidityCascadeMode() { return _guardMode('liquidityCascade', 'LIQUIDITY_CASCADE', 'shadow'); }
// v21.44.3 [IMPROVEMENT D] — cross-desk correlated-exposure gate (Nth
// same-direction open auto trade = one correlated bet, not N independent
// ones). SHADOW default (visibility + consensus vote); CROSS_DESK_CORR.
export function crossDeskCorrMode() { return _guardMode('crossDeskCorr', 'CROSS_DESK_CORR', 'shadow'); }
// v21.45.0 [IMPROVEMENT A] — OI smart-money gate (fresh OI wall / detrap on
// the NSE index chain that proxies the equity). SHADOW default: a wall against
// the side is one quality-consensus vote; a detrap is a freshness bonus note.
// OI_SMARTMONEY env. Pure read + consensus-wired, never a hard block.
export function oiSmartMoneyLaneMode() { return _guardMode('oiSmartMoney', 'OI_SMARTMONEY', 'shadow'); }
// v21.45.0 [IMPROVEMENT E] — dissenter veto seat (the 4th FreeLLMAPI/AI seat
// that only vetoes overfit/late/chase). The row-level `aiGuard.veto` flag is
// computed in llmSentinel; here we just decide whether to CONSUME it as a
// quality-consensus vote. SHADOW default; DISSENTER_VETO env.
export function dissenterVetoMode() { return _guardMode('dissenterVeto', 'DISSENTER_VETO', 'shadow'); }
// v21.37.0 [SIGNAL FIDELITY + LOSS-CHURN] — mode is env-overridable, scope is
// persisted-config only (an env rehearsal must not silently widen a live gate
// to paper). Both default to enforce + `live` scope.
export function signalFidelityMode() { return _guardMode('signalFidelity', 'SIGNAL_FIDELITY', 'enforce'); }
export function lossChurnLockMode() { return _guardMode('lossChurnLock', 'LOSS_CHURN_LOCK', 'enforce'); }
// v21.38.0 — pure pre-entry recheck (stale / invalidated / chase / reversal /
// structure break / deep conflict). Same gate for auto + manual paper + live.
export function preEntryRecheckMode() { return _guardMode('preEntryRecheck', 'PRE_ENTRY_RECHECK', 'enforce'); }
// v21.44.0 — quality-consensus mode. Env wins over persisted config, same
// convention as the other rollout flags. `single` restores legacy behaviour.
// v21.44.1 — measure-first default `shadow` (see MTF_AUTO_DEFAULTS note):
// no env + no persisted key resolves to shadow, never a silent block.
export function entryQualityConsensusMode() {
  const env = process.env.ENTRY_QUALITY_CONSENSUS;
  if (env != null && String(env).trim() !== '') return normalizeQualityMode(env, 'consensus');
  return normalizeQualityMode(loadMtfAutoConfig()?.entryQualityConsensus, 'consensus');
}
export function entryQualityConsensusMin() {
  const env = Number(process.env.ENTRY_QUALITY_CONSENSUS_MIN);
  if (Number.isFinite(env) && env >= 1) return Math.min(5, Math.floor(env));
  return Math.max(1, Math.min(5, Number(loadMtfAutoConfig()?.entryQualityConsensusMin) || 2));
}

// ============================================================
// v21.44.2 [LEAN ENTRY LANE] — pure policy resolvers.
// ------------------------------------------------------------
// `resolveLeanLaneModes` is the ONE place where the lean-lane switch maps
// onto concrete gate modes, so the tick body and the tests share the exact
// same decision surface. Metals-only is the existing precedent for forcing
// the premium gates to shadow (its entry contract is PAKKA+trigger+score);
// the lean lane extends that to the whole non-metals lane on purpose.
// ============================================================

/**
 * Resolve the lean-entry-lane policy for one tick.
 *
 * @param {object} cfg a SANITIZED config object (loadMtfAutoConfig()); a
 *   missing/empty object reads the live persisted config.
 * @returns {{lean:boolean, consensusMode:string, mcMode:string, boMode:string,
 *   lwMode:string, fidMode:string, leanFloor:number|null}}
 *   `leanFloor` is non-null only when lean: the widened live-candidate floor
 *   (ACTION tier 75-79 enters the pool + can take a live order), never below
 *   the live ACTION minimum.
 */
export function resolveLeanLaneModes(cfg = {}) {
  const c = (cfg && Object.keys(cfg).length > 0) ? cfg : loadMtfAutoConfig();
  const leanEnv = String(process.env.MTF_LEAN_ENTRY_LANE || '').trim().toLowerCase();
  const lean = leanEnv
    ? !['0', 'false', 'off', 'no', 'disabled'].includes(leanEnv)
    : c.leanEntryLane === true;
  // (metalsOnly is read directly by callers via cfg.metalsOnly; no derived
  // flag is needed here.)
  // v21.56+ [SINGLE-LANE]: gate modes come from operator config only.
  // `lean` still widens the candidate floor and relaxes the tier gate;
  // it no longer turns quality gates measure-only.
  const consensusMode = entryQualityConsensusMode();
  const mcMode = mcOddsGateMode();
  const boMode = breakoutConfirmGateMode();
  const lwMode = lateWaveGateMode();
  // v21.56+ [SINGLE-LANE SIMPLIFICATION]: lean no longer shadows gates.
  // Every quality gate (fidelity / MC / breakout / late-wave / liquidity)
  // runs at its operator mode; consensusMode is always the configured
  // mode (default 'consensus'). Hard-enforce fidelity bypasses the
  // consensus soft-min via force-veto (see fidelityGateEnforce).
  const fidelityHardEnforce = c.fidelityGateEnforce === true;
  const fidMode = signalFidelityMode();
  // v21.56+ [80+ FLOOR]: lean widens the live floor to STRONG (80), not
  // ACTION (75) — lean's candidate bar is now identical to the stored
  // minScore default, so ACTION-tier rows never become candidates.
  const leanFloor = lean
    ? Math.min(effectiveLiveFloor(c, true), Number(SUPER_TIERS.STRONG) || 80)
    : null;
  return { lean, consensusMode, mcMode, boMode, lwMode, fidMode, leanFloor, fidelityHardEnforce };
}

/**
 * The lean-lane candidate-bar predicate, extracted for unit tests.
 *
 * Legacy lane: a row needs aiGuard>=2 + no trap/zone/counter-trend veto and
 * (when `strongOnly`) the STRONG/ELITE tier. Lean lane: all four secondary
 * vetoes are dropped — the pool stays directional + trigger + verified; the
 * dropped evidence re-surfaces at commit time as (a) the hard pre-entry
 * recheck row flags and (b) measure-only quality vetoes.
 *
 * @returns {boolean} true = the row passes this layer.
 */
export function leanCandidateFilter(row, { lean = false, strongOnly = true } = {}) {
  const r = row || {};
  if (!lean) {
    if (r.aiGuard != null && Number(r.aiGuard.approvedCount) < 2) return false;
    if (r.trapVeto || r.zoneWallVeto || r.counterTrend) return false;
    if (strongOnly && !isStrongSignal(r)) return false;
  }
  return true;
}

/** True when a scoped gate applies to this tick. `live` never touches paper. */
export function gateScopeApplies(scope, liveActive) {
  const s = String(scope || 'live').trim().toLowerCase();
  return s === 'all' || (s === 'live' && liveActive === true);
}

/**
 * Build the family/HTF context the v21.37.0 fidelity gate needs from a board
 * row. Uses the exact evaluators mtfDualBoard already runs for the ledger, so
 * the live gate cannot drift from the recorded evidence.
 */
export function fidelityContextFor(row = {}) {
  const meanRevEnabled = String(process.env.MEAN_REV_ENABLED || '').toLowerCase() === 'true';
  let familyFit = null;
  let hierarchicalMtf = null;
  try {
    familyFit = evaluateFamilyFit({
      row, side: row?.side, family: row?.family, mode: 'enforce',
      score: row?.superScore, meanRevEnabled,
    });
  } catch { familyFit = null; }
  try {
    const htfBias = String(row?.htfBias?.bias ?? row?.htfBias ?? '').toUpperCase();
    hierarchicalMtf = evaluateHierarchicalMtf({
      side: row?.side, htfBias,
      contextDir: row?.context?.dir ?? null,
      triggerDir: row?.trigger?.dir ?? null,
      family: row?.family, mode: 'enforce',
      score: row?.superScore ?? null,
    });
  } catch { hierarchicalMtf = null; }
  return { familyFit, hierarchicalMtf, meanRevEnabled };
}
// v21.31.0 — per-call override exists for tests/shadow previews; otherwise env
// wins over persisted config, matching the R3–R9 rollout convention.
// v21.32.0 [G10]: fallback default enforce → shadow (LIVE-SMALL #1–#2 pending).
// v21.45.1 [OPERATOR DECISION]: LIVE-SMALL #1–#2 proof passed — default flips
// back to ENFORCE (the pre-G10 behaviour that actually ratchets the SL);
// shadow stays the explicit off-switch.
export function preTp1TrailMode(override = null) {
  if (override != null && String(override).trim() !== '') {
    return normalizeGuardMode(override, 'enforce');
  }
  return _guardMode('preTp1Trail', 'PRE_TP1_TRAIL', 'enforce');
}

/** v21.53.0 smart 2-layer SL trail mode (separate flag from preTp1Trail). */
export function smartSlTrailMode(override = null) {
  if (override != null && String(override).trim() !== '') {
    return normalizeGuardMode(override, 'off');
  }
  return _guardMode('smartSlTrail', 'SMART_SL_TRAIL', 'off');
}

/** Pure TP1 close-confirmation check. `closedCandles` MUST contain only closed
 *  bars (caller drops the forming bar). Returns null when there is no usable
 *  series (honest "unknown" — never a fabricated confirm). When `sinceTs` is
 *  supplied, a bar without a timestamp cannot prove post-entry confirmation
 *  and is ignored. */
export function confirmTp1OnClosedBars({ closedCandles = null, side, t1, sinceTs = 0 } = {}) {
  const s = normalizeSide(side);
  const target = Number(t1);
  if (!Array.isArray(closedCandles) || closedCandles.length === 0 || !s || !(target > 0)) return null;
  const isLong = s === 'LONG';
  const since = Number(sinceTs) > 0 ? Number(sinceTs) : 0;
  let confirmedAt = null;
  let timestamped = 0;
  for (const c of closedCandles) {
    const close = Number(c?.close);
    if (!(close > 0)) continue;
    const rawTs = Number(c?.ts ?? c?.time ?? c?.t ?? c?.timestamp);
    const tsMs = rawTs > 0 ? (rawTs < 1e11 ? rawTs * 1000 : rawTs) : null;
    if (tsMs != null) timestamped++;
    if (since > 0) {
      if (tsMs == null || tsMs < since) continue;
    }
    const hit = isLong ? close >= target : close <= target;
    if (hit && (confirmedAt == null || (tsMs != null && tsMs < confirmedAt))) {
      confirmedAt = tsMs != null ? tsMs : 0;
    }
  }
  return {
    confirmed: confirmedAt != null,
    confirmedAt,
    bars: closedCandles.length,
    timestamped,
  };
}

// v21.28.0 [F2 LIVE TP1 PARTIAL — SAFE REDUCE, FLAG-GATED]
// Paper engine TP1 = partial book + BE runner. LIVE previously had no partial
// (exchange native TP closed the whole position at T2), so a TP1 touch could
// not bank anything. This helper books the SAME volatility-sized fraction on
// CoinDCX through the route-injected `livePartial` adapter (which must use
// safeReduceFuturesPosition). Rules:
//   • only LIVE futures rows, only when cfg.liveTp1Partial === true
//   • only after TP1 touch; V3 enforce additionally requires close-confirm
//   • one-shot latch on the book row (`t1PartialBooked`) — persisted
//   • in-flight lock prevents the 3s + 15s lanes double-reducing
//   • ambiguous exchange outcome → 5 min cooldown (never blind retry)
//   • paper mirror books T1 ONLY after the exchange accepts the reduce
//   • [VERIFY-LIVE] CoinDCX partial reduce + native TP/SL interaction must be
//     validated on a small position before enabling on real money.
const _livePartialInFlight = new Set();

async function _tryLiveTp1Partial({ b, deepEval, cfg, p, livePaper = null, paper = null, now = Date.now() } = {}) {
  const isLiveTpRow = b?.executionMode === 'LIVE' && !(b.market === 'INDIA' || b.execMarket === 'INDIA');
  if (!isLiveTpRow) return { attempted: false, booked: false, reason: 'not-live-futures' };
  if (cfg?.liveTp1Partial !== true) return { attempted: false, booked: false, reason: 'flag-off' };
  if (b.t1PartialBooked === true) return { attempted: true, booked: false, reason: 'already-booked' };
  const retryAt = Number(b.t1PartialNextRetryAt) || 0;
  if (retryAt > now) return { attempted: true, booked: false, reason: 'retry-cooldown', retryAt };
  if (deepEval?.tp1Hit !== true) return { attempted: true, booked: false, reason: 'tp1-not-touched' };
  if (exitPolicyV3Mode() === 'enforce' && deepEval?.tp1Confirmed !== true) {
    return { attempted: true, booked: false, reason: 'awaiting-close-confirm' };
  }
  if (typeof p?.livePartial !== 'function') {
    b.t1PartialNextRetryAt = now + 60_000;
    b.t1PartialLastError = 'livePartial adapter unavailable';
    return { attempted: true, booked: false, error: b.t1PartialLastError };
  }
  const lockKey = `${String(b.execMarket || b.market)}:${String(b.symbol)}`;
  if (_livePartialInFlight.has(lockKey)) return { attempted: true, booked: false, reason: 'in-flight' };
  const originalQty = Number(b.originalQty) > 0 ? Number(b.originalQty) : Number(b.qty);
  const pct = Number(deepEval?.t1ClosePct) > 0
    ? Math.max(0.05, Math.min(0.90, Number(deepEval.t1ClosePct)))
    : 0.5;
  const requestedQty = originalQty * pct;
  if (!(requestedQty > 0)) {
    b.t1PartialNextRetryAt = now + 60_000;
    b.t1PartialLastError = 'qty unavailable for TP1 partial';
    return { attempted: true, booked: false, error: b.t1PartialLastError };
  }
  _livePartialInFlight.add(lockKey);
  b.t1PartialLastAttemptAt = now;
  let res = null;
  try {
    res = await p.livePartial({
      ...b,
      qty: requestedQty,
      side: b.side,
      pair: b.pair,
      livePositionId: b.livePositionId,
      leverage: b.leverage,
      reason: `TP1 partial ${Math.round(pct * 100)}%`,
    });
  } catch (e) {
    res = { ok: false, error: String(e?.message || e) };
  } finally {
    _livePartialInFlight.delete(lockKey);
  }
  if (!res?.ok) {
    const ambiguous = res?.ambiguous === true;
    b.t1PartialNextRetryAt = now + (ambiguous ? 5 * 60_000 : 60_000);
    b.t1PartialLastError = String(res?.error || res?.reason || 'TP1 reduce failed').slice(0, 180);
    if (ambiguous) b.t1PartialAmbiguous = true;
    return { attempted: true, booked: false, ambiguous, error: b.t1PartialLastError };
  }

  // ---- exchange accepted: latch + stamp BEFORE any mirror write ----
  b.t1PartialBooked = true;
  b.t1PartialBookedAt = now;
  b.t1PartialQty = Number(res?.requestedQty) > 0 ? Number(res.requestedQty) : +requestedQty.toFixed(8);
  b.t1PartialOrderId = res?.orderId || null;
  b.t1PartialVerified = res?.verified === true;
  b.t1PartialVerifyPending = res?.verified !== true;
  b.t1PartialNextRetryAt = 0;
  b.qtyAfterTp1 = Number.isFinite(Number(res?.postQty)) ? Number(res.postQty) : null;
  if (b.qtyAfterTp1 != null && b.qtyAfterTp1 >= 0) b.qty = b.qtyAfterTp1;
  delete b.t1PartialLastError;
  delete b.t1PartialAmbiguous;

  // Paper mirror booking ONLY after the exchange accepted the reduce.
  let mirror = { booked: false, skipped: 'no-mirror' };
  if (livePaper && livePaper.t1Hit !== true && typeof paper?.bookPaperT1Partial === 'function') {
    const t1 = Number(deepEval?.t1) > 0 ? Number(deepEval.t1) : Number(b.t1);
    const ltp = Number(deepEval?.ltp) > 0 ? Number(deepEval.ltp) : Number(b.ltp);
    const isLong = b.side === 'LONG';
    const px = t1 > 0
      ? (isLong ? Math.max(ltp || 0, t1) : Math.min(ltp || t1, t1))
      : ltp;
    try {
      const r = paper.bookPaperT1Partial(livePaper.id, px);
      mirror = { booked: r?.ok === true, error: r?.ok ? null : String(r?.error || 'mirror book failed') };
    } catch (e) {
      mirror = { booked: false, error: String(e?.message || e) };
    }
  }
  return { attempted: true, booked: true, res, mirror };
}

function _blockedDirectionDeepEval({ trade, cert, entry, initialSl, currentSl, t1, t2, ltp, market, ccy }) {
  const reason = cert.reasons[0] || cert.verdict || 'invalid direction';
  const peak = Number(trade.peakPrice) > 0 ? Number(trade.peakPrice) : entry;
  return {
    symbol: trade.symbol || null,
    market,
    ccy,
    side: cert.side,
    orderSide: cert.orderSide,
    entry,
    ltp,
    initialStopLoss: initialSl,
    previousStopLoss: currentSl,
    // NEVER trail a blocked row — a wrong-side SL would otherwise be pushed
    // to the exchange and instantly stop the position out.
    trailedStopLoss: currentSl,
    slTrailed: false,
    t1,
    t2,
    tp1Hit: Boolean(trade.t1Hit || trade.tp1Hit),
    tp2Hit: false,
    peakPrice: +peak.toFixed(6),
    currentR: 0,
    peakR: 0,
    movePctFromEntry: 0,
    mfePct: 0,
    roePct: 0,
    directionFollowing: false,
    followThroughVerdict: `⛔ DIRECTION BLOCKED — ${reason}`,
    peakGivebackPct: 0,
    feeBreakevenPrice: null,
    feeCovered: false,
    peakCoveredFee: false,
    grossPnl: 0,
    distToTp1Pct: null,
    distToTp2Pct: null,
    stageCode: 'STAGE_DIRECTION_BLOCKED',
    stageLabel: '⛔ Direction Certificate Blocked — no trail / no auto-exit',
    trendStatus: `⛔ DIRECTION BLOCKED (${cert.verdict}): ${reason}`,
    reversalDetected: false,
    shouldBookProfitNow: false,
    shouldExitDefensiveSl: false,
    shouldClose: false,
    exitReason: null,
    directionBlocked: true,
    directionCertificate: cert,
    volClass: null,
    momentumState: MOMENTUM.UNKNOWN,
    atrPct: Number(trade.atrPct) > 0 ? Number(trade.atrPct) : null,
    t1ClosePct: Number(trade.t1ClosePct) > 0 ? Number(trade.t1ClosePct) : 0.5,
    trailEngine: 'blocked',
    // v21.28.0 F4: blocked rows never latch TP1 (and never move a stop).
    tp1Confirmed: false,
    tp1ConfirmSource: 'blocked',
    tp1LadderActive: false,
    exitPolicyV3: {
      mode: exitPolicyV3Mode(),
      applied: false,
      shadow: false,
      tp1CloseConfirmed: false,
      note: 'direction certificate blocked — no TP1/ladder action',
    },
    t2Extended: false,
    t2Extensions: Number(trade.t2Extensions) || 0,
    smartTrail: null,
    preTp1Trail: null,
    checkedAt: Date.now(),
  };
}

/** v21.53.0 — should the one-time paper-only hard backstop be placed now? */
function _smartHardNeeded(tel, paperTrade) {
  if (!tel || tel.mode !== 'enforce' || tel.available !== true) return false;
  if (tel.armed === true || tel.applied === true) return false;
  if (tel.hardSlSource !== 'atr_1.2x') return false;
  if (!(tel.hardSl > 0) || !(tel.atrAbs > 0)) return false;
  if (paperTrade?.smartHardStopAt != null || paperTrade?.smartHardStop != null) return false;
  if (paperTrade?.t1Hit === true || paperTrade?.smartPartialBooked === true) return false;
  if (paperTrade?.status === 'CLOSED') return false;
  const cur = Number(paperTrade?.stopLoss) || 0;
  if (!(cur > 0)) return false;
  return String(paperTrade.direction || '').toUpperCase() === 'SHORT' ? tel.hardSl > cur : tel.hardSl < cur;
}

export function evaluateActiveTradeDeepMonitor(trade = {}, liveCtx = {}) {
  const entry = Number(trade.entry ?? trade.entryPrice) || 0;
  const initialSl = Number(trade.initialStopLoss ?? trade.stopLoss ?? trade.sl) || 0;
  const currentSl = Number(trade.trailedStopLoss ?? trade.stopLoss ?? trade.sl) || initialSl;
  const t1 = Number(trade.t1 ?? trade.target1 ?? trade.tp) || 0;
  const t2Base = Number(trade.t2 ?? trade.target2 ?? trade.tp2) || 0;
  const ltp = Number(liveCtx.ltp ?? trade.ltp ?? entry) || entry;
  const qty = Number(trade.qty) || 1;
  const market = String(trade.execMarket || trade.market || 'FUTURES').toUpperCase();
  const ccy = trade.ccy || (market === 'INDIA' ? 'INR' : 'USDT');
  // v21.25.0 [NO SILENT LONG]: pehle missing/unknown side `|| 'LONG'` se LONG
  // ban jaata tha aur ek SHORT position ko ULTA manage karta tha (SL/target
  // polarity inverted). Ab certificate hard-block deta hai — koi action nahi.
  const directionCertificate = buildDirectionCertificate({
    symbol: trade.symbol,
    market,
    side: trade.side ?? trade.direction,
    activePos: trade.activePos ?? trade.positionAmt,
    entry,
    stopLoss: initialSl,
    t1,
    t2: t2Base,
    // Deep-monitor rows may legitimately run without a native TP (manual live
    // position). SL polarity + side integrity are still mandatory.
    requireTargets: false,
    directionVerified: trade.directionVerified === true,
    source: 'deep-monitor',
  });
  if (!directionCertificate.ok) {
    return _blockedDirectionDeepEval({
      trade, cert: directionCertificate, entry, initialSl, currentSl, t1, t2: t2Base, ltp, market, ccy,
    });
  }
  const side = directionCertificate.side;
  const isLong = side === 'LONG';
  const risk = Math.max(1e-8, Math.abs(entry - initialSl) || Math.abs(t1 - entry) || entry * 0.008);

  const prevPeak = Number(trade.peakPrice) > 0 ? Number(trade.peakPrice) : entry;
  const peakPrice = isLong ? Math.max(prevPeak, entry, ltp) : Math.min(prevPeak, entry, ltp);
  const favorableMove = isLong ? (ltp - entry) : (entry - ltp);
  const peakMove = isLong ? (peakPrice - entry) : (entry - peakPrice);
  const currentR = +(favorableMove / risk).toFixed(2);
  const peakR = +(peakMove / risk).toFixed(2);

  const feeFloor = Number(trade.feeBreakevenPrice) > 0
    ? Number(trade.feeBreakevenPrice)
    : feeBreakevenFloor({ entry, side, market });
  const feeCovered = isLong ? ltp > feeFloor : ltp < feeFloor;
  const peakCoveredFee = isLong ? peakPrice > feeFloor : peakPrice < feeFloor;

  const tp1Touched = Boolean(trade.t1Hit || trade.tp1Hit || (t1 > 0 && (isLong ? peakPrice >= t1 : peakPrice <= t1)));

  // v21.26.1 PRO TRADER EXIT LADDER ---------------------------------------
  // Pre-TP1: initial SL is LOCKED. No stage trail, no defensive tighten, no
  // reversal-hint lock. A routine pullback is NOT a reversal and must never
  // move the stop. TP1 -> SL at fee-breakeven; TP2 progress >= 80% -> SL at
  // TP1; TP2 touched -> full close. Pre-TP1 confirmed reversal -> fee-safe
  // scratch ONLY once round-trip fees are covered (otherwise initial SL is
  // the backstop - "no loss" is mathematically impossible below fee floor).
  // Explicitly passing proExitPolicy:false keeps the legacy v1/v2 stage
  // engine available for diagnostics/tests.
  const proExitPolicy = (liveCtx.proExitPolicy ?? trade.proExitPolicy ?? true) !== false;
  // v21.56+ [PULLBACK-PHASE]: name the excursion phase (FLAT/EXPANSION/
  // PULLBACK/RETEST/CONFIRMED) from the last closed bars. The trail widens
  // giveback in PULLBACK/RETEST (normal retest, not an exit) and the exit
  // guards only cut in CONFIRMED. Missing candles -> FLAT (conservative).
  const _pullbackPhase = classifyPullbackPhase({
    side, entry, stopLoss: initialSl, ltp, peakPrice,
    closedCandles: liveCtx.closedCandles || null,
  });
  const tp2Span = t2Base > 0 ? (isLong ? (t2Base - entry) : (entry - t2Base)) : 0;
  // v21.26.2: "TP2 ke karib aate hi SL TP1 par" — approach is measured on the
  // FAVOURABLE EXTREME, not the current tick. A spike to >=80% followed by a
  // pullback must still lock the TP1 stop (the exchange TP order would have
  // been armed there); only TP2 TOUCH itself closes the position.
  const tp2ProgressPct = tp2Span > 0 ? +((peakMove / tp2Span) * 100).toFixed(2) : 0;
  const tp2Approach = tp2Span > 0 && tp2ProgressPct >= 80;

  // v21.23.7 VOLATILITY-ADAPTIVE TRAIL PROFILE — LIVE ATR% (board context)
  // > entry-stamp (trade.atrPct) > 15s-tick stamp (trade.volClass) > NORMAL.
  // Momentum (trigger roc1/roc3/volRatio) SURGING pe trail WIDEN karta hai
  // (fast move ko room do — user: "trend ultra fast se capture hona chahiye"),
  // FADING pe TIGHTEN (profit lock karo).
  const profile = trailProfileResolved({
    side,
    boardRow: liveCtx.boardRow || null,
    liveAtrPct: liveCtx.boardRow?.context?.atrPct ?? null,
    tradeAtrPct: trade.atrPct ?? null,
    tradeVolClass: trade.volClass ?? null,
    tradeMomentumState: trade.momentumState ?? null,
  });
  const volClass = profile.volClass;
  const momentumState = profile.momentumState || MOMENTUM.UNKNOWN;

  // v21.28.0 [F4 EXIT_POLICY_V3 — SHADOW FIRST] -------------------------
  // Raw TP1 touch telemetry stays as-is (UI/paper parity). The V3 ladder
  // checkpoint below uses `tp1Ladder`, which in enforce mode requires a
  // CLOSED bar to close beyond T1. In shadow mode decisions remain legacy.
  const exitV3Mode = exitPolicyV3Mode();
  const exitV3Available = proExitPolicy && exitV3Mode !== 'off';
  const exitV3Enforce = exitV3Available && exitV3Mode === 'enforce';
  const _v3SinceTs = Number(trade.openedAt ?? trade.openedAtMs) > 0
    ? Number(trade.openedAt ?? trade.openedAtMs)
    : 0;
  const _v3Candles = Array.isArray(liveCtx.closedCandles) ? liveCtx.closedCandles : null;
  const closedCandlesMissing = !Array.isArray(_v3Candles) || _v3Candles.length === 0;
  const _v3CandleCheck = confirmTp1OnClosedBars({
    closedCandles: _v3Candles,
    side,
    t1,
    sinceTs: _v3SinceTs,
  });
  const _v3Stamp = typeof trade.tp1CloseConfirmed === 'boolean'
    ? trade.tp1CloseConfirmed
    : (typeof trade.t1CloseConfirmed === 'boolean' ? trade.t1CloseConfirmed : null);
  // v21.29.0 [R0b] one-way latch: once a caller persisted the confirmation
  // timestamp, a later missing/rotated candle series must not un-confirm it.
  const _v3LatchAt = Number(trade.tp1CloseConfirmedAt ?? trade.t1CloseConfirmedAt) > 0
    ? Number(trade.tp1CloseConfirmedAt ?? trade.t1CloseConfirmedAt)
    : null;
  const tp1FallbackMode = tp1ConfirmFallbackMode();
  const _v3Now = Number(liveCtx.now) > 0 ? Number(liveCtx.now) : Date.now();
  const _v3HoldSince = Number(liveCtx.t1BeyondSince ?? trade.t1BeyondSince) > 0
    ? Number(liveCtx.t1BeyondSince ?? trade.t1BeyondSince)
    : 0;
  const _v3HoldTicks = Number(liveCtx.t1BeyondTicks ?? trade.t1BeyondTicks) || 0;
  const _v3HoldEligible = Boolean(
    exitV3Enforce
    && tp1FallbackMode === 'tick-hold'
    && closedCandlesMissing
    && tp1Touched
    && _v3HoldSince > 0
    && (_v3Now - _v3HoldSince) >= TP1_FALLBACK_MIN_MS
    && _v3HoldTicks >= TP1_FALLBACK_MIN_TICKS,
  );
  let tp1CloseConfirmed = null;
  let tp1ConfirmSource = 'none';
  if (_v3Stamp !== null) {
    tp1CloseConfirmed = _v3Stamp;
    tp1ConfirmSource = 'trade-stamp';
  } else if (_v3LatchAt != null) {
    // One-way confirmation latch (survives candle-cache rotation).
    tp1CloseConfirmed = true;
    tp1ConfirmSource = 'persisted-latch';
  } else if (_v3CandleCheck) {
    // Candle evidence ALWAYS wins over the fallback. A wick-only series is a
    // definitive "not confirmed" — the tick-hold proxy must not override it.
    tp1CloseConfirmed = _v3CandleCheck.confirmed;
    tp1ConfirmSource = 'closed-candles';
  } else if (_v3HoldEligible) {
    tp1CloseConfirmed = true;
    tp1ConfirmSource = 'tick-hold-fallback';
  } else if (!tp1Touched) {
    tp1CloseConfirmed = false; // no touch at all → definitely not confirmed
    tp1ConfirmSource = 'no-touch';
  }
  const _v3ConfirmAt = _v3CandleCheck?.confirmedAt
    ?? (_v3LatchAt != null ? _v3LatchAt : null)
    ?? (tp1ConfirmSource === 'tick-hold-fallback' ? _v3HoldSince : null)
    ?? (Number(trade.tp1CloseConfirmedAt) > 0 ? Number(trade.tp1CloseConfirmedAt) : null);
  const tp1Ladder = exitV3Enforce ? (tp1CloseConfirmed === true) : tp1Touched;
  // BE+buffer: volatility-classed (LOW 0.05R … EXTREME 0.15R), momentum-scaled.
  const _v3BufBase = { LOW: 0.05, NORMAL: 0.08, HIGH: 0.12, EXTREME: 0.15 }[volClass] ?? 0.08;
  const v3BeBufferR = +(_v3BufBase
    * (momentumState === MOMENTUM.SURGING ? 1 : (momentumState === MOMENTUM.FADING ? 0.75 : 1))).toFixed(3);
  const v3BeBufferPrice = +(v3BeBufferR * risk).toFixed(6);
  const _v3BeBase = feeFloor > 0 ? feeFloor : entry;
  const v3BePlusBufferSl = +(isLong ? _v3BeBase + v3BeBufferPrice : _v3BeBase - v3BeBufferPrice).toFixed(6);
  const _v3LegacyBeSl = feeFloor > 0 ? feeFloor : entry;

  // v21.24.0 SMART TRAIL v2 (SMART_TRAIL_V2 = off | shadow(default) | enforce).
  // shadow: computed + exposed as telemetry, v1 decides. enforce: v2 decides.
  const _row0 = liveCtx.boardRow || null;
  const _hint0 = Boolean(_row0 && (
    _row0.reversalRisk === true || _row0.trigger?.reversalRisk === true
    || _row0.context?.exhausted === true || _row0.trigger?.opposingFlow === true
  ));
  const smartMode = smartTrailMode();
  const smartCfg = smartMode === 'off' ? null : smartTrailConfig();
  const smartEnforce = smartMode === 'enforce';
  // A caller that only has a stale book LTP (toggle/preview/lock checks) must
  // never move a live target. They can still read the would-extend telemetry.
  const allowTpExtension = liveCtx.allowTpExtension !== false;
  const smartExt = smartCfg
    ? smartExtendTarget({
      isLong, entry, risk, ltp, t1, t2: t2Base, t2Extensions: Number(trade.t2Extensions) || 0,
      momentum: momentumState, reversalRiskHint: _hint0, tp1Touched, peakR,
    }, smartCfg)
    : null;
  // Rolling TP2: only ENFORCE moves the target; shadow just reports "wouldExtend".
  // Never extend once price has already reached/passed the OLD target — in LIVE
  // the exchange-native TP is filling there; moving it now would be too late.
  const smartExtBeforeTarget = Boolean(
    smartExt && t2Base > 0 && (isLong ? ltp < t2Base : ltp > t2Base),
  );
  // Rolling TP2 belongs to the legacy smart-trail engine. PRO policy must keep
  // the ORIGINAL TP2: "TP2 hit hote hi trade close" (a moving target would
  // silently postpone the full-profit exit). Shadow telemetry is still exposed.
  const t2 = (!proExitPolicy && smartEnforce && allowTpExtension && smartExtBeforeTarget) ? smartExt.newT2 : t2Base;
  const t2Extended = Boolean(!proExitPolicy && smartEnforce && allowTpExtension && smartExtBeforeTarget);
  const tp2Touched = Boolean(trade.t2Hit || trade.tp2Hit || (t2 > 0 && (isLong ? ltp >= t2 : ltp <= t2)));
  const smartPlan = smartCfg
    ? smartTrailPlan({
      isLong, entry, risk, peakPrice, ltp, atrPct: profile.atrPct, momentum: momentumState,
      feeFloor, peakCoveredFee, tp1Touched, t1, reversalRiskHint: _hint0,
    }, smartCfg)
    : null;
  // v2 takes over the profit-locking stages (3/4/5) only when enforced AND active.
  // PRO policy owns the whole ladder - never let an enforce-mode env override it.
  const smartTakesOver = Boolean(!proExitPolicy && smartEnforce && smartPlan?.active);

  // Multi-Stage Dynamic Trailing SL computation
  let stageCode = 'STAGE_0_INITIAL_GUARD';
  let stageLabel = 'Stage 0 · Initial SL Guard';
  let candidateSl = currentSl;
  let preTp1Telemetry = null;
  let smartSlTelemetry = null;
  const _guardCfg = liveCtx.preTp1Cfg || loadMtfAutoConfig();
  const preTp1Mode = preTp1TrailMode(liveCtx.preTp1Trail);

  const priceAtR = (rMult) => +(isLong ? entry + rMult * risk : entry - rMult * risk).toFixed(6);
  const tightenSl = (current, proposed) => {
    if (!(proposed > 0)) return current;
    if (!(current > 0)) return proposed;
    return isLong ? Math.max(current, proposed) : Math.min(current, proposed);
  };

  const closeAtTp1 = liveCtx.closeAtTp1 != null
    ? liveCtx.closeAtTp1 === true
    : (trade.closeAtTp1 != null ? trade.closeAtTp1 === true : false);
  const effectiveTp1Close = Boolean(closeAtTp1 && tp1Touched);

  if (effectiveTp1Close) {
    stageCode = 'STAGE_4_TP1_HIT_CLOSE';
    stageLabel = '🎯 TP1 Target Hit — 100% Profit Book & Close';
    candidateSl = tightenSl(candidateSl, feeFloor > 0 ? feeFloor : entry);
  } else if (tp2Touched) {
    stageCode = 'STAGE_5_TP2_HIT';
    stageLabel = 'Stage 5 · TP2 Target Hit (Full Profit Book)';
    candidateSl = tightenSl(candidateSl, t1 > 0 ? t1 : priceAtR(1.2));
  } else if (proExitPolicy) {
    // PRO LADDER: exactly two profit checkpoints after TP1. No chandelier,
    // no giveback ratchet, no smart-trail override. V3 enforce gates the TP1
    // checkpoint on a CLOSED-bar confirmation and adds a BE buffer.
    if (tp1Ladder && tp2Approach) {
      stageCode = 'STAGE_5_RUNNER_TO_TP2';
      stageLabel = 'Stage 5 - TP2 Approach | SL Locked at TP1';
      candidateSl = tightenSl(candidateSl, t1 > 0 ? t1 : (feeFloor > 0 ? feeFloor : entry));
    } else if (tp1Ladder) {
      stageCode = 'STAGE_4_TP1_LOCKED';
      stageLabel = exitV3Enforce
        ? 'Stage 4 - TP1 Close-Confirmed | SL Locked at Fee-Breakeven + Buffer'
        : 'Stage 4 - TP1 Secured | SL Locked at Fee-Breakeven';
      candidateSl = tightenSl(candidateSl, exitV3Enforce ? v3BePlusBufferSl : (feeFloor > 0 ? feeFloor : entry));
    } else {
      // v21.31.0 PRE-TP1 NO-LOSS SMART TRAIL — supersedes the old "no trail
      // before TP1" lock. The exact fee-breakeven floor + volatility buffer
      // is locked as soon as the favourable excursion can pay fees; after
      // that the stop ratchets behind the peak. Ratchet-only: never loosens,
      // never crosses LTP. `off` restores the v21.30.0 initial-SL lock.
      preTp1Telemetry = evaluatePreTp1NoLossTrail({
        mode: preTp1Mode,
        recoverFeeFloor: true,
        side,
        entry,
        initialStopLoss: initialSl,
        currentStopLoss: candidateSl,
        peakPrice,
        ltp,
        risk,
        feeFloor,
        volClass,
        momentumState,
        tickTrendPct: liveCtx.tickTrendPct,
        tickTrendAdverse: liveCtx.tickTrendAdverse === true || _hint0,
        allowMove: liveCtx.allowSlMove !== false,
        openedAt: Number(trade.openedAt ?? trade.openedAtMs) || 0,
        now: Number(liveCtx.now) > 0 ? Number(liveCtx.now) : Date.now(),
        minArmR: liveCtx.minArmR ?? _guardCfg?.preTp1ArmRFloor ?? 0,
        minBufferR: liveCtx.minBufferR ?? _guardCfg?.preTp1BufferRFloor ?? 0,
        minAgeMs: liveCtx.minAgeMs ?? _guardCfg?.preTp1MinAgeMs ?? 0,
        minCushionR: liveCtx.minCushionR ?? _guardCfg?.preTp1MinCushionR ?? 0,
        // v21.56+ [FEE-COVER NET CUSHION]: default 0.08R from config;
        // evaluator defaults to 0.08 when unset (explicit 0 = legacy).
        minNetCushionR: liveCtx.minNetCushionR ?? _guardCfg?.preTp1MinNetCushionR ?? 0.08,
        // v21.56+ [PULLBACK-PHASE]: widen giveback in PULLBACK/RETEST —
        // a normal retest gets room; only CONFIRMED keeps the tight band.
        pullbackPhase: liveCtx.pullbackPhase ?? _pullbackPhase.phase,
      });
      const _preSl = preTp1Telemetry.proposedSl ?? preTp1Telemetry.wouldApplySl;
      if (preTp1Mode === 'enforce' && preTp1Telemetry.applied && preTp1Telemetry.proposedSl > 0) {
        candidateSl = tightenSl(candidateSl, preTp1Telemetry.proposedSl);
        stageCode = 'STAGE_0B_PRE_TP1_TRAIL';
        stageLabel = `Stage 0B · Pre-TP1 No-Loss Smart Trail (SL ${_preSl} · +${preTp1Telemetry.lockedProfitR}R locked · ${volClass})`;
      } else if (preTp1Mode === 'enforce' && preTp1Telemetry.armed) {
        stageCode = 'STAGE_0B_PRE_TP1_TRAIL';
        stageLabel = `Stage 0B · Pre-TP1 No-Loss Trail Armed (${preTp1Telemetry.reason} · no-loss floor ${preTp1Telemetry.noLossSl})`;
      } else if (preTp1Mode === 'shadow' && preTp1Telemetry.armed) {
        stageLabel = `Stage 0 · Initial SL Guard · PRE-TP1 TRAIL SHADOW (would lock ${_preSl ?? '—'})`;
      } else if (preTp1Mode === 'off') {
        stageLabel = 'Stage 0 - Initial SL Guard (PRO: no trail before TP1)';
      } else {
        stageLabel = preTp1Telemetry.reason === 'fee_not_covered'
          ? `Stage 0 · Initial SL Guard · PRE-TP1 trail waiting for fee-breakeven ${feeFloor}`
          : `Stage 0 · Initial SL Guard · PRE-TP1 trail arms at ${preTp1Telemetry.armR}R`;
      }
      if (exitV3Enforce && tp1Touched && tp1CloseConfirmed !== true) {
        stageLabel += ' · TP1 touch awaiting closed-bar confirm';
      }
      preTp1Telemetry = { ...preTp1Telemetry, engineSl: +candidateSl.toFixed(6) };

      // v21.53.0 [SMART 2-LAYER SL TRAIL] — separate engine/flag. Legacy
      // `preTp1Trail` stays untouched (`off` in runtime config); smart trail
      // owns its own mode + persisted hysteresis state. Strict ratchet-only on
      // application; structure-hold can never loosen a locked soft SL.
      const _smartRequestedMode = smartSlTrailMode(liveCtx.smartSlTrail);
      // LIVE safety: the smart engine is paper-only. On a LIVE row an enforce
      // config degrades to shadow telemetry (proposals only) — it can never
      // tighten a real exchange stop or mutate persisted hysteresis state.
      const _smartIsLiveRow = String(trade.executionMode || '').toUpperCase() === 'LIVE';
      const _smartMode = (_smartIsLiveRow && _smartRequestedMode === 'enforce') ? 'shadow' : _smartRequestedMode;
      const _prevSmartState = (liveCtx.smartSlState && typeof liveCtx.smartSlState === 'object')
        ? liveCtx.smartSlState
        : ((trade.smartSlTrail && typeof trade.smartSlTrail.state === 'object') ? trade.smartSlTrail.state : null);
      const _atrPctIn = Number(profile?.atrPct);
      smartSlTelemetry = evaluateSmartSlTrail({
        mode: _smartMode,
        side, entry,
        initialStopLoss: initialSl,
        currentStopLoss: currentSl,
        peakPrice, ltp, risk, feeFloor,
        volClass, momentumState,
        atrPct: Number.isFinite(_atrPctIn) && _atrPctIn > 0 ? _atrPctIn : (Number(trade.atrPct) || 0),
        closedCandles: liveCtx.closedCandles || null,
        spread: Number(liveCtx.spread) > 0 ? Number(liveCtx.spread) : 0,
        state: _prevSmartState,
        pullbackVerdict: liveCtx.pullbackVerdict || null,
        pullbackConfirmed: liveCtx.pullbackConfirmed === true,
        t1, tp1Hit: tp1Touched,
        allowMove: liveCtx.allowSlMove !== false,
        openedAt: Number(trade.openedAt ?? trade.openedAtMs) || 0,
        now: Number(liveCtx.now) > 0 ? Number(liveCtx.now) : Date.now(),
        minArmR: _guardCfg?.smartSlArmR,
        minStepR: _guardCfg?.smartSlMinStepR,
        cooldownMs: _guardCfg?.smartSlCooldownMs,
        partialEnabled: _guardCfg?.smartSlPartialBook === true,
        partialPct: _guardCfg?.smartSlPartialPct,
        partialBooked: trade.smartSlPartialBooked === true
          || liveCtx.smartPartialBooked === true
          || _prevSmartState?.partialBooked === true,
      });
      const _smartApplied = _smartMode === 'enforce' && smartSlTelemetry.applied
        && smartSlTelemetry.slChanged && smartSlTelemetry.changeKind === 'tighten'
        && smartSlTelemetry.proposedSl > 0;
      if (_smartApplied) {
        candidateSl = tightenSl(candidateSl, smartSlTelemetry.proposedSl);
        stageCode = 'STAGE_0C_SMART_SL_TRAIL';
        stageLabel = `Stage 0C · Smart 2-Layer SL Trail (soft SL ${smartSlTelemetry.effectiveSl} · hard SL ${smartSlTelemetry.hardSl} · ${smartSlTelemetry.softAction} · ${smartSlTelemetry.volClass})`;
      } else if (_smartMode === 'enforce') {
        stageCode = 'STAGE_0C_SMART_SL_TRAIL';
        stageLabel = `Stage 0C · Smart 2-Layer SL Trail waiting/armed (SL ${smartSlTelemetry.effectiveSl} · hard ${smartSlTelemetry.hardSl} · ${smartSlTelemetry.reason || smartSlTelemetry.softReason})`;
      } else if (_smartMode === 'shadow' && preTp1Mode === 'off') {
        stageLabel = `Stage 0 · Initial SL Guard · SMART SL SHADOW (${smartSlTelemetry.armed ? `would trail ${smartSlTelemetry.effectiveSl}` : smartSlTelemetry.reason})`;
      }
      smartSlTelemetry = {
        ...smartSlTelemetry,
        engineSl: +candidateSl.toFixed(6),
        requestedMode: _smartRequestedMode,
        liveShadowGated: Boolean(_smartIsLiveRow && _smartRequestedMode === 'enforce'),
      };
    }
  } else if (peakR >= 1.4 || (tp1Touched && peakR >= 1.25)) {
    stageCode = 'STAGE_5_RUNNER_TO_TP2';
    stageLabel = 'Stage 5 · TP1 Locked + Structure Trail → TP2';
    // v21.23.7: chandelier width ab vol-adaptive (LOW 0.45 / NORMAL 0.50 /
    // HIGH 0.65 / EXTREME 0.80; SURGING ×1.15 / FADING ×0.85) — high-vol me
    // 0.50R pullback ROUTINE noise hai tha (TP2 se theek pehle SL hit).
    // Floor TP1 (>= +1.0R) pe hai hi.
    const chandelierTrail = isLong ? peakPrice - profile.stage5ChandelierR * risk : peakPrice + profile.stage5ChandelierR * risk;
    if (smartTakesOver) {
      candidateSl = tightenSl(candidateSl, smartPlan.slPrice);
      stageLabel = `Stage 5 · ${smartPlan.label}`;
    } else {
      candidateSl = tightenSl(candidateSl, tightenSl(t1 > 0 ? t1 : priceAtR(1.0), chandelierTrail));
    }
  } else if (tp1Touched || peakR >= 1.0) {
    stageCode = 'STAGE_4_TP1_LOCKED';
    // v21.23.7: giveback room ab vol-adaptive (LOW 0.40 / NORMAL 0.45 /
    // HIGH 0.55 / EXTREME 0.65) — floor +0.65R as-is.
    const lockR = Math.max(0.65, +(peakR - profile.stage4GivebackR).toFixed(2));
    // v21.24.0 LABEL HONESTY: the old text always said "TP1 Hit (50% Booked)" even
    // when only peakR>=1.0 triggered the stage; on LIVE the exchange TP/SL closes the
    // FULL position (no partial exists), so "% Booked" was never true there.
    const _isLiveRow = String(trade.executionMode || '').toUpperCase() === 'LIVE';
    const _tp1Txt = tp1Touched
      ? (_isLiveRow ? 'TP1 Hit (live: full position, no partial)' : `TP1 Hit (${Math.round(profile.tp1ClosePct * 100)}% Booked)`)
      : 'TP1 pending';
    if (smartTakesOver) {
      stageLabel = `Stage 4 · ${_tp1Txt} · ${smartPlan.label}`;
      candidateSl = tightenSl(candidateSl, smartPlan.slPrice);
    } else {
      stageLabel = `Stage 4 · ${_tp1Txt} · SL Auto-Trailed +${lockR}R`;
      candidateSl = tightenSl(candidateSl, priceAtR(lockR));
    }
  } else if (peakR >= profile.stage3R) {
    stageCode = 'STAGE_3_PROFIT_RATCHET';
    // v21.23.7: pre-TP1 ratchet giveback bhi vol-scaled (stage3 ≤ stage4 har class me).
    // v21.24.0: ENFORCE -> pre-activation ratchet keeps the stage-2 fee-protected curve
    // (v1 jumped to >= +0.45R at only +0.85R peak = inside one ATR of noise).
    const lockR = smartEnforce
      ? Math.max(0.15, +((peakR - 0.35) * 0.65).toFixed(2))
      : Math.max(0.45, +(peakR - profile.stage3GivebackR).toFixed(2));
    stageLabel = smartEnforce
      ? `Stage 3 · Pre-activation Fee-Protected Trail (+${lockR}R)`
      : `Stage 3 · Pre-TP1 Profit Ratchet (+${lockR}R Locked)`;
    candidateSl = tightenSl(candidateSl, priceAtR(lockR));
  } else if (peakR >= profile.stage2R) {
    stageCode = 'STAGE_2_BREAKEVEN_PLUS';
    const lockR = Math.max(0.15, +((peakR - 0.35) * 0.65).toFixed(2));
    stageLabel = `Stage 2 · Fee-Protected Breakeven + Auto-Trail (+${lockR}R Zero-Loss)`;
    const bePlus = isLong ? Math.max(feeFloor, priceAtR(lockR)) : Math.min(feeFloor, priceAtR(lockR));
    candidateSl = tightenSl(candidateSl, bePlus);
  } else if (peakR >= profile.stage1R) {
    stageCode = 'STAGE_1_RISK_HALVED';
    // v21.23.7: early-BE shield bar bhi vol-scaled (stage1R + 0.12) — HIGH/EXTREME
    // vol me BE-lock jaldi lagana whipsaw invite karta tha.
    const beShieldBarR = +(profile.stage1R + 0.12).toFixed(2);
    const lockR = peakR >= beShieldBarR && peakCoveredFee ? 0.05 : Math.max(-0.45, +(peakR - 0.80).toFixed(2));
    stageLabel = peakR >= beShieldBarR && peakCoveredFee
      ? 'Stage 1 · Early Breakeven Shield (Zero-Loss Lock)'
      : 'Stage 1 · Early Profit Shield (Risk Cut 50%+)';
    const shieldPx = peakR >= beShieldBarR && peakCoveredFee
      ? (isLong ? Math.max(feeFloor, priceAtR(0.05)) : Math.min(feeFloor, priceAtR(0.05)))
      : priceAtR(lockR);
    candidateSl = tightenSl(candidateSl, shieldPx);
  } else if (peakR >= profile.stage1EarlyR) {
    stageCode = 'STAGE_1_EARLY_SHIELD';
    stageLabel = 'Stage 1 · Ultra-Fast Micro-Shield (Risk Cut 35%)';
    candidateSl = tightenSl(candidateSl, priceAtR(-0.65));
  }

  // Realtime Trend & Reversal Detection (Bullish <-> Bearish)
  const boardRow = liveCtx.boardRow || null;
  const oppSide = isLong ? 'SHORT' : 'LONG';
  const oppDir = isLong ? -1 : 1;
  const boardTfOpposite = Boolean(
    boardRow?.trendFollow?.available
    && !boardRow.trendFollow.isChop
    && Number(boardRow.trendFollow.dir) === oppDir
    && Math.abs(Number(boardRow.trendFollow.netScore) || 0) >= 35
    && Number(boardRow.trendFollow?.levels?.stTrigDir) === oppDir
  );
  const boardFlipped = Boolean(
    boardRow && (
      (normalizeSide(boardRow.side) === oppSide && (boardRow.triggerFired || Number(boardRow.superScore) >= 65 || boardTfOpposite))
      || (boardRow.context?.dir != null && ((isLong && boardRow.context.dir < 0 && boardRow.triggerDir < 0) || (!isLong && boardRow.context.dir > 0 && boardRow.triggerDir > 0)))
      || (boardTfOpposite && boardRow.dualAligned === true && Number(boardRow.triggerDir) === oppDir)
    )
  );
  // v21.23.6: reversalRisk (trigger.reversalRisk / context.exhausted / opposingFlow) ek
  // RISK HINT hai — CONFIRMED flip NAHI. Strong uptrends me exhaustion flags routine
  // fire karte the; boardFlipped inhe count karke +0.12R pe profit-book kar deta tha
  // jabki price upar hi jata rehta tha (user: "price upar jata rehta hai tab auto close
  // ho raha hai"). Ab ye flags SIRF SL profit-lock tighten karte hain — book NAHI.
  const reversalRiskHint = Boolean(boardRow && (
    boardRow.reversalRisk === true
    || boardRow.trigger?.reversalRisk === true
    || boardRow.context?.exhausted === true
    || boardRow.trigger?.opposingFlow === true
  ));
  // Only evaluate peakGivebackRatio after meaningful favorable excursion (peakR >= 0.45)
  // so microscopic +0.01R entry ticks never trigger a false giveback tighten on newly opened trades.
  const peakGivebackRatio = (peakR >= 0.45 && peakMove > 0)
    ? Math.max(0, (peakMove - favorableMove) / peakMove)
    : 0;
  const givebackR = +(peakR - currentR).toFixed(2); // absolute giveback in R units
  // v21.23.7 VOL-ADAPTIVE PULLBACK TOLERANCE (user: "ek ek baar thoda pull
  // back bhi hota hai" — high-vol me to pullback hi NORMAL hai): book sirf
  // DEEP giveback pe — ratio >= profile.givebackRatioPct% (LOW 42 / NORMAL 45
  // / HIGH 55 / EXTREME 65) AND absolute >= profile.givebackAbsFloorR
  // (LOW 0.25 / NORMAL 0.28 / HIGH 0.38 / EXTREME 0.50R) DONO chahiye.
  // HIGH/EXTREME me ek-candle 45% noise-giveback ab book NAHI karta.
  // v21.24.0: when v2 owns the trail, the noise-aware trailed SL handles pullbacks;
  // the ratio-based "book on 45% giveback" exit was inside the noise band.
  const peakPullbackReversal = !smartTakesOver && !proExitPolicy && peakR >= 0.50 && peakGivebackRatio >= (profile.givebackRatioPct / 100) && givebackR >= profile.givebackAbsFloorR && feeCovered;
  const trailedSlHit = candidateSl > 0 && (isLong ? ltp <= candidateSl : ltp >= candidateSl);
  const slImproved = candidateSl > 0 && currentSl > 0 && Math.abs(candidateSl - currentSl) > 1e-7 && (isLong ? candidateSl > currentSl : candidateSl < currentSl);

  // If mild reversal signal appears before feeCovered (either explicit boardFlipped, or giveback after peakR >= 0.45),
  // defensively tighten SL to -0.35R to prevent full SL hit
  if (!proExitPolicy && (boardFlipped || reversalRiskHint || peakGivebackRatio >= 0.45) && !feeCovered && currentR > -0.30) {
    candidateSl = tightenSl(candidateSl, priceAtR(-0.35));
    stageLabel = `${stageLabel} · Defensive Reversal Tighten`;
  }
  // v21.23.6 REVERSAL-RISK PROFIT-LOCK (tighten ONLY — trade band NAHI hota):
  // exhaustion/opposing-flow hint ke saath profit me ho to SL ko
  // peak − profile.hintGivebackR (LOW/NORMAL 0.50 / HIGH/EXTREME 0.65 —
  // volatile regimes me routine exhaustion flags zyada fire hote hain,
  // isliye lock ko wide rakhna padta hai) pe lock karo (min +0.15R) —
  // giveback protection WITHOUT closing a potentially-still-strong trend.
  // tightenSl monotonic hai — stage locks isse loose nahi hote.
  if (!smartTakesOver && !proExitPolicy && reversalRiskHint && feeCovered && peakR >= 0.45) {
    const hintLockR = Math.max(0.15, +(peakR - profile.hintGivebackR).toFixed(2));
    candidateSl = tightenSl(candidateSl, priceAtR(hintLockR));
    stageLabel = `${stageLabel} · Reversal-Risk Profit-Lock`;
  }

  const reversalConfirmed = Boolean(boardFlipped || peakPullbackReversal || liveCtx.reversalConfirmed);

  // ---------- v21.29.0 [R3 REVERSAL GUARD V2] ----------
  // Tiered, closed-bar-aware. Shadow (default) = telemetry only; enforce on
  // PAPER tightens/exits; LIVE enforce additionally requires liveEnabled.
  const reversalGuardV2 = evaluateReversalGuardV2({
    side, entry, stopLoss: initialSl, ltp, peakPrice, risk,
    tp1Hit: tp1Touched, tp2Hit: tp2Touched,
    boardFlipped, reversalRiskHint,
    closedCandles: liveCtx.closedCandles || null,
    mode: reversalGuardV2Mode(),
    executionMode: trade.executionMode || 'PAPER',
    liveEnabled: liveCtx.liveReversalEnforce === true,
    feeCovered,
    lockR: 0.75,
  });
  if (reversalGuardV2.shouldTighten && reversalGuardV2.tightenSl > 0) {
    candidateSl = tightenSl(candidateSl, reversalGuardV2.tightenSl);
    stageLabel = `${stageLabel} · RV2 ${reversalGuardV2.tierLabel}`;
  }

  // ---------- v21.29.0 [R8 RUNNER AFTER TP2] ----------
  // Default OFF (TP2 closes 100%). PAPER-only enforce; LIVE stays gated
  // behind liveRunner + liveTp1Partial + R0/R1 safety and is reported as
  // shadow, never acted on silently.
  const runnerAfterTp2 = evaluateRunnerAfterTp2({
    mode: runnerAfterTp2Mode(),
    executionMode: trade.executionMode || 'PAPER',
    liveRunner: trade.liveRunner === true,
    liveTp1Partial: _guardCfg?.liveTp1Partial === true,
    liveSafeReduce: liveCtx.liveSafeReduce === true || liveCtx.liveRunnerSafety?.safeReduce === true,
    liveOrderIdempotency: liveCtx.liveOrderIdempotency === true || liveCtx.liveRunnerSafety?.orderIdempotency === true,
    tp2Hit: tp2Touched,
    side, entry, tp1: t1, risk, peakPrice, ltp,
    trailR: clampN(_guardCfg?.runnerTrailR, 0.25, 3, 0.75),
    runnerQtyPct: clampN(_guardCfg?.runnerQtyPct, 5, 50, 25),
    remainingQtyPct: Number(trade.qty) > 0 && trade.remainingQty != null
      ? (Number(trade.remainingQty) / Number(trade.qty)) * 100
      : null,
  });
  const runnerHold = Boolean(runnerAfterTp2.active && !runnerAfterTp2.shouldClose);
  if (runnerHold && runnerAfterTp2.trailSl > 0) {
    candidateSl = tightenSl(candidateSl, runnerAfterTp2.trailSl);
    stageCode = 'STAGE_5_RUNNER_ACTIVE';
    const rider = runnerAfterTp2.remainingQtyPct != null
      ? `Runner ${runnerAfterTp2.remainingQtyPct}% riding`
      : 'Runner riding';
    stageLabel = `Stage 5 · TP2 Hit · ${rider} (trail ${runnerAfterTp2.trailSl})`;
  }

  // ---------- v21.29.0 [R8 STALL EXIT] ----------
  const stallExit = evaluateStallExit({
    mode: stallExitMode(),
    executionMode: trade.executionMode || 'PAPER',
    allowLive: liveCtx.allowLiveStallExit === true,
    openedAt: Number(trade.openedAt ?? trade.openedAtMs) || 0,
    now: Number(liveCtx.now) > 0 ? Number(liveCtx.now) : Date.now(),
    stallMin: clampN(_guardCfg?.stallExitMin, 5, 1440, 45),
    peakR, currentR, t1Hit: tp1Touched, tp2Hit: tp2Touched,
    minPeakR: clampN(_guardCfg?.stallExitMinPeakR, 0, 2, 0.25),
  });

  const effectiveTp2Close = Boolean(tp2Touched && !runnerHold);
  const shouldRunnerExit = Boolean(runnerAfterTp2.shouldClose);
  const shouldReversalGuardClose = Boolean(reversalGuardV2.shouldExit);
  // v21.56+ [PULLBACK-PHASE]: stall only when the phase is FLAT/CONFIRMED —
  // a PULLBACK/RETEST trade is still working (pullback is normal), so a
  // stall cut on it would kill a retest mid-recovery.
  const shouldStallExit = Boolean(stallExit.shouldExit)
    && !['PULLBACK', 'RETEST'].includes(String(_pullbackPhase.phase || '').toUpperCase());

  // PRO: pre-TP1 only a CONFIRMED reversal (board flip / explicit confirmation)
  // can scratch the trade, and only AFTER round-trip fees are covered. A
  // normal pullback never qualifies. Post-TP1 a confirmed reversal exits at
  // the locked fee-BE/TP1 stop - never at a fee loss.
  // v21.54.0 [EXIT CONFIG HONESTY]: `feeAwareReversalExit:false` is the
  // operator's "run to SL / T1 / T2 only" switch. Before this the reversal
  // scratch below ignored the flag and kept closing trades green/early
  // (REVERSAL_FEE_SAFE_EXIT / proPreTp1Scratch) even after it was disabled.
  // Default stays true so legacy callers/tests keep the old behaviour.
  const reversalExitEnabled = liveCtx.feeAwareReversalExit !== false && trade.feeAwareReversalExit !== false;
  const proPreTp1Scratch = reversalExitEnabled && proExitPolicy && !tp1Ladder && reversalConfirmed && feeCovered;
  const proPostTp1Reversal = reversalExitEnabled && proExitPolicy && tp1Ladder && !tp2Touched && reversalConfirmed && feeCovered;
  const legacyReversalProfit = reversalExitEnabled && !proExitPolicy && reversalConfirmed && feeCovered && currentR >= 0.12;
  // A gap through the pre-TP1 trail can land BELOW the fee floor: the stop did
  // its job, but the fill is not provably fee-safe. Label it honestly instead
  // of claiming the untouched initial SL was hit.
  const preTp1TrailFeeGapExit = Boolean(preTp1Telemetry?.armed && trailedSlHit && !feeCovered);
  const shouldBookProfitNow = Boolean(
    effectiveTp1Close
    || effectiveTp2Close
    || shouldRunnerExit
    || shouldReversalGuardClose
    || shouldStallExit
    || proPreTp1Scratch
    || proPostTp1Reversal
    || legacyReversalProfit
    || (trailedSlHit && feeCovered && peakR >= 0.50)
  );
  const shouldExitDefensiveSl = Boolean(trailedSlHit && !shouldBookProfitNow);

  const exitReason = shouldRunnerExit
    ? 'TP2_RUNNER_TRAIL_EXIT'
    : shouldReversalGuardClose
      ? 'REVERSAL_GUARD_V2_EXIT'
      : shouldStallExit
        ? 'STALL_EXIT_NO_PROGRESS'
        : effectiveTp1Close
          ? 'TP1_TARGET_HIT_FULL_PROFIT'
          : effectiveTp2Close
            ? 'TP2_TARGET_HIT_FULL_PROFIT'
          : proPreTp1Scratch
            ? 'PRE_T1_REVERSAL_FEE_SAFE_SCRATCH'
            : proPostTp1Reversal
              ? 'T1_SECURED_REVERSAL_PROFIT_EXIT'
              : legacyReversalProfit
                ? (tp1Touched ? 'T1_BOOKED_REVERSAL_PROFIT_LOCK' : 'PRE_T1_REVERSAL_PROFIT_BOOKED')
                : (trailedSlHit && feeCovered)
                  ? 'TRAILED_SL_PROFIT_BOOKED'
                  : preTp1TrailFeeGapExit
                    ? 'PRE_TP1_TRAIL_FEE_GAP_EXIT'
                    : shouldExitDefensiveSl
                      ? (proExitPolicy ? 'INITIAL_SL_PROTECTIVE_EXIT' : 'TRAILED_SL_PROTECTIVE_EXIT')
                      : null;

  const grossPnl = +(favorableMove * qty).toFixed(4);
  const movePctFromEntry = entry > 0 ? +(((favorableMove / entry) * 100)).toFixed(3) : 0;
  const mfePct = entry > 0 ? +(((peakMove / entry) * 100)).toFixed(3) : 0;
  const roePct = +(movePctFromEntry * (Number(trade.leverage) || 10)).toFixed(2);
  const directionFollowing = currentR >= 0;
  const followThroughVerdict = currentR >= 0.25
    ? `✅ PAKKA ${side} FOLLOWING (+${currentR}R · ${roePct >= 0 ? '+' : ''}${roePct}% ROE)`
    : currentR >= 0
      ? `🟢 ${side} DIRECTION HOLDING (+${currentR}R)`
      : currentR > -0.35
        ? `🟡 NORMAL PULLBACK (${currentR}R · SL Guard Active)`
        : `⚠️ AGAINST ${side} (${currentR}R · SL Watch)`;
  const distToTp1Pct = t1 > 0 && ltp > 0 ? +(((isLong ? (t1 - ltp) : (ltp - t1)) / ltp) * 100).toFixed(2) : null;
  const distToTp2Pct = t2 > 0 && ltp > 0 ? +(((isLong ? (t2 - ltp) : (ltp - t2)) / ltp) * 100).toFixed(2) : null;
  const trendStatus = reversalConfirmed
    ? `⚠️ ${oppSide} REVERSAL DETECTED — ${feeCovered ? 'BOOKING PROFIT NOW' : 'SL TIGHTENED'}`
    : currentR >= 0.25
      ? `✅ ${isLong ? 'BULLISH' : 'BEARISH'} TREND STRONG (${currentR >= 0 ? '+' : ''}${currentR}R)`
      : `📡 ${isLong ? 'BULLISH' : 'BEARISH'} LIVE WATCH (${currentR >= 0 ? '+' : ''}${currentR}R)`;

  return {
    symbol: trade.symbol || null,
    market,
    ccy,
    side,
    orderSide: directionCertificate.orderSide,
    directionCertificate,
    directionBlocked: false,
    entry,
    ltp,
    initialStopLoss: initialSl,
    previousStopLoss: currentSl,
    trailedStopLoss: +candidateSl.toFixed(6),
    slTrailed: slImproved,
    t1,
    t2,
    tp1Hit: tp1Touched,
    tp2Hit: tp2Touched,
    // v21.28.0 [F4]: raw touch vs close-confirmed; ladder uses `tp1LadderActive`.
    tp1Confirmed: tp1CloseConfirmed === true,
    tp1CloseConfirmedKnown: tp1CloseConfirmed !== null,
    tp1ConfirmSource,
    tp1ConfirmedAt: _v3ConfirmAt,
    tp1LadderActive: Boolean(tp1Ladder),
    closeAtTp1,
    tp1FullClose: effectiveTp1Close,
    // v21.29.0 [R0b] missing-candle fallback telemetry (UI + shadow-diff).
    closedCandlesMissing,
    tp1FallbackMode,
    tp1Hold: {
      since: _v3HoldSince || null,
      ticks: _v3HoldTicks,
      eligible: _v3HoldEligible,
      minMs: TP1_FALLBACK_MIN_MS,
      minTicks: TP1_FALLBACK_MIN_TICKS,
    },
    exitPolicyV3: {
      mode: exitV3Mode,
      applied: exitV3Enforce,
      shadow: exitV3Available && !exitV3Enforce,
      tp1Touch: tp1Touched,
      tp1CloseConfirmed,
      tp1ConfirmSource,
      tp1ConfirmedAt: _v3ConfirmAt,
      barsSeen: _v3CandleCheck?.bars ?? 0,
      closedCandlesMissing,
      fallbackMode: tp1FallbackMode,
      fallbackEligible: _v3HoldEligible,
      beBufferR: v3BeBufferR,
      beBufferPrice: v3BeBufferPrice,
      bePlusBufferSl: v3BePlusBufferSl,
      legacyBeSl: _v3LegacyBeSl,
      note: !exitV3Available
        ? 'V3 inactive (proExitPolicy off or EXIT_POLICY_V3=off) — legacy ladder'
        : exitV3Enforce
          ? (tp1CloseConfirmed === true
            ? 'V3 ENFORCE: TP1 close-confirmed → BE+buffer locked'
            : 'V3 ENFORCE: TP1 not close-confirmed → initial SL stands')
          : 'V3 SHADOW: telemetry only — legacy ladder still decides',
    },
    peakPrice: +peakPrice.toFixed(6),
    currentR,
    peakR,
    movePctFromEntry,
    mfePct,
    roePct,
    directionFollowing,
    followThroughVerdict,
    peakGivebackPct: Math.round(peakGivebackRatio * 100),
    feeBreakevenPrice: feeFloor,
    feeCovered,
    peakCoveredFee,
    grossPnl,
    distToTp1Pct,
    distToTp2Pct,
    stageCode,
    stageLabel,
    // v21.26.1 PRO ladder telemetry (UI + logs): pre-TP1 = initial SL only,
    // post-TP1 = fee-BE, >=80% to TP2 = TP1 lock, TP2 = full close.
    proExitPolicy,
    tp2ProgressPct,
    tp2Approach,
    trendStatus,
    reversalDetected: reversalConfirmed,
    shouldBookProfitNow,
    shouldExitDefensiveSl,
    shouldClose: shouldBookProfitNow || shouldExitDefensiveSl,
    exitReason,
    // v21.29.0 [R3/R8] — explicit action flags (callers include these in the
    // close decision without changing legacy `shouldBookProfitNow` semantics).
    shouldReversalGuardClose,
    shouldRunnerExit,
    shouldStallExit,
    // v21.56+ [PULLBACK-PHASE]: phase + evidence for APX/UC-flip/stall gates.
    pullbackPhase: _pullbackPhase,
    reversalGuardV2,
    runnerAfterTp2,
    stallExit,
    // v21.23.7 VOL-ADAPTIVE TELEMETRY — UI + 3s fast loop (b.* stamp) +
    // paper-engine TP1-partial live-sync isii se chalti hain.
    volClass,
    momentumState,
    atrPct: profile.atrPct ?? (Number(trade.atrPct) > 0 ? Number(trade.atrPct) : null),
    t1ClosePct: profile.tp1ClosePct,
    // v21.24.0 SMART TRAIL v2 telemetry (shadow = report only, enforce = acted on)
    trailEngine: smartTakesOver ? 'v2' : 'v1',
    // v21.31.0 pre-TP1 no-loss trail telemetry (null outside the PRO pre-TP1
    // branch: TP1 already locked / TP2 hit / legacy engine).
    preTp1Trail: preTp1Telemetry,
    // v21.53.0 smart 2-layer SL trail telemetry (null outside PRO pre-TP1 branch).
    smartSlTrail: smartSlTelemetry,
    t2Extended,
    t2Extensions: (Number(trade.t2Extensions) || 0) + (t2Extended ? 1 : 0),
    smartTrail: smartCfg ? {
      mode: smartMode,
      active: Boolean(smartPlan?.active),
      slPrice: smartPlan?.slPrice ?? null,
      lockR: smartPlan?.lockR ?? null,
      noiseR: smartPlan?.noiseR ?? null,
      tierFrac: smartPlan?.tierFrac ?? null,
      engineSl: +candidateSl.toFixed(6),
      // Honest comparison field: only meaningful when v1 actually decided
      // (off/shadow). In enforce the engine SL is the v2 SL — never label it v1.
      v1Sl: smartEnforce ? null : +candidateSl.toFixed(6),
      wouldExtendT2: smartExt ? smartExt.newT2 : null,
      wouldExtendBeforeTarget: smartExtBeforeTarget,
    } : null,
    checkedAt: Date.now(),
  };
}

/**
 * v21.29.0 [R0b] caller-side hold bookkeeping. Called by every deep-monitor
 * caller right after evaluateActiveTradeDeepMonitor():
 *   • while the favourable extreme is beyond T1, increment the hold window
 *     (`t1BeyondSince` / `t1BeyondTicks`) — but ONLY when closed candles are
 *     missing and the fallback is enabled;
 *   • once confirmed (candles, stamp, or fallback), persist a one-way
 *     `tp1CloseConfirmedAt` latch so a later candle-cache eviction cannot
 *     silently un-confirm a secured runner.
 * Pure-ish: mutates only the book row (the same object callers persist).
 */
export function stampTp1ConfirmHold(row = {}, deepEval = null, { now = Date.now(), closedCandles = null } = {}) {
  const b = row || {};
  const ev = deepEval || {};
  const mode = tp1ConfirmFallbackMode();
  const missing = !Array.isArray(closedCandles) || closedCandles.length === 0;
  const t1 = Number(ev.t1 ?? b.t1 ?? b.target1 ?? b.tp) || 0;
  const side = normalizeSide(ev.side ?? b.side ?? b.direction);
  const peak = Number(ev.peakPrice) > 0 ? Number(ev.peakPrice) : (Number(b.peakPrice) || 0);
  const touched = Boolean(t1 > 0 && side && peak > 0 && (side === 'LONG' ? peak >= t1 : peak <= t1));
  const confirmed = ev.tp1Confirmed === true;
  const latchAt = Number(b.tp1CloseConfirmedAt) > 0 ? Number(b.tp1CloseConfirmedAt) : null;

  if (touched && !confirmed && latchAt == null && mode === 'tick-hold' && missing) {
    if (!(Number(b.t1BeyondSince) > 0)) {
      b.t1BeyondSince = now;
      b.t1BeyondTicks = 1;
    } else {
      b.t1BeyondTicks = Math.max(0, Number(b.t1BeyondTicks) || 0) + 1;
    }
  } else if (!touched && latchAt == null) {
    // Pulled back before confirmation: the hold window restarts from scratch.
    b.t1BeyondSince = 0;
    b.t1BeyondTicks = 0;
  }

  if (confirmed && latchAt == null) {
    const at = Number(ev.tp1ConfirmedAt) > 0 ? Number(ev.tp1ConfirmedAt) : now;
    b.tp1CloseConfirmedAt = at;
  }
  b.closedCandlesMissing = missing;
  return {
    closedCandlesMissing: missing,
    confirmed: confirmed || Number(b.tp1CloseConfirmedAt) > 0,
    confirmSource: ev.tp1ConfirmSource || (Number(b.tp1CloseConfirmedAt) > 0 ? 'persisted-latch' : 'none'),
    holdSince: Number(b.t1BeyondSince) > 0 ? Number(b.t1BeyondSince) : null,
    holdTicks: Number(b.t1BeyondTicks) || 0,
  };
}

export function updateMtfAutoConfig(patch = {}) {
  const next = _sanitizeCfg({ ...loadMtfAutoConfig(), ...patch, desks: { ...loadMtfAutoConfig().desks, ...(patch.desks || {}) } });
  _cfg = next;
  _cfgSavedAt = Date.now();
  _save(CFG_FILE(), { ...next, updatedAt: _cfgSavedAt });
  _logEvent('config', `config updated — ${JSON.stringify({ enabled: next.enabled, liveEntryPaused: next.liveEntryPaused, mode: next.mode, minScore: next.minScore, riskPerTradeINR: next.riskPerTradeINR, riskPerTradePct: next.riskPerTradePct, maxLeverage: next.maxLeverage, maxWalletDeployPct: next.maxWalletDeployPct, dailyLossPct: next.dailyLossPct, maxPositionsINR: next.maxPositionsINR, maxTradesPerDay: next.maxTradesPerDay, consecutiveLossPauseAfter: next.consecutiveLossPauseAfter, consecutiveLossPauseMin: next.consecutiveLossPauseMin, riskCapsAcknowledged: next.riskCapsAcknowledged })}`);
  return next;
}

/**
 * v21.54.1 [OPERATOR QUOTA RESET]: give the current day a fresh auto-trade
 * quota WITHOUT deleting or rewriting trade history. Rows that already
 * consumed today's quota are marked `quotaResetWaived` — they stay in the book
 * (closed history, PnL, ledger intact) but no longer count toward the cap.
 * Open positions and all other gates (max open positions, cooldowns, loss
 * pausing, live-arm) are untouched.
 */
export function resetMtfAutoQuota(now = Date.now()) {
  const ts = Number(now) || Date.now();
  const st = _loadState();
  const cfg = loadMtfAutoConfig();
  const liveSession = String(cfg.executionMode || '').toLowerCase() === 'live';
  let waived = 0;
  for (const b of st.book || []) {
    if (!b || b.quotaResetWaived === true) continue;
    if (!isSessionQuotaEntry(b, liveSession)) continue;
    if (b.dayKey !== dayKeyFor(b.market, new Date(ts))) continue;
    b.quotaResetWaived = true;
    b.quotaResetWaivedAt = ts;
    waived += 1;
  }
  st.dayCount = 0;
  st.quotaResetAt = ts;
  _state = st;
  _persistState();
  const cap = Number(cfg.maxTradesPerDay) || 0;
  _logEvent('quota-reset', `operator quota reset — ${waived} row(s) waived for today; auto quota 0/${cap > 0 ? cap : '∞'} (history kept, open trades untouched)`);
  return { ok: true, at: ts, waived, dayCount: 0, maxTradesPerDay: cap };
}

export function setMtfAutoEnabled(enabled) {
  const on = Boolean(enabled);
  const next = updateMtfAutoConfig({ enabled: on });
  // v21.23.18 [EXPLICIT RE-ARM = FRESH RETRY]: creds/arming fix karne ke baad
  // user jab LIVE dobara ON karta hai, purana failed-LIVE per-symbol backoff
  // (5m→4h) ELITE entry ko ghanton tak block nahi karega. Fail hua to naya
  // escalating backoff phir lagega (thrash protection intact).
  if (on) {
    const st = _loadState();
    if (st.failedLiveAttempts && Object.keys(st.failedLiveAttempts).length > 0) {
      st.failedLiveAttempts = {};
      _persistState();
    }
  }
  return next;
}
export function mtfAutoEnabled() { return !!loadMtfAutoConfig().enabled; }

// ---------------- state ----------------
function _loadState() {
  if (_state) return _state;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { raw = {}; }
  _state = {
    day: raw.day || null,
    dayCount: Number(raw.dayCount) || 0,
    perSymbolLast: raw.perSymbolLast && typeof raw.perSymbolLast === 'object' ? raw.perSymbolLast : {},
    // v21.58: trend-flip pause stamps { SYM: untilMs } — set by
    // strongAutoCandidates consumers when a flip is detected.
    flipPauses: raw.flipPauses && typeof raw.flipPauses === 'object' ? raw.flipPauses : {},
    // v21.23.10 [THRASH-CURE]: failed-LIVE-attempt per-symbol backoff map
    // { SYM: { at, count, reason } } — pehle reject hone par KOI bhi
    // cooldown/backoff stamp nahi hota tha (perSymbolLast sirf SUCCESS par
    // likha jata tha + live+flat bypass use wipe bhi kar deta tha) → teen
    // loops (10s probe / 15s recheck / 60s sweep) same symbol ko har ~10s
    // retry karte the (live-probe: 44 reject events + 46 phantom paper
    // trades minutes me). Ab escalating backoff: 5m → 10m → 20m → cap 240m.
    failedLiveAttempts: raw.failedLiveAttempts && typeof raw.failedLiveAttempts === 'object' ? raw.failedLiveAttempts : {},
    // v21.29.0 [R11] — per-filter shadow observations (bounded samples inside).
    // Persisted so a restart does not erase the evidence trail.
    shadowStats: raw.shadowStats && typeof raw.shadowStats === 'object' ? raw.shadowStats : {},
    book: Array.isArray(raw.book) ? raw.book.slice(-100) : [],
    events: Array.isArray(raw.events) ? raw.events.slice(-MAX_EVENTS) : [],
    lastTick: raw.lastTick || null,
    updatedAt: Number(raw.updatedAt) || null,
  };
  // v21.51.0 [GEOMETRY QUARANTINE]: an OPEN row with a wrong-side stop can
  // never be managed — the monitor would close it at a fabricated loss on the
  // first tick. Quarantine it on load (row kept for audit, never deleted).
  try {
    let changed = false;
    for (const b of _state.book) {
      if (b.status !== 'OPEN') continue;
      const err = ticketGeometryError({
        side: b.side, entry: b.entry, stopLoss: b.stopLoss, initialStopLoss: b.initialStopLoss, t1: b.t1, t2: b.t2,
      });
      if (!err) continue;
      b.status = 'CLOSED';
      b.closeReason = 'GEOMETRY_QUARANTINE';
      b.closedAt = Date.now();
      b.syncError = String(err).slice(0, 200);
      b.pnl = null;
      changed = true;
    }
    if (changed) _state.updatedAt = Date.now();
  } catch { /* never block boot on the audit */ }
  return _state;
}
function _persistState() {
  const st = _loadState();
  st.updatedAt = Date.now();
  _save(STATE_FILE(), st);
}

function _logEvent(kind, text, extra = null) {
  const st = _loadState();
  st.events.push({ at: Date.now(), kind, text, ...(extra ? { extra } : {}) });
  if (st.events.length > MAX_EVENTS) st.events = st.events.slice(-MAX_EVENTS);
  _persistState();
}

export function recordSniperEvent(kind, text, extra = null) {
  return _logEvent(kind || 'sniper-trigger', text, extra);
}

const _lastPullbackHeldLogAt = new Map();
function _logPullbackHeldOnce(symbol, side, text, now = Date.now()) {
  const k = `${String(symbol || '').toUpperCase()}|${String(side || '').toUpperCase()}`;
  const prev = _lastPullbackHeldLogAt.get(k) || 0;
  if (now - prev < 180_000) return false;
  _lastPullbackHeldLogAt.set(k, now);
  _logEvent('pullback-held', text);
  return true;
}

/**
 * Day rollover. GLOBAL quota ka canonical day = IST day (India desk primary;
 * crypto 24×7 hai magar daily-quota discipline IST din par hi rakhna saaf hai).
 * Per-DESK counting book rows ke apne market dayKey (INDIA=IST / CRYPTO=UTC)
 * se hoti hai — isliye ek desk ka midnight doosre ka counter nahi udaata.
 */
function _rollDayIfNeeded() {
  const st = _loadState();
  const key = istDayKey();
  if (st.day !== key) {
    // If there was no previous day stamp we are likely pre-restore/first run.
    // Do not write a default empty state before durable restore gets a chance
    // to hydrate the real one; the caller's entry persist will store the day.
    const hadDay = st.day != null;
    st.day = key;
    st.dayCount = 0;
    st.perSymbolLast = {};
    st.flipPauses = {};
    st.failedLiveAttempts = {}; // v21.23.10: naya din = naya backoff episode
    // v21.35.0 [F-6 BOOK BLOAT]: st.book runtime me kabhi trim NAHI hota tha
    // (sirf disk-load par slice(-100) — v21.25 pehle ka) aur har _logEvent
    // poora book persist karta hai. Hafton ke uptime ke baad O(n) JSON writes
    // + memory bloat. Day-rollover par: saari OPEN rows + last 200 CLOSED
    // hi rakho (closed history journal/ledger me waise bhi permanent hai;
    // OPEN rows kabhi drop nahi — restart-safe trade state).
    if (hadDay && Array.isArray(st.book) && st.book.length > 220) {
      const openRows = st.book.filter(b => b && String(b.status || '') !== 'CLOSED');
      const closedTail = st.book.filter(b => b && String(b.status || '') === 'CLOSED').slice(-200);
      st.book = [...openRows, ...closedTail].sort((x, y) => Number(x?.openedAt || 0) - Number(y?.openedAt || 0));
    }
    if (hadDay) _persistState();
  }
  return st;
}

// ---------------- v21.23.10 [THRASH-CURE] failed-LIVE-attempt backoff ----------------
// User symptom: "live mode pe not working" — engine LIVE order attempt karta
// hai, reject hota hai (creds absent / India not armed / exchange error), KUCH
// bhi stamp nahi hota, aur 10s/15s/60s teen loops phir wahi attempt dohrate
// hain. Fix: har failed live-attempt par per-symbol ESCALATING backoff
// (5m→10m→20m→40m… cap 4h). SUCCESS kabhi backoff nahi lagata. In-flight
// transient lock backoff nahi lagata. Map persisted (restart-safe) + day
// rollover par reset. Probe loop isLiveAttemptBackoffActive() consult karta
// hai, candidates pool blocker ke roop me padhta hai.
const LIVE_FAIL_BACKOFF_BASE_MS = 5 * 60_000;
const LIVE_FAIL_BACKOFF_MAX_MS = 240 * 60_000;
const LIVE_FAIL_EPISODE_RESET_MS = 6 * 3600_000;
function _liveFailBackoffMs(count) {
  const n = Math.max(1, Number(count) || 1);
  return Math.min(LIVE_FAIL_BACKOFF_MAX_MS, LIVE_FAIL_BACKOFF_BASE_MS * Math.pow(2, n - 1));
}
export function isLiveAttemptBackoffActive(symbol, now = Date.now()) {
  const f = _loadState().failedLiveAttempts?.[String(symbol || '').toUpperCase()];
  if (!f) return false;
  return _liveFailBackoffMs(f.count) - (now - Number(f.at || 0)) > 0;
}
function _stampLiveAttemptFailure(sym, reason, now = Date.now()) {
  const st = _loadState();
  if (!st.failedLiveAttempts || typeof st.failedLiveAttempts !== 'object') st.failedLiveAttempts = {};
  const key = String(sym || '').toUpperCase();
  if (!key) return;
  const prev = st.failedLiveAttempts[key];
  const prevAt = Number(prev?.at || 0);
  // 6h se purani failure = naya episode (count reset) — transient glitch
  // purane din ka count carry nahi karta.
  const count = (prev && now - prevAt < LIVE_FAIL_EPISODE_RESET_MS) ? (Number(prev.count) || 0) + 1 : 1;
  st.failedLiveAttempts[key] = { at: now, count, reason: String(reason || '').slice(0, 160) };
  const keys = Object.keys(st.failedLiveAttempts);
  if (keys.length > 64) for (const k of keys.slice(0, keys.length - 64)) delete st.failedLiveAttempts[k];
  _persistState();
  _logEvent('live-backoff', `LIVE attempt failed on ${key} → backoff ${Math.round(_liveFailBackoffMs(count) / 60000)}m (attempt #${count}: ${String(reason || '').slice(0, 120)})`);
}
// v21.23.10 [PHANTOM-TRADE-CURE]: failed live-attempt ka paper-mirror rollback
// ab CLOSE nahi — VOID hai. Pehle har reject ek 2ms-lived paper trade mint
// karta tha (openPaperTrade → closePaperTrade rollback) jo round-trip COSTS
// book karta tha (live-probe: 46 fake MANUAL closes, net −₹2,206 poison in
// paper track-record + stats). voidPaperTrade row ko bina cost/journal ke
// hata deta hai; legacy fallback close sirf tab jab void available na ho.
function _voidRollbackPaperTrade(paper, res, quotes) {
  if (res?.trade?.id == null) return;
  if (typeof paper.voidPaperTrade === 'function') {
    try { paper.voidPaperTrade(res.trade.id); } catch { /* ignore */ }
    return;
  }
  if (typeof paper.closePaperTrade === 'function') {
    try { paper.closePaperTrade(res.trade.id, quotes); } catch { /* ignore */ }
  }
}

// ---------------- symbol normalization ----------------
/** Board symbols come as base tickers (BTC) or namespaced (FUT_BTC) —
 *  paper engine ko plain base chahiye. INDIA symbols pass untouched. */
export function normalizeLinkSymbol(symbol, market) {
  let s = String(symbol || '').toUpperCase().trim();
  if (String(market || '').toUpperCase() === 'INDIA') return s;
  s = s.replace(/^(FUT_|GLOB_)/, '');
  // v21.16.0 FIX (test-caught): CoinDCX/Binance spot symbols separator ke
  // BINA bhi aate hain (BTCUSDT) — pehla regex sirf '-USDT' pakadta tha,
  // isliye paper engine ko 'BTCUSDT' jaata jo quote-map me nahi milta.
  const m = s.match(/^([A-Z0-9]{2,10}?)(USDT|USDC|INR|USD)$/);
  if (m && m[1].length >= 2) return m[1];
  return s.replace(/[-_](USDT|USDC|INR|USD)$/, '');
}

// ---------------- open book helpers ----------------
export function isGenuinelyTradedEntry(b, cfg = loadMtfAutoConfig()) {
  if (!b || b.status !== 'OPEN') return false;
  if (b.untradedFallback === true || b.traded === false || b.liveSkipped === true) return false;
  if (b.openedInLiveMode === true && b.executionMode !== 'LIVE' && !b.liveOrderId && !b.livePositionId) return false;
  if (String(cfg?.executionMode || 'paper').toLowerCase() === 'live') {
    // When Auto-Trade is in LIVE mode, untraded fallback rows without a real order/position id or explicit paper test id are excluded
    if (b.executionMode === 'LIVE' || b.liveOrderId || b.livePositionId || b.fullControl === true) return true;
    // Allow explicit paper entries opened during paper mode in tests only if they weren't failed live fallbacks
    if (b.paperId != null && !b.openedInLiveMode) return true;
    return false;
  }
  return Boolean(b.executionMode === 'LIVE' || b.liveOrderId || b.livePositionId || b.paperId != null || b.traded === true);
}

/**
 * v21.23.18 [PAPER != LIVE SESSION]: ek book me PAPER test rows aur LIVE
 * exchange rows dono rehte hain. LIVE session ke hard gates (1-session lock,
 * day quota, notional budget, open-symbol lock, post-success cooldown) sirf
 * LIVE rows count karne chahiye — warna ek open PAPER test trade REAL ELITE
 * live entry ko indefinitely block kar deta hai ("LIVE ON par trade nahi
 * lagta"). PAPER rows monitoring ke liye book me rehte hain (SL/TP deep
 * monitor unhe pehle ki tarah manage karta hai), bas live gates nahi khaate.
 */
export function isLiveSessionEntry(b) {
  if (!b) return false;
  if (String(b.executionMode || '').toUpperCase() === 'LIVE') return true;
  if (b.liveOrderId || b.livePositionId) return true;
  return false;
}

/**
 * v21.25.1 [MANUAL PAPER != AUTO QUOTA]: sirf AUTO engine ki entries daily
 * trades quota consume karti hain. Manual board ke 🧪 PAPER clicks practice
 * hain (real-money budget nahi) — unhe quota me ginne se 3 paper tests poora
 * din auto engine ko block kar dete the, chahe ek bhi auto trade na hua ho.
 *
 * LIVE rows hamesha quota count karte hain (real exchange execution). PAPER
 * rows sirf tab jab unhe auto engine ne khola ho (`openedBy:'AUTO'`/autoTrade)
 * — manual paper rows monitoring me rehte hain, par quota nahi khaate.
 */
export function isAutoQuotaEntry(b) {
  if (!b) return false;
  if (isLiveSessionEntry(b)) return true;
  return b.openedBy === 'AUTO' || b.autoTrade === true || b.autoEngine === true;
}

/** Session-aware quota row filter shared by the tick and UC flip-reverse. */
export function isSessionQuotaEntry(b, isLiveSession = false) {
  // v21.54.1 [OPERATOR QUOTA RESET]: rows waived by an explicit reset keep
  // their full history (status/pnl/ledger) but stop consuming today's quota.
  if (b && b.quotaResetWaived === true) return false;
  return isLiveSession ? isLiveSessionEntry(b) : isAutoQuotaEntry(b);
}

export function purgeUntradedBookEntries() {
  const st = _loadState();
  let purged = 0;
  const now = Date.now();
  for (const b of st.book) {
    if (b.status !== 'OPEN') continue;
    const isUntraded = b.untradedFallback === true
      || b.traded === false
      || b.liveSkipped === true
      || (b.openedInLiveMode === true && b.executionMode !== 'LIVE' && !b.liveOrderId && !b.livePositionId)
      || (!b.liveOrderId && !b.livePositionId && b.paperId == null && b.traded !== true);
    if (isUntraded) {
      b.status = 'CLOSED';
      b.closeReason = 'PURGED_UNTRADED_ENTRY';
      b.closedAt = now;
      purged += 1;
    }
  }
  if (purged > 0) _persistState();
  return purged;
}

function _openLinked() {
  purgeUntradedBookEntries();
  const cfg = loadMtfAutoConfig();
  return _loadState().book.filter(b => isGenuinelyTradedEntry(b, cfg));
}
/**
 * Lightweight open-count used by background loops. Deliberately does NOT run
 * the deep monitor: the old `mtfAutoStatus()?.openCount` call evaluated every
 * position with a stale book LTP and could persist a rolling-TP2 extension
 * before the fresh-quote pass had a chance to act on it.
 */
export function mtfAutoOpenCount(market = null) {
  const open = _openLinked();
  if (market == null) return open.length;
  const m = String(market).toUpperCase();
  return open.filter(b => String(b.market || b.execMarket || '').toUpperCase() === m).length;
}

/**
 * Lightweight open-book projection for background loops that only need
 * symbol/market (direction-lock sweep, fast entry probe). Runs the same
 * genuine-entry filter as mtfAutoOpenCount, but never the deep monitor.
 */
export function mtfAutoOpenRows() {
  return _openLinked().map(b => ({
    symbol: b.symbol,
    market: b.market,
    execMarket: b.execMarket,
    side: b.side,
    status: b.status,
  }));
}

/**
 * Acknowledge that the current target2 is now live on the exchange. Only
 * clears `tpSyncPending`; a stale acknowledgement (target moved meanwhile)
 * is refused so a failed exchange call can never mask a newer target.
 */
export function markAutoTradeTpSynced({ symbol = null, paperId = null, t2 = null, exchange = false } = {}) {
  const st = _loadState();
  const wantT2 = Number(t2);
  const sym = String(symbol || '').toUpperCase();
  const b = st.book.find((x) => {
    if (x.status !== 'OPEN') return false;
    if (paperId != null && x.paperId != null && String(x.paperId) === String(paperId)) return true;
    return Boolean(sym) && String(x.symbol || '').toUpperCase() === sym;
  });
  if (!b) return { ok: false, error: 'open trade not found' };
  const currentT2 = Number(b.t2);
  if (wantT2 > 0 && currentT2 > 0 && Math.abs(currentT2 - wantT2) > 1e-9) {
    return { ok: false, error: 'target moved since sync request', target2: currentT2 };
  }
  if (exchange) b.lastExchangeTp = wantT2 > 0 ? wantT2 : (currentT2 > 0 ? currentT2 : null);
  b.tpSyncPending = false;
  b.lastTpSyncAt = Date.now();
  _persistState();
  return { ok: true, trade: b };
}

/**
 * v21.24.0 STOP-INTEGRITY: acknowledge that the book's trailed SL is now
 * armed on the exchange. A stale ack (book SL moved meanwhile) is refused, so
 * a slow exchange response can never mask a newer, tighter trail.
 */
export function markAutoTradeSlSynced({ symbol = null, paperId = null, stopLoss = null, exchange = false } = {}) {
  const st = _loadState();
  const sym = String(symbol || '').toUpperCase();
  const b = st.book.find((x) => {
    if (x.status !== 'OPEN') return false;
    if (paperId != null && x.paperId != null && String(x.paperId) === String(paperId)) return true;
    return Boolean(sym) && String(x.symbol || '').toUpperCase() === sym;
  });
  if (!b) return { ok: false, error: 'open trade not found' };
  const wantSl = Number(stopLoss);
  const bookSl = Number(b.trailedStopLoss ?? b.stopLoss);
  if (wantSl > 0 && bookSl > 0 && Math.abs(bookSl - wantSl) / bookSl > 0.0005) {
    return { ok: false, error: 'stop moved since sync request', trailedStopLoss: bookSl };
  }
  if (exchange) b.lastExchangeSl = wantSl > 0 ? wantSl : (bookSl > 0 ? bookSl : null);
  b.slSyncPending = false;
  b.slNextRetryAt = 0;
  b.lastSlSyncAt = Date.now();
  _persistState();
  return { ok: true, trade: b };
}

/**
 * v21.28.0 [F5 RETRY SPACING]: a create_tpsl push can be ACCEPTED while the
 * read-back is still unverified. Retrying on the next 3s/60s pass would stack
 * duplicate TP/SL orders on CoinDCX (replace-vs-stack behaviour is still
 * [VERIFY-LIVE]). This keeps the retry pending but spaces it out.
 */
export function markAutoTradeSlRetry({ symbol = null, paperId = null, retryAfterMs = 60_000, reason = null, now = Date.now() } = {}) {
  const st = _loadState();
  const sym = String(symbol || '').toUpperCase();
  const b = st.book.find((x) => {
    if (x.status !== 'OPEN') return false;
    if (paperId != null && x.paperId != null && String(x.paperId) === String(paperId)) return true;
    return Boolean(sym) && String(x.symbol || '').toUpperCase() === sym;
  });
  if (!b) return { ok: false, error: 'open trade not found' };
  const waitMs = Math.max(4_500, Number(retryAfterMs) || 60_000);
  b.slSyncPending = true;
  b.slNextRetryAt = Number(now) + waitMs;
  b.slLastSyncError = reason ? String(reason).slice(0, 180) : null;
  _persistState();
  return { ok: true, trade: b, retryAt: b.slNextRetryAt };
}

function _openNotionalINR(liveOnly = false) {
  const open = _openLinked();
  const rows = liveOnly ? open.filter(isLiveSessionEntry) : open;
  return rows.reduce((a, b) => a + (Number(b.notional) || 0), 0);
}

/**
 * v21.24.0 PHASE 0 — realized PnL for a desk's OWN current trade-day.
 * Book rows already carry `dayKey` (INDIA=IST / CRYPTO=UTC), so a quota reset
 * can never mix yesterday's loss into today's cap (or vice versa).
 */
function _dailyRealizedPnlForMarket(market, liveOnly = false, now = Date.now()) {
  const m = String(market || '').toUpperCase();
  if (!m) return 0;
  const dk = dayKeyFor(m, new Date(now));
  return _loadState().book.reduce((sum, b) => {
    if (String(b.status || '').toUpperCase() !== 'CLOSED') return sum;
    if (String(b.market || '').toUpperCase() !== m) return sum;
    if (b.dayKey !== dk) return sum;
    if (liveOnly && !isLiveSessionEntry(b)) return sum;
    const pnl = Number(b.pnl);
    return Number.isFinite(pnl) ? sum + pnl : sum;
  }, 0);
}

/**
 * v21.23.6: last SUCCESSFUL close epoch (persisted book se — restart-safe).
 * Successful = net pnl > 0 YA exchange ne position band ki jab wo >=0.5R
 * profit stage me thi (native TP/trailed-SL fills jahan row pnl null rehta
 * hai — EXCHANGE_POSITION_CLOSED). PURGED rows kabhi count nahi hote.
 */
function _lastProfitCloseAt(liveOnly = false) {
  const st = _loadState();
  let at = 0;
  for (const b of st.book) {
    if (b.status !== 'CLOSED' || !Number(b.closedAt)) continue;
    // v21.23.18: LIVE post-success cooldown sirf LIVE closes se — paper test
    // ka profit-mirror real live re-entry ko 5 min block nahi karega.
    if (liveOnly && !isLiveSessionEntry(b)) continue;
    const reason = String(b.closeReason || '');
    const success = Number(b.pnl) > 0
      || reason.includes('PROFIT')
      || (reason === 'EXCHANGE_POSITION_CLOSED' && Number(b.peakR) >= 0.5);
    if (success) at = Math.max(at, Number(b.closedAt));
  }
  return at;
}
/**
 * v21.22.0 FULL CONTROL OF COINDCX ACTIVE POSITIONS:
 * Adopts and syncs real active CoinDCX Futures positions into the Auto-Trade Deep Monitor
 * (`_state.book`) so the 15s Deep Monitor takes 100% control of SL trailing (Stage 0 -> Stage 5),
 * TP1/TP2 profit booking, and Bullish/Bearish Reversal profit-booking on the exchange.
 * Also closes any stale crypto LIVE book rows that are no longer open on CoinDCX.
 */
export function syncCoinDcxActivePositionsToDeepMonitor(activePositions = [], opts = {}) {
  const cfg = loadMtfAutoConfig();
  _rollDayIfNeeded();
  purgeUntradedBookEntries();
  const st = _loadState();
  const now = Number(opts.now) || Date.now();
  const fxRate = clampN(opts.fx ?? cfg.inrPerUsdt, 40, 150, 106);
  // v21.36.11 [SYMBOL-FORM CANONICALISATION]: book rows, observed exchange
  // symbols and flat proof must all use ONE spelling. `B-XAG_USDT`,
  // `XAGUSDT` and `XAG` are the same position; a mismatch here could either
  // hide a live exchange row (false close) or strand a closed row.
  const _normSym = (s) => String(normalizeLinkSymbol(s, 'CRYPTO') || '').toUpperCase().replace(/^B-/, '');
  const activeSymSet = new Set();
  // v21.36.10 [FALSE-CLOSE FIREWALL]: exchange rows with activePos != 0 whose
  // avgPrice/markPrice is momentarily missing are still OPEN positions. They
  // may be absent from the normalised adoption list (qty/entry validation)
  // but MUST protect the existing book row from a false EXCHANGE_POSITION_CLOSED.
  const observedActiveSymSet = new Set(
    (Array.isArray(opts.observedActiveSymbols) ? opts.observedActiveSymbols : [])
      .map(_normSym)
      .filter(Boolean),
  );
  const synced = [];
  let changed = false;

  for (const pos of (Array.isArray(activePositions) ? activePositions : [])) {
    const rawSym = pos.symbol || String(pos.pair || '').replace(/^B-/, '').replace(/_USDT$/i, '');
    const sym = _normSym(rawSym);
    const qty = Math.abs(Number(pos.qty ?? pos.activePos) || 0);
    const entry = Number(pos.entry ?? pos. entryPrice ?? pos.avgPrice) || 0;
    if (!sym || !(qty > 0) || !(entry > 0)) continue;

    activeSymSet.add(sym);
    // v21.25.0 [ACTIVEPOS AUTHORITY]: exchange position sign is the truth.
    // Declared `pos.side` is secondary; a conflict is logged and the sign
    // wins. Unknown/missing side is NEVER coerced to LONG — adoption skips.
    const posSide = resolveActivePosSide({
      activePos: pos.activePos ?? pos.positionAmt,
      side: pos.side,
    });
    if (!posSide.side) {
      _logEvent('direction-block', `⛔ COINDCX ADOPTION SKIP ${sym}: ${posSide.reason} — position exchange par hai par side certify nahi ho sakti (no silent LONG)`);
      continue;
    }
    if (posSide.conflict) {
      _logEvent('direction-mismatch', `⚠️ COINDCX SIDE MISMATCH ${sym}: ${posSide.reason} — activePos sign authoritative, declared side discarded`);
    }
    const side = posSide.side;
    const isLong = side === 'LONG';
    const leverage = Math.max(1, Number(pos.leverage) || computeMtfWalletLeverage(cfg.walletAmountINR, cfg));
    const ltp = Number(pos.ltp ?? pos.markPrice ?? entry) || entry;
    const defaultRiskPct = 0.012; // 1.2% protective stop if position had no SL set
    const rawPosSl = Number(pos.stopLoss ?? pos.sl) > 0 ? Number(pos.stopLoss ?? pos.sl) : null;
    // v21.25.0: exchange-supplied levels must obey the authoritative side;
    // a wrong-side SL/TP is ignored (synthesized protective level instead).
    const posSlValid = rawPosSl != null && (isLong ? rawPosSl < entry : rawPosSl > entry);
    // v21.28.0 [F9 PROTECTION ARMING]: only an exchange-reported SL proves
    // native protection. `pos.stopLoss` may be journal/synthesized upstream.
    // Legacy callers/tests without the `exchangeSl` field keep the old contract.
    const hasExchangeSlField = Object.prototype.hasOwnProperty.call(pos, 'exchangeSl');
    const exchangeSlKnown = hasExchangeSlField
      ? (Number(pos.exchangeSl) > 0 ? Number(pos.exchangeSl) : null)
      : (posSlValid ? rawPosSl : null);
    const initialSl = posSlValid
      ? rawPosSl
      : +(isLong ? entry * (1 - defaultRiskPct) : entry * (1 + defaultRiskPct)).toFixed(6);
    const riskUnit = Math.max(entry * 0.004, Math.abs(entry - initialSl));
    const rawPosT1 = Number(pos.t1 ?? pos.tp1 ?? pos.tp) > 0 ? Number(pos.t1 ?? pos.tp1 ?? pos.tp) : null;
    const t1 = rawPosT1 != null && (isLong ? rawPosT1 > entry : rawPosT1 < entry)
      ? rawPosT1
      : +(isLong ? entry + 1.25 * riskUnit : entry - 1.25 * riskUnit).toFixed(6);
    const rawPosT2 = Number(pos.t2 ?? pos.tp2 ?? pos.tp) > 0 ? Number(pos.t2 ?? pos.tp2 ?? pos.tp) : null;
    const t2 = rawPosT2 != null && (isLong ? rawPosT2 > t1 : rawPosT2 < t1)
      ? rawPosT2
      : +(isLong ? entry + 2.4 * riskUnit : entry - 2.4 * riskUnit).toFixed(6);

    // v21.36.11 [SYMBOL-FORM CANONICALISATION]: match by the canonical base
    // so a legacy `XAGUSDT` row is re-anchored (one book row per exchange
    // position), never duplicated under a second spelling. Canonicalise the
    // stored symbol in place after the match.
    const existing = st.book.find(b => b.status === 'OPEN' && b.market === 'CRYPTO' && _normSym(b.symbol) === sym);
    if (existing) {
      existing.symbol = sym;
      existing.executionMode = 'LIVE';
      existing.traded = true;
      existing.fullControl = true;
      existing.untradedFallback = false;
      if (pos.positionId || pos.exchangePositionId || pos.id) {
        existing.livePositionId = String(pos.positionId || pos.exchangePositionId || pos.id);
      }
      if (pos.orderId || pos.exchangeOrderId) {
        existing.liveOrderId = String(pos.orderId || pos.exchangeOrderId);
      }
      if (pos.pair) existing.pair = String(pos.pair);
      existing.qty = qty;
      // v21.28.0 [F2]: TP1 partial size is a fraction of the qty at adoption;
      // never overwrite it on later re-syncs.
      if (!(Number(existing.originalQty) > 0)) existing.originalQty = qty;
      existing.entry = entry;
      existing.leverage = leverage;
      if (ltp > 0) existing.ltp = ltp;
      // v21.25.0 [SIDE-SYNC CORRECTION]: agar book row ka stored side exchange
      // ke activePos sign se ulta hai to row ko correct karo — warna SHORT
      // position LONG ki tarah trail hoti hai (SL-hit logic inverted).
      let sideResynced = false;
      if (existing.side !== side) {
        sideResynced = true;
        _logEvent('direction-mismatch', `⚠️ BOOK SIDE CORRECTED ${sym}: ${existing.side || 'unknown'} → ${side} (activePos ${posSide.rawActivePos ?? '—'} authoritative)`);
        existing.side = side;
        existing.peakPrice = isLong ? Math.max(entry, ltp) : Math.min(entry, ltp);
        existing.deepMonitorStage = 'STAGE_0_INITIAL_GUARD';
        existing.deepMonitorLabel = 'Stage 0 · Initial SL Guard (side re-synced)';
        existing.trendStatus = `📡 ${isLong ? 'BULLISH' : 'BEARISH'} SIDE RE-SYNCED (${side})`;
        existing.t1Hit = false;
        existing.trailedStopLoss = initialSl;
        existing.lastExchangeSl = null;
        // v21.28.0 [F9]: a corrected side invalidates any previously armed
        // stop/target polarity — both must be re-armed before being trusted.
        existing.slSyncPending = true;
        existing.tpSyncPending = true;
        existing.slNextRetryAt = 0;
        existing.t1PartialBooked = false;
        existing.t1PartialBookedAt = null;
        existing.t1PartialNextRetryAt = 0;
        existing.t1PartialLastError = null;
        existing.t1PartialAmbiguous = false;
      }
      // Polarity repair: a level on the wrong side of entry can never be a
      // valid SL/target — replace with the exchange-derived protective levels.
      const slWrong = !(existing.stopLoss > 0) || (isLong ? existing.stopLoss >= entry : existing.stopLoss <= entry);
      if (slWrong) {
        existing.stopLoss = initialSl;
        existing.initialStopLoss = initialSl;
        existing.trailedStopLoss = initialSl;
      }
      if (!(existing.initialStopLoss > 0)) existing.initialStopLoss = initialSl;
      const initSlWrong = isLong ? existing.initialStopLoss >= entry : existing.initialStopLoss <= entry;
      if (initSlWrong) existing.initialStopLoss = existing.stopLoss;
      if (!(existing.trailedStopLoss > 0)) existing.trailedStopLoss = existing.stopLoss;
      const t1Wrong = !(existing.t1 > 0) || (isLong ? existing.t1 <= entry : existing.t1 >= entry);
      if (t1Wrong) existing.t1 = t1;
      const t2Wrong = !(existing.t2 > 0) || (isLong ? existing.t2 <= existing.t1 : existing.t2 >= existing.t1);
      if (t2Wrong) existing.t2 = t2;
      // v21.28.0 [F9 PROTECTION ARMING]: exchange read-back is authoritative.
      // When CoinDCX reports a valid SL, adopt it as the protection anchor;
      // when no exchange SL is known and we never verified one, mark the row
      // sync-pending so the 3s/15s lane arms it through the F5 read-back path
      // (never claim PROTECTED on a synthesized/journal level).
      if (sideResynced) {
        // Old anchor had the opposite polarity — never trust it after a flip.
        existing.lastExchangeSl = null;
        existing.slSyncPending = true;
        existing.tpSyncPending = true;
      } else if (exchangeSlKnown > 0) {
        existing.lastExchangeSl = exchangeSlKnown;
        existing.slSyncPending = false;
      } else if (!(Number(existing.lastExchangeSl) > 0)) {
        existing.lastExchangeSl = null;
        existing.slSyncPending = true;
      }
      existing.activePos = posSide.rawActivePos;
      existing.directionCertificate = buildDirectionCertificate({
        symbol: sym,
        market: 'CRYPTO',
        side,
        activePos: posSide.rawActivePos,
        entry,
        stopLoss: existing.initialStopLoss ?? existing.stopLoss,
        t1: existing.t1,
        t2: existing.t2,
        requireTargets: true,
        source: 'coindcx-adoption',
      });
      // v21.23.10 [ADOPTED-VOL-STAMP]: paper/manual row LIVE adopt hote waqt
      // vol stamps missing the → NORMAL-tight trail; SL-distance proxy se stamp.
      if (!(existing.atrPct > 0) && entry > 0 && initialSl > 0) {
        const slPct = Math.abs(entry - initialSl) / entry * 100;
        existing.atrPct = +(slPct * 0.8).toFixed(3);
        existing.volClass = existing.volClass || classifyVolatility(existing.atrPct);
        if (!(existing.t1ClosePct > 0)) existing.t1ClosePct = tp1ClosePctFor(existing.volClass);
      }
      changed = true;
      synced.push(existing);
      continue;
    }

    const walletINR = Number(opts.walletINR || cfg.walletAmountINR) || 10000;
    const wDeploy = computeWallet95Deployment({
      walletINR,
      leverage,
      fxRate,
      deployPct: cfg.walletDeployPct ?? 100,
      cfg,
    });
    const feeBePrice = feeBreakevenFloor({ entry, side, market: 'FUTURES' });
    // v21.23.10 [ADOPTED-VOL-STAMP]: adopted/manual CoinDCX positions par
    // pehle KOI atrPct/volClass entry-stamp nahi tha → resolveVolClass har
    // tick NORMAL par bottom-out (tight v21.23.6 trail) — "kam profit book"
    // symptom specifically in positions par. Exchange SL-distance (% of
    // entry) ko ATR% proxy ke roop me stamp karo (SL ≈ 1.25×ATR typical →
    // atrPct ≈ 0.8 × slPct) — honest estimate, LIVE 15s tick board-row
    // milne par asli atrPct se refresh ho jata hai.
    const adoptedSlPct = entry > 0 && initialSl > 0 ? Math.abs(entry - initialSl) / entry * 100 : 0;
    const adoptedAtrPct = adoptedSlPct > 0 ? +(adoptedSlPct * 0.8).toFixed(3) : null;
    const adoptedVolClass = adoptedAtrPct != null ? classifyVolatility(adoptedAtrPct) : null;
    const rec = {
      paperId: null,
      liveOrderId: pos.orderId || pos.exchangeOrderId || pos.id || `cdx-pos-${sym}`,
      livePositionId: pos.positionId || pos.exchangePositionId || pos.id || null,
      pair: pos.pair || `B-${sym}_USDT`,
      executionMode: 'LIVE',
      traded: true,
      fullControl: true,
      openedInLiveMode: true,
      symbol: sym,
      market: 'CRYPTO',
      execMarket: 'FUTURES',
      ccy: 'USDT',
      fxUsed: fxRate,
      side,
      orderSide: side === 'LONG' ? 'buy' : 'sell',
      activePos: posSide.rawActivePos,
      directionCertificate: buildDirectionCertificate({
        symbol: sym,
        market: 'CRYPTO',
        side,
        activePos: posSide.rawActivePos,
        entry,
        stopLoss: initialSl,
        t1,
        t2,
        requireTargets: true,
        source: 'coindcx-adoption',
      }),
      score: Number(pos.superScore ?? pos.score) || 86,
      tier: pos.tier || 'ELITE',
      mode: pos.mode || cfg.mode || 'INTRADAY',
      holdMin: Number(pos.holdMin) || cfg.holdMin || 45,
      entry,
      ltp,
      stopLoss: initialSl,
      initialStopLoss: initialSl,
      trailedStopLoss: initialSl,
      peakPrice: isLong ? Math.max(entry, ltp) : Math.min(entry, ltp),
      t1,
      t2,
      closeAtTp1: cfg.closeAtTp1 !== false,
      lastExchangeTp: null,   // adopted position: exchange TP not verified
      tpSyncPending: false,
      // v21.28.0 [F9]: no exchange SL read-back = unverified → arm via retry.
      lastExchangeSl: exchangeSlKnown,
      slSyncPending: !(exchangeSlKnown > 0),
      qty,
      originalQty: qty,
      leverage,
      walletINR: Math.round(wDeploy.walletTotalINR),
      walletDeployPct: wDeploy.walletDeployPct,
      deployedWalletINR: wDeploy.deployedWalletINR,
      deployedWalletUSDT: wDeploy.deployedWalletUSDT,
      buyingPowerINR: wDeploy.buyingPowerINR,
      buyingPowerUSDT: wDeploy.buyingPowerUSDT,
      feeBreakevenPrice: feeBePrice,
      deepMonitorStage: 'STAGE_0_INITIAL_GUARD',
      deepMonitorLabel: 'Stage 0 · Initial SL Guard (CoinDCX Full Control)',
      // v21.23.10 [ADOPTED-VOL-STAMP]: adopted positions ab vol-aware trail
      // chalati hain (pehle hamesha NORMAL tight profile).
      atrPct: adoptedAtrPct,
      volClass: adoptedVolClass || null,
      momentumState: null,
      t1ClosePct: adoptedVolClass ? tp1ClosePctFor(adoptedVolClass) : 0.5,
      trendStatus: `📡 ${side === 'SHORT' ? 'BEARISH' : 'BULLISH'} COINDCX ACTIVE POSITION CONTROL`,
      marginINR: +(qty * entry * fxRate / leverage).toFixed(2),
      marginUsdt: +(qty * entry / leverage).toFixed(4),
      riskINR: +(qty * riskUnit * fxRate).toFixed(2),
      riskUsdt: +(qty * riskUnit).toFixed(4),
      notional: +(qty * entry * fxRate).toFixed(2),
      notionalUsdt: +(qty * entry).toFixed(4),
      openedAt: Number(pos.openedAt) || now,
      dayKey: dayKeyFor('FUTURES'),
      status: 'OPEN',
      closeReason: null,
      closedAt: null,
      pnl: null,
      drivers: ['CoinDCX Active Position Adopted under Full Deep Monitor Control'],
    };
    st.book.push(rec);
    changed = true;
    synced.push(rec);
    _logEvent('position-sync', `🔒 COINDCX ACTIVE POSITION FULL CONTROL: ${sym} ${side} qty ${qty} @ ${entry} (${leverage}x) · SL ${initialSl} · TP1 ${t1} · TP2 ${t2}`);
  }

  // If authoritativeExchangeList is true, close any crypto LIVE book row that
  // is no longer open on CoinDCX (grace 120s for newly submitted orders).
  //
  // v21.36.10 [FALSE-CLOSE FIREWALL]: a LIVE XAG position was still open on the
  // exchange while the book row was stamped EXCHANGE_POSITION_CLOSED — a
  // partial/empty `/positions` snapshot is NOT evidence that a symbol is flat.
  // Absence from the list only proves "unknown". A row may be closed ONLY when
  // the caller supplies POSITIVE per-symbol flat confirmation
  // (`flatConfirmedSyms` = exchange rows for that pair with activePos === 0).
  // Legacy callers that omit it keep their rows open (no silent closure).
  if (opts.authoritativeExchangeList === true) {
    const flatConfirmed = Array.isArray(opts.flatConfirmedSyms)
      ? new Set(opts.flatConfirmedSyms.map(_normSym).filter(Boolean))
      : null;
    if (flatConfirmed) {
      for (const b of st.book) {
        if (b.status !== 'OPEN') continue;
        if (b.market !== 'CRYPTO' && b.execMarket !== 'FUTURES') continue;
        if (b.executionMode !== 'LIVE') continue;
        const ageMs = now - (Number(b.openedAt) || 0);
        if (ageMs < 120_000) continue;
        const sym = _normSym(b.symbol);
        // Exchange still reports a position for this symbol (even if its
        // normalised row was incomplete) — never close.
        if (activeSymSet.has(sym) || observedActiveSymSet.has(sym)) continue;
        // Missing from the snapshot is not flat; require the explicit row.
        if (!flatConfirmed.has(sym)) continue;
        b.status = 'CLOSED';
        b.closeReason = 'EXCHANGE_POSITION_CLOSED';
        b.closedAt = now;
        // v21.26.1: an exchange-side close never passes through
        // mtfAutoSuperAgentManage(), so stamp the agent lifecycle here. The
        // tick router must not fall back to a stale trail action (SL_TRAILED)
        // as the IDLE reason while the book row says EXCHANGE_POSITION_CLOSED.
        b.superAgentState = 'IDLE';
        b.superAgentIdleReason = 'EXCHANGE_POSITION_CLOSED';
        b.superAgentIdleAt = now;
        changed = true;
      }
    }
  }

  if (changed) _persistState();
  return { ok: true, activeCount: synced.length, synced };
}

/**
 * v21.23.8 UC FLIP-AND-REVERSE — reverse-entry ticket derivation (PURE).
 *
 * Jab board UC-status pakka opposite-side confirm karta hai (revByRow), to
 * reverse trade ko EK market-order ticket chahiye jo CURRENT live price ke
 * around anchored ho (purana plan entry door ho sakta hai). Priority:
 *   1. Flipped board-row ka apna plan (SL valid-side + reasonable distance)
 *   2. Synthetic protective geometry: SL = 1.2% (wahi default jo CoinDCX
 *      position-sync use karta hai) · T1 = +1.25R · T2 = +2.4R
 *
 * Board plan SL tabhi use hota hai jab wo current price ke SAHI side par ho
 * (LONG→SL neeche / SHORT→SL upar) aur 0.3%–5% distance band me ho —
 * stale/absurd plan levels kabhi reverse ticket me leak nahi hote.
 */
export function deriveUcFlipReverseTicket({ side, ltp, boardRow = null, fallbackRiskPct = 0.012 } = {}) {
  // v21.25.0 [NO SILENT LONG]: unknown side par reverse ticket bilkul nahi —
  // pehle `!== 'SHORT'` har garbage ko LONG reverse bana deta tha.
  const s = normalizeSide(side);
  if (!s) return null;
  const px = Number(ltp) || 0;
  if (!(px > 0)) return null;
  const isLong = s === 'LONG';

  const planSl = Number(boardRow?.plan?.stopLoss) || 0;
  const planEntry = Number(boardRow?.plan?.entry) || 0;
  const planT1 = Number(boardRow?.plan?.t1) || 0;
  const planT2 = Number(boardRow?.plan?.t2) || 0;

  const slValidSide = planSl > 0 && (isLong ? planSl < px : planSl > px);
  const slDistPct = slValidSide ? Math.abs(px - planSl) / px : 0;
  const slReasonable = slValidSide && slDistPct >= 0.003 && slDistPct <= 0.05;
  const riskUnit = slReasonable
    ? Math.abs(px - planSl)
    : Math.max(px * 0.004, px * (Number(fallbackRiskPct) > 0 ? Number(fallbackRiskPct) : 0.012));
  if (!(riskUnit > 0)) return null;
  const stopLoss = +(isLong ? px - riskUnit : px + riskUnit).toFixed(6);

  // T1/T2: flipped-row plan valid-side + sane R-spacing → use; warna synthetic.
  const t1PlanValid = planT1 > 0 && planEntry > 0 && (isLong ? planT1 > px : planT1 < px)
    && Math.abs(planT1 - px) >= 0.4 * riskUnit && Math.abs(planT1 - px) <= 6 * riskUnit;
  const t1 = t1PlanValid ? +planT1.toFixed(6) : +(isLong ? px + 1.25 * riskUnit : px - 1.25 * riskUnit).toFixed(6);
  const t2PlanValid = planT2 > 0 && t1PlanValid && (isLong ? planT2 > t1 : planT2 < t1)
    && Math.abs(planT2 - px) >= Math.abs(planT1 - px);
  const t2 = t2PlanValid ? +planT2.toFixed(6) : +(isLong ? px + 2.4 * riskUnit : px - 2.4 * riskUnit).toFixed(6);

  return {
    side: s,
    entry: px,
    stopLoss,
    t1,
    t2,
    riskUnit,
    src: slReasonable ? 'board-plan' : 'synthetic',
  };
}

/**
 * v21.23.8: aaj (trade-day) ek symbol par kitni UC flip-reverse entries
 * already khul chuki hain — book se derive (restart-safe, koi extra state
 * nahi). Churn guard ke liye.
 */
function _ucFlipCountToday(symbol, execMarket, now = null) {
  const st = _loadState();
  // v21.23.8 test-determinism: day-key SUNDAY tick ke `now` (jo tests fixed
  // clock dete hain) se derive hota hai — real-clock mix-up se count kabhi
  // galat nahi hota (runtime me `now` Date.now() hi hai).
  const dk = dayKeyFor(execMarket, new Date(Number(now) || Date.now()));
  let n = 0;
  for (const x of st.book) {
    if (x.flipEntry === true && String(x.symbol || '').toUpperCase() === String(symbol || '').toUpperCase() && x.dayKey === dk) n += 1;
  }
  return n;
}

/**
 * v21.23.8 UC FLIP-AND-REVERSE — purana trade band hone ke TURANT baad
 * same-symbol opposite-side reverse entry. Caller (deep monitor sweep)
 * ne close confirm kar diya hai; ye helper sirf ENTRY ka kaam karta hai.
 *
 * SAFETY (hard):
 *   • Strict traded-only: LIVE reverse order fail → paper mirror close + NO book row.
 *   • EQUITY SIM (GLOBALFUTURES) kabhi LIVE nahi — paper/SIM only.
 *   • Daily quota + notional budget + flip-churn cap (4/symbol/day) respected.
 *   • Direction lock: purana release + naya opposite-side acquire (atomic).
 */
async function _tryOpenUcFlipReverse({ b, boardRow, ltp, p, cfg, out, now }) {
  try {
    if (cfg?.ucFlipReverse === false) return null;
    if (!(Number(ltp) > 0)) return null;
    const paper = p.paper || {};
    // paper engine inject hi na ho to ZERO side-effects ke saath bail —
    // legacy test mocks (sirf close/getSummary) ke liye state kabhi mutate
    // nahi hoti.
    if (typeof paper.openPaperTrade !== 'function') return null;
    const sym = String(b.symbol || '').toUpperCase();
    const execMarket = String(b.execMarket || b.market || 'FUTURES').toUpperCase();
    const isSim = execMarket === 'GLOBALFUTURES';
    // v21.25.0 [STRICT OPPOSITE]: invalid stored side par reverse entry nahi
    // (pehle har non-LONG side ko LONG maan liya jata tha).
    const side = oppositeSideOf(b.side);
    if (!side) {
      _logEvent('flip-skip', `⛔ UC FLIP-REVERSE SKIP ${sym}: stored side "${b.side ?? ''}" invalid — reverse side derive nahi ho sakti`);
      return null;
    }
    // Reverse ka mode purane trade ke mode se hi mirror hota hai. PAPER trade
    // ke liye site-live hone se relaxed live quota / LIVE order dono galat hain.
    const priorWasLive = b.executionMode === 'LIVE' || Boolean(b.livePositionId) || Boolean(b.liveOrderId);

    // v21.24.0 PHASE 0: LIVE entries paused → protective exit ho sakta hai,
    // par naya reverse LIVE entry NAHI. Existing position management intact.
    if (cfg?.liveEntryPaused === true && priorWasLive) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: LIVE entries paused (Phase 0) — protective exit only`);
      return null;
    }

    // v21.23.14 [REVERSE-ENTRY PARITY]: a protective exit may use an
    // opposite row, but a NEW reverse position must clear the same hard
    // readiness gates as a manual/auto entry. Unverified / ensemble-warming /
    // counter-trend / vetoed rows can exit the old trade but never open one.
    // v21.56+ [FLIP FLOOR ALIGNMENT]: the exit confirmation
    // (classifyPullbackVsReversal) fires on a PAKKA opposing score >=
    // pullbackReversalMinScore (default 65) + HTF/trendFollow evidence — but
    // the reverse entry demanded triggerFired OR score >= 80 AND a set of
    // extra terms, so every confirmed flip exited and never reversed (live:
    // 4 UC_FLIP exits, 0 flipEntry opens). The reverse entry now uses the
    // SAME evidence floor as the exit that justified it: triggerFired OR
    // score >= pullbackReversalMinScore (clamped >= 65). All structural
    // gates below (directionVerified, ensemble, counter-trend, trap/zone
    // vetoes, opposing flow, trendFollow chop/anchor, late/exhausted) stay
    // hard — only the floor and the forming-vs-closed stability veto moved.
    // v21.56+ [STABILITY VETO REMOVED]: `unstable()` / barConfirmation /
    // signalStability `stable:false` means the FORMING bar differs from the
    // last CLOSED bar — exactly what a flip looks like (trigger just fired
    // on the forming bar). Vetoing it blocked every real flip. A stale
    // (dead-data) row is still blocked; quality is proven by the terms
    // above + the fidelity structural check below.
    // LIVE flips demand the same 80 floor as main entries (a reverse
    // entry is a new live exposure, not an exit). Paper keeps the
    // operator-tunable 65+ floor for simulation fidelity.
    const reverseScoreFloor = cfg?.executionMode === 'live'
      ? Math.max(80, Number(cfg?.pullbackReversalMinScore) || 80)
      : Math.max(65, Number(cfg?.pullbackReversalMinScore) || 65);
    const timingAct = String(boardRow?.trendFollow?.entryTiming?.action || '').toUpperCase();
    const timingFlipSafe = Boolean(
      boardRow?.dualAligned === true
      && timingAct !== 'WAIT_ANCHOR'
      && !boardRow?.trendFollow?.entryTiming?.isLateOrExhausted,
    );
    const reverseReady = Boolean(
      boardRow
      && boardRow.stale !== true
      && normalizeSide(boardRow.side) === side
      && boardRow.directionVerified === true
      && boardRow.ensembleSignalAvailable !== false
      && (boardRow.autoEligible === true || timingFlipSafe)
      && boardRow.counterTrend !== true
      && boardRow.counterHtf !== true
      && !boardRow.trapVeto
      && !boardRow.zoneWallVeto
      && (!boardRow.reversalRisk || boardRow.dualAligned === true)
      && boardRow.trigger?.opposingFlow !== true
      && !boardRow.trendFollowConflict
      && !boardRow.trendFollow?.isChop
      && !boardRow.trendFollow?.counterAnchor
      && !boardRow.trendFollow?.entryTiming?.isLateOrExhausted
      && timingAct !== 'WAIT_ANCHOR'
      && (boardRow.triggerFired === true || Number(boardRow.superScore) >= reverseScoreFloor)
    );
    if (!reverseReady) {
      // v21.56+ [FLIP-SKIP DIAGNOSTICS]: the old generic line hid WHICH of the
      // ~15 readiness terms blocked — live audit (3/3 UC_FLIP exits, 0
      // reverse opens) could not be attributed. Log the failing terms so the
      // next flip-skip is diagnosable from state.events alone.
      const failed = [];
      if (!boardRow) failed.push('no-board-row');
      else {
        if (boardRow.stale === true) failed.push('stale-row');
        if (normalizeSide(boardRow.side) !== side) failed.push(`side=${boardRow.side ?? 'null'}≠${side}`);
        if (boardRow.directionVerified !== true) failed.push('direction-not-verified');
        if (boardRow.ensembleSignalAvailable === false) failed.push('ensemble-unavailable');
        if (!(boardRow.autoEligible === true || timingFlipSafe)) failed.push('auto-not-eligible');
        if (boardRow.counterTrend === true) failed.push('counterTrend');
        if (boardRow.counterHtf === true) failed.push('counterHtf');
        if (boardRow.trapVeto) failed.push('trapVeto');
        if (boardRow.zoneWallVeto) failed.push('zoneWallVeto');
        if (boardRow.reversalRisk && !boardRow.dualAligned) failed.push('reversalRisk');
        if (boardRow.trigger?.opposingFlow === true) failed.push('opposingFlow');
        if (boardRow.trendFollowConflict) failed.push('trendFollowConflict');
        if (boardRow.trendFollow?.isChop) failed.push('trendFollow-chop');
        if (boardRow.trendFollow?.counterAnchor) failed.push('counterAnchor');
        if (boardRow.trendFollow?.entryTiming?.isLateOrExhausted) failed.push('late-or-exhausted');
        if (timingAct === 'WAIT_ANCHOR') failed.push('wait-anchor');
        if (!(boardRow.triggerFired === true || Number(boardRow.superScore) >= reverseScoreFloor)) failed.push(`trigger/score<${reverseScoreFloor}`);
      }
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: protective exit done, reverse entry blocked — ${failed.join(', ') || 'readiness-failed'}`);
      return null;
    }

    const ticket = deriveUcFlipReverseTicket({ side, ltp, boardRow });
    if (!ticket) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: reverse ticket derive nahi hua (ltp ${ltp} / board plan invalid)`);
      return null;
    }

    // v21.37.0 [FLIP-ENTRY FIDELITY + CHURN]: a protective exit is always
    // allowed; the NEW reverse position must clear the same fidelity gate as
    // the normal lane. Churn: a single-loss same-side lock is bypassed for a
    // confirmed flip (this is a reversal, not churn) but the loss-streak lock
    // always applies.
    // v21.56+ [FLIP FIDELITY = HARD ONLY FOR STRUCTURAL VETOES]: fidelity's
    // hard reasons split in two. STRUCTURAL vetoes (blocked regime like
    // CHOP/TRANSITION, familyFit / HTF veto, RSI exhaustion, opposing flow,
    // trap/zone veto, trend-follow conflict) stay hard — a CHOP reverse is
    // never opened (signalFidelityV21370). TIMING-quality reasons
    // (WAIT_PULLBACK retest wait, soft-confirmation shortfall) are entry-
    // lane consensus evidence only: the old code blocked them at raw
    // operator mode, so a confirmed flip was stopped by a row the entry lane
    // would have taken (engineFixesV21570 test 5). Structural vetoes are
    // already mostly covered by reverseReady; fidelity re-checks them here
    // on the full row (context regime/RSI that reverseReady does not see).
    if (signalFidelityMode() !== 'off' && (cfg.paperLiveParity === true || gateScopeApplies(cfg.signalFidelityScope, priorWasLive))) {
      const fidCtx = fidelityContextFor(boardRow);
      const fid = evaluateSignalFidelity({
        row: boardRow, side, mode: 'enforce',
        familyFit: fidCtx.familyFit, hierarchicalMtf: fidCtx.hierarchicalMtf,
        cfg, meanRevEnabled: fidCtx.meanRevEnabled,
      });
      const structuralReasons = (fid.hardReasons || []).filter((r) => !/wait for pullback retest/.test(r));
      if (fid.blocked && structuralReasons.length > 0) {
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: reverse fidelity (structural) — ${structuralReasons.join(' | ')}`);
        return null;
      }
      if (fid.wouldBlock) {
        _logEvent('fidelity-shadow', `${sym} flip-reverse: would-block — ${fid.reasons.join(' | ')}`);
      }
    }
    const churnMode = lossChurnLockMode();
    if (churnMode !== 'off' && (cfg.paperLiveParity === true || gateScopeApplies(cfg.lossChurnScope, priorWasLive))) {
      const churn = evaluateLossChurnLock({
        symbol: sym, side, closedRows: _loadState().book, now, mode: churnMode,
        cfg, flipConfirmed: true,
      });
      if (churn.locked) {
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: ${churn.reason}`);
        return null;
      }
      if (churn.wouldLock) {
        _logEvent('churn-shadow', `${sym} flip-reverse: would-lock — ${churn.reason}`);
      }
    }

    // churn cap: din me sirf 4 flip-entries per symbol
    if (_ucFlipCountToday(sym, execMarket, now) >= UC_FLIP_MAX_PER_SYMBOL_PER_DAY) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: daily flip cap (${UC_FLIP_MAX_PER_SYMBOL_PER_DAY}) reached — protective exit done, reverse entry nahi`);
      return null;
    }
    // strict 1-trade-per-session: close ke baad koi aur open bacha to flip nahi
    // v21.23.18: LIVE session me PAPER test rows is lock ko nahi khaate.
    // v21.23.18 [FLIP SESSION PARITY]: yahi expression tick ke `isLiveSession`
    // se match karna chahiye. Pehle `autoSyncSiteLive !== false` akela bhi true
    // hota tha (default true), isliye PAPER mode me bhi session LIVE maana jata
    // tha -> doosra open PAPER trade 1-session lock break kar deta tha aur
    // paper notional LIVE budget se kata jata tha.
    const flipLiveSession = cfg.executionMode === 'live';
    // v21.56+ [CLOSE-AWARE SESSION LOCK]: the just-closed row is still
    // status=OPEN in the in-memory book until the caller's post-close
    // _persistState() (sweep persists after the loop; super-agent persists
    // the close before calling us). Exclude the row we just closed (same
    // paperId / symbol+openedAt identity) — otherwise EVERY flip was
    // self-blocked by its own still-OPEN row, which is exactly the live
    // 3/3-UC_FLIP / 0-reverse pattern. Any OTHER genuinely-open trade
    // still blocks (1-session lock intact).
    const closingId = b.paperId ?? null;
    const closingStamp = Number(b.openedAt) || 0;
    const otherOpen = (flipLiveSession ? _openLinked().filter(isLiveSessionEntry) : _openLinked())
      .filter(x => !(closingId != null && x.paperId != null && String(x.paperId) === String(closingId)))
      .filter(x => !(closingStamp > 0 && String(x.symbol || '').toUpperCase() === sym && Number(x.openedAt) === closingStamp));
    if (otherOpen.length > 0) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: another trade still open — 1 session = 1 trade lock (${otherOpen.map(x => x.symbol).join(',')})`);
      return null;
    }
    // daily quota — hard cap, counted against each row's own market day so a
    // UTC crypto session cannot be blocked/shortened by the IST rollover.
    // v21.56+ [SESSION QUOTA]: a flip-reverse is the SAME session's trade
    // (close + reverse = one atomic move), not a fresh daily entry — do not
    // count the just-closed row toward the cap. Exclude it by identity
    // (paperId / symbol+openedAt) before comparing.
    const stq = _rollDayIfNeeded();
    const flipQuota = Number(cfg.maxTradesPerDay) || 0;
    const flipQuotaUnlimited = !(flipQuota > 0);
    const flipDayCount = stq.book
      .filter(b2 => isSessionQuotaEntry(b2, flipLiveSession))
      .filter(b2 => !(closingId != null && b2.paperId != null && String(b2.paperId) === String(closingId)))
      .filter(b2 => !(closingStamp > 0 && String(b2.symbol || '').toUpperCase() === sym && Number(b2.openedAt) === closingStamp))
      .filter(b2 => b2.dayKey === dayKeyFor(b2.market, new Date(now))).length;
    if (!flipQuotaUnlimited && flipDayCount >= flipQuota) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: daily quota ${flipDayCount}/${flipQuota} done`);
      return null;
    }

    const fxRate = clampN(p.fx ?? cfg.inrPerUsdt, 40, 150, 106);
    const isUsd = execMarket === 'FUTURES' || execMarket === 'GLOBALFUTURES' || execMarket === 'CRYPTO';
    const entry = ticket.entry;
    const riskPerUnit = ticket.riskUnit;

    // v21.24.0 PHASE 0 risk caps — normal entry path ke SAME contract se.
    const effectiveWalletINR = Number(p.walletEquityINR) > 0 ? Number(p.walletEquityINR) : Number(cfg.walletAmountINR) || 10000;
    const riskCaps = computeEffectiveRiskCaps(cfg, effectiveWalletINR);
    // v21.55.0: fixed ₹ profit-book / loss-cap — flip-reverse bhi nayi entry
    // hai, isliye yahi gate (profit ya loss cap dono stop karte hain).
    // v21.56+: exclude the just-closed protective-exit row (same atomic
    // session) — its loss must not self-block the reverse it justifies.
    {
      const cap = evaluateDailyCaps(cfg, { liveOnly: flipLiveSession, now, excludeRow: b });
      if (cap?.stopped) {
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: daily ${cap.liveOnly ? 'LIVE' : 'PAPER'} stop — ${cap.reason}`);
        return null;
      }
    }
    const dailyLossCapINR = riskCaps.dailyLossCapINR;
    if (dailyLossCapINR != null && !riskCaps.liveDailyLossCapINR && !riskCaps.paperDailyLossCapINR) {
      // v21.56+ [CLOSE-AWARE LOSS CAP]: the just-closed row's loss is the
      // protective exit that justified the flip — counting it would make a
      // single small flip exit trip the daily loss cap and block the
      // reverse on the same tick. Exclude the closing row by identity.
      const realized = _dailyRealizedPnlForMarket(execMarket === 'INDIA' ? 'INDIA' : 'CRYPTO', flipLiveSession, now)
        - (Number(b.pnl) || 0);
      if (realized <= -dailyLossCapINR) {
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: daily loss stop hit (${realized.toFixed(2)} <= -${dailyLossCapINR})`);
        return null;
      }
    }

    // qty: risk-based sizing (wahi math jo normal entry path use karta hai)
    const riskBudget = isUsd ? riskCaps.effectiveRiskINR / fxRate : riskCaps.effectiveRiskINR;
    let qty = isUsd ? Math.floor((riskBudget / riskPerUnit) * 10000) / 10000 : Math.floor(riskBudget / riskPerUnit);
    const notionalCapINR = Math.min(cfg.maxNotionalPerTradeINR, cfg.maxPositionsINR - _openNotionalINR(flipLiveSession));
    const capQty = isUsd ? (notionalCapINR / fxRate) / entry : notionalCapINR / entry;
    if (qty > capQty) qty = isUsd ? Math.floor(capQty * 10000) / 10000 : Math.floor(capQty);
    const minQty = isUsd ? 0.0001 : 1;
    if (!(qty >= minQty)) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE SKIP ${sym}: qty too small after caps (risk ${riskPerUnit.toFixed(4)})`);
      return null;
    }

    // v21.46.x [FLIP-REVERSE LEVERAGE PARITY]: a stop-reversal re-entry must
    // ride the SAME per-symbol leverage map as the initial entry (main path
    // 5164) — BTC/ETH 20x, XAU 50x, XAG 25x. Previously this path used only
    // the wallet-tier (10x/5x), so a 20x/50x entry was reversed into a much
    // smaller-notional position the monitor/journal never expected. Non-core
    // symbols return null → wallet-tier fallback (unchanged behaviour).
    const flipSymLev = isSim ? null : symbolLeverageFor(cfg, sym);
    const leverage = isSim ? 1 : (flipSymLev != null ? flipSymLev : riskCaps.effectiveLeverage);
    const w95 = computeWallet95Deployment({ walletINR: effectiveWalletINR, leverage, fxRate, deployPct: riskCaps.effectiveWalletDeployPct, cfg });
    const feeBePrice = feeBreakevenFloor({ entry, side, market: execMarket });

    // v21.23.7 ENTRY-STAMP parity: vol class + TP1 partial % flip entry par bhi
    const entryAtrPct = Number(boardRow?.context?.atrPct) > 0
      ? Number(boardRow.context.atrPct)
      : (Number(b.atrPct) > 0 ? Number(b.atrPct) : null);
    const entryVolClass = entryAtrPct != null ? classifyVolatility(entryAtrPct) : (b.volClass || VOL_CLASS.NORMAL);
    const entryT1ClosePct = tp1ClosePctFor(entryVolClass);

    const res = paper.openPaperTrade?.({
      symbol: sym, direction: side,
      entry, qty, stopLoss: ticket.stopLoss, target1: ticket.t1, target2: ticket.t2,
      market: execMarket, leverage,
      fxRate: isUsd ? fxRate : null,
      feeBreakevenPrice: feeBePrice,
      t1ClosePct: entryT1ClosePct,
      atrPct: entryAtrPct,
      source: 'uc-flip-reverse',
      sourceMeta: {
        flippedFrom: `${sym} ${b.side}`, flipCloseReason: b.closeReason || null,
        score: boardRow?.superScore ?? b.score ?? null, tier: boardRow?.tier ?? b.tier ?? null,
        leverage, walletINR: effectiveWalletINR,
        walletDeployPct: w95.walletDeployPct, deployedWalletINR: w95.deployedWalletINR,
        feeBreakevenPrice: feeBePrice,
      },
      label: `UC FLIP-REVERSE · ${boardRow?.tier ?? b.tier ?? 'FLIP'} ${boardRow?.superScore ?? b.score ?? '—'} · ${side} (was ${b.side}) · ${isUsd ? (isSim ? 'USDC' : 'USDT') : '₹'}`,
    });
    if (!res || res.error || res.ok === false) {
      _logEvent('flip-skip', `🔁 UC FLIP-REVERSE ${sym}: paper open failed — ${res?.error || 'unavailable'}`);
      return null;
    }

    // LIVE reverse order — sirf REAL desks (FUTURES perps / INDIA);
    // EQUITY SIM desk paper/SIM-only hai (CoinDCX par listed hi nahi).
    let liveOrderResult = null;
    // [PAPER-LIVE-LEAK FIX] Site live credentials hone se PAPER trade ka
    // reverse LIVE order ban jata tha (live reject → paper mirror rollback).
    // Reverse ka mode purane trade ke mode se hi mirror hoga: PAPER close →
    // PAPER reverse, LIVE close → LIVE reverse (jab live session active ho).
    // executionMode is the SOLE live switch (same invariant as the main
    // entry lane) — a paper config must never flip-reverse into a real order.
    const wantLiveOrder = !isSim && priorWasLive
      && cfg.executionMode === 'live'
      && Boolean(siteLiveForDesk(p, b.market));
    if (wantLiveOrder) {
      // v21.46.x [CONFIG-GEN FENCE] (flip-reverse): same as the main entry
      // path — if the config was re-saved since this tick snapshotted it,
      // abort the live reverse dispatch (a live→paper save must not still
      // fire a live order). Only-ever-stops guard.
      if (loadMtfAutoConfig() !== cfg) {
        _voidRollbackPaperTrade(paper, res, p.quotes);
        out.skipped.push(`${sym}: config re-saved mid-tick — flip-reverse live dispatch aborted`);
        _logEvent('flip-skip', `⚠ UC FLIP-REVERSE ${sym}: config generation changed mid-tick — live reverse aborted (fence)`);
        return null;
      }
      if (typeof p.liveExecute !== 'function') {
        _voidRollbackPaperTrade(paper, res, p.quotes);
        _stampLiveAttemptFailure(sym, 'flip-reverse: live handler unavailable', now);
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE ${sym}: live handler unavailable — no untraded reverse entry`);
        return null;
      }
      try {
        liveOrderResult = await p.liveExecute({
          symbol: sym, market: execMarket, side,
          entry, stopLoss: ticket.stopLoss, target1: ticket.t1, target2: ticket.t2,
          qty, leverage,
          walletINR: effectiveWalletINR,
          walletDeployPct: w95.walletDeployPct,
          deployedWalletINR: w95.deployedWalletINR,
          deployedWalletUSDT: w95.deployedWalletUSDT,
          buyingPowerINR: w95.buyingPowerINR,
          buyingPowerUSDT: w95.buyingPowerUSDT,
          row: boardRow,
        });
        if (!liveOrderResult?.ok) {
          _voidRollbackPaperTrade(paper, res, p.quotes);
          if (liveOrderResult?.inFlight !== true) _stampLiveAttemptFailure(sym, `flip-reverse: ${liveOrderResult?.error || liveOrderResult?.reason || 'not filled'}`, now);
          _logEvent('flip-skip', `🔁 UC FLIP-REVERSE ${sym}: live order not executed — ${liveOrderResult?.error || liveOrderResult?.reason || 'not filled'}`);
          return null;
        }
      } catch (e) {
        _voidRollbackPaperTrade(paper, res, p.quotes);
        _stampLiveAttemptFailure(sym, `flip-reverse error: ${e?.message || e}`, now);
        _logEvent('flip-skip', `🔁 UC FLIP-REVERSE ${sym}: live order error — ${e?.message || e}`);
        return null;
      }
    }

    const finalQty = Number(liveOrderResult?.filled?.qty) > 0 ? Number(liveOrderResult.filled.qty) : qty;
    const finalEntry = Number(liveOrderResult?.filled?.price) > 0 ? Number(liveOrderResult.filled.price) : entry;
    const finalSl = Number(liveOrderResult?.filled?.stopLoss) > 0 ? Number(liveOrderResult.filled.stopLoss) : ticket.stopLoss;
    const finalT1 = Number(liveOrderResult?.filled?.t1) > 0 ? Number(liveOrderResult.filled.t1) : ticket.t1;
    const finalT2 = Number(liveOrderResult?.filled?.t2) > 0 ? Number(liveOrderResult.filled.t2) : ticket.t2;
    const finalRiskPerUnit = Math.max(finalEntry * 0.004, Math.abs(finalEntry - finalSl));

    const rec = {
      paperId: res?.trade?.id ?? null,
      liveOrderId: liveOrderResult?.orderId ?? liveOrderResult?.filled?.orderId ?? null,
      livePositionId: liveOrderResult?.position?.exchangePositionId ?? liveOrderResult?.position?.id ?? null,
      executionMode: liveOrderResult?.ok ? 'LIVE' : 'PAPER',
      traded: true,
      fullControl: Boolean(liveOrderResult?.ok),
      openedInLiveMode: Boolean(wantLiveOrder),
      // v21.25.1: quota provenance — sirf AUTO engine ki entries quota count
      // karti hain; manual board clicks `openedBy:'MANUAL'` rehte hain.
      openedBy: 'AUTO',
      autoTrade: true,
      symbol: sym, market: b.market, execMarket, ccy: isSim ? 'USDC' : (isUsd ? 'USDT' : 'INR'),
      fxUsed: isUsd ? fxRate : null,
      side,
      score: boardRow?.superScore ?? b.score ?? null,
      tier: boardRow?.tier ?? b.tier ?? 'FLIP',
      mode: b.mode || cfg.mode || 'INTRADAY', holdMin: b.holdMin || cfg.holdMin || null,
      entry: finalEntry, stopLoss: finalSl, initialStopLoss: finalSl, trailedStopLoss: finalSl, peakPrice: finalEntry,
      t1: finalT1, t2: finalT2, qty: finalQty, originalQty: finalQty,
      lastExchangeTp: liveOrderResult?.ok ? finalT2 : null,
      // v21.24.0 STOP-INTEGRITY anchor: entry-arming ne yahi SL exchange par
      // arm kiya tha — 3s divergence check isi ke against compare karta hai.
      lastExchangeSl: liveOrderResult?.ok ? finalSl : null,
      slSyncPending: false,
      tpSyncPending: false,
      leverage, walletINR: Math.round(effectiveWalletINR),
      walletDeployPct: w95.walletDeployPct,
      deployedWalletINR: w95.deployedWalletINR,
      deployedWalletUSDT: w95.deployedWalletUSDT,
      buyingPowerINR: w95.buyingPowerINR,
      buyingPowerUSDT: w95.buyingPowerUSDT,
      feeBreakevenPrice: feeBePrice,
      deepMonitorStage: 'STAGE_0_INITIAL_GUARD',
      deepMonitorLabel: 'Stage 0 · UC Flip-Reverse Entry (SL Auto-Trail Ready)',
      // v21.26.0: the reverse trade gets its OWN tick agent lifecycle.
      superAgentState: 'ARMED',
      superAgentIdleReason: null,
      superAgentTickCount: 0,
      superAgentLastTickAt: null,
      atrPct: entryAtrPct, volClass: entryVolClass, momentumState: null, t1ClosePct: entryT1ClosePct,
      trendStatus: `🔁 UC FLIP ${b.side}→${side} · ${side === 'SHORT' ? 'BEARISH' : 'BULLISH'} REVERSE LIVE WATCH`,
      marginINR: +(finalQty * finalEntry * (isUsd ? fxRate : 1) / leverage).toFixed(2),
      marginUsdt: isUsd ? +(finalQty * finalEntry / leverage).toFixed(4) : null,
      riskINR: +(finalQty * finalRiskPerUnit * (isUsd ? fxRate : 1)).toFixed(2),
      riskUsdt: isUsd ? +(finalQty * finalRiskPerUnit).toFixed(4) : null,
      notional: +(finalQty * finalEntry * (isUsd ? fxRate : 1)).toFixed(2),
      notionalUsdt: isUsd ? +(finalQty * finalEntry).toFixed(4) : null,
      flipEntry: true,
      flippedFrom: String(b.side || ''),
      openedAt: now, dayKey: dayKeyFor(execMarket, new Date(now)),
      status: 'OPEN', closeReason: null, closedAt: null, pnl: null,
      drivers: [`UC FLIP-REVERSE: board ${side} PAKKA (${boardRow?.triggerFired ? 'trigger FIRED' : `score ${boardRow?.superScore ?? '—'}`}) — ${b.side} trade ${b.closeReason || 'closed'} hua, reverse entry open`],
    };
    const stx = _loadState();
    stx.book.push(rec);
    stx.dayCount += 1;
    stx.perSymbolLast[sym] = now;
    _persistState();
    // v21.35.0 [F-3 FLIP-LANE DEDUP]: flip-reverse lane WS-tick par runtime
    // lock se BAHAR chalti hai — normal entry lane ka symbol:side:barTime
    // dedup claim yahan skip hota tha, isliye same closed-bar par reverse +
    // forward dono fire ho sakte the (15s lane purana board snapshot use
    // kar raha hota hai). Flip bhi apne barTime par CLAIM karta hai
    // (barTime missing → fail-open, wahi contract jo normal entry ka hai).
    const flipDedupKey = entryDedupKey({
      symbol: sym, side,
      market: String(b.market || execMarket || 'CRYPTO').toUpperCase(),
      barTime: boardRow?.barConfirmation?.closeBar ?? boardRow?.barConfirmation?.openBar ?? null,
    });
    if (flipDedupKey) claimEntryDedup(_entryDedupStore, flipDedupKey);
    // v21.26.0: reverse row's tick agent gets the same board snapshot the
    // forward entry gets — flip detection never waits for a board rebuild.
    if (boardRow) _rememberBoardRow(sym, boardRow, now);
    // Direction lock atomic flip: purana release (paper _closePart ne already
    // kiya hoga — idempotent) + naya opposite-side acquire (LIVE adopted rows
    // ke liye yahi authoritative release hai).
    releaseDirectionLock(sym, { clearCooldown: true });
    acquireDirectionLock({ symbol: sym, side, source: 'uc-flip-reverse', now });
    out.opened.push(rec);
    _logEvent('flip-reverse', `🔁 UC FLIP-REVERSE ${sym}: ${b.side} → ${side} @ ${finalEntry} · SL ${finalSl} · T1 ${finalT1} · T2 ${finalT2} · qty ${finalQty} (${rec.executionMode}) — purana trade '${b.closeReason}' pe band hua (minimal-loss protective)`);
    if (typeof p.notify === 'function') {
      try {
        await p.notify(`🔁 MTF AUTO UC FLIP-REVERSE: ${sym} ${b.side}→${side} @ ${finalEntry} | SL ${finalSl} | T1 ${finalT1} | T2 ${finalT2} | (${rec.executionMode}) — board ${side} PAKKA, purana trade minimal-loss close`);
      } catch { /* non-fatal */ }
    }
    return rec;
  } catch (e) {
    _logEvent('flip-skip', `🔁 UC FLIP-REVERSE ${b?.symbol || '?'}: error — ${e?.message || e}`);
    return null;
  }
}

// ---------------- TICK ----------------
/**
 * One auto-link tick. PURE-ish: sab IO (boards, paper engine, quotes)
 * caller se aata hai — isliye hermetic tests possible hain.
 *
 * @param {object} p
 *  boards      { INDIA?: dualBoardPayload, CRYPTO?: dualBoardPayload }
 *  paper       { openPaperTrade, closePaperTrade, getPaperSummary } — injected
 *  quotes      latest quotes map (closePaperTrade ko chahiye)
 *  killSwitch  global kill switch (true → no-op)
 *  fx          live USDINR (crypto ₹↔USDT sizing ke liye; cfg override)
 *  usdtQuotes  map base→USDT price (crypto coverage gate — no quote, no entry)
 *  now         epoch ms (tests)
 *  notify      optional (text) => void  (telegram)
 */
export async function mtfAutoTick(p = {}) {
  const cfg = loadMtfAutoConfig();
  // v21.36.9 [METALS-ONLY]: one flag drives pool scope, leverage overrides,
  // wallet split, concurrent cap and the exact PAKKA+trigger+score gate.
  const metalsMode = cfg.metalsOnly === true;
  const now = Number(p.now) || Date.now();
  const isRuntimeLock = p.now == null;
  const out = { at: now, opened: [], closed: [], skipped: [], shadow: [], candidates: 0, considered: 0 };

  if (isRuntimeLock && _mtfAutoTickInFlight) {
    out.skipped.push('mtf-auto tick already in-flight (single-trade session mutex)');
    out.inFlight = true;
    return out;
  }
  if (isRuntimeLock) _mtfAutoTickInFlight = true;

  try {
  // Sync real CoinDCX active positions into _state.book under Full Control if callback provided
  if (typeof p.syncLivePositions === 'function') {
    try { await p.syncLivePositions(); } catch { /* non-fatal */ }
  }
  purgeUntradedBookEntries();

  if (!cfg.enabled && _openLinked().length === 0) { out.skipped.push('auto-link OFF'); return out; }
  if (p.killSwitch) { out.skipped.push('global kill-switch ON'); return out; }

  // v21.48.0 [DRAWDOWN]: circuit breaker gate — pause trading if limits hit
  let ddCheck;
  try {
    const ddResult = evaluateLimits ? evaluateLimits() : { canTrade: true, sizeMultiplier: 1 };
    ddCheck = ddResult;
  } catch {
    ddCheck = { canTrade: true, sizeMultiplier: 1 };
  }
  if (!ddCheck.canTrade) {
    const overrideFlag = cfg.operatorDrawdownOverride === true;
    if (!overrideFlag) {
      out.skipped.push(`drawdown-breaker: ${ddCheck.reason || 'limits breached'}`);
      return out;
    }
  }

  // v21.48.0 [MACRO REGIME]: detect regime for strategy weight adjustment
  try { if (typeof detectRegime === 'function') detectRegime(p.candles, p.prevRegime); } catch { /* regime detection optional */ }

  const paper = p.paper || {};
  const summary = typeof paper.getPaperSummary === 'function' ? paper.getPaperSummary() : { open: [] };
  // v21.22.0 USER SPEC:
  // "ab sirf auto trade button activate hone par Strong trade ko verfied signal lagna chahiye
  //  long or short accurately aur 1 session me ek hi trade aur full amount of wallet ka
  //  ye trade hone ke baad then next trade ek sath 2 trades mat lagao"
  // v21.23.18: session type yahan (openSymbols se PEHLE) compute hota hai —
  // LIVE session me sirf LIVE rows symbol-lock karte hain, PAPER test row
  // same symbol ki real ELITE entry ko block nahi karegi.
  // executionMode is the SOLE live switch — autoSyncSiteLive never
  // promotes paper sessions to live session semantics.
  const isLiveSession = cfg.executionMode === 'live';
  const openSymbols = new Set();
  if (isLiveSession) {
    for (const b of _openLinked().filter(isLiveSessionEntry)) {
      if (b.symbol) openSymbols.add(String(b.symbol).toUpperCase());
    }
  } else {
    for (const t of summary?.open || []) openSymbols.add(String(t.symbol || '').toUpperCase());
    for (const b of _openLinked()) {
      if (b.symbol) openSymbols.add(String(b.symbol).toUpperCase());
    }
  }
  // Session-scoped open book: LIVE session me paper test rows gates se bahar.
  const sessionOpen = () => {
    const open = _openLinked();
    return isLiveSession ? open.filter(isLiveSessionEntry) : open;
  };

  // ---------- 0) IMMEDIATE BOOK RECONCILE (SL/T2/manual closes) ----------
  // v21.17.0 DEEP AUDIT: pehle ye check `ageMs < holdMin` ke BAAD tha — agar
  // paper trade 5 min me SL_HIT / T2_HIT se band ho gaya to `b.status` poore
  // 45-120m holdMin tak 'OPEN' rehta tha (notional budget + open slot locked,
  // aur baad me real closeReason/pnl kho kar 'PAPER_ENGINE_CLOSED' lagta tha).
  for (const b of _openLinked()) {
    if (b.paperId == null) continue;
    // If this is a LIVE trade on CoinDCX, never close it just because paper summary doesn't have it
    if (b.executionMode === 'LIVE') continue;
    const live = (summary.open || []).find(t => t.id === b.paperId);
    if (!live) {
      const closedRow = _findClosedPaperTrade(paper, summary, b.paperId);
      b.status = 'CLOSED';
      b.closeReason = closedRow?.closeReason || 'PAPER_ENGINE_CLOSED';
      b.closedAt = closedRow?.closedAt || now;
      b.pnl = closedRow?.realizedPnl ?? b.pnl ?? null;
    }
  }
  // v21.54.2 [HISTORICAL BACKFILL]: earlier builds stamped linked rows that
  // closed in the paper engine as generic PAPER_ENGINE_CLOSED / pnl null
  // whenever the trade was missing from summary.closedToday (previous-day
  // open or >15 closes ago). Heal those rows from the full-history lookup.
  let _backfilledClosedRows = false;
  for (const b of _loadState().book) {
    if (b?.status !== 'CLOSED' || b.closeReason !== 'PAPER_ENGINE_CLOSED' || b.paperId == null) continue;
    if (b.executionMode === 'LIVE') continue;
    const closedRow = _findClosedPaperTrade(paper, summary, b.paperId);
    if (closedRow?.status !== 'CLOSED') continue;
    if (closedRow.closeReason) b.closeReason = closedRow.closeReason;
    if (closedRow.realizedPnl != null) b.pnl = closedRow.realizedPnl;
    if (Number(closedRow.closedAt) > 0) b.closedAt = Number(closedRow.closedAt);
    _backfilledClosedRows = true;
  }
  if (_backfilledClosedRows) _persistState();

  // ---------- 0b) v21.22.0 ACTIVE-TRADE DEEP MONITOR + DYNAMIC TRAILING SL + REVERSAL PROFIT-BOOK SWEEP ----------
  // User spec #3: "Jab Auto Trade Lagta hai tho Vo Trade Symbol or Stock jo bhi hai Usko Deep monitor
  // se analysis rakna alag se aur isse Realtime Monitoring TP1 or Tp2 hit hone tak kyun jab trade
  // lagne par ek ek baar Reversal bhi hota hai condition jab sl Trail aisa kuch karke karke sl hit
  // bachne aur hogye utna profit book kar lena chahiye aisa super intelligence banaoye sab Automated
  // hona chahiye accurately Trend follow karo bearish or bullish realtime."
  if ((cfg.feeAwareReversalExit !== false || cfg.deepMonitorEnabled !== false) && (typeof paper.closePaperTrade === 'function' || typeof p.liveClose === 'function')) {
    let deepMonDecisionCount = 0;
    for (const b of _openLinked()) {
      // v21.26.0 AI SUPER AGENT single-owner guard: the tick agent may already
      // be closing/flipping this exact row. Never let the 15s sweep fire a
      // second close on the same exchange position.
      const saKey = `${String(b.market || '').toUpperCase()}|${String(b.symbol || '').toUpperCase()}`;
      if (_superAgentExitLocks.has(saKey)
        || (Number(b.superAgentExitPendingAt) > 0 && now - Number(b.superAgentExitPendingAt) < 120_000)) {
        out.skipped.push(`${b.symbol}: super-agent exit in flight`);
        continue;
      }
      const mktBoard = p.boards?.[b.market];
      const allBoardRows = [
        ...(mktBoard?.rows || []),
        ...(mktBoard?.metalsRows || []),
        ...(mktBoard?.equitySimRows || []),
      ];
      let boardRow = allBoardRows.find(r => normalizeLinkSymbol(r?.symbol, b.market) === b.symbol);
      // v21.46.x [LIVE-LTP OPEN-TRADE RE-ANCHOR]: the open-trade quote (same
      // liveFeed/USDT tick the card price reads) is now fetched BEFORE the row
      // build and passed as `liveLtp`, so the plan + reversal/exit signal
      // re-anchor to the LIVE price. Previously this buildDualRow call passed
      // no liveLtp → the open position's direction/entry/SL/TP recomputed off
      // the STALE cached close (up to the 2-min 5m candle cache), while the
      // card showed the live tick — that gap is exactly the "opposite / late
      // signal, extra SL hits" the board-vs-live disconnect. The closed-bar
      // trigger confirmation (v21.28.0 F1 anti-repaint) is unchanged; only the
      // price the plan is anchored to becomes live.
      const liveTickNow = (() => {
        if (b.ccy === 'USDT' && p.usdtQuotes) {
          const u = p.usdtQuotes instanceof Map ? p.usdtQuotes.get(b.symbol) : p.usdtQuotes[b.symbol];
          if (Number(u) > 0) return Number(u);
        }
        const qObj = p.quotes?.[`${b.execMarket || b.market}|${b.symbol}`] ?? (b.ccy === 'USDT' ? null : p.quotes?.[b.symbol]);
        const qPrice = typeof qObj === 'object' ? Number(qObj?.price ?? qObj?.ltp) : Number(qObj);
        if (Number(qPrice) > 0) return qPrice;
        return null;
      })();
      // [TOP-6 FLIP-BLINDSPOT] Top-6 rotation ke baad 120s snapshot expire ho
      // jata tha — open trade ka symbol board se bahar reh jaye to opposite
      // signal kabhi evaluate hi nahi hota tha. Open trade ke liye fresh row
      // build karo (60s sweep me max 1 open trade — cost bounded), taaki
      // confirmed flip ka protective exit SILENT dead na ho.
      if (!boardRow && typeof p.buildDualRow === 'function') {
        try {
          const fresh = await p.buildDualRow({
            symbol: String(b.symbol || '').toUpperCase(),
            market: String(b.market || b.execMarket || 'CRYPTO').toUpperCase(),
            modeId: String(b.mode || cfg.mode || 'INTRADAY').toUpperCase(),
            holdMin: b.holdMin || cfg.holdMin || null,
            fx: p.fx ?? cfg.inrPerUsdt,
            liveLtp: liveTickNow,
          });
          if (fresh?.ok) boardRow = fresh;
        } catch { /* non-fatal — snapshot fallback below */ }
      }
      // v21.23.10 [BOARD-ROTATION CACHE]: row milte hi snapshot yaad rakho;
      // row na mile (top-6 rotation) to ≤120s purana snapshot fallback.
      if (boardRow) _rememberBoardRow(b.symbol, boardRow, now);
      const effRow = boardRow || _snapshotRowFor(b.symbol, now);
      const livePaper = (summary.open || []).find(t => t.id === b.paperId);
      const rawQuote = (() => {
        if (b.ccy === 'USDT' && p.usdtQuotes) {
          const u = p.usdtQuotes instanceof Map ? p.usdtQuotes.get(b.symbol) : p.usdtQuotes[b.symbol];
          if (Number(u) > 0) return Number(u);
        }
        const qObj = p.quotes?.[`${b.execMarket || b.market}|${b.symbol}`] ?? (b.ccy === 'USDT' ? null : p.quotes?.[b.symbol]);
        const qPrice = typeof qObj === 'object' ? Number(qObj?.price ?? qObj?.ltp) : Number(qObj);
        if (Number(qPrice) > 0) return qPrice;
        return Number(boardRow?.ltp) > 0 ? Number(boardRow.ltp) : null;
      })();
      if (!(rawQuote > 0)) continue;
      // v21.22.0 CROSS-CURRENCY FIREWALL: Never allow a Spot INR quote (~100x USDT) or stale corrupt tick
      // to evaluate against a USDT entry price (prevents instant false SL/TP2 auto-close).
      if (Number(b.entry) > 0) {
        const priceRatio = rawQuote / Number(b.entry);
        if (priceRatio <= 0.35 || priceRatio >= 2.85) continue;
      }

      const oppSide = oppositeSideOf(b.side);
      const oppDir = oppSide === 'SHORT' ? -1 : oppSide === 'LONG' ? 1 : 0;
      const tfOpposite = Boolean(
        oppDir !== 0
        && effRow?.trendFollow?.available
        && !effRow.trendFollow.isChop
        && Number(effRow.trendFollow.dir) === oppDir
        && Math.abs(Number(effRow.trendFollow.netScore) || 0) >= 35
        && Number(effRow.trendFollow?.levels?.stTrigDir) === oppDir
      );
      const revByRow = Boolean(
        oppSide && effRow && (
          (normalizeSide(effRow.side) === oppSide && (effRow.triggerFired || Number(effRow.superScore) >= 65 || tfOpposite))
          || (effRow.context?.dir != null && ((b.side === 'LONG' && effRow.context.dir < 0 && effRow.triggerDir < 0) || (b.side === 'SHORT' && effRow.context.dir > 0 && effRow.triggerDir > 0)))
          || (tfOpposite && effRow.dualAligned === true && Number(effRow.triggerDir) === oppDir)
        )
      );
      // v21.46.x [PULLBACK-vs-REVERSAL DISCRIMINATOR] — the ACTING flip signal.
      // `revByRow` only means "the board flicked against for now". On ENFORCE
      // (the default) we require a STRUCTURALLY-CONFIRMED reversal (HTF against
      // / pakka opposing fused score>=65 / dual-TF agreement) before flip-
      // reversing, minimal-loss-exiting, or adverse-cutting. A weak flick (a
      // normal pullback) is HELD — the SL trail manages it — so the engine
      // stops flip-reversing a still-valid trade on every dip (the churn that
      // produced repeated UC_FLIP / ADVERSE_PROTECTIVE loss exits at peakR~0).
      const _pbCls = classifyPullbackVsReversal({ side: b.side, boardRow: effRow, minPakkaScore: Number(cfg.pullbackReversalMinScore) || 65 });
      const flipConfirmed = (pullbackReversalGateMode() === 'enforce') ? _pbCls.confirmed : revByRow;
      if (_pbCls.verdict === 'PULLBACK') {
        _logPullbackHeldOnce(b.symbol, b.side, `🛡 PULLBACK HELD ${b.symbol} ${b.side} — board flicked ${oppSide} but not a confirmed reversal (score ${effRow?.superScore ?? '—'} · HTF ${effRow?.htfBias ?? '—'}) — holding, SL trail manages it (gate=${pullbackReversalGateMode()})`, now);
      }

      const effectiveCurSl = (() => {
        const s1 = Number(b.trailedStopLoss ?? b.stopLoss) || 0;
        const s2 = Number(livePaper?.stopLoss) || 0;
        if (s1 > 0 && s2 > 0) return b.side === 'SHORT' ? Math.min(s1, s2) : Math.max(s1, s2);
        return s1 || s2;
      })();

      // Run Deep Monitor (5-stage dynamic SL trail + TP1/TP2 tracker + peak-giveback & trend-flip reversal guard)
      const rowCloseAtTp1 = b.closeAtTp1 != null ? b.closeAtTp1 === true : cfg.closeAtTp1 !== false;
      const syncTargetTp = (rowCloseAtTp1 && Number(b.t1) > 0) ? b.t1 : b.t2;
      const deepCandles = closedCandlesFor(b.symbol, b.execMarket || b.market, { now, tf: _triggerTfForMode(b.mode) });
      const deepEval = evaluateActiveTradeDeepMonitor({
        ...b,
        stopLoss: effectiveCurSl,
        t1Hit: Boolean(livePaper?.t1Hit || b.t1Hit),
        qty: Number(livePaper?.qty ?? b.qty ?? 1),
      }, {
        ltp: rawQuote,
        boardRow: effRow,
        closedCandles: deepCandles,
        pullbackVerdict: _pbCls?.verdict || null,
        pullbackConfirmed: _pbCls?.confirmed === true,
        reversalConfirmed: revByRow,
        proExitPolicy: cfg.proExitPolicy !== false,
        feeAwareReversalExit: cfg.feeAwareReversalExit !== false,
        closeAtTp1: rowCloseAtTp1,
        // v21.31.0: this sweep may evaluate a ≤120s board snapshot. It still
        // reports pre-TP1 trail telemetry, but only the realtime tick agent
        // and the fresh-quote 3s loop may ratchet the stop.
        allowSlMove: false,
        now,
      });
      stampTp1ConfirmHold(b, deepEval, { now, closedCandles: deepCandles });
      deepMonDecisionCount += 1;

      // Persist updated peakPrice, trailedStopLoss, stage, and live telemetry on the linked book record
      b.ltp = rawQuote;
      b.peakPrice = deepEval.peakPrice;
      b.currentR = deepEval.currentR;
      b.peakR = deepEval.peakR;
      b.t1Hit = deepEval.tp1Hit;
      // v21.29.0 [R8 STICKY TP2]: persist the touch. Deriving it from the
      // current LTP alone loses the fact after a pullback, which would make a
      // runner trail exit impossible on later ticks.
      b.t2Hit = Boolean(deepEval.tp2Hit || b.t2Hit);
      b.deepMonitorStage = deepEval.stageCode;
      b.deepMonitorLabel = deepEval.stageLabel;
      b.trendStatus = deepEval.trendStatus;
      // v21.23.7 VOL-ADAPTIVE STAMPS: live ATR% vol-class + momentum state ko
      // book record pe persist karo — 3s fast loop (jo boardRow nahi dekh
      // sakta) inhi stamps se SAME vol regime trail karta hai.
      b.atrPct = deepEval.atrPct ?? b.atrPct ?? null;
      b.volClass = deepEval.volClass || b.volClass || null;
      b.momentumState = deepEval.momentumState || b.momentumState || null;
      b.t1ClosePct = rowCloseAtTp1 ? 1.0 : (deepEval.t1ClosePct || b.t1ClosePct || 0.5);
      // TP1 se PEHLE vol-class shift hui ho to paper engine ka TP1 partial %
      // live-update karo (HIGH vol me runner bada — user spec item 6).
      if (!rowCloseAtTp1 && deepEval.tp1Hit !== true && livePaper?.id != null
        && Math.abs((livePaper.t1ClosePct ?? 0.5) - deepEval.t1ClosePct) > 1e-6
        && typeof paper.updatePaperTradeT1ClosePct === 'function') {
        try {
          paper.updatePaperTradeT1ClosePct(livePaper.id, deepEval.t1ClosePct);
          livePaper.t1ClosePct = deepEval.t1ClosePct;
        } catch { /* non-fatal */ }
      }
      const isLiveTpRow = b.executionMode === 'LIVE' && !(b.market === 'INDIA' || b.execMarket === 'INDIA');
      // v21.28.0 [F2]: book the LIVE TP1 fraction BEFORE the SL moves to BE.
      // When closeAtTp1 is active, reaching TP1 closes 100% cleanly instead of reducing partial.
      const liveTp1Partial = (rowCloseAtTp1 && deepEval.tp1Hit)
        ? { booked: false, attempted: false }
        : await _tryLiveTp1Partial({ b, deepEval, cfg, p, livePaper, paper, now });
      if (liveTp1Partial.booked) {
        _logEvent('live-tp1', `💰 LIVE TP1 PARTIAL ${b.symbol} (${b.side}): ${liveTp1Partial.res?.requestedQty ?? b.t1PartialQty} qty reduced @ ${rawQuote} (${Math.round((deepEval.t1ClosePct || 0.5) * 100)}%) [${deepEval.stageLabel}]`);
      } else if (liveTp1Partial.attempted && liveTp1Partial.error) {
        _logEvent('live-tp1-error', `⚠️ LIVE TP1 PARTIAL ${b.symbol} (${b.side}) not booked — ${liveTp1Partial.error}`);
      }
      if (deepEval.slTrailed && deepEval.trailedStopLoss > 0) {
        const prevSl = b.trailedStopLoss ?? b.stopLoss;
        b.trailedStopLoss = deepEval.trailedStopLoss;
        b.stopLoss = deepEval.trailedStopLoss;
        if (livePaper) livePaper.stopLoss = deepEval.trailedStopLoss;
        if (isLiveTpRow && typeof p.liveUpdateSl === 'function') {
          const lastSyncSl = Number(b.lastExchangeSl) || 0;
          const slDeltaPct = lastSyncSl > 0 ? Math.abs(deepEval.trailedStopLoss - lastSyncSl) / lastSyncSl : 1;
          const slRetryAt = Number(b.slNextRetryAt) || 0;
          if (slRetryAt > now) {
            b.slSyncPending = true;
          } else if (slDeltaPct >= 0.0005) {
            try {
              const slRes = await p.liveUpdateSl({ ...b, stopLoss: deepEval.trailedStopLoss, takeProfit: syncTargetTp });
              if (slRes?.ok) {
                b.lastExchangeSl = deepEval.trailedStopLoss;
                if (Number(syncTargetTp) > 0) b.lastExchangeTp = syncTargetTp;
                b.tpSyncPending = false;
                b.slSyncPending = false;
                b.slNextRetryAt = 0;
                b.slLastSyncError = null;
              } else {
                b.slSyncPending = true;
                b.slNextRetryAt = now + (Number(slRes?.retryAfterMs) > 0 ? Number(slRes.retryAfterMs) : 60_000);
                b.slLastSyncError = String(slRes?.error || slRes?.readBackError || 'exchange SL unverified').slice(0, 180);
              }
            } catch (e) {
              b.slSyncPending = true;
              b.slNextRetryAt = now + 60_000;
              b.slLastSyncError = String(e?.message || e).slice(0, 180);
            }
          }
        }
        _logEvent('sl-trail', `🛡️ DEEP MONITOR SL TRAILED ${b.symbol} (${b.side}): SL ${prevSl} → ${deepEval.trailedStopLoss} [${deepEval.stageLabel}] @ LTP ${rawQuote} (${deepEval.currentR >= 0 ? '+' : ''}${deepEval.currentR}R)`);
      } else if (b.slSyncPending && isLiveTpRow && typeof p.liveUpdateSl === 'function') {
        if (!(Number(b.slNextRetryAt) > now)) {
          try {
            const slRes = await p.liveUpdateSl({
              ...b,
              stopLoss: b.trailedStopLoss ?? b.stopLoss,
              takeProfit: syncTargetTp,
            });
            if (slRes?.ok) {
              const syncedSl = b.trailedStopLoss ?? b.stopLoss;
              if (Number(syncedSl) > 0) b.lastExchangeSl = syncedSl;
              b.slSyncPending = false;
              b.slNextRetryAt = 0;
              b.slLastSyncError = null;
              _logEvent('sl-sync', `🛡️ SL SYNC RECOVERED ${b.symbol} (${b.side}): exchange SL re-armed at ${syncedSl}`);
            } else {
              b.slNextRetryAt = now + (Number(slRes?.retryAfterMs) > 0 ? Number(slRes.retryAfterMs) : 60_000);
              b.slLastSyncError = String(slRes?.error || slRes?.readBackError || 'exchange SL unverified').slice(0, 180);
            }
          } catch (e) {
            b.slNextRetryAt = now + 60_000;
            b.slLastSyncError = String(e?.message || e).slice(0, 180);
          }
        }
      }

      // v21.24.0 SMART TRAIL v2 telemetry + ROLLING TP2 (enforce only moves the target).
      b.smartTrail = deepEval.smartTrail || null;
      // [PRE-TP1 AUDIT] Keep the LAST pre-TP1 shadow snapshot. After TP1/TP2 the
      // evaluator stops computing it (null); `|| null` used to wipe the audit
      // trail exactly when a closed trade is inspected.
      if (deepEval.preTp1Trail) b.preTp1Trail = deepEval.preTp1Trail;
      if (deepEval.smartSlTrail) b.smartSlTrail = deepEval.smartSlTrail;
      if (deepEval.t2Extended && Number(deepEval.t2) > 0) {
        const prevT2 = b.t2;
        b.t2 = deepEval.t2;
        b.t2Extensions = deepEval.t2Extensions;
        b.lastTpExtendAt = now;
        if (isLiveTpRow) b.tpSyncPending = true;
        if (livePaper?.id != null && typeof paper.updatePaperTradeTarget2 === 'function') {
          try { paper.updatePaperTradeTarget2(livePaper.id, deepEval.t2); } catch { /* non-fatal */ }
        }
        if (isLiveTpRow && typeof p.liveUpdateSl === 'function') {
          try {
            const tpRes = await p.liveUpdateSl({ ...b, stopLoss: b.trailedStopLoss ?? b.stopLoss, takeProfit: syncTargetTp });
            if (tpRes?.ok) {
              b.lastExchangeTp = syncTargetTp;
              b.tpSyncPending = false;
              if (Number(b.trailedStopLoss ?? b.stopLoss) > 0) b.lastExchangeSl = b.trailedStopLoss ?? b.stopLoss;
            }
          } catch { /* non-fatal — pending retry below / 3s loop re-pushes TP */ }
        }
        _logEvent('tp-extend', `🎯 SMART TRAIL v2 ROLLING TP2 ${b.symbol} (${b.side}): T2 ${prevT2} → ${b.t2} [#${b.t2Extensions}] @ LTP ${rawQuote} (${deepEval.currentR >= 0 ? '+' : ''}${deepEval.currentR}R · SL ${b.trailedStopLoss ?? b.stopLoss} locked)`);
      } else if (b.tpSyncPending && isLiveTpRow && typeof p.liveUpdateSl === 'function') {
        try {
          const tpRes = await p.liveUpdateSl({ ...b, stopLoss: b.trailedStopLoss ?? b.stopLoss, takeProfit: syncTargetTp });
          if (tpRes?.ok) {
            b.lastExchangeTp = syncTargetTp;
            b.tpSyncPending = false;
            if (Number(b.trailedStopLoss ?? b.stopLoss) > 0) b.lastExchangeSl = b.trailedStopLoss ?? b.stopLoss;
            _logEvent('tp-sync', `🎯 SMART TRAIL v2 TP SYNC RECOVERED ${b.symbol} (${b.side}): exchange TP re-armed at ${syncTargetTp} [#${b.t2Extensions || 0}]`);
          }
        } catch { /* non-fatal — next tick retries */ }
      }

      // v21.54.0 [EXIT CONFIG HONESTY]: honour feeAwareReversalExit:false —
      // no reversal-based early close; SL / T1 / T2 manage the trade.
      const revEval = (cfg.feeAwareReversalExit !== false && revByRow) ? evaluateFeeAwareReversalExit({
        side: b.side,
        entry: b.entry,
        ltp: rawQuote,
        stopLoss: livePaper?.stopLoss ?? b.stopLoss,
        target1: b.t1,
        target2: b.t2,
        tp1Hit: Boolean(livePaper?.t1Hit || b.t1Hit),
        bookedPnl: Number(livePaper?.realizedPnl ?? b.bookedPnl ?? 0),
        qty: Number(livePaper?.qty ?? b.qty ?? 1),
        market: b.execMarket || b.market,
        reversalConfirmed: true,
        reversalReasons: [`board flipped ${oppSide} (${effRow?.superScore ?? '—'}${effRow?.__snapshot ? ' · snap' : ''})`],
      }) : null;

      // v21.22.0 CONCRETE PREMATURE-CLOSE FIREWALL ON LIVE POSITIONS:
      // 1. On LIVE CoinDCX positions, native exchange TP/SL orders guard initial Stop-Loss.
      //    Never software-close a LIVE position in the first 90s of opening (unless TP2 hit),
      //    and never software-close a LIVE position on a minor negative wobble (`!feeCovered` and `currentR > -1.02`).
      // 2. For reversal profit-booking on LIVE positions, require net favorable price move >= 0.20%
      //    (>= +2.0% ROE at 10x) so round-trip CoinDCX taker fees + GST (~₹50) are 100% covered!
      const isLivePos = b.executionMode === 'LIVE';
      const tradeAgeMs = Math.max(0, now - (Number(b.openedAt) || now));
      const isRuntimeClock = p.now == null;
      const movePctFromEntry = Number(b.entry) > 0 ? Math.abs(rawQuote - Number(b.entry)) / Number(b.entry) : 0;
      const targetReachedClose = Boolean(deepEval.tp2Hit || (rowCloseAtTp1 && deepEval.tp1Hit));
      const liveFeeSafeProfitMove = !isLivePos || movePctFromEntry >= 0.0020 || targetReachedClose;
      const hasProgressedIntoProfitStage = deepEval.peakR >= 0.35 || (b.deepMonitorStage && b.deepMonitorStage !== 'STAGE_0_INITIAL_GUARD');
      const allowDefensiveSlClose = !isLivePos
        ? deepEval.shouldExitDefensiveSl
        : (deepEval.shouldExitDefensiveSl && deepEval.currentR <= -1.02 && (!isRuntimeClock || tradeAgeMs >= 90_000));
      const allowLiveExitAfterGrace = !isLivePos
        || !isRuntimeClock
        || tradeAgeMs >= 90_000
        || (deepEval.feeCovered && liveFeeSafeProfitMove && hasProgressedIntoProfitStage)
        || (rowCloseAtTp1 && deepEval.tp1Hit)
        || (deepEval.tp2Hit && movePctFromEntry >= 0.0040);

      const shouldExitByReversalOrTrail = Boolean(
        allowLiveExitAfterGrace && (
          ((revEval?.shouldExit && revEval?.feeCovered) && liveFeeSafeProfitMove)
          || (deepEval.shouldBookProfitNow && liveFeeSafeProfitMove)
          || allowDefensiveSlClose
        )
      );

      const ucFlipConfirmed = flipConfirmed;
      const ucFlipAgeOk = !isRuntimeClock || tradeAgeMs >= (isLivePos ? UC_FLIP_MIN_AGE_MS_LIVE : UC_FLIP_MIN_AGE_MS_PAPER);
      // v21.56+ [RUNNER GUARD]: a trade that already proved itself
      // (peakR >= 0.5R) belongs to the trail, not the flip — cutting it on a
      // board flick gives back the whole move (LTC peak 0.89 -> exit -0.82R).
      // UC-flip only fires on never-green / barely-green trades (peakR < 0.5).
      // v21.56+ [PULLBACK-PHASE]: a flip cut during PULLBACK/RETEST is a
      // retest being misread as a reversal. Only flip-cut when the phase
      // is CONFIRMED (swing break / through entry) or when no phase
      // evidence exists (legacy behaviour). The trail owns the pullback.
      const _phaseHold = ['PULLBACK', 'RETEST'].includes(String(deepEval.pullbackPhase?.phase || '').toUpperCase());
      const ucFlipProtectiveExit = Boolean(
        ucFlipConfirmed
        && cfg.ucFlipReverse !== false
        && ucFlipAgeOk
        && !targetReachedClose
        && !shouldExitByReversalOrTrail
        && !_phaseHold
        && Number(deepEval.peakR) < 0.5
      );
      // v21.46.x [ADVERSE-PROTECTIVE EXIT] — a red trade (peakR < 1.0, so the
      // no-loss trail has nothing to lock) that now shows a CONFIRMED
      // contra-signal (RV2 tier ≥ 1 / board-flip) is cut at a bounded loss
      // instead of bleeding to the far −1R stop. Shadow default: `wouldExit`
      // is logged as evidence, no close. Enforce: folds into shouldExitNow and
      // reuses the live-close verdict-check + 90s grace below. Only-ever-cuts-
      // earlier — the exchange stop stays the backstop; it never loosens risk.
      // v21.56+ [APX VELOCITY GEAR — SWEEP LANE]: same velocity confirmation
      // the super-agent lane already uses, built from this sweep's own
      // per-tick quotes (60s window, hard 0.35% / 0.18%+3 consecutive).
      // Records the current quote BEFORE the check so the freshest sample
      // counts; gear only relaxes the cut line (config velocityThresholdR),
      // never a standalone exit, and only when enabled.
      _recordSweepVelocitySample(b.market, b.symbol, rawQuote, now);
      const sweepVelocityAdverse = cfg.adverseProtectiveVelocityGear !== false
        && _sweepVelocityAdverse(b.market, b.symbol, b.side, now);
      const apx = evaluateAdverseProtectiveExit({
        mode: adverseProtectiveExitMode(),
        side: b.side,
        currentR: deepEval.currentR,
        peakR: deepEval.peakR,
        contraTier: deepEval.reversalGuardV2?.tier ?? 0,
        contraReason: deepEval.reversalGuardV2?.reason ?? null,
        // v21.46.x: gate the board-flip contra-signal on a CONFIRMED reversal,
        // so a pullback flicker can't trigger the adverse cut. The RV2
        // contraTier path above is independent (closed-candle structure).
        boardFlipped: flipConfirmed && !unstable(effRow),
        tp2Hit: deepEval.tp2Hit,
        adverseThresholdR: Number(cfg.adverseProtectiveThresholdR ?? -0.35),
        neverGreenThresholdR: Number(cfg.adverseProtectiveNeverGreenR ?? -0.20),
        adverseFloorR: Number(cfg.adverseProtectiveFloorR ?? -1.0),
        peakRMax: Number(cfg.adverseProtectivePeakRMax ?? 0.5),
        velocityAdverse: sweepVelocityAdverse,
        velocityThresholdR: Number(cfg.adverseProtectiveVelocityThresholdR ?? -0.18),
        // v21.56+ [PULLBACK-PHASE]: hold in PULLBACK/RETEST — cut only on
        // CONFIRMED (swing break / through entry) or no phase evidence.
        pullbackPhase: deepEval.pullbackPhase?.phase ?? null,
      });
      // Respect the same 90s live grace as the reversal/trail path: never
      // software-cut a freshly-opened LIVE position in its first 90s.
      const adverseProtectiveExit = apx.shouldExit && (isLivePos ? allowLiveExitAfterGrace : true);
      if (apx.wouldExit && adverseProtectiveExitMode() === 'shadow' && !adverseProtectiveExit) {
        _logEvent('apx-shadow', `🛡️ ADVERSE-PROTECTIVE SHADOW ${b.symbol} ${b.side} @ ${rawQuote} (${deepEval.currentR}R · ${apx.reason}${apx.velocityGear ? ' · SWEEP-VELOCITY-GEAR' : ''}) — would cut now at a bounded loss; flip adverseProtectiveExit to enforce to act`);
      }
      const shouldExitNow = shouldExitByReversalOrTrail || ucFlipProtectiveExit || adverseProtectiveExit;

      if (shouldExitNow) {
        // v21.23.10 [LIVE-CLOSE-VERDICT]: exchange close ka verdict CHECK hota
        // hai. closeCoinDcxActivePosition FAILURE par {ok:false} deta hai
        // (throw kabhi nahi) — pehle wo verdict ignore hota tha + `|| LIVE`
        // clause book row ko CLOSED book kar deta tha jabki exchange par
        // leveraged position ABHI BHI KHULA tha (user "trade band ho gaya"
        // samajh baithta, sync usi ko naye row me re-adopt karta — fabricated
        // close record + churn). Ab {ok:false} = row OPEN + syncError stamp +
        // agle tick retry. undefined/legacy stub contract permissive rehta hai.
        let liveCloseFailed = null;
        let liveClosePnl = null;
        if (b.executionMode === 'LIVE' && typeof p.liveClose === 'function') {
          try {
            const lc = await p.liveClose(b);
            const lcPnl = Number(lc?.realizedPnl ?? lc?.pnl);
            if (lc?.ok !== false && Number.isFinite(lcPnl)) liveClosePnl = lcPnl;
            // v21.23.12 [NULL-VERDICT HONESTY]: routes ka wrapper `.catch(() => null)`
            // hai — closeCoinDcxActivePosition kabhi throw nahi karta, par
            // AGAR wrapper me kuch bhi throw hua to null aata tha aur null
            // falsy hone par row CLOSED ho jaata tha jabki exchange position
            // khuli ho sakti thi (fabricated-CLOSE trap ek refactor door tha).
            // undefined = documented legacy permissive stub contract (S3 pin)
            // — PERMISSIVE rehta hai; null = wrapper catch → FAIL.
            if (lc === null) liveCloseFailed = 'liveClose wrapper threw / returned null — treated as FAILED (exchange state unknown)';
            else if (lc && lc.ok === false) liveCloseFailed = lc.error || lc.reason || 'exchange close failed';
          } catch { /* non-fatal — legacy permissive close, sync re-adopts */ }
        }
        if (liveCloseFailed) {
          b.syncError = String(liveCloseFailed).slice(0, 200);
          _logEvent('live-close-failed', `⚠️ LIVE close FAILED ${b.symbol} — book row OPEN (close VERIFIED nahi hua: position still active ya exchange state unknown): ${b.syncError} — next tick retry`);
          continue;
        }
        const closeReason = (rowCloseAtTp1 && deepEval.tp1Hit)
          ? 'TP1_TARGET_HIT_FULL_PROFIT'
          : ucFlipProtectiveExit
            ? 'UC_FLIP_MINIMAL_LOSS_EXIT'
            : adverseProtectiveExit
              ? 'ADVERSE_PROTECTIVE_LOSS_EXIT'
              : (revEval?.shouldExit ? revEval.stage : (deepEval.exitReason || 'DEEP_MONITOR_PROFIT_BOOK'));
        const r = paper.closePaperTrade(b.paperId, {
          ...(p.quotes || {}),
          [b.symbol]: { price: rawQuote },
          [`${b.execMarket || b.market}|${b.symbol}`]: { price: rawQuote },
        }, closeReason);
        // v21.23.12 [PAPER-MIRROR VOID]: LIVE row CLOSED par mirror close FAIL
        // (r not ok) hone par paper row OPEN reh jaati thi → wahi trade dobara
        // paper-side SL/T2 se book hota (double-booked track-record poison —
        // v21.23.10 voidPaperTrade cure ka yahi missing twin). Mirror ab VOID.
        if (b.executionMode === 'LIVE' && b.paperId && r && r.ok === false && typeof paper.voidPaperTrade === 'function') {
          try {
            paper.voidPaperTrade(b.paperId);
            _logEvent('paper-mirror-voided', `⚠️ LIVE close ${b.symbol} — paper-mirror close failed (${String(r.error || r.reason || '').slice(0, 80)}), mirror VOID kiya gaya (double-book cure)`);
          } catch { /* best-effort */ }
        }
        if (r?.ok || b.executionMode === 'LIVE') {
          const ccyPrefix = (b.ccy === 'USDT' || b.ccy === 'USDC') ? '$' : '₹';
          b.status = 'CLOSED';
          b.closeReason = closeReason;
          b.closedAt = now;
          const estimatedPnl = r?.trade?.realizedPnl ?? revEval?.netTotalPnl ?? deepEval.grossPnl;
          if (b.executionMode === 'LIVE' && liveClosePnl != null) {
            b.pnl = liveClosePnl;
            b.pnlVerified = true;
            b.pnlSource = 'EXCHANGE';
          } else if (b.executionMode === 'LIVE') {
            // Exchange close response carried no realized P&L. Keep the honest
            // estimate but never present it as verified exchange truth.
            b.pnl = estimatedPnl;
            b.pnlVerified = false;
            b.pnlSource = 'ESTIMATE';
          } else {
            b.pnl = estimatedPnl;
            b.pnlVerified = true;
            b.pnlSource = 'PAPER';
          }
          out.closed.push({
            symbol: b.symbol,
            market: b.market,
            reason: b.closeReason,
            pnl: b.pnl,
            pnlVerified: b.pnlVerified,
            feeCovered: Boolean(revEval?.feeCovered || deepEval.feeCovered),
            feeBePrice: revEval?.feeBePrice ?? deepEval.feeBreakevenPrice,
            trailedStopLoss: b.trailedStopLoss ?? b.stopLoss,
          });
          _logEvent(ucFlipProtectiveExit ? 'flip-exit' : 'reversal-exit', ucFlipProtectiveExit
            ? `🔁 UC FLIP MINIMAL-LOSS EXIT ${b.symbol} ${b.side} @ ${rawQuote} — board ${oppSide} PAKKA hone par full SL (-1R) se pehle bacha liya (R ${deepEval.currentR})`
            : `REVERSAL FEE-SAFE EXIT ${b.symbol} @ ${rawQuote} (reason ${b.closeReason} · fee floor ${deepEval.feeBreakevenPrice}) — pnl ${ccyPrefix}${b.pnl ?? '—'}${b.pnlVerified === false ? ' (ESTIMATE - exchange P&L not reported)' : ''}`);
          if (typeof p.notify === 'function') {
            try {
              const exitMsg = ucFlipProtectiveExit
                ? `🔁 MTF AUTO UC FLIP: ${b.symbol} ${b.side} closed @ ${rawQuote} MINIMAL LOSS (${deepEval.currentR}R) — board ${oppSide} PAKKA, reverse entry opening...`
                : `🛡️ MTF AUTO Deep Monitor Exit: ${b.symbol} ${b.side} closed @ ${rawQuote} (${b.closeReason}) — net pnl ${ccyPrefix}${b.pnl ?? '—'}${b.pnlVerified === false ? ' (estimate)' : ''}`;
              await p.notify(exitMsg);
            } catch { /* non-fatal */ }
          }
          // v21.23.8: UC-confirmed flip ke baad IMMEDIATE same-symbol reverse
          // entry (minimal-loss close + reverse = ek atomic smart move). TP2
          // complete hua ho to flip NAHI — "TP1/TP2 tak full trade complete"
          // ho chuka hai, naya signal normal entry path se aayega.
          if (ucFlipConfirmed && cfg.ucFlipReverse !== false && !deepEval.tp2Hit) {
            await _tryOpenUcFlipReverse({
              b, boardRow: effRow, ltp: rawQuote, p, cfg, out, now,
            });
          }
        }
      } else if (revByRow && revEval && !revEval.feeCovered && !(cfg.ucFlipReverse !== false && ucFlipAgeOk)) {
        _logEvent('reversal-hold', `REVERSAL FEE-GUARD HOLD ${b.symbol}: ltp ${rawQuote} has not cleared fee-breakeven ${revEval.feeBePrice} — holding to prevent fee loss (SL tightened to ${b.trailedStopLoss ?? b.stopLoss})`);
      }
    }
    if (deepMonDecisionCount > 0) {
      _stampDeepMonitorHeartbeat({ source: 'auto-tick-15s', now, count: deepMonDecisionCount });
    }
    _persistState();
  }

  // ---------- 1) TIME-STOP sweep on LINKED trades ----------
  // Extracted to mtfAutoTimeStopSweep so the 3s fast paper loop can also run
  // it locally without waiting on network-dependent tick setup.
  if (cfg.timeStopEnabled && typeof paper.closePaperTrade === 'function') {
    const ts = mtfAutoTimeStopSweep({ paper, quotes: p.quotes, now, cfg, notify: p.notify });
    out.closed.push(...ts.closed);
    _persistState();
  }

  // ---------- 1a) v21.55.0 FIXED ₹ DAILY PROFIT-BOOK / LOSS-CAP STOP ----------
  // Profit target hit OR loss cap hit (session lane ke apne ₹ ledger par)
  // → NAYI entries band. Khule positions upar 0b/1 me manage ho chuke.
  // NOTE: ye gate har tick pe chalta hai — cap hit hote hi next tick se
  // auto trades ruk jate hain, koi manual switch / restart zaroori nahi.
  {
    const dailyCap = evaluateDailyCaps(cfg, { liveOnly: isLiveSession, now });
    if (dailyCap?.stopped) {
      out.skipped.push(`🛑 DAILY ${isLiveSession ? 'LIVE' : 'PAPER'} STOP: ${dailyCap.reason} — no new entries today (${dailyCap.dayKey}); existing positions still deep-monitored`);
      const stCap = _loadState();
      stCap.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4) };
      _persistState();
      return out;
    }
  }

  // ---------- 1b) v21.24.0 PHASE 0 LIVE ENTRY PAUSE ----------
  // Existing OPEN positions upar 0b/1 me already manage ho chuke (deep monitor,
  // trailing SL, exchange SL sync, time-stop). Pause sirf NAYE entries rokta
  // hai — executionMode ko paper karne se live position ka management bhi
  // badal jata, isliye alag explicit switch.
  if (cfg.liveEntryPaused === true && isLiveSession) {
    out.skipped.push('LIVE entries paused (Phase 0 safety) — existing positions still deep-monitored + SL-managed');
    const stp = _loadState();
    stp.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4) };
    _persistState();
    return out;
  }

  // ---------- 2) NEW ENTRIES per desk (STRICT 1-TRADE-PER-SESSION FULL-WALLET LOCK) ----------
  if (!cfg.enabled) {
    out.skipped.push('auto-link OFF');
    const stf = _loadState();
    stf.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4) };
    _persistState();
    return out;
  }

  // ---------- 2a) v21.29.0 [R2 LIVE ARM RISK GATE] ----------
  // New LIVE entries require the four money caps (per-trade %, leverage,
  // wallet deploy %, daily loss %). A config that intentionally runs without
  // them must carry the persisted typed acknowledgement. This gate is applied
  // PER ROW at the actual live-order decision below — paper/SIM rows in a
  // mixed session (e.g. India live + crypto paper, or EQUITY SIM) keep
  // working. Existing LIVE positions above were already managed.
  const liveArm = isLiveSession ? evaluateLiveArmRisk(cfg) : null;
  const lossPause = isLiveSession
    ? evaluateConsecutiveLossPause({
      closedRows: _loadState().book,
      liveOnly: true,
      pauseAfter: cfg.consecutiveLossPauseAfter,
      pauseMin: cfg.consecutiveLossPauseMin,
      now,
    })
    : null;

  // v21.22.0 USER SPEC:
  // "ab sirf auto trade button activate hone par Strong trade ko verfied signal lagna chahiye
  //  long or short accurately aur 1 session me ek hi trade aur full amount of wallet ka
  //  ye trade hone ke baad then next trade ek sath 2 trades mat lagao"
  // (isLiveSession upar compute hota hai — openSymbols ko bhi scope karta hai.)
  // v21.35.6 [UNIVERSAL MULTI-TRADE]: multiTradeMode ON ke waqt 1-trade/session
  // lock OFF — har eligible signal apni individual trade kholta hai, cap
  // maxConcurrentTrades tak. OFF (default) pe legacy 1-trade behaviour EXACT
  // same rehta hai (v21.22.0 user spec).
  const currentOpenInSession = sessionOpen();
  // v21.36.9 [METALS-ONLY]: XAU + XAG are allowed to coexist (one each) even
  // when the generic multiTradeMode flag is OFF. Cap/leverage/wallet split are
  // metals-scoped, so no other desk inherits this behaviour.
  const multiTrade = cfg.multiTradeMode === true
    || (metalsMode && (Number(cfg.metalsMaxConcurrent) || 2) > 1);
  const maxConcurrent = Math.max(1, Number(
    metalsMode ? cfg.metalsMaxConcurrent : cfg.maxConcurrentTrades,
  ) || (metalsMode ? 2 : 3));
  if (isLiveSession && !multiTrade && currentOpenInSession.length >= 1) {
    const act = currentOpenInSession[0];
    out.skipped.push(`1 session = 1 trade lock: ${act?.symbol || 'trade'} (${act?.side || ''}) already active — next trade only after current trade finishes`);
    const stf = _loadState();
    stf.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4) };
    _persistState();
    return out;
  }
  if (isLiveSession && multiTrade && currentOpenInSession.length >= maxConcurrent) {
    out.skipped.push(`multi-trade cap: ${currentOpenInSession.length}/${maxConcurrent} open — new entries only after one closes`);
  }

  // v21.23.6 USER SPEC: successful close ke BAAD LIVE re-entry pe 5-minute
  // PROFIT-COOLDOWN — "jab trade successful close hone LIVE Auto trade 5 min
  // ka cooldown lagake then phir ELITE top trade verify karke trade lagana
  // chahiye". Cooldown ke BAAD elite-gate (neeche) hi entry allow karta hai.
  // v21.35.6: multi-trade universal mode does NOT globally pause on the last
  // profitable close — each symbol's own per-symbol cooldown (cooldownMin)
  // still guards against immediate re-entry on the SAME symbol, but other
  // symbols' fresh signals must be able to open alongside. Legacy path keeps
  // the global 5-min profit cooldown.
  const postSuccessCooldownMs = Math.max(0, Number(cfg.postSuccessCooldownMin ?? 5)) * 60_000;
  if (isLiveSession && !multiTrade && postSuccessCooldownMs > 0) {
    const lastSuccessAt = _lastProfitCloseAt(isLiveSession);
    if (lastSuccessAt && now - lastSuccessAt < postSuccessCooldownMs) {
      const leftMin = +((postSuccessCooldownMs - (now - lastSuccessAt)) / 60_000).toFixed(1);
      out.skipped.push(`post-success cooldown: ${leftMin}m left (last profitable close ${Math.round((now - lastSuccessAt) / 60_000)}m ago — re-entry ELITE-verified only after cooldown)`);
      const stf = _loadState();
      stf.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4) };
      _persistState();
      return out;
    }
  }

  // v21.35.6: out.opened.length tracks new trades THIS run → universal mode
  // scales qty to split the wallet across the planned batch.
  for (const market of ['INDIA', 'CRYPTO']) {
    if (out.opened.length >= 1 && !multiTrade) break;
    // multi-trade: keep looping desks until the session cap (maxConcurrent) is met
    if (isLiveSession && currentOpenInSession.length + out.opened.length >= maxConcurrent) break;
    const deskOn = market === 'INDIA' ? cfg.desks.india : cfg.desks.crypto;
    if (!deskOn) { out.skipped.push(`${market} desk off`); continue; }
    // market gate
    if (market === 'INDIA' && !(isNseMarketOpen() && freshEntriesAllowedFor('INDIA'))) { out.skipped.push('INDIA: NSE closed / past 15:00 cutoff'); continue; }
    const board = p.boards?.[market];
    if (!board?.ok || !Array.isArray(board.rows)) { out.skipped.push(`${market}: board unavailable`); continue; }

    _rollDayIfNeeded();
    const stDay = _loadState(); // day counters (rolled above)
    // v21.23.18: LIVE session me day quota sirf LIVE rows ka — PAPER test
    // trades real live quota ko consume nahi karte.
    // v21.25.1: PAPER session me bhi sirf AUTO-opened rows quota count karti
    // hain — manual 🧪 PAPER test clicks auto engine ko din bhar block nahi
    // kar sakte.
    const dayRows = stDay.book.filter(b => isSessionQuotaEntry(b, isLiveSession));
    // budget / quota gates (market-wise counters use the SAME day bucket)
    const deskDay = dayKeyFor(market === 'INDIA' ? 'INDIA' : 'CRYPTO');
    const dayCountForDesk = dayRows.filter(b => b.market === market && b.dayKey === deskDay).length;
    // The global counter must respect each desk's own session boundary:
    // INDIA rolls at IST midnight, CRYPTO/FUTURES at UTC midnight. A single
    // st.dayCount rolled only at IST midnight let crypto reset its desk bucket
    // at UTC midnight while the global cap stayed stuck for another 5.5h (and
    // vice versa). Count rows against their own market's current day instead.
    const dayCountAllDesks = dayRows.filter(b => b.dayKey === dayKeyFor(b.market, new Date(now))).length;
    const openForDesk = sessionOpen().filter(b => b.market === market).length;
    const isLiveExecActive = isLiveSession;
    // v21.35.6: multi-trade mode raises the concurrent-open cap to
    // maxConcurrentTrades; legacy path stays 1 (live) / cfg.maxOpenPositions.
    const effectiveMaxOpenPositions = multiTrade
      ? Math.min(Number(metalsMode ? cfg.metalsMaxConcurrent : cfg.maxConcurrentTrades) || (metalsMode ? 2 : 3), 10)
      : (isLiveExecActive ? 1 : cfg.maxOpenPositions);
    const effectiveMaxTradesPerDay = Number(cfg.maxTradesPerDay) || 0;
    const quotaUnlimited = !(effectiveMaxTradesPerDay > 0);
    if (!quotaUnlimited && dayCountAllDesks >= effectiveMaxTradesPerDay) { out.skipped.push(`${market}: daily quota ${dayCountAllDesks}/${effectiveMaxTradesPerDay} done`); continue; }
    if (!quotaUnlimited && dayCountForDesk >= effectiveMaxTradesPerDay) { out.skipped.push(`${market}: desk quota done`); continue; }
    if (openForDesk >= effectiveMaxOpenPositions || sessionOpen().length >= effectiveMaxOpenPositions) { out.skipped.push(`${market}: max open positions (${openForDesk}/${effectiveMaxOpenPositions})`); continue; }
    const dayWalletINR = Number(p.walletEquityINR) > 0 ? Number(p.walletEquityINR) : Number(cfg.walletAmountINR) || 10000;
    const effectiveMaxPositionsINR = (!isLiveExecActive && cfg.paperWalletLeverageSizing === true && dayWalletINR > 0)
      ? Math.max(Number(cfg.maxPositionsINR) || 0, Math.ceil(dayWalletINR * 50 * Math.max(1, effectiveMaxOpenPositions)))
      : cfg.maxPositionsINR;
    if (_openNotionalINR(isLiveSession) >= effectiveMaxPositionsINR) { out.skipped.push(`${market}: notional budget full (₹${Math.round(_openNotionalINR(isLiveSession))}/${effectiveMaxPositionsINR})`); continue; }
    // v21.55.0: fixed ₹ profit-book/loss-cap gate ab session-lane (₹ INR)
    // level pe tick-level check 1a me already enforce hota hai — desk-wise
    // % dailyLossPct legacy fallback sirf tab jab fixed cap set NAHI hai,
    // taaki desk-specific (INDIA vs CRYPTO) % stop puraana behaviour rakhe.
    const dayCaps = computeEffectiveRiskCaps(cfg, dayWalletINR);
    if (dayCaps.dailyLossCapINR != null && !dayCaps.liveDailyLossCapINR && !dayCaps.paperDailyLossCapINR) {
      const realizedToday = _dailyRealizedPnlForMarket(market, isLiveSession, now);
      if (realizedToday <= -dayCaps.dailyLossCapINR) {
        out.skipped.push(`${market}: daily loss stop hit (${realizedToday.toFixed(2)} <= -${dayCaps.dailyLossCapINR}) — no new entries today`);
        continue;
      }
    }

    // v21.23.8 USER SPEC: "sirf FUTURES USDT & EQUITY SIM aur GOLD & SILVER
    // me hi trade lagna chahiye" — crypto-desk auto-pool ab teen ALLOWED
    // domain ka hai: FUTURES USDT perps (board.rows) + GOLD/SILVER XAU/XAG
    // perps (metalsRows) + EQUITY SIM US-desk rows (equitySimRows → paper
    // GLOBALFUTURES/USDC sim entries — CoinDCX par listed nahi, SIM only).
    // CoinDCX SPOT (SYM-INR) is pool me KABHI tha hi nahi (execMarket hamesha
    // FUTURES/GLOBALFUTURES/INDIA), aur v21.23.8 ne executeSignal ko SPOT
    // FULL-STOP gate diya hai — spot ka koi auto path bachta hi nahi.
    // v21.36.9 [METALS-ONLY]: XAU/XAG pool comes from `metalsRowsAll` so a
    // sub-50 NEUTRAL row is still visible for exact near-miss reporting (and
    // the gate fires the instant score/trigger/direction qualify). Duplicates
    // from board.rows are de-duped by normalized base.
    const metalsPool = metalsMode
      ? (() => {
          const seen = new Set();
          const src = [
            ...(Array.isArray(board.metalsRowsAll) ? board.metalsRowsAll : []),
            ...(Array.isArray(board.metalsRows) ? board.metalsRows : []),
            ...(Array.isArray(board.rows) ? board.rows : []),
          ];
          return src.filter(r => {
            const sym = metalsSymbolOf(r?.symbol);
            if (!sym || seen.has(sym)) return false;
            seen.add(sym);
            return true;
          });
        })()
      : null;
    // v22.0 [SINGLE STRONG BOARD]: CRYPTO desk ab sirf STRONG board
    // (15m+5m, score >= 80) use karta hai — metals/equity-sim rows is
    // board me nahi hain, isliye CRYPTO pool sirf board.rows hai.
    const isStrongBoard = market === 'CRYPTO' && board?.mode === 'STRONG_15_5';
    const poolRows = metalsMode
      ? metalsPool
      : (isStrongBoard
        // Engine must scan the FULL universe, not the UI's top-6 slice.
        // `board.rows` is capped at 12 (cache) and often holds only
        // ELITE/STRONG-tier rows; `scanRows` carries all 52 scored
        // rows — a fired+verified 74+ ACTION row below the top-12
        // cutoff was invisible to the engine and never traded.
        ? [...(board.scanRows || board.rows || [])]
        : market === 'CRYPTO'
          ? (() => {
              const poolSeen = new Set();
              const merged = [];
              for (const row of [
                ...(board.rows || []),
                ...(Array.isArray(board.autoPoolRows) ? board.autoPoolRows : []),
                ...(Array.isArray(board.universalRows) ? board.universalRows : []),
                ...(Array.isArray(board.metalsRows) ? board.metalsRows : []),
                ...(Array.isArray(board.metalsRowsAll) ? board.metalsRowsAll : []),
                ...(Array.isArray(board.equitySimRows) ? board.equitySimRows : []),
              ]) {
                const sKey = normalizeLinkSymbol(row?.symbol, market) || String(row?.symbol || '').toUpperCase();
                if (!sKey || poolSeen.has(sKey)) continue;
                poolSeen.add(sKey);
                merged.push(row);
              }
              return merged;
            })()
          : [
              ...(board.rows || []),
              ...(Array.isArray(board.autoPoolRows)
                ? board.autoPoolRows.filter(a => !(board.rows || []).some(r => r?.symbol === a?.symbol))
                : []),
            ]);
    // v21.37.0 [COOLDOWN BYPASS REMOVED]: the old live-only
    // `sessionOpen().length === 0` bypass skipped the per-symbol cooldown
    // whenever nothing was open — exactly the window right after a close, so
    // the same symbol re-entered minutes later (the XAU/XAG churn signature).
    // The persisted per-symbol cooldown now always applies; the confirmed
    // flip-reverse lane remains the one intentional immediate re-entry.
    const effectiveLastEntryAt = stDay.perSymbolLast;
    // v21.23.10 [THRASH-CURE]: failed-LIVE-attempt per-symbol ESCALATING backoff
    // (5m→10m→20m→…cap 4h). v21.37.0: the old success-cooldown bypass is gone,
    // so this backoff now stacks on top of the always-on per-symbol cooldown —
    // a rejected attempt (creds/arming/exchange error) cannot be retried every
    // ~10s by the three loops (10s probe / 15s recheck / 60s sweep).
    const failMap = stDay.failedLiveAttempts || {};
    // v21.35.7 [UNIVERSAL-LIVE FLOOR]: the candidate stage (dualAutoCandidates)
    // filters on cfg.minScore (75) — if the live floor is LOWER than that,
    // weaker signals never even become candidates. Effective candidate bar =
    // min(minScore, universalLiveFloor). Legacy (floor 80 default): min(75,80)
    // = 75 → byte-identical to before.
    // P2.1: in LIVE mode the candidate bar is raised to the ACTION floor (65)
    // so WATCH-tier rows never even become live candidates; PAPER keeps the
    // stored floor untouched (backtests stay byte-identical).
    // v21.44.2 [LEAN ENTRY LANE]: resolve the whole lane policy ONCE per
    // market. `lean` (default ON) relaxes the candidate AND-bar (drops
    // aiGuard/trap/zone/counterTrend), bypasses the STRONG/ELITE tier gate,
    // widens the live floor to 75, and forces every secondary QUALITY gate
    // (consensus + MC-odds/breakout/late-wave/fidelity) to measure-only
    // (shadow). Hard safety (direction-verified, SL/target, freshness,
    // risk caps, loss-churn, direction-lock, dedup) stays blocking.
    const lane = resolveLeanLaneModes(cfg);
    const lean = lane.lean;
    const leanFloor = lane.leanFloor;
    // v21.44.2: P2.1 byte-identity — the widened floor applies ONLY to the
    // LIVE lane. Paper mode keeps its stored `effectiveLiveFloor(cfg, false)`
    // (P2.1: the live clamp never leaked into paper, backtests stay
    // byte-identical). Legacy mode keeps the exact prior semantics.
    const effectiveLiveFloorForLane = (leanFloor != null && isLiveExecActive)
      ? leanFloor
      : effectiveLiveFloor(cfg, isLiveExecActive);
    // Operator-tunable candidate bar: cfg.minScore (ACTION 65+ floor),
    // widened by the lane floor when it is lower.
    const candidateMin = Math.max(65, Math.min(Number(cfg.minScore) || 80, effectiveLiveFloorForLane));
    const flipPauseMap = new Map(Object.entries(stDay?.flipPauses || {}));
    const flipPausesBefore = new Map(flipPauseMap);
    const picks = metalsMode
      ? metalsAutoCandidates(metalsPool, cfg, { openSymbols, lastEntryAt: effectiveLastEntryAt, failMap, now })
      : (isStrongBoard
        ? strongAutoCandidates(poolRows, { ...cfg }, { openSymbols, lastEntryAt: effectiveLastEntryAt, now, flipPauses: flipPauseMap }).map(r => {
          const f = failMap[String(r?.symbol || '').toUpperCase()];
          if (!f) return r;
          const leftMs = _liveFailBackoffMs(f.count) - (now - Number(f.at || 0));
          if (leftMs > 0) return { ...r, autoPickBlockers: [...r.autoPickBlockers, `live-attempt backoff (${Math.ceil(leftMs / 60_000)}m left · #${f.count})`] };
          return r;
        })
        : dualAutoCandidates(poolRows, { ...cfg, minScore: candidateMin }, { openSymbols, lastEntryAt: effectiveLastEntryAt, now }).map(r => {
          const f = failMap[String(r?.symbol || '').toUpperCase()];
          if (!f) return r;
          const leftMs = _liveFailBackoffMs(f.count) - (now - Number(f.at || 0));
          if (leftMs > 0) return { ...r, autoPickBlockers: [...r.autoPickBlockers, `live-attempt backoff (${Math.ceil(leftMs / 60_000)}m left · #${f.count})`] };
          return r;
        }));
    if (isStrongBoard && stDay) {
      let flipChanged = false;
      const nextFlipPauses = {};
      for (const [k, v] of flipPauseMap.entries()) {
        const until = Number(v) || 0;
        if (until > now) {
          nextFlipPauses[k] = until;
          if (Number(flipPausesBefore.get(k)) !== until) flipChanged = true;
        } else if (flipPausesBefore.has(k)) {
          flipChanged = true;
        }
      }
      if (flipChanged) {
        stDay.flipPauses = nextFlipPauses;
        _persistState();
      }
    }
    out.considered += picks.length;
    // v21.35.7 [UNIVERSAL-ALL SIGNALS]: multi-trade + LIVE + cfg.universalTradeAll
    // — the two "availability" conditions (ensemble signal / trigger fire) are
    // relaxed so every floor+ signal can enter the pipeline; the 3 pre-trade
    // quality gates + reversal vetoes + risk caps STILL gate every commit.
    // v21.36.9: metals-only lane is driven by its exact own gate instead.
    const tradeAll = !metalsMode && multiTrade && isLiveExecActive && cfg.universalTradeAll === true;
    let eligible = metalsMode
      ? picks.filter(r => (r.autoPickBlockers || []).length === 0)
      : picks.filter(r =>
        r.autoPickBlockers.length === 0
        && (r.side === 'LONG' || r.side === 'SHORT')
        // v21.35.7 [UNIVERSAL-ALL]: when tradeAll is ON, the ensemble-availability
        // check is relaxed (availability, not quality) so a WATCH/ACTION signal
        // between AI-BOARD scans still enters the pipeline. quality is still
        // gated by the 3 pre-trade gates + reversal vetoes + risk caps.
        && (r.ensembleSignalAvailable !== false || tradeAll)
        && r.directionVerified !== false
        // v21.26.0 [DIRECTION-PARITY]: board-vs-MTF side conflict primary lane
        // me bhi hard-block (fallback path me pehle se tha; ye gap tha).
        && !r.boardSideConflict
        && !r.reversalRisk
        && !r.trigger?.reversalRisk
        && !r.trigger?.opposingFlow
        && !r.context?.exhausted
        && !r.trendFollowConflict
        // isChop is a regime flag (low ER/ADX), not a quality failure in
        // PAPER: a fired+verified 74+ row with a valid plan still trades
        // in paper simulation. LIVE keeps the hard chop block.
        && (!isLiveExecActive || !r.trendFollow?.isChop)
        // counterAnchor (15m SuperTrend vs 5m) is a regime flag, not a
        // hard veto in PAPER: a fired+verified 74+ row with a valid
        // plan still trades in paper simulation. LIVE keeps the wait.
        && (!isLiveExecActive || !r.trendFollow?.counterAnchor)
        && !r.trendFollow?.entryTiming?.isLateOrExhausted
        // WAIT_PULLBACK is a timing preference, not a hard veto in PAPER:
        // a fired+verified 74+ row extended from EMA21 still has a valid
        // plan (entry/SL/T1/T2). LIVE keeps the hard wait.
        && (!isLiveExecActive || r.trendFollow?.entryTiming?.action !== 'WAIT_PULLBACK')
        && r.trendFollow?.entryTiming?.action !== 'WAIT_ANCHOR'
        // v21.44.2 [LEAN ENTRY LANE]: the four secondary vetoes
        // (aiGuard/trap/zone/counterTrend) are DROPPED when lean — they
        // re-surface at commit time (hard pre-entry row flags + measure-only
        // quality vetoes). Legacy lane keeps them. The pure predicate is
        // `leanCandidateFilter`; inline here only for the `out.skipped`
        // near-miss visibility.
        && leanCandidateFilter(r, { lean, strongOnly: false })
      );
    // v21.41.0 [STRONG/ELITE-ONLY AUTO]: user spec — auto trade sirf
    // STRONG (80+) / ELITE (85+) directional setups par. PAPER + LIVE dono.
    // Legacy floor-only behaviour explicitly opt-out (`autoStrongOnly:false`
    // / MTF_AUTO_STRONG_ONLY=0) — the old universalLiveFloor knobs stay
    // valid in that mode. Metals-only lane bhi isi strict gate se guzarta hai.
    // v21.44.2 [LEAN ENTRY LANE]: the tier gate is BYPASSED when lean —
    // the widened 75 floor (leanFloor) is the bar instead; ACTION-tier
    // (75-79) rows now enter. `autoStrongOnly` only applies in legacy mode.
    const strongOnly = autoStrongOnlyEnabled(cfg) && !lean;
    if (strongOnly) {
      const beforeStrongGate = eligible.length;
      eligible = eligible.filter(isStrongSignal);
      const dropped = beforeStrongGate - eligible.length;
      if (dropped > 0) {
        out.skipped.push(`${market}: STRONG/ELITE gate — ${dropped} eligible row(s) below STRONG (${AUTO_STRONG_FLOOR}+) skipped`);
      }
    }
    // In Live Auto mode, v21.23.6: ELITE/STRONG (or superScore >= 80) verified
    // signals are now REQUIRED — not just prioritized. "then phir auto trade
    // signals me elite top trade verify karke trade lagna chahiye" — weaker
    // eligible rows ka LIVE entry path khatam (the 1051 fallback bhi tier
    // ELITE/STRONG/>=80 enforce karta hai, so no weaker path survives).
    // v21.36.9: metals-only uses the explicit score floor (75) from its gate —
    // the generic 80 floor must not silently re-raise it.
    if (isLiveExecActive && !metalsMode) {
      // v21.35.7: floor is now the config knob `universalLiveFloor` (default 80,
      // legacy behaviour). Lowering it lets weaker-but-gated signals attempt
      // their own live trade.
      // P2.1: this is the LIVE branch — effectiveLiveFloor clamps to ≥ ACTION
      // (65) even if the stored floor is lower (e.g. 50). A stored sub-65
      // floor only ever widens the PAPER candidate pool, never a live order.
      // v21.44.2 [LEAN ENTRY LANE]: lean widens the LIVE floor to 75 (min of
      // the live floor and the ACTION bar) — ACTION-tier rows may now open
      // their own live trade; the legacy 80 floor still stands when lean is
      // OFF. `leanFloor` is null in legacy mode, so `?? effectiveLiveFloor`
      // keeps the stored semantics byte-identical for the off path.
      const liveFloor = leanFloor != null ? leanFloor : effectiveLiveFloor(cfg, true);
      const strongVerified = eligible.filter(r =>
        r.tier === 'ELITE' || r.tier === 'STRONG' || Number(r.superScore) >= liveFloor
      );
      eligible = strongVerified;
      eligible.sort((a, b) =>
        ((b.directionVerified === true ? 1 : 0) - (a.directionVerified === true ? 1 : 0))
        || (((b.aiGuard?.approvedCount ?? 3) >= 3 ? 1 : 0) - ((a.aiGuard?.approvedCount ?? 3) >= 3 ? 1 : 0))
        || (((b.earlyIgnition || b.trigger?.pullbackReclaim) ? 1 : 0) - ((a.earlyIgnition || a.trigger?.pullbackReclaim) ? 1 : 0))
        || ((Number(b.superScore) || 0) - (Number(a.superScore) || 0))
      );
    }
    // v21.22.0 ANTI-LATE-ENTRY FIX: Never bypass `triggerFired` or `postPeakTrap`!
    // Even in Live Auto mode when 0 trades are open, require `r.triggerFired === true`,
    // `!r.trigger?.overextended`, and `!r.trigger?.postPeakTrap` so Auto-Trade NEVER enters
    // after the trend wave has already completed ("trend moment ke baad trade na lage").
    if (eligible.length === 0 && isLiveExecActive && !metalsMode && sessionOpen().length === 0) {
      // v21.35.7 [UNIVERSAL-ALL]: fallback second-chance path ke availability
      // requirements (ensemble / direction-verified / trigger-fired) bhi tradeAll
      // par relaxed — quality gates + reversal vetoes + risk caps wahi enforce
      // layer hain. tradeAll OFF par exact legacy strict behaviour.
      eligible = picks.filter(r =>
        (r.side === 'LONG' || r.side === 'SHORT')
        && (r.ensembleSignalAvailable !== false || tradeAll)
        && (r.directionVerified === true || tradeAll)
        && (r.triggerFired === true || tradeAll)
        // v21.23.10 [THRASH-CURE HOLE #2]: ye fallback autoPickBlockers BYPASS
        // karta tha — dualAutoCandidates ke cooldown/already-open blockers aur
        // (naya) live-attempt backoff dono is second-chance path se sidhe
        // skip ho jaate the → backoff ke baad bhi har 10s re-attempt is
        // fallback se hota tha. "MUST NOT bypass blockers" doctrine ab yahan
        // bhi apply (P0-3 note ka completion).
        && (r.autoPickBlockers || []).length === 0
        // P0-3 FIX: fallback MUST NOT bypass quality blockers (cost≥0.5R, netRR<0, grade C,
        // winProb NO-EDGE, direction conflict, SVA FLIP, AI council hard disagree).
        // v21.35.7 [UNIVERSAL-ALL]: tradeAll me sirf QUALITY blockers block
        // (dualAutoCandidates ne availability blockers autoPickBlockers me already
        // filtered); raw r.autoBlockers par availability entries nahi maani jayengi.
        && (tradeAll
          ? (r.autoBlockers || []).filter(b => !/main AI-BOARD ensemble|trigger fire pending|fresh scan ka wait/i.test(String(b))).length === 0
          : (r.autoBlockers || []).length === 0)
        && !r.boardSideConflict
        // v21.35.7: floor knob here too (fallback path must not be stricter than main)
        // P2.1: live branch — ACTION floor (65) enforced, not the stored value.
        // v21.44.2 [LEAN ENTRY LANE]: the fallback only runs in LIVE mode, so
        // it honours the widened lane floor (leanFloor 75) when lean, else the
        // legacy live floor. The tier shortcut below stays live because
        // `strongOnly` already folds in `!lean` (bypassed in lean mode).
        && (r.tier === 'ELITE' || r.tier === 'STRONG' || Number(r.superScore) >= (lane.leanFloor != null ? lane.leanFloor : effectiveLiveFloor(cfg, true)))
        && !r.reversalRisk
        && !r.trigger?.reversalRisk
        && !r.trigger?.postPeakTrap
        && !r.trigger?.overextended
        && !r.trigger?.opposingFlow
        && !r.context?.exhausted
        && !r.trendFollowConflict
        // isChop is a regime flag (low ER/ADX), not a quality failure in
        // PAPER: a fired+verified 74+ row with a valid plan still trades
        // in paper simulation. LIVE keeps the hard chop block.
        && (!isLiveExecActive || !r.trendFollow?.isChop)
        // counterAnchor (15m SuperTrend vs 5m) is a regime flag, not a
        // hard veto in PAPER: a fired+verified 74+ row with a valid
        // plan still trades in paper simulation. LIVE keeps the wait.
        && (!isLiveExecActive || !r.trendFollow?.counterAnchor)
        && !r.trendFollow?.entryTiming?.isLateOrExhausted
        // WAIT_PULLBACK is a timing preference, not a hard veto in PAPER:
        // a fired+verified 74+ row extended from EMA21 still has a valid
        // plan (entry/SL/T1/T2). LIVE keeps the hard wait.
        && (!isLiveExecActive || r.trendFollow?.entryTiming?.action !== 'WAIT_PULLBACK')
        && r.trendFollow?.entryTiming?.action !== 'WAIT_ANCHOR'
        // v21.44.2 [LEAN ENTRY LANE]: same four-veto drop as the main pool —
        // they re-surface as hard pre-entry flags + measure-only vetoes.
        && leanCandidateFilter(r, { lean, strongOnly: false })
        && r.dualAligned !== false
        // TF-fit STRETCH (ratioT1 0.65–1.0) is a window-tightness flag, not
        // a quality failure in PAPER: a fired+verified 74+ row with a valid
        // plan still trades in paper simulation (exit will prove it).
        // LIVE keeps the GOOD/OK-only hard gate; MISMATCH stays blocked.
        && (isLiveExecActive
          ? (r.tfFit === 'GOOD' || r.tfFit === 'OK' || r.tfFit == null)
          : (r.tfFit !== 'MISMATCH'))
        // v21.41.0: fallback must never bypass the STRONG/ELITE-only policy.
        && (!strongOnly || isStrongSignal(r))
        // P2.1: live branch — ACTION floor (65) enforced, not the stored value.
        && Number(r.superScore) >= (lane.leanFloor != null ? lane.leanFloor : effectiveLiveFloor(cfg, true))
        && Number(r.plan?.entry) > 0
        && Number(r.plan?.stopLoss) > 0
      ).sort((a, b) => (Number(b.superScore) || 0) - (Number(a.superScore) || 0)).slice(0, 1);
    }
    out.candidates += eligible.length;

    // v21.23.18 [WHY-NO-TRADE VISIBILITY]: jab koi row eligible na ho to
    // generic silence ki jagah exact near-miss reasons lastTick me daalo —
    // UI status line "ELITE signal hai par trigger/direction pending" clearly
    // dikha sake. LIVE me sirf ELITE/STRONG + trigger-fired hi count hota hai.
    if (eligible.length === 0) {
      const near = picks
        .filter(r => (r.side === 'LONG' || r.side === 'SHORT'))
        .sort((a, b) => (Number(b.superScore) || 0) - (Number(a.superScore) || 0))
        .slice(0, 3)
        .map(r => {
          const why = [
            ...(r.autoPickBlockers || []),
            ...(r.autoBlockers || []),
          ].filter(Boolean).slice(0, 2);
          if (why.length === 0) {
            why.push(
              `${r.tier || 'ROW'} ${r.superScore ?? '—'}`,
              `trigger ${r.triggerFired === true ? 'fired' : 'pending'}`,
              `direction ${r.directionVerified === true ? 'verified' : 'pending'}`,
            );
          }
          return `${r.symbol}: ${why.join(', ')}`;
        });
      out.skipped.push(metalsMode
        ? `METALS-ONLY: no XAU/XAG PAKKA+trigger+score≥${Math.max(65, Number(cfg.minScore) || 80)} candidate${near.length ? ` — ${near.join(' | ')}` : ' (XAU/XAG rows unavailable)'}`
        : `${market}: no ELITE/STRONG trigger-fired candidate${near.length ? ` — ${near.join(' | ')}` : ' (board has no directional row)'}`);
      continue;
    }

    // v21.30.0 [S4 PERP COVERAGE]: enrich crypto/FUTURES candidates with
    // funding / top-trader L/S / basis BEFORE the guard ladder. The batch has
    // a hard 1.5s deadline; missing data is reported, never fabricated. The
    // guard reads `row.fundingBps8h` etc., which board rows did not populate.
    const perpBases = [...new Set(eligible
      .filter(r => {
        if (market === 'INDIA') return false;
        return String(r.market || '').toUpperCase() !== 'GLOBALFUTURES';
      })
      .map(r => normalizeLinkSymbol(r.symbol, market))
      .filter(Boolean))].slice(0, 24);
    let perpIntelMap = p.perpIntel instanceof Map ? p.perpIntel : null;
    if (!perpIntelMap && perpBases.length > 0 && perpIntelEnabled()) {
      perpIntelMap = await getPerpIntelFor(perpBases, 1500).catch(() => new Map());
    }
    out.perpCoverage = {
      candidates: perpBases.length,
      enriched: 0,
      unavailable: 0,
      requested: Boolean(perpIntelMap),
      byField: { funding: 0, positioning: 0, basis: 0 },
    };

    let openedThisDesk = 0;
    // v21.35.6 [UNIVERSAL MULTI-TRADE]: plan count for wallet-split — legacy
    // mode always 1 (qty unchanged); universal mode = top-N eligible rows by
    // rank (N = headroom to the session cap), qty scaled by 1/plannedCount so
    // the batch shares the SAME margin budget as one full-size trade.
    const plannedCount = multiTrade
      ? Math.max(1, Math.min(eligible.length,
          Math.max(1, effectiveMaxOpenPositions - currentOpenInSession.length)))
      : 1;
    // v21.44.0 [ENTRY QUALITY CONSENSUS] — resolve the rollout mode ONCE per
    // tick (env/config read), not per candidate row.
    // v21.44.2 [LEAN ENTRY LANE]: lean forces the consensus layer shadow —
    // no quality veto (from any gate, including `force` extremes) can block
    // while lean is on; hard safety still blocks upstream. Legacy keeps the
    // operator-configured mode.
    // v21.56+ [SINGLE-LANE]: consensus mode is config-driven only (see
    // resolveLeanLaneModes) — `lean` no longer shadows the quality verdict.
    const consensusMode = lane.consensusMode;
    const consensusMin = entryQualityConsensusMin();
    for (const row of eligible) { // v21.22.0 legacy: strictly 1 trade at a time per session
      if (!multiTrade && (openedThisDesk >= 1 || out.opened.length >= 1)) break;
      // multi-trade: stop when desk headroom or daily quota is exhausted
      if (multiTrade && openedThisDesk >= plannedCount) break;
      if (!quotaUnlimited && dayCountAllDesks + openedThisDesk >= effectiveMaxTradesPerDay) break;
      // sessionOpen() already reflects in-tick opens (each fill is pushed to
      // the book), so it alone is the authoritative session-cap check.
      if (sessionOpen().length >= effectiveMaxOpenPositions) break;
      // v21.44.0 [ENTRY QUALITY CONSENSUS]: quality gates no longer `continue`
      // one by one. They collect a veto here; the consensus decides once,
      // after every quality gate has had its say. Safety gates still block
      // immediately below (and are never added to this list).
      const qualityVetoes = [];
      const addQualityVeto = (filter, reason, force = false) => {
        if (!reason) return;
        qualityVetoes.push({ filter, reason: String(reason), force: force === true });
      };
      const sym = normalizeLinkSymbol(row.symbol, market);
      if (!sym || openSymbols.has(sym)) { out.skipped.push(`${sym}: already open`); continue; }
      const rowDesk = String(row.market || '').toUpperCase();
      const isPerpRow = market !== 'INDIA' && rowDesk !== 'GLOBALFUTURES';
      // ---------- v21.50.0 [LIQUID-UNIVERSE RESTRICTION] + CORE_4 / ALL_CRYPTO TOGGLE ----------
      // Applies to crypto/metals perp rows (and EQUITY SIM when strictly CORE_4).
      const universeIsCore4 = cfg.cryptoUniverseMode === 'CORE_4';
      if ((isPerpRow && cfg.liquidUniverseRestrict === true) || (market !== 'INDIA' && universeIsCore4)) {
        const uni = universeIsCore4
          ? CORE_4_UNIVERSE
          : (Array.isArray(cfg.liquidUniverse) && cfg.liquidUniverse.length
              ? cfg.liquidUniverse
              : MTF_AUTO_DEFAULTS.liquidUniverse);
        if (uni.length > 0 && !uni.includes(sym)) {
          out.skipped.push(`${sym}: outside ${universeIsCore4 ? 'Core-4 (BTC/ETH/XAU/XAG)' : 'liquid-universe'} (${uni.join('/')}) — auto lane restricted`);
          continue;
        }
      }
      // v21.30.0 [S4 PERP ENRICHMENT] — add the missing positioning fields
      // without mutating the cached board row. `dataStatus` makes coverage
      // explicit so a shadow veto can be distinguished from missing data.
      const perpIntel = isPerpRow && perpIntelMap ? perpIntelMap.get(String(sym).toUpperCase()) : null;
      const perpOk = perpIntel?.ok === true;
      if (isPerpRow && perpIntelMap) {
        if (perpOk) out.perpCoverage.enriched += 1;
        else out.perpCoverage.unavailable += 1;
      }
      if (perpOk) {
        if (perpIntel.fundingBps8h != null) out.perpCoverage.byField.funding += 1;
        if (perpIntel.topLongShortRatio != null) out.perpCoverage.byField.positioning += 1;
        if (perpIntel.basisPct != null) out.perpCoverage.byField.basis += 1;
      }
      const guardRow = {
        ...row,
        ...(perpOk ? {
          fundingBps8h: perpIntel.fundingBps8h ?? null,
          longShortRatio: perpIntel.topLongShortRatio ?? null,
          basisPct: perpIntel.basisPct ?? null,
          perpIntelAt: perpIntel.at ?? null,
          dataStatus: {
            ...(row.dataStatus && typeof row.dataStatus === 'object' ? row.dataStatus : {}),
            perp: 'ok',
            funding: perpIntel.fundingBps8h != null ? 'ok' : 'missing',
            positioning: perpIntel.topLongShortRatio != null ? 'ok' : 'missing',
            basis: perpIntel.basisPct != null ? 'ok' : 'missing',
          },
        } : {
          dataStatus: {
            ...(row.dataStatus && typeof row.dataStatus === 'object' ? row.dataStatus : {}),
            perp: isPerpRow ? (perpIntelMap ? 'unavailable' : 'not-requested') : 'not-applicable',
          },
        }),
      };
      const dirLock = checkDirectionLock(sym, row.side, { now });
      if (dirLock && !dirLock.allowed) {
        out.skipped.push(`${sym}: ${dirLock.reason}`);
        continue;
      }
      // v21.33.0 [PHASE F-g]: symbol:side:barTime dedup CHECK (fire-time
      // claim neeche hota hai — guard-block par bar stale NAHI hoti).
      // Same closed-bar signal dobara fire NAHI (tick race / board-cache
      // staleness se double-fire rok). barTime missing → fail-open.
      const dedupKey = entryDedupKey({
        symbol: sym, side: row.side, market,
        barTime: row.barConfirmation?.closeBar ?? row.barConfirmation?.openBar ?? null,
      });
      if (dedupKey && _entryDedupStore.has(dedupKey)) {
        out.skipped.push(`${sym}: entry dedup — bar ${dedupKey.split(':').pop()} already fired (symbol:side:barTime)`);
        continue;
      }
      const entry = Number(row.plan?.entry);
      const sl = Number(row.plan?.stopLoss);
      let t1 = Number(row.plan?.t1);
      let t2 = Number(row.plan?.t2);
      const riskPerUnit = Math.abs(entry - sl);
      if (!(entry > 0) || !(riskPerUnit > 0) || !(t1 > 0) || !(t2 > 0)) { out.skipped.push(`${sym}: incomplete ticket`); continue; }
      // v21.46.5 [SYMBOL-PROFILES TP WIRING]: the board's fee-aware TP
      // optimizer (TP1 closer / TP2 farther for tuned BTC/ETH/XAU/XAG)
      // applies ONLY when it reports `applied:true` — every invariant
      // (SL<entry<T1<T2, fee-breakeven floor) was already checked inside
      // the optimizer; a non-applied pair means the planner levels stand.
      if (row.tpOptimized?.applied === true && Number(row.tpOptimized.t1) > 0 && Number(row.tpOptimized.t2) > 0) {
        t1 = Number(row.tpOptimized.t1);
        t2 = Number(row.tpOptimized.t2);
      }

      // ---------- v21.29.0 [R4/R5/R6/R7/R9 ENTRY GUARDS] ----------
      // Shadow modes only observe; enforce modes block. The decision is
      // recorded in state.shadowStats so R11 can gate a later flip.
      const guardDesk = market === 'INDIA'
        ? 'INDIA'
        : (String(row.market || '').toUpperCase() === 'GLOBALFUTURES' ? 'GLOBALFUTURES' : 'FUTURES');
      const guardState = _loadState();
      // ---------- v21.30.0 [SIGNAL TIMING + DIRECTION] ----------
      // The board row is a snapshot; price may have already reversed or run
      // past the entry. Block only clear contradictions (fail-open on missing
      // data). This runs BEFORE the R3-R9 guards so a stale/reversal signal
      // never even reaches the sizing stage.
      const timingMode = lean ? 'shadow' : entryTimingGuardMode();
      const timingQuote = (() => {
        if (market === 'CRYPTO' && p.usdtQuotes) {
          const q = p.usdtQuotes instanceof Map ? p.usdtQuotes.get(sym) : p.usdtQuotes[sym];
          if (Number(q) > 0) return Number(q);
        }
        const qObj = p.quotes?.[`${String(row.market || '').toUpperCase()}|${sym}`] ?? p.quotes?.[sym];
        const qPrice = typeof qObj === 'object' ? Number(qObj?.price ?? qObj?.ltp) : Number(qObj);
        if (Number(qPrice) > 0) return qPrice;
        return Number(row.ltp) > 0 ? Number(row.ltp) : null;
      })();
      if (market === 'CRYPTO' && timingQuote != null) {
        const veto = entryBlock(normalizeSide(row.side), entry, sl, t1, timingQuote);
        if (veto) { out.skipped.push(`${sym}: Sniper ${veto}`); continue; }
      }
      const timingEval = evaluateEntryTiming({
        row, side: row.side, livePrice: timingQuote, now,
        maxChaseRiskRatio: Number(cfg.preEntryMaxChaseRiskRatio) || 0.10,
        maxAdverseRiskRatio: Number(cfg.preEntryMaxAdverseRiskRatio) || 0.15,
        maxRowAgeMs: Number(cfg.preEntryMaxRowAgeMs) || 90_000,
      });
      if (timingMode !== 'off' && timingEval.ok !== true) {
        for (const reason of timingEval.blockers) {
          recordShadowDecision(guardState.shadowStats, {
            filter: 'entryTiming', mode: timingMode, wouldBlock: true,
            reason, symbol: sym, market: guardDesk, at: now,
          });
        }
        // Direction/certificate/stale/overextension contradictions are safety:
        // they still block immediately. Chase/reversal ratios are quality:
        // they join the consensus instead of killing the ticket alone.
        const hardTiming = timingEval.blockers.filter(b => !isEntryTimingQualityBlocker(b));
        const qualityTiming = timingEval.blockers.filter(isEntryTimingQualityBlocker);
        if (hardTiming.length > 0) {
          const why = hardTiming.join(' | ');
          out.skipped.push(`${sym}: entry timing blocked — ${why}`);
          _logEvent('entry-timing-block', `${sym}: ${why}`);
          continue;
        }
        if (timingMode === 'shadow') {
          out.shadow.push({
            symbol: sym, market: guardDesk,
            warnings: qualityTiming.map(reason => ({ filter: 'entryTiming', mode: timingMode, wouldBlock: true, reason })),
          });
          _logEvent('entry-timing-shadow', `${sym}: would-block — ${qualityTiming.join(' | ')}`);
        } else if (qualityTiming.length > 0) {
          addQualityVeto('entryTiming', qualityTiming.join(' | '));
        }
      }
      // P1 #6 — pure-crypto denylist (equity perps like TSLA stay out of CoinDCX ALL_CRYPTO;
      // GLOBALFUTURES equity-SIM rows stay exempt).
      const _rowMktUp = String(row.market || '').toUpperCase();
      if (market === 'CRYPTO' && _rowMktUp !== 'GLOBALFUTURES' && String(cfg.cryptoUniverseMode || 'ALL_CRYPTO') === 'ALL_CRYPTO' && NON_CRYPTO_PERP_DENYLIST.has(sym)) {
        out.skipped.push(`${sym}: non-crypto equity perp excluded in ALL_CRYPTO mode`);
        _logEvent('universe-block', `${sym}: excluded (non-crypto equity perp in ALL_CRYPTO mode)`);
        continue;
      }
      // P1 #6 — per-symbol rolling expectancy auto-throttle (bleeders cooled automatically).
      if (cfg.symbolAutoThrottle === true) {
        const throttle = evaluateSymbolExpectancyThrottle(sym, _loadState().book, cfg);
        if (throttle.throttled) {
          out.skipped.push(`${sym}: ${throttle.reason}`);
          _logEvent('symbol-throttle', `${sym}: ${throttle.reason}`);
          continue;
        }
      }
      const guardEval = evaluateEntryGuards({
        cfg,
        row: { ...guardRow, execMarket: guardDesk },
        openRows: _openLinked(),
        closedRows: [...(guardState.book || []), ..._mtfCalibrationLedgerRows()],
        now,
        desk: guardDesk,
        eventCheck: eventGuardCheck({ symbol: sym, desk: guardDesk, now }),
      });
      for (const f of Object.values(guardEval.filters)) {
        recordShadowDecision(guardState.shadowStats, {
          filter: f.filter, mode: f.mode, wouldBlock: f.wouldBlock,
          reason: f.reason, symbol: sym, market: guardDesk, at: now,
        });
      }
      if (guardEval.shadowWarnings.length > 0) {
        out.shadow.push({
          symbol: sym, market: guardDesk,
          warnings: guardEval.shadowWarnings,
        });
        _logEvent('guard-shadow', `${sym}: shadow would-block — ${guardEval.shadowWarnings.map(w => `${w.filter}: ${w.reason}`).join(' | ')}`);
      }
      if (guardEval.blocked) {
        const why = guardEval.blockers.map(b => `${b.filter}: ${b.reason}`).join(' | ');
        out.skipped.push(`${sym}: entry guard blocked — ${why}`);
        _logEvent('guard-block', `${sym}: entry blocked — ${why}`);
        continue;
      }

      // ---- v21.17.0 USDT DOMAIN (crypto rows) ----
      // Board ka crypto ticket USDT me hai (Binance chain). Paper engine ka
      // execution domain bhi USDT hona chahiye — isliye crypto auto-linked
      // trades `market:'FUTURES'` (USDT-perp paper) me khulte hain, jo
      // watcher ke qualified `FUTURES|SYM` USDT quote se manage hote hain
      // (INR quote se false SL kabhi nahi).
      const isUsd = market === 'CRYPTO';
      // v21.23.8: per-ROW exec market — EQUITY SIM rows (GLOBALFUTURES) ab
      // pool me hain: wo USDC paper/SIM me khulte hain (live impossible —
      // CoinDCX par US equities listed nahi); baaki crypto rows FUTURES USDT.
      const rowExecMarket = isUsd
        ? (String(row.market || '').toUpperCase() === 'GLOBALFUTURES' ? 'GLOBALFUTURES' : 'FUTURES')
        : 'INDIA';
      const isSimRow = rowExecMarket === 'GLOBALFUTURES';
      const execMarket = rowExecMarket;
      // live fx (caller) > config; clamp safety ke liye
      const fxRate = clampN(p.fx ?? cfg.inrPerUsdt, 40, 150, 106);
      if (isUsd && !isSimRow && p.usdtQuotes) {
        const q = p.usdtQuotes instanceof Map ? p.usdtQuotes.get(sym) : p.usdtQuotes[sym];
        if (!(Number(q) > 0)) { out.skipped.push(`${sym}: no live USDT perp quote (feed coverage)`); continue; }
        // v21.44.0 [ONE TIMING AUTHORITY]: the old 15% anti-reversal / 35%
        // anti-chase hard checks duplicated preEntryRecheck (20% adverse /
        // 25% chase) and blocked before the consensus could weigh them.
        // The quote-presence check stays hard; timing is owned by the
        // pre-entry gate and its quality consensus.
      }
      // v21.23.8 EQUITY SIM quote gate: GLOBALFUTURES rows ke paas CoinDCX perp
      // quote nahi hota — board row ka live ltp (Yahoo/global-rt 5s cache) hi
      // timing truth hai. No ltp → koi entry nahi.
      if (isUsd && isSimRow) {
        const livePx = Number(row.ltp) || 0;
        if (!(livePx > 0)) { out.skipped.push(`${sym}: no live USDC sim quote (equity-sim feed coverage)`); continue; }
      }

      // v21.18.0 + v21.22.0 WALLET-AMOUNT LEVERAGE + VIRTUAL PAPER WALLET ISOLATION:
      // Determine live intent early so Paper Mode NEVER leaks live CoinDCX equity
      // when operator configured a manual Virtual Paper Wallet (`paperWalletAmountINR`).
      const pLiveFloor = lane.leanFloor != null ? lane.leanFloor : effectiveLiveFloor(cfg, cfg.executionMode === 'live');
      const isEliteOrStrong = strongOnly
        ? isStrongSignal(row)
        : (row.tier === 'ELITE' || row.tier === 'STRONG' || Number(row.superScore) >= pLiveFloor);
      // INVARIANT: executionMode is the SOLE live switch. autoSyncSiteLive
      // must NEVER promote a paper config to a real order (global site
      // live + paper MTF config used to leak real CoinDCX orders).
      const wantLiveOrder = cfg.liveEntryPaused !== true && !isSimRow &&
        cfg.executionMode === 'live' &&
        Boolean(siteLiveForDesk(p, row.market)) &&
        isEliteOrStrong;

      const virtualPaperWallet = !wantLiveOrder && market !== 'INDIA' && Number(cfg.paperWalletAmountINR) > 0
        ? getVirtualPaperWalletSnapshot(cfg)
        : null;
      const effectiveWalletINR = virtualPaperWallet
        ? virtualPaperWallet.configuredINR
        : (Number(p.walletEquityINR) > 0 ? Number(p.walletEquityINR) : Number(cfg.walletAmountINR) || 10000);
      if (virtualPaperWallet && virtualPaperWallet.availableINR < 50) {
        out.skipped.push(`${sym}: Virtual Paper Wallet exhausted (₹${virtualPaperWallet.lockedMarginINR} locked / ₹${virtualPaperWallet.configuredINR})`);
        continue;
      }
      const riskCaps = computeEffectiveRiskCaps(cfg, effectiveWalletINR);

      // v21.48.0 [DYNAMIC ENTRY RECALCULATION]: static plan prices are stale by
      // execution. Recalculate entry/SL/T1/T2 from CURRENT live price so qty +
      // order always reflect actual market. SHORT: if price rose above plan entry,
      // pull back 30% toward plan entry (better limit). LONG: if price dropped,
      // pull back 30% up. Risk distance preserved, targets shift proportionally.
      const dynRecalc = (() => {
        const px = timingQuote || Number(row.ltp) || 0;
        const sl0 = Number(row.plan?.stopLoss) || 0;
        const t1_0 = Number(row.plan?.t1) || 0;
        const t2_0 = Number(row.plan?.t2) || 0;
        if (!(px > 0) || !(sl0 > 0) || !(t1_0 > 0) || !(t2_0 > 0)) return null;
        const _decs = (v) => {
          const s = String(Number(Number(v).toFixed(8)));
          const idx = s.indexOf('.');
          return idx >= 0 ? s.length - idx - 1 : 0;
        };
        const _dynDp = Math.min(8, Math.max(2, _decs(entry), _decs(sl0), entry < 1 ? 6 : 4));
        const risk = Math.abs(entry - sl0);
        const isLong = row.side === 'LONG';
        const pb = isLong
          ? Math.max(entry - risk * 0.1, entry + 0.3 * Math.max(0, px - entry))
          : Math.min(entry + risk * 0.1, entry - 0.3 * Math.max(0, entry - px));
        const pbE = +pb.toFixed(_dynDp);
        const pbSl = isLong ? Math.min(sl0, pbE - risk) : Math.max(sl0, pbE + risk);
        const pbT1 = isLong ? pbE + (t1_0 - entry) : pbE - (entry - t1_0);
        const pbT2 = isLong ? pbE + (t2_0 - entry) : pbE - (entry - t2_0);
        const pbRisk = Math.abs(pbE - pbSl);
        return { entry: pbE, sl: +pbSl.toFixed(_dynDp), t1: +pbT1.toFixed(_dynDp), t2: +pbT2.toFixed(_dynDp), risk: pbRisk };
      })();
      const dyn = dynRecalc?.risk > 0 ? dynRecalc : null;

      // Use dynamic values for qty + order; fall back to plan values
      const _entry = dyn ? dyn.entry : entry;
      const _sl = dyn ? dyn.sl : sl;
      const _t1 = dyn ? dyn.t1 : t1;
      const _t2 = dyn ? dyn.t2 : t2;
      const _risk = dyn ? dyn.risk : riskPerUnit;

      // ---------- v21.50.0 [LIVE-LTP RE-ANCHOR GUARD] (fix #1 + #2) ----------
      // LEDGER EVIDENCE: 12 of 18 INITIAL_SL_PROTECTIVE_EXIT rows closed in
      // 0.1–1.7 s of opening — the entry price was stamped from a STALE board
      // row while live price had already moved, so the trade opened born-dead
      // and the deep monitor protective-closed it a moment later. Two hard
      // invariants must hold AT OPEN TIME, re-checked against the freshest
      // live price (dynRecalc re-anchors entry/SL/targets but never rejects a
      // setup whose live price has already run through the stop):
      //   (a) GEOMETRY — LONG: SL strictly below entry; SHORT: SL strictly
      //       above. A violated geometry is a wrong-side stop: NEVER open it.
      //   (b) LIVE BREACH — if live price has already run through the stop,
      //       OR has moved adversely more than the configured adverse ratio
      //       (≈0.1–0.15 R past the trigger), the signal is stale: REJECT, do
      //       not chase. (preEntryRecheck above measures chase/adverse on the
      //       row's own entry; this is the open-time check on the RE-ANCHORED
      //       _entry/_sl actually about to be sent.)
      {
        const livePx = timingQuote != null ? timingQuote : (Number(row.ltp) > 0 ? Number(row.ltp) : 0);
        const lLong = row.side === 'LONG';
        const tolPx = Math.max(1e-9, _risk * 1e-4);
        const geoOk = _entry > 0 && _sl > 0 && (lLong ? (_sl < _entry - tolPx) : (_sl > _entry + tolPx));
        if (!geoOk) {
          out.skipped.push(`${sym}: open blocked — inverted stop geometry (${row.side} entry ${_entry} · SL ${_sl}); wrong-side stop, no open`);
          _logEvent('geometry-reject', `${sym}: ${row.side} entry ${_entry} SL ${_sl} on the wrong side of entry — rejected (no open)`);
          continue;
        }
        if (livePx > 0 && _risk > 0) {
          // v21.51.1 [BREACH-COMPARE FIX]: the v21.50.0 comparisons were
          // inverted — LONG "breached" fired whenever live price sat ABOVE the
          // stop (the healthy side), so every momentum LONG/SHORT got
          // rejected as "stale" on the very ticks it should have entered.
          // Breach = live has RUN THROUGH the stop: below it for LONG,
          // above it for SHORT.
          const stopBreached = lLong ? (livePx <= _sl + tolPx) : (livePx >= _sl - tolPx);
          const adverseMove = lLong ? (_entry - livePx) : (livePx - _entry); // how far live ran against plan entry
          const adverseRatio = Number(cfg.preEntryMaxAdverseRiskRatio) || 0.15;
          const staleAdverse = adverseMove > adverseRatio * _risk;
          if (stopBreached || staleAdverse) {
            out.skipped.push(`${sym}: open blocked — live ${livePx} ${stopBreached ? 'breached stop' : 'stale'} ${row.side} (entry ${_entry} · SL ${_sl} · adverse ${adverseMove.toFixed(4)}${stopBreached ? ' · breach' : ` · >${adverseRatio}R`}); no chase`);
            _logEvent('live-reanchor-reject', `${sym}: ${row.side} live ${livePx} vs entry ${_entry} / SL ${_sl} — ${stopBreached ? 'stop already breached' : `adverse ${adverseMove.toFixed(4)} > ${adverseRatio}R`} → rejected stale entry`);
            continue;
          }
        }
      }

      // qty: risk-based (₹ → USDT risk for usd desks), rounded, notional-capped
      // v21.35.6 [UNIVERSAL MULTI-TRADE]: batch me har trade ko wallet ka
      // (1/plannedCount) hissa — total margin budget ek single full-size
      // trade ke barabar rehta hai, na ki N×. Legacy mode: plannedCount=1.
      // v21.55.0 [LUXALGO PROP-FIRM MC DYNAMIC RISK SCALING]: when the closed
      // auto book shows negative rolling expectancy / elevated ruin probability,
      // throttle per-trade risk budget strictly downward (0.60x..1.00x).
      const symLev = symbolLeverageFor(cfg, sym);
      let leverage = symLev != null ? symLev : riskCaps.effectiveLeverage;
      let w95 = computeWallet95Deployment({
        walletINR: virtualPaperWallet ? virtualPaperWallet.availableINR : effectiveWalletINR,
        leverage,
        fxRate,
        deployPct: metalsMode
          ? Math.min(Number(cfg.metalsWalletDeployPct) || 45, Number(riskCaps.effectiveWalletDeployPct) || 100)
          : riskCaps.effectiveWalletDeployPct,
        cfg,
      });
      const splitDenom = plannedCount > 1 ? plannedCount : 1;
      const mcRiskScale = (() => {
        if (cfg.mcDynamicRiskScale === false) return 1.0;
        const closedBook = (_loadState().book || []).filter(b => b && b.status === 'CLOSED' && b.closeReason !== 'MANUAL').slice(-40);
        const rArr = closedBook.map(b => {
          const riskU = Math.abs(Number(b.entry || 0) - Number(b.initialStopLoss ?? b.stopLoss ?? 0));
          if (Number.isFinite(Number(b.currentR)) && b.exitPrice == null) return Number(b.currentR);
          if (riskU > 0 && Number(b.exitPrice) > 0) {
            return (String(b.side).toUpperCase() === 'SHORT' ? (Number(b.entry) - Number(b.exitPrice)) : (Number(b.exitPrice) - Number(b.entry))) / riskU;
          }
          return Number(b.pnl) > 0 ? 0.5 : Number(b.pnl) < 0 ? -0.5 : 0;
        });
        const mc = simulateMonteCarloRisk(rArr, { riskPerTradePct: Number(cfg.riskPerTradePct) || 1 });
        return (mc.ok && mc.recommendedRiskScale < 1.0) ? Math.max(0.6, mc.recommendedRiskScale) : 1.0;
      })();

      let _slUsed = _sl;
      let _t1Used = _t1;
      let _t2Used = _t2;
      let _riskUsed = _risk;
      let superSizingPlan = null;
      let qty;
      let notionalCapINR;

      if (cfg.superSizingEnabled === true && isUsd && !isSimRow && effectiveWalletINR > 0) {
        const recentClosed = (_loadState().book || [])
          .filter(b => b && b.status === 'CLOSED' && String(b.market || '').toUpperCase() !== 'INDIA')
          .slice(-6)
          .reverse();
        let consecLosses = 0;
        for (const b of recentClosed) {
          if (Number(b.pnl) < 0) consecLosses += 1;
          else break;
        }
        const availForPlan = virtualPaperWallet
          ? virtualPaperWallet.availableINR
          : Math.max(0, effectiveWalletINR);
        superSizingPlan = computeSuperSizingPlan({
          signal: {
            ...row,
            symbol: sym,
            entry: _entry,
            stopLoss: _sl,
            t1: _t1,
            t2: _t2,
          },
          wallet: {
            mode: wantLiveOrder ? 'live' : 'paper',
            totalWalletINR: effectiveWalletINR,
            availableWalletINR: availForPlan,
            fxRate,
            consecutiveLosses: consecLosses,
          },
          caps: {
            userMaxDeployPct: metalsMode
              ? Math.min(Number(cfg.metalsWalletDeployPct) || 45, Number(riskCaps.effectiveWalletDeployPct) || 100)
              : riskCaps.effectiveWalletDeployPct,
            maxRiskPerTradePct: Number(riskCaps.maxRiskPerTradePct) || 2.0,
            maxLeverageCap: Number(cfg.maxLeverage) || 0,
            closeAtTp1: cfg.closeAtTp1 !== false,
          },
          cfg,
        });
        if (!superSizingPlan.canAllocate) {
          out.skipped.push(`${sym}: ${superSizingPlan.blockReason}`);
          continue;
        }
        leverage = superSizingPlan.leverage;
        if (superSizingPlan.stopLoss > 0 && ((row.side === 'LONG' && superSizingPlan.stopLoss < _entry) || (row.side === 'SHORT' && superSizingPlan.stopLoss > _entry))) {
          _slUsed = superSizingPlan.stopLoss;
        }
        if (superSizingPlan.target1 > 0 && ((row.side === 'LONG' && superSizingPlan.target1 > _entry) || (row.side === 'SHORT' && superSizingPlan.target1 < _entry))) {
          _t1Used = superSizingPlan.target1;
        }
        if (superSizingPlan.target2 > 0 && ((row.side === 'LONG' && superSizingPlan.target2 >= _t1Used) || (row.side === 'SHORT' && superSizingPlan.target2 <= _t1Used))) {
          _t2Used = superSizingPlan.target2;
        }
        _riskUsed = Math.max(1e-9, Math.abs(_entry - _slUsed));
        qty = splitDenom > 1
          ? +(Math.floor((superSizingPlan.qty / splitDenom) * 10000) / 10000)
          : superSizingPlan.qty;
        const planDeployedINR = +(superSizingPlan.requiredMarginINR / splitDenom).toFixed(2);
        const planDeployedUSDT = +(planDeployedINR / fxRate).toFixed(4);
        const planBpINR = +(planDeployedINR * leverage).toFixed(2);
        const planBpUSDT = +(planBpINR / fxRate).toFixed(4);
        w95 = {
          ...w95,
          walletDeployPct: superSizingPlan.walletDeployPct,
          walletTotalINR: +effectiveWalletINR.toFixed(2),
          walletTotalUSDT: +(effectiveWalletINR / fxRate).toFixed(4),
          deployedWalletINR: planDeployedINR,
          deployedWalletUSDT: planDeployedUSDT,
          leverage,
          buyingPowerINR: planBpINR,
          buyingPowerUSDT: planBpUSDT,
          exchangeSafeInitialMarginINR: planDeployedINR,
          exchangeSafeInitialMarginUSDT: planDeployedUSDT,
        };
        notionalCapINR = Math.max(Number(cfg.maxNotionalPerTradeINR) || 0, Math.ceil(planBpINR));
        _logEvent('super-sizing', `🧠 AI Sizing ${sym}: ${superSizingPlan.summary} · ${superSizingPlan.leverageReason}`);
      } else if (!wantLiveOrder && cfg.paperWalletLeverageSizing === true && effectiveWalletINR > 0) {
        // Paper wallet × leverage (10x/20x/25x/50x) quantity sizing using configured CoinDCX INR rate.
        const bpNative = (isUsd ? w95.buyingPowerUSDT : w95.buyingPowerINR) / splitDenom;
        const rawWalletQty = bpNative / _entry;
        qty = isUsd ? Math.floor(rawWalletQty * 10000) / 10000 : Math.floor(rawWalletQty);
        notionalCapINR = Math.max(Number(cfg.maxNotionalPerTradeINR) || 0, Math.ceil(w95.buyingPowerINR / splitDenom));
      } else {
        const riskBudget = ((isUsd ? riskCaps.effectiveRiskINR / fxRate : riskCaps.effectiveRiskINR)
          / splitDenom) * mcRiskScale; // USDT | INR
        const rawQty = riskBudget / _riskUsed;
        qty = isUsd ? Math.floor(rawQty * 10000) / 10000 : Math.floor(rawQty);
        notionalCapINR = Math.min(
          cfg.maxNotionalPerTradeINR,
          (cfg.maxPositionsINR - _openNotionalINR(isLiveSession)) / splitDenom,
        );
        const capQty = isUsd ? (notionalCapINR / fxRate) / _entry : notionalCapINR / _entry;
        if (qty > capQty) qty = isUsd ? Math.floor(capQty * 10000) / 10000 : Math.floor(capQty);
      }
      const minQty = isUsd ? 0.0001 : 1;
      if (!(qty >= minQty)) { out.skipped.push(`${sym}: qty too small after caps (SL ${_riskUsed.toFixed(4)})`); continue; }

      const riskSizing = computeRiskBasedSizing({
        walletINR: effectiveWalletINR,
        riskPerTradeINR: superSizingPlan ? superSizingPlan.riskINR : riskCaps.effectiveRiskINR,
        riskPerTradePct: superSizingPlan ? superSizingPlan.riskPct : riskCaps.activeRiskPct,
        entry: _entry,
        stopLoss: _slUsed,
        maxNotionalINR: notionalCapINR,
        leverage,
        fxRate: isUsd ? fxRate : 1,
      });
      const feeBePrice = feeBreakevenFloor({ entry: _entry, side: row.side, market: execMarket });

      // In strict live-only mode, only rows at/above the live floor auto-place
      if (cfg.executionMode === 'live' && !isEliteOrStrong) {
        out.skipped.push(`${sym}: live mode requires score ≥ ${pLiveFloor} (got ${row.tier} ${row.superScore})`);
        continue;
      }
      // v21.23.18 [NO SILENT PAPER FALLBACK IN STRICT LIVE]: user ne LIVE mode
      // ON kiya hai par is desk ka site-live arm nahi hai (e.g. INDIA typed-
      // LIVE arming pending) — aise me PAPER row kholna "trade lag gaya" ka
      // fake signal deta hai jabki exchange par kuch nahi jaata. Explicit skip
      // + reason do, taaki user desk LIVE arm kare ya PAPER mode chune.
      // EQUITY SIM exempt hai — wo design se paper/SIM-only desk hai.
      if (cfg.executionMode === 'live' && !isSimRow && !wantLiveOrder) {
        out.skipped.push(`${sym}: LIVE mode ON but ${row.market} desk site-live not armed — paper fallback skipped (desk LIVE arm karo ya PAPER mode chuno)`);
        continue;
      }

      // v21.29.0 [R2] — the actual live-order decision is gated here. These
      // checks never block a paper/SIM row (`wantLiveOrder` false).
      if (wantLiveOrder && liveArm && !liveArm.ok) {
        out.skipped.push(`${sym}: LIVE arm blocked — ${liveArm.blockers[0] || 'missing risk caps'}`);
        _logEvent('risk-arm-block', `${sym}: LIVE order blocked — missing caps: ${liveArm.missing.map(m => m.key).join(', ') || 'unknown'}`);
        continue;
      }
      if (wantLiveOrder && lossPause?.blocked) {
        out.skipped.push(`${sym}: ${lossPause.reason}`);
        _logEvent('loss-streak-pause', `${sym}: ${lossPause.reason}`);
        continue;
      }

      // ---------- v21.38.0 [PRE-ENTRY RECHECK] ----------
      // The single pure gate shared with both manual routes (preEntryGate.js).
      // Measured failure mode: 13 of 30 losing MTF paper trades never worked
      // (MFE < 0.1R) — they were opened after the entry-timeframe move had
      // already stalled/reversed. This re-validates the thesis against the
      // freshest quote BEFORE sizing: stale row, SL already through, target
      // already touched, late chase, reversal, structure break, ≥0.75 ATR
      // adverse, MTF↔DEEP HOLD/STAND_ASIDE/conflict, direction unverified.
      // Missing data fails OPEN; `shadow` records would-blocks only.
      const preMode = preEntryRecheckMode();
      const parity = cfg.paperLiveParity === true;
      if (preMode !== 'off') {
        const preQuote = timingQuote != null ? timingQuote : (Number(row.ltp) > 0 ? Number(row.ltp) : null);
        // v21.41.0 [QUOTE FRESHNESS]: reject a ticket whose liveFeed tick is
        // older than the configured limit. Null (no comparable tick) fails OPEN.
        const preFreshness = preQuote > 0
          ? quoteFreshness(entryFeedKeys(sym, guardDesk), preQuote, { now })
          : null;
        const pre = preEntryRecheck({
          row,
          side: row.side,
          livePrice: preQuote,
          now,
          requireVerified: wantLiveOrder || parity,
          requireDeepAligned: true,
          quoteAgeMs: preFreshness ? preFreshness.ageMs : null,
          quoteSource: preFreshness ? preFreshness.source : null,
          thresholds: {
            maxChaseRiskRatio: Number(cfg.preEntryMaxChaseRiskRatio) || 0.10,
            maxAdverseRiskRatio: Number(cfg.preEntryMaxAdverseRiskRatio) || 0.15,
            maxRowAgeMs: Number(cfg.preEntryMaxRowAgeMs) || 90_000,
            maxQuoteAgeMs: Number(cfg.preEntryMaxQuoteAgeMs) || 5_000,
          },
        });
        recordShadowDecision(guardState.shadowStats, {
          filter: 'preEntryRecheck', mode: preMode, wouldBlock: pre.ok !== true,
          reason: pre.blockers.join(' | ') || pre.warnings[0] || `state ${pre.state}`,
          symbol: sym, market: guardDesk, at: now,
        });
        if (pre.ok !== true) {
          const why = pre.blockers.join(' | ');
          if (preMode === 'shadow') {
            out.shadow.push({
              symbol: sym, market: guardDesk,
              warnings: [{ filter: 'preEntryRecheck', mode: preMode, wouldBlock: true, reason: why }],
            });
            _logEvent('pre-entry-shadow', `${sym}: would-block — ${why}`);
          } else {
            // v21.44.0: structural contradictions (direction/stale/SL-through/
            // target-done/trap/zone/deep conflict) stay hard. Timing evidence
            // (late chase / reversal / weakening / structure break) joins the
            // consensus; only an extreme ratio blocks alone.
            const hardPre = pre.blockers.filter(b => !isPreEntryQualityBlocker(b));
            const qualityPre = pre.blockers.filter(isPreEntryQualityBlocker);
            if (hardPre.length > 0) {
              out.skipped.push(`${sym}: pre-entry recheck blocked — ${hardPre.join(' | ')}`);
              _logEvent('pre-entry-block', `${sym}: ${hardPre.join(' | ')} (${pre.state} · ltp ${pre.metrics.livePrice ?? '—'} · entry ${entry} · SL ${sl} · ATR ${pre.metrics.atr ?? '—'} · chase ${pre.metrics.chaseRatio ?? '—'} · adverse ${pre.metrics.adverseRatio ?? '—'})`);
              continue;
            }
            if (qualityPre.length > 0) {
              addQualityVeto('preEntryRecheck', qualityPre.join(' | '), preEntryVetoIsForced(pre.metrics));
            }
          }
        } else if (pre.warnings.length > 0) {
          out.shadow.push({
            symbol: sym, market: guardDesk,
            warnings: pre.warnings.map(reason => ({ filter: 'preEntryRecheck', mode: preMode, wouldBlock: false, reason })),
          });
        }
      }

      // ---------- v21.37.0 [SIGNAL FIDELITY + LOSS-CHURN] ----------
      // Two evidence-driven pre-entry gates (see signalFidelity.js):
      //   • signalFidelity — hard vetoes (CHOP/TRANSITION, familyFit block,
      //     HTF veto, RSI dead-zone/exhaustion, reversal/trap hints) + at
      //     least one genuine soft confirmation (stable bar, ADX, pullback,
      //     HTF agreement). Missing evidence fails open.
      //   • lossChurnLock — a recent non-profit close locks the same side;
      //     two non-profit closes lock both sides. Profitable closes never lock.
      // Scope defaults to `live`; v21.38.0 `paperLiveParity` (default ON)
      // extends BOTH gates to the paper lane — paper must never open a setup
      // the live lane is blocking (the BNB parity gap).
      // v21.44.2 [LEAN ENTRY LANE]: fidelity is quality evidence — lean runs
      // it measure-only (shadow, still logged); legacy keeps its operator mode.
      // Loss-churn stays exactly as configured (hard safety in the locked list).
      const fidMode = lane.fidMode;
      const churnMode = lossChurnLockMode();
      let _fidelityTel = null;
      let _entryQualityTel = null;
      const fidApplies = parity || gateScopeApplies(cfg.signalFidelityScope, wantLiveOrder);
      const churnApplies = parity || gateScopeApplies(cfg.lossChurnScope, wantLiveOrder);
      if (fidMode !== 'off' && fidApplies) {
        const fidCtx = fidelityContextFor(row);
        const fid = evaluateSignalFidelity({
          row,
          side: row.side,
          mode: fidMode,
          familyFit: fidCtx.familyFit,
          hierarchicalMtf: fidCtx.hierarchicalMtf,
          cfg,
          meanRevEnabled: fidCtx.meanRevEnabled,
        });
        _fidelityTel = {
          mode: fid.mode,
          wouldBlock: fid.wouldBlock === true,
          regime: fid.regime ?? null,
          rsi: fid.rsi ?? null,
          adx: fid.adx ?? null,
        };
        recordShadowDecision(guardState.shadowStats, {
          filter: fid.filter, mode: fid.mode, wouldBlock: fid.wouldBlock,
          reason: fid.reasons.join(' | ') || (fid.wouldBlock ? 'fidelity-would-block' : 'fidelity-pass'),
          symbol: sym, market: guardDesk, at: now,
        });
        if (fid.wouldBlock) {
          const why = fid.reasons.join(' | ');
          if (fidMode === 'shadow') {
            out.shadow.push({
              symbol: sym, market: guardDesk,
              warnings: [{ filter: fid.filter, mode: fid.mode, wouldBlock: true, reason: why }],
            });
            _logEvent('fidelity-shadow', `${sym}: would-block — ${why}`);
          } else if (lane.fidelityHardEnforce === true) {
            // v21.56+ [FIDELITY HARD ENFORCE]: a fidelity wouldBlock is a
            // FORCE veto — blocks alone, even when lean forced the
            // consensus layer to shadow (combineQualityVerdicts counts
            // `force` as blocked regardless of minVetoes). This is the
            // operator's "no weak-fidelity entry" switch: XAU LONG 11:11
            // would have been blocked here (HTF BEARISH vs LONG).
            addQualityVeto(fid.filter || 'signalFidelity', why, true);
            _logEvent('fidelity-veto', `${sym}: HARD fidelity veto (fidelityGateEnforce) — ${why} (regime ${fid.regime} · RSI ${fid.rsi ?? '—'} · ADX ${fid.adx ?? '—'} · stable ${fid.stable ?? '—'} · soft ${fid.softPoints}/${fid.availableSoft})`);
          } else {
            // v21.44.0: fidelity is quality evidence (CHOP/RSI/family/HTF),
            // not a structural contradiction — it joins the consensus.
            addQualityVeto(fid.filter || 'signalFidelity', why);
            _logEvent('fidelity-veto', `${sym}: quality veto — ${why} (regime ${fid.regime} · RSI ${fid.rsi ?? '—'} · ADX ${fid.adx ?? '—'} · stable ${fid.stable ?? '—'} · soft ${fid.softPoints}/${fid.availableSoft})`);
          }
        }
      }
      if (churnMode !== 'off' && churnApplies) {
        const churn = evaluateLossChurnLock({
          symbol: sym, side: row.side, closedRows: _loadState().book,
          now, mode: churnMode, cfg, flipConfirmed: false,
        });
        recordShadowDecision(guardState.shadowStats, {
          filter: churn.filter, mode: churn.mode, wouldBlock: churn.wouldLock,
          reason: churn.reason || (churn.wouldLock ? 'loss-churn-would-lock' : 'loss-churn-clear'),
          symbol: sym, market: guardDesk, at: now,
        });
        if (churn.wouldLock) {
          if (churnMode === 'shadow') {
            out.shadow.push({
              symbol: sym, market: guardDesk,
              warnings: [{ filter: churn.filter, mode: churn.mode, wouldBlock: true, reason: churn.reason }],
            });
            _logEvent('churn-shadow', `${sym}: would-lock — ${churn.reason}`);
          } else {
            out.skipped.push(`${sym}: loss-churn lock — ${churn.reason}`);
            _logEvent('churn-block', `${sym}: ${churn.reason} (streak ${churn.lossStreak} · last ${churn.lastCloseReason ?? '—'})`);
            continue;
          }
        }
      }

      // v21.23.7 ENTRY-STAMP: volatility class entry-time board context se —
      // deep monitor + paper engine TP1-partial inhi se chalenge (LIVE ATR%
      // 15s tick pe refresh hoti rehti hai). HIGH vol 40% / EXTREME 35%
      // partial (runner bada), LOW/NORMAL 50% (as-is).
      const entryAtrPct = Number(row.context?.atrPct) > 0 ? Number(row.context.atrPct) : null;
      const entryVolClass = entryAtrPct != null ? classifyVolatility(entryAtrPct) : (row.context?.volClass || VOL_CLASS.NORMAL);
      const entryT1ClosePct = tp1ClosePctFor(entryVolClass);
      const entryMomentumState = momentumStateOf(row.side, row);

      // v21.36.8 [LIVE ENTRY QUALITY] — direction + stop-floor + momentum
      // fade gates. Real money ke liye board ka PAKKA direction chahiye
      // (undefined/false dono unverified hain), stop entry-time ATR ke noise
      // band se bahar hona chahiye, aur FADING momentum par nayi entry nahi.
      // v21.38.0: `paperLiveParity` (default ON) applies the SAME gates to
      // paper — a paper ticket may never be cleaner than the live ticket for
      // the identical board row. `paperLiveParity:false` restores the old
      // paper-exempt lane.
      if (wantLiveOrder || parity) {
        const laneLbl = wantLiveOrder ? 'LIVE' : 'PAPER (live-parity)';
        if (row.directionVerified !== true) {
          const verdict = row.directionVerdict || `WAIT-${String(row.side || '').toUpperCase()}`;
          out.skipped.push(`${sym}: ${laneLbl} blocked — direction not PAKKA verified (${verdict})`);
          _logEvent(wantLiveOrder ? 'live-direction-block' : 'paper-direction-block', `${sym}: ${laneLbl} blocked — direction not PAKKA verified (${verdict})`);
          continue;
        }
        // v21.57.0: trigger-TF ATR first (the stop is sized off the trigger
        // TF), then measured row ATR, then context ATR — never context-only.
        const triggerAtrAbs = Number(row.trigger?.atr) > 0 ? Number(row.trigger.atr) : null;
        const liveQuality = evaluateLiveEntryQuality(row, {
          entry: _entry,
          stopLoss: _sl,
          atrPct: Number(row.trigger?.atrPct) > 0 ? Number(row.trigger.atrPct) : entryAtrPct,
          atr: triggerAtrAbs ?? measuredRowAtr({ ...row, entry: _entry, stopLoss: _sl }),
        });
        _entryQualityTel = {
          blocked: liveQuality.blocked === true,
          slAtrMult: liveQuality.slAtrMult ?? null,
          atrPct: liveQuality.atrPct ?? null,
          momentumState: liveQuality.momentumState ?? null,
        };
        if (liveQuality.blocked) {
          // v21.44.0: direction remains a hard safety block (also enforced
          // above); stop-floor / fading-momentum evidence is quality and
          // joins the consensus.
          const hardQuality = liveQuality.reasons.filter(b => !isLiveQualityQualityBlocker(b));
          const softQuality = liveQuality.reasons.filter(isLiveQualityQualityBlocker);
          if (hardQuality.length > 0) {
            out.skipped.push(`${sym}: ${laneLbl} entry veto — ${hardQuality.join(' | ')}`);
            _logEvent(wantLiveOrder ? 'live-entry-veto' : 'paper-entry-veto', `${sym}: ${laneLbl} ${hardQuality.join(' | ')}`);
            continue;
          }
          if (softQuality.length > 0) {
            addQualityVeto('entryQuality', softQuality.join(' | '));
            _logEvent('entry-quality-veto', `${sym}: ${laneLbl} quality veto — ${softQuality.join(' | ')} (sl ${liveQuality.slDistPct ?? '—'}% · ATR ${liveQuality.atrPct ?? '—'}% · momentum ${liveQuality.momentumState})`);
          }
        }
        // v21.52.0 [COST-TO-RISK GUARD]: reject micro-tick stops where exchange
        // round-trip fees consume an excessive fraction of 1R risk (e.g. KAS
        // 1-tick stop where 0.13% fee > 25% of SL distance).
        if (Number(cfg.maxEntryCostR) > 0 && isUsd && _entry > 0 && _risk > 0) {
          const slDistPct = (_risk / _entry) * 100;
          const rtCostPct = Number(defaultRoundTripFeePct(execMarket)) || 0.10;
          const entryCostR = slDistPct > 0 ? rtCostPct / slDistPct : 99;
          if (entryCostR > Number(cfg.maxEntryCostR)) {
            out.skipped.push(`${sym}: ${laneLbl} cost-trap veto — round-trip cost ${entryCostR.toFixed(2)}R > max ${cfg.maxEntryCostR}R (SL ${slDistPct.toFixed(2)}% too narrow)`);
            _logEvent('cost-trap-veto', `${sym}: ${laneLbl} cost ${entryCostR.toFixed(2)}R > ${cfg.maxEntryCostR}R (SL ${slDistPct.toFixed(2)}%)`);
            continue;
          }
        }
      }

      // v21.35.0 [F-3 ENTRY-LANE RACE CURE]: session lock upar board-build se
      // PEHLE check hua tha — beech me WS-tick flip-reverse lane (runtime
      // lock se BAHAR) ya manual lane purani position close + nayi reverse
      // khol sakti hai. Order se THEEK pehle FRESH re-check: ab bhi koi open
      // bacha to skip (1 session = 1 trade lock mid-tick race se bhi safe).
      // v21.35.6: legacy 1-trade/session race-check; multi-trade mode allows
      // up to maxConcurrentTrades open — re-check against the session cap.
      if (isLiveSession && !multiTrade && sessionOpen().length >= 1) {
        out.skipped.push(`${sym}: session re-check failed — flip/manual lane opened a trade mid-tick (1 session = 1 trade)`);
        continue;
      }
      if (isLiveSession && multiTrade && sessionOpen().length >= maxConcurrent) {
        out.skipped.push(`${sym}: multi-trade cap ${sessionOpen().length}/${maxConcurrent} hit mid-tick`);
        continue;
      }

      // v21.35.4 [PRE-TRADE HIGHER-PROFIT GATES] — commit ke THEEK pehle do
      // deterministic quality gates: (1) Monte-Carlo odds — is symbol ki
      // APNI closed bars par resampled random-walk scenarios me SL phir
      // target se touch hone ki probability + fee-aware realistic EV;
      // (2) breakout-confirm — last CLOSED bar ka close trade ke side par
      // hona chahiye (wick-immune), bar fresh honi chahiye. off/shadow/
      // enforce — shadow me decision log hota hai (trade aage jaata hai),
      // enforce me block. Fail-open on missing data (candles nahi to gate
      // block nahi karta — sirf gate-off/pass log).
      // v21.36.9 [METALS-ONLY]: the operator's exact entry contract is
      // PAKKA + triggerFired + score ≥75. The three premium gates still RUN in
      // metals mode so their evidence lands in the shadow log, but they never
      // block the metals entry (mode forced to 'shadow' regardless of config).
      // v21.44.2 [LEAN ENTRY LANE]: lean (or metals, as before) forces these
      // to shadow — the premium gates still run + log, they just can't veto.
      const mcMode = lane.mcMode;
      const boMode = lane.boMode;
      const lwMode = lane.lwMode;
      if (mcMode !== 'off' || boMode !== 'off' || lwMode !== 'off') {
        const gateRow = { ...row, execMarket: guardDesk };
        // v21.35.5 [GATE-CANDLE FIX]: board stores closed trigger candles under
        // the SOURCE market key (CRYPTO:SYM, METALS:SYM, GLOBALFUTURES:SYM) but
        // the crypto exec domain is FUTURES — a single-key lookup with
        // `execMarket` missed the cache → "have 0 bars" → gates could never
        // evaluate odds. Try the source key first, exec domain as fallback.
        const gateCandles =
          closedCandlesFor(sym, String(row.market || market).toUpperCase(), { now, tf: row.triggerTf })
          || closedCandlesFor(sym, execMarket, { now, tf: row.triggerTf })
          || closedCandlesFor(sym, market, { now, tf: row.triggerTf });
        const mcEval = mcMode === 'off' ? null : evaluateMonteCarloOddsGate({
          row: gateRow, candles: gateCandles, mode: mcMode,
          minEvR: Number(cfg.mcOddsMinEvR) > 0 ? Number(cfg.mcOddsMinEvR) : 0.1,
          maxPStopPct: Number(cfg.mcOddsMaxPStopPct) > 0 ? Number(cfg.mcOddsMaxPStopPct) : 55,
          scenarios: Number(cfg.mcOddsScenarios) >= 200 ? Number(cfg.mcOddsScenarios) : 4000,
        });
        const boEval = boMode === 'off' ? null : evaluateBreakoutConfirmGate({
          row: gateRow, candles: gateCandles, mode: boMode,
          freshMin: Number(cfg.breakoutFreshMin) >= 5 ? Number(cfg.breakoutFreshMin) : 60,
          now,
        });
        // v21.35.5 [LATE-WAVE / EXHAUSTION GATE] — the user-observed 95%
        // failure mode: entry lands AFTER the trend wave has mostly run, so
        // the trade creeps and the wave reverts. Blocked signatures (enforce):
        // wave range ≥85% consumed by the live price, or live price has left
        // <0.5R to T1 while the wave is mid/later — closed-bar/wick-immune,
        // fail-open on flat/chop or missing data.
        const lwEval = lwMode === 'off' ? null : evaluateLateWaveGate({
          row: gateRow, candles: gateCandles, livePrice: timingQuote ?? null, mode: lwMode,
          maxWaveProgressPct: Number(cfg.lateWaveMaxProgressPct) >= 40 ? Number(cfg.lateWaveMaxProgressPct) : 85,
          minT1RemainR: Number(cfg.lateWaveMinT1RemainR) > 0 ? Number(cfg.lateWaveMinT1RemainR) : 0.5,
        });
        for (const ev of [mcEval, boEval, lwEval]) {
          if (!ev) continue;
          recordShadowDecision(guardState.shadowStats, {
            filter: ev.filter, mode: ev.mode, wouldBlock: ev.wouldBlock,
            reason: ev.reason || (ev.wouldBlock ? 'gate-would-block' : 'gate-pass'),
            symbol: sym, market: guardDesk, at: now,
          });
        }
        const gateWarnings = [];
        if (mcEval?.wouldBlock) gateWarnings.push({
          filter: mcEval.filter, mode: mcEval.mode, wouldBlock: true,
          reason: mcEval.evRealisticR != null
            ? `${mcEval.reason || 'odds-against'} (ev=${mcEval.evRealisticR.toFixed(2)}R pStop=${mcEval.pStop}% pT1=${mcEval.pGreen}% pT2=${mcEval.pTarget}%)`
            : (mcEval.reason || 'odds-against'),
        });
        if (boEval?.wouldBlock) gateWarnings.push({
          filter: boEval.filter, mode: boEval.mode, wouldBlock: true,
          reason: boEval.reason || 'breakout-not-confirmed',
        });
        if (lwEval?.wouldBlock) gateWarnings.push({
          filter: lwEval.filter, mode: lwEval.mode, wouldBlock: true,
          reason: lwEval.reason || 'late-wave',
        });
        if (gateWarnings.length > 0) {
          out.shadow.push({
            symbol: sym, market: guardDesk,
            warnings: gateWarnings,
          });
          _logEvent('entry-gate-shadow', `${sym}: would-block — ${gateWarnings.map(w => `${w.filter}: ${w.reason}`).join(' | ')}`);
        }
        if ((mcEval?.blocked === true) || (boEval?.blocked === true) || (lwEval?.blocked === true)) {
          // v21.44.0: each premium gate is one independent quality vote.
          // A single negative-EV / late-wave / breakout miss is a warning;
          // two distinct gates (or an extreme pre-entry ratio) still block.
          if (mcEval?.blocked) {
            // Quantitative odds are not a soft timing preference: when the
            // enforced fee-aware Monte-Carlo gate says the ticket is
            // negative-EV / stop-heavy, it blocks alone even under consensus.
            addQualityVeto(mcEval.filter || 'monteCarloOdds', mcEval.evRealisticR != null
              ? `${mcEval.reason || 'odds-against'} (ev=${mcEval.evRealisticR.toFixed(2)}R pStop=${mcEval.pStop}% pT1=${mcEval.pGreen}% pT2=${mcEval.pTarget}%)`
              : (mcEval.reason || 'odds-against'), true);
          }
          if (boEval?.blocked) addQualityVeto(boEval.filter || 'breakoutConfirm', boEval.reason || 'not-confirmed');
          if (lwEval?.blocked) addQualityVeto(lwEval.filter || 'lateWave', lwEval.reason || 'late-entry');
        }
      }

      // ---------- v21.44.3 [IMPROVEMENT B + D] ----------
      // B — LIQUIDITY CASCADE: the 15m trigger fired but did the 1m/15m
      //     volume impulse actually come? Thin trigger volume (<0.75× the
      //     15m avg) or live price already beyond the 8×15m swing level the
      //     side must hold = hollow-breakout family. Cross-checks the board
      //     trigger against closed 15m structure — the early-ignition
      //     improvement (impulse-first entries, structure-respecting).
      // D — CROSS-DESK CORRELATION: Nth same-direction open auto trade is
      //     one correlated bet, not N independent ones (risk-on/off the
      //     whole stack bleeds in the same minute). Counts the open
      //     cross-desk book; flags at ≥2 same-bias trades.
      // Both SHADOW-default (measure-only quality votes in the v21.44.0
      // consensus; lean lane forces them shadow too). Enforce adds their
      // reasons to the quality-veto set — a single new-gate veto still
      // needs a second agreeing gate (consensus=2), so these can never
      // single-handedly brick the live lane.
      // v21.56+ [SINGLE-LANE]: quality gates run at operator mode; lean
      // widens only the candidate floor / tier gate, not gate visibility.
      const lqMode = liquidityCascadeMode();
      const cdMode = crossDeskCorrMode();
      if (lqMode !== 'off') {
        const lcCandles =
          closedCandlesFor(sym, String(row.market || market).toUpperCase(), { now, tf: row.triggerTf })
          || closedCandlesFor(sym, execMarket, { now, tf: row.triggerTf })
          || closedCandlesFor(sym, market, { now, tf: row.triggerTf });
        const lcEval = evaluateLiquidityCascade({
          side: row.side, row, structCandles: lcCandles, livePrice: timingQuote ?? null,
        });
        const lcBlock = lqMode === 'enforce' && !lcEval.ok;
        recordShadowDecision(guardState.shadowStats, {
          filter: 'liquidityCascade', mode: lqMode, wouldBlock: !lcEval.ok,
          reason: lcEval.reasons[0] || (lcEval.ok ? 'cascade-pass' : 'cascade-would-block'),
          symbol: sym, market: guardDesk, at: now,
        });
        if (!lcEval.ok) {
          out.shadow.push({
            symbol: sym, market: guardDesk,
            warnings: lcEval.reasons.map((r) => ({ filter: 'liquidityCascade', mode: lqMode, wouldBlock: true, reason: r })),
          });
          _logEvent(lcBlock ? 'liquidity-cascade-block' : 'liquidity-cascade-shadow', `${sym}: ${lcEval.reasons.join(' | ')}`);
          if (lcBlock) addQualityVeto('liquidityCascade', lcEval.reasons.join(' | '));
        }
      }
      if (cdMode !== 'off') {
        const cdEval = correlatedExposureGate({ openTrades: _openLinked(), candidate: row });
        recordShadowDecision(guardState.shadowStats, {
          filter: 'crossDeskCorr', mode: cdMode, wouldBlock: !cdEval.ok,
          reason: cdEval.reasons[0] || (cdEval.ok ? `same-bias ${cdEval.sameBias}/${cdEval.maxSameBias}` : 'correlated-exposure'),
          symbol: sym, market: guardDesk, at: now,
        });
        if (!cdEval.ok) {
          out.shadow.push({
            symbol: sym, market: guardDesk,
            warnings: cdEval.reasons.map((r) => ({ filter: 'crossDeskCorr', mode: cdMode, wouldBlock: true, reason: r })),
          });
          _logEvent('cross-desk-corr-shadow', `${sym}: ${cdEval.reasons.join(' | ')}`);
          if (cdMode === 'enforce') addQualityVeto('crossDeskCorr', cdEval.reasons.join(' | '));
        }
      }

      // ---------- v21.45.0 [IMPROVEMENT A — OI SMART MONEY] ----------
      // INDIA equity signals only: read the FRESH OI of the NSE index chain
      // that proxies this stock (indexChainFor). A wall being BUILT against
      // the side (fresh call OI above spot for a LONG, or put OI below for
      // a SHORT) is one quality-consensus vote; a detrap (wall unwritten)
      // is a freshness bonus. The OI fetch is already cached (NSE 10s /
      // Groww 15s) — no new data source. Off-lane for crypto / metals.
      const oiMode = lane.lean ? 'shadow' : oiSmartMoneyLaneMode();
      if (oiMode !== 'off' && market === 'INDIA' && !isUsd) {
        try {
          const { fetchNSEOptionChain } = await import('./data.js');
          const chain = await fetchNSEOptionChain(indexChainFor(sym)).catch(() => null);
          const oiEval = oiSmartMoneyRead({ chain, side: row.side });
          recordShadowDecision(guardState.shadowStats, {
            filter: 'oiSmartMoney', mode: oiMode, wouldBlock: !oiEval.ok,
            reason: oiEval.reasons[0] || oiEval.note || (oiEval.ok ? 'oi-lean-ok' : 'oi-wall'),
            symbol: sym, market: guardDesk, at: now,
          });
          if (!oiEval.ok) {
            out.shadow.push({
              symbol: sym, market: guardDesk,
              warnings: oiEval.reasons.map((r) => ({ filter: 'oiSmartMoney', mode: oiMode, wouldBlock: true, reason: r })),
            });
            _logEvent('oi-smartmoney-shadow', `${sym}: ${oiEval.reasons.join(' | ')}`);
            if (oiMode === 'enforce') addQualityVeto('oiSmartMoney', oiEval.reasons.join(' | '));
          }
        } catch { /* OI read is advisory — a fetch error must never block the lane */ }
      }

      // ---------- v21.45.0 [IMPROVEMENT E — DISSENTER VETO SEAT] ----------
      // The 4th AI seat (llmSentinel) raises `aiGuard.veto` on overfit /
      // late / chase defects. Consuming it is one quality-consensus vote.
      // SHADOW default; the 3-seat confirm axis (`approvedCount`) is
      // untouched — the dissenter can only ADD a veto, never confirm.
      const dvMode = lane.lean ? 'shadow' : dissenterVetoMode();
      if (dvMode !== 'off' && row?.aiGuard?.veto === true) {
        const dvReasons = (Array.isArray(row.aiGuard.vetoReasons) && row.aiGuard.vetoReasons.length)
          ? row.aiGuard.vetoReasons : ['dissenter-veto (no reasons captured)'];
        recordShadowDecision(guardState.shadowStats, {
          filter: 'dissenterVeto', mode: dvMode, wouldBlock: true,
          reason: dvReasons[0], symbol: sym, market: guardDesk, at: now,
        });
        out.shadow.push({
          symbol: sym, market: guardDesk,
          warnings: dvReasons.map((r) => ({ filter: 'dissenterVeto', mode: dvMode, wouldBlock: true, reason: r })),
        });
        _logEvent('dissenter-veto-shadow', `${sym}: ${dvReasons.join(' | ')}`);
        if (dvMode === 'enforce') addQualityVeto('dissenterVeto', dvReasons.join(' | '));
      }

      // ---------- v21.44.0 [ENTRY QUALITY CONSENSUS] ----------
      // Every quality gate above has now spoken. Safety contradictions already
      // `continue`d; this is the ONE place where quality evidence can block.
      // Default consensus=2: two distinct gates must agree. A single veto is
      // logged and allowed (the over-blocking the operator reported). An
      // extreme pre-entry chase/adverse ratio sets `force` and blocks alone.
      // v21.56+ [FIDELITY HARD ENFORCE]: a fidelity FORCE veto must block
      // even when lean forced the consensus layer to shadow — combineQuality
      // Verdicts only honors `force` in consensus mode. When the fidelity
      // hard-enforce flag is on, evaluate the verdict in consensus mode so
      // the forced veto is honored; every other gate stays lean-shadow.
      const qualityVerdict = combineQualityVerdicts(qualityVetoes, {
        // v21.56+ [SINGLE-LANE]: consensusMode is config-driven ('consensus'
        // default). Fidelity FORCE veto is honored by combineQualityVerdicts
        // in consensus mode — no lean-shadow bypass needed anymore.
        mode: consensusMode,
        minVetoes: consensusMin,
      });
      // v21.44.1 [MEASURE-FIRST PERSISTENCE]: per-gate recordShadowDecision
      // calls only persist when that gate's OWN mode is shadow (the per-gates
      // stay `enforce` here). So when the CONSENSUS layer is the shadow/
      // measure layer, record each quality veto AT THIS DECISION POINT, keyed
      // by its gate filter — that is what later lets the operator join
      // shadowStats against settled ledger outcomes and ask "which gate's
      // would-block predicted a win / a loss?". A veto that would not have
      // blocked even in single-veto mode (i.e. the entry passed clean of
      // quality vetoes) records nothing: no claim, no noise.
      for (const v of qualityVerdict.vetoes) {
        recordShadowDecision(guardState.shadowStats, {
          filter: v.filter, mode: 'shadow', wouldBlock: true,
          reason: v.reason, symbol: sym, market: guardDesk, at: now,
        });
      }
      if (qualityVerdict.blocked) {
        out.skipped.push(`${sym}: entry quality consensus blocked (${qualityVerdict.count}/${qualityVerdict.minVetoes}${qualityVerdict.forced ? ' · forced' : ''}) — ${qualityVerdict.summary}`);
        _logEvent('entry-quality-block', `${sym}: consensus ${qualityVerdict.count}/${qualityVerdict.minVetoes}${qualityVerdict.forced ? ' forced' : ''} — ${qualityVerdict.summary}`);
        continue;
      }
      if (qualityVerdict.count > 0) {
        out.shadow.push({
          symbol: sym, market: guardDesk,
          warnings: qualityVerdict.warnings.map(v => ({
            filter: v.filter, mode: 'consensus-pass', wouldBlock: false, reason: v.reason,
          })),
        });
        _logEvent('entry-quality-consensus-pass', `${sym}: ${qualityVerdict.count}/${qualityVerdict.minVetoes} quality veto(s) — entry allowed: ${qualityVerdict.summary}`);
      }

      // P2 #9 — adaptive TP1 runner: strong-trend setups book 60% at TP1 and
      // ride 40% to TP2 with fee-BE SL; moderate/choppy setups keep 100% TP1.
      const effectiveT1ClosePct = (cfg.adaptiveTp1Runner === true && row.runnerEligible === true)
        ? 0.6
        : (cfg.closeAtTp1 !== false ? 1.0 : entryT1ClosePct);
      // P0 #1 — paper-only pullback-limit entry simulation (uses plan.pullbackEntry
      // when 0.05–0.35% favorable of LTP and strictly inside SL..T1; live orders stay untouched).
      let entryOrderType = 'MARKET';
      let paperEntryPx = _entry;
      if (!wantLiveOrder && isUsd && cfg.pullbackLimitEntries === true) {
        const pb = Number(row.plan?.pullbackEntry);
        if (pb > 0 && _entry > 0) {
          const favor = row.side === 'LONG' ? (_entry - pb) / _entry : (pb - _entry) / _entry;
          const validSide = row.side === 'LONG'
            ? (pb > _slUsed && (!(_t1Used > 0) || pb < _t1Used))
            : (pb < _slUsed && (!(_t1Used > 0) || pb > _t1Used));
          if (validSide && favor >= 0.0005 && favor <= 0.0035) {
            paperEntryPx = pb;
            entryOrderType = 'LIMIT_PULLBACK';
          }
        }
      }
      const paperFeeBePrice = entryOrderType === 'LIMIT_PULLBACK'
        ? feeBreakevenFloor({ entry: paperEntryPx, side: row.side, market: execMarket })
        : feeBePrice;
      const res = paper.openPaperTrade?.({
        symbol: sym,
        direction: row.side,
        entry: paperEntryPx, qty, stopLoss: _slUsed, target1: _t1Used, target2: _t2Used,
        market: execMarket,
        leverage,
        fxRate: isUsd ? fxRate : null,
        feeBreakevenPrice: paperFeeBePrice,
        t1ClosePct: effectiveT1ClosePct,
        atrPct: entryAtrPct,
        // v21.17.0 / v21.22.0 AUDIT: kis board row / score / mode / leverage / 100% wallet se link hua
        source: 'mtf-auto',
        sourceMeta: {
          score: row.superScore, tier: row.tier, mode: row.mode, holdMin: row.holdMin,
          superSymbol: row.symbol, leverage, walletINR: effectiveWalletINR,
          walletDeployPct: w95.walletDeployPct, deployedWalletINR: w95.deployedWalletINR,
          buyingPowerINR: w95.buyingPowerINR, feeBreakevenPrice: paperFeeBePrice,
          superSizing: superSizingPlan,
          directionVerified: row.directionVerified === true,
          triggerFired: row.triggerFired === true,
          htfBias: row.htfBias ?? null,
          orderSide: row.side === 'LONG' ? 'buy' : 'sell',
          directionVerdict: row.directionVerdict ?? null,
          entryGate: qualityVerdict.blocked ? 'BLOCKED' : 'PASS',
          entryQuality: _entryQualityTel,
          fidelity: _fidelityTel,
        },
        label: `MTF AUTO · ${row.tier} ${row.superScore} · ${leverage}x (${w95.walletDeployPct}% Wallet) · ${row.label} ${row.holdMin}m · ${entryOrderType === 'LIMIT_PULLBACK' ? 'LIMIT · ' : ''}${effectiveT1ClosePct < 0.99 ? '60/40 · ' : ''}${isUsd ? 'USDT' : '₹'}`,
      });
      if (!res || res.error || res.ok === false) {
        out.skipped.push(`${sym}: ${res?.error || 'openPaperTrade unavailable'}`);
        continue;
      }

      // v21.22.0 STRICT TRADED-ONLY GUARD ("entry without traded bhi isme add ho rahe hai inko bhi theek kardo"):
      // When wantLiveOrder is true, execute the LIVE order using 100% of the fetched CoinDCX Wallet.
      // If liveExecute is absent or the live order does NOT fill, roll back the paper trade immediately
      // and DO NOT push any untraded entry into _state.book or Deep Monitor!
      let liveOrderResult = null;
      let finalQty = qty;
      let finalEntry = paperEntryPx;
      let finalSl = _slUsed;
      let finalT1 = _t1Used;
      let finalT2 = _t2Used;
      if (wantLiveOrder) {
        // v21.46.x [CONFIG-GEN FENCE]: this tick snapshotted `cfg` at start
        // (line ~3954). A live→paper save POSTed mid-tick replaces the
        // in-memory config object; if the config was re-saved since this
        // tick's snapshot, ABORT the live dispatch for this candidate —
        // never fire a live order the operator just pulled. Only-ever-stops
        // guard: a mid-tick save can't ADD live orders, so this only ever
        // prevents a dispatch, never creates one. The next tick re-reads and
        // re-evaluates cleanly.
        if (loadMtfAutoConfig() !== cfg) {
          _voidRollbackPaperTrade(paper, res, p.quotes);
          out.skipped.push(`${sym}: config re-saved mid-tick — live dispatch aborted (live/paper may have changed; next tick re-evaluates)`);
          _logEvent('live-skip', `⚠ ${sym}: config generation changed mid-tick — live order aborted (fence)`);
          continue;
        }
        if (typeof p.liveExecute !== 'function') {
          _voidRollbackPaperTrade(paper, res, p.quotes);
          _stampLiveAttemptFailure(sym, 'live execution handler unavailable', now);
          out.skipped.push(`${sym}: live execution handler unavailable — skipped to prevent untraded entry`);
          continue;
        }
        try {
          const marginUsdtVal = isUsd && effectiveWalletINR > 0
            ? Math.min(+((qty * _entry) / leverage).toFixed(4), w95.exchangeSafeInitialMarginUSDT)
            : (isUsd ? +((qty * _entry) / leverage).toFixed(4) : null);

          liveOrderResult = await p.liveExecute({
            symbol: sym, market: execMarket, side: row.side,
            entry: _entry, stopLoss: _slUsed, target1: _t1Used, target2: _t2Used,
            qty, leverage, marginUSDT: marginUsdtVal,
            walletINR: effectiveWalletINR,
            walletDeployPct: w95.walletDeployPct,
            deployedWalletINR: w95.deployedWalletINR,
            deployedWalletUSDT: w95.deployedWalletUSDT,
            buyingPowerINR: w95.buyingPowerINR,
            buyingPowerUSDT: w95.buyingPowerUSDT,
            superSizing: superSizingPlan,
            row,
          });
          if (!liveOrderResult?.ok) {
            _voidRollbackPaperTrade(paper, res, p.quotes);
            const errReason = liveOrderResult?.error || liveOrderResult?.reason || 'order not filled';
            // v21.23.10 [THRASH-CURE]: in-flight transient lock backoff nahi
            // lagata (doosra concurrent attempt hi tha); baaki har reject
            // escalating per-symbol backoff stamp karta hai.
            if (liveOrderResult?.inFlight !== true) _stampLiveAttemptFailure(sym, errReason, now);
            _logEvent('live-skip', `LIVE ORDER NOT EXECUTED on ${sym} (no untraded entry added): ${errReason}`);
            out.skipped.push(`${sym}: live order not executed (${errReason})`);
            continue;
          }
          if (Number(liveOrderResult?.filled?.qty) > 0) finalQty = Number(liveOrderResult.filled.qty);
          if (Number(liveOrderResult?.filled?.price) > 0) finalEntry = Number(liveOrderResult.filled.price);
          if (Number(liveOrderResult?.filled?.stopLoss) > 0) finalSl = Number(liveOrderResult.filled.stopLoss);
          if (Number(liveOrderResult?.filled?.t1) > 0) finalT1 = Number(liveOrderResult.filled.t1);
          if (Number(liveOrderResult?.filled?.t2) > 0) finalT2 = Number(liveOrderResult.filled.t2);
          _logEvent('live-entry', `LIVE ORDER PLACED ${sym} ${row.side} @ ${finalEntry} · ${leverage}x leverage · ${w95.walletDeployPct}% Wallet (₹${w95.deployedWalletINR} / ₹${Math.round(effectiveWalletINR)}) · qty ${finalQty}`);
        } catch (e) {
          _voidRollbackPaperTrade(paper, res, p.quotes);
          _stampLiveAttemptFailure(sym, e?.message || 'live order error', now);
          const errMsg = e?.message || 'error';
          _logEvent('live-skip', `LIVE ORDER exception on ${sym} (no untraded entry added): ${errMsg}`);
          out.skipped.push(`${sym}: live order error (${errMsg})`);
          continue;
        }
      }

      const finalRiskPerUnit = Math.max(finalEntry * 0.004, Math.abs(finalEntry - finalSl));
      const finalDeployedINR = Number(liveOrderResult?.filled?.walletDeployINR) > 0
        ? Number(liveOrderResult.filled.walletDeployINR)
        : w95.deployedWalletINR;
      const finalBuyingPowerINR = Number(liveOrderResult?.filled?.buyingPowerINR) > 0
        ? Number(liveOrderResult.filled.buyingPowerINR)
        : w95.buyingPowerINR;

      const rec = {
        paperId: res?.trade?.id ?? null,
        liveOrderId: liveOrderResult?.orderId ?? liveOrderResult?.filled?.orderId ?? null,
        livePositionId: liveOrderResult?.position?.exchangePositionId ?? liveOrderResult?.position?.id ?? null,
        executionMode: liveOrderResult?.ok ? 'LIVE' : 'PAPER',
        traded: true,
        fullControl: Boolean(liveOrderResult?.ok),
        openedInLiveMode: Boolean(wantLiveOrder),
        // v21.25.1: auto-engine entry — daily quota counts this row.
        openedBy: 'AUTO',
        autoTrade: true,
        symbol: sym, market, execMarket, ccy: isSimRow ? 'USDC' : (isUsd ? 'USDT' : 'INR'), fxUsed: isUsd ? fxRate : null,
        side: row.side,
        orderSide: row.side === 'LONG' ? 'buy' : 'sell',
        directionCertificate: buildDirectionCertificate({
          symbol: sym,
          market,
          side: row.side,
          entry: finalEntry,
          stopLoss: finalSl,
          t1: finalT1,
          t2: finalT2,
          requireTargets: true,
          directionVerified: row.directionVerified === true,
          source: 'mtf-auto-entry',
        }),
        score: row.superScore, tier: row.tier, mode: row.mode, holdMin: row.holdMin,
        entry: finalEntry, stopLoss: finalSl, initialStopLoss: finalSl, trailedStopLoss: finalSl, peakPrice: finalEntry,
        t1: finalT1, t2: finalT2, qty: finalQty, originalQty: finalQty,
        closeAtTp1: effectiveT1ClosePct >= 0.999,
        // Entry-armed exchange TP (TP1 when closeAtTp1 enabled, else TP2).
        lastExchangeTp: liveOrderResult?.ok ? ((effectiveT1ClosePct >= 0.999 && finalT1 > 0) ? finalT1 : finalT2) : null,
        // v21.24.0 STOP-INTEGRITY anchor (entry-arming armed yahi SL).
        lastExchangeSl: liveOrderResult?.ok ? finalSl : null,
        slSyncPending: false,
        tpSyncPending: false,
        leverage, walletINR: Math.round(effectiveWalletINR),
        walletDeployPct: w95.walletDeployPct,
        deployedWalletINR: finalDeployedINR,
        deployedWalletUSDT: w95.deployedWalletUSDT,
        buyingPowerINR: finalBuyingPowerINR,
        buyingPowerUSDT: w95.buyingPowerUSDT,
        feeBreakevenPrice: feeBreakevenFloor({ entry: finalEntry, side: row.side, market: execMarket }),
        deepMonitorStage: 'STAGE_0_INITIAL_GUARD',
        deepMonitorLabel: 'Stage 0 · Initial SL Guard',
        // v21.26.0 AI SUPER AGENT: every AUTO entry starts a dedicated
        // tick-driven lifecycle (ARMED → MONITORING → TP1_SECURED → IDLE).
        superAgentState: 'ARMED',
        superAgentIdleReason: null,
        superAgentTickCount: 0,
        superAgentLastTickAt: null,
        // v21.23.7 ENTRY-STAMP: vol class + TP1 partial pct — 15s deep tick
        // LIVE boardRow se refresh karta hai; 3s fast loop inhi se padhta hai.
        atrPct: entryAtrPct,
        volClass: entryVolClass,
        momentumState: entryMomentumState,
        directionVerified: row.directionVerified === true,
        directionVerdict: row.directionVerdict ?? null,
        t1ClosePct: effectiveT1ClosePct,
        entryOrderType,
        runnerEligible: row.runnerEligible === true,
        perpMatrix: row.perpIntel?.read?.matrix ?? null,
        tapeAligned: row.tapeFlow?.aligned ?? null,
        trendStatus: `📡 ${row.side === 'SHORT' ? 'BEARISH' : 'BULLISH'} LIVE WATCH (+0.00R)`,
        marginINR: +(finalQty * finalEntry * (isUsd ? fxRate : 1) / leverage).toFixed(2),
        marginUsdt: isUsd ? +(finalQty * finalEntry / leverage).toFixed(4) : null,
        riskINR: +(finalQty * finalRiskPerUnit * (isUsd ? fxRate : 1)).toFixed(2),
        riskUsdt: isUsd ? +(finalQty * finalRiskPerUnit).toFixed(4) : null,
        notional: +(finalQty * finalEntry * (isUsd ? fxRate : 1)).toFixed(2),   // INR budget ke liye
        notionalUsdt: isUsd ? +(finalQty * finalEntry).toFixed(4) : null,
        superSizing: superSizingPlan,
        openedAt: now, dayKey: dayKeyFor(execMarket),
        status: 'OPEN', closeReason: null, closedAt: null, pnl: null,
        drivers: row.drivers?.slice(0, 3) || [],
        // v21.29.0 [R2] audit labels — planned vs final live qty + the cap
        // that actually bound the size (risk-budget or notional-cap).
        riskSizing: {
          ...riskSizing,
          plannedQty: riskSizing.qty,
          finalQty: finalQty,
          labels: [
            ...(Array.isArray(riskSizing.labels) ? riskSizing.labels : []),
            `final qty ${finalQty}${isUsd ? ' USDT' : ''}`,
          ],
        },
      };
      const stx = _loadState();
      stx.book.push(rec);
      stx.dayCount += 1;
      stx.perSymbolLast[sym] = now;
      _persistState();
      // v21.26.0: board row snapshot available to the tick agent from second
      // zero (flip detection never waits for the next 15s/60s rebuild).
      _rememberBoardRow(sym, row, now);
      acquireDirectionLock({ symbol: sym, side: row.side, source: 'mtf-auto', now });
      // v21.33.0 [F-g]: trade ACTUALLY open hua — ab bar-time claim karo
      // (guard-block par claim nahi hua tha, isliye retry allowed rehta hai).
      if (dedupKey) claimEntryDedup(_entryDedupStore, dedupKey);
      openSymbols.add(sym);
      out.opened.push(rec);
      openedThisDesk += 1;
      _logEvent('entry', `OPEN ${sym} ${row.side} @ ${finalEntry} · SL ${sl} · T1 ${t1} · T2 ${t2} · qty ${finalQty} · ${w95.walletDeployPct}% Wallet (₹${w95.deployedWalletINR} @ ${leverage}x) — score ${row.superScore} (${row.tier})`, { mode: row.mode, blockers: [] });
      if (typeof p.notify === 'function') {
        try { await p.notify(`🚀 MTF AUTO entry (${rec.executionMode}): ${sym} ${row.side} @ ${finalEntry} | SL ${sl} | T1 ${t1} | T2 ${t2} | ${w95.walletDeployPct}% Wallet ₹${w95.deployedWalletINR} (${leverage}x) | score ${row.superScore} ${row.tier}`); } catch { /* non-fatal */ }
      }
    }
  }

  const stf = _loadState();
  // v21.56+ [DIAGNOSTICS]: persist candidate/considered counts so the UI can
  // distinguish "no candidate" from "candidates rejected at gates" — the
  // 12:30–12:47 entry drought was only visible via the 200-event ring.
  stf.lastTick = { at: now, opened: out.opened.length, closed: out.closed.length, skipped: out.skipped.slice(0, 4), candidates: out.candidates || 0, considered: out.considered || 0 };
  _persistState();
  return out;
  } finally {
    if (isRuntimeLock) _mtfAutoTickInFlight = false;
  }
}

/**
 * v21.22.0: Returns realtime Deep Monitor snapshots for all genuinely ACTIVE traded positions
 * (used by mtfAutoStatus, SIGNAL RECHECK — 15s LIVE WATCH, MTFDualBoardPanel, and Telegram Bot).
 * Strictly filters out any untraded fallback entries ("entry without traded").
 */
// ------------------------------------------------------------
// v21.28.0 [F9] DEEP-MONITOR HEARTBEAT + PROTECTION / LADDER TELEMETRY
// ------------------------------------------------------------
// Audit finding F9: the UI could show a "monitoring" trade while the 3s/15s
// decision lane was dead (no fresh decision), and a LIVE position's exchange
// stop could be missing/diverged without any visible badge. These helpers are
// pure/observational — they NEVER move a stop, open, close or size a trade.
export const DEEP_MONITOR_STALE_MS = 10_000;
const DEEP_MONITOR_HB_SOURCES_MAX = 8;
const DEEP_MONITOR_PROTECTION_TOL_PCT = 0.0005;

function _freshDeepMonitorHb() {
  return { lastDecisionAt: 0, decisions: 0, lastSource: null, lastCount: 0, sources: {} };
}
let _deepMonitorHb = _freshDeepMonitorHb();

/** Record that a REAL monitor lane (3s fast loop, 15s auto tick, or the
 *  per-trade super agent) evaluated the active book. Status/UI polling must
 *  never call this — otherwise a dead lane would keep looking fresh. */
export function _stampDeepMonitorHeartbeat({ source = 'unknown', now = Date.now(), count = 0 } = {}) {
  const at = Number(now) > 0 ? Number(now) : Date.now();
  const src = String(source || 'unknown').slice(0, 40);
  _deepMonitorHb.lastDecisionAt = at;
  _deepMonitorHb.decisions = (Number(_deepMonitorHb.decisions) || 0) + 1;
  _deepMonitorHb.lastSource = src;
  _deepMonitorHb.lastCount = Math.max(0, Number(count) || 0);
  const prev = _deepMonitorHb.sources[src];
  _deepMonitorHb.sources[src] = {
    count: (Number(prev?.count) || 0) + 1,
    lastAt: at,
    lastCount: _deepMonitorHb.lastCount,
  };
  const keys = Object.keys(_deepMonitorHb.sources);
  if (keys.length > DEEP_MONITOR_HB_SOURCES_MAX) {
    for (const k of keys) {
      if (k !== src) { delete _deepMonitorHb.sources[k]; break; }
    }
  }
  return _deepMonitorHeartbeat({ now: at });
}

/** Honest heartbeat snapshot. `stale:null` means "never stamped" (unknown),
 *  not "healthy". A lane is stale after DEEP_MONITOR_STALE_MS without a pass. */
export function _deepMonitorHeartbeat({ now = Date.now() } = {}) {
  const at = Number(now) > 0 ? Number(now) : Date.now();
  const last = Number(_deepMonitorHb.lastDecisionAt) || 0;
  const ageMs = last > 0 ? Math.max(0, at - last) : null;
  return {
    lastDecisionAt: last > 0 ? last : null,
    ageMs,
    staleAfterMs: DEEP_MONITOR_STALE_MS,
    stale: last > 0 ? ageMs > DEEP_MONITOR_STALE_MS : null,
    decisions: Number(_deepMonitorHb.decisions) || 0,
    lastSource: _deepMonitorHb.lastSource || null,
    lastCount: Number(_deepMonitorHb.lastCount) || 0,
    sources: Object.entries(_deepMonitorHb.sources).map(([source, v]) => ({
      source,
      count: Number(v?.count) || 0,
      lastAt: Number(v?.lastAt) || null,
      lastCount: Number(v?.lastCount) || 0,
      ageMs: Number(v?.lastAt) > 0 ? Math.max(0, at - Number(v.lastAt)) : null,
    })),
    checkedAt: at,
  };
}

/** Exchange-vs-book stop protection badge for one active trade.
 *  PAPER         — paper mirror owns the SL (no exchange native stop)
 *  BROKER        — India broker venue (not verifiable through CoinDCX)
 *  PROTECTED     — LIVE CoinDCX SL verified at the exchange and matching book
 *  SYNC_PENDING  — a push/retry is in flight (never claim protection yet)
 *  UNVERIFIED    — LIVE but no exchange SL read-back on record
 *  DIVERGED      — exchange SL differs from the book SL (drift detected) */
export function _deepMonitorProtection(b = {}, mon = {}) {
  const mode = String(b.executionMode || 'PAPER').toUpperCase();
  const isIndia = String(b.market || '').toUpperCase() === 'INDIA'
    || String(b.execMarket || '').toUpperCase() === 'INDIA';
  const bookSl = Number(mon.trailedStopLoss ?? mon.stopLoss ?? b.trailedStopLoss ?? b.stopLoss) || 0;
  const exchangeSl = Number(b.lastExchangeSl) || 0;
  const pending = b.slSyncPending === true;
  const base = {
    executionMode: mode,
    bookSl: bookSl || null,
    exchangeSl: exchangeSl || null,
    slSyncPending: pending,
    lastError: b.slLastSyncError || null,
    diffPct: bookSl > 0 && exchangeSl > 0
      ? +((Math.abs(bookSl - exchangeSl) / exchangeSl) * 100).toFixed(3)
      : null,
  };
  if (mode !== 'LIVE') {
    return { ...base, state: 'PAPER', label: '🧪 PAPER SL', tone: 'info', venue: 'paper', reason: 'paper mirror manages SL/TP' };
  }
  if (isIndia) {
    return { ...base, state: 'BROKER', label: '🏦 BROKER SL', tone: 'info', venue: 'broker', reason: 'India broker-side protection — not verifiable through CoinDCX' };
  }
  if (pending) {
    return { ...base, state: 'SYNC_PENDING', label: '⏳ SL SYNC PENDING', tone: 'warn', venue: 'coindcx', reason: b.slLastSyncError || 'exchange SL push/retry in flight' };
  }
  if (!(exchangeSl > 0)) {
    return { ...base, state: 'UNVERIFIED', label: '❓ SL UNVERIFIED', tone: 'danger', venue: 'coindcx', reason: 'no exchange SL read-back on record' };
  }
  if (bookSl > 0 && Math.abs(bookSl - exchangeSl) / exchangeSl >= DEEP_MONITOR_PROTECTION_TOL_PCT) {
    return { ...base, state: 'DIVERGED', label: '⚠️ SL DIVERGED', tone: 'danger', venue: 'coindcx', reason: `book SL ${bookSl} ≠ exchange SL ${exchangeSl}` };
  }
  return { ...base, state: 'PROTECTED', label: '🛡️ PROTECTED', tone: 'ok', venue: 'coindcx', reason: 'exchange SL verified and matching book' };
}

/** Visual exit-ladder rung tracker. Pre-TP1 the initial SL is the only stop;
 *  after TP1 the stop moves to fee-BE(+buffer); at >=80% to TP2 it moves to
 *  TP1; TP2 touch is the full-close rung. V3 close-confirmation appears as a
 *  WAITING rung instead of pretending TP1 is locked. */
export function _ladderTracker(_b = {}, mon = {}) {
  const tp1Touched = Boolean(mon.tp1Hit ?? _b.t1Hit);
  const tp1Ladder = Boolean(mon.tp1LadderActive);
  const tp2Approach = Boolean(mon.tp2Approach);
  const tp2Hit = Boolean(mon.tp2Hit);
  const v3Enforce = mon.exitPolicyV3?.applied === true;
  const awaitingClose = v3Enforce && tp1Touched && !tp1Ladder;
  const initialSl = Number(mon.initialStopLoss ?? mon.previousStopLoss ?? _b.initialStopLoss ?? _b.stopLoss) || null;
  const t1 = Number(mon.t1 ?? _b.t1) || null;
  const t2 = Number(mon.t2 ?? _b.t2) || null;
  const liveSl = Number(mon.trailedStopLoss ?? _b.trailedStopLoss ?? _b.stopLoss) || null;
  const pre = mon.preTp1Trail || null;
  const preAvailable = pre?.available === true;
  const preArmed = pre?.armed === true;
  const preApplied = pre?.applied === true;

  let rung = 'INITIAL_SL';
  if (tp2Hit) rung = 'TP2_EXIT';
  else if (tp2Approach && tp1Ladder) rung = 'TP1_LOCK';
  else if (tp1Ladder) rung = 'FEE_BE';
  else if (awaitingClose) rung = 'TP1_CONFIRM';
  else if (preArmed) rung = 'PRE_TP1_TRAIL';

  const steps = [
    {
      key: 'INITIAL_SL', label: 'Initial SL', price: initialSl,
      state: rung === 'INITIAL_SL' ? 'ACTIVE' : 'DONE',
    },
    {
      key: 'FEE_BE', label: v3Enforce ? 'TP1 → fee-BE+buffer' : 'TP1 → fee-BE',
      price: t1, stop: tp1Ladder ? liveSl : null,
      state: tp1Ladder ? (rung === 'FEE_BE' ? 'ACTIVE' : 'DONE') : (awaitingClose ? 'WAITING' : 'PENDING'),
    },
    {
      key: 'TP1_LOCK', label: 'TP2 ≥80% → SL at TP1',
      price: t2, stop: tp2Approach && tp1Ladder ? t1 : null,
      state: tp2Approach && tp1Ladder ? (rung === 'TP1_LOCK' ? 'ACTIVE' : 'DONE') : 'PENDING',
    },
    {
      key: 'TP2_EXIT', label: 'TP2 → full close',
      price: t2,
      state: tp2Hit ? 'ACTIVE' : 'PENDING',
    },
  ];
  if (preAvailable) {
    steps.splice(1, 0, {
      key: 'PRE_TP1_TRAIL',
      label: pre?.volClass ? `Pre-TP1 no-loss trail (${pre.volClass})` : 'Pre-TP1 no-loss trail',
      price: pre?.proposedSl ?? pre?.wouldApplySl ?? liveSl,
      stop: pre?.proposedSl ?? pre?.wouldApplySl ?? liveSl,
      state: preApplied ? 'ACTIVE' : (preArmed ? 'WAITING' : 'PENDING'),
    });
  }
  if (awaitingClose) {
    steps.splice(1, 0, {
      key: 'TP1_CONFIRM', label: 'TP1 close-confirm', price: t1,
      state: 'WAITING',
    });
  }
  const progressPct = tp2Hit
    ? 100
    : Math.max(0, Math.min(100, Number(mon.tp2ProgressPct) || 0));
  return {
    rung,
    progressPct: +progressPct.toFixed(1),
    activeStep: rung,
    awaitingTp1Confirm: awaitingClose,
    steps,
    note: awaitingClose
      ? 'V3 enforce: wick TP1 cannot move the stop until a closed bar confirms'
      : preApplied
        ? 'Pre-TP1 no-loss trail: fee-breakeven + volatility buffer locked; ratchet-only'
        : preArmed
          ? 'Pre-TP1 no-loss trail armed — waiting for a valid ratchet level'
          : null,
  };
}

/** Read-only "what will the monitor do next" preview. Direction is never
 *  changed here — this is pure UI/audit text derived from the same decision. */
export function _nextActionPreview(_b = {}, mon = {}, protection = null) {
  const px = (v) => (Number(v) > 0 ? Number(v) : null);
  if (mon.directionBlocked) {
    return {
      code: 'DIRECTION_BLOCKED', label: '⛔ DIRECTION BLOCKED', urgency: 'critical',
      detail: mon.directionCertificate?.reasons?.[0] || 'direction certificate blocked — no trail / no exit',
    };
  }
  if (mon.tp2Hit) {
    return { code: 'TP2_EXIT', label: '🏆 TP2 HIT → FULL CLOSE', urgency: 'critical', detail: `Close entire position at ${px(mon.t2) ?? 'TP2'}` };
  }
  if (mon.shouldClose) {
    return { code: 'PROTECTIVE_EXIT', label: '🛡️ PROTECTIVE EXIT', urgency: 'critical', detail: mon.exitReason || 'deep-monitor protective exit armed' };
  }
  if (mon.tp1Hit && !mon.tp1LadderActive && mon.exitPolicyV3?.applied === true) {
    return { code: 'AWAIT_TP1_CLOSE', label: '⏳ TP1 TOUCHED — AWAIT CLOSED BAR', urgency: 'warn', detail: `Wick TP1 at ${px(mon.t1) ?? '—'}: stop stays at initial SL until a closed bar confirms` };
  }
  if (mon.tp1LadderActive && mon.tp2Approach) {
    return { code: 'SL_AT_TP1', label: `🔒 NEXT: SL → TP1 ${px(mon.t1) ?? '—'}`, urgency: 'ok', detail: 'TP2 approach ≥80% — runner stop locks at TP1' };
  }
  if (mon.tp1LadderActive) {
    return {
      code: 'SL_AT_FEE_BE', label: `🔒 NEXT: SL → ${protection?.state === 'PROTECTED' ? 'exchange ' : ''}${px(mon.trailedStopLoss) ?? 'fee-BE'}`,
      urgency: protection && protection.state !== 'PROTECTED' && protection.venue === 'coindcx' ? 'warn' : 'ok',
      detail: `TP1 secured — stop at fee-BE${mon.exitPolicyV3?.applied ? '+buffer' : ''} · runner → TP2 ${px(mon.t2) ?? '—'}`,
    };
  }
  const pre = mon.preTp1Trail;
  if (pre?.available && pre.armed) {
    const sl = px(pre.proposedSl ?? pre.wouldApplySl ?? mon.trailedStopLoss);
    const shadow = pre.mode === 'shadow';
    return {
      code: shadow
        ? 'PRE_TP1_TRAIL_SHADOW'
        : (pre.applied ? 'PRE_TP1_TRAIL_LOCKED' : 'PRE_TP1_TRAIL_ARMED'),
      label: shadow
        ? `👁️ PRE-TP1 TRAIL SHADOW · would lock ${sl ?? '—'}`
        : `🔒 PRE-TP1 NO-LOSS SL ${sl ?? '—'}`,
      urgency: shadow ? 'neutral' : (pre.applied ? 'ok' : 'neutral'),
      detail: `${String(pre.mode).toUpperCase()} · arm ${pre.armR}R · fee ${px(pre.feeFloor) ?? '—'} + ${pre.bufferR}R buffer · vol ${pre.volClass} · trend ${pre.trendAdverse ? 'adverse → tightened' : 'with trade'} · ratchet-only`,
    };
  }
  const dist = Number(mon.distToTp1Pct);
  const preHint = pre?.available
    ? (pre.reason === 'fee_not_covered'
      ? `Pre-TP1 trail waiting for fee-breakeven ${px(pre.feeFloor) ?? '—'}`
      : `Pre-TP1 trail arms at ${pre.armR}R`)
    : null;
  return {
    code: 'HOLD_INITIAL_SL',
    label: `🛡️ HOLD · INITIAL SL ${px(mon.initialStopLoss) ?? '—'}`,
    urgency: protection && ['UNVERIFIED', 'DIVERGED', 'SYNC_PENDING'].includes(protection.state) ? 'warn' : 'neutral',
    detail: Number.isFinite(dist)
      ? `${preHint ? `${preHint} · ` : ''}TP1 ${px(mon.t1) ?? '—'} (${Math.abs(dist)}% ${dist >= 0 ? 'away' : 'beyond'})`
      : (preHint || 'No stop move before TP1 (target unavailable)'),
  };
}

export function getActiveAutoTradesDeepMonitor(liveQuotes = {}, opts = {}) {
  const cfg = loadMtfAutoConfig();
  const hbNow = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const open = _openLinked().filter(b => isGenuinelyTradedEntry(b, cfg));
  const allowTpExtension = opts.allowTpExtension !== false;
  let bookUpdated = false;
  const rows = open.map((b) => {
    const entryPx = Number(b.entry) || 0;
    const quoteRaw = liveQuotes?.[`${b.execMarket || b.market}|${b.symbol}`] ?? liveQuotes?.[b.symbol];
    const quotePx = typeof quoteRaw === 'object' ? Number(quoteRaw?.price ?? quoteRaw?.ltp) : Number(quoteRaw);
    const hasFreshQuote = quotePx > 0 && (!(entryPx > 0) || (quotePx / entryPx >= 0.35 && quotePx / entryPx <= 2.85));
    const qRaw = quoteRaw ?? b.ltp ?? b.entry;
    const rawLtp = typeof qRaw === 'object' ? Number(qRaw?.price ?? qRaw?.ltp ?? b.entry) : Number(qRaw || b.entry);
    const ltp = (rawLtp > 0 && (!(entryPx > 0) || (rawLtp / entryPx >= 0.35 && rawLtp / entryPx <= 2.85)))
      ? rawLtp
      : (Number(b.ltp) > 0 ? Number(b.ltp) : entryPx);
    // [FAST-LOOP FLIP VISIBILITY] 3s status loop ko latest known board row do —
    // warna woh reversal-aware trendStatus ko price-only "LIVE WATCH" se
    // overwrite kar deta hai (flip hua tha, UI par normal pullback dikhta tha).
    const hbCandles = closedCandlesFor(b.symbol, b.execMarket || b.market, { now: hbNow, tf: _triggerTfForMode(b.mode) });
    const _hbBoardRow = _snapshotRowFor(b.symbol, hbNow);
    const _pbClsHb = classifyPullbackVsReversal({ side: b.side, boardRow: _hbBoardRow, minPakkaScore: Number(cfg.pullbackReversalMinScore) || 65 });
    const mon = evaluateActiveTradeDeepMonitor(b, {
      ltp,
      boardRow: _hbBoardRow,
      closedCandles: hbCandles,
      pullbackVerdict: _pbClsHb.verdict,
      pullbackConfirmed: _pbClsHb.confirmed === true,
      // A fallback/stale book LTP may keep SL telemetry alive, but it must
      // NEVER move TP2 - only a real, sanity-checked quote can extend.
      allowTpExtension: allowTpExtension && hasFreshQuote,
      // A stale book quote must never ratchet a stop. Pre-TP1 trail is still
      // reported (shadow telemetry) but cannot move the carried SL.
      allowSlMove: hasFreshQuote,
      proExitPolicy: cfg.proExitPolicy !== false,
      feeAwareReversalExit: cfg.feeAwareReversalExit !== false,
      closeAtTp1: b.closeAtTp1 != null ? b.closeAtTp1 === true : cfg.closeAtTp1 !== false,
      now: hbNow,
    });
    stampTp1ConfirmHold(b, mon, { now: hbNow, closedCandles: hbCandles });
    // v21.22.0 ULTRA-FAST REALTIME SL RATCHET PERSISTENCE:
    // Persist peakPrice and ratcheted trailedStopLoss directly onto `_state.book`
    // so SL never regresses backward on pullbacks between background ticks.
    if (ltp > 0) {
      b.ltp = ltp;
      if (mon.peakPrice > 0 && mon.peakPrice !== b.peakPrice) {
        b.peakPrice = mon.peakPrice;
        bookUpdated = true;
      }
      if (mon.slTrailed && mon.trailedStopLoss > 0) {
        b.trailedStopLoss = mon.trailedStopLoss;
        b.stopLoss = mon.trailedStopLoss;
        b.lastSlTrailAt = hbNow;
        bookUpdated = true;
      }
      if (mon.tp1Hit && !b.t1Hit) {
        b.t1Hit = true;
        bookUpdated = true;
      }
      // v21.24.0 ROLLING TP2 (3s status loop): persist so the next tick starts from the new target.
      if (mon.t2Extended && mon.t2 > 0) {
        b.t2 = mon.t2;
        b.t2Extensions = mon.t2Extensions;
        b.lastTpExtendAt = hbNow;
        // LIVE exchange TP must be re-armed. Keep this pending until the 3s/15s
        // loop gets an explicit {ok:true} from the exchange — a failed call must
        // not leave the native TP stranded at the old target. INDIA rows have no
        // CoinDCX native TP, so they never enter the retry path.
        if (b.executionMode === 'LIVE' && !(b.market === 'INDIA' || b.execMarket === 'INDIA')) b.tpSyncPending = true;
        bookUpdated = true;
      }
      b.smartTrail = mon.smartTrail || null;
      // [PRE-TP1 AUDIT] Preserve the last pre-TP1 shadow snapshot (see above).
      if (mon.preTp1Trail) b.preTp1Trail = mon.preTp1Trail;
      if (mon.smartSlTrail) {
        b.smartSlTrail = mon.smartSlTrail;
        if (mon.smartSlTrail.applied || mon.smartSlTrail.stateChanged) bookUpdated = true;
      }
      b.currentR = mon.currentR;
      b.peakR = mon.peakR;
      b.deepMonitorStage = mon.stageCode;
      b.deepMonitorLabel = mon.stageLabel;
      b.trendStatus = mon.trendStatus;
    }
    const deployPct = b.walletDeployPct || (cfg.walletDeployPct ?? 100);
    const protection = _deepMonitorProtection(b, mon);
    const ladder = _ladderTracker(b, mon);
    const nextAction = _nextActionPreview(b, mon, protection);
    const flipConfirmedHb = (pullbackReversalGateMode() === 'enforce') ? _pbClsHb.confirmed : Boolean(mon.reversalDetected);
    return {
      ...mon,
      flipConfirmed: flipConfirmedHb,
      // v21.28.0 [F9]: per-row decision stamp + protection/ladder/next action.
      decisionAt: hbNow,
      protection,
      ladder,
      nextAction,
      originalQty: Number(b.originalQty) > 0 ? Number(b.originalQty) : (Number(b.qty) > 0 ? Number(b.qty) : null),
      qtyAfterTp1: b.qtyAfterTp1 != null && Number.isFinite(Number(b.qtyAfterTp1)) ? Number(b.qtyAfterTp1) : null,
      t1PartialBooked: b.t1PartialBooked === true,
      paperId: b.paperId,
      liveOrderId: b.liveOrderId,
      livePositionId: b.livePositionId ?? null,
      traded: true,
      fullControl: Boolean(b.fullControl || b.executionMode === 'LIVE' || b.livePositionId),
      executionMode: b.executionMode || 'PAPER',
      leverage: b.leverage || 10,
      walletINR: b.walletINR || 10000,
      walletDeployPct: deployPct,
      deployedWalletINR: b.deployedWalletINR || Math.round((b.walletINR || 10000) * (deployPct / 100)),
      buyingPowerINR: b.buyingPowerINR || Math.round((b.walletINR || 10000) * (deployPct / 100) * (b.leverage || 10)),
      score: b.score,
      tier: b.tier,
      mode: b.mode,
      holdMin: b.holdMin,
      openedAt: b.openedAt,
      // Rolling-TP sync state: routes' 3s loop retries the exchange update
      // until this clears (never trusts a failed call).
      closeAtTp1: mon.closeAtTp1 === true,
      tpSyncPending: b.tpSyncPending === true,
      lastExchangeTp: b.lastExchangeTp ?? null,
      // v21.24.0 STOP-INTEGRITY: boot/restart ke baad bhi routes ka 3s loop
      // book-vs-exchange SL divergence detect kar sake — `lastExchangeSl`
      // missing ho to `initialStopLoss` hi exchange anchor maana jata hai.
      slSyncPending: b.slSyncPending === true,
      lastExchangeSl: b.lastExchangeSl ?? null,
      initialStopLoss: b.initialStopLoss ?? b.stopLoss ?? null,
    };
  });
  if (bookUpdated) _persistState();
  if (opts.stampHeartbeat === true) {
    _stampDeepMonitorHeartbeat({
      source: opts.source || 'deep-monitor',
      now: hbNow,
      count: rows.length,
    });
  }
  const protectionCounts = rows.reduce((acc, r) => {
    const st = r?.protection?.state || 'UNKNOWN';
    acc[st] = (Number(acc[st]) || 0) + 1;
    return acc;
  }, {});
  return {
    activeCount: rows.length,
    trailingActiveCount: rows.filter(r => r.slTrailed || r.stageCode !== 'STAGE_0_INITIAL_GUARD').length,
    preTp1TrailArmedCount: rows.filter(r => r.preTp1Trail?.armed === true).length,
    tp1LockedCount: rows.filter(r => r.tp1Hit).length,
    reversalAlertCount: rows.filter(r => r.reversalDetected).length,
    directionBlockedCount: rows.filter(r => r.directionBlocked === true || r.directionCertificate?.ok === false).length,
    directionIntegrity: summarizeBoardDirectionIntegrity(rows),
    protectionCounts,
    guards: mtfAutoGuardTelemetry(cfg),
    heartbeat: _deepMonitorHeartbeat({ now: hbNow }),
    trades: rows,
    checkedAt: hbNow,
  };
}

// ---------------- status / views ----------------
/**
 * P1 #6 — Rolling per-symbol expectancy auto-throttle (pure).
 * Blocks repeat bleeders once they have >= minN closed trades inside the
 * trailing `window` with net < 0 and profitFactor < minPf.
 */
export function evaluateSymbolExpectancyThrottle(symbol, bookRows = [], cfg = {}) {
  const sym = String(symbol || '').toUpperCase();
  const windowN = Math.max(3, Math.floor(Number(cfg?.symbolThrottleWindow) || 8));
  const minN = Math.max(3, Math.floor(Number(cfg?.symbolThrottleMinN) || 5));
  const minPf = Number.isFinite(Number(cfg?.symbolThrottleMinPf)) ? Number(cfg.symbolThrottleMinPf) : 0.7;
  const rows = (Array.isArray(bookRows) ? bookRows : [])
    .filter(b => String(b?.status || '').toUpperCase() === 'CLOSED'
      && String(b?.symbol || '').toUpperCase() === sym
      && b?.closeReason !== 'PURGED_UNTRADED_ENTRY'
      && Number.isFinite(Number(b?.pnl)))
    .sort((a, b) => (Number(a.closedAt) || 0) - (Number(b.closedAt) || 0))
    .slice(-windowN);
  if (rows.length < minN) return { throttled: false, symbol: sym, n: rows.length, profitFactor: null, netPnl: null, reason: null };
  let gp = 0, gl = 0;
  for (const r of rows) {
    const v = Number(r.pnl) || 0;
    if (v > 0) gp += v;
    else if (v < 0) gl += Math.abs(v);
  }
  const netPnl = +(gp - gl).toFixed(4);
  const pf = gl > 0 ? +(gp / gl).toFixed(2) : (gp > 0 ? 99 : 0);
  const throttled = netPnl < 0 && pf < minPf;
  return {
    throttled,
    symbol: sym,
    n: rows.length,
    profitFactor: pf,
    netPnl,
    reason: throttled ? `symbol auto-throttle: ${sym} PF ${pf} < ${minPf} (net ${netPnl} over ${rows.length} trades)` : null,
  };
}

/**
 * P2 #10 — Closed-loop CoinDCX Net Edge, Fee Drag & Shadow-Gate Scorecard (pure-read).
 * Combines closed MTF book rows, shadowStats, and (when provided) closed crypto
 * paper-trades to expose gross vs fees vs net P&L, tier/side splits, worst/best
 * coins, throttled symbols, and per-gate shadow would-block rates.
 */
export function getCoinDcxNetScorecard({ cfg = loadMtfAutoConfig(), closedPaperTrades = null } = {}) {
  const st = _loadState();
  const closedBook = (Array.isArray(st.book) ? st.book : [])
    .filter(b => String(b?.status || '').toUpperCase() === 'CLOSED' && b?.closeReason !== 'PURGED_UNTRADED_ENTRY');
  const fxRate = Number(cfg?.inrPerUsdt) > 0 ? Number(cfg.inrPerUsdt) : 106;
  const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
  const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0);

  const cryptoPaper = Array.isArray(closedPaperTrades)
    ? closedPaperTrades.filter(t => String(t?.status || '').toUpperCase() === 'CLOSED'
      && (String(t?.market || '').toUpperCase() === 'FUTURES' || String(t?.market || '').toUpperCase() === 'CRYPTO'))
    : [];
  let grossUsdt = 0, costsUsdt = 0, netUsdt = 0, greenGrossRedNet = 0;
  let costRSum = 0, costRCount = 0;
  for (const t of cryptoPaper) {
    const g = Number(t?.grossPnl) || 0;
    const c = Number(t?.costs) || 0;
    const n = t?.netPnl != null ? Number(t.netPnl) : (g - c);
    grossUsdt += g; costsUsdt += c; netUsdt += n;
    if (g > 0 && n <= 0) greenGrossRedNet += 1;
    const risk = Math.abs((Number(t?.entry) || 0) - (Number(t?.initialStopLoss ?? t?.stopLoss) || Number(t?.entry) || 0)) * (Number(t?.qty) || 0);
    if (risk > 0 && c > 0) {
      const cr = c / risk;
      if (cr < 10) { costRSum += cr; costRCount += 1; }
    }
  }

  const groupStats = (arr, keyFn) => {
    const m = {};
    for (const b of arr) {
      const k = keyFn(b) || 'UNKNOWN';
      const cur = m[k] || { key: k, n: 0, w: 0, l: 0, gp: 0, gl: 0, pnlUsdt: 0 };
      const v = Number(b?.pnl) || 0;
      cur.n += 1;
      cur.pnlUsdt = r4(cur.pnlUsdt + v);
      if (v > 0.0001) { cur.w += 1; cur.gp += v; }
      else if (v < -0.0001) { cur.l += 1; cur.gl += Math.abs(v); }
      m[k] = cur;
    }
    return Object.values(m).map(x => ({
      key: x.key, n: x.n, w: x.w, l: x.l,
      winRatePct: x.n > 0 ? r2((x.w / x.n) * 100) : 0,
      profitFactor: x.gl > 0 ? r2(x.gp / x.gl) : (x.gp > 0 ? 99 : 0),
      pnlUsdt: x.pnlUsdt,
    }));
  };

  let bookGp = 0, bookGl = 0, bookWins = 0, bookLosses = 0;
  for (const b of closedBook) {
    const v = Number(b?.pnl) || 0;
    if (v > 0.0001) { bookWins += 1; bookGp += v; }
    else if (v < -0.0001) { bookLosses += 1; bookGl += Math.abs(v); }
  }
  const bySymbol = groupStats(closedBook, b => String(b?.symbol || '').toUpperCase());
  const bySymbolWorst = [...bySymbol].sort((a, b) => a.pnlUsdt - b.pnlUsdt).slice(0, 5);
  const bySymbolBest = [...bySymbol].sort((a, b) => b.pnlUsdt - a.pnlUsdt).slice(0, 5);
  const throttledSymbols = bySymbol
    .map(s => evaluateSymbolExpectancyThrottle(s.key, closedBook, cfg))
    .filter(x => x.throttled);

  const rawShadow = st.shadowStats && typeof st.shadowStats === 'object' ? st.shadowStats : {};
  const shadowGates = Object.entries(rawShadow)
    .filter(([, v]) => v && typeof v === 'object' && 'decisions' in v)
    .map(([filter, v]) => {
      const decisions = Number(v.decisions) || 0;
      const wouldBlock = Number(v.wouldBlock) || 0;
      return {
        filter,
        decisions,
        wouldBlock,
        blockRatePct: decisions > 0 ? r2((wouldBlock / decisions) * 100) : 0,
      };
    })
    .sort((a, b) => b.decisions - a.decisions);

  return {
    fxRate,
    bookTrades: closedBook.length,
    bookWins,
    bookLosses,
    bookWinRatePct: closedBook.length > 0 ? r2((bookWins / closedBook.length) * 100) : 0,
    bookProfitFactor: bookGl > 0 ? r2(bookGp / bookGl) : (bookGp > 0 ? 99 : 0),
    bookPnlUsdt: r4(bookGp - bookGl),
    paperFees: cryptoPaper.length > 0 ? {
      trades: cryptoPaper.length,
      grossUsdt: r2(grossUsdt),
      costsUsdt: r2(costsUsdt),
      netUsdt: r2(netUsdt),
      netInr: r2(netUsdt * fxRate),
      greenGrossRedNet,
      avgCostR: costRCount > 0 ? Math.round((costRSum / costRCount) * 1000) / 1000 : null,
    } : null,
    byTier: groupStats(closedBook, b => String(b?.tier || 'UNKNOWN').toUpperCase()),
    bySide: groupStats(closedBook, b => String(b?.side || 'UNKNOWN').toUpperCase()),
    bySymbolWorst,
    bySymbolBest,
    throttledSymbols,
    shadowGates,
    upgrades: {
      btcRegime: true,
      perpIntel: true,
      tapeFlow: true,
      depthGuard: true,
      maxEntryCostR: Number(cfg?.maxEntryCostR) || 0,
      usOpenBlackout: cfg?.eventSessionUsOpenBlackout === true,
      symbolAutoThrottle: cfg?.symbolAutoThrottle === true,
      adaptiveTp1Runner: cfg?.adaptiveTp1Runner === true,
      pullbackLimitEntries: cfg?.pullbackLimitEntries === true,
    },
  };
}

export function mtfAutoStatus(liveQuotes = {}, opts = {}) {
  const cfg = loadMtfAutoConfig();
  const st = _loadState();
  const open = _openLinked();
  const w95 = computeWallet95Deployment({ walletINR: cfg.walletAmountINR, deployPct: cfg.walletDeployPct ?? 100, cfg });
  // v21.24.0 PHASE 0 WALLET HONESTY: entry path actual live wallet
  // (liveCtx.walletEquityINR) se size karta hai — status bhi wahi wallet use
  // kare, warna ₹10,000 configured par ₹100 risk dikhta tha jabki real wallet
  // ~₹1,385 thi (actual risk budget ₹13.85). Caller wallet na de to
  // configured value hi fallback hai (paper/offline status).
  const paperWalletSnap = getVirtualPaperWalletSnapshot(cfg, st);
  const effectiveWalletINR = (cfg.executionMode !== 'live' && paperWalletSnap.customConfigured)
    ? paperWalletSnap.configuredINR
    : (Number(opts?.walletINR) > 0
        ? Number(opts.walletINR)
        : (Number(cfg.walletAmountINR) > 0 ? Number(cfg.walletAmountINR) : 10000));
  // v21.24.0 PHASE 0 — effective caps (configured values status me as-is
  // rehte hain for backward compatibility; UI/audit effective values padhte hain).
  const riskCaps = computeEffectiveRiskCaps(cfg, effectiveWalletINR);
  const effective95 = computeWallet95Deployment({
    walletINR: effectiveWalletINR,
    leverage: riskCaps.effectiveLeverage,
    deployPct: riskCaps.effectiveWalletDeployPct,
    cfg,
  });
  // Extension needs a real quote snapshot. Calls without quotes (toggle,
  // preview, session-lock checks) must not move a live target off stale LTP.
  const deepMonitor = getActiveAutoTradesDeepMonitor(liveQuotes, {
    allowTpExtension: Boolean(liveQuotes && Object.keys(liveQuotes).length),
  });
  // v21.25.1 [QUOTA HONESTY]: status ka displayed count wahi rows count kare
  // jo tick ka quota gate karta hai — manual PAPER test rows isme nahi aate.
  const _quotaLiveSession = String(cfg.executionMode || '').toLowerCase() === 'live';
  const _quotaDayKeyNow = new Date();
  const dayQuotaCount = st.book
    .filter(b => isSessionQuotaEntry(b, _quotaLiveSession))
    .filter(b => b.dayKey === dayKeyFor(b.market, _quotaDayKeyNow))
    .length;
  // v21.29.0 [R2] — live-arm blockers + loss-streak pause are part of the
  // status contract so the UI never has to guess why LIVE is not entering.
  const riskArmState = mtfAutoRiskArmState(cfg);
  // v21.55.0: UI ko dono lanes ki daily-cap state dikhana hai — wallet amount
  // set + profit-book + loss cap alag-alag (paper virtual wallet vs live).
  const dailyCapsPaper = evaluateDailyCaps(cfg, { liveOnly: false });
  const dailyCapsLive = evaluateDailyCaps(cfg, { liveOnly: true });
  return {
    ok: true,
    // Persistence provenance — 'false' means config/state came from defaults
    // (or the local disk), NOT from a durable restore.
    bootedAt: _bootedAt,
    restoredFromDurable: _restoredFromDurable,
    restoredConfigFromDurable: _restoredConfigFromDurable,
    restoredStateFromDurable: _restoredStateFromDurable,
    configSavedAt: _cfgSavedAt,
    stateSavedAt: st.updatedAt,
    enabled: cfg.enabled,
    liveEntryPaused: cfg.liveEntryPaused === true,
    dailyProfitBookINR: cfg.dailyProfitBookINR,
    dailyLossCapINR: cfg.dailyLossCapINR,
    paperDailyProfitBookINR: cfg.paperDailyProfitBookINR,
    paperDailyLossCapINR: cfg.paperDailyLossCapINR,
    liveDailyProfitBookINR: cfg.liveDailyProfitBookINR,
    liveDailyLossCapINR: cfg.liveDailyLossCapINR,
    entryPauseReason: cfg.liveEntryPaused === true
      ? 'Phase 0 safety: naye LIVE/UC-flip entries paused; existing positions ka deep monitor + SL management chalu hai'
      : null,
    mode: cfg.mode,
    holdMin: cfg.holdMin,
    minScore: cfg.minScore,
    riskPerTradeINR: cfg.riskPerTradeINR,
    riskCaps,
    dailyCaps: { paper: dailyCapsPaper, live: dailyCapsLive },
    dailyCapsPaper,
    dailyCapsLive,
    effectiveWalletDeployPct: riskCaps.effectiveWalletDeployPct,
    effectiveWallet95Deployment: effective95,
    maxPositionsINR: cfg.maxPositionsINR,
    maxNotionalPerTradeINR: cfg.maxNotionalPerTradeINR,
    maxTradesPerDay: cfg.maxTradesPerDay,
    quotaUnlimited: Number(cfg.maxTradesPerDay) === 0,
    // v21.35.6: universal multi-trade mode — UI shows whether every passing
    // signal gets its own trade (vs the legacy 1-trade/session lock).
    multiTradeMode: cfg.multiTradeMode === true,
    maxConcurrentTrades: Math.max(1, Number(cfg.maxConcurrentTrades) || 3),
    universalLiveFloor: Number(cfg.universalLiveFloor) || 80,
    // P2.1 [LIVE-MIN-ACTION-FLOOR]: the effective floor the live commit branch
    // actually enforces. In live mode it is max(stored, 65); paper keeps the
    // stored value. Exposed so the UI/log shows whether a sub-65 stored floor
    // is being clamped for live orders.
    liveMinActionFloor: LIVE_MIN_ACTION_FLOOR,
    effectiveLiveFloor: (cfg.executionMode === 'live')
      ? effectiveLiveFloor(cfg, true)
      : (Number(cfg.universalLiveFloor) || 80),
    liveFloorClamped: (cfg.executionMode === 'live')
      ? (Number(cfg.universalLiveFloor) || 80) < LIVE_MIN_ACTION_FLOOR
      : false,
    universalTradeAll: cfg.universalTradeAll === true,
    // v21.36.9 [METALS-ONLY XAU/XAG]: operator lane visibility. When ON the
    // engine can only trade XAU/XAG, uses these per-symbol leverages and the
    // exact PAKKA+triggerFired+superScore gate.
    metalsOnly: cfg.metalsOnly === true,
    metals: {
      only: cfg.metalsOnly === true,
      symbols: [...METALS_ONLY_SYMBOLS],
      leverage: {
        XAU: metalsLeverageFor(cfg, 'XAU'),
        XAG: metalsLeverageFor(cfg, 'XAG'),
      },
      maxConcurrent: clampN(cfg.metalsMaxConcurrent, 1, 4, 2),
      walletDeployPct: clampN(cfg.metalsWalletDeployPct, 10, 100, 45),
      entryGate: `PAKKA direction + triggerFired + superScore ≥ ${Math.max(65, Number(cfg.minScore) || 80)}`,
    },
    // v21.46.x: core-4 per-symbol leverage the engine actually uses in
    // EVERY session (live + paper) — null = wallet-tier leverage fallback.
    symbolLeverage: {
      BTC: symbolLeverageFor(cfg, 'BTC'),
      ETH: symbolLeverageFor(cfg, 'ETH'),
      XAU: symbolLeverageFor(cfg, 'XAU'),
      XAG: symbolLeverageFor(cfg, 'XAG'),
    },
    proExitPolicy: cfg.proExitPolicy !== false,
    closeAtTp1: cfg.closeAtTp1 !== false,
    paperWalletLeverageSizing: cfg.paperWalletLeverageSizing !== false,
    paperWalletAmountINR: cfg.paperWalletAmountINR ?? null,
    paperWallet: paperWalletSnap,
    cryptoUniverseMode: cfg.cryptoUniverseMode || 'ALL_CRYPTO',
    liquidUniverseRestrict: cfg.liquidUniverseRestrict === true,
    liquidUniverse: Array.isArray(cfg.liquidUniverse) ? cfg.liquidUniverse : [...MTF_AUTO_DEFAULTS.liquidUniverse],
    core4Symbols: [...CORE_4_UNIVERSE],
    superSizingEnabled: cfg.superSizingEnabled === true,
    lastSuperSizing: [...(st.book || [])].reverse().find(b => b?.superSizing)?.superSizing || null,
    preTp1Trail: preTp1TrailMode(),
    smartSlTrail: smartSlTrailMode(),
    smartSlPartialBook: cfg.smartSlPartialBook === true,
    // v21.47.3 [MANUAL EXIT LEVERS] — surface the two loss-side exit guards so
    // the UI's ON/OFF toggles can read + flip them (adverse-protective cut +
    // UC flip-reverse minimal-loss exit).
    adverseProtectiveExit: adverseProtectiveExitMode(),
    ucFlipReverse: cfg.ucFlipReverse !== false,
    maxOpenPositions: cfg.maxOpenPositions,
    cooldownMin: cfg.cooldownMin,
    desks: cfg.desks,
    timeStopEnabled: cfg.timeStopEnabled,
    inrPerUsdt: cfg.inrPerUsdt,
    executionMode: cfg.executionMode || 'paper',
    autoSyncSiteLive: cfg.autoSyncSiteLive !== false,
    walletAmountINR: cfg.walletAmountINR,
    // v21.24.0 WALLET HONESTY: caps/effective95 jis wallet par bane hain.
    // Live status me ye actual CoinDCX equity hai (configured ₹10,000 nahi).
    effectiveWalletINR: +effectiveWalletINR.toFixed(2),
    walletDeployPct: cfg.walletDeployPct ?? 100,
    wallet95Deployment: w95,
    wallet100Deployment: w95,
    belowTenKLeverage: cfg.belowTenKLeverage,
    aboveTenKLeverage: cfg.aboveTenKLeverage,
    activeLeverage: riskCaps.effectiveLeverage,
    feeAwareReversalExit: cfg.feeAwareReversalExit !== false,
    deepMonitorEnabled: cfg.deepMonitorEnabled !== false,
    // v21.26.0 per-trade AI SUPER AGENT config (runtime telemetry is injected
    // by routes.js from autoTradeSuperAgent.js — mtfAutoLink stays decoupled).
    superAgentEnabled: cfg.superAgentEnabled !== false,
    superAgentMinimalLossExit: cfg.superAgentMinimalLossExit !== false,
    superAgentMinLossR: clampN(cfg.superAgentMinLossR, -0.90, -0.10, -0.35),
    // v21.29.0 [R2 RISK ARM]
    liveArm: riskArmState.liveArm,
    liveArmBlocked: riskArmState.liveArmBlocked,
    liveArmBlockers: riskArmState.liveArmBlockers,
    consecutiveLoss: riskArmState.consecutiveLoss,
    consecutiveLossPaper: riskArmState.consecutiveLossPaper,
    riskArmPreset: { ...riskArmState.liveArm.preset },
    riskArmPresetOnly: true,
    ackPhrase: riskArmState.ackPhrase,
    // v21.29.0 [R3–R11] — modes + shadow evidence + calibration buckets.
    guards: mtfAutoGuardTelemetry(cfg),
    scorecard: getCoinDcxNetScorecard({ cfg, closedPaperTrades: opts.paperTrades || null }),
    deepMonitor,
    directionIntegrity: deepMonitor.directionIntegrity,
    ccyMode: 'crypto rows USDT (paper = FUTURES desk domain) · india rows ₹',
    day: st.day,
    dayCount: st.dayCount,
    dayQuotaCount,
    quotaScope: _quotaLiveSession ? 'LIVE rows only' : 'auto-engine rows only (manual PAPER excluded)',
    openCount: open.length,
    openNotionalINR: Math.round(_openNotionalINR()),
    book: st.book.filter(b => b.closeReason !== 'PURGED_UNTRADED_ENTRY').slice(-30).reverse(),
    // v21.51.0 [BOOK GEOMETRY AUDIT] — count of impossible tickets still in the
    // book (should be 0; quarantine on load keeps it there). Visible so the fix
    // is verifiable from the status API, not just from logs.
    bookAudit: {
      geometryViolations: st.book.filter((b) => Boolean(ticketGeometryError({
        side: b.side, entry: b.entry, stopLoss: b.stopLoss, initialStopLoss: b.initialStopLoss, t1: b.t1, t2: b.t2,
      }))).length,
      quarantined: st.book.filter((b) => b.closeReason === 'GEOMETRY_QUARANTINE').length,
      openRows: st.book.filter((b) => b.status === 'OPEN').length,
    },
    events: st.events.slice(-40).reverse(),
    lastTick: st.lastTick,
    paperOnly: cfg.executionMode !== 'live',
    note: cfg.liveEntryPaused === true
      ? `⏸ PHASE 0 LIVE ENTRIES PAUSED — naye LIVE/UC-flip entries band; existing positions ka deep monitor, trailing SL aur exchange SL sync chalu hai. Effective caps: ${riskCaps.activeRiskPct || '—'}% risk/trade · ${riskCaps.effectiveWalletDeployPct}% wallet deploy · ${riskCaps.effectiveLeverage}x max leverage.`
      : cfg.metalsOnly === true
        ? `METALS-ONLY LIVE AUTO — sirf XAU (${metalsLeverageFor(cfg, 'XAU')}x) + XAG (${metalsLeverageFor(cfg, 'XAG')}x), entry gate: PAKKA + trigger fired + score ≥ ${Math.max(65, Number(cfg.minScore) || 80)}. Wallet split ${clampN(cfg.metalsWalletDeployPct, 10, 100, 45)}% per trade · max ${clampN(cfg.metalsMaxConcurrent, 1, 4, 2)} concurrent. No other desk/symbol can trade.`
        : cfg.executionMode === 'live'
          ? `LIVE AUTO MODE ACTIVE — ${riskCaps.effectiveWalletDeployPct}% CoinDCX Wallet Deployment + ${riskCaps.effectiveLeverage}x leverage (wallet-tier: < ₹10,000 → 10x · ≥ ₹10,000 → 5x) + Full CoinDCX Active Position Control (TP1/TP2 Trailing SL + UC Flip-Reverse + Vol-Adaptive Reversal Profit Book). Trade allowlist: FUTURES USDT + GOLD/SILVER (XAU/XAG) + EQUITY SIM — CoinDCX SPOT FULL STOP.`
          : 'MTF AUTO-LINK PAPER mode me hai (Live Mode activate karne par ELITE/STRONG trades full-wallet deployment + wallet-tier leverage ke saath auto lagte hain; Full CoinDCX Active Position Control + TP1/TP2 Trailing SL + UC Flip-Reverse + Vol-Adaptive Reversal Profit Book). Trade allowlist: FUTURES USDT + GOLD/SILVER (XAU/XAG) + EQUITY SIM — CoinDCX SPOT FULL STOP.',
  };
}

// ============================================================
// v21.26.0 AI SUPER INTELLIGENCE — TICK-DRIVEN PER-TRADE AGENT
// ------------------------------------------------------------
// USER SPEC (verbatim intent): "jab bhi AUTO trade lagta hai, us trade ke liye
// ek AI super intelligence agent immediately active ho — WebSocket realtime
// price par TP1/TP2 monitor kare, highest profit trail kare, trade clearly
// against ho to bahut hi kam loss me close kare, aur market pakka opposite
// move kare to purana trade band karke immediately naya trade live direction
// me laga de. TP2 hit + close ke baad agent wapas IDLE ho jaye."
//
// WHY A SEPARATE TICK ENTRY-POINT (not another loop):
//   • The 3s fast-SL loop and 15s deep tick remain BACKSTOPS. This function is
//     called directly from liveFeed.subscribe() — the same event-loop turn as
//     the WebSocket tick — so TP1/TP2/minimal-loss reaction does not wait for
//     a poll boundary.
//   • It is deliberately PURE-ish like mtfAutoTick: boards, paper engine,
//     quotes and live handlers are injected by routes.js (hermetic tests).
//   • All existing safety gates stay authoritative: direction certificate,
//     trigger/ensemble/auto readiness for NEW reverse entries, 1-trade-session
//     lock, daily quota, cooldowns, fee/age guards and budget caps.
//
// HONEST LATENCY: no 1ms feed is fabricated. The handler runs synchronously
// inside setTick()'s subscriber loop; actual market latency is the upstream
// WebSocket source's latency (Binance perps sub-second; CoinDCX book ~1s).
// ============================================================

const SUPER_AGENT_PAPER_SL_MIN_MS = 1_500;
const SUPER_AGENT_EXCHANGE_SYNC_MIN_MS = 2_000;
const SUPER_AGENT_PERSIST_MIN_MS = 8_000;
const SUPER_AGENT_LOG_MIN_MS = 4_000;
const SUPER_AGENT_MAX_ACTIONS = 12;

function _superAgentKeyOf(b) {
  return `${String(b?.market || '').toUpperCase()}|${String(b?.symbol || '').toUpperCase()}`;
}

function _superAgentRtFor(b) {
  const key = _superAgentKeyOf(b);
  let rt = _superAgentRuntime.get(key);
  if (!rt) {
    rt = {
      lastPaperSlAt: 0, lastExchangeAt: 0, lastLogAt: 0, lastPersistAt: 0,
      actions: [], lastAction: null, lastActionAt: 0,
    };
    _superAgentRuntime.set(key, rt);
  }
  if (_superAgentRuntime.size > 64) {
    const first = _superAgentRuntime.keys().next().value;
    if (first !== undefined && first !== key) _superAgentRuntime.delete(first);
  }
  return rt;
}

/** Persistence is intentionally throttled: a stage-5 chandelier trail can
 *  improve on every new high, and a Binance symbol can tick 20×/s. Disk writes
 *  happen at most once per SUPER_AGENT_PERSIST_MIN_MS unless an exit/TP event
 *  forces one. */
function _superAgentPersist(force = false) {
  const now = Date.now();
  if (!force && now - _superAgentLastPersistAt < SUPER_AGENT_PERSIST_MIN_MS) return false;
  _superAgentLastPersistAt = now;
  _persistState();
  return true;
}

function _superAgentPushAction(b, kind, text, now) {
  const rt = _superAgentRtFor(b);
  const at = Number(now) || Date.now();
  rt.lastAction = kind;
  rt.lastActionAt = at;
  rt.actions.push({ at, kind, text: String(text || '').slice(0, 240) });
  if (rt.actions.length > SUPER_AGENT_MAX_ACTIONS) rt.actions = rt.actions.slice(-SUPER_AGENT_MAX_ACTIONS);
  b.superAgentLastAction = kind;
  b.superAgentLastActionAt = at;
  b.superAgentActions = rt.actions.slice(-6);
}

function _superAgentMirror(summary, paperId) {
  if (!summary || !Array.isArray(summary.open) || paperId == null) return null;
  return summary.open.find(t => t && String(t.id) === String(paperId)) || null;
}

/**
 * The dedicated per-trade agent's single entry point.
 *
 * @param {object} input
 *  symbol, market        book identity (market: CRYPTO | INDIA)
 *  ltp                   WebSocket tick price (already domain-checked below)
 *  velocityAdverse       agent-computed: rapid consecutive adverse ticks
 *  velocityPct           adverse move % over the agent's rolling window
 *  tickAgeMs             age of the upstream tick (freshness honesty)
 *  p                     injected deps (paper, quotes, getBoardRow, liveClose,
 *                        liveUpdateSl, liveExecute, getLiveCtx, fx, notify…)
 *  now                   epoch ms (tests / backtests)
 *  isRuntimeClock        false in tests to bypass real-clock grace windows
 */
export async function mtfAutoSuperAgentManage(input = {}) {
  const cfg = loadMtfAutoConfig();
  const now = Number(input.now) || Date.now();
  const sym = normalizeLinkSymbol(input.symbol, input.market);
  const marketFilter = String(input.market || '').toUpperCase();
  const baseOut = { ok: true, symbol: sym || null, market: marketFilter || null, state: 'IDLE' };
  if (!sym) return { ...baseOut, ok: false, skipped: 'invalid symbol' };

  const st = _loadState();
  const b = st.book.find(row => row && row.status === 'OPEN'
    && isGenuinelyTradedEntry(row, cfg)
    && normalizeLinkSymbol(row.symbol, row.market) === sym
    && (!marketFilter || String(row.market || '').toUpperCase() === marketFilter)
    // ONLY true AUTO-engine rows. Manual board clicks keep the classic deep
    // monitor; they never inherit the agent's minimal-loss policy silently.
    && (row.autoTrade === true || row.openedBy === 'AUTO' || row.flipEntry === true));
  if (!b) return { ...baseOut, skipped: 'no auto trade' };

  const side = normalizeSide(b.side);
  if (!side) {
    b.superAgentState = 'PAUSED';
    b.superAgentIdleReason = 'INVALID_SIDE';
    return { ...baseOut, ok: false, skipped: 'invalid side', state: 'PAUSED' };
  }
  const ltp = Number(input.ltp) || 0;
  if (!(ltp > 0)) return { ...baseOut, ok: false, state: b.superAgentState || 'ARMED', skipped: 'no live price' };
  const entry = Number(b.entry) || 0;
  // CROSS-CURRENCY / CORRUPT-TICK FIREWALL (same band as the 15s monitor).
  if (entry > 0) {
    const ratio = ltp / entry;
    if (ratio <= 0.35 || ratio >= 2.85) {
      return { ...baseOut, ok: false, state: b.superAgentState || 'ARMED', skipped: 'price domain mismatch', priceRatio: +ratio.toFixed(4) };
    }
  }
  if (input.p?.killSwitch === true) {
    b.superAgentState = 'PAUSED';
    b.superAgentIdleReason = 'KILL_SWITCH';
    return { ...baseOut, ok: false, state: 'PAUSED', skipped: 'kill switch' };
  }

  const isLivePos = String(b.executionMode || '').toUpperCase() === 'LIVE';
  let pp = input.p || {};
  const paper = pp.paper || {};

  let summary = null;
  try { summary = typeof paper.getPaperSummary === 'function' ? paper.getPaperSummary() : null; } catch { summary = null; }
  let livePaper = _superAgentMirror(summary, b.paperId);

  // PAPER mirror vanished → the real engine already closed it (TP2/SL/EOD/
  // manual). Reconcile the book row honestly instead of managing a ghost.
  // LIVE mirrors are NOT reconciled this way: a paper-mirror SL is not proof
  // that the leveraged exchange position is closed.
  if (!isLivePos && summary && Array.isArray(summary.open) && b.paperId != null && !livePaper) {
    const closed = _findClosedPaperTrade(paper, summary, b.paperId);
    b.status = 'CLOSED';
    b.closeReason = closed?.closeReason || 'PAPER_ENGINE_CLOSED';
    b.closedAt = Number(closed?.closedAt) || now;
    b.pnl = closed?.realizedPnl ?? b.pnl ?? null;
    b.pnlVerified = true;
    b.pnlSource = 'PAPER';
    b.superAgentState = 'IDLE';
    b.superAgentIdleReason = b.closeReason;
    b.superAgentIdleAt = now;
    _superAgentPushAction(b, 'IDLE', `paper engine closed ${b.closeReason}`, now);
    _superAgentPersist(true);
    return { ...baseOut, ok: true, skipped: 'paper engine already closed', action: b.closeReason, closed: true, state: 'IDLE', idleReason: b.closeReason };
  }

  let effRow = null;
  if (typeof pp.getBoardRow === 'function') {
    try { effRow = pp.getBoardRow(sym, b.market) || null; } catch { effRow = null; }
  }
  // Freshest row wins; <=120s last-seen snapshot keeps flip detection alive
  // when the symbol rotates out of the top-6 board trim.
  if (effRow) _rememberBoardRow(b.symbol, effRow, now);
  effRow = effRow || _snapshotRowFor(b.symbol, now);

  const s1 = Number(b.trailedStopLoss ?? b.stopLoss) || 0;
  const s2 = Number(livePaper?.stopLoss) || 0;
  const effectiveCurSl = (s1 > 0 && s2 > 0)
    ? (side === 'SHORT' ? Math.min(s1, s2) : Math.max(s1, s2))
    : (s1 || s2);

  const oppSide = oppositeSideOf(b.side);
  const oppDir = oppSide === 'SHORT' ? -1 : oppSide === 'LONG' ? 1 : 0;
  const tfOpposite = Boolean(
    oppDir !== 0
    && effRow?.trendFollow?.available
    && !effRow.trendFollow.isChop
    && Number(effRow.trendFollow.dir) === oppDir
    && Math.abs(Number(effRow.trendFollow.netScore) || 0) >= 35
    && Number(effRow.trendFollow?.levels?.stTrigDir) === oppDir
  );
  const revByRow = Boolean(
    oppSide && effRow && (
      (normalizeSide(effRow.side) === oppSide && (effRow.triggerFired || Number(effRow.superScore) >= 65 || tfOpposite))
      || (effRow.context?.dir != null && ((side === 'LONG' && effRow.context.dir < 0 && effRow.triggerDir < 0) || (side === 'SHORT' && effRow.context.dir > 0 && effRow.triggerDir > 0)))
      || (tfOpposite && effRow.dualAligned === true && Number(effRow.triggerDir) === oppDir)
    )
  );
  // v21.46.x [PULLBACK-vs-REVERSAL GATE] (super-agent lane): the loss-side
  // flip / minimal-loss / adverse exits key off `flipConfirmed` (structurally-
  // confirmed reversal), not the raw flick `revByRow` — so a pullback holds
  // the trade instead of being flip-reversed on a dip.
  const _pbClsSA = classifyPullbackVsReversal({ side, boardRow: effRow, minPakkaScore: Number(cfg.pullbackReversalMinScore) || 65 });
  const flipConfirmed = (pullbackReversalGateMode() === 'enforce') ? _pbClsSA.confirmed : revByRow;
  if (_pbClsSA.verdict === 'PULLBACK') {
    _logPullbackHeldOnce(b.symbol, side, `🛡 PULLBACK HELD ${b.symbol} ${side} — board flicked ${oppSide} but not a confirmed reversal (score ${effRow?.superScore ?? '—'} · HTF ${effRow?.htfBias ?? '—'}) — holding, SL trail manages it (super-agent lane, gate=${pullbackReversalGateMode()})`, now);
  }

  const tickAgeMs = Number(input.tickAgeMs);
  const tickFresh = !(Number.isFinite(tickAgeMs) && tickAgeMs > 5_000);
  const rowCloseAtTp1 = b.closeAtTp1 != null ? b.closeAtTp1 === true : cfg.closeAtTp1 !== false;
  const syncTargetTpSA = (rowCloseAtTp1 && Number(b.t1) > 0) ? Number(b.t1) : (Number(b.t2) || 0);
  const saCandles = closedCandlesFor(b.symbol, b.execMarket || b.market, { now, tf: _triggerTfForMode(b.mode) });
  const deepEval = evaluateActiveTradeDeepMonitor({
    ...b,
    side,
    stopLoss: effectiveCurSl,
    t1Hit: Boolean(livePaper?.t1Hit || b.t1Hit),
    qty: Number(livePaper?.qty ?? b.qty ?? 1),
  }, {
    ltp,
    boardRow: effRow,
    closedCandles: saCandles,
    pullbackVerdict: _pbClsSA?.verdict || null,
    pullbackConfirmed: _pbClsSA?.confirmed === true,
    spread: Number(input.spread) > 0 ? Number(input.spread) : (Number(b.spread) > 0 ? Number(b.spread) : 0),
    reversalConfirmed: revByRow,
    proExitPolicy: cfg.proExitPolicy !== false,
    closeAtTp1: rowCloseAtTp1,
    // v21.54.0: carry the operator's reversal-exit switch into the deep monitor.
    feeAwareReversalExit: cfg.feeAwareReversalExit !== false,
    // v21.31.0: signed tick trend (from this agent's rolling WS samples) is
    // used only to TIGHTEN the pre-TP1 no-loss trail. A stale fallback tick
    // may report telemetry but must not ratchet the stop.
    tickTrendPct: input.trendPct,
    tickTrendAdverse: input.trendAdverse === true,
    allowSlMove: tickFresh,
    now,
  });
  stampTp1ConfirmHold(b, deepEval, { now, closedCandles: saCandles });
  // v21.28.0 [F9]: a real per-trade monitor decision just ran — heartbeat is
  // stamped even when the direction certificate blocks any action.
  _stampDeepMonitorHeartbeat({ source: 'super-agent', now, count: 1 });

  if (deepEval.directionBlocked) {
    b.superAgentState = 'PAUSED';
    b.superAgentIdleReason = 'DIRECTION_BLOCKED';
    b.superAgentLastTickAt = now;
    b.superAgentLastPrice = ltp;
    b.superAgentTickCount = (Number(b.superAgentTickCount) || 0) + 1;
    b.trendStatus = deepEval.trendStatus;
    return { ...baseOut, ok: false, state: 'PAUSED', skipped: 'direction blocked', trendStatus: deepEval.trendStatus };
  }

  const rt = _superAgentRtFor(b);
  const prevStage = b.deepMonitorStage;
  const tradeAgeMs = Math.max(0, now - (Number(b.openedAt) || now));
  const isRuntimeClock = input.isRuntimeClock !== false;

  // ---- stamp the deep-monitor result on the book row (single source of truth) ----
  b.ltp = ltp;
  b.peakPrice = deepEval.peakPrice;
  b.currentR = deepEval.currentR;
  b.peakR = deepEval.peakR;
  b.t1Hit = Boolean(deepEval.tp1Hit || b.t1Hit);
  // v21.29.0 [R8 STICKY TP2]: same one-way latch as TP1 — a later pullback
  // must not erase "TP2 was touched" or the runner trail can never exit.
  b.t2Hit = Boolean(deepEval.tp2Hit || b.t2Hit);
  b.deepMonitorStage = deepEval.stageCode;
  b.deepMonitorLabel = deepEval.stageLabel;
  b.trendStatus = deepEval.trendStatus;
  b.atrPct = deepEval.atrPct ?? b.atrPct ?? null;
  b.volClass = deepEval.volClass || b.volClass || null;
  b.momentumState = deepEval.momentumState || b.momentumState || null;
  b.t1ClosePct = rowCloseAtTp1 ? 1.0 : (deepEval.t1ClosePct || b.t1ClosePct || 0.5);
  b.smartTrail = deepEval.smartTrail || null;
  // [PRE-TP1 AUDIT] Preserve the last pre-TP1 shadow snapshot (see above).
  if (deepEval.preTp1Trail) b.preTp1Trail = deepEval.preTp1Trail;
  if (deepEval.smartSlTrail) b.smartSlTrail = deepEval.smartSlTrail;
  b.superAgentLastTickAt = now;
  b.superAgentLastPrice = ltp;
  b.superAgentTickCount = (Number(b.superAgentTickCount) || 0) + 1;
  b.superAgentVelocityPct = Number(input.velocityPct) || 0;
  b.superAgentVelocityAdverse = Boolean(input.velocityAdverse);
  b.superAgentTrendPct = Number.isFinite(Number(input.trendPct)) ? Number(input.trendPct) : 0;
  b.superAgentTrendAdverse = input.trendAdverse === true;
  b.superAgentAdverseConfirmed = Boolean(flipConfirmed || input.velocityAdverse);
  b.superAgentMinLossR = clampN(cfg.superAgentMinLossR, -0.90, -0.10, -0.35);

  // ---- TP1 partial (skipped when closeAtTp1 closes 100% cleanly at TP1) ----
  let tp1Booked = false;
  const liveTp1Attempt = (rowCloseAtTp1 && deepEval.tp1Hit)
    ? { booked: false, attempted: false }
    : await _tryLiveTp1Partial({ b, deepEval, cfg, p: pp, livePaper, paper, now });
  const liveTp1FlagOn = cfg.liveTp1Partial === true && isLivePos;
  if (liveTp1Attempt.booked) {
    tp1Booked = true;
    b.t1Hit = true;
    b.t1BookedAt = now;
    b.superAgentState = 'TP1_SECURED';
    b.superAgentTp1At = now;
    _superAgentPushAction(b, 'TP1_PARTIAL_BOOKED', `LIVE TP1 ${deepEval.t1} touched @ ${ltp} — ${liveTp1Attempt.res?.requestedQty ?? b.t1PartialQty} qty reduced`, now);
    _logEvent('live-tp1', `💰 LIVE TP1 PARTIAL ${b.symbol} (${b.side}) @ ${ltp} — ${liveTp1Attempt.res?.requestedQty ?? b.t1PartialQty} qty reduced (SL ${deepEval.trailedStopLoss ?? b.stopLoss} locked)`);
    _superAgentPersist(true);
    if (typeof pp.notify === 'function') {
      try {
        Promise.resolve(pp.notify(`🎯 LIVE TP1 PARTIAL: ${b.symbol} ${b.side} @ ${ltp} — ${liveTp1Attempt.res?.requestedQty ?? b.t1PartialQty} qty reduced · runner → T2 ${b.t2}`))
          .catch(() => { /* non-fatal */ });
      } catch { /* non-fatal */ }
    }
    livePaper = _superAgentMirror(typeof paper.getPaperSummary === 'function' ? paper.getPaperSummary() : summary, b.paperId) || livePaper;
  }
  const allowLegacyTp1Mirror = !liveTp1FlagOn || !liveTp1Attempt.attempted
    || liveTp1Attempt.reason === 'already-booked';
  if (!rowCloseAtTp1 && deepEval.tp1Hit && livePaper && livePaper.t1Hit !== true && allowLegacyTp1Mirror) {
    // Volatility can shift between entry and TP1. Refresh the paper mirror's
    // vol-aware partial % first so this tick books the SAME size the deep
    // monitor would (HIGH 40% / EXTREME 35% keep the runner bigger).
    if (typeof paper.updatePaperTradeT1ClosePct === 'function' && Number(deepEval.t1ClosePct) > 0) {
      try { paper.updatePaperTradeT1ClosePct(livePaper.id, deepEval.t1ClosePct); } catch { /* non-fatal */ }
    }
    let bookRes = null;
    if (typeof paper.bookPaperT1Partial === 'function') {
      try { bookRes = paper.bookPaperT1Partial(livePaper.id, ltp); } catch (e) { bookRes = { ok: false, error: e?.message || 'book failed' }; }
    } else if (typeof paper.evaluatePaper === 'function') {
      // Legacy/fake-paper fallback. Real routes inject bookPaperT1Partial.
      try {
        paper.evaluatePaper({
          [b.symbol]: { price: ltp, src: 'super-agent' },
          [`${b.execMarket || b.market}|${b.symbol}`]: { price: ltp, src: 'super-agent' },
        }, []);
        bookRes = { ok: true, fallback: true };
      } catch { bookRes = { ok: false, error: 'evaluatePaper fallback failed' }; }
    }
    if (bookRes?.ok) {
      tp1Booked = true;
      b.t1Hit = true;
      b.t1BookedAt = now;
      b.bookedPnl = Number(bookRes.trade?.realizedPnl ?? livePaper.realizedPnl ?? b.bookedPnl ?? 0);
      b.superAgentState = 'TP1_SECURED';
      b.superAgentTp1At = now;
      _superAgentPushAction(b, 'TP1_PARTIAL_BOOKED', `TP1 ${deepEval.t1} touched @ ${ltp} — ${bookRes.note || 'partial booked'}`, now);
      _logEvent('super-tp1', `🎯 SUPER AGENT TP1 ${b.symbol} ${b.side} @ ${ltp} — ${bookRes.note || 'partial booked'} (SL ${b.trailedStopLoss ?? b.stopLoss} locked)`);
      _superAgentPersist(true);
      if (typeof pp.notify === 'function') {
        // Fire-and-forget: Telegram latency must never delay the exit ladder
        // that runs a few lines below on this same tick.
        try {
          Promise.resolve(pp.notify(`🎯 SUPER AGENT TP1: ${b.symbol} ${b.side} @ ${ltp} — ${bookRes.note || 'partial booked'} · runner → T2 ${b.t2}`))
            .catch(() => { /* non-fatal */ });
        } catch { /* non-fatal */ }
      }
      livePaper = _superAgentMirror(typeof paper.getPaperSummary === 'function' ? paper.getPaperSummary() : summary, b.paperId) || livePaper;
    }
  }

  // ---- v21.53.0 SMART SL TRAIL optional partial booking (paper only, opt-in) ----
  let smartPartialBooked = false;
  const _smartTel = deepEval.smartSlTrail || null;
  if (!isLivePos && cfg.smartSlPartialBook === true && livePaper?.id != null
    && !deepEval.tp1Hit && b.t1Hit !== true && deepEval.shouldClose !== true
    && _smartTel?.applied === true && _smartTel?.partialPlan?.shouldBook === true
    && b.smartSlPartialBooked !== true
    && typeof paper.bookPaperSmartPartial === 'function') {
    let spRes = null;
    try {
      spRes = paper.bookPaperSmartPartial(livePaper.id, ltp, _smartTel.partialPlan.qtyPct, {
        atR: _smartTel.partialPlan.atR,
        reason: 'SMART_PARTIAL_BOOK',
      });
    } catch (e) { spRes = { ok: false, error: e?.message || 'partial book failed' }; }
    if (spRes?.ok) {
      smartPartialBooked = true;
      b.smartSlPartialBooked = now;
      b.smartSlPartialAt = now;
      b.smartSlPartialQty = spRes.qty;
      b.smartSlPartialPct = spRes.pct;
      if (b.smartSlTrail) {
        b.smartSlTrail = {
          ...b.smartSlTrail,
          partialPlan: { ...(b.smartSlTrail.partialPlan || {}), shouldBook: false, reason: 'booked' },
          state: b.smartSlTrail.state ? { ...b.smartSlTrail.state, partialBooked: true } : b.smartSlTrail.state,
        };
      }
      _superAgentPushAction(b, 'SMART_PARTIAL_BOOKED', `Smart trail partial ${Math.round((spRes.pct || 0.3) * 100)}% (${spRes.qty}) booked @ ${ltp} (>= +${_smartTel.partialPlan.atR}R) — runner trails on structure`, now);
      _logEvent('smart-partial', `💰 SMART SL PARTIAL ${b.symbol} (${b.side}) @ ${ltp}: ${Math.round((spRes.pct || 0.3) * 100)}% (${spRes.qty}) booked (runner ${spRes.trade?.remainingQty ?? '—'} · SL ${b.trailedStopLoss ?? b.stopLoss})`);
      livePaper = _superAgentMirror(typeof paper.getPaperSummary === 'function' ? paper.getPaperSummary() : summary, b.paperId) || livePaper;
    }
  }

  // ---- v21.53.0 SMART SL TRAIL layer-1 HARD catastrophic stop (paper only) ----
  // One-time widening to 1.2×ATR when it is farther than the initial SL, only
  // while the soft trail is NOT armed yet. LIVE never reaches this branch.
  if (!isLivePos && b.smartHardStopSetAt == null && livePaper?.id != null && _smartHardNeeded(deepEval.smartSlTrail, livePaper)
    && typeof paper.setPaperSmartHardStop === 'function') {
    let hsRes = null;
    try { hsRes = paper.setPaperSmartHardStop(livePaper.id, deepEval.smartSlTrail.hardSl); }
    catch (e) { hsRes = { ok: false, error: e?.message || 'hard stop failed' }; }
    if (hsRes?.ok) {
      if (hsRes.updated) {
        b.stopLoss = hsRes.stopLoss;
        b.smartHardStop = hsRes.stopLoss;
        livePaper.stopLoss = hsRes.stopLoss;
        _logEvent('smart-sl', `🛡️ SMART SL HARD BACKSTOP ${b.symbol} (${b.side}): SL ${hsRes.prevStopLoss} → ${hsRes.stopLoss} (1.2×ATR catastrophe guard, paper-only)`);
      }
      b.smartHardStopSetAt = now;
      _superAgentPersist(false);
    }
  }

  // ---- exit decision ladder (TP2 → confirmed flip → minimal loss → fee-safe exit) ----
  // v21.54.0 [EXIT CONFIG HONESTY]: feeAwareReversalExit:false disables the
  // reversal early-exit entirely (SL / T1 / T2 remain the only exits).
  const revEval = (cfg.feeAwareReversalExit !== false && revByRow) ? evaluateFeeAwareReversalExit({
    side: b.side,
    entry: b.entry,
    ltp,
    stopLoss: livePaper?.stopLoss ?? b.stopLoss,
    target1: b.t1,
    target2: b.t2,
    tp1Hit: Boolean(livePaper?.t1Hit || b.t1Hit),
    bookedPnl: Number(livePaper?.realizedPnl ?? b.bookedPnl ?? 0),
    qty: Number(livePaper?.qty ?? b.qty ?? 1),
    market: b.execMarket || b.market,
    reversalConfirmed: true,
    reversalReasons: [`board flipped ${oppSide} (${effRow?.superScore ?? '—'}${effRow?.__snapshot ? ' · snap' : ''})`],
  }) : null;

  const targetReachedCloseSA = Boolean(deepEval.tp2Hit || (rowCloseAtTp1 && deepEval.tp1Hit));
  const movePctFromEntry = entry > 0 ? Math.abs(ltp - entry) / entry : 0;
  const liveFeeSafeProfitMove = !isLivePos || movePctFromEntry >= 0.0020 || targetReachedCloseSA;
  const hasProgressedIntoProfitStage = deepEval.peakR >= 0.35 || (b.deepMonitorStage && b.deepMonitorStage !== 'STAGE_0_INITIAL_GUARD');
  const allowDefensiveSlClose = !isLivePos
    ? deepEval.shouldExitDefensiveSl
    : (deepEval.shouldExitDefensiveSl && deepEval.currentR <= -1.02 && (!isRuntimeClock || tradeAgeMs >= 90_000));
  const allowLiveExitAfterGrace = !isLivePos
    || !isRuntimeClock
    || tradeAgeMs >= 90_000
    || (deepEval.feeCovered && liveFeeSafeProfitMove && hasProgressedIntoProfitStage)
    || (rowCloseAtTp1 && deepEval.tp1Hit)
    || (deepEval.tp2Hit && movePctFromEntry >= 0.0040);

  const shouldExitByReversalOrTrail = Boolean(
    allowLiveExitAfterGrace && (
      ((revEval?.shouldExit && revEval?.feeCovered) && liveFeeSafeProfitMove)
      || (deepEval.shouldBookProfitNow && liveFeeSafeProfitMove)
      || allowDefensiveSlClose
    )
  );

  const ucFlipAgeOk = !isRuntimeClock || tradeAgeMs >= (isLivePos ? UC_FLIP_MIN_AGE_MS_LIVE : UC_FLIP_MIN_AGE_MS_PAPER);
  const ucFlipConfirmed = flipConfirmed;
  // v21.56+ [RUNNER GUARD] (super-agent lane): same peakR < 0.5 guard as
  // the 15s sweep — a proved trade (peakR >= 0.5R) rides the trail, never
  // flip-cut on a board flick.
  // v21.56+ [PULLBACK-PHASE]: same PULLBACK/RETEST hold as the sweep lane —
  // flip-cut only on CONFIRMED phase (or no phase evidence).
  const _phaseHoldSA = ['PULLBACK', 'RETEST'].includes(String(deepEval.pullbackPhase?.phase || '').toUpperCase());
  const ucFlipProtectiveExit = Boolean(
    ucFlipConfirmed
    && cfg.ucFlipReverse !== false
    && ucFlipAgeOk
    && !targetReachedCloseSA
    && !shouldExitByReversalOrTrail
    && !_phaseHoldSA
    && Number(deepEval.peakR) < 0.5
  );

  const minLossR = clampN(cfg.superAgentMinLossR, -0.90, -0.10, -0.35);
  const neverGreenMinLossR = clampN(cfg.superAgentNeverGreenMinLossR, -0.50, -0.10, -0.20);
  const effectiveMinLossR = (ucFlipConfirmed && deepEval.peakR <= 0.12)
    ? Math.max(minLossR, neverGreenMinLossR)
    : minLossR;
  const superAgentAgeOk = !isRuntimeClock || tradeAgeMs >= (isLivePos ? Math.max(UC_FLIP_MIN_AGE_MS_LIVE, 60_000) : UC_FLIP_MIN_AGE_MS_PAPER);
  const velocityFlickConfirmed = Boolean(input.velocityAdverse === true && tickFresh && revByRow === true);
  const adverseConfirmed = Boolean(ucFlipConfirmed || velocityFlickConfirmed);
  // v21.56+ [RUNNER GUARD]: minimal-loss cut only for never-green trades
  // (peakR < 0.5R). A trade that already peaked >= 0.5R has proved
  // follow-through — the trail owns it; cutting on a flicker gave back
  // the whole move (ARB peak 0.77 -> exit -0.39R).
  const superAgentMinimalLossExit = Boolean(
    cfg.superAgentEnabled !== false
    && cfg.superAgentMinimalLossExit !== false
    && !targetReachedCloseSA
    && superAgentAgeOk
    && adverseConfirmed
    && Number(deepEval.peakR) < 0.5
    && deepEval.currentR <= effectiveMinLossR
  );
  // APX VELOCITY GEAR (v21.56+): the 12s rolling window already proved a
  // fast adverse move (input.velocityAdverse) — do not wait for the board /
  // RV2 contra-signal to catch up. evaluateAdverseProtectiveExit relaxes the
  // cut line one gear (config velocityThresholdR, default −0.18R) only
  // when velocity is confirmed; peakR < 1.0 / floor / TP2 guards stay intact.
  // Gated by cfg.adverseProtectiveVelocityGear !== false (default ON) and
  // by the same age grace as the minimal-loss path; the close itself
  // reuses the tested exchange verdict-check below.
  const apxVelocityGearOn = cfg.adverseProtectiveVelocityGear !== false;
  const apxVelocity = apxVelocityGearOn
    ? evaluateAdverseProtectiveExit({
        mode: adverseProtectiveExitMode(),
        side: b.side,
        currentR: deepEval.currentR,
        peakR: deepEval.peakR,
        contraTier: deepEval.reversalGuardV2?.tier ?? 0,
        contraReason: deepEval.reversalGuardV2?.reason ?? null,
        boardFlipped: flipConfirmed && !unstable(effRow),
        tp2Hit: deepEval.tp2Hit,
        adverseThresholdR: Number(cfg.adverseProtectiveThresholdR ?? -0.35),
        neverGreenThresholdR: Number(cfg.adverseProtectiveNeverGreenR ?? -0.20),
        adverseFloorR: Number(cfg.adverseProtectiveFloorR ?? -1.0),
        peakRMax: Number(cfg.adverseProtectivePeakRMax ?? 0.5),
        velocityAdverse: input.velocityAdverse === true && tickFresh,
        velocityThresholdR: Number(cfg.adverseProtectiveVelocityThresholdR ?? -0.18),
        // v21.56+ [PULLBACK-PHASE]: same hold-in-PULLBACK/RETEST gate as
        // the sweep lane — velocity gear never cuts a healthy retest.
        pullbackPhase: deepEval.pullbackPhase?.phase ?? null,
      })
    : null;
  const apxVelocityExit = Boolean(
    apxVelocity?.shouldExit
    && superAgentAgeOk
    && !targetReachedCloseSA
    && !superAgentMinimalLossExit
  );
  if (apxVelocity?.wouldExit && apxVelocity?.velocityGear && adverseProtectiveExitMode() === 'shadow' && !apxVelocityExit) {
    _logEvent('apx-shadow', `🛡️ ADVERSE-PROTECTIVE VELOCITY-GEAR SHADOW ${b.symbol} ${b.side} @ ${ltp} (${deepEval.currentR}R · ${apxVelocity.reason}) — would cut on velocity gear; flip adverseProtectiveExit to enforce to act`);
  }

  let exitReason = null;
  let flipWanted = false;
  if (rowCloseAtTp1 && deepEval.tp1Hit) {
    exitReason = 'TP1_TARGET_HIT_FULL_PROFIT';
    flipWanted = false;
  } else if (deepEval.tp2Hit) {
    exitReason = 'TP2_TARGET_HIT_FULL_PROFIT';
    flipWanted = false;
  } else if (ucFlipProtectiveExit) {
    exitReason = 'UC_FLIP_MINIMAL_LOSS_EXIT';
    flipWanted = true;
  } else if (superAgentMinimalLossExit) {
    exitReason = 'SUPER_AGENT_MINIMAL_LOSS_EXIT';
    flipWanted = Boolean(ucFlipConfirmed);
  } else if (apxVelocityExit) {
    exitReason = 'ADVERSE_PROTECTIVE_LOSS_EXIT';
    flipWanted = false;
  } else if (shouldExitByReversalOrTrail) {
    exitReason = revEval?.shouldExit ? revEval.stage : (deepEval.exitReason || 'DEEP_MONITOR_PROFIT_BOOK');
    flipWanted = Boolean(ucFlipConfirmed && cfg.ucFlipReverse !== false && !targetReachedCloseSA);
  }

  // ---- LIVE context is expensive (wallet snapshot); only fetch when an
  // action actually needs the exchange handlers. Routes caches it 15s.
  const needsLiveCtx = isLivePos && (
    Boolean(exitReason)
    || deepEval.slTrailed
    || b.slSyncPending
    || b.tpSyncPending
    || deepEval.t2Extended
  );
  if (needsLiveCtx && typeof pp.getLiveCtx === 'function'
    && (typeof pp.liveClose !== 'function' || typeof pp.liveUpdateSl !== 'function')) {
    try {
      const lc = await pp.getLiveCtx();
      if (lc && typeof lc === 'object') pp = { ...pp, ...lc };
    } catch { /* keep injected handlers */ }
    if (b.status !== 'OPEN') return { ...baseOut, ok: true, skipped: 'trade closed during context refresh', state: 'IDLE' };
  }

  if (exitReason) {
    const key = _superAgentKeyOf(b);
    if (_superAgentExitLocks.has(key)) return { ...baseOut, skipped: 'exit already in flight', state: b.superAgentState };
    _superAgentExitLocks.add(key);
    b.superAgentExitPendingAt = now;
    try {
      if (b.status !== 'OPEN') return { ...baseOut, ok: true, skipped: 'trade already closed', state: b.superAgentState };
      let liveClosePnl = null;
      if (isLivePos && typeof pp.liveClose === 'function') {
        let lc = null;
        try { lc = await pp.liveClose(b); } catch { lc = null; }
        if (lc === null) {
          b.syncError = 'super-agent liveClose returned null — exchange state unknown';
          _logEvent('live-close-failed', `⚠️ SUPER AGENT LIVE close FAILED ${b.symbol} — row OPEN, next tick retries`);
          return { ...baseOut, ok: false, state: b.superAgentState, skipped: 'live close failed', error: b.syncError };
        }
        if (lc && lc.ok === false) {
          b.syncError = String(lc.error || lc.reason || 'exchange close failed').slice(0, 200);
          _logEvent('live-close-failed', `⚠️ SUPER AGENT LIVE close FAILED ${b.symbol} — ${b.syncError} (row OPEN, retry)`);
          return { ...baseOut, ok: false, state: b.superAgentState, skipped: 'live close failed', error: b.syncError };
        }
        const lcPnl = Number(lc?.realizedPnl ?? lc?.pnl);
        if (Number.isFinite(lcPnl)) liveClosePnl = lcPnl;
      }

      const closeQuotes = {
        ...(pp.quotes || {}),
        [b.symbol]: { price: ltp, src: 'super-agent' },
        [`${b.execMarket || b.market}|${b.symbol}`]: { price: ltp, src: 'super-agent' },
      };
      let r = null;
      if (b.paperId != null && typeof paper.closePaperTrade === 'function') {
        try { r = paper.closePaperTrade(b.paperId, closeQuotes, exitReason); } catch { r = null; }
      }
      if (isLivePos && b.paperId && r && r.ok === false && typeof paper.voidPaperTrade === 'function') {
        try { paper.voidPaperTrade(b.paperId); } catch { /* best-effort */ }
      }
      if (r?.ok || isLivePos || b.paperId == null) {
        b.status = 'CLOSED';
        b.closeReason = exitReason;
        b.closedAt = now;
        const estimatedPnl = r?.trade?.realizedPnl ?? revEval?.netTotalPnl ?? deepEval.grossPnl;
        if (isLivePos && liveClosePnl != null) {
          b.pnl = liveClosePnl;
          b.pnlVerified = true;
          b.pnlSource = 'EXCHANGE';
        } else if (isLivePos) {
          b.pnl = estimatedPnl;
          b.pnlVerified = false;
          b.pnlSource = 'ESTIMATE';
        } else {
          b.pnl = estimatedPnl;
          b.pnlVerified = true;
          b.pnlSource = 'PAPER';
        }
        b.superAgentState = flipWanted ? 'FLIPPED' : 'IDLE';
        b.superAgentIdleReason = flipWanted ? `FLIPPED:${exitReason}` : exitReason;
        b.superAgentIdleAt = now;
        _superAgentPushAction(b, exitReason, `closed @ ${ltp} (${deepEval.currentR}R) — ${b.superAgentIdleReason}`, now);
        _logEvent('super-exit', `🤖 SUPER AGENT EXIT ${b.symbol} ${b.side} @ ${ltp} — ${exitReason} (${deepEval.currentR}R · state ${b.superAgentState})`);
        _superAgentPersist(true);

        let reverseRec = null;
        if (flipWanted && cfg.ucFlipReverse !== false) {
          const saOut = { opened: [], closed: [], skipped: [] };
          reverseRec = await _tryOpenUcFlipReverse({ b, boardRow: effRow, ltp, p: pp, cfg, out: saOut, now });
          if (reverseRec) {
            b.superAgentIdleReason = 'FLIPPED_REVERSE_ENTRY';
            _superAgentPersist(true);
          }
        }
        if (typeof pp.notify === 'function') {
          // Fire-and-forget: the exit is already committed; a slow Telegram
          // send must not hold the per-trade handler/lock.
          try {
            const msg = exitReason === 'TP1_TARGET_HIT_FULL_PROFIT'
              ? `✅ SUPER AGENT TP1: ${b.symbol} ${b.side} @ ${ltp} — 100% profit booked, agent IDLE`
              : exitReason === 'TP2_TARGET_HIT_FULL_PROFIT'
                ? `✅ SUPER AGENT TP2: ${b.symbol} ${b.side} @ ${ltp} — full profit booked, agent IDLE`
                : reverseRec
                  ? `🔁 SUPER AGENT FLIP: ${b.symbol} ${b.side}→${reverseRec.side} @ ${ltp} — minimal loss close + immediate reverse entry`
                  : `🛡️ SUPER AGENT ${exitReason}: ${b.symbol} ${b.side} @ ${ltp} (${deepEval.currentR}R) — agent IDLE`;
            Promise.resolve(pp.notify(msg)).catch(() => { /* non-fatal */ });
          } catch { /* non-fatal */ }
        }
        return {
          ...baseOut,
          ok: true,
          side: b.side,
          state: b.superAgentState,
          idleReason: b.superAgentIdleReason,
          action: exitReason,
          closed: true,
          flipped: Boolean(reverseRec),
          reverseSymbol: reverseRec?.symbol || null,
          reverseSide: reverseRec?.side || null,
          currentR: deepEval.currentR,
          peakR: deepEval.peakR,
          ltp,
        };
      }
      b.syncError = `paper close failed: ${String(r?.error || 'unknown').slice(0, 120)}`;
      return { ...baseOut, ok: false, state: b.superAgentState, skipped: 'paper close failed', error: b.syncError };
    } finally {
      _superAgentExitLocks.delete(key);
      b.superAgentExitPendingAt = 0;
    }
  }

  // ---- HOLD / TRAIL path ----
  let trailAction = null;
  // Rolling TP2 first so the same throttled exchange call carries the new TP.
  if (deepEval.t2Extended && Number(deepEval.t2) > 0 && Number(deepEval.t2) !== Number(b.t2)) {
    const prevT2 = b.t2;
    b.t2 = deepEval.t2;
    b.t2Extensions = deepEval.t2Extensions;
    b.lastTpExtendAt = now;
    if (livePaper?.id != null && typeof paper.updatePaperTradeTarget2 === 'function') {
      try { paper.updatePaperTradeTarget2(livePaper.id, deepEval.t2); } catch { /* non-fatal */ }
    }
    if (isLivePos) b.tpSyncPending = true;
    trailAction = 'TP2_EXTENDED';
    _superAgentPushAction(b, 'TP2_EXTENDED', `T2 ${prevT2} → ${b.t2} [#${b.t2Extensions}] @ ${ltp}`, now);
    _logEvent('super-tp-extend', `🎯 SUPER AGENT ROLLING TP2 ${b.symbol} (${b.side}): T2 ${prevT2} → ${b.t2} [#${b.t2Extensions}] @ ${ltp}`);
    _superAgentPersist(true);
  }

  if (deepEval.slTrailed && deepEval.trailedStopLoss > 0) {
    const prevSl = b.trailedStopLoss ?? b.stopLoss;
    b.trailedStopLoss = deepEval.trailedStopLoss;
    b.stopLoss = deepEval.trailedStopLoss;
    if (livePaper) livePaper.stopLoss = deepEval.trailedStopLoss;
    trailAction = trailAction || 'SL_TRAILED';
    // PAPER engine SL write — throttled by time OR a meaningful move.
    if (!isLivePos && livePaper?.id != null && typeof paper.updatePaperTradeStopLoss === 'function') {
      const deltaPct = Number(prevSl) > 0 ? Math.abs(deepEval.trailedStopLoss - Number(prevSl)) / Number(prevSl) : 1;
      if (now - rt.lastPaperSlAt >= SUPER_AGENT_PAPER_SL_MIN_MS || deltaPct >= 0.002) {
        rt.lastPaperSlAt = now;
        try { paper.updatePaperTradeStopLoss(livePaper.id, deepEval.trailedStopLoss, b.execMarket || b.market || null); } catch { /* non-fatal */ }
      }
    }
  } else if (!isLivePos && livePaper?.id != null && Number(b.trailedStopLoss) > 0
    && Math.abs(Number(b.trailedStopLoss) - Number(livePaper.stopLoss || 0)) > 1e-9
    && now - rt.lastPaperSlAt >= SUPER_AGENT_PAPER_SL_MIN_MS
    && typeof paper.updatePaperTradeStopLoss === 'function') {
    // Restart/divergence repair: book row and paper mirror must agree.
    rt.lastPaperSlAt = now;
    try { paper.updatePaperTradeStopLoss(livePaper.id, b.trailedStopLoss, b.execMarket || b.market || null); } catch { /* non-fatal */ }
  }

  // LIVE exchange SL/TP sync — throttled to ~2s (the 3s backstop uses 4.5s).
  // v21.28.0 [F5]: an accepted push with an unverified read-back sets a 60s
  // cooldown — retrying every tick would stack create_tpsl orders.
  if (isLivePos && typeof pp.liveUpdateSl === 'function'
    && (deepEval.slTrailed || b.slSyncPending || b.tpSyncPending || trailAction === 'TP2_EXTENDED')
    && !(Number(b.slNextRetryAt) > now)
    && now - rt.lastExchangeAt >= SUPER_AGENT_EXCHANGE_SYNC_MIN_MS) {
    rt.lastExchangeAt = now;
    try {
      const slRes = await pp.liveUpdateSl({
        ...b,
        stopLoss: Number(b.trailedStopLoss ?? b.stopLoss) || 0,
        takeProfit: syncTargetTpSA,
      });
      if (slRes?.ok) {
        if (Number(b.trailedStopLoss ?? b.stopLoss) > 0) b.lastExchangeSl = Number(b.trailedStopLoss ?? b.stopLoss);
        if (syncTargetTpSA > 0) b.lastExchangeTp = syncTargetTpSA;
        b.slSyncPending = false;
        b.tpSyncPending = false;
        b.slNextRetryAt = 0;
        b.slLastSyncError = null;
      } else {
        // Never claim a tighter stop than the exchange actually accepted.
        b.slSyncPending = true;
        b.slNextRetryAt = now + (Number(slRes?.retryAfterMs) > 0 ? Number(slRes.retryAfterMs) : 60_000);
        b.slLastSyncError = String(slRes?.error || slRes?.readBackError || 'exchange SL unverified').slice(0, 180);
      }
    } catch (e) {
      b.slSyncPending = true;
      b.slNextRetryAt = now + 60_000;
      b.slLastSyncError = String(e?.message || e).slice(0, 180);
    }
  }

  // ---- state machine + telemetry ----
  if (b.t1Hit || tp1Booked) b.superAgentState = 'TP1_SECURED';
  else if (b.superAgentState !== 'MONITORING') b.superAgentState = 'MONITORING';
  b.superAgentLastTickAt = now;

  if (prevStage && deepEval.stageCode !== prevStage && now - rt.lastLogAt >= SUPER_AGENT_LOG_MIN_MS) {
    rt.lastLogAt = now;
    _logEvent('super-stage', `🤖 SUPER AGENT ${b.symbol} ${b.side}: ${deepEval.stageCode} @ ${ltp} (${deepEval.currentR}R) — ${deepEval.stageLabel}`);
  }
  _superAgentPersist(false);

  return {
    ...baseOut,
    ok: true,
    side: b.side,
    state: b.superAgentState,
    action: tp1Booked ? 'TP1_PARTIAL_BOOKED' : (smartPartialBooked ? 'SMART_PARTIAL_BOOKED' : trailAction),
    closed: false,
    currentR: deepEval.currentR,
    peakR: deepEval.peakR,
    ltp,
    tp1Hit: Boolean(b.t1Hit),
    tp2Hit: Boolean(deepEval.tp2Hit),
    preTp1Trail: deepEval.preTp1Trail || null,
    smartSlTrail: deepEval.smartSlTrail || null,
    adverseConfirmed,
    trendPct: Number.isFinite(Number(input.trendPct)) ? Number(input.trendPct) : 0,
    trendAdverse: input.trendAdverse === true,
    velocityPct: Number(input.velocityPct) || 0,
  };
}

/**
 * Open AUTO-engine rows for the tick router. Deliberately does NOT run the
 * deep monitor / persist — it is a cheap read called on every registry sync.
 */
export function getAutoTradeSuperAgentOpenTrades() {
  const cfg = loadMtfAutoConfig();
  const st = _loadState();
  return st.book
    .filter(b => b && b.status === 'OPEN' && isGenuinelyTradedEntry(b, cfg))
    .filter(b => b.autoTrade === true || b.openedBy === 'AUTO' || b.flipEntry === true)
    .map(b => ({
      symbol: String(b.symbol || '').toUpperCase(),
      market: String(b.market || '').toUpperCase(),
      execMarket: String(b.execMarket || b.market || 'FUTURES').toUpperCase(),
      side: normalizeSide(b.side) || String(b.side || '').toUpperCase(),
      entry: Number(b.entry) || 0,
      t1: Number(b.t1) || 0,
      t2: Number(b.t2) || 0,
      stopLoss: Number(b.trailedStopLoss ?? b.stopLoss) || 0,
      initialStopLoss: Number(b.initialStopLoss ?? b.stopLoss) || 0,
      directionVerified: b.directionVerified === true,
      executionMode: b.executionMode || 'PAPER',
      paperId: b.paperId ?? null,
      openedAt: Number(b.openedAt) || 0,
      holdMin: Number(b.holdMin) || null,
      superAgentState: b.superAgentState || 'ARMED',
      superAgentIdleReason: b.superAgentIdleReason || null,
      ltp: Number(b.ltp) || 0,
      currentR: Number(b.currentR) || 0,
      peakR: Number(b.peakR) || 0,
      atrPct: Number(b.atrPct) || null,
    }));
}

/**
 * Latest CLOSED row for a symbol/market. Shared by the IDLE stamp and the tick
 * router's close-reason lookup.
 */
function _latestClosedBookRow(st, symbol, market = null) {
  const sym = String(symbol || '').toUpperCase();
  if (!sym) return null;
  let target = null;
  for (const b of st.book) {
    if (!b || String(b.symbol || '').toUpperCase() !== sym) continue;
    if (market && String(b.market || '').toUpperCase() !== String(market).toUpperCase()) continue;
    if (b.status !== 'CLOSED') continue;
    if (!target || Number(b.closedAt || b.openedAt || 0) >= Number(target.closedAt || target.openedAt || 0)) target = b;
  }
  return target;
}

/**
 * v21.26.1: the tick router's IDLE telemetry needs the REAL close reason for
 * closes that happened outside mtfAutoSuperAgentManage (exchange SL/TP fill,
 * manual close). Without this, `lastAction` (often SL_TRAILED) was logged as
 * the reason while the book row correctly said EXCHANGE_POSITION_CLOSED.
 */
export function getAutoTradeSuperAgentCloseReason(symbol, market = null) {
  const target = _latestClosedBookRow(_loadState(), symbol, market);
  if (!target) return null;
  return target.closeReason || target.superAgentIdleReason || null;
}

/**
 * Called by the tick router when a trade disappears from the open book. Stamps
 * the CLOSED row so the UI/API can show "agent returned to IDLE" even when the
 * close came from the paper engine / exchange sync (not from the agent itself).
 */
export function markAutoTradeSuperAgentIdle({ symbol, market = null, reason = 'TRADE_CLOSED', state = 'IDLE', at = Date.now() } = {}) {
  const target = _latestClosedBookRow(_loadState(), symbol, market);
  if (!target) return false;
  // Never clobber a precise reason already stamped by the close path
  // (e.g. EXCHANGE_POSITION_CLOSED) with the router's generic fallback.
  const nextReason = target.superAgentIdleReason || reason;
  if (target.superAgentState === state && target.superAgentIdleReason === nextReason) return true;
  target.superAgentState = state;
  target.superAgentIdleReason = nextReason;
  target.superAgentIdleAt = Number(at) || Date.now();
  _superAgentPersist(true);
  return true;
}

/**
 * v21.51.0 [TICKET GEOMETRY INVARIANT — every book lane]:
 * A wrong-side stop is not a bad signal, it is an impossible ticket. LIVE me
 * ye instant stop-out hai; PAPER me deep monitor pehle hi tick par
 * protective-close kar deta hai (0.1–3.9s exits ka wahi source). `paperTrading`
 * apni validation me ise reject karta hai, par manual board lane
 * (`recordLiveMtfBoardTrade`) seedha book me push karta tha — isliye ye guard
 * har lane ke liye yahan hai.
 *
 * @returns {string|null} error text (null = geometry OK)
 */
export function ticketGeometryError({ side, entry, stopLoss, initialStopLoss = null, t1, t2 } = {}) {
  const e = Number(entry);
  const sl = Number(stopLoss);
  const initSl = Number(initialStopLoss);
  const a = Number(t1);
  const b = Number(t2);
  if (!(e > 0) || !(sl > 0)) return `entry/SL missing (entry ${entry} · SL ${stopLoss})`;
  const tol = Math.max(1e-9, Math.abs(e - (initSl > 0 ? initSl : sl)) * 1e-4);
  const checkSl = initSl > 0 ? initSl : sl;
  if (side === 'LONG') {
    if (!(checkSl < e - tol)) return `LONG stop ${checkSl} is not below entry ${e}`;
    if (initSl > 0 && sl < initSl - tol) return `LONG trailed stop ${sl} loosened below initial ${initSl}`;
    if (a > 0 && !(a > e)) return `LONG T1 ${a} is not above entry ${e}`;
    if (a > 0 && b > 0 && !(b >= a)) return `LONG T2 ${b} is below T1 ${a}`;
  } else if (side === 'SHORT') {
    if (!(checkSl > e + tol)) return `SHORT stop ${checkSl} is not above entry ${e}`;
    if (initSl > 0 && sl > initSl + tol) return `SHORT trailed stop ${sl} loosened above initial ${initSl}`;
    if (a > 0 && !(a < e)) return `SHORT T1 ${a} is not below entry ${e}`;
    if (a > 0 && b > 0 && !(b <= a)) return `SHORT T2 ${b} is above T1 ${a}`;
  } else {
    return `invalid side "${side}"`;
  }
  return null;
}

/**
 * v21.22.0: Registers a direct live MTF Dual Board order (/api/ai/mtf-dual/live)
 * into the Auto-Trade Deep Monitor book so 15s Signal Recheck & Deep Monitor
 * track its SL trailing, TP1/TP2 progress, and reversal profit-booking in real time.
 */
export function recordLiveMtfBoardTrade(item = {}) {
  const cfg = loadMtfAutoConfig();
  _rollDayIfNeeded();
  const st = _loadState();
  const sym = normalizeLinkSymbol(item.symbol, item.market || 'CRYPTO');
  if (!sym) return null;
  const isPaperExec = String(item.executionMode || 'LIVE').toUpperCase() === 'PAPER';
  const execMode = isPaperExec ? 'PAPER' : 'LIVE';
  // v21.23.13 [SIDE HONESTY — "pakka LONG/SHORT" doctrine]: deep-monitor rows
  // pe silent `|| 'LONG'` default = wrong-side book-keeping ka vector (ek
  // missing side poora SHORT trade LONG ki tarah manage hota — SL polarity
  // inverted). v21.25.0: shared strict vocabulary + unknown pe LOUD THROW.
  const sideNorm = normalizeSide(item.side);
  if (!sideNorm) {
    throw new Error(`recordLiveMtfBoardTrade: invalid side "${item.side}" for ${sym} - LONG/SHORT (ya BUY/SELL) required; silent default v21.23.13 se mana hai (direction-honesty)`);
  }
  const directionCertificate = buildDirectionCertificate({
    symbol: sym,
    market: item.market || 'CRYPTO',
    side: sideNorm,
    activePos: item.activePos ?? item.positionAmt,
    entry: item.entry,
    stopLoss: item.stopLoss,
    t1: item.t1,
    t2: item.t2,
    requireTargets: false,
    directionVerified: item.directionVerified === true,
    source: 'record-live-board-trade',
  });
  const rawBookMarket = String(item.market || 'CRYPTO').toUpperCase();
  const isSimBook = rawBookMarket === 'GLOBALFUTURES' || rawBookMarket === 'EQUITY_SIM';
  const isUsdBook = !isSimBook && rawBookMarket !== 'INDIA';
  const bookMarket = isSimBook ? 'GLOBALFUTURES' : isUsdBook ? 'CRYPTO' : 'INDIA';
  const execMarket = isSimBook ? 'GLOBALFUTURES' : isUsdBook ? 'FUTURES' : 'INDIA';
  const bookCcy = isSimBook ? 'USDC' : isUsdBook ? 'USDT' : 'INR';
  const now = Date.now();
  const existing = st.book.find(b => b.status === 'OPEN' && b.symbol === sym && b.market === bookMarket);
  if (existing) {
    // v21.23.12 [RE-ANCHOR LIFECYCLE RESET]: existing OPEN row par re-anchor
    // sirf LEVELS (entry/SL/T1/T2/qty) update karta tha — side/peakPrice/
    // t1Hit/openedAt/deepMonitorStage/stage-label PURANE row ke rehte the.
    // Do money-class failure: (a) stale t1Hit=true + purana peakPrice →
    // naye LIVE entry par deep monitor turant Stage-4/5 lock → entry ke
    // kuch second baad hi software market-close (fee-loss churn), aur purana
    // openedAt 90s LIVE close-grace firewall ko disarm karta tha; (b) side
    // flip (purana row LONG, naya order SHORT) → SHORT exchange position
    // LONG ki tarah manage hoti — SL-hit logic inverted, wrong-side SL push.
    // Ab naye order ke saath poori lifecycle fresh re-anchors hoti hai.
    //
    // v21.25.3 [RE-ANCHOR MONEY BOOKKEEPING]: levels update hone ke baad
    // derived money fields (risk/notional/margin/dayKey/fee-floor) purane
    // lifecycle ke rehte the. Isse Phase-0 audit stale risk dikhata tha,
    // open-notional budget under-count hota tha (naya bada order cap se
    // bahar), aur fee-aware reversal purane entry ka fee floor use karta
    // tha. Ab har derived field naye entry/qty/SL/fx/leverage se recompute
    // hota hai — naye-row path ke SAME contract se.
    const fxRate = clampN(item.fx ?? cfg.inrPerUsdt, 40, 150, 106);
    const walletINR = Number(item.walletINR) > 0
      ? Number(item.walletINR)
      : (Number(existing.walletINR) > 0 ? Number(existing.walletINR) : (Number(cfg.walletAmountINR) || 10000));
    const leverage = Number(item.leverage) > 0
      ? Number(item.leverage)
      : (Number(existing.leverage) > 0 ? Number(existing.leverage) : computeMtfWalletLeverage(walletINR, cfg));
    const w95 = computeWallet95Deployment({
      walletINR,
      leverage,
      fxRate,
      deployPct: cfg.walletDeployPct ?? 100,
      cfg,
    });
    const deployedWalletINR = Number(item.deployedWalletINR) > 0
      ? Number(item.deployedWalletINR)
      : w95.deployedWalletINR;
    const buyingPowerINR = Number(item.buyingPowerINR) > 0
      ? Number(item.buyingPowerINR)
      : w95.buyingPowerINR;

    existing.executionMode = execMode;
    existing.traded = true;
    existing.fullControl = true;
    existing.side = sideNorm;
    // v21.23.14 [SIM DESK HONESTY]: re-anchored rows must also update their
    // execution domain; a GLOBALFUTURES equity paper row used to keep the old
    // CRYPTO/FUTURES/USDT mapping and lose its quote on the next tick.
    existing.market = bookMarket;
    existing.execMarket = execMarket;
    existing.ccy = bookCcy;
    existing.fxUsed = isUsdBook ? fxRate : null;
    existing.peakPrice = Number(item.entry) > 0 ? Number(item.entry) : (Number(existing.entry) > 0 ? Number(existing.entry) : null);
    existing.t1Hit = false;
    // v21.28.0 [F2]: new lifecycle = fresh TP1 partial latch/telemetry.
    existing.t1PartialBooked = false;
    existing.t1PartialBookedAt = null;
    existing.t1PartialQty = null;
    existing.t1PartialOrderId = null;
    existing.t1PartialVerified = null;
    existing.t1PartialVerifyPending = false;
    existing.t1PartialNextRetryAt = 0;
    existing.t1PartialLastError = null;
    existing.t1PartialAmbiguous = false;
    existing.qtyAfterTp1 = null;
    existing.openedAt = now;
    existing.deepMonitorStage = 'STAGE_0_INITIAL_GUARD';
    existing.deepMonitorLabel = isPaperExec ? 'Stage 0 · Paper Direction Test · SL Auto-Trail Ready' : 'Stage 0 · Initial SL Guard (Full Control)';
    // v21.26.0: re-anchored lifecycle = fresh agent lifecycle.
    existing.superAgentState = 'ARMED';
    existing.superAgentIdleReason = null;
    existing.superAgentTickCount = 0;
    existing.superAgentLastTickAt = null;
    existing.superAgentActions = [];
    existing.superAgentExitPendingAt = 0;
    existing.trendStatus = `📡 ${sideNorm === 'SHORT' ? 'BEARISH' : 'BULLISH'} LIVE WATCH (+0.00R)`;
    existing.closeReason = null;
    existing.closedAt = null;
    existing.pnl = null;
    existing.syncError = null;
    // New lifecycle = new quota provenance. A manual click re-anchoring an
    // AUTO row must not keep eating the auto-engine daily quota.
    existing.openedBy = item.openedBy || 'MANUAL';
    existing.autoTrade = item.autoTrade === true;
    existing.autoEngine = item.autoEngine === true;
    if (Number(item.superScore)) existing.score = Number(item.superScore);
    if (item.tier) existing.tier = item.tier;
    if (Number(item.holdMin) > 0) existing.holdMin = Number(item.holdMin);
    if (item.mode) existing.mode = item.mode;
    // Mode provenance: never carry the previous lifecycle's mirror/order ids
    // into the new one. A PAPER re-anchor used to keep liveOrderId/livePositionId
    // (isLiveSessionEntry then treated the practice row as real money); a LIVE
    // re-anchor could keep a closed paper mirror id. Both are cleared here and
    // only the current mode's ids are stamped.
    if (isPaperExec) {
      existing.openedInLiveMode = false;
      existing.paperId = item.paperId ?? `PAPER_${sym}_${now}`;
      existing.liveOrderId = null;
      existing.livePositionId = null;
    } else {
      existing.openedInLiveMode = true;
      existing.paperId = item.paperId ?? null;
      existing.liveOrderId = item.orderId ?? null;
      existing.livePositionId = item.positionId ?? null;
    }
    existing.activePos = item.activePos ?? item.positionAmt ?? null;
    if (Number(item.entry) > 0) existing.entry = Number(item.entry);
    if (Number(item.qty) > 0) {
      existing.qty = Number(item.qty);
      existing.originalQty = Number(item.qty);
    }
    if (Number(item.stopLoss) > 0) {
      existing.stopLoss = Number(item.stopLoss);
      existing.initialStopLoss = Number(item.stopLoss);
      existing.trailedStopLoss = Number(item.stopLoss);
    } else {
      // No fresh SL supplied: the re-anchored lifecycle must still start from
      // a coherent guard, not a stale trailed level from the old trade.
      existing.initialStopLoss = existing.stopLoss;
      existing.trailedStopLoss = existing.stopLoss;
    }
    if (Number(item.t1) > 0) existing.t1 = Number(item.t1);
    if (Number(item.t2) > 0) existing.t2 = Number(item.t2);
    // v21.51.0 [GEOMETRY GUARD] — re-anchor bhi ek naya lifecycle hai; wrong-side
    // stop ko book me le jana hi mana hai (LIVE instant stop-out / PAPER 1-tick
    // protective close). Fail = koi mutation nahi, loud log.
    {
      const geoErr = ticketGeometryError({
        side: sideNorm, entry: existing.entry, stopLoss: existing.stopLoss,
        t1: existing.t1, t2: existing.t2,
      });
      if (geoErr) {
        _logEvent('geometry-reject', `${sym} ${sideNorm} re-anchor REJECTED — ${geoErr}`);
        return null;
      }
    }
    // The re-anchored order carries its own native TP/SL. Reset rolling-TP2
    // and sync state so a stale "pending" flag from the previous lifecycle
    // cannot re-arm an old target/stop on the new position.
    existing.tpSyncPending = false;
    existing.slSyncPending = false;
    existing.lastExchangeTp = execMode === 'LIVE' && Number(existing.t2) > 0 ? Number(existing.t2) : null;
    existing.lastExchangeSl = execMode === 'LIVE' && Number(existing.stopLoss) > 0 ? Number(existing.stopLoss) : null;
    existing.t2Extensions = 0;
    existing.lastTpExtendAt = null;
    existing.bookedPnl = 0;
    existing.smartTrail = null;
    // Re-anchor is a fresh manual/auto order, not a UC flip-reverse row.
    existing.flipEntry = false;
    existing.flippedFrom = null;
    existing.leverage = leverage;
    existing.walletINR = Math.round(w95.walletTotalINR);
    existing.walletDeployPct = w95.walletDeployPct;
    existing.deployedWalletINR = +deployedWalletINR.toFixed(2);
    existing.deployedWalletUSDT = isUsdBook ? +(deployedWalletINR / fxRate).toFixed(4) : w95.deployedWalletUSDT;
    existing.buyingPowerINR = +buyingPowerINR.toFixed(2);
    existing.buyingPowerUSDT = isUsdBook ? +(buyingPowerINR / fxRate).toFixed(4) : w95.buyingPowerUSDT;
    existing.orderSide = sideNorm === 'LONG' ? 'buy' : 'sell';

    const nextEntry = Number(existing.entry) || 0;
    const nextQty = Number(existing.qty) || 0;
    const nextSl = Number(existing.stopLoss) || 0;
    const riskPerUnit = Math.abs(nextEntry - nextSl);
    existing.marginINR = +(nextQty * nextEntry * (isUsdBook ? fxRate : 1) / leverage).toFixed(2);
    existing.marginUsdt = isUsdBook ? +(nextQty * nextEntry / leverage).toFixed(4) : null;
    existing.riskINR = +(nextQty * riskPerUnit * (isUsdBook ? fxRate : 1)).toFixed(2);
    existing.riskUsdt = isUsdBook ? +(nextQty * riskPerUnit).toFixed(4) : null;
    existing.notional = +(nextQty * nextEntry * (isUsdBook ? fxRate : 1)).toFixed(2);
    existing.notionalUsdt = isUsdBook ? +(nextQty * nextEntry).toFixed(4) : null;
    existing.feeBreakevenPrice = feeBreakevenFloor({ entry: nextEntry, side: sideNorm, market: execMarket });
    existing.dayKey = dayKeyFor(execMarket, new Date(now));

    existing.directionCertificate = buildDirectionCertificate({
      symbol: sym,
      market: bookMarket,
      side: sideNorm,
      activePos: item.activePos ?? item.positionAmt,
      entry: existing.entry,
      stopLoss: existing.initialStopLoss ?? existing.stopLoss,
      t1: existing.t1,
      t2: existing.t2,
      requireTargets: false,
      directionVerified: item.directionVerified === true,
      source: 'record-live-board-trade',
    });
    // A real LIVE re-anchor is a fresh execution — count it exactly like the
    // new-row path. PAPER practice clicks never consume the quota.
    if (!isPaperExec) st.dayCount += 1;
    st.perSymbolLast[sym] = now;
    _persistState();
    return existing;
  }
  const entry = Number(item.entry) || 0;
  const sl = Number(item.stopLoss) || 0;
  const t1 = Number(item.t1) || 0;
  const t2 = Number(item.t2) || 0;
  const qty = Number(item.qty) || 1;
  // v21.51.0 [GEOMETRY GUARD — manual board lane]: the ledger's 3 wrong-side
  // stop rows (BTC/AVAX/XRP LONG with the stop ABOVE entry) came through this
  // path, which pushed straight into the book. An impossible ticket is never
  // bookable, whatever the lane.
  {
    const geoErr = ticketGeometryError({ side: sideNorm, entry, stopLoss: sl, t1, t2 });
    if (geoErr) {
      _logEvent('geometry-reject', `${sym} ${sideNorm} manual board entry REJECTED — ${geoErr}`);
      throw new Error(`recordLiveMtfBoardTrade: ${geoErr} (geometry invariant)`);
    }
  }
  const fxRate = clampN(item.fx ?? cfg.inrPerUsdt, 40, 150, 102);
  const leverage = Number(item.leverage) || computeMtfWalletLeverage(item.walletINR || cfg.walletAmountINR, cfg);
  const w95 = computeWallet95Deployment({
    walletINR: item.walletINR || cfg.walletAmountINR,
    leverage,
    fxRate,
    deployPct: cfg.walletDeployPct ?? 100,
    cfg,
  });
  const feeBePrice = feeBreakevenFloor({ entry, side: sideNorm, market: execMarket });
  const riskPerUnit = Math.abs(entry - sl);
  const rec = {
    paperId: item.paperId ?? (isPaperExec ? `PAPER_${sym}_${now}` : null),
    liveOrderId: item.orderId ?? null,
    livePositionId: item.positionId ?? null,
    executionMode: execMode,
    traded: true,
    fullControl: true,
    openedInLiveMode: !isPaperExec,
    // v21.25.1: manual board click provenance — PAPER clicks practice hain,
    // auto quota consume nahi karte. Caller explicit `openedBy:'AUTO'` bhej
    // sakta hai (e.g. future auto path reusing this recorder).
    openedBy: item.openedBy || 'MANUAL',
    autoTrade: item.autoTrade === true,
    symbol: sym,
    market: bookMarket,
    execMarket,
    ccy: bookCcy,
    fxUsed: isUsdBook ? fxRate : null,
    side: sideNorm,
    orderSide: sideNorm === 'LONG' ? 'buy' : 'sell',
    activePos: item.activePos ?? item.positionAmt ?? null,
    directionCertificate,
    score: item.superScore ?? 85,
    tier: item.tier || 'ELITE',
    mode: item.mode || cfg.mode || 'INTRADAY',
    holdMin: Number(item.holdMin) || cfg.holdMin || 45,
    entry,
    stopLoss: sl,
    initialStopLoss: sl,
    trailedStopLoss: sl,
    peakPrice: entry,
    t1,
    t2,
    closeAtTp1: cfg.closeAtTp1 !== false,
    lastExchangeTp: execMode === 'LIVE' ? ((cfg.closeAtTp1 !== false && t1 > 0) ? t1 : (t2 > 0 ? t2 : null)) : null,
    lastExchangeSl: execMode === 'LIVE' && sl > 0 ? sl : null,
    slSyncPending: false,
    tpSyncPending: false,
    qty,
    leverage,
    walletINR: Math.round(w95.walletTotalINR),
    walletDeployPct: w95.walletDeployPct,
    deployedWalletINR: w95.deployedWalletINR,
    deployedWalletUSDT: w95.deployedWalletUSDT,
    buyingPowerINR: w95.buyingPowerINR,
    buyingPowerUSDT: w95.buyingPowerUSDT,
    feeBreakevenPrice: feeBePrice,
    deepMonitorStage: 'STAGE_0_INITIAL_GUARD',
    deepMonitorLabel: isPaperExec ? 'Stage 0 · Paper Direction Test · SL Auto-Trail Ready' : 'Stage 0 · Initial SL Guard (Full Control)',
    trendStatus: `📡 ${sideNorm === 'SHORT' ? 'BEARISH' : 'BULLISH'} LIVE WATCH (+0.00R)`,
    marginINR: +(qty * entry * (isUsdBook ? fxRate : 1) / leverage).toFixed(2),
    marginUsdt: isUsdBook ? +(qty * entry / leverage).toFixed(4) : null,
    riskINR: +(qty * riskPerUnit * (isUsdBook ? fxRate : 1)).toFixed(2),
    riskUsdt: isUsdBook ? +(qty * riskPerUnit).toFixed(4) : null,
    notional: +(qty * entry * (isUsdBook ? fxRate : 1)).toFixed(2),
    notionalUsdt: isUsdBook ? +(qty * entry).toFixed(4) : null,
    openedAt: now,
    dayKey: dayKeyFor(execMarket),
    status: 'OPEN',
    closeReason: null,
    closedAt: null,
    pnl: null,
    drivers: [isPaperExec ? 'Paper Direction Follow-Through Test + Ultra-Fast SL Trail' : 'Direct Live Order (100% Wallet + Full Position Control)'],
  };
  st.book.push(rec);
  // v21.23.13 [PAPER-QUOTA POISONING CURE]: manual PAPER board clicks auto
  // engine ka daily trade-quota (dayCount) consume karte the — 5 paper test
  // clicks = paper-mode quota (5) khatam = AUTO engine baaki din structurally
  // dead, jabki ek bhi AUTO trade nahi hua tha ('auto trade lag hi nahi raha'
  // complaint ka ek seedha vector). Ab quota sirf REAL executions khate hain:
  // manual LIVE click (real-money budget) + mtfAutoTick ki apni entry path
  // (wahan apna stx.dayCount += 1 hai). Manual PAPER click = practice,
  // budget nahi.
  if (!isPaperExec) st.dayCount += 1;
  st.perSymbolLast[sym] = now;
  _persistState();
  _logEvent(
    isPaperExec ? 'paper-entry' : 'live-entry',
    `${execMode} ORDER REGISTERED IN DEEP MONITOR: ${sym} ${rec.side} @ ${entry} · SL ${sl} · T1 ${t1} · T2 ${t2} · ${leverage}x (${w95.walletDeployPct}% Wallet ₹${w95.deployedWalletINR})`
  );
  return rec;
}

export function recordPaperMtfBoardTrade(item = {}) {
  return recordLiveMtfBoardTrade({ ...item, executionMode: 'PAPER' });
}

/** Test/auth hook — full reset (config bhi). */
export function __resetMtfAutoForTests(seed = null) {
  _cfg = null;
  _state = null;
  _mtfAutoTickInFlight = false;
  _bootedAt = Date.now();
  _deepMonitorHb = _freshDeepMonitorHb();
  _restoredFromDurable = false;
  _restoredConfigFromDurable = false;
  _restoredStateFromDurable = false;
  _cfgSavedAt = null;
  _bootPersistenceReady = true;
  if (_bootPersistenceTimer) { clearTimeout(_bootPersistenceTimer); _bootPersistenceTimer = null; }
  _lastBoardRowSeenMap.clear(); // v21.23.10: board-rotation snapshot cache bhi module state hai
  _sweepPriceHistory.clear(); // v21.56+: sweep velocity history bhi module state hai
  _lastPullbackHeldLogAt.clear();
  _superAgentExitLocks.clear();
  _superAgentRuntime.clear();
  _superAgentLastPersistAt = 0;
  __resetDirectionLocksForTests();
  // v21.35.3 [PRO-LEVEL RECHECK — PRODUCTION FILE GUARD]: a test hook that
  // `delete process.env.MTF_AUTO_DATA_DIR`s in afterAll leaks the env back to
  // the module default, and _dataDir() then silently resolves to the REAL
  // server/data — so this helper used to unlink (and seed-write over) the
  // LIVE auto-trading config + state. The in-memory reset above still applies
  // unconditionally; the destructive/seeded FILE ops below are suppressed
  // when we're on the production dir, so a leaked env var can no longer wipe
  // live trading state. Normal hermetic tests (MTF_AUTO_DATA_DIR = temp) are
  // unaffected.
  const onProduction = _dataDir() === DATA_DIR;
  if (!onProduction) {
    try { fs.unlinkSync(CFG_FILE()); } catch { /* absent */ }
    try { fs.unlinkSync(STATE_FILE()); } catch { /* absent */ }
  }
  if (seed?.config) {
    // v21.29.0 [R2 TEST FIXTURE]: suites that seed `executionMode:'live'` are
    // explicitly testing live execution, so they also imply the operator's
    // typed risk acknowledgement unless the test says otherwise (pass
    // riskCapsAcknowledged:false to test the blocker itself). Production is
    // never affected — this helper is test-only.
    const seeded = { ...MTF_AUTO_DEFAULTS, ...seed.config, desks: { ...MTF_AUTO_DEFAULTS.desks, ...(seed.config.desks || {}) } };
    if (String(seeded.executionMode || '').toLowerCase() === 'live') {
      if (seed.config.riskCapsAcknowledged === undefined) {
        seeded.riskCapsAcknowledged = true;
        seeded.riskCapsAckPhrase = RISK_ACK_PHRASE;
        seeded.riskCapsAckAt = seeded.riskCapsAckAt || Date.now();
      } else if (seed.config.riskCapsAcknowledged === true && !seeded.riskCapsAckPhrase) {
        seeded.riskCapsAckPhrase = RISK_ACK_PHRASE;
      }
    }
    _cfg = _sanitizeCfg(seeded);
    if (!onProduction) _save(CFG_FILE(), _cfg);
  }
  if (seed?.state) { _state = { day: seed.state.day ?? null, dayCount: seed.state.dayCount ?? 0, perSymbolLast: seed.state.perSymbolLast || {}, failedLiveAttempts: seed.state.failedLiveAttempts || {}, shadowStats: seed.state.shadowStats || {}, book: seed.state.book || [], events: [], lastTick: null }; if (!onProduction) _save(STATE_FILE(), _state); }
}
