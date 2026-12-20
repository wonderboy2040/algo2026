import { entryBlock, unstable } from './executionPrecision.js';
// ============================================================
// server/ai/sniperEntryEngine.js — v21.57.0 [ENTRY SNIPER v2]
// ------------------------------------------------------------
// TICK-TRIGGERED entry integrated directly with mtfDualBoard +
// mtfAutoLink: listens to liveFeed WS ticks (FUT_*, GLOB_*, IN_*),
// matches warm CoinDCX/India MTF Dual Board rows (PRIMARY_5M /
// INTRADAY / SWING) in O(1), checks entry-zone / patient-retest
// trigger, and fires mtfAutoLink's full-gate execution lane
// immediately instead of waiting for the 15s/60s poll timer.
// ============================================================
import { subscribe as subscribeLiveFeed } from '../liveFeed.js';
import {
  loadMtfAutoConfig,
  mtfAutoOpenRows,
  normalizeLinkSymbol,
  recordSniperEvent,
} from './mtfAutoLink.js';
import { peekDualMtfBoards } from './mtfDualBoard.js';
import { loadConfig } from './coindcxOrders.js';
import { evaluateSpreadGate, estimateSlippageBps } from './entryQuality.js';
import {
  patientEntryEnabled, classifyEntry, pullbackLevelFor, levelTouched,
} from './patientEntry.js';

const SNIPER_TICK_COOLDOWN_MS = 250;
const SNIPER_TRIGGER_COOLDOWN_MS = 30_000;
const SNIPER_PENDING_TTL_MS = 90_000;
const SNIPER_MAX_ACTIVE_PENDING = 12;

let _running = false;
let _unsub = null;
let _onTrigger = null;
const _pending = new Map();
const _lastTickAt = new Map();
const _lastFiredAt = new Map();
let _firedCount = 0;

function _now() { return Date.now(); }
function _key(sym, side) { return `${String(sym || '').toUpperCase()}|${String(side || '').toUpperCase()}`; }

function _tradingConfig() {
  try { return loadConfig(); } catch { return {}; }
}

/**
 * Normalize liveFeed subscription keys into { symbol, market }.
 * cxRtStream writes `FUT_<SYM>` and `GLOB_<SYM>`; spot crypto uses
 * `IN_<SYM>` with source 'coindcx'; NSE equities use `IN_<SYM>`;
 * US equities use `US_<SYM>`.
 */
export function parseLiveFeedTickKey(key, tick = null) {
  const k = String(key || '').trim();
  const explicitSym = String(tick?.symbol || '').toUpperCase().trim();
  let market = null;
  let raw = explicitSym || k;

  if (/^(FUT_|FUTURES\||CRYPTO\||GLOB_|GLOBALFUTURES\|)/i.test(k)) {
    market = 'CRYPTO';
    if (!explicitSym) raw = k.replace(/^(FUT_|FUTURES\||CRYPTO\||GLOB_|GLOBALFUTURES\|)/i, '');
  } else if (/^(IN_|INDIA\|)/i.test(k)) {
    if (!explicitSym) raw = k.replace(/^(IN_|INDIA\|)/i, '');
    const src = String(tick?.source || '').toLowerCase();
    // Spot INR crypto ticks (coindcx) are not futures contracts — spot auto-trading is stopped.
    market = src.includes('coindcx') ? 'CRYPTO_SPOT' : 'INDIA';
  } else if (/^US_/i.test(k)) {
    market = 'US';
    if (!explicitSym) raw = k.replace(/^US_/i, '');
  }

  const symbol = raw
    .toUpperCase()
    .replace(/^B-/, '')
    .replace(/_?(USDT|USDC|INR)$/i, '')
    .trim();

  return { symbol, market };
}

export function sniperModeEnabled() {
  const env = String(process.env.MTF_AUTO_SNIPER || '').trim().toLowerCase();
  if (['1', 'true', 'on'].includes(env)) return true;
  if (['0', 'false', 'off'].includes(env)) return false;
  const cfg = loadMtfAutoConfig();
  return cfg.sniperMode === true;
}

