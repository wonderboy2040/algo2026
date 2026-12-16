// ============================================================
// server/ai/nseFnoEngine.js — v21.53 ANGEL ONE NSE F&O ENGINE
// ------------------------------------------------------------
// Dedicated Auto Live & Paper execution engine + 250ms tick-by-tick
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
  resolveAngelOptionContract,
  angelPublicStatus,
  angelScripMasterStatus,
  getAngelContractTick,
  getAngelHubSnapshot,
  getAngelTick,
  refreshAngelSpotTicksIfIdle,
  subscribeAngelTicks,
  watchAngelOptionContracts,
} from './angelOne.js';
import { fetchNSEOptionChain, fetchBSEOptionChain, isNseOpen } from './data.js';
import { getOptionsDesk, daysToExpiry } from './optionsDesk.js';
import { buildNseFnoBoard, computeOptionCostEstimate, NSE_FNO_INDICES } from './nseFnoBoard.js';
import { openPaperTrade, getPaperSummary } from '../intraday/paperTrading.js';
import { isNseMarketOpen, istDayKey, istMinutes, freshEntriesAllowedFor } from '../intraday/time.js';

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
  maxOpenPositions: 2,
  maxPerUnderlying: 1,
  dailyMaxTrades: 6,
  dailyMaxLossINR: 5000,
  maxOrderNotionalINR: 25000,
  minAiScore: 80,
  requireStrongBoard: true,
  allowPaperOnModelChain: false,
  cooldownMin: 15,
  productType: 'INTRADAY', // 'INTRADAY' | 'MARGIN' (-> CARRYFORWARD on Angel One)
  trailEnabled: true,
};

function defaultState(day = istDateStr()) {
  return {
    day,
    autoTradesToday: 0,
    liveEntriesToday: 0,
    paperEntriesToday: 0,
    lastRunAt: 0,
    lastDecision: null,
    cooldowns: {},
    livePositions: [],
    events: [],
  };
}

