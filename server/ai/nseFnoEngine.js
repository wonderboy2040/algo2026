import { optionBlock } from './executionPrecision.js';
// ============================================================
// server/ai/nseFnoEngine.js — v21.53 ANGEL ONE NSE F&O ENGINE
// ------------------------------------------------------------
// Dedicated Auto Live & Paper execution engine + 100ms batched
// SSE stream for NIFTY (Weekly Tue / NFO) & SENSEX (Weekly Thu / BFO).
//
// Execution Modes:
//   • PAPER mode -> routes to `paperTrading.js` (`assetKind: 'OPTION'`),
//                   real-time Angel WS / live-chain MTM, T1 50%+BE,
//                   14:30 IST expiry square-off, 15:10 IST EOD.
//   • LIVE mode  -> Angel One SmartAPI `NFO` / `BFO` order execution
//                   (API Key + Client Code + MPIN + TOTP, typed "LIVE"
//                   arm, fresh live chain gate, fill verify via getOrderBook,
//                   protective STOPLOSS_LIMIT order, 10s/tick watcher,
//                   double-sell prevention, 14:30 / 15:15 square-off).
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { loadJSON, saveJSON } from '../lib/store.js';
import { loadConfig, todayIST } from './coindcxOrders.js';
import {
  angelConnected,
  angelFeedEnabled,
  angelOrderStatus,
  angelCancelOrder,
  angelPositions,
  angelPlaceFnoOrder,
  angelPrivate,
  ensureAngelWeeklyChainSubscribed,
  ingestAngelParsedTick,
  resolveAngelOptionContract,
  angelPublicStatus,
  angelFunds,
  angelScripMasterStatus,
  getAngelContractTick,
  getAngelHubSnapshot,
  getAngelTick,
  getAngelWeeklyOptionContracts,
  refreshAngelOptionTicksIfIdle,
  refreshAngelSpotTicksIfIdle,
  startAngelFeed,
  subscribeAngelTicks,
  watchAngelOptionContracts,
} from './angelOne.js';
import { fetchNSEOptionChain, fetchBSEOptionChain, isNseOpen } from './data.js';
import { getOptionsDesk, daysToExpiry } from './optionsDesk.js';
import { liveIndexLabs, buildNseFnoBoard, getCachedNseFnoBoard, computeOptionCostEstimate, NSE_FNO_INDICES } from './nseFnoBoard.js';
import * as paperMod from '../intraday/paperTrading.js';
import { evaluatePreTp1NoLossTrail } from './preTp1Trail.js';
import { evaluateAdverseProtectiveExit } from './tradeGuards.js';
import { isNseMarketOpen, istDayKey, istMinutes, freshEntriesAllowedFor } from '../intraday/time.js';

const openPaperTrade = (...args) => paperMod.openPaperTrade(...args);
const getPaperSummary = (...args) => paperMod.getPaperSummary(...args);
const _paperFn = (name) => (
  paperMod && Object.prototype.hasOwnProperty.call(paperMod, name) && typeof paperMod[name] === 'function'
    ? paperMod[name]
    : null
);

const CFG_FILE = 'nse-fno-config.json';
const STATE_FILE = 'nse-fno-state.json';

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const istDateStr = (ts) => (ts != null ? istDayKey(new Date(ts)) : istDayKey());

function _storeRead(filename, fallback) {
  const scratch = process.env.NSE_FNO_SCRATCH;
  if (scratch) {
    try {
      const p = path.join(path.resolve(scratch), filename);
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch { /* fall through to fallback */ }
    return JSON.parse(JSON.stringify(fallback));
  }
  return loadJSON(filename, fallback);
}

function _storeWrite(filename, value) {
  const scratch = process.env.NSE_FNO_SCRATCH;
  if (scratch) {
    const dir = path.resolve(scratch);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, filename), JSON.stringify(value, null, 2));
    return;
  }
  saveJSON(filename, value);
}

export const DEFAULT_NSE_FNO_CFG = {
  enabled: false,
  mode: 'paper', // 'paper' | 'live'
  liveArmedAt: null,
  underlyings: { NIFTY: true, SENSEX: true },
  lotsPerTrade: 1,
  manualWalletINR: 0,   // operator-entered free margin when Angel rms/limits is blocked (0 = unset)
  manualWalletAt: null,
  maxOpenPositions: 2,
  maxPerUnderlying: 1,
  dailyMaxTrades: 6,
  dailyMaxLossINR: 5000,
  maxOrderNotionalINR: 25000,
  minAiScore: 80,
  requireStrongBoard: true,
  allowPaperOnModelChain: false,
  sensexLiveReadyGate: true, // Bot Lab live-ready proof gate for SENSEX paper entries (false = operator opt-out, normal minAiScore floor)
  cooldownMin: 15,
  postSlLockoutMin: 30,          // 🔒 Post-SL lockout — same underlying+side, measured from EXIT time (max of cooldownMin vs this)
  productType: 'INTRADAY', // 'INTRADAY' | 'MARGIN' (-> CARRYFORWARD on Angel One)
  trailEnabled: true,
  sniperMode: true,             // 🎯 SNIPER ON — tick-by-tick Angel WS entry & fast exit monitor
  preTp1Trail: 'enforce',       // 🔒 SL-TRAIL ON — 'enforce' | 'off' (pre-TP1 no-loss + stepped profit trail)
  adverseProtectiveExit: 'enforce', // 🛡 APX ON ('enforce') | ⚪ shadow — 2026-12-25: paper audit, 17 FNO_GUARD + 1 APX_CUT ₹-thousands bleed from -1R bleed; enforce cuts confirmed-contra red trades at -0.35R/-0.22R never-green
  ucFlipReverse: true,          // 🔁 UC-FLIP ON — confirmed opposite Strong Signal flips & reverses
  profitBookPerLotINR: 600,     // 💰 Manual Profit Book ₹/lot (0 = OFF, default ₹600/lot in ₹500–700 zone)
  // 🧾 FEE-AWARE COST GATE: entry block if round-trip charges > this fraction
  // of 1R (per-lot SL risk). Ledger: INDIA cost/risk avg 142.7% of 1R.
  // 0.30 = hard gate; 0 = OFF (legacy: score cap 76 only).
  maxEntryCostR: 0.30,
  // v21.58 [TREND-FLIP PAUSE]: when the index trend (SuperTrend 5m/15m
  // + VWAP side + trendFollow.dir) flips against the card's side, NEW
  // entries pause for flipPauseMin — a trend flip is a regime change,
  // not a retest. 0 = OFF (legacy). Persisted value 10 in prod config.
  flipPauseMin: 10,
};

export const FLIP_PAUSE_DEFAULT_MIN = 10;
export const FLIP_PAUSE_MAX_MIN = 60;
/**
 * Pure trend-flip pause decision (unit-testable, no I/O).
 * A flip = spot on the OPPOSITE side of the ST(5m) line AND VWAP from
 * the card's side (same ultra-fast test as the spot invalidation
 * guard), OR the board's trendFollow.dir explicitly opposite.
 * Returns { paused, reason, freshFlip } — freshFlip is true when a
 * SuperTrend 5m/15m freshFlip flag is set (entry window is widest
 * right at the flip).
 */
export function fnoTrendFlipPause(candidate, indexSnap, opts = {}) {
  const pauseMin = Number(opts.pauseMin);
  if (!(pauseMin > 0) || !candidate || !indexSnap) return { paused: false, reason: null, freshFlip: false };
  const sideSign = String(candidate.type || '').toUpperCase() === 'PE' ? -1 : 1;
  const ml = indexSnap?.marketLab;
  const st5 = ml?.indicators?.superTrend5m;
  const st15 = ml?.indicators?.superTrend15m;
  const spot = Number(indexSnap?.spot) > 0 ? Number(indexSnap.spot) : null;
  const vwap = Number(ml?.vwap) > 0 ? Number(ml.vwap) : null;
  const freshFlip = Boolean(st5?.freshFlip || st15?.freshFlip);
  const st5Line = Number(st5?.line) > 0 ? Number(st5.line) : null;
  const bothOpposite = spot != null && st5Line != null && vwap != null && (
    (sideSign === 1 && spot < st5Line * 0.9997 && spot < vwap * 0.9997)
    || (sideSign === -1 && spot > st5Line * 1.0003 && spot > vwap * 1.0003)
  );
  const tfDir = Number(ml?.trendFollow?.dir) || 0;
  const tfOpposite = tfDir !== 0 && tfDir === -sideSign && ml?.trendFollow?.isChop !== true;
  if (!bothOpposite && !tfOpposite) return { paused: false, reason: null, freshFlip };
  return {
    paused: true,
    reason: bothOpposite
      ? `trend flip: spot ${spot} opposite ST(5m) ${st5Line} & VWAP ${vwap} — entries paused ${pauseMin}m`
      : `trend flip: trendFollow.dir ${tfDir} opposite ${sideSign === 1 ? 'CE' : 'PE'} — entries paused ${pauseMin}m`,
    freshFlip,
  };
}

function defaultState(day = istDateStr()) {
  return {
    day,
    autoTradesToday: 0,
    liveEntriesToday: 0,
    paperEntriesToday: 0,
    lastRunAt: 0,
    lastDecision: null,
    cooldowns: {},
    exitCooldowns: {},
    setupResets: {},
    flipPauses: {},
    livePositions: [],
    events: [],
  };
}

let _lockChain = Promise.resolve();
// Live-order circuit breaker: when Angel One rejects a placeOrder for a
// persistent account-level reason (unregistered IP, insufficient
// margin), the sniper retries every ~2.5s and floods LIVE_FAILED.
// Pause live attempts for LIVE_BREAKER_MS after such a reject; entry
// is blocked at the top of _openLiveOption while the breaker is open.
let _liveBreakerUntil = 0;
let _liveBreakerReason = null;
const LIVE_BREAKER_MS = 5 * 60_000;
function _liveBreakerOpen() { return Date.now() < _liveBreakerUntil; }
function _tripLiveBreaker(reason) {
  _liveBreakerUntil = Date.now() + LIVE_BREAKER_MS;
  _liveBreakerReason = String(reason || 'unknown').slice(0, 120);
}
function _isPersistentLiveReject(msg) {
  // Angel unregistered-IP is AG7002 (message variants seen: "IP address
  // is not registered" / "not a registered IP" / "unregistered IP").
  return /AG7002|AG1031|AG8002|not a registered IP|unregistered IP|IP address (is )?not registered|insufficient margin|session expired/i.test(String(msg || ''));
}

function _withLock(fn) {
  const next = _lockChain.then(fn);
  _lockChain = next.then(() => {}, () => {});
  return next;
}

export function loadNseFnoConfig() {
  const raw = _storeRead(CFG_FILE, {});
  return {
    ...DEFAULT_NSE_FNO_CFG,
    ...(raw && typeof raw === 'object' ? raw : {}),
    underlyings: {
      ...DEFAULT_NSE_FNO_CFG.underlyings,
      ...(raw?.underlyings && typeof raw.underlyings === 'object' ? raw.underlyings : {}),
    },
  };
}

export function saveNseFnoConfig(cfg) {
  _storeWrite(CFG_FILE, cfg);
  return cfg;
}

export function loadNseFnoState() {
  const today = istDateStr();
  const s = _storeRead(STATE_FILE, defaultState(today));
  const base = {
    ...defaultState(today),
    ...(s && typeof s === 'object' ? s : {}),
    cooldowns: (s?.cooldowns && typeof s.cooldowns === 'object') ? s.cooldowns : {},
    exitCooldowns: (s?.exitCooldowns && typeof s.exitCooldowns === 'object') ? s.exitCooldowns : {},
    setupResets: (s?.setupResets && typeof s.setupResets === 'object') ? s.setupResets : {},
    flipPauses: (s?.flipPauses && typeof s.flipPauses === 'object') ? s.flipPauses : {},
    livePositions: Array.isArray(s?.livePositions) ? s.livePositions : [],
    events: Array.isArray(s?.events) ? s.events.slice(-80) : [],
  };
  if (base.day !== today) {
    base.day = today;
    base.autoTradesToday = 0;
    base.liveEntriesToday = 0;
    base.paperEntriesToday = 0;
    base.cooldowns = {};
    base.exitCooldowns = {};
    base.setupResets = {};
    base.flipPauses = {};
  }
  return base;
}

export function saveNseFnoState(state) {
  const trimmed = {
    ...state,
    events: Array.isArray(state.events) ? state.events.slice(-80) : [],
  };
  _storeWrite(STATE_FILE, trimmed);
  return trimmed;
}

function pushEvent(state, evt) {
  state.events.push({
    at: Date.now(),
    day: istDateStr(),
    ...evt,
  });
  if (state.events.length > 80) state.events = state.events.slice(-80);
}

export function updateNseFnoConfig(patch = {}) {
  const cur = loadNseFnoConfig();
  const next = {
    ...cur,
    underlyings: { ...cur.underlyings },
  };
  if (patch.underlyings && typeof patch.underlyings === 'object') {
    for (const u of NSE_FNO_INDICES) {
      if (typeof patch.underlyings[u] === 'boolean') {
        next.underlyings[u] = patch.underlyings[u];
      }
    }
  }
  const numClamp = (key, min, max, fallback) => {
    if (patch[key] == null) return;
    const v = Number(patch[key]);
    if (Number.isFinite(v)) next[key] = Math.max(min, Math.min(max, Math.round(v)));
    else if (fallback != null) next[key] = fallback;
  };
  numClamp('lotsPerTrade', 1, 25);
  if (patch.manualWalletINR != null) {
    const v = Number(patch.manualWalletINR);
    if (Number.isFinite(v)) { next.manualWalletINR = Math.max(0, Math.min(10_000_000, Math.round(v))); next.manualWalletAt = Date.now(); }
  }
  numClamp('maxOpenPositions', 1, 6);
  numClamp('maxPerUnderlying', 1, 3);
  numClamp('dailyMaxTrades', 1, 30);
  numClamp('flipPauseMin', 0, FLIP_PAUSE_MAX_MIN);
  numClamp('dailyMaxLossINR', 500, 500_000);
  numClamp('maxOrderNotionalINR', 1000, 1_000_000);
  numClamp('minAiScore', 60, 95);
  numClamp('cooldownMin', 1, 120);
  // maxEntryCostR is a float (0..1 R); clamp manually.
  if (patch.maxEntryCostR != null) {
    const v = Number(patch.maxEntryCostR);
    if (Number.isFinite(v)) next.maxEntryCostR = Math.max(0, Math.min(1, v));
  }
  numClamp('postSlLockoutMin', 0, 240);

  if (typeof patch.requireStrongBoard === 'boolean') next.requireStrongBoard = patch.requireStrongBoard;
  if (typeof patch.allowPaperOnModelChain === 'boolean') next.allowPaperOnModelChain = patch.allowPaperOnModelChain;
  if (typeof patch.sensexLiveReadyGate === 'boolean') next.sensexLiveReadyGate = patch.sensexLiveReadyGate;
  if (typeof patch.sniperMode === 'boolean') next.sniperMode = patch.sniperMode;
  if (typeof patch.ucFlipReverse === 'boolean') next.ucFlipReverse = patch.ucFlipReverse;
  if (patch.preTp1Trail !== undefined) {
    const pt = String(patch.preTp1Trail).trim().toLowerCase();
    const on = pt === 'enforce' || pt === 'on' || pt === 'true' || patch.preTp1Trail === true;
    next.preTp1Trail = on ? 'enforce' : 'off';
    next.trailEnabled = on;
  } else if (typeof patch.trailEnabled === 'boolean') {
    next.trailEnabled = patch.trailEnabled;
    next.preTp1Trail = patch.trailEnabled ? 'enforce' : 'off';
  }
  if (patch.adverseProtectiveExit !== undefined) {
    const apx = String(patch.adverseProtectiveExit).trim().toLowerCase();
    next.adverseProtectiveExit = (apx === 'enforce' || apx === 'on' || apx === 'true' || patch.adverseProtectiveExit === true)
      ? 'enforce'
      : 'shadow';
  }
  if (patch.profitBookPerLotINR != null) {
    const pv = Number(patch.profitBookPerLotINR);
    if (Number.isFinite(pv)) {
      next.profitBookPerLotINR = pv <= 0 ? 0 : Math.max(50, Math.min(100_000, Math.round(pv)));
    }
  }
  if (patch.productType === 'INTRADAY' || patch.productType === 'MARGIN') next.productType = patch.productType;

  if (patch.mode === 'paper') {
    next.mode = 'paper';
    next.liveArmedAt = null;
  } else if (patch.mode === 'live') {
    const phrase = String(patch.liveConfirmPhrase || '').trim().toUpperCase();
    if (phrase !== 'LIVE' && !(cur.mode === 'live' && cur.liveArmedAt)) {
      return { ok: false, error: 'LIVE mode arm karne ke liye exact "LIVE" type karo' };
    }
    if (!angelConnected()) {
      return { ok: false, error: 'LIVE mode requires Angel One SmartAPI connected first' };
    }
    const globalCfg = loadConfig();
    if (globalCfg.killSwitch) {
      return { ok: false, error: 'Global Kill Switch ON hai — pehle Kill Switch OFF karo' };
    }
    next.mode = 'live';
    next.liveArmedAt = cur.liveArmedAt || Date.now();
    next.requireStrongBoard = true;
    if (next.minAiScore < 80) next.minAiScore = 80;
  }

  if (typeof patch.enabled === 'boolean') {
    if (patch.enabled && next.mode === 'live' && (!angelConnected() || !next.liveArmedAt)) {
      return { ok: false, error: 'Auto Live ON karne se pehle Angel One connect karke LIVE arm karo' };
    }
    next.enabled = patch.enabled;
  }

  saveNseFnoConfig(next);
  return { ok: true, config: next };
}

export function toggleNseFnoAuto(body = {}) {
  const cur = loadNseFnoConfig();
  const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : !cur.enabled;
  return updateNseFnoConfig({
    ...body,
    enabled: nextEnabled,
  });
}

// Entry-time quote-quality thresholds (NSE F&O priority #1). Active-session
// WS/batch option ticks must carry a fresh EXCHANGE time and agree with the
// REST chain reference; stale/off-market prints (e.g. #445 SENSEX 83800 CE
// entering at 681 then collapsing to 582 in 34s) are rejected at fill.
const ENTRY_MAX_TICK_EXCH_AGE_MS = Math.max(5_000, Number(process.env.NSE_FNO_ENTRY_MAX_TICK_AGE_MS) || 25_000);
const ENTRY_MAX_QUOTE_DIVERGENCE_PCT = Math.max(2, Math.min(25, Number(process.env.NSE_FNO_ENTRY_MAX_QUOTE_DIVERGENCE_PCT) || 8));