export function setSniperTriggerHandler(fn) {
  _onTrigger = typeof fn === 'function' ? fn : null;
}

function _passesEntryQuality({ entry, sl, cfg, notionalINR, depthUSD = 50_000, spreadBps = 8 } = {}) {
  const m = (k, def) => (cfg?.[k] != null ? cfg[k] : def);
  const spread = evaluateSpreadGate({
    spreadBps, spreadHistory: [],
    mode: 'enforce',
    hardCapBps: m('spreadHardCapBps', 12),
    medianMult: m('spreadMedianMult', 2),
    medianWindow: m('spreadMedianWindow', 50),
  });
  if (spread.blocked) return { ok: false, reason: `spreadGate: ${spread.reason}` };
  const riskUSD = Math.abs(entry - sl) / Math.max(1e-8, entry) * notionalINR;
  const slippageBps = estimateSlippageBps({
    notionalUSD: depthUSD ? notionalINR / 80 : notionalINR * 0.012,
    depthUSD,
    spreadBps,
    a: m('slippageModelA', 2),
    b: m('slippageModelB', 4),
    c: m('slippageModelC', 0.35),
  });
  if (slippageBps != null) {
    const slipR = slippageBps / 10_000 * notionalINR / Math.max(1, riskUSD);
    if (slipR > m('slippageMaxR', 0.15)) {
      return { ok: false, reason: `slippageGate: ${slipR.toFixed(2)}R > ${m('slippageMaxR', 0.15)}R` };
    }
  }
  return { ok: true };
}

function _cancelPending(k) {
  const p = _pending.get(k);
  if (!p) return;
  try { if (p.ttlTimer) clearTimeout(p.ttlTimer); } catch { /* timer already gone */ }
  _pending.delete(k);
}

function _rowsOfBoard(board) {
  return [
    ...(Array.isArray(board?.rows) ? board.rows : []),
    ...(Array.isArray(board?.metalsRows) ? board.metalsRows : []),
    ...(Array.isArray(board?.autoPoolRows) ? board.autoPoolRows : []),
  ];
}