let _lockChain = Promise.resolve();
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
    livePositions: Array.isArray(s?.livePositions) ? s.livePositions : [],
    events: Array.isArray(s?.events) ? s.events.slice(-80) : [],
  };
  if (base.day !== today) {
    base.day = today;
    base.autoTradesToday = 0;
    base.liveEntriesToday = 0;
    base.paperEntriesToday = 0;
    base.cooldowns = {};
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
  numClamp('maxOpenPositions', 1, 6);
  numClamp('maxPerUnderlying', 1, 3);
  numClamp('dailyMaxTrades', 1, 30);
  numClamp('dailyMaxLossINR', 500, 500_000);
  numClamp('maxOrderNotionalINR', 1000, 1_000_000);
  numClamp('minAiScore', 60, 95);
  numClamp('cooldownMin', 1, 120);

  if (typeof patch.requireStrongBoard === 'boolean') next.requireStrongBoard = patch.requireStrongBoard;
  if (typeof patch.allowPaperOnModelChain === 'boolean') next.allowPaperOnModelChain = patch.allowPaperOnModelChain;
  if (typeof patch.trailEnabled === 'boolean') next.trailEnabled = patch.trailEnabled;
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

async function fetchLiveOptionContractQuote(underlying, strike, optType, expiry, tradingSymbol = null) {
  // Priority 1: Live tick-by-tick Angel One WebSocket 2.0 stream (fresh <= 5s)
  if (angelFeedEnabled()) {
    const wsTick = getAngelContractTick({ underlying, expiry, strike, optType, tradingSymbol }, 5_000);
    if (wsTick && wsTick.ltp > 0) {
      return {
        ltp: wsTick.ltp,
        iv: null,
        oi: null,
        source: 'angel-ws',
        expiry,
      };
    }
  }
  // Priority 2: Direct exchange NSE / BSE option chain REST snapshot
  try {
    const raw = underlying === 'SENSEX'
      ? await fetchBSEOptionChain('SENSEX', expiry)
      : await fetchNSEOptionChain(underlying || 'NIFTY', expiry);
    if (!raw?.ok || !Array.isArray(raw.rows)) return null;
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

async function _openPaperOption(candidate, liveLtp, lots, sourceLabel) {
  const lv = recomputeLevelsFromLtp(liveLtp, candidate.entry, candidate.stopLoss, candidate.target);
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
    expiry: candidate.expiry,
    iv: candidate.iv,
    lotSize: candidate.lotSize || (candidate.symbol === 'SENSEX' ? 20 : 75),
    tradingSymbol: candidate.tradingSymbol || null,
    label: candidate.name,
    source: sourceLabel,
    sourceMeta: {
      score: candidate.fusedScore ?? candidate.aiScore,
      tier: candidate.tier,
      trigger: candidate.marketLabTrigger || candidate.signalLabel,
      source: candidate.source,
      dte: candidate.dte,
      tradingSymbol: candidate.tradingSymbol || null,
      token: candidate.token || null,
      exchange: candidate.exchange || null,
    },
  });
  // Subscribe the paper option contract immediately so Angel WS ticks flow for it too
  try {
    if (angelFeedEnabled()) {
      const resolved = candidate.token && candidate.exchange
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
  return { ...res, levels: lv };
}

async function _openLiveOption(candidate, lots, cfg, state) {
  const globalCfg = loadConfig();
  if (globalCfg.killSwitch) return { ok: false, error: 'Global Kill Switch is ON' };
  if (!angelConnected()) return { ok: false, error: 'Angel One SmartAPI not connected' };

  const dte = candidate.dte ?? (candidate.expiry ? daysToExpiry(candidate.expiry) : null);
  const win = isEntryWindowOpen(dte);
  if (!win.ok) return { ok: false, error: win.reason };

  if (!candidate.liveChain || !candidate.chainFresh) {
    return { ok: false, error: `LIVE blocked: ${candidate.symbol} option chain is ${candidate.source || 'not live/fresh'}` };
  }

  // Always verify live contract premium (Angel WS tick first, exchange chain fallback)
  const q = await fetchLiveOptionContractQuote(candidate.symbol, candidate.strike, candidate.type, candidate.expiry, candidate.tradingSymbol);
  const liveLtp = Number(q?.ltp) || (candidate.liveChain ? Number(candidate.ltp) : 0);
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
  const dup = openLive.some(p => p.tradingSymbol === contract.tradingSymbol);
  if (dup) {
    return { ok: false, error: `Duplicate open live contract ${contract.tradingSymbol}` };
  }

  const dayRealized = livePositionsDayRealizedPnl(state);
  if (dayRealized <= -cfg.dailyMaxLossINR) {
    return { ok: false, error: `Daily live F&O loss cap hit (₹${dayRealized})` };
  }

  const lv = recomputeLevelsFromLtp(liveLtp, candidate.entry, candidate.stopLoss, candidate.target);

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
    pushEvent(state, { kind: 'LIVE_FAILED', symbol: candidate.symbol, contract: contract.tradingSymbol, reason: e?.message || String(e) });
    saveNseFnoState(state);
    return { ok: false, error: `Angel One F&O order rejected: ${e?.message || e}` };
  }

  const verify = await _angelVerifyOptionFill(entryResp?.orderId || entryResp?.uniqueOrderId, contract.tradingSymbol);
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
      entryOrderId: entryResp?.orderId || null,
      slOrderId: null,
      openedAt: Date.now(),
      note: `Fill verification timed out (${verify.status}) — verify in Angel One before managing`,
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
    entryOrderId: entryResp?.orderId || null,
    slOrderId,
    slNote,
    score: candidate.fusedScore ?? candidate.aiScore,
    trigger: candidate.marketLabTrigger || candidate.signalLabel,
    openedAt: Date.now(),
  };
  state.livePositions.push(pos);
  state.liveEntriesToday += 1;
  state.cooldowns[`${candidate.symbol}|${candidate.type}`] = Date.now();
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
      const phrase = String(reqBody?.confirmPhrase || '').trim().toUpperCase();
      if (!(cfg.mode === 'live' && cfg.liveArmedAt) && phrase !== 'LIVE') {
        return { ok: false, error: 'LIVE order blocked — arm LIVE mode (type LIVE) first' };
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
      ? await fetchLiveOptionContractQuote(candidate.symbol, candidate.strike, candidate.type, candidate.expiry, candidate.tradingSymbol)
      : null;
    const fillLtp = Number(q?.ltp) || Number(candidate.ltp) || Number(candidate.entry);
    if (!(fillLtp > 0)) {
      return { ok: false, error: `No valid option premium available for ${candidate.name}` };
    }
    const res = await _openPaperOption(candidate, fillLtp, lots, 'nse-fno-paper');
    if (res.ok) {
      state.paperEntriesToday += 1;
      state.cooldowns[`${candidate.symbol}|${candidate.type}`] = Date.now();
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

/**
 * Watches OPEN LIVE F&O positions (Angel One SmartAPI + live WS tick feed).
 */
export async function watchNseFnoLivePositions(sendTelegram = null) {
  return _withLock(async () => {
    const cfg = loadNseFnoConfig();
    const state = loadNseFnoState();
    const open = (state.livePositions || []).filter(p => p.status === 'OPEN');
    if (open.length === 0) return [];

    const today = todayIST();
    const closures = [];
    let dirty = false;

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
          p.sl = beSl;
          p.trailing = 'BE';
        }
      }

      if (cfg.trailEnabled && p.initialRisk > 0) {
        const gainR = (p.peakPrice - p.entryPrice) / p.initialRisk;
        if (gainR >= 1.5) {
          const trailSl = r2(Math.max(p.entryPrice + 0.3 * p.initialRisk, p.peakPrice - 0.75 * p.initialRisk));
          if (trailSl > p.sl + 0.5) {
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
                triggerPrice: trailSl,
                productType: cfg.productType || 'INTRADAY',
              });
              p.slOrderId = newSl?.orderId || null;
            } catch { /* watcher guards */ }
            p.sl = trailSl;
            p.trailing = 'TRAIL';
            pushEvent(state, { kind: 'LIVE_TRAIL', symbol: p.underlying, contract: p.tradingSymbol, sl: trailSl, reason: `SL trailed to ₹${trailSl}` });
          }
        }
      }

      const dteNow = p.expiry ? daysToExpiry(p.expiry) : p.dte;
      let exitReason = null;
      if (dteNow === 0 && istMin >= 14 * 60 + 30) exitReason = 'Expiry-day auto square-off 14:30 IST';
      else if (istMin >= 15 * 60 + 15) exitReason = 'Intraday square-off 15:15 IST';
      else if (p.target2 > 0 && ltp >= p.target2) exitReason = 'TARGET-2 hit';
      else if (p.sl > 0 && ltp <= p.sl) exitReason = p.trailing ? 'Trailing STOP-LOSS hit' : 'STOP-LOSS hit';

      if (!exitReason) continue;

      const doubleCheckSl = await _checkAngelSlAlreadyFilled(p.slOrderId);
      if (doubleCheckSl?.filled) {
        const px = doubleCheckSl.price || p.sl;
        const remPnl = (px - p.entryPrice) * p.qty;
        const gross = r2((p.bookedPnlINR || 0) + remPnl);
        p.status = 'CLOSED';
        p.closedAt = Date.now();
        p.closePrice = px;
        p.pnlINR = gross;
        p.netPnlINR = gross;
        p.closeReason = 'Angel One SL-L executed';
        p.slOrderId = null;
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
        pushEvent(state, { kind: 'LIVE_CLOSE', symbol: p.underlying, contract: p.tradingSymbol, closePrice: closePx, pnlINR: p.netPnlINR, reason: exitReason });
        closures.push({ contract: p.tradingSymbol, pnlINR: p.netPnlINR, reason: exitReason });
      } catch (e) {
        pushEvent(state, { kind: 'WATCH_ERROR', symbol: p.underlying, contract: p.tradingSymbol, reason: `Close failed: ${e?.message || e}` });
      }
    }

    if (dirty) saveNseFnoState(state);
    if (typeof sendTelegram === 'function' && closures.length > 0) {
      sendTelegram(`⚡ <b>NSE F&O ANGEL ONE EXIT</b>\n${closures.map(c => `• ${c.contract} — ${c.reason}: ₹${c.pnlINR >= 0 ? '+' : ''}${c.pnlINR}`).join('\n')}`).catch(() => {});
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
      p.status = 'CLOSED';
      p.closedAt = Date.now();
      p.closePrice = px;
      p.pnlINR = gross;
      p.netPnlINR = gross;
      p.closeReason = 'Angel One SL already executed';
      p.slOrderId = null;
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
    if (state.autoTradesToday >= cfg.dailyMaxTrades) {
      return { ok: true, idle: 'daily-quota-done', tradesToday: state.autoTradesToday };
    }

    if (cfg.mode === 'live') {
      if (!cfg.liveArmedAt || !angelConnected()) {
        return { ok: false, idle: 'live-not-armed', error: 'Auto Live paused — Angel One or LIVE arm missing' };
      }
      const dayLivePnl = livePositionsDayRealizedPnl(state);
      if (dayLivePnl <= -cfg.dailyMaxLossINR) {
        return { ok: true, idle: 'daily-loss-cap', dayPnl: dayLivePnl };
      }
    }

    state.lastRunAt = Date.now();
    const board = await buildNseFnoBoard(deps, { force: !!opts?.force });
    const trades = Array.isArray(board?.trades) ? board.trades : [];

    const paperOpen = getPaperSummary()?.open || [];
    const fnoPaperOpen = paperOpen.filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    const liveOpen = (state.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
    const modeOpen = cfg.mode === 'live' ? liveOpen : fnoPaperOpen;

    if (modeOpen.length >= cfg.maxOpenPositions) {
      state.lastDecision = { at: Date.now(), action: 'IDLE', reason: `Max open ${cfg.mode} F&O slots full (${modeOpen.length}/${cfg.maxOpenPositions})` };
      saveNseFnoState(state);
      return { ok: true, idle: 'max-open-positions', openCount: modeOpen.length };
    }

    const cooldownMs = (cfg.cooldownMin || 15) * 60_000;
    const minScore = cfg.mode === 'live' ? Math.max(80, cfg.minAiScore) : cfg.minAiScore;

    const pick = trades.find((c) => {
      if (!cfg.underlyings?.[c.symbol]) return false;
      if (cfg.mode === 'live') {
        if (!c.strongBoardQualified || !c.liveEligibleNow) return false;
      } else {
        if (cfg.requireStrongBoard && !c.strongBoardQualified) return false;
        if (!cfg.allowPaperOnModelChain && !c.liveChain) return false;
        if (!c.paperEligibleNow && (c.fusedScore || 0) < minScore) return false;
      }
      if ((c.fusedScore || 0) < minScore) return false;
      const win = isEntryWindowOpen(c.dte);
      if (!win.ok) return false;
      if (!freshEntriesAllowedFor('INDIA', { isOption: true, isExpiryDay: c.dte === 0 })) return false;

      const sameU = modeOpen.filter(p => (p.underlying || p.symbol) === c.symbol).length;
      if (sameU >= cfg.maxPerUnderlying) return false;
      const dupSym = modeOpen.some(
        p => p.underlying === c.symbol && p.optType === c.type && Math.round(p.strike) === Math.round(c.strike),
      );
      if (dupSym) return false;

      const lastCd = Number(state.cooldowns?.[`${c.symbol}|${c.type}`]) || 0;
      if (lastCd && Date.now() - lastCd < cooldownMs) return false;
      return true;
    });

    if (!pick) {
      state.lastDecision = {
        at: Date.now(),
        action: 'SCAN',
        reason: trades.length > 0
          ? `Scanned ${trades.length} setup(s) — none cleared ${cfg.mode.toUpperCase()} gates (minScore ${minScore}${cfg.mode === 'live' || cfg.requireStrongBoard ? ', Strong Board required' : ''})`
          : 'No index option candidates on board',
      };
      saveNseFnoState(state);
      return { ok: true, idle: 'no-qualified-setup', scanned: trades.length };
    }

    if (cfg.mode === 'live') {
      const liveRes = await _openLiveOption(pick, cfg.lotsPerTrade, cfg, state);
      if (!liveRes.ok) {
        state.lastDecision = { at: Date.now(), action: 'SKIP_LIVE', contract: pick.name, reason: liveRes.error };
        saveNseFnoState(state);
        return { ok: false, mode: 'live', skipped: pick.name, error: liveRes.error };
      }
      state.autoTradesToday += 1;
      state.lastDecision = { at: Date.now(), action: 'ENTERED_LIVE', contract: pick.name, score: pick.fusedScore, entry: liveRes.position.entryPrice };
      saveNseFnoState(state);
      if (typeof sendTelegram === 'function') {
        sendTelegram(`🤖⚡ <b>NSE F&O AUTO LIVE (ANGEL ONE)</b>\n${pick.name} (${pick.tier} ${pick.fusedScore})\nLots: ${cfg.lotsPerTrade} · Entry ₹${liveRes.position.entryPrice}\nSL ₹${liveRes.position.sl} · T1 ₹${liveRes.position.target1} · T2 ₹${liveRes.position.target2}`).catch(() => {});
      }
      return { ok: true, mode: 'live', entered: pick.name, position: liveRes.position };
    }

    const q = (pick.liveChain || angelFeedEnabled())
      ? await fetchLiveOptionContractQuote(pick.symbol, pick.strike, pick.type, pick.expiry, pick.tradingSymbol)
      : null;
    const fillLtp = Number(q?.ltp) || Number(pick.ltp) || Number(pick.entry);
    if (!(fillLtp > 0)) {
      return { ok: false, mode: 'paper', error: `No valid LTP for ${pick.name}` };
    }
    const paperRes = await _openPaperOption(pick, fillLtp, cfg.lotsPerTrade, 'nse-fno-auto-paper');
    if (paperRes.ok) {
      state.autoTradesToday += 1;
      state.paperEntriesToday += 1;
      state.cooldowns[`${pick.symbol}|${pick.type}`] = Date.now();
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
    }
    return { ...paperRes, mode: 'paper', entered: pick.name };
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
        toWatch.push(c);
      }
    } catch { /* scrip master may still be loading */ }
  }

  if (toWatch.length > 0) {
    return watchAngelOptionContracts(toWatch);
  }
  return 0;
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
      tickSource: ws?.ltp > 0 ? 'angel-ws' : (p.tickSource || 'last'),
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
      tickSource: ws?.ltp > 0 ? 'angel-ws' : (t.tickSource || 'chain'),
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
  return getOptionsDesk(sym);
}