async function _fetchOptionChainQuote(underlying, strike, optType, expiry) {
  try {
    const expOpt = expiry ? { expiry } : {};
    const raw = underlying === 'SENSEX'
      ? await fetchBSEOptionChain('SENSEX', expOpt)
      : await fetchNSEOptionChain(underlying || 'NIFTY', expOpt);
    if (!raw?.ok || !Array.isArray(raw.rows)) return null;
    if (expiry && raw.expiry && raw.expiry !== expiry) return null;
    const row = raw.rows.find(r => Math.round(Number(r.strike)) === Math.round(Number(strike)));
    if (!row) return null;
    const leg = optType === 'PE' ? row.PE : row.CE;
    const ltp = Number(leg?.ltp);
    if (!Number.isFinite(ltp) || ltp <= 0) return null;
    return {
      ltp,
      iv: Number(leg?.iv) || null,
      oi: Number(leg?.oi) || null,
      spot: Number(raw.spot) || null,
      source: raw.source || (underlying === 'SENSEX' ? 'bse' : 'nse'),
      expiry: raw.expiry || expiry,
    };
  } catch {
    return null;
  }
}

/**
 * Live option contract quote.
 * `opts.forEntry` enables entry-time quote-quality validation:
 *   • WS/batch tick ka `exchangeTime` active session me <= ENTRY_MAX_TICK_EXCH_AGE_MS
 *   • tick LTP REST chain reference se <= ENTRY_MAX_QUOTE_DIVERGENCE_PCT% diverge na kare
 * Rejected tick use nahi hota — fresh getLtpData ya REST chain fallback chalti hai;
 * koi clean quote na mile to `{ ltp: 0, qualityRejected: true, error }` return hota
 * hai jise entry call sites SKIP karte hain. Watchers/marks (`forEntry` false/absent)
 * pehle jaise har fresh-received tick use karte hain — exit logic kabhi quote
 * validation se block nahi hota.
 */
async function fetchLiveOptionContractQuote(underlying, strike, optType, expiry, tradingSymbol = null, opts = {}) {
  const activeMarket = isNseMarketOpen() || isNseOpen();
  const wsMaxAgeMs = activeMarket ? 6_000 : 15_000;
  const forEntry = opts?.forEntry === true;
  const maxExchAgeMs = activeMarket ? ENTRY_MAX_TICK_EXCH_AGE_MS : Math.max(ENTRY_MAX_TICK_EXCH_AGE_MS, 120_000);
  let chainQuote = null;
  let chainTried = false;
  const getChainQuote = async () => {
    if (!chainTried) {
      chainTried = true;
      chainQuote = await _fetchOptionChainQuote(underlying, strike, optType, expiry).catch(() => null);
    }
    return chainQuote;
  };
  let rejectReason = null;
  const validateEntryTick = async (tick, label) => {
    if (!forEntry) return { ok: true, quality: 'UNFILTERED' };
    const exch = Number(tick?.exchangeTime) || 0;
    let ageMs = exch > 0 ? Date.now() - exch : NaN;
    if (!Number.isFinite(ageMs) || ageMs > maxExchAgeMs || ageMs < -10_000) {
      return {
        ok: false,
        reason: !Number.isFinite(ageMs)
          ? `${label} tick has no exchange time (freshness unverified)`
          : `stale ${label} tick (exchange age ${Math.max(0, Math.round(ageMs / 1000))}s > ${Math.round(maxExchAgeMs / 1000)}s)`,
      };
    }
    const cq = await getChainQuote();
    // Chain validation can itself take longer than the exchange freshness window.
    ageMs = Date.now() - exch;
    if (ageMs > maxExchAgeMs || ageMs < -10_000) {
      return { ok: false, reason: `stale ${label} tick after chain validation (${ageMs}ms)` };
    }
    if (cq && cq.ltp > 0) {
      const divPct = (Math.abs(Number(tick.ltp) - cq.ltp) / cq.ltp) * 100;
      if (divPct > ENTRY_MAX_QUOTE_DIVERGENCE_PCT) {
        return {
          ok: false,
          reason: `${label} tick LTP ₹${tick.ltp} diverges ${divPct.toFixed(1)}% from chain ₹${cq.ltp} (max ${ENTRY_MAX_QUOTE_DIVERGENCE_PCT}%)`,
        };
      }
      return { ok: true, quality: 'OK', exchangeAgeMs: ageMs, divergencePct: divPct };
    }
    // REST chain reference unavailable — fresh exchange-timed tick acceptable.
    return { ok: true, quality: 'OK_UNVERIFIED_CHAIN', exchangeAgeMs: ageMs };
  };

  // Priority 1: Live tick-by-tick Angel One WebSocket 2.0 stream
  if (angelFeedEnabled()) {
    const wsTick = getAngelContractTick({ underlying, expiry, strike, optType, tradingSymbol }, wsMaxAgeMs);
    if (wsTick && wsTick.ltp > 0) {
      const qv = await validateEntryTick(wsTick, 'WS');
      if (qv.ok) {
        return {
          ltp: wsTick.ltp,
          iv: null,
          oi: null,
          source: wsTick.source || 'angel-ws',
          expiry,
          tradingSymbol: wsTick.tradingSymbol || tradingSymbol || null,
          exchangeTime: Number(wsTick.exchangeTime) || null,
          exchangeAgeMs: qv.exchangeAgeMs ?? null,
          divergencePct: qv.divergencePct ?? null,
          quality: qv.quality,
        };
      }
      rejectReason = qv.reason;
    }
    // Priority 1.5: Subscribe + instant SmartAPI live option LTP fallback (batch quote / getLtpData)
    try {
      const resolved = await resolveAngelOptionContract({ underlying, expiry, strike, optType, tradingSymbol }).catch(() => null);
      if (resolved) {
        watchAngelOptionContracts([resolved]);
        if (typeof refreshAngelOptionTicksIfIdle === 'function') {
          await refreshAngelOptionTicksIfIdle([resolved], 2_000).catch(() => 0);
        }
        const afterBatch = getAngelContractTick({ underlying, expiry, strike, optType, tradingSymbol: resolved.tradingSymbol }, 10_000);
        if (afterBatch && afterBatch.ltp > 0) {
          const bv = await validateEntryTick(afterBatch, 'Batch');
          if (bv.ok) {
            return {
              ltp: afterBatch.ltp,
              iv: null,
              oi: null,
              source: afterBatch.source || 'angel-ltp',
              expiry: resolved.expiry || expiry,
              tradingSymbol: resolved.tradingSymbol,
              exchangeTime: Number(afterBatch.exchangeTime) || null,
              exchangeAgeMs: bv.exchangeAgeMs ?? null,
              divergencePct: bv.divergencePct ?? null,
              quality: bv.quality,
            };
          }
          rejectReason = rejectReason || bv.reason;
        }
        if (angelConnected() && typeof angelPrivate === 'function') {
          const ltpRes = await angelPrivate('/rest/secure/angelbroking/order/v1/getLtpData', {
            method: 'POST',
            body: {
              exchange: resolved.exchange,
              tradingsymbol: resolved.tradingSymbol,
              symboltoken: String(resolved.token),
            },
          }).catch(() => null);
          const ltpPx = Number(ltpRes?.ltp);
          let useLtpPx = ltpPx > 0;
          let ltpDivPct = null;
          if (useLtpPx && forEntry) {
            const cq = await getChainQuote();
            if (cq && cq.ltp > 0) {
              ltpDivPct = (Math.abs(ltpPx - cq.ltp) / cq.ltp) * 100;
              if (ltpDivPct > ENTRY_MAX_QUOTE_DIVERGENCE_PCT) {
                useLtpPx = false;
                rejectReason = rejectReason || `getLtpData LTP ₹${ltpPx} diverges ${ltpDivPct.toFixed(1)}% from chain ₹${cq.ltp}`;
              }
            }
          }
          if (useLtpPx) {
            if (typeof ingestAngelParsedTick === 'function') {
              const exchType = resolved.exchangeType || (resolved.exchange === 'BFO' ? 4 : 2);
              ingestAngelParsedTick({
                mode: 2,
                exchangeType: exchType,
                token: String(resolved.token),
                ltp: ltpPx,
                open: Number(ltpRes?.open) || ltpPx,
                high: Number(ltpRes?.high) || ltpPx,
                low: Number(ltpRes?.low) || ltpPx,
                prev: Number(ltpRes?.close) || ltpPx,
                vol: 0,
                t: Math.floor(Date.now() / 1000),
                tMs: Date.now(),
                source: 'angel-ltp',
              });
            }
            return {
              ltp: ltpPx,
              iv: null,
              oi: null,
              source: 'angel-ltp',
              expiry: resolved.expiry || expiry,
              tradingSymbol: resolved.tradingSymbol,
              exchangeTime: Date.now(),
              exchangeAgeMs: forEntry ? 0 : null,
              divergencePct: ltpDivPct,
              quality: forEntry ? 'OK_REST_LTP' : 'UNFILTERED',
            };
          }
        }
      }
    } catch { /* fall through to exchange chain */ }
  }
  // Priority 2: Direct exchange NSE / BSE option chain REST snapshot (pass `{ expiry }` options obj!)
  const cq = await getChainQuote();
  if (cq) {
    return {
      ...cq,
      exchangeTime: null,
      exchangeAgeMs: null,
      divergencePct: null,
      quality: forEntry ? 'CHAIN_FALLBACK' : 'UNFILTERED_CHAIN',
    };
  }
  if (forEntry && rejectReason) {
    return {
      ltp: 0,
      qualityRejected: true,
      error: `Entry quote quality failed for ${underlying} ${strike} ${optType}: ${rejectReason}`,
      source: 'quality-reject',
    };
  }
  return null;
}

const SL_LIKE_CLOSE_RE = /(?:\bSL\b|SL[-_ ]?(?:L\b|HIT|TRAIL)|STOP[- ]?LOSS)/i;

function _isSlLikeCloseReason(reason) {
  return SL_LIKE_CLOSE_RE.test(String(reason || ''));
}

/** Stamp the EXIT moment for a closed F&O trade (cooldown from exit, not entry). */
function _stampExitCooldown(state, mode, underlying, optType, reason) {
  const u = String(underlying || '').toUpperCase();
  const ot = String(optType || '').toUpperCase();
  if (!u || !ot) return;
  if (!state.exitCooldowns || typeof state.exitCooldowns !== 'object') state.exitCooldowns = {};
  const key = `${mode === 'live' ? 'live' : 'paper'}:${u}|${ot}`;
  const sl = _isSlLikeCloseReason(reason);
  state.exitCooldowns[key] = {
    at: Date.now(),
    sl,
    reason: String(reason || '').slice(0, 120),
  };
  // v21.54 [FRESH-SETUP RESET]: ANY exit invalidates any earlier reset —
  // re-entry now needs a new setup to appear AFTER this exit. (Manual
  // closes used to leave a stale reset stamp, so the reset gate passed
  // on the very same card seconds after the user closed it.)
  if (!state.setupResets || typeof state.setupResets !== 'object') state.setupResets = {};
  delete state.setupResets[key];
}

// ============================================================
// v21.54 [RISK CAPS — audit fix]
// Evidence: dailyMaxLossINR=₹1,000 was never enforced in PAPER mode; single
// trades carried ₹915–₹2,836 SL risk (up to 2.8× the daily cap), and NIFTY +
// SENSEX could both be open at once with correlated directional exposure.
// Hard rules now applied to BOTH paper & live auto entries:
//   • daily loss cap: realized net day P&L ≤ −dailyMaxLossINR → no new entries
//   • per-trade SL risk ≤ 50% of dailyMaxLossINR
//   • combined open SL risk ≤ 75% of dailyMaxLossINR
//   • NIFTY & SENSEX share ONE correlated bucket ('INDIA_INDEX')
// ============================================================
export const FNO_RISK_LIMITS = Object.freeze({
  perTradeFrac: 0.50,
  combinedOpenRiskFrac: 0.75,
  correlatedBucket: Object.freeze({ NIFTY: 'INDIA_INDEX', SENSEX: 'INDIA_INDEX' }),
});

/**
 * Wallet source resolution (pure, unit-testable): live API wallet
 * (angelFunds) wins; when Angel rms/limits is WAF-blocked, fall back to
 * the operator-entered manualWalletINR. Returns a normalized
 * { ok, available, used, net, source, fetchedAt } or null.
 */
export function resolveFnoWallet(cfg, apiWallet = null) {
  if (apiWallet?.ok && Number(apiWallet.available) > 0) {
    return { ...apiWallet, source: 'angel-rms-limits' };
  }
  const manual = Number(cfg?.manualWalletINR);
  if (Number.isFinite(manual) && manual > 0) {
    return { ok: true, available: manual, used: null, net: manual, source: 'manual', fetchedAt: cfg?.manualWalletAt || null };
  }
  // No API wallet and no manual wallet → UNVERIFIED. Callers that
  // authorize real orders (e.g. _openLiveOption) must fail CLOSED on
  // this; the old seed fallback sized live lots against invented funds
  // (maxOrderNotionalINR is a CAP, not a balance). Status display still
  // surfaces `available: 0 / source: 'seed'` so the UI shows the cap
  // as an estimate, never as real money.
  return { ok: false, available: 0, used: null, net: null, source: 'seed', fetchedAt: null };
}
export function computeFnoRiskCaps(cfg = {}) {
  const daily = Math.max(0, Number(cfg?.dailyMaxLossINR) || 0);
  return {
    dailyMaxLossINR: daily,
    perTradeMaxRiskINR: +(daily * FNO_RISK_LIMITS.perTradeFrac).toFixed(2),
    combinedOpenRiskMaxINR: +(daily * FNO_RISK_LIMITS.combinedOpenRiskFrac).toFixed(2),
  };
}

export function fnoCorrelatedBucket(symbol) {
  const u = String(symbol || '').toUpperCase();
  return FNO_RISK_LIMITS.correlatedBucket[u] || u;
}

/** Worst-case SL loss in INR for a candidate option BUY (premium long). */
export function computeFnoCandidateRiskINR(candidate, lots = 1) {
  const l = Math.max(1, Number(lots) || 1);
  const entry = Number(candidate?.entry) || 0;
  const sl = Number(candidate?.stopLoss) || 0;
  const lotSize = Number(candidate?.lotSize) || 1;
  const fromLevels = Math.max(0, entry - sl) * lotSize * l;
  if (fromLevels > 0) return +fromLevels.toFixed(2);
  const perLot = Number(candidate?.perLotRisk);
  return Number.isFinite(perLot) && perLot > 0 ? +(perLot * l).toFixed(2) : 0;
}

/** Sum of open-position INITIAL SL risk (₹) for live or paper rows. */
export function computeFnoOpenRiskINR(openRows = [], mode = 'paper') {
  let total = 0;
  for (const p of Array.isArray(openRows) ? openRows : []) {
    if (!p) continue;
    if (mode === 'live') {
      const entry = Number(p.entryPrice) || Number(p.entry) || 0;
      const sl = Number(p.initialSl ?? p.initialStopLoss ?? p.sl ?? p.stopLoss) || 0;
      const qty = Number(p.qty) || 0;
      total += Math.max(0, entry - sl) * qty;
    } else {
      const entry = Number(p.entry) || Number(p.entryPrice) || 0;
      const sl = Number(p.initialStopLoss ?? p.initialSl ?? p.stopLoss ?? p.sl) || 0;
      const lot = Number(p.lotSize) || 1;
      const lots = Number(p.qty) || 1;
      total += Math.max(0, entry - sl) * lot * lots;
    }
  }
  return +total.toFixed(2);
}

/** Realized NET P&L (₹) of today's closed auto/paper NSE F&O option trades. */
export function computePaperFnoDayNetPnl(closedToday = []) {
  let net = 0;
  for (const t of Array.isArray(closedToday) ? closedToday : []) {
    if (!t || t.assetKind !== 'OPTION') continue;
    const u = String(t.underlying || '').toUpperCase();
    if (u !== 'NIFTY' && u !== 'SENSEX') continue;
    if (!String(t.source || '').toLowerCase().startsWith('nse-fno')) continue;
    const netPnl = Number(t.netPnl);
    net += Number.isFinite(netPnl) ? netPnl : (Number(t.realizedPnl) || 0);
  }
  return +net.toFixed(2);
}

// v21.56+ [PAPER AUTO GATES — LEDGER-MEASURED]: pure gate helpers, shared
// by the auto-pick loop (inline) and unit tests. The 22-trade ledger
// favoured ≥90 (net +₹2,576 vs <90 −₹7,494) — but the floor is now
// OPERATOR-OWNED: minAiScore in config is honoured as-is (clamped
// 40–99). The earlier hard 90 floor made tab edits to 80 silently
// ineffective ("minScore 90" stayed in decisions) — operator choice
// wins; the deep-SL ≤30% gate (11 deep stops netted −₹6,716 vs 11
// shallow stops +₹1,799) stays hard for PAPER. LIVE keeps its own
// 80 hard floor.
export const FNO_PAPER_MIN_SCORE = 80; // default only — config.minAiScore rules
export const FNO_PAPER_MAX_SL_PCT = 30;
export function fnoAutoMinScore(cfg = {}) {
  if (cfg?.mode === 'live') return Math.max(80, Number(cfg.minAiScore) || 80);
  const v = Number(cfg.minAiScore);
  return Number.isFinite(v) ? Math.min(99, Math.max(40, v)) : FNO_PAPER_MIN_SCORE;
}
export function fnoPaperSlPctOk(candidate, cfg = {}) {
  if (cfg?.mode !== 'paper') return true;
  const entry = Number(candidate?.entry);
  const sl = Number(candidate?.stopLoss);
  if (!(entry > 0) || !(sl > 0)) return true;
  return Math.abs(entry - sl) / entry * 100 <= FNO_PAPER_MAX_SL_PCT;
}
// v21.57+ [BOT-LAB LIVE-READY GATE]: Bot Lab (fno-backtest) is the
// proof layer for F&O strategies — a symbol with ZERO live-ready
// strategies has no strategy with IS + OOS + fold-stability proof.
// SENSEX currently has 0 live-ready (best: 1d donchian, IS avgR −0.36,
// OOS +0.27 only on the last fold — luck, not edge), so PAPER auto
// entries for SENSEX are BLOCKED until a strategy earns live-ready
// status (or the operator opts out with SENSEX_MIN_SCORE=0 /
// FNO_SENSEX_NO_LIVE_READY=0). Live mode is unaffected (operator-armed).
// Reads the persisted fno-backtest-latest.json — never a fresh
// backtest on the entry path.
export const FNO_SENSEX_MIN_SCORE = 95;
export function fnoSensexLiveReadyGateEnabled(cfg = {}) {
  if (cfg?.mode !== 'paper') return false;
  if (cfg?.sensexLiveReadyGate === false) return false; // operator opt-out via UI config
  const env = String(process.env.FNO_SENSEX_NO_LIVE_READY || '').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(env)) return false;
  return true;
}
function _fnoSensexLiveReady() {
  try {
    const latest = loadJSON('fno-backtest-latest.json', null, { readOnly: true });
    const sensex = (latest?.runs || []).find((r) => r.symbol === 'SENSEX');
    if (!sensex) return null; // unknown — never invent a proof state
    return (sensex.liveReady || []).length > 0;
  } catch { return null; }
}
export function fnoSensexPaperScoreFloor(cfg = {}) {
  if (!fnoSensexLiveReadyGateEnabled(cfg)) return FNO_PAPER_MIN_SCORE;
  const env = String(process.env.FNO_SENSEX_MIN_SCORE || '').trim();
  if (env) {
    const floor = Number(env);
    if (Number.isFinite(floor) && floor > 0) return Math.max(FNO_PAPER_MIN_SCORE, floor);
    return FNO_PAPER_MIN_SCORE; // explicit 0 / invalid → operator opted out
  }
  if (_fnoSensexLiveReady() === true) return FNO_PAPER_MIN_SCORE; // proven — normal floor
  if (_fnoSensexLiveReady() === null) return FNO_SENSEX_MIN_SCORE; // unknown → strict 95, never fully block
  return null; // no live-ready proof → blocked (null = no floor passes)
}