export async function evaluateSniperTick({ symbol, market, ltp, now = _now(), boards = null, triggerFn = null } = {}) {
  if (!sniperModeEnabled()) return { fired: false, reason: 'sniper-off' };
  const cfg = loadMtfAutoConfig();
  if (!cfg.enabled) return { fired: false, reason: 'auto-disabled' };
  if (cfg.executionMode === 'live' && cfg.liveEntryPaused === true) return { fired: false, reason: 'live-paused' };
  if (_tradingConfig()?.killSwitch) return { fired: false, reason: 'kill-switch' };

  const sym = String(symbol || '').toUpperCase().trim();
  if (!sym || !Number.isFinite(ltp) || !(ltp > 0)) return { fired: false, reason: 'invalid-tick' };
  if (market === 'US' || market === 'CRYPTO_SPOT') return { fired: false, reason: 'unsupported-desk' };
  if (market === 'INDIA' && cfg.desks?.india === false) return { fired: false, reason: 'india-desk-off' };
  if (market === 'CRYPTO' && cfg.desks?.crypto === false) return { fired: false, reason: 'crypto-desk-off' };

  const warmBoards = Array.isArray(boards) ? boards : peekDualMtfBoards(90_000);
  if (!Array.isArray(warmBoards) || warmBoards.length === 0) {
    return { fired: false, reason: 'no-warm-boards' };
  }

  const minScore = Math.max(50, Number(cfg.minScore) || 75);
  const candidates = [];
  for (const b of warmBoards) {
    const bMkt = String(b?.market || '').toUpperCase();
    if (market && bMkt && bMkt !== market && !(market === 'CRYPTO' && ['FUTURES', 'METALS', 'GLOBALFUTURES', 'CRYPTO'].includes(bMkt))) {
      continue;
    }
    for (const row of _rowsOfBoard(b)) {
      if (!row?.ok || unstable(row)) continue;
      const rSym = normalizeLinkSymbol(row.symbol, row.market || bMkt);
      if (rSym !== sym) continue;
      const side = String(row.side || '').toUpperCase();
      if (side !== 'LONG' && side !== 'SHORT') continue;
      if (row.directionVerified !== true) continue;
      const aiScore = Number(row.superScore ?? 0);
      if (!Number.isFinite(aiScore) || aiScore < minScore) continue;
      if (row.autoEligible !== true && !(cfg.leanEntryLane !== false && aiScore >= minScore && row.triggerFired === true)) {
        continue;
      }
      if (row.trendFollowConflict || row.trendFollow?.isChop || row.trendFollow?.counterAnchor
        || row.trendFollow?.entryTiming?.isLateOrExhausted || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
        continue;
      }
      const plan = row.plan || {};
      const entry = Number(plan.entry);
      const sl = Number(plan.stopLoss);
      const t1 = Number(plan.t1);
      if (!(entry > 0) || !(sl > 0) || !(t1 > 0)) continue;
      if (side === 'LONG' && (sl >= entry || t1 <= entry)) continue;
      if (side === 'SHORT' && (sl <= entry || t1 >= entry)) continue;
      candidates.push({ row, board: b, aiScore, entry, sl, t1, t2: Number(plan.t2) || null, side, market: bMkt || 'CRYPTO', mode: row.mode || b.mode || cfg.mode });
    }
  }
  for (const dir of ['LONG', 'SHORT']) {
    if (!candidates.some(c => c.side === dir)) _cancelPending(_key(sym, dir));
  }
  if (candidates.length === 0) return { fired: false, reason: 'no-candidate' };

  const pick = candidates.sort((a, b) => b.aiScore - a.aiScore)[0];
  const k = _key(sym, pick.side);
  _cancelPending(_key(sym, pick.side === 'LONG' ? 'SHORT' : 'LONG'));
  const signature = [cfg.executionMode, pick.market, pick.mode, pick.entry, pick.sl, pick.t1].join('|');
  if (_pending.get(k)?.signature !== signature) _cancelPending(k);
  const invalid = entryBlock(pick.side, pick.entry, pick.sl, pick.t1, ltp, true);
  if (invalid) { _cancelPending(k); return { fired: false, reason: invalid }; }
  const last = _lastTickAt.get(k) || 0;
  if (now - last < SNIPER_TICK_COOLDOWN_MS) return { fired: false, reason: 'tick-cooldown' };
  _lastTickAt.set(k, now);

  const openRows = mtfAutoOpenRows();
  const openSet = new Set(openRows.map((o) => _key(o.symbol, o.side)));
  if (openSet.has(k)) return { fired: false, reason: 'already-open' };
  const cap = cfg.multiTradeMode ? Math.max(1, Number(cfg.maxConcurrentTrades) || 2) : Math.max(1, Number(cfg.maxOpenPositions) || 1);
  if (openRows.length >= cap && !cfg.metalsOnly) return { fired: false, reason: 'open-cap' };

  const lastFired = _lastFiredAt.get(k) || 0;
  if (now - lastFired < SNIPER_TRIGGER_COOLDOWN_MS) return { fired: false, reason: 'trigger-cooldown' };

  const atr = Number(pick.row.plan?.atr || pick.row.context?.atr || 0);
  const retestBand = atr > 0 ? 0.15 * atr : ltp * 0.0020;
  const inZone = pick.side === 'LONG'
    ? (ltp <= pick.entry + retestBand && ltp >= pick.entry - retestBand)
    : (ltp >= pick.entry - retestBand && ltp <= pick.entry + retestBand);

  const patient = patientEntryEnabled(cfg);
  const entryMode = classifyEntry({ ltp, entry: pick.entry, atr });
  const useLimit = patient && (entryMode === 'extended' || entryMode === 'at-anchor');
  if (!inZone && !useLimit && !_pending.has(k)) return { fired: false, reason: 'outside-zone' };

  const walletINR = Number(cfg.paperWalletAmountINR) > 0 ? Number(cfg.paperWalletAmountINR) : (Number(cfg.walletAmountINR) || 5000);
  const eq = _passesEntryQuality({ entry: pick.entry, sl: pick.sl, cfg, notionalINR: walletINR });
  if (!eq.ok) return { fired: false, reason: eq.reason };

  if (useLimit && !inZone && !_pending.has(k)) {
    if (_pending.size >= SNIPER_MAX_ACTIVE_PENDING) return { fired: false, reason: 'pending-full' };
    const restingLevel = pullbackLevelFor({ side: pick.side, ltp, entry: pick.entry, depth: null });
    if (!restingLevel) return { fired: false, reason: 'no-retest-level' };
    const timer = setTimeout(() => _cancelPending(k), SNIPER_PENDING_TTL_MS);
    if (timer.unref) timer.unref();
    _pending.set(k, {
      signature, at: now, retestLevel: restingLevel, ttlTimer: timer,
      side: pick.side, market: pick.market, mode: pick.mode,
    });
    return { fired: false, reason: 'pending-limit-armed', retestLevel: restingLevel };
  }

  let fireKind = 'TICK';
  if (_pending.has(k)) {
    const p = _pending.get(k);
    if (!levelTouched({ side: p.side, level: p.retestLevel, ltp })) {
      return { fired: false, reason: 'waiting-retest-touch' };
    }
    _cancelPending(k);
    fireKind = 'LIMIT-FILL';
  }

  const blocked = entryBlock(pick.side, pick.entry, pick.sl, pick.t1, ltp);
  if (blocked) return { fired: false, reason: blocked };
  _lastFiredAt.set(k, now);
  _firedCount += 1;
  recordSniperEvent('sniper-trigger', `🎯 SNIPER ${fireKind} ${sym} ${pick.side} @ ${ltp} (score ${pick.aiScore} · ${pick.mode})`);

  const handler = typeof triggerFn === 'function' ? triggerFn : _onTrigger;
  if (typeof handler === 'function') {
    await handler({
      symbol: sym, market: pick.market, side: pick.side, ltp,
      entryMode: fireKind, row: pick.row,
    });
  }
  return { fired: true, symbol: sym, side: pick.side, ltp, score: pick.aiScore, mode: fireKind };
}