/**
 * 250ms tick-by-tick SSE handler (`/api/ai/nse-fno/stream`),
 * mirroring `market-lab-main`'s 4Hz Angel One real-time stream.
 */
export function nseFnoStreamHandler(req, res) {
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
  const unsub = subscribeAngelTicks((key, tick) => {
    pendingTicks[key] = tick;
    hasPending = true;
  });

  // Ensure any open LIVE & PAPER option contracts are subscribed immediately
  try {
    const stNow = loadNseFnoState();
    const liveOpen = (stNow.livePositions || []).filter(p => p.status === 'OPEN' || p.status === 'UNKNOWN');
    const paperOpen = (getPaperSummary()?.open || []).filter(t => t.assetKind === 'OPTION' && (t.underlying === 'NIFTY' || t.underlying === 'SENSEX'));
    _ensureOpenContractsSubscribed(liveOpen, paperOpen).catch(() => {});
  } catch { /* non-fatal */ }

  // Initial snapshot immediately on connect (after quick idle-spot kick if needed)
  refreshAngelSpotTicksIfIdle(2000).catch(() => {});
  const snap = getAngelHubSnapshot(-1);
  writeEvent('snapshot', {
    angel: angelPublicStatus(),
    seq: snap.seq,
    ticks: snap.ticks,
    asOf: Date.now(),
  });

  // Ultrafast 100ms tick flush (10Hz when ticks are flowing, silent when idle)
  const flushTimer = setInterval(() => {
    if (dead) return;
    if (hasPending) {
      const batch = pendingTicks;
      pendingTicks = {};
      hasPending = false;
      writeEvent('tick', {
        ticks: batch,
        angel: angelPublicStatus(),
        asOf: Date.now(),
      });
    }
  }, 100);
  if (flushTimer.unref) flushTimer.unref();

  // Keep NIFTY & SENSEX spot ultra-fresh during live hours even if WS briefly pauses
  const spotTimer = setInterval(() => {
    if (dead) return;
    if (isNseMarketOpen() || isNseOpen()) {
      refreshAngelSpotTicksIfIdle(1800).catch(() => {});
    }
  }, 1_500);
  if (spotTimer.unref) spotTimer.unref();

  const pingTimer = setInterval(() => {
    if (dead) return;
    try {
      res.write(': ping\n\n');
    } catch {
      dead = true;
      cleanup();
    }
  }, 15_000);
  if (pingTimer.unref) pingTimer.unref();

  function cleanup() {
    dead = true;
    clearInterval(flushTimer);
    clearInterval(spotTimer);
    clearInterval(pingTimer);
    unsub();
  }

  req.on('close', cleanup);
  req.on('error', cleanup);
}

export function __resetNseFnoEngineForTests() {
  _lockChain = Promise.resolve();
  saveNseFnoConfig(DEFAULT_NSE_FNO_CFG);
  saveNseFnoState(defaultState(istDateStr()));
}