/**
 * v21.54 cooldown + fresh-setup decision.
 * Time lockout (cooldownMin; SL-like exits use max(cooldownMin, postSlLockoutMin))
 * is necessary but NOT sufficient after an SL: the same underlying+side must
 * also show a fresh setup RESET (the qualifying board setup was absent at
 * least once after the SL exit) before auto re-entry is allowed again.
 */
function _fnoCooldownDecision(state, cfg, symbol, optType, nowMs = Date.now()) {
  const mode = cfg.mode === 'live' ? 'live' : 'paper';
  const u = String(symbol || '').toUpperCase();
  const ot = String(optType || '').toUpperCase();
  const key = `${mode}:${u}|${ot}`;
  const cooldownMs = (Number(cfg.cooldownMin) || DEFAULT_NSE_FNO_CFG.cooldownMin) * 60_000;
  const postSlMin = cfg.postSlLockoutMin == null ? DEFAULT_NSE_FNO_CFG.postSlLockoutMin : (Number(cfg.postSlLockoutMin) || 0);
  const postSlMs = Math.max(0, postSlMin) * 60_000;
  let blockedUntil = 0;
  const slExitTimes = [];
  const exitTimes = [];

  const entryStamp = Number(state.cooldowns?.[key]) || 0;
  if (entryStamp > 0) blockedUntil = Math.max(blockedUntil, entryStamp + cooldownMs);

  const stamped = state.exitCooldowns?.[key];
  if (stamped && Number(stamped.at) > 0) {
    const sl = stamped.sl === true || _isSlLikeCloseReason(stamped.reason);
    const wait = sl ? Math.max(cooldownMs, postSlMs) : cooldownMs;
    blockedUntil = Math.max(blockedUntil, Number(stamped.at) + wait);
    exitTimes.push(Number(stamped.at));
    if (sl) slExitTimes.push(Number(stamped.at));
  }

  const applyExit = (closedAtRaw, reason) => {
    const closedAt = typeof closedAtRaw === 'number' ? closedAtRaw : Date.parse(String(closedAtRaw || ''));
    if (!Number.isFinite(closedAt) || closedAt <= 0) return;
    const sl = _isSlLikeCloseReason(reason);
    const wait = sl ? Math.max(cooldownMs, postSlMs) : cooldownMs;
    blockedUntil = Math.max(blockedUntil, closedAt + wait);
    exitTimes.push(closedAt);
    if (sl) slExitTimes.push(closedAt);
  };

  if (mode === 'paper') {
    let closed = [];
    try { closed = getPaperSummary()?.closedToday || []; } catch { closed = []; }
    for (const t of closed) {
      if (!t || t.assetKind !== 'OPTION') continue;
      if (String(t.underlying || '').toUpperCase() !== u) continue;
      if (String(t.optType || '').toUpperCase() !== ot) continue;
      if (!String(t.source || '').toLowerCase().startsWith('nse-fno')) continue;
      applyExit(t.closedAt, t.closeReason);
    }
  } else {
    for (const p of state.livePositions || []) {
      if (!p || p.status !== 'CLOSED') continue;
      if (String(p.underlying || '').toUpperCase() !== u) continue;
      if (String(p.optType || '').toUpperCase() !== ot) continue;
      applyExit(p.closedAt, p.closeReason);
    }
  }
  const latestSlExitAt = slExitTimes.length ? Math.max(...slExitTimes) : 0;
  const latestExitAt = exitTimes.length ? Math.max(...exitTimes) : 0;
  const resetAt = Number(state.setupResets?.[key]) || 0;
  // Reset gate applies to ANY exit (SL or manual), not only SL exits:
  // a manual close of the same setup must also require a fresh setup
  // before re-entry, else the board re-fires the identical card seconds
  // after the user closed it. (Live 2026-12-24: manual closes never
  // stamped setupResets, so the reset gate never evaluated.)
  const needsReset = latestExitAt > 0 && !(resetAt >= latestExitAt);
  const timeBlocked = blockedUntil > nowMs;
  const resetBlocked = !timeBlocked && needsReset;
  return {
    key, mode, underlying: u, optType: ot,
    blocked: timeBlocked || resetBlocked,
    timeBlocked,
    resetBlocked,
    blockedUntil,
    latestSlExitAt,
    resetAt,
    needsReset,
  };
}

function _isNseFnoCooldownBlocked(state, cfg, symbol, optType, nowMs = Date.now()) {
  return _fnoCooldownDecision(state, cfg, symbol, optType, nowMs).blocked;
}

/** True when the board currently carries a qualifying setup for symbol+side. */
function _hasQualifyingSetupForSide(trades, cfg, symbol, optType) {
  const mode = cfg.mode === 'live' ? 'live' : 'paper';
  // Same floor as the pick loop (v21.56+): a <90 paper card must not
  // count as a "fresh setup" that clears a post-SL reset.
  const minScore = fnoAutoMinScore(cfg);
  return (Array.isArray(trades) ? trades : []).some((c) => {
    if (!c || c.symbol !== symbol || c.type !== optType) return false;
    if (mode === 'live') {
      if (!c.strongBoardQualified || !c.liveEligibleNow) return false;
    } else {
      if (cfg.requireStrongBoard && !c.strongBoardQualified) return false;
      if (!cfg.allowPaperOnModelChain && !c.liveChain) return false;
      if (!c.paperEligibleNow) return false;
    }
    return Number.isFinite(Number(c.fusedScore)) && Number(c.fusedScore) >= minScore;
  });
}

/**
 * Observe post-SL resets: once a side has NO qualifying board setup, mark the
 * reset so a later fresh appearance may trade again (still subject to time
 * lockout). Returns true when state was mutated.
 */
function _observeFnoSetupResets(state, cfg, trades, nowMs = Date.now()) {
  let changed = false;
  for (const u of NSE_FNO_INDICES) {
    for (const ot of ['CE', 'PE']) {
      const dec = _fnoCooldownDecision(state, cfg, u, ot, nowMs);
      if (!dec.needsReset) continue;
      // Still showing the same qualifying setup → no reset yet.
      if (_hasQualifyingSetupForSide(trades, cfg, u, ot)) continue;
      if (!state.setupResets || typeof state.setupResets !== 'object') state.setupResets = {};
      state.setupResets[dec.key] = nowMs;
      changed = true;
    }
  }
  return changed;
}

function livePositionsDayRealizedPnl(state) {
  const today = istDateStr();
  let pnl = 0;
  for (const p of state.livePositions || []) {
    if (p.day !== today && (!p.closedAt || istDateStr(p.closedAt) !== today)) continue;
    if (p.status === 'CLOSED') pnl += Number(p.netPnlINR ?? p.pnlINR ?? 0);
    else if (Number(p.bookedPnlINR)) pnl += Number(p.bookedPnlINR);
  }
  return r2(pnl) || 0;
}

/**
 * Unified risk-cap gate for an auto F&O entry (paper OR live):
 * daily loss cap, per-trade SL risk cap, and combined correlated open-risk cap.
 */
function _evaluateFnoEntryRisk({
  cfg, mode, candidate, lots = 1, openRows = [], paperClosedToday = [], state = null,
}) {
  const caps = computeFnoRiskCaps(cfg);
  const riskINR = computeFnoCandidateRiskINR(candidate, lots);
  const dayPnl = mode === 'live'
    ? livePositionsDayRealizedPnl(state || {})
    : computePaperFnoDayNetPnl(paperClosedToday);
  if (caps.dailyMaxLossINR > 0 && dayPnl <= -caps.dailyMaxLossINR) {
    return {
      ok: false, code: 'daily-loss-cap', riskINR, dayPnlINR: dayPnl, caps,
      reason: `${mode === 'live' ? 'Live' : 'Paper'} F&O daily loss cap hit (day net ₹${dayPnl} ≤ −₹${caps.dailyMaxLossINR})`,
    };
  }
  if (riskINR > caps.perTradeMaxRiskINR) {
    return {
      ok: false, code: 'per-trade-risk-cap', riskINR, dayPnlINR: dayPnl, caps,
      reason: `SL risk ₹${riskINR} exceeds per-trade cap ₹${caps.perTradeMaxRiskINR} (50% of daily cap ₹${caps.dailyMaxLossINR})`,
    };
  }
  const openRiskINR = computeFnoOpenRiskINR(openRows, mode);
  if (openRiskINR + riskINR > caps.combinedOpenRiskMaxINR) {
    return {
      ok: false, code: 'combined-open-risk-cap', riskINR, openRiskINR, combinedRiskINR: +(openRiskINR + riskINR).toFixed(2), dayPnlINR: dayPnl, caps,
      reason: `Combined open F&O risk ₹${(openRiskINR + riskINR).toFixed(2)} exceeds cap ₹${caps.combinedOpenRiskMaxINR} (75% of daily cap)`,
    };
  }
  return { ok: true, riskINR, openRiskINR, combinedRiskINR: +(openRiskINR + riskINR).toFixed(2), dayPnlINR: dayPnl, caps };
}

function isEntryWindowOpen(dte) {
  if (!(isNseMarketOpen() || isNseOpen())) return { ok: false, reason: 'NSE/BSE market closed' };
  const m = istMinutes();
  if (m < 9 * 60 + 20) return { ok: false, reason: 'Pre-09:20 IST opening volatility filter' };
  if (dte === 0 && m > 14 * 60 + 15) return { ok: false, reason: 'Expiry-day post-14:15 IST cutoff' };
  if (m > 15 * 60) return { ok: false, reason: 'Post-15:00 IST fresh entry cutoff' };
  return { ok: true, reason: null };
}

function recomputeLevelsFromLtp(liveLtp, signalEntry, signalStopLoss, signalTarget) {
  const refEntry = Number(signalEntry) > 0 ? Number(signalEntry) : liveLtp;
  const refSl = Number(signalStopLoss) > 0 ? Number(signalStopLoss) : refEntry * 0.8;
  const refTgt = Number(signalTarget) > refEntry ? Number(signalTarget) : refEntry + (refEntry - refSl) * 2;
  const slPct = Math.max(0.08, Math.min(0.45, Math.abs(refEntry - refSl) / Math.max(1, refEntry)));
  const tgtPct = Math.max(slPct * 1.4, Math.min(1.5, Math.abs(refTgt - refEntry) / Math.max(1, refEntry)));
  const stopLoss = r2(Math.max(0.5, liveLtp * (1 - slPct)));
  const risk = Math.max(0.5, liveLtp - stopLoss);
  const target1 = r2(liveLtp + risk * 1.0);
  const target2 = r2(Math.max(target1 + risk * 0.5, liveLtp * (1 + tgtPct)));
  return { entry: r2(liveLtp), stopLoss, target1, target2, risk: r2(risk) };
}

async function _angelVerifyOptionFill(orderId, context) {
  if (!orderId) return { verified: false, avgPrice: null, status: 'NO_ORDER_ID' };
  const delays = [350, 600, 1000, 1500, 2000];
  let lastStatus = 'UNKNOWN';
  for (const ms of delays) {
    await sleep(ms);
    try {
      const s = await angelOrderStatus(orderId);
      const st = String(s?.orderStatus || '').toUpperCase();
      lastStatus = st || lastStatus;
      if (st === 'TRADED' || st === 'FILLED' || st === 'COMPLETE' || st === 'COMPLETED' || st === 'PART_TRADED') {
        const avg = Number(s?.averageTradedPrice);
        return {
          verified: true,
          avgPrice: Number.isFinite(avg) && avg > 0 ? avg : null,
          status: st,
          filledQty: Number(s?.filledQty) || null,
        };
      }
      if (st === 'REJECTED' || st === 'CANCELLED') {
        return {
          verified: false,
          avgPrice: null,
          status: st,
          rejectReason: s?.omsErrorDescription || st,
        };
      }
    } catch { /* keep polling Angel getOrderBook */ }
  }
  return { verified: false, avgPrice: null, status: lastStatus || `TIMEOUT(${context})` };
}

async function _checkAngelSlAlreadyFilled(slOrderId) {
  if (!slOrderId) return null;
  try {
    const s = await angelOrderStatus(slOrderId);
    const st = String(s?.orderStatus || '').toUpperCase();
    if (st === 'TRADED' || st === 'FILLED' || st === 'COMPLETE' || st === 'COMPLETED') {
      const avg = Number(s?.averageTradedPrice);
      return { filled: true, price: Number.isFinite(avg) && avg > 0 ? avg : null, status: st };
    }
  } catch { /* ignore status lookup error */ }
  return null;
}

/**
 * Reconcile UNKNOWN live rows against the broker. A placeOrder response
 * with no parseable order id used to mint an UNKNOWN row with
 * entryOrderId=null (live 2026-12-24: broker order book was empty, yet
 * the row counted as an open position forever — blocking every later
 * live entry on per-underlying / bucket / combined-risk caps). No-id
 * rows were never confirmed at the broker, so they close locally here;
 * id-bearing rows are settled against the broker position book
 * (held → OPEN, not held → CLOSED). Broker fetch failure leaves rows
 * untouched — never guess on a live book.
 */
async function _reconcileUnknownLivePositions(state) {
  const unknowns = (state.livePositions || []).filter(p => p.status === 'UNKNOWN');
  if (!unknowns.length || !angelConnected()) return false;
  let brokerPos = null; // null = position book unreadable → leave rows alone
  try {
    const arr = await angelPositions();
    brokerPos = new Map((Array.isArray(arr) ? arr : []).map(x => [String(x?.symboltoken || x?.tradingsymbol || ''), Number(x?.netqty ?? x?.qty ?? 0)]));
  } catch { brokerPos = null; }
  let dirty = false;
  for (const p of unknowns) {
    if (!p.entryOrderId) {
      p.status = 'CLOSED';
      p.closedAt = Date.now();
      p.closePrice = Number(p.peakPrice) || Number(p.entryPrice) || 0;
      p.pnlINR = 0;
      p.netPnlINR = 0;
      p.closeReason = 'PHANTOM_UNKNOWN_NO_ORDER_ID — Angel One returned no order id; no broker order confirmed';
      pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, pnlINR: 0, reason: p.closeReason });
      dirty = true;
      continue;
    }
    if (!brokerPos) continue;
    const held = brokerPos.get(String(p.token || '')) ?? brokerPos.get(String(p.tradingSymbol || ''));
    if (held && Math.abs(held) >= Math.max(1, Math.floor((p.qty || 0) * 0.5))) {
      p.status = 'OPEN';
      p.note = `Reconciled OPEN from Angel One position book (${held} units held)`;
      pushEvent(state, { kind: 'LIVE_RECONCILED', symbol: p.underlying, contract: p.tradingSymbol, reason: p.note });
      dirty = true;
    } else {
      p.status = 'CLOSED';
      p.closedAt = Date.now();
      p.closePrice = Number(p.peakPrice) || Number(p.entryPrice) || 0;
      p.pnlINR = 0;
      p.netPnlINR = 0;
      p.closeReason = 'UNKNOWN_RECONCILED_NO_BROKER_POSITION — entry order not held at Angel One';
      pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, pnlINR: 0, reason: p.closeReason });
      dirty = true;
    }
  }
  if (dirty) saveNseFnoState(state);
  return dirty;
}