export function startSniper(opts = {}) {
  if (typeof opts?.onSniperTrigger === 'function') _onTrigger = opts.onSniperTrigger;
  if (_running) return;
  if (!sniperModeEnabled()) return;
  _running = true;
  _unsub = subscribeLiveFeed(async (key, tick) => {
    try {
      if (tick?.basis === 'mark') return;
      const { symbol, market } = parseLiveFeedTickKey(key, tick);
      const ltp = Number(tick?.price || tick?.ltp || tick?.last || tick?.mark || 0);
      if (!symbol || !(ltp > 0)) return;
      await evaluateSniperTick({ symbol, market, ltp, now: _now() });
    } catch { /* never break liveFeed subscriber loop */ }
  });
}

export function stopSniper() {
  if (_unsub) { try { _unsub(); } catch { /* already unsubscribed */ } _unsub = null; }
  _running = false;
  for (const [k] of _pending) _cancelPending(k);
  _pending.clear();
  _lastTickAt.clear();
}

export function sniperStatus() {
  return {
    enabled: sniperModeEnabled(),
    running: _running,
    triggerWired: typeof _onTrigger === 'function',
    firedCount: _firedCount,
    pending: _pending.size,
    pendingKeys: Array.from(_pending.keys()),
  };
}

export function __resetSniperForTests() {
  stopSniper();
  _onTrigger = null;
  _lastFiredAt.clear();
  _firedCount = 0;
}