async function _openPaperOption(candidate, liveLtp, lots, sourceLabel) {
  let resolved = null;
  try {
    if (angelFeedEnabled()) {
      resolved = candidate.token && candidate.exchange
        ? {
            token: candidate.token,
            exchange: candidate.exchange,
            tradingSymbol: candidate.tradingSymbol,
            underlying: candidate.symbol,
            expiry: candidate.expiry,
            strike: candidate.strike,
            optType: candidate.type,
          }
        : await resolveAngelOptionContract({
            underlying: candidate.symbol,
            expiry: candidate.expiry,
            strike: candidate.strike,
            optType: candidate.type,
            tradingSymbol: candidate.tradingSymbol || null,
          }).catch(() => null);
      if (resolved) watchAngelOptionContracts([resolved]);
    }
  } catch { /* non-fatal */ }

  const lv = recomputeLevelsFromLtp(liveLtp, candidate.entry, candidate.stopLoss, candidate.target);
  if (sourceLabel !== 'nse-fno-paper') {
    const blocked = optionBlock(candidate, liveLtp);
    if (blocked) return { ok: false, error: `Sniper: ${blocked}` };
    const latest = loadNseFnoConfig();
    if (loadConfig().killSwitch || !latest.enabled || latest.mode !== 'paper' ||
        (!candidate.liveChain && !latest.allowPaperOnModelChain)) return { ok: false, error: 'Paper entry disabled' };
    // v21.54 risk caps — evaluated against ACTUAL entry/SL levels, not card levels.
    const pSum = getPaperSummary() || {};
    const pOpen = (_paperFn('getOpenPaperTradesFast')?.('INDIA') ?? pSum.open ?? [])
      .filter(t => t && t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    const rg = _evaluateFnoEntryRisk({
      cfg: latest,
      mode: 'paper',
      candidate: {
        ...candidate,
        entry: lv.entry,
        stopLoss: lv.stopLoss,
        lotSize: Number(candidate.lotSize) || (candidate.symbol === 'SENSEX' ? 20 : 75),
      },
      lots,
      openRows: pOpen,
      paperClosedToday: pSum.closedToday || [],
    });
    if (!rg.ok) return { ok: false, error: `Risk cap: ${rg.reason}`, riskBlocked: rg.code, risk: rg };
  }
  const tSym = resolved?.tradingSymbol || candidate.tradingSymbol || null;
  const res = openPaperTrade({
    symbol: `${candidate.symbol}${Math.round(candidate.strike)}${candidate.type}`,
    direction: 'LONG',
    entry: lv.entry,
    qty: lots,
    stopLoss: lv.stopLoss,
    target1: lv.target1,
    target2: lv.target2,
    market: 'INDIA',
    assetKind: 'OPTION',
    underlying: candidate.symbol,
    strike: candidate.strike,
    optType: candidate.type,
    expiry: resolved?.expiry || candidate.expiry,
    iv: candidate.iv,
    lotSize: candidate.lotSize || (candidate.symbol === 'SENSEX' ? 20 : 75),
    tradingSymbol: tSym,
    token: resolved?.token || candidate.token || null,
    exchange: resolved?.exchange || candidate.exchange || null,
    label: candidate.name,
    source: sourceLabel,
    sourceMeta: {
      score: candidate.fusedScore ?? candidate.aiScore,
      tier: candidate.tier,
      trigger: candidate.marketLabTrigger || candidate.signalLabel,
      source: candidate.source,
      dte: candidate.dte,
      tradingSymbol: tSym,
      token: resolved?.token || candidate.token || null,
      exchange: resolved?.exchange || candidate.exchange || null,
    },
  });
  return { ...res, levels: lv };
}

async function _openLiveOption(candidate, lots, cfg, state, automatic = false) {
  const globalCfg = loadConfig();
  if (globalCfg.killSwitch) return { ok: false, error: 'Global Kill Switch is ON' };
  if (!angelConnected()) return { ok: false, error: 'Angel One SmartAPI not connected' };
  if (_liveBreakerOpen()) {
    return { ok: false, error: `Live circuit breaker open (${Math.ceil((_liveBreakerUntil - Date.now()) / 1000)}s) — last reject: ${_liveBreakerReason}` };
  }

  const dte = candidate.dte ?? (candidate.expiry ? daysToExpiry(candidate.expiry) : null);
  const win = isEntryWindowOpen(dte);
  if (!win.ok) return { ok: false, error: win.reason };

  if (!candidate.liveChain || !candidate.chainFresh) {
    return { ok: false, error: `LIVE blocked: ${candidate.symbol} option chain is ${candidate.source || 'not live/fresh'}` };
  }

  // Always verify live contract premium (Angel WS tick first, exchange chain fallback)
  const q = await fetchLiveOptionContractQuote(candidate.symbol, candidate.strike, candidate.type, candidate.expiry, candidate.tradingSymbol, { forEntry: true });
  if (q?.qualityRejected) {
    return { ok: false, error: q.error };
  }
  const liveLtp = Number(q?.ltp);
  const blocked = optionBlock(candidate, liveLtp);
  if (blocked) return { ok: false, error: `Sniper: ${blocked}` };
  if (!(liveLtp > 0)) {
    return { ok: false, error: `Live option LTP unavailable for ${candidate.name}` };
  }
  const refEntry = Number(candidate.entry) || liveLtp;
  const slipPct = refEntry > 0 ? Math.abs(liveLtp - refEntry) / refEntry : 0;
  if (slipPct > 0.12) {
    return { ok: false, error: `Live premium drifted ${(slipPct * 100).toFixed(1)}% (${liveLtp} vs card ${refEntry}) — LIVE aborted` };
  }

  const contract = await resolveAngelOptionContract({
    underlying: candidate.symbol,
    expiry: candidate.expiry,
    strike: candidate.strike,
    optType: candidate.type,
    tradingSymbol: candidate.tradingSymbol,
  });
  if (!contract) {
    return { ok: false, error: `Angel One OpenAPIScripMaster could not resolve ${candidate.symbol} ${candidate.expiry} ${candidate.strike} ${candidate.type}` };
  }

  // Subscribe the traded option token for sub-second exit watching
  watchAngelOptionContracts([contract]);

  const lotSize = contract.lotSize || candidate.lotSize || (candidate.symbol === 'SENSEX' ? 20 : 75);
  const lv0 = recomputeLevelsFromLtp(liveLtp, candidate.entry, candidate.stopLoss, candidate.target);

  // Wallet-based sizing BEFORE qty/notional are fixed: API wallet
  // (angelFunds) preferred; operator manualWalletINR fallback when
  // Angel rms/limits is blocked. NO seed fallback — an unverified
  // wallet blocks the live order (fail closed). Lots are clamped DOWN
  // to what the wallet can fund (notional AND SL risk), never up.
  const wallet = resolveFnoWallet(cfg, await angelFunds().catch(() => null));
  if (!wallet?.ok || !(Number(wallet.available) > 0)) {
    return { ok: false, error: `Broker wallet unverified (Angel rms/limits blocked, no manual wallet set) — live order blocked until funds verify` };
  }
  const perLotNotional = r2(liveLtp * lotSize);
  const perLotRisk = Math.max(0, (liveLtp - lv0.stopLoss) * lotSize);
  const maxLotsByWallet = Math.max(0, Math.min(
    perLotNotional > 0 ? Math.floor(wallet.available / perLotNotional) : 0,
    perLotRisk > 0 ? Math.floor(wallet.available / perLotRisk) : 0,
  ));
  if (maxLotsByWallet < 1) {
    return { ok: false, error: `Broker wallet ₹${wallet.available} cannot fund even 1 lot (notional/lot ₹${perLotNotional}, SL risk/lot ₹${r2(perLotRisk)}) — fund account or lower lots` };
  }
  if (lots > maxLotsByWallet) {
    lots = maxLotsByWallet;
  }
  const qty = lots * lotSize;
  const notional = r2(liveLtp * qty);
  if (notional > cfg.maxOrderNotionalINR) {
    return { ok: false, error: `Order cost ₹${notional} exceeds maxOrderNotionalINR ₹${cfg.maxOrderNotionalINR}` };
  }

  const openLive = (state.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
  if (openLive.length >= cfg.maxOpenPositions) {
    return { ok: false, error: `Live open cap reached (${openLive.length}/${cfg.maxOpenPositions})` };
  }
  const sameUnderlying = openLive.filter(p => p.underlying === candidate.symbol).length;
  if (sameUnderlying >= cfg.maxPerUnderlying) {
    return { ok: false, error: `Already holding ${sameUnderlying} live ${candidate.symbol} option position` };
  }
  // v21.54 [CORRELATED BUCKET]: NIFTY + SENSEX share one exposure bucket.
  const sameBucket = openLive.filter(p => fnoCorrelatedBucket(p.underlying) === fnoCorrelatedBucket(candidate.symbol)).length;
  if (sameBucket >= cfg.maxPerUnderlying) {
    return { ok: false, error: `Correlated index bucket already exposed (${sameBucket}/${cfg.maxPerUnderlying}) — NIFTY & SENSEX count as one` };
  }
  const dup = openLive.some(p => p.tradingSymbol === contract.tradingSymbol);
  if (dup) {
    return { ok: false, error: `Duplicate open live contract ${contract.tradingSymbol}` };
  }

  const dayRealized = livePositionsDayRealizedPnl(state);
  if (dayRealized <= -cfg.dailyMaxLossINR) {
    return { ok: false, error: `Daily live F&O loss cap hit (₹${dayRealized})` };
  }

  const lv = lv0;

  if (loadConfig().killSwitch) return { ok: false, error: 'Kill switch active' };
  if (automatic) {
    const latest = loadNseFnoConfig();
    if (!latest.enabled || latest.mode !== 'live' || !latest.liveArmedAt ||
        latest.liveArmedAt !== cfg.liveArmedAt || !latest.underlyings?.[candidate.symbol] ||
        state.liveEntriesToday >= latest.dailyMaxTrades || lots > latest.lotsPerTrade ||
        notional > latest.maxOrderNotionalINR || !candidate.liveEligibleNow ||
        !isEntryWindowOpen(dte).ok || !freshEntriesAllowedFor('INDIA', { isOption: true, isExpiryDay: dte === 0 })) {
      return { ok: false, error: 'Auto entry blocked by current session or risk settings' };
    }
    // v21.54 risk caps — actual fill price / protective SL, live open book.
    const liveOpenNow = (state.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
    const rg = _evaluateFnoEntryRisk({
      cfg: latest,
      mode: 'live',
      candidate: { ...candidate, entry: lv.entry, stopLoss: lv.stopLoss, lotSize },
      lots,
      openRows: liveOpenNow,
      state,
    });
    if (!rg.ok) return { ok: false, error: `Risk cap: ${rg.reason}`, riskBlocked: rg.code, risk: rg };
  }
  let entryResp;
  try {
    entryResp = await angelPlaceFnoOrder({
      underlying: candidate.symbol,
      expiry: contract.expiry || candidate.expiry,
      strike: candidate.strike,
      optType: candidate.type,
      tradingSymbol: contract.tradingSymbol,
      token: contract.token,
      exchange: contract.exchange,
      lotSize,
      side: 'BUY',
      lots,
      quantity: qty,
      kind: 'ENTRY',
      orderType: 'MARKET',
      productType: cfg.productType || 'INTRADAY',
    });
  } catch (e) {
    if (_isPersistentLiveReject(e?.message || e)) _tripLiveBreaker(e?.message || e);
    pushEvent(state, { kind: 'LIVE_FAILED', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: e?.message || String(e) });
    saveNseFnoState(state);
    return { ok: false, error: `Angel One F&O order rejected: ${e?.message || e}` };
  }

  const entryOrderId = entryResp?.orderId || entryResp?.uniqueOrderId || null;
  if (!entryOrderId) {
    // placeOrder acked but carried NO order id — fill is unconfirmable.
    // Do NOT mint a phantom UNKNOWN row that blocks every later entry;
    // fail loudly (broker order book was empty in the 2026-12-24 case).
    pushEvent(state, { kind: 'LIVE_FAILED', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: 'Angel One placeOrder returned no order id — fill unconfirmed, no position recorded' });
    saveNseFnoState(state);
    return { ok: false, error: `Angel One placeOrder returned no order id for ${contract.tradingSymbol} — fill unconfirmed; check Angel One app before retrying` };
  }
  const verify = await _angelVerifyOptionFill(entryOrderId, contract.tradingSymbol);
  if (!verify.verified) {
    if (verify.status === 'REJECTED' || verify.status === 'CANCELLED') {
      pushEvent(state, { kind: 'LIVE_REJECTED', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: verify.rejectReason || verify.status });
      saveNseFnoState(state);
      return { ok: false, error: `Angel One order ${verify.status}: ${verify.rejectReason || 'check Angel One app'}` };
    }
    const unknownRow = {
      id: `fno-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      day: istDateStr(),
      status: 'UNKNOWN',
      mode: 'live',
      broker: 'angelone',
      underlying: candidate.symbol,
      name: candidate.name,
      tradingSymbol: contract.tradingSymbol,
      token: contract.token,
      exchange: contract.exchange,
      exchangeSegment: contract.exchange === 'BFO' ? 'BSE_FNO' : 'NSE_FNO',
      expiry: contract.expiry || candidate.expiry,
      strike: candidate.strike,
      optType: candidate.type,
      lots,
      lotSize,
      qty,
      entryPrice: lv.entry,
      sl: lv.stopLoss,
      initialSl: lv.stopLoss,
      initialRisk: lv.risk,
      target1: lv.target1,
      target2: lv.target2,
      peakPrice: lv.entry,
      entryOrderId,
      slOrderId: null,
      openedAt: Date.now(),
      note: `Fill verification timed out (${verify.status}) — verify in Angel One before managing`,
    };
    state.livePositions.push(unknownRow);
    pushEvent(state, { kind: 'LIVE_UNKNOWN', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: unknownRow.note });
    saveNseFnoState(state);
    return { ok: false, error: unknownRow.note, position: unknownRow };
  }

  // Partial fill: only a fully-filled qty may be booked as a position
  // with a full-qty SL. A partial fill would leave the remainder
  // unprotected (or the SL over-covering) — go UNKNOWN for reconcile.
  if (verify.status === 'PART_TRADED' && Number.isFinite(Number(verify.filledQty)) && Number(verify.filledQty) > 0 && Number(verify.filledQty) < Number(qty)) {
    const unknownRow = {
      id: `fno-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      day: istDateStr(), status: 'UNKNOWN', mode: 'live', broker: 'angelone',
      underlying: candidate.symbol, name: candidate.name,
      tradingSymbol: contract.tradingSymbol, token: contract.token,
      exchange: contract.exchange, exchangeSegment: contract.exchange === 'BFO' ? 'BSE_FNO' : 'NSE_FNO',
      expiry: contract.expiry || candidate.expiry, dte, strike: candidate.strike,
      optType: candidate.type, lots, initialLots: lots, lotSize, qty,
      entryPrice: verify.avgPrice || lv.entry, sl: lv.stopLoss, initialSl: lv.stopLoss,
      initialRisk: lv.risk, target1: lv.target1, target2: lv.target2,
      peakPrice: lv.entry, entryOrderId,
      slOrderId: null, openedAt: Date.now(),
      note: `Partial fill ${verify.filledQty}/${qty} — verify in Angel One before managing`,
    };
    state.livePositions.push(unknownRow);
    pushEvent(state, { kind: 'LIVE_UNKNOWN', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: unknownRow.note });
    saveNseFnoState(state);
    return { ok: false, error: unknownRow.note, position: unknownRow };
  }

  const fillEntry = verify.avgPrice || lv.entry;
  const finalLv = recomputeLevelsFromLtp(fillEntry, candidate.entry, candidate.stopLoss, candidate.target);

  let slOrderId = null;
  let slNote = 'SL-L armed on Angel One';
  try {
    const slResp = await angelPlaceFnoOrder({
      underlying: candidate.symbol,
      expiry: contract.expiry || candidate.expiry,
      strike: candidate.strike,
      optType: candidate.type,
      tradingSymbol: contract.tradingSymbol,
      token: contract.token,
      exchange: contract.exchange,
      lotSize,
      side: 'BUY',
      lots,
      quantity: qty,
      kind: 'SL',
      triggerPrice: finalLv.stopLoss,
      productType: cfg.productType || 'INTRADAY',
    });
    slOrderId = slResp?.orderId || null;
  } catch (e) {
    slNote = `SL order failed (${e?.message || e}) — tick watcher guarding`;
  }
  if (!slOrderId) {
    // Entry filled but protective SL is NOT confirmed armed. Record as
    // UNKNOWN (not OPEN) so the reconciler re-checks the broker book
    // instead of trusting a local position whose stop may not exist.
    const unknownRow = {
      id: `fno-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      day: istDateStr(), status: 'UNKNOWN', mode: 'live', broker: 'angelone',
      underlying: candidate.symbol, name: candidate.name,
      tradingSymbol: contract.tradingSymbol, token: contract.token,
      exchange: contract.exchange, exchangeSegment: contract.exchange === 'BFO' ? 'BSE_FNO' : 'NSE_FNO',
      expiry: contract.expiry || candidate.expiry, dte, strike: candidate.strike,
      optType: candidate.type, lots, initialLots: lots, lotSize, qty,
      entryPrice: finalLv.entry, sl: finalLv.stopLoss, initialSl: finalLv.stopLoss,
      initialRisk: finalLv.risk, target1: finalLv.target1, target2: finalLv.target2,
      peakPrice: finalLv.entry, entryOrderId,
      slOrderId: null, openedAt: Date.now(),
      note: `Entry filled but SL not armed (${slNote}) — verify in Angel One before managing`,
    };
    state.livePositions.push(unknownRow);
    pushEvent(state, { kind: 'LIVE_UNKNOWN', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: unknownRow.note });
    saveNseFnoState(state);
    return { ok: false, error: unknownRow.note, position: unknownRow };
  }

  const pos = {
    id: `fno-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    day: istDateStr(),
    status: 'OPEN',
    mode: 'live',
    broker: 'angelone',
    underlying: candidate.symbol,
    name: candidate.name,
    tradingSymbol: contract.tradingSymbol,
    token: contract.token,
    exchange: contract.exchange,
    exchangeSegment: contract.exchange === 'BFO' ? 'BSE_FNO' : 'NSE_FNO',
    expiry: contract.expiry || candidate.expiry,
    dte,
    strike: candidate.strike,
    optType: candidate.type,
    lots,
    initialLots: lots,
    lotSize,
    qty,
    entryPrice: finalLv.entry,
    sl: finalLv.stopLoss,
    initialSl: finalLv.stopLoss,
    initialRisk: finalLv.risk,
    target1: finalLv.target1,
    target2: finalLv.target2,
    t1Booked: false,
    trailing: null,
    peakPrice: finalLv.entry,
    bookedPnlINR: 0,
    entryOrderId,
    slOrderId,
    slNote,
    score: candidate.fusedScore ?? candidate.aiScore,
    trigger: candidate.marketLabTrigger || candidate.signalLabel,
    openedAt: Date.now(),
  };
  state.livePositions.push(pos);
  state.liveEntriesToday += 1;
  state.cooldowns[`live:${candidate.symbol}|${candidate.type}`] = Date.now();
  pushEvent(state, {
    kind: 'LIVE_OPEN',
    symbol: candidate.symbol,
    contract: contract.tradingSymbol,
    lots,
    qty,
    entry: pos.entryPrice,
    sl: pos.sl,
    target1: pos.target1,
    target2: pos.target2,
    reason: `${pos.trigger} (${slNote})`,
  });
  saveNseFnoState(state);
  return { ok: true, mode: 'live', position: pos };
}

/**
 * Manual 1-click order from Strong Trade Board (Paper or Live via Angel One).
 */
export async function executeNseFnoOrder(deps, reqBody = {}, sendTelegram = null) {
  return _withLock(async () => {
    const cfg = loadNseFnoConfig();
    const state = loadNseFnoState();
    const mode = reqBody?.mode === 'live' ? 'live' : 'paper';
    const lots = Math.max(1, Math.min(25, Math.floor(Number(reqBody?.lots) || cfg.lotsPerTrade || 1)));

    const board = await buildNseFnoBoard(deps, { force: false });
    const allTrades = Array.isArray(board?.trades) ? board.trades : [];
    const candidate = reqBody?.candidateName
      ? allTrades.find(t => t.name === reqBody.candidateName)
      : allTrades.find(t =>
          t.symbol === String(reqBody?.symbol || '').toUpperCase() &&
          t.type === String(reqBody?.optType || reqBody?.type || '').toUpperCase() &&
          (reqBody?.strike == null || Math.round(t.strike) === Math.round(Number(reqBody.strike))),
        );

    if (!candidate) {
      return { ok: false, error: 'Selected F&O contract not currently on Strong Trade Board' };
    }

    if (mode === 'live') {
      // TWO-STEP ARMING (invariant): the LIVE config must already be
      // armed via updateNseFnoConfig (mode:'live' + liveArmedAt +
      // connected Angel). A request-local phrase must NEVER be able to
      // place a real order on its own — the phrase only confirms an
      // already-armed config.
      if (!(cfg.mode === 'live' && cfg.liveArmedAt)) {
        return { ok: false, error: 'LIVE order blocked — arm LIVE mode first (Config → mode LIVE + type LIVE). Request phrase alone cannot arm.' };
      }
      const phrase = String(reqBody?.confirmPhrase || '').trim().toUpperCase();
      if (phrase !== 'LIVE') {
        return { ok: false, error: 'LIVE order blocked — confirm with phrase LIVE' };
      }
      if (!candidate.strongBoardQualified) {
        return { ok: false, error: `LIVE blocked — ${candidate.name} is ${candidate.tier} (score ${candidate.fusedScore}), Strong Board qualification required` };
      }
      const res = await _openLiveOption(candidate, lots, cfg, state);
      if (res.ok && typeof sendTelegram === 'function') {
        sendTelegram(`⚡ <b>NSE F&O ANGEL ONE LIVE ENTRY</b>\n${candidate.name} · ${lots} lot (${res.position.qty})\nEntry ₹${res.position.entryPrice} · SL ₹${res.position.sl} · T1 ₹${res.position.target1} · T2 ₹${res.position.target2}`).catch(() => {});
      }
      return res;
    }

    const q = (candidate.liveChain || angelFeedEnabled())
      ? await fetchLiveOptionContractQuote(candidate.symbol, candidate.strike, candidate.type, candidate.expiry, candidate.tradingSymbol, { forEntry: true })
      : null;
    if (q?.qualityRejected) {
      return { ok: false, mode: 'paper', error: q.error };
    }
    const fillLtp = Number(q?.ltp) || Number(candidate.ltp) || Number(candidate.entry);
    if (!(fillLtp > 0)) {
      return { ok: false, error: `No valid option premium available for ${candidate.name}` };
    }
    const res = await _openPaperOption(candidate, fillLtp, lots, 'nse-fno-paper');
    if (res.ok) {
      state.paperEntriesToday += 1;
      state.cooldowns[`paper:${candidate.symbol}|${candidate.type}`] = Date.now();
      pushEvent(state, {
        kind: 'PAPER_OPEN',
        symbol: candidate.symbol,
        contract: candidate.name,
        lots,
        entry: res.levels.entry,
        sl: res.levels.stopLoss,
        target1: res.levels.target1,
        target2: res.levels.target2,
        reason: `Manual Paper (${candidate.tier} · score ${candidate.fusedScore})`,
      });
      saveNseFnoState(state);
    }
    return { ...res, mode: 'paper' };
  });
}

let _lastBoardSnapshot = null;
const _flipCooldown = new Map();       // underlying -> last UC-FLIP timestamp
const _paperPeakMap = new Map();       // paperId -> peak option LTP
const _liveSlModifiedAt = new Map();   // livePosId -> last Angel SL modify ts

function _liveBoardForGuards(maxAgeMs = 45_000) {
  const cached = typeof getCachedNseFnoBoard === 'function' ? getCachedNseFnoBoard(maxAgeMs) : null;
  if (cached) return cached;
  if (_lastBoardSnapshot && (Date.now() - Number(_lastBoardSnapshot.asOf || 0)) <= maxAgeMs) {
    return _lastBoardSnapshot;
  }
  return null;
}

function _computeFnoGuardContext({
  entryPrice, sl, initialSl, initialRisk, peakPrice, lotSize, lots, underlying, optType, openedAt,
}, ltp, boardSnap, dteNow) {
  const risk = Math.max(0.5, Number(initialRisk) || Math.abs(entryPrice - (initialSl || sl)) || entryPrice * 0.15);
  const peak = Math.max(Number(peakPrice) || entryPrice, entryPrice, ltp);
  const currentR = (ltp - entryPrice) / risk;
  const peakR = (peak - entryPrice) / risk;
  const qtyUnits = Math.max(1, Number(lotSize || 1) * Number(lots || 1));
  const perLotPnlINR = r2((ltp - entryPrice) * Math.max(1, Number(lotSize || 1))) || 0;
  const costEst = computeOptionCostEstimate({
    venue: underlying === 'SENSEX' ? 'BSE' : 'NSE',
    entry: entryPrice,
    target: ltp,
    lotSize: qtyUnits,
    perLotRisk: risk * qtyUnits,
  });
  const unitFee = (Number(costEst?.estCostPerLotINR) || 0) / qtyUnits;
  const feeFloor = entryPrice + unitFee + 0.35;

  const idx = boardSnap?.indices?.[underlying];
  const ml = idx?.marketLab;
  const tf = ml?.trendFollow;
  const spotTick = getAngelTick(underlying, 30_000)?.ltp || idx?.spot || null;
  const optDir = optType === 'PE' ? -1 : 1;
  const mlDir = tf?.dir ?? ml?.dir ?? 0;
  const st5Dir = ml?.indicators?.superTrend5m?.dir ?? 0;
  const vwap = ml?.vwap ?? null;
  const spotContra = Boolean(
    spotTick && vwap && (
      (optDir === 1 && spotTick < vwap && st5Dir === -1) ||
      (optDir === -1 && spotTick > vwap && st5Dir === 1)
    ),
  );
  const boardFlipped = Boolean((mlDir === -optDir && !tf?.isChop) || spotContra);

  const oppType = optType === 'PE' ? 'CE' : 'PE';
  const flipCandidate = Array.isArray(boardSnap?.trades)
    ? boardSnap.trades.find(c =>
        c.symbol === underlying &&
        c.type === oppType &&
        c.strongBoardQualified === true &&
        (c.fusedScore ?? 0) >= 80,
      ) || null
    : null;

  return {
    risk,
    peak,
    currentR,
    peakR,
    perLotPnlINR,
    feeFloor,
    boardFlipped,
    choppy: tf?.isChop === true,
    flipCandidate,
    ageMs: openedAt ? Math.max(0, Date.now() - Number(openedAt)) : 0,
    volClass: dteNow === 0 ? 'HIGH' : 'NORMAL',
  };
}

function _evaluateFnoExitAndTrail({ cfg, ctx, posLike, ltp, istMin, dteNow }) {
  const profitTargetPerLot = Number(cfg.profitBookPerLotINR) || 0;
  const trailOn = cfg.preTp1Trail !== 'off' && cfg.trailEnabled !== false;
  const minFlipScore = cfg.mode === 'live' ? Math.max(80, Number(cfg.minAiScore) || 80) : Math.max(75, Number(cfg.minAiScore) || 80);

  let exitReason = null;
  let flipCandidate = null;
  let apxVerdict = null;

  if (dteNow === 0 && istMin >= 14 * 60 + 30) {
    exitReason = 'Expiry-day auto square-off 14:30 IST';
  } else if (istMin >= 15 * 60 + 15) {
    exitReason = 'Intraday square-off 15:15 IST';
  } else if (profitTargetPerLot > 0 && ctx.perLotPnlINR >= profitTargetPerLot) {
    exitReason = `PROFIT_BOOK ₹${profitTargetPerLot}/lot hit (₹${ctx.perLotPnlINR}/lot)`;
  } else if (posLike.target2 > 0 && ltp >= posLike.target2) {
    exitReason = 'TARGET-2 hit';
  } else if (posLike.sl > 0 && ltp <= posLike.sl) {
    exitReason = posLike.trailing ? 'Trailing STOP-LOSS hit' : 'STOP-LOSS hit';
  } else if (
    cfg.ucFlipReverse !== false &&
    ctx.flipCandidate &&
    !ctx.choppy &&
    (ctx.flipCandidate.fusedScore ?? 0) >= minFlipScore &&
    ctx.boardFlipped &&
    ctx.ageMs >= 60_000 &&
    ctx.currentR >= -0.45 &&
    ctx.currentR <= 0.25 &&
    (Date.now() - (_flipCooldown.get(posLike.underlying) || 0)) > 15 * 60_000
  ) {
    exitReason = 'UC_FLIP_REVERSE';
    flipCandidate = ctx.flipCandidate;
  } else {
    apxVerdict = evaluateAdverseProtectiveExit({
      mode: cfg.adverseProtectiveExit || 'shadow',
      side: 'LONG',
      currentR: ctx.currentR,
      peakR: ctx.peakR,
      contraTier: ctx.boardFlipped ? 2 : 0,
      contraReason: ctx.boardFlipped ? 'Index Market-Lab & VWAP flipped' : null,
      boardFlipped: ctx.boardFlipped,
      adverseThresholdR: -0.35,
      neverGreenThresholdR: ctx.flipCandidate ? -0.22 : null,
    });
    if (apxVerdict.shouldExit && ctx.ageMs >= 45_000) {
      exitReason = `APX Guard cut (${apxVerdict.reason} @ ${apxVerdict.currentR}R)`;
    }
  }

  let proposedSl = null;
  let trailKind = null;
  if (!exitReason && trailOn) {
    const pre = evaluatePreTp1NoLossTrail({
      mode: 'enforce',
      side: 'LONG',
      entry: posLike.entryPrice,
      ltp,
      peakPrice: ctx.peak,
      initialStopLoss: posLike.initialSl,
      currentStopLoss: posLike.sl,
      risk: ctx.risk,
      feeFloor: ctx.feeFloor,
      volClass: ctx.volClass,
      momentumState: 'STEADY',
      tickTrendAdverse: ctx.boardFlipped,
      recoverFeeFloor: true,
      minArmR: 0.35,
      openedAt: posLike.openedAt,
      minAgeMs: 25_000,
      now: Date.now(),
    });
    let candSl = (pre.applied && pre.proposedSl > posLike.sl + 0.4) ? r2(pre.proposedSl) : null;
    if (candSl) trailKind = 'PRE_TP1_LOCK';
    if (ctx.peakR >= 1.5 && ctx.risk > 0) {
      const runnerSl = r2(Math.max(posLike.entryPrice + 0.3 * ctx.risk, ctx.peak - 0.75 * ctx.risk));
      if (runnerSl > posLike.sl + 0.5 && (!candSl || runnerSl > candSl)) {
        candSl = runnerSl;
        trailKind = 'TRAIL';
      }
    }
    if (candSl && candSl < ltp * 0.995 && candSl > posLike.sl + 0.4) {
      proposedSl = candSl;
    }
  }

  return { exitReason, flipCandidate, apxVerdict, proposedSl, trailKind };
}

/**
 * Watches BOTH OPEN LIVE & PAPER F&O positions (Angel One SmartAPI + live WS tick feed):
 * enforces Manual Profit Book (₹/lot), SL-TRAIL (preTp1Trail), APX, UC-FLIP & EOD square-off.
 */
export async function watchNseFnoLivePositions(sendTelegram = null, deps = null) {
  return _withLock(async () => {
    const cfg = loadNseFnoConfig();
    const state = loadNseFnoState();
    // Heal phantom UNKNOWN rows first — they must not block new live
    // entries (see _reconcileUnknownLivePositions). Runs every watcher
    // tick (3s) so a stray row self-clears within seconds.
    await _reconcileUnknownLivePositions(state).catch(() => {});
    const open = (state.livePositions || []).filter(p => p.status === 'OPEN');
    const paperList = _paperFn('getOpenPaperTradesFast')?.('INDIA') ?? getPaperSummary()?.open ?? [];
    const paperOpen = paperList.filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    if (open.length === 0 && paperOpen.length === 0) return [];

    // Ensure open live & paper option contracts stay subscribed to Angel WS 2.0 ticks
    await _ensureOpenContractsSubscribed(open, paperOpen).catch(() => {});

    const today = todayIST();
    const closures = [];
    let dirty = false;
    // 2026-12-25: 45s board staleness meant a confirmed flip could sit
    // un-cut for up to a full board rebuild; 25s matches the sniper tick
    // freshness and still reuses the cached board (TTL 5-10s).
    const boardSnap = _liveBoardForGuards(25_000) || (deps && (isNseMarketOpen() || isNseOpen())
      ? await buildNseFnoBoard(deps, { force: false }).catch(() => null)
      : null);
    if (boardSnap) _lastBoardSnapshot = boardSnap;

    const stale = open.filter(p => p.day !== today);
    if (stale.length > 0 && angelConnected()) {
      let brokerMap = null;
      try {
        const arr = await angelPositions();
        brokerMap = new Map(arr.map(x => [String(x?.symboltoken || x?.tradingsymbol || ''), Number(x?.netqty ?? x?.qty ?? 0)]));
      } catch {
        brokerMap = null;
      }
      for (const p of stale) {
        if (brokerMap) {
          const held = brokerMap.get(String(p.token || '')) ?? brokerMap.get(String(p.tradingSymbol || ''));
          if (!held || Math.abs(held) < Math.max(1, Math.floor(p.qty * 0.5))) {
            const closePx = Number(p.peakPrice) || Number(p.entryPrice);
            const remPnl = (closePx - p.entryPrice) * p.qty;
            const gross = r2((p.bookedPnlINR || 0) + remPnl);
            const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: closePx, lotSize: p.qty, perLotRisk: 1000 });
            p.status = 'CLOSED';
            p.closedAt = Date.now();
            p.closePrice = closePx;
            p.pnlINR = gross;
            p.netPnlINR = r2(gross - cost.estCostPerLotINR);
            p.closeReason = 'MISSED_SQOFF (Angel One auto-squared prior session)';
            _stampExitCooldown(state, 'live', p.underlying, p.optType, p.closeReason);
            dirty = true;
            pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
            closures.push({ contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
          } else {
            p.carriedOvernight = true;
            p.status = 'UNKNOWN';
            pushEvent(state, { kind: 'WATCH_ERROR', symbol: p.underlying, contract: p.tradingSymbol, reason: 'Overnight live F&O carry detected on Angel One — verify manually' });
            dirty = true;
          }
        }
      }
    }

    const activeToday = (state.livePositions || []).filter(p => p.status === 'OPEN' && p.day === today);
    const istMin = istMinutes();
    const pendingFlips = [];

    for (const p of activeToday) {
      const slFill = await _checkAngelSlAlreadyFilled(p.slOrderId);
      if (slFill?.filled) {
        const px = slFill.price || p.sl;
        const remPnl = (px - p.entryPrice) * p.qty;
        const gross = r2((p.bookedPnlINR || 0) + remPnl);
        const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: px, lotSize: p.qty, perLotRisk: 1000 });
        p.status = 'CLOSED';
        p.closedAt = Date.now();
        p.closePrice = px;
        p.pnlINR = gross;
        p.netPnlINR = r2(gross - cost.estCostPerLotINR);
        p.closeReason = 'Angel One SL-L executed';
        p.slOrderId = null;
        _stampExitCooldown(state, 'live', p.underlying, p.optType, p.closeReason);
        dirty = true;
        pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
        closures.push({ contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
        continue;
      }

      const q = await fetchLiveOptionContractQuote(p.underlying, p.strike, p.optType, p.expiry, p.tradingSymbol);
      const ltp = Number(q?.ltp);
      if (!Number.isFinite(ltp) || ltp <= 0) continue;

      p.lastLtp = r2(ltp);
      p.lastQuoteAt = Date.now();
      p.tickSource = q?.source || p.tickSource || 'chain';
      p.peakPrice = r2(Math.max(Number(p.peakPrice) || p.entryPrice, ltp));
      dirty = true;

      if (!p.t1Booked && p.target1 > 0 && ltp >= p.target1) {
        p.t1Booked = true;
        if (p.lots >= 2) {
          const halfLots = Math.floor(p.lots / 2);
          const halfQty = halfLots * p.lotSize;
          try {
            const partExit = await angelPlaceFnoOrder({
              underlying: p.underlying,
              expiry: p.expiry,
              strike: p.strike,
              optType: p.optType,
              tradingSymbol: p.tradingSymbol,
              token: p.token,
              exchange: p.exchange,
              lotSize: p.lotSize,
              side: 'SELL',
              lots: halfLots,
              quantity: halfQty,
              kind: 'EXIT',
              orderType: 'MARKET',
              productType: cfg.productType || 'INTRADAY',
            });
            const vPart = await _angelVerifyOptionFill(partExit?.orderId, `T1:${p.tradingSymbol}`);
            if (vPart.verified) {
              const fillPx = vPart.avgPrice || ltp;
              const legPnl = (fillPx - p.entryPrice) * halfQty;
              p.bookedPnlINR = r2((p.bookedPnlINR || 0) + legPnl);
              p.lots -= halfLots;
              p.qty -= halfQty;
              pushEvent(state, { kind: 'LIVE_T1_PARTIAL', symbol: p.underlying, contract: p.tradingSymbol, lots: halfLots, price: fillPx, pnlINR: r2(legPnl), reason: 'T1 hit — 50% booked + SL moved to BE' });
            }
          } catch (e) {
            pushEvent(state, { kind: 'WATCH_ERROR', symbol: p.underlying, contract: p.tradingSymbol, reason: `T1 partial close failed: ${e?.message || e}` });
          }
        }
        const beSl = r2(Math.max(p.sl, p.entryPrice));
        if (beSl > p.sl) {
          if (p.slOrderId) {
            await angelCancelOrder(p.slOrderId, 'STOPLOSS').catch(() => {});
            p.slOrderId = null;
          }
          try {
            const newSl = await angelPlaceFnoOrder({
              underlying: p.underlying,
              expiry: p.expiry,
              strike: p.strike,
              optType: p.optType,
              tradingSymbol: p.tradingSymbol,
              token: p.token,
              exchange: p.exchange,
              lotSize: p.lotSize,
              side: 'BUY',
              lots: p.lots,
              quantity: p.qty,
              kind: 'SL',
              triggerPrice: beSl,
              productType: cfg.productType || 'INTRADAY',
            });
            p.slOrderId = newSl?.orderId || null;
          } catch { /* watcher guards */ }
          // Only claim the BE stop when the broker confirmed it — a null
          // order id means the SL is NOT armed; keep the old stop.
          if (p.slOrderId) {
            p.sl = beSl;
            p.trailing = 'BE';
          }
        }
      }

      const dteNow = p.expiry ? daysToExpiry(p.expiry) : p.dte;
      const ctx = _computeFnoGuardContext(p, ltp, boardSnap, dteNow);
      const decision = _evaluateFnoExitAndTrail({ cfg, ctx, posLike: p, ltp, istMin, dteNow });
      p.apxWouldExit = Boolean(decision.apxVerdict?.wouldExit);

      if (decision.proposedSl && (!p.sl || decision.proposedSl > p.sl + 0.4)) {
        const lastMod = _liveSlModifiedAt.get(p.id) || 0;
        if (Date.now() - lastMod >= 8_000) {
          _liveSlModifiedAt.set(p.id, Date.now());
          if (p.slOrderId) {
            await angelCancelOrder(p.slOrderId, 'STOPLOSS').catch(() => {});
            p.slOrderId = null;
          }
          try {
            const newSl = await angelPlaceFnoOrder({
              underlying: p.underlying,
              expiry: p.expiry,
              strike: p.strike,
              optType: p.optType,
              tradingSymbol: p.tradingSymbol,
              token: p.token,
              exchange: p.exchange,
              lotSize: p.lotSize,
              side: 'BUY',
              lots: p.lots,
              quantity: p.qty,
              kind: 'SL',
              triggerPrice: decision.proposedSl,
              productType: cfg.productType || 'INTRADAY',
            });
            p.slOrderId = newSl?.orderId || null;
          } catch { /* watcher still guards */ }
          // Only claim the trailed stop when the broker confirmed it.
          if (p.slOrderId) {
            p.sl = decision.proposedSl;
            p.trailing = decision.trailKind || 'TRAIL';
            pushEvent(state, { kind: 'LIVE_TRAIL', symbol: p.underlying, contract: p.tradingSymbol, sl: decision.proposedSl, reason: `${p.trailing} moved SL to ₹${decision.proposedSl}` });
          }
        }
      }

      const exitReason = decision.exitReason;
      if (!exitReason) continue;

      const doubleCheckSl = await _checkAngelSlAlreadyFilled(p.slOrderId);
      if (doubleCheckSl?.filled) {
        const px = doubleCheckSl.price || p.sl;
        const remPnl = (px - p.entryPrice) * p.qty;
        const gross = r2((p.bookedPnlINR || 0) + remPnl);
        const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: px, lotSize: p.qty, perLotRisk: 1000 });
        p.status = 'CLOSED';
        p.closedAt = Date.now();
        p.closePrice = px;
        p.pnlINR = gross;
        p.netPnlINR = r2(gross - cost.estCostPerLotINR);
        p.closeReason = 'Angel One SL-L executed';
        p.slOrderId = null;
        _stampExitCooldown(state, 'live', p.underlying, p.optType, p.closeReason);
        closures.push({ contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
        continue;
      }

      try {
        const exitResp = await angelPlaceFnoOrder({
          underlying: p.underlying,
          expiry: p.expiry,
          strike: p.strike,
          optType: p.optType,
          tradingSymbol: p.tradingSymbol,
          token: p.token,
          exchange: p.exchange,
          lotSize: p.lotSize,
          side: 'SELL',
          lots: p.lots,
          quantity: p.qty,
          kind: 'EXIT',
          orderType: 'MARKET',
          productType: cfg.productType || 'INTRADAY',
        });
        const vExit = await _angelVerifyOptionFill(exitResp?.orderId, `close:${p.tradingSymbol}`);
        if (!vExit.verified) {
          pushEvent(state, { kind: 'WATCH_ERROR', symbol: p.underlying, contract: p.tradingSymbol, reason: `Angel exit unverified (${vExit.status}) — retry next tick` });
          continue;
        }
        if (p.slOrderId) {
          await angelCancelOrder(p.slOrderId, 'STOPLOSS').catch(() => {});
          p.slOrderId = null;
        }
        const closePx = vExit.avgPrice || ltp;
        const remPnl = (closePx - p.entryPrice) * p.qty;
        const gross = r2((p.bookedPnlINR || 0) + remPnl);
        const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: closePx, lotSize: p.qty, perLotRisk: 1000 });
        p.status = 'CLOSED';
        p.closedAt = Date.now();
        p.closePrice = closePx;
        p.pnlINR = gross;
        p.netPnlINR = r2(gross - cost.estCostPerLotINR);
        p.closeReason = exitReason;
        _stampExitCooldown(state, 'live', p.underlying, p.optType, exitReason);
        pushEvent(state, {
          kind: exitReason.startsWith('PROFIT_BOOK') ? 'LIVE_PROFIT_BOOK' : exitReason === 'UC_FLIP_REVERSE' ? 'LIVE_UC_FLIP' : 'LIVE_CLOSE',
          symbol: p.underlying,
          contract: p.tradingSymbol,
          closePrice: closePx,
          pnlINR: p.netPnlINR,
          reason: exitReason,
        });
        closures.push({ contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: exitReason });
        if (exitReason === 'UC_FLIP_REVERSE' && decision.flipCandidate && cfg.enabled && cfg.mode === 'live') {
          pendingFlips.push({ mode: 'live', candidate: decision.flipCandidate, lots: p.initialLots || p.lots || cfg.lotsPerTrade || 1, underlying: p.underlying });
        }
      } catch (e) {
        pushEvent(state, { kind: 'WATCH_ERROR', symbol: p.underlying, contract: p.tradingSymbol, reason: `Close failed: ${e?.message || e}` });
      }
    }

    // Watch OPEN PAPER F&O trades with the SAME guards (Profit Book ₹/lot, SL-TRAIL, APX, UC-FLIP)
    for (const t of paperOpen) {
      const sym = String(t.tradingSymbol || t.sourceMeta?.tradingSymbol || t.symbol || '');
      const q = await fetchLiveOptionContractQuote(t.underlying, t.strike, t.optType, t.expiry, sym || null);
      const ltp = Number(q?.ltp) > 0 ? Number(q.ltp) : Number(t.lastPrice);
      const markFn = _paperFn('updateOptionPaperLiveMark');
      if (Number(q?.ltp) > 0 && markFn) {
        markFn(t.id, Number(q.ltp), q.source || 'angel-ws');
      }
      if (!Number.isFinite(ltp) || ltp <= 0) continue;

      const prevPeak = Math.max(_paperPeakMap.get(t.id) || Number(t.entry) || 0, Number(t.mfePrice) || 0, ltp);
      _paperPeakMap.set(t.id, prevPeak);
      const posLike = {
        underlying: t.underlying,
        entryPrice: Number(t.entry),
        sl: Number(t.stopLoss),
        initialSl: Number(t.initialStopLoss ?? t.stopLoss),
        initialRisk: Math.max(0.5, Math.abs(Number(t.entry) - Number(t.initialStopLoss ?? t.stopLoss))),
        peakPrice: prevPeak,
        target1: Number(t.target1 || 0),
        target2: Number(t.target2 || 0),
        lotSize: Number(t.lotSize || (t.underlying === 'SENSEX' ? 20 : 75)),
        lots: Number(t.qty || 1),
        optType: t.optType,
        trailing: t.slTrailedAt ? 'TRAIL' : null,
        openedAt: t.openedAt ? Date.parse(String(t.openedAt)) || Number(t.openedAt) : Date.now(),
      };
      const dteNow = t.expiry ? daysToExpiry(t.expiry) : (t.sourceMeta?.dte ?? null);
      const ctx = _computeFnoGuardContext(posLike, ltp, boardSnap, dteNow);
      const decision = _evaluateFnoExitAndTrail({ cfg, ctx, posLike, ltp, istMin, dteNow });

      if (decision.exitReason && typeof paperMod.closePaperTrade === 'function') {
        const tag = decision.exitReason.startsWith('PROFIT_BOOK')
          ? 'PROFIT_BOOK'
          : decision.exitReason === 'UC_FLIP_REVERSE'
            ? 'UC_FLIP'
            : decision.exitReason.startsWith('APX')
              ? 'APX_CUT'
              : 'FNO_GUARD';
        const closed = paperMod.closePaperTrade(t.id, { [t.symbol]: { price: ltp, ts: Date.now() } }, tag);
        if (closed?.ok) {
          _stampExitCooldown(state, 'paper', t.underlying, t.optType, decision.exitReason);
          _paperPeakMap.delete(t.id);
          const pnlNet = closed.trade?.netPnl ?? closed.trade?.realizedPnl ?? r2((ltp - posLike.entryPrice) * posLike.lotSize * posLike.lots);
          dirty = true;
          pushEvent(state, {
            kind: tag === 'PROFIT_BOOK' ? 'PAPER_PROFIT_BOOK' : tag === 'UC_FLIP' ? 'PAPER_UC_FLIP' : 'PAPER_CLOSE',
            symbol: t.underlying,
            contract: t.label || t.symbol,
            closePrice: ltp,
            pnlINR: pnlNet,
            reason: decision.exitReason,
          });
          closures.push({ contract: t.label || t.symbol, pnlINR: pnlNet, reason: decision.exitReason });
          if (decision.exitReason === 'UC_FLIP_REVERSE' && decision.flipCandidate && cfg.enabled && cfg.mode === 'paper') {
            pendingFlips.push({ mode: 'paper', candidate: decision.flipCandidate, lots: posLike.lots || cfg.lotsPerTrade || 1, underlying: t.underlying });
          }
        }
        continue;
      }

      if (decision.proposedSl && typeof paperMod.updatePaperTradeStopLoss === 'function') {
        const tr = paperMod.updatePaperTradeStopLoss(t.id, decision.proposedSl, 'INDIA');
        if (tr?.updated) {
          dirty = true;
          pushEvent(state, {
            kind: 'PAPER_TRAIL',
            symbol: t.underlying,
            contract: t.label || t.symbol,
            sl: decision.proposedSl,
            reason: `${decision.trailKind || 'SL-TRAIL'} moved paper SL to ₹${decision.proposedSl}`,
          });
        }
      }
    }

    for (const fl of pendingFlips) {
      _flipCooldown.set(fl.underlying, Date.now());
      const fresh = loadNseFnoConfig();
      const c = fl.candidate;
      const live = fl.mode === 'live';
      const used = live ? state.liveEntriesToday : state.paperEntriesToday;
      if (!fresh.enabled || fresh.mode !== fl.mode || !fresh.ucFlipReverse || loadConfig().killSwitch ||
          !fresh.underlyings?.[c.symbol] || used >= fresh.dailyMaxTrades || c.fusedScore < fresh.minAiScore ||
          !(live ? c.liveEligibleNow : c.paperEligibleNow) || !isEntryWindowOpen(c.dte).ok ||
          !freshEntriesAllowedFor('INDIA', { isOption: true, isExpiryDay: c.dte === 0 })) {
        pushEvent(state, { kind: 'FLIP_SKIP', symbol: c.symbol, reason: 'Protective exit only: reverse gate closed' });
        continue;
      }
      fl.lots = Math.min(fl.lots, fresh.lotsPerTrade);
      if (fl.mode === 'live') {
        const revRes = await _openLiveOption(fl.candidate, fl.lots, cfg, state, true).catch(() => null);
        if (revRes?.ok) {
          state.autoTradesToday += 1;
          dirty = true;
          pushEvent(state, { kind: 'LIVE_UC_FLIP_OPEN', symbol: fl.underlying, contract: fl.candidate.name, entry: revRes.position.entryPrice, reason: `UC-FLIP reversed into ${fl.candidate.type}` });
        }
      } else {
        const fq = await fetchLiveOptionContractQuote(fl.candidate.symbol, fl.candidate.strike, fl.candidate.type, fl.candidate.expiry, fl.candidate.tradingSymbol, { forEntry: true });
        if (fq?.qualityRejected) {
          dirty = true;
          pushEvent(state, { kind: 'PAPER_SKIP', symbol: fl.underlying, contract: fl.candidate.name, reason: fq.error });
          continue;
        }
        const fLtp = Number(fq?.ltp) || Number(fl.candidate.ltp) || Number(fl.candidate.entry);
        if (fLtp > 0) {
          const pRev = await _openPaperOption(fl.candidate, fLtp, fl.lots, 'nse-fno-uc-flip').catch(() => null);
          if (pRev?.ok) {
            state.paperEntriesToday += 1;
            dirty = true;
            pushEvent(state, { kind: 'PAPER_UC_FLIP_OPEN', symbol: fl.underlying, contract: fl.candidate.name, entry: pRev.levels.entry, reason: `UC-FLIP reversed into ${fl.candidate.type}` });
          }
        }
      }
    }

    if (dirty) saveNseFnoState(state);
    if (typeof sendTelegram === 'function' && closures.length > 0) {
      sendTelegram(`⚡ <b>NSE F&O EXIT</b>\n${closures.map(c => `• ${c.contract} — ${c.reason}: ₹${(c.pnlINR ?? 0) >= 0 ? '+' : ''}${c.pnlINR ?? 0}`).join('\n')}`).catch(() => {});
    }
    return closures;
  });
}

export async function closeNseFnoLivePosition(positionId, reason = 'Manual F&O square-off') {
  return _withLock(async () => {
    const cfg = loadNseFnoConfig();
    const state = loadNseFnoState();
    const p = (state.livePositions || []).find(x => x.id === positionId && (x.status === 'OPEN' || x.status === 'UNKNOWN'));
    if (!p) return { ok: false, error: 'Open LIVE F&O position not found' };
    if (!angelConnected()) return { ok: false, error: 'Angel One SmartAPI not connected' };

    const slFill = await _checkAngelSlAlreadyFilled(p.slOrderId);
    if (slFill?.filled) {
      const px = slFill.price || p.sl;
      const remPnl = (px - p.entryPrice) * p.qty;
      const gross = r2((p.bookedPnlINR || 0) + remPnl);
      const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: px, lotSize: p.qty, perLotRisk: 1000 });
      p.status = 'CLOSED';
      p.closedAt = Date.now();
      p.closePrice = px;
      p.pnlINR = gross;
      p.netPnlINR = r2(gross - cost.estCostPerLotINR);
      p.closeReason = 'Angel One SL already executed';
      p.slOrderId = null;
      _stampExitCooldown(state, 'live', p.underlying, p.optType, p.closeReason);
      pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: p.closeReason });
      saveNseFnoState(state);
      return { ok: true, position: p };
    }

    const q = await fetchLiveOptionContractQuote(p.underlying, p.strike, p.optType, p.expiry, p.tradingSymbol);
    const refPx = Number(q?.ltp) || Number(p.lastLtp) || Number(p.entryPrice);

    const exitResp = await angelPlaceFnoOrder({
      underlying: p.underlying,
      expiry: p.expiry,
      strike: p.strike,
      optType: p.optType,
      tradingSymbol: p.tradingSymbol,
      token: p.token,
      exchange: p.exchange,
      lotSize: p.lotSize,
      side: 'SELL',
      lots: p.lots,
      quantity: p.qty,
      kind: 'EXIT',
      orderType: 'MARKET',
      productType: cfg.productType || 'INTRADAY',
    });
    const vExit = await _angelVerifyOptionFill(exitResp?.orderId, `manual:${p.tradingSymbol}`);
    if (!vExit.verified) {
      return { ok: false, error: `Angel One exit unverified (${vExit.status}) — SL kept armed; retry` };
    }
    if (p.slOrderId) {
      await angelCancelOrder(p.slOrderId, 'STOPLOSS').catch(() => {});
      p.slOrderId = null;
    }
    const closePx = vExit.avgPrice || refPx;
    const remPnl = (closePx - p.entryPrice) * p.qty;
    const gross = r2((p.bookedPnlINR || 0) + remPnl);
    const cost = computeOptionCostEstimate({ venue: p.underlying === 'SENSEX' ? 'BSE' : 'NSE', entry: p.entryPrice, target: closePx, lotSize: p.qty, perLotRisk: 1000 });
    p.status = 'CLOSED';
    p.closedAt = Date.now();
    p.closePrice = closePx;
    p.pnlINR = gross;
    p.netPnlINR = r2(gross - cost.estCostPerLotINR);
    p.closeReason = reason;
    _stampExitCooldown(state, 'live', p.underlying, p.optType, reason);
    pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, closePrice: closePx, pnlINR: p.netPnlINR, reason });
    saveNseFnoState(state);
    return { ok: true, position: p };
  });
}

export async function nseFnoAutoTick(deps, sendTelegram = null, opts = {}) {
  return _withLock(async () => {
    const cfg = loadNseFnoConfig();
    const state = loadNseFnoState();
    const globalCfg = loadConfig();

    if (!cfg.enabled) {
      return { ok: true, idle: 'disabled', mode: cfg.mode };
    }
    if (globalCfg.killSwitch) {
      state.lastDecision = { at: Date.now(), action: 'IDLE', reason: 'Global Kill Switch ON' };
      saveNseFnoState(state);
      return { ok: true, idle: 'kill-switch', mode: cfg.mode };
    }
    if (!(isNseMarketOpen() || isNseOpen())) {
      return { ok: true, idle: 'market-closed', mode: cfg.mode };
    }
    const istMin = istMinutes();
    if (istMin < 9 * 60 + 20) {
      return { ok: true, idle: 'pre-0920-noise-filter', mode: cfg.mode };
    }
    // v21.56+ [AUTO-ONLY QUOTA]: `paperEntriesToday` counts manual opens
    // too (they increment it in _openPaperOption callers), so an active
    // manual user starved the auto engine — 2026-12-28: 9 manual + 6 auto
    // = 15/15 quota and the auto loop stopped scanning entirely. The
    // auto loop's quota must count only AUTO entries (`autoTradesToday`).
    const modeEntriesToday = cfg.mode === 'live' ? state.liveEntriesToday : state.autoTradesToday;
    if (modeEntriesToday >= cfg.dailyMaxTrades) {
      return { ok: true, idle: 'daily-quota-done', tradesToday: modeEntriesToday, mode: cfg.mode };
    }

    // v21.54 [DAILY LOSS CAP — paper AND live]: previously only live checked
    // dailyMaxLossINR, so paper kept re-entering after breaching the cap.
    if (cfg.mode === 'live' && (!cfg.liveArmedAt || !angelConnected())) {
      return { ok: false, idle: 'live-not-armed', error: 'Auto Live paused — Angel One or LIVE arm missing' };
    }
    const fnoCfgCaps = computeFnoRiskCaps(cfg);
    if (fnoCfgCaps.dailyMaxLossINR > 0) {
      let dayPnl = 0;
      let dayPnlLabel = '';
      if (cfg.mode === 'live') {
        dayPnl = livePositionsDayRealizedPnl(state);
        dayPnlLabel = 'Live';
      } else {
        let closedToday = [];
        try { closedToday = getPaperSummary()?.closedToday || []; } catch { closedToday = []; }
        dayPnl = computePaperFnoDayNetPnl(closedToday);
        dayPnlLabel = 'Paper';
      }
      if (dayPnl <= -fnoCfgCaps.dailyMaxLossINR) {
        state.lastDecision = { at: Date.now(), action: 'IDLE', reason: `${dayPnlLabel} F&O daily loss cap hit (day net ₹${dayPnl} ≤ −₹${fnoCfgCaps.dailyMaxLossINR})` };
        saveNseFnoState(state);
        return { ok: true, idle: 'daily-loss-cap', dayPnl, dailyMaxLossINR: fnoCfgCaps.dailyMaxLossINR, mode: cfg.mode };
      }
    }

    state.lastRunAt = Date.now();
    const board = await buildNseFnoBoard(deps, { force: !!opts?.force });
    if (board) _lastBoardSnapshot = board;
    const trades = Array.isArray(board?.trades) ? board.trades : [];
    // v21.54: after an SL-like exit, observe when the stale setup disappears
    // so only a genuinely fresh setup can re-qualify after the lockout.
    // MUST persist: the reset stamp is what clears needsReset on later ticks;
    // without the save, setupResets stayed {} forever and the reset gate
    // could never open (live 2026-12-24).
    if (_observeFnoSetupResets(state, cfg, trades, Date.now())) saveNseFnoState(state);

    const paperOpen = _paperFn('getOpenPaperTradesFast')?.('INDIA') ?? getPaperSummary()?.open ?? [];
    const fnoPaperOpen = paperOpen.filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    await _reconcileUnknownLivePositions(state).catch(() => {});
    const liveOpen = (state.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
    // AUTO slot cap counts ONLY auto-opened trades. Manual paper trades
    // (source 'nse-fno-paper') are deliberate user risk — they must not
    // starve the auto engine: live 2026-12-24 had 4 manual opens vs cap 2,
    // so every auto tick reported "slots full (4/2)" and never scanned.
    // Manual opens still count via the combined-risk budget below (not
    // the slot check, bucket cap, or dup-strike guard).
    const isAutoPaper = (t) => String(t?.source || '').startsWith('nse-fno-auto-paper');
    const autoModeOpen = cfg.mode === 'live' ? liveOpen : fnoPaperOpen.filter(isAutoPaper);

    if (autoModeOpen.length >= cfg.maxOpenPositions) {
      state.lastDecision = { at: Date.now(), action: 'IDLE', reason: `Max open ${cfg.mode} F&O auto slots full (${autoModeOpen.length}/${cfg.maxOpenPositions})` };
      saveNseFnoState(state);
      return { ok: true, idle: 'max-open-positions', openCount: autoModeOpen.length };
    }

    // v21.56+ [PAPER SCORE FLOOR 90 + DEEP-SL GATE]: see
    // fnoAutoMinScore / fnoPaperSlPctOk — ledger-measured, paper-only.
    const minScore = fnoAutoMinScore(cfg);
    const slPctOk = (c) => fnoPaperSlPctOk(c, cfg);
    // FEE-AWARE COST GATE (hard re-check at entry): board scores with the
    // same cap, but re-verify here so a stale board snapshot or manual
    // board call can never open a cost-toxic trade. costR > maxEntryCostR
    // (0 disables) = skip candidate, try next.
    const maxCostR = Number(cfg.maxEntryCostR);
    const costGateOn = Number.isFinite(maxCostR) && maxCostR > 0;
    const pickCaps = computeFnoRiskCaps(cfg);
    // Risk budget still sees ALL open F&O positions (manual included).
    const modeOpen = cfg.mode === 'live' ? liveOpen : fnoPaperOpen;
    const modeOpenRiskINR = computeFnoOpenRiskINR(modeOpen, cfg.mode === 'live' ? 'live' : 'paper');

    // v21.54: risk caps are enforced while PICKING too, so an oversized first
    // candidate cannot shadow a later compliant one.
    const pickRiskOk = (c) => {
      if (!(pickCaps.dailyMaxLossINR > 0)) return true;
      const r = computeFnoCandidateRiskINR(c, cfg.lotsPerTrade);
      if (r <= 0) return true; // unknown card levels → actual entry gate re-checks
      if (r > pickCaps.perTradeMaxRiskINR) {
        pushEvent(state, { kind: 'RISK_SKIP', symbol: c.symbol, contract: c.name, reason: `SL risk ₹${r} > per-trade cap ₹${pickCaps.perTradeMaxRiskINR}` });
        return false;
      }
      if (modeOpenRiskINR + r > pickCaps.combinedOpenRiskMaxINR) {
        pushEvent(state, { kind: 'RISK_SKIP', symbol: c.symbol, contract: c.name, reason: `Combined risk ₹${(modeOpenRiskINR + r).toFixed(2)} > cap ₹${pickCaps.combinedOpenRiskMaxINR}` });
        return false;
      }
      return true;
    };

    // v21.58 [TREND-FLIP PAUSE]: superfast regime-change gate. Uses the
    // LIVE spot + ST(5m)/VWAP from the board snapshot (freshest 5s
    // cache, not the 20s tick), so a flip is caught on the tick
    // right after it happens. A fresh ST flip is an absolute block
    // for this candidate; a sustained flip pauses it for flipPauseMin
    // (stamped in state.flipPauses so the next ticks also skip it
    // even if the ST line re-joins). Applies to PAPER and LIVE.
    const flipPauseMin = Number(cfg.flipPauseMin) > 0 ? Number(cfg.flipPauseMin) : 0;
    const flipPauseOk = (c) => {
      if (!flipPauseMin || !board?.indices?.[c.symbol]) return true;
      const d = fnoTrendFlipPause(c, board.indices[c.symbol], { pauseMin: flipPauseMin });
      if (!d.paused) return true;
      if (d.freshFlip) {
        pushEvent(state, { kind: 'FLIP_PAUSE', symbol: c.symbol, contract: c.name, reason: d.reason });
        return false;
      }
      if (!state.flipPauses || typeof state.flipPauses !== 'object') state.flipPauses = {};
      const until = Number(state.flipPauses[c.symbol]) || 0;
      if (until > Date.now()) return false;
      state.flipPauses[c.symbol] = Date.now() + flipPauseMin * 60_000;
      pushEvent(state, { kind: 'FLIP_PAUSE', symbol: c.symbol, contract: c.name, reason: d.reason });
      return false;
    };
    // v21.58+ [GATE DIAGNOSTICS]: when no pick clears, record the FIRST failing
    // gate per candidate (same order as the pick predicate) so "none cleared"
    // is debuggable from lastDecision alone. Pure reads only — flip/risk side
    // effects stay inside flipPauseOk / pickRiskOk, never re-run here.
    const _diagFlipBlocked = (c) => {
      if (!flipPauseMin || !board?.indices?.[c.symbol]) return false;
      if (fnoTrendFlipPause(c, board.indices[c.symbol], { pauseMin: flipPauseMin }).paused) return true;
      return (Number(state.flipPauses?.[c.symbol]) || 0) > Date.now();
    };
    const _diagRiskFail = (c) => {
      if (!(pickCaps.dailyMaxLossINR > 0)) return false;
      const r = computeFnoCandidateRiskINR(c, cfg.lotsPerTrade);
      if (r <= 0) return false;
      return r > pickCaps.perTradeMaxRiskINR || modeOpenRiskINR + r > pickCaps.combinedOpenRiskMaxINR;
    };
    const _gateDiag = () => trades.map((c) => {
      const reasons = [];
      if (!cfg.underlyings?.[c.symbol]) reasons.push('underlying-off');
      if (_diagFlipBlocked(c)) reasons.push('flip-pause');
      if (cfg.mode === 'live') {
        if (!c.strongBoardQualified) reasons.push('not-strong-board');
        if (!c.liveEligibleNow) reasons.push('not-live-eligible');
      } else {
        if (cfg.requireStrongBoard && !c.strongBoardQualified) reasons.push('not-strong-board');
        if (!cfg.allowPaperOnModelChain && !c.liveChain) reasons.push('no-live-chain');
        if (!c.paperEligibleNow) reasons.push('not-paper-eligible');
      }
      if (!Number.isFinite(Number(c.fusedScore)) || (c.fusedScore || 0) < minScore) reasons.push(`score ${c.fusedScore ?? '—'} < ${minScore}`);
      if (cfg.mode === 'paper' && String(c.symbol).toUpperCase() === 'SENSEX') {
        const sFloor = fnoSensexPaperScoreFloor(cfg);
        if (sFloor == null || (c.fusedScore || 0) < sFloor) reasons.push(sFloor == null ? 'sensex-live-ready-block' : `score ${c.fusedScore ?? '—'} < sensex-floor ${sFloor}`);
      }
      if (!slPctOk(c)) reasons.push('sl-pct>30');
      if (costGateOn) {
        const est = c.costEstimate && Number.isFinite(Number(c.costEstimate.costR))
          ? c.costEstimate
          : computeOptionCostEstimate({
            venue: c.symbol === 'SENSEX' ? 'BSE' : 'NSE',
            entry: c.entry || c.ltp, target: c.target || c.target1, lotSize: c.lotSize,
            perLotRisk: c.perLotRisk, maxCostR,
          });
        if (!est.costOk) reasons.push(`costR ${est.costR ?? '—'} > ${maxCostR}`);
      }
      if (!isEntryWindowOpen(c.dte).ok) reasons.push('entry-window-closed');
      if (!freshEntriesAllowedFor('INDIA', { isOption: true, isExpiryDay: c.dte === 0 })) reasons.push('fresh-entries-blocked');
      const bucket = fnoCorrelatedBucket(c.symbol);
      if (autoModeOpen.filter(p => fnoCorrelatedBucket(p.underlying || p.symbol) === bucket).length >= Math.max(cfg.maxOpenPositions, cfg.maxPerUnderlying)) reasons.push('bucket-full');
      if (autoModeOpen.some(p => p.underlying === c.symbol && p.optType === c.type && Math.round(p.strike) === Math.round(c.strike))) reasons.push('dup-strike');
      if (_diagRiskFail(c)) reasons.push('risk-cap');
      if (_isNseFnoCooldownBlocked(state, cfg, c.symbol, c.type, Date.now())) reasons.push('cooldown');
      const gateFails = Object.entries(c.gates || {}).filter(([_k, v]) => v === false).map(([k]) => k).join(',');
      return { symbol: c.symbol, name: c.name, score: c.fusedScore ?? null, tier: c.tier ?? null, strong: c.strongBoardQualified === true, liveElig: c.liveEligibleNow === true, fails: reasons, gateFails: gateFails || undefined };
    });
    const pick = trades.find((c) => {
      if (!cfg.underlyings?.[c.symbol]) return false;
      if (!flipPauseOk(c)) return false;
      if (cfg.mode === 'live') {
        if (!c.strongBoardQualified || !c.liveEligibleNow) return false;
      } else {
        if (cfg.requireStrongBoard && !c.strongBoardQualified) return false;
        if (!cfg.allowPaperOnModelChain && !c.liveChain) return false;
        if (!c.paperEligibleNow) return false;
      }
      if (!Number.isFinite(Number(c.fusedScore)) || (c.fusedScore || 0) < minScore) return false;
      // v21.57+ [SENSEX LIVE-READY GATE]: SENSEX paper entries need a
      // higher floor (95) or are blocked entirely when Bot Lab has no
      // live-ready SENSEX strategy. See fnoSensexPaperScoreFloor.
      if (cfg.mode === 'paper' && String(c.symbol).toUpperCase() === 'SENSEX') {
        const sFloor = fnoSensexPaperScoreFloor(cfg);
        if (sFloor == null || (c.fusedScore || 0) < sFloor) return false;
      }
      if (!slPctOk(c)) return false;
      if (costGateOn) {
        const est = c.costEstimate && Number.isFinite(Number(c.costEstimate.costR))
          ? c.costEstimate
          : computeOptionCostEstimate({
            venue: c.symbol === 'SENSEX' ? 'BSE' : 'NSE',
            entry: c.entry || c.ltp, target: c.target || c.target1, lotSize: c.lotSize,
            perLotRisk: c.perLotRisk, maxCostR,
          });
        if (!est.costOk) return false;
      }
      const win = isEntryWindowOpen(c.dte);
      if (!win.ok) return false;
      if (!freshEntriesAllowedFor('INDIA', { isOption: true, isExpiryDay: c.dte === 0 })) return false;

      // v21.54 [CORRELATED BUCKET]: NIFTY + SENSEX share one exposure bucket.
      // Bucket cap applies to AUTO opens only — a manual trade on one
      // index must not permanently veto the other index's auto setups.
      // The cap is the GLOBAL maxOpenPositions (2), not maxPerUnderlying
      // (1): with maxPerUnderlying=1 a single open auto trade blocked the
      // other index forever (live 2026-12-24: NIFTY25350 open, every
      // Sensex card rejected by sameBucket>=1). The slot check above
      // already enforces the global cap; the bucket cap only needs to
      // prevent one index from taking both slots.
      const bucket = fnoCorrelatedBucket(c.symbol);
      const sameBucket = autoModeOpen.filter(p => fnoCorrelatedBucket(p.underlying || p.symbol) === bucket).length;
      if (sameBucket >= Math.max(cfg.maxOpenPositions, cfg.maxPerUnderlying)) return false;
      const dupSym = autoModeOpen.some(
        p => p.underlying === c.symbol && p.optType === c.type && Math.round(p.strike) === Math.round(c.strike),
      );
      if (dupSym) return false;

      if (!pickRiskOk(c)) return false;
      if (_isNseFnoCooldownBlocked(state, cfg, c.symbol, c.type, Date.now())) return false;
      return true;
    });

    if (!pick) {
      const diag = trades.length ? _gateDiag() : [];
      state.lastDecision = {
        at: Date.now(),
        action: 'SCAN',
        reason: trades.length > 0
          ? `Scanned ${trades.length} setup(s) — none cleared ${cfg.mode.toUpperCase()} gates (minScore ${minScore}${cfg.mode === 'live' || cfg.requireStrongBoard ? ', Strong Board required' : ''})`
          : 'No index option candidates on board',
        diagnostics: diag.length ? diag : undefined,
      };
      saveNseFnoState(state);
      return { ok: true, idle: 'no-qualified-setup', scanned: trades.length, diagnostics: diag };
    }

    if (cfg.mode === 'live') {
      const liveRes = await _openLiveOption(pick, cfg.lotsPerTrade, cfg, state, true);
      if (!liveRes.ok) {
        state.lastDecision = { at: Date.now(), action: 'SKIP_LIVE', contract: pick.name, reason: liveRes.error };
        saveNseFnoState(state);
        return { ok: false, mode: 'live', skipped: pick.name, error: liveRes.error };
      }
      state.autoTradesToday += 1;
      state.lastDecision = { at: Date.now(), action: 'ENTERED_LIVE', contract: pick.name, score: pick.fusedScore, entry: liveRes.position.entryPrice };
      saveNseFnoState(state);
      if (typeof sendTelegram === 'function') {
        sendTelegram(`🤖⚡ <b>NSE F&O AUTO LIVE (ANGEL ONE)</b>\n${pick.name} (${pick.tier} ${pick.fusedScore})\nLots: ${liveRes.position.lots} · Entry ₹${liveRes.position.entryPrice}\nSL ₹${liveRes.position.sl} · T1 ₹${liveRes.position.target1} · T2 ₹${liveRes.position.target2}`).catch(() => {});
      }
      return { ok: true, mode: 'live', entered: pick.name, position: liveRes.position };
    }

    const q = (pick.liveChain || angelFeedEnabled())
      ? await fetchLiveOptionContractQuote(pick.symbol, pick.strike, pick.type, pick.expiry, pick.tradingSymbol, { forEntry: true })
      : null;
    if (q?.qualityRejected) {
      state.lastDecision = { at: Date.now(), action: 'SKIP_PAPER', contract: pick.name, reason: q.error };
      pushEvent(state, { kind: 'PAPER_SKIP', symbol: pick.symbol, contract: pick.name, reason: q.error });
      saveNseFnoState(state);
      return { ok: false, mode: 'paper', skipped: pick.name, error: q.error };
    }
    const fillLtp = Number(q?.ltp) || Number(pick.ltp) || Number(pick.entry);
    if (!(fillLtp > 0)) {
      return { ok: false, mode: 'paper', error: `No valid LTP for ${pick.name}` };
    }
    const paperRes = await _openPaperOption(pick, fillLtp, cfg.lotsPerTrade, 'nse-fno-auto-paper');
    if (paperRes.ok) {
      state.autoTradesToday += 1;
      state.paperEntriesToday += 1;
      state.cooldowns[`paper:${pick.symbol}|${pick.type}`] = Date.now();
      state.lastDecision = { at: Date.now(), action: 'ENTERED_PAPER', contract: pick.name, score: pick.fusedScore, entry: paperRes.levels.entry };
      pushEvent(state, {
        kind: 'AUTO_PAPER_OPEN',
        symbol: pick.symbol,
        contract: pick.name,
        lots: cfg.lotsPerTrade,
        entry: paperRes.levels.entry,
        sl: paperRes.levels.stopLoss,
        target1: paperRes.levels.target1,
        target2: paperRes.levels.target2,
        reason: `${pick.tier} ${pick.fusedScore} · ${pick.marketLabTrigger || pick.signalLabel}`,
      });
      saveNseFnoState(state);
      if (typeof sendTelegram === 'function') {
        sendTelegram(`🧪 <b>NSE F&O AUTO PAPER</b>\n${pick.name} (${pick.tier} ${pick.fusedScore})\nLots: ${cfg.lotsPerTrade} · Entry ₹${paperRes.levels.entry} · SL ₹${paperRes.levels.stopLoss} · T2 ₹${paperRes.levels.target2}`).catch(() => {});
      }
      return { ...paperRes, mode: 'paper', entered: pick.name };
    }
    state.lastDecision = { at: Date.now(), action: 'SKIP_PAPER', contract: pick.name, reason: paperRes.error };
    saveNseFnoState(state);
    return { ...paperRes, mode: 'paper', skipped: pick.name };
  });
}

const _contractResolveAttemptedAt = new Map();

async function _ensureOpenContractsSubscribed(liveOpen = [], paperOpen = []) {
  if (!angelFeedEnabled()) return 0;
  const now = Date.now();
  const toWatch = [];

  for (const p of liveOpen) {
    if (p?.token && p?.exchange) {
      toWatch.push({
        token: p.token,
        exchange: p.exchange,
        tradingSymbol: p.tradingSymbol,
        underlying: p.underlying,
        expiry: p.expiry,
        strike: p.strike,
        optType: p.optType,
      });
    }
  }

  for (const t of paperOpen) {
    const key = `${t.underlying}|${t.expiry}|${Math.round(Number(t.strike) || 0)}|${t.optType}`;
    const metaTok = t.token || t.sourceMeta?.token;
    const metaExch = t.exchange || t.sourceMeta?.exchange || (t.underlying === 'SENSEX' ? 'BFO' : 'NFO');
    const metaSym = t.tradingSymbol || t.sourceMeta?.tradingSymbol || null;
    if (metaTok) {
      toWatch.push({
        token: metaTok,
        exchange: metaExch,
        tradingSymbol: metaSym,
        underlying: t.underlying,
        expiry: t.expiry,
        strike: t.strike,
        optType: t.optType,
      });
      continue;
    }
    const lastTry = _contractResolveAttemptedAt.get(key) || 0;
    if (now - lastTry < 15_000) continue;
    _contractResolveAttemptedAt.set(key, now);
    try {
      const c = await resolveAngelOptionContract({
        underlying: t.underlying,
        expiry: t.expiry,
        strike: t.strike,
        optType: t.optType,
        tradingSymbol: metaSym,
      });
      if (c) {
        if (!t.tradingSymbol && c.tradingSymbol) t.tradingSymbol = c.tradingSymbol;
        if (!t.token && c.token) t.token = c.token;
        if (!t.exchange && c.exchange) t.exchange = c.exchange;
        const backfillFn = _paperFn('backfillOptionPaperContract');
        if (backfillFn) backfillFn(t.id, c);
        toWatch.push(c);
      }
    } catch { /* scrip master may still be loading */ }
  }

  if (toWatch.length > 0) {
    const nAdded = watchAngelOptionContracts(toWatch);
    if (typeof refreshAngelOptionTicksIfIdle === 'function') {
      await refreshAngelOptionTicksIfIdle(toWatch, 3_000, toWatch).catch(() => 0);
    }
    return nAdded;
  }
  return 0;
}

function _collectPriorityOptionContracts() {
  const priority = [];
  const seen = new Set();
  const push = (item) => {
    if (!item) return;
    const tok = item.token || item.angelToken || item.sourceMeta?.token;
    const exch = item.exchange || item.angelExchange || (item.underlying === 'SENSEX' || item.symbol === 'SENSEX' ? 'BFO' : 'NFO');
    const sym = item.tradingSymbol || item.sourceMeta?.tradingSymbol;
    if (!tok) return;
    const k = `${exch}:${tok}`;
    if (seen.has(k)) return;
    seen.add(k);
    priority.push({
      token: String(tok).trim(),
      exchange: exch,
      tradingSymbol: sym || null,
      underlying: item.underlying || item.symbol || (exch === 'BFO' ? 'SENSEX' : 'NIFTY'),
      expiry: item.expiry || null,
      strike: Number(item.strike) || null,
      optType: item.optType || item.type || null,
    });
  };
  try {
    const st = loadNseFnoState();
    for (const p of st.livePositions || []) {
      if (p.status === 'OPEN' || p.status === 'UNKNOWN') push(p);
    }
  } catch { /* ignore */ }
  try {
    const paperOpen = _paperFn('getOpenPaperTradesFast')?.('INDIA') ?? getPaperSummary()?.open ?? [];
    for (const t of paperOpen) {
      if (t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX')) push(t);
    }
  } catch { /* ignore */ }
  try {
    const b = getCachedNseFnoBoard(90_000) || _lastBoardSnapshot;
    for (const c of b?.trades || []) push(c);
  } catch { /* ignore */ }
  return priority;
}

export async function nseFnoStatus() {
  const cfg = loadNseFnoConfig();
  const state = loadNseFnoState();
  const globalCfg = loadConfig();
  const paper = getPaperSummary();
  const rawPaperOpen = (paper?.open || []).filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
  const paperClosedToday = (paper?.closedToday || []).filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
  const rawLiveOpen = (state.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
  const liveClosed = (state.livePositions || []).filter(p => p.status === 'CLOSED').slice(-30).reverse();

  // Ensure open live & paper contracts stay subscribed on Angel One WebSocket 2.0
  await _ensureOpenContractsSubscribed(rawLiveOpen, rawPaperOpen).catch(() => {});

  const now = Date.now();
  const liveOpen = rawLiveOpen.map(p => {
    const ws = getAngelContractTick({
      underlying: p.underlying,
      expiry: p.expiry,
      strike: p.strike,
      optType: p.optType,
      tradingSymbol: p.tradingSymbol,
    }, 60_000);
    const ltp = Number(ws?.ltp) > 0 ? Number(ws.ltp) : (Number(p.lastLtp) > 0 ? Number(p.lastLtp) : Number(p.entryPrice));
    const livePnl = r2((p.bookedPnlINR || 0) + (ltp - Number(p.entryPrice || 0)) * Number(p.qty || 0));
    return {
      ...p,
      lastLtp: ltp,
      tickSource: ws?.ltp > 0 ? (ws.source || 'angel-ws') : (p.tickSource || 'last'),
      tickAgeMs: ws?.receivedAt ? Math.max(0, now - ws.receivedAt) : null,
      livePnlINR: livePnl,
    };
  });

  const paperOpen = rawPaperOpen.map(t => {
    const tradingSymbol = t.tradingSymbol || t.sourceMeta?.tradingSymbol || null;
    const ws = getAngelContractTick({
      underlying: t.underlying,
      expiry: t.expiry,
      strike: t.strike,
      optType: t.optType,
      tradingSymbol,
    }, 60_000);
    const ltp = Number(ws?.ltp) > 0 ? Number(ws.ltp) : (Number(t.lastPrice) > 0 ? Number(t.lastPrice) : Number(t.entry));
    const qty = Number(t.qty || 1);
    const lotSize = Number(t.lotSize || 1);
    const livePnl = r2((ltp - Number(t.entry || 0)) * qty * lotSize);
    return {
      ...t,
      tradingSymbol,
      lastPrice: ltp,
      tickSource: ws?.ltp > 0 ? (ws.source || 'angel-ws') : (t.tickSource || 'chain'),
      tickAgeMs: ws?.receivedAt ? Math.max(0, now - ws.receivedAt) : null,
      unrealizedPnl: livePnl,
    };
  });

  const niftyTick = getAngelTick('NIFTY', 60_000);
  const sensexTick = getAngelTick('SENSEX', 60_000);

  return {
    ok: true,
    config: cfg,
    globalKillSwitch: !!globalCfg.killSwitch,
    angelConnected: angelConnected(),
    angelFeed: angelPublicStatus(),
    fnoScrips: angelScripMasterStatus(),
    sessionOpen: isNseMarketOpen() || isNseOpen(),
    istMin: istMinutes(),
    day: state.day,
    autoTradesToday: state.autoTradesToday,
    liveEntriesToday: state.liveEntriesToday,
    paperEntriesToday: state.paperEntriesToday,
    liveDayRealizedPnlINR: livePositionsDayRealizedPnl(state),
    brokerWallet: resolveFnoWallet(cfg, await angelFunds().catch(() => null)),
    lastRunAt: state.lastRunAt,
    lastDecision: state.lastDecision,
    spotTicks: {
      NIFTY: niftyTick || null,
      SENSEX: sensexTick || null,
    },
    liveOpen,
    liveClosed,
    paperOpen,
    paperClosedToday,
    events: state.events.slice(-30).reverse(),
  };
}

export async function getNseFnoChainSnapshot(symbol = 'NIFTY') {
  const sym = symbol === 'SENSEX' ? 'SENSEX' : 'NIFTY';
  const desk = await getOptionsDesk(sym);
  if (!desk || !angelFeedEnabled()) return desk;

  const spotTick = getAngelTick(sym, 60_000);
  const liveSpot = (spotTick?.ltp > 0) ? spotTick.ltp : Number(desk.spot || 0);
  try {
    if (liveSpot > 0) {
      const contracts = await getAngelWeeklyOptionContracts(sym, desk.expiry || '', liveSpot, 8);
      if (contracts.length > 0) watchAngelOptionContracts(contracts);
    }
  } catch { /* non-fatal */ }

  const outRows = Array.isArray(desk.rows) ? desk.rows.map(r => {
    const ce = getAngelContractTick({ underlying: sym, expiry: desk.expiry, strike: r.strike, optType: 'CE' }, 60_000);
    const pe = getAngelContractTick({ underlying: sym, expiry: desk.expiry, strike: r.strike, optType: 'PE' }, 60_000);
    return {
      ...r,
      callLTP: (ce?.ltp > 0) ? ce.ltp : r.callLTP,
      putLTP: (pe?.ltp > 0) ? pe.ltp : r.putLTP,
      callSource: (ce?.ltp > 0) ? 'angel-ws' : undefined,
      putSource: (pe?.ltp > 0) ? 'angel-ws' : undefined,
    };
  }) : desk.rows;

  return {
    ...desk,
    spot: liveSpot > 0 ? liveSpot : desk.spot,
    spotSource: (spotTick?.ltp > 0) ? 'angel-ws' : desk.source,
    rows: outRows,
  };
}

/**
 * Ultra-fast delta tick snapshot (`/api/ai/nse-fno/live-ticks`) for immediate
 * UI sync or seamless fallback whenever SSE drops / buffers.
 */
export async function getNseFnoLiveTicksSnapshot(sinceSeq = -1) {
  try {
    const st = angelPublicStatus();
    if (angelFeedEnabled() && (st.state === 'free' || st.state === 'error')) {
      startAngelFeed();
    }
    if (isNseMarketOpen() || isNseOpen()) {
      const priority = _collectPriorityOptionContracts();
      await Promise.allSettled([
        refreshAngelSpotTicksIfIdle(900),
        typeof refreshAngelOptionTicksIfIdle === 'function'
          ? refreshAngelOptionTicksIfIdle(null, 2_500, priority)
          : Promise.resolve(0),
      ]);
    }
  } catch { /* non-fatal */ }
  const snap = getAngelHubSnapshot(Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : -1);
  return {
    ok: true,
    angel: angelPublicStatus(),
    seq: snap.seq,
    ticks: snap.ticks,
    asOf: Date.now(),
  };
}

/**
 * 100ms batched SSE handler (`/api/ai/nse-fno/stream`),
 * leading edge + latest quote per instrument, independent of candle ingestion.
 */
export function nseFnoStreamHandler(req, res) {
  try {
    const st = angelPublicStatus();
    if (angelFeedEnabled() && (st.state === 'free' || st.state === 'error')) {
      startAngelFeed();
    }
    ensureAngelWeeklyChainSubscribed({}, true).catch(() => {});
  } catch { /* non-fatal */ }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let dead = false;
  const writeEvent = (event, data) => {
    if (dead) return;
    if ((res.socket?.writableLength || 0) > 128 * 1024) {
      dead = true;
      cleanup();
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      dead = true;
      cleanup();
    }
  };

  let pendingTicks = {};
  let hasPending = false;
  let flushTimer = null;
  let lastFlushAt = 0;

  const flushBatch = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (dead || !hasPending) return;
    const batch = pendingTicks;
    pendingTicks = {};
    hasPending = false;
    lastFlushAt = Date.now();
    writeEvent('tick', {
      ticks: batch,
      labs: liveIndexLabs(batch),
      angel: angelPublicStatus(),
      asOf: lastFlushAt,
    });
  };

  const unsub = subscribeAngelTicks((key, tick) => {
    pendingTicks[key] = tick;
    hasPending = true;
    const elapsed = Date.now() - lastFlushAt;
    if (!flushTimer && elapsed >= 100) {
      flushBatch();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(flushBatch, Math.max(1, 100 - elapsed));
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    }
  });

  // Ensure any open LIVE & PAPER option contracts are subscribed immediately
  try {
    const stNow = loadNseFnoState();
    const liveOpen = (stNow.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
    const paperList = _paperFn('getOpenPaperTradesFast')?.('INDIA') ?? getPaperSummary()?.open ?? [];
    const paperOpen = paperList.filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    _ensureOpenContractsSubscribed(liveOpen, paperOpen).catch(() => {});
  } catch { /* non-fatal */ }

  // Initial snapshot immediately on connect + immediate priority option refresh if idle
  refreshAngelSpotTicksIfIdle(900).catch(() => {});
  if (typeof refreshAngelOptionTicksIfIdle === 'function' && (isNseMarketOpen() || isNseOpen())) {
    refreshAngelOptionTicksIfIdle(null, 2_500, _collectPriorityOptionContracts()).catch(() => {});
  }
  const snap = getAngelHubSnapshot(-1);
  writeEvent('snapshot', {
    angel: angelPublicStatus(),
    seq: snap.seq,
    ticks: snap.ticks,
    asOf: Date.now(),
  });

  // Keep NIFTY & SENSEX spot AND watched option contracts fresh during live hours even if WS pauses on any strike
  let spotBeatCount = 0;
  const spotTimer = setInterval(() => {
    if (dead) return;
    if (isNseMarketOpen() || isNseOpen()) {
      refreshAngelSpotTicksIfIdle(900).catch(() => {});
      spotBeatCount = (spotBeatCount + 1) % 3;
      if (spotBeatCount === 0 && typeof refreshAngelOptionTicksIfIdle === 'function') {
        refreshAngelOptionTicksIfIdle(null, 2_500, _collectPriorityOptionContracts()).catch(() => {});
      }
    }
  }, 500);
  if (spotTimer.unref) spotTimer.unref();

  const pingTimer = setInterval(() => {
    if (dead) return;
    writeEvent('heartbeat', {
      angel: angelPublicStatus(),
      asOf: Date.now(),
    });
  }, 4_000);
  if (pingTimer.unref) pingTimer.unref();

  function cleanup() {
    dead = true;
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    clearInterval(spotTimer);
    clearInterval(pingTimer);
    unsub();
  }

  req.on('close', cleanup);
  req.on('error', cleanup);
}

let _sniperUnsub = null;
const _sniperLastWatch = new Map();
let _sniperLastEntryAt = 0;
let _sniperCtxMemo = { at: 0, cfg: null, liveOpen: [], paperOpen: [] };

function _getSniperCtx(now = Date.now()) {
  if (_sniperCtxMemo.cfg && (now - _sniperCtxMemo.at) < 250) {
    return _sniperCtxMemo;
  }
  const cfg = loadNseFnoConfig();
  const state = loadNseFnoState();
  const liveOpen = (state.livePositions || []).filter(p => p.status === 'OPEN');
  const paperRaw = _paperFn('getOpenPaperTradesFast')?.('INDIA') ?? getPaperSummary()?.open ?? [];
  const paperOpen = paperRaw.filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
  _sniperCtxMemo = { at: now, cfg, liveOpen, paperOpen };
  return _sniperCtxMemo;
}

/**
 * Arms tick-by-tick Angel WS 2.0 listener when SNIPER ON:
 *   • Open live/paper F&O contract ticks immediately evaluate Profit Book, SL-TRAIL, APX, & SL
 *   • Cached Strong Board entries fire instantly when live WS premium lands in entry band
 */
export function ensureNseFnoSniperArmed(deps, sendTelegram = null) {
  if (_sniperUnsub) return true;
  _sniperUnsub = subscribeAngelTicks((key, tick) => {
    try {
      const now = Date.now();
      const { cfg, liveOpen, paperOpen } = _getSniperCtx(now);
      if (cfg.sniperMode === false) return;
      if (!(isNseMarketOpen() || isNseOpen())) return;
      const ltp = Number(tick?.ltp);
      if (!(ltp > 0)) return;
      const kUp = String(key || '').toUpperCase();

      // 1. Contract tick matching an open LIVE or PAPER F&O trade -> fast profit book / trail / SL
      const matchedOpen = liveOpen.some(p =>
        (p.tradingSymbol && `OPT:${String(p.tradingSymbol).toUpperCase()}` === kUp) ||
        `${p.underlying}|${p.expiry}|${Math.round(Number(p.strike) || 0)}|${p.optType}` === kUp,
      ) || paperOpen.some(t =>
        (t.tradingSymbol && `OPT:${String(t.tradingSymbol).toUpperCase()}` === kUp) ||
        `${t.underlying}|${t.expiry}|${Math.round(Number(t.strike) || 0)}|${t.optType}` === kUp,
      );
      if (matchedOpen) {
        const lastW = _sniperLastWatch.get(kUp) || 0;
        if (now - lastW >= 400) {
          _sniperLastWatch.set(kUp, now);
          void watchNseFnoLivePositions(sendTelegram, deps).catch(() => {});
        }
        return;
      }

      // 2. Auto-trade SNIPER entry check when armed & open slot free
      if (!cfg.enabled) return;
      if (now - _sniperLastEntryAt < 2_500) return;
      // Same rule as the tick: manual paper opens never block the sniper.
      const sniperModeOpen = cfg.mode === 'live' ? liveOpen
        : paperOpen.filter(t => String(t?.source || '').startsWith('nse-fno-auto-paper'));
      if (sniperModeOpen.length >= cfg.maxOpenPositions) return;
      const boardSnap = _liveBoardForGuards(25_000);
      if (!boardSnap?.trades?.length) return;
      const hitCand = boardSnap.trades.find(c => {
        if (!cfg.underlyings?.[c.symbol]) return false;
        if (cfg.mode === 'live' && (!c.strongBoardQualified || !c.liveEligibleNow)) return false;
        const cKey = `${c.symbol}|${c.expiry}|${Math.round(Number(c.strike) || 0)}|${c.type}`;
        const optSym = c.tradingSymbol ? `OPT:${String(c.tradingSymbol).toUpperCase()}` : '';
        if (kUp !== cKey && kUp !== optSym) return false;
        return ltp <= Number(c.entry || ltp) * 1.03 && ltp >= Number(c.stopLoss || 0) * 1.02;
      });
      if (hitCand) {
        // FEE-AWARE COST GATE: sniper delegates to nseFnoAutoTick, but the
        // cost re-check runs there too — no separate sniper entry path.
        _sniperLastEntryAt = now;
        void nseFnoAutoTick(deps, sendTelegram).catch(() => {});
      }
    } catch { /* non-fatal tick guard */ }
  });
  return true;
}

export function __resetNseFnoEngineForTests() {
  if (_sniperUnsub) { try { _sniperUnsub(); } catch { /* ignore */ } _sniperUnsub = null; }
  _sniperCtxMemo = { at: 0, cfg: null, liveOpen: [], paperOpen: [] };
  _lastBoardSnapshot = null;
  _flipCooldown.clear();
  _paperPeakMap.clear();
  _liveSlModifiedAt.clear();
  _sniperLastWatch.clear();
  _liveBreakerUntil = 0;
  _liveBreakerReason = null;
  _lockChain = Promise.resolve();
  saveNseFnoConfig(DEFAULT_NSE_FNO_CFG);
  saveNseFnoState(defaultState(istDateStr()));
}
