// ============================================================
// server/ai/nseFnoBoard.js — v21.52 NSE F&O STRONG TRADE BOARD
// ------------------------------------------------------------
// Dedicated NIFTY (weekly Tue) & SENSEX (weekly Thu) Weekly Expiry
// trade board fusing:
//   1. `algo` live NSE/BSE Option Chains, GEX/PCR/MaxPain/OI flow,
//      deep MTF consensus, & FreeLLMAPI confirmation (optionsDesk).
//   2. `market-lab-main` intraday index mechanics: 5m/15m SMC
//      (BOS/CHoCH, Order Blocks, FVGs), Opening Range 15m (ORB15),
//      intraday Trend I (close vs VWAP + EMA21 vs EMA50), PDH/PDL
//      liquidity sweeps, session displacement vs 20d avg range, and
//      Indian options round-trip transaction cost reality (cost_r).
// ============================================================

import {
  getOptionSignalsView,
  getOptionsDesk,
  daysToExpiry,
  expiryLabel,
  nextWeeklyExpiryFor,
} from './optionsDesk.js';
import {
  fetchYahoo5mCandles,
  fetchYahooIntradayCandles,
} from './signals.js';
import {
  detectSweep,
  detectOrderBlock,
  detectFvg,
  smcVote,
  swingStructure,
  premiumDiscount,
} from './lib/smc.js';
import { isNseOpen } from './data.js';
import { istDayKey, istMinutes, isNseMarketOpen } from '../intraday/time.js';
import {
  angelFeedEnabled,
  angelPublicStatus,
  getAngelTick,
  getAngelContractTick,
  getAngelStitchedBars,
  getAngelWeeklyOptionContracts,
  watchAngelOptionContracts,
  resolveAngelOptionContract,
} from './angelOne.js';

export const NSE_FNO_INDICES = ['NIFTY', 'SENSEX'];

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

function istTimeParts(tsMs) {
  const d = new Date(tsMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hh = Number(map.hour) % 24;
  const mm = Number(map.minute) || 0;
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    mins: hh * 60 + mm,
  };
}

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function computeSessionVwapOrTwap(sessionBars) {
  if (!Array.isArray(sessionBars) || sessionBars.length === 0) {
    return { vwap: null, mode: null };
  }
  let pvSum = 0;
  let volSum = 0;
  let tpSum = 0;
  for (const b of sessionBars) {
    const tp = (b.high + b.low + b.close) / 3;
    const v = Number(b.volume) || 0;
    pvSum += tp * v;
    volSum += v;
    tpSum += tp;
  }
  if (volSum > 0) {
    return { vwap: r2(pvSum / volSum), mode: 'VWAP' };
  }
  return { vwap: r2(tpSum / sessionBars.length), mode: 'TWAP' };
}

/**
 * Pure Market-Lab style intraday analysis on 5m + 15m index bars.
 * Mirrors `market-lab-main/sm/feed.py`, `sm/smc.py`, `lab/features.py`, and `lab/engine.py`.
 */
export function computeMarketLabIndex(symbol, bars5mIn = [], bars15mIn = [], spotHint = null) {
  const b5 = Array.isArray(bars5mIn)
    ? bars5mIn.filter(b => Number.isFinite(b?.close) && Number.isFinite(b?.open)).slice().sort((a, b) => a.time - b.time)
    : [];
  const b15 = Array.isArray(bars15mIn)
    ? bars15mIn.filter(b => Number.isFinite(b?.close) && Number.isFinite(b?.open)).slice().sort((a, b) => a.time - b.time)
    : [];

  if (b5.length < 15 && b15.length < 15) {
    return {
      symbol,
      available: false,
      dir: 0,
      triggerName: 'Insufficient bars',
      orb15: null,
      trendI: null,
      structure5m: null,
      structure15m: null,
      smc5m: null,
      smc15m: null,
      pdh: null,
      pdl: null,
      pdc: null,
      pdhSwept: false,
      pdlSwept: false,
      displacement: null,
      changeFromOpenPct: null,
      avgRange20: null,
      vwap: null,
      vwapMode: null,
      ema21: null,
      ema50: null,
      checks: ['5m/15m candle feed unavailable'],
    };
  }

  // Use 5m if sufficient, else degrade cleanly to 15m
  const primary = b5.length >= 20 ? b5 : b15;
  const enriched = primary.map(c => ({ ...c, _t: istTimeParts(c.time) }));
  const dayBuckets = new Map();
  for (const c of enriched) {
    if (c._t.mins < 9 * 60 + 15 || c._t.mins > 15 * 60 + 35) continue;
    let list = dayBuckets.get(c._t.day);
    if (!list) {
      list = [];
      dayBuckets.set(c._t.day, list);
    }
    list.push(c);
  }
  const days = [...dayBuckets.keys()].sort();
  const activeDay = days.at(-1) || enriched.at(-1)._t.day;
  const sessionBars = dayBuckets.get(activeDay) || enriched.slice(-24);
  const priorDays = days.slice(0, -1);
  const prevDayKey = priorDays.at(-1) || null;
  const prevBars = prevDayKey ? (dayBuckets.get(prevDayKey) || []) : [];

  // Daily PDH / PDL / PDC & 20d avg range from prior buckets
  let pdh = null;
  let pdl = null;
  let pdc = null;
  if (prevBars.length > 0) {
    pdh = r2(Math.max(...prevBars.map(c => c.high)));
    pdl = r2(Math.min(...prevBars.map(c => c.low)));
    pdc = r2(prevBars.at(-1).close);
  }
  const recentRanges = [];
  for (const dk of priorDays.slice(-20)) {
    const arr = dayBuckets.get(dk) || [];
    if (arr.length < 3) continue;
    const hi = Math.max(...arr.map(c => c.high));
    const lo = Math.min(...arr.map(c => c.low));
    if (hi > lo) recentRanges.push(hi - lo);
  }
  const avgRange20 = recentRanges.length > 0
    ? r2(recentRanges.reduce((s, x) => s + x, 0) / recentRanges.length)
    : null;

  const sessionOpen = sessionBars[0]?.open ?? primary.at(-1).open;
  const dayHigh = Math.max(...sessionBars.map(c => c.high));
  const dayLow = Math.min(...sessionBars.map(c => c.low));
  const spot = Number.isFinite(Number(spotHint)) && Number(spotHint) > 0
    ? Number(spotHint)
    : primary.at(-1).close;

  const changeFromOpen = spot - sessionOpen;
  const changeFromOpenPct = sessionOpen > 0 ? r2((changeFromOpen / sessionOpen) * 100) : null;
  const displacement = avgRange20 && avgRange20 > 0 ? r2(changeFromOpen / avgRange20) : null;

  // Opening Range 15m (first 15 minutes 09:15 .. 09:29 IST)
  const orBars = sessionBars.filter(c => c._t.mins >= 9 * 60 + 15 && c._t.mins < 9 * 60 + 30);
  const orBasis = orBars.length > 0 ? orBars : sessionBars.slice(0, b5.length >= 20 ? 3 : 1);
  const orHi = orBasis.length > 0 ? r2(Math.max(...orBasis.map(c => c.high))) : null;
  const orLo = orBasis.length > 0 ? r2(Math.min(...orBasis.map(c => c.low))) : null;
  const orComplete = sessionBars.some(c => c._t.mins >= 9 * 60 + 30) || sessionBars.length >= (b5.length >= 20 ? 4 : 2);
  let orbState = 'FORMING';
  if (orComplete && orHi != null && orLo != null) {
    if (spot > orHi) orbState = 'BULL';
    else if (spot < orLo) orbState = 'BEAR';
    else orbState = 'INSIDE';
  }

  // VWAP / TWAP & EMA21 / EMA50 -> Market-Lab Trend I
  const { vwap, mode: vwapMode } = computeSessionVwapOrTwap(sessionBars);
  const closes = primary.map(c => c.close);
  const e21 = emaSeries(closes, 21).at(-1);
  const e50 = emaSeries(closes, 50).at(-1);
  const ema21 = r2(e21);
  const ema50 = r2(e50);
  const trendBull = vwap != null && e21 != null && e50 != null && spot > vwap && e21 > e50;
  const trendBear = vwap != null && e21 != null && e50 != null && spot < vwap && e21 < e50;
  const trendI = trendBull ? 'BULL' : trendBear ? 'BEAR' : 'NEUTRAL';

  // SMC layers (`server/ai/lib/smc.js`) mirroring n=2 intraday fractal sensitivity
  const bars5ForSmc = b5.length >= 20 ? b5.slice(-150) : null;
  const bars15ForSmc = b15.length >= 20 ? b15.slice(-150) : null;
  const smc5m = bars5ForSmc ? smcVote(bars5ForSmc) : null;
  const smc15m = bars15ForSmc ? smcVote(bars15ForSmc) : null;
  const structure5m = bars5ForSmc ? swingStructure(bars5ForSmc, { strength: 2, lookback: 120 }) : null;
  const structure15m = bars15ForSmc ? swingStructure(bars15ForSmc, { strength: 2, lookback: 120 }) : null;
  const ob5m = bars5ForSmc ? detectOrderBlock(bars5ForSmc) : null;
  const fvg5m = bars5ForSmc ? detectFvg(bars5ForSmc) : null;
  const sweep5m = bars5ForSmc ? detectSweep(bars5ForSmc, 4) : null;
  const zone5m = bars5ForSmc ? premiumDiscount(bars5ForSmc, { lookback: 90 }) : null;

  // PDH / PDL Sweeps & Breakouts (from market-lab-main/sm/smc.py)
  const pdhSwept = pdh != null && dayHigh > pdh && spot < pdh;
  const pdlSwept = pdl != null && dayLow < pdl && spot > pdl;
  const pdhBreakout = pdh != null && spot > pdh;
  const pdlBreakdown = pdl != null && spot < pdl;

  // Composite directional score (-6..+6)
  let points = 0;
  const checks = [];
  if (orbState === 'BULL') { points += 2; checks.push(`ORB15 ↑ above ${orHi}`); }
  else if (orbState === 'BEAR') { points -= 2; checks.push(`ORB15 ↓ below ${orLo}`); }
  else { checks.push(orHi && orLo ? `ORB15 range ${orLo}–${orHi} (${orbState})` : 'ORB15 forming'); }

  if (trendI === 'BULL') { points += 2; checks.push(`Trend I BULL (> ${vwapMode} ${vwap}, EMA21>50)`); }
  else if (trendI === 'BEAR') { points -= 2; checks.push(`Trend I BEAR (< ${vwapMode} ${vwap}, EMA21<50)`); }

  if (structure5m?.lastEvent) {
    points += structure5m.lastEvent.dir;
    checks.push(`5m ${structure5m.lastEvent.type} ${structure5m.lastEvent.dir > 0 ? 'BULL' : 'BEAR'} @ ${r2(structure5m.lastEvent.level)}`);
  } else if (structure5m?.bias) {
    points += structure5m.bias;
  }

  if (structure15m?.lastEvent) {
    points += structure15m.lastEvent.dir;
    checks.push(`15m ${structure15m.lastEvent.type} ${structure15m.lastEvent.dir > 0 ? 'BULL' : 'BEAR'}`);
  } else if (structure15m?.bias) {
    points += structure15m.bias;
  }

  if (pdlSwept) { points += 1.5; checks.push(`PDL ${pdl} Liquidity Sweep (bullish reversal)`); }
  if (pdhSwept) { points -= 1.5; checks.push(`PDH ${pdh} Liquidity Sweep (bearish rejection)`); }
  if (pdhBreakout) { points += 1; checks.push(`PDH ${pdh} Breakout`); }
  if (pdlBreakdown) { points -= 1; checks.push(`PDL ${pdl} Breakdown`); }

  if (ob5m?.inRetest) {
    points += ob5m.dir * 0.75;
    checks.push(`${ob5m.dir > 0 ? 'Bull' : 'Bear'}ish OB retest (${ob5m.nearPct}% away)`);
  }
  if (fvg5m) {
    points += fvg5m.dir * 0.5;
    checks.push(`${fvg5m.type}`);
  }

  const dir = points >= 2 ? 1 : points <= -2 ? -1 : 0;
  let triggerName = 'Range / Wait Confirmation';
  if (dir === 1) {
    if (orbState === 'BULL' && trendI === 'BULL') triggerName = `ORB15 + Trend I${structure5m?.lastEvent ? ` + 5m ${structure5m.lastEvent.type}` : ''}`;
    else if (pdlSwept) triggerName = `PDL Sweep${structure5m?.lastEvent?.dir === 1 ? ` + ${structure5m.lastEvent.type}` : ''}`;
    else if (structure5m?.lastEvent?.dir === 1) triggerName = `5m ${structure5m.lastEvent.type}${ob5m?.dir === 1 ? ' + OB' : ''}`;
    else triggerName = 'Bullish Intraday Confluence';
  } else if (dir === -1) {
    if (orbState === 'BEAR' && trendI === 'BEAR') triggerName = `ORB15 Bear + Trend I${structure5m?.lastEvent ? ` + 5m ${structure5m.lastEvent.type}` : ''}`;
    else if (pdhSwept) triggerName = `PDH Sweep${structure5m?.lastEvent?.dir === -1 ? ` + ${structure5m.lastEvent.type}` : ''}`;
    else if (structure5m?.lastEvent?.dir === -1) triggerName = `5m ${structure5m.lastEvent.type}${ob5m?.dir === -1 ? ' + OB' : ''}`;
    else triggerName = 'Bearish Intraday Confluence';
  }

  return {
    symbol,
    available: true,
    sessionDay: activeDay,
    spot: r2(spot),
    sessionOpen: r2(sessionOpen),
    dayHigh: r2(dayHigh),
    dayLow: r2(dayLow),
    changeFromOpenPct,
    avgRange20,
    displacement,
    pdh,
    pdl,
    pdc,
    pdhSwept,
    pdlSwept,
    pdhBreakout,
    pdlBreakdown,
    vwap,
    vwapMode,
    ema21,
    ema50,
    trendI,
    orb15: {
      hi: orHi,
      lo: orLo,
      state: orbState,
      complete: orComplete,
    },
    structure5m: structure5m ? {
      trend: structure5m.trend,
      bias: structure5m.bias,
      lastEvent: structure5m.lastEvent,
    } : null,
    structure15m: structure15m ? {
      trend: structure15m.trend,
      bias: structure15m.bias,
      lastEvent: structure15m.lastEvent,
    } : null,
    smc5m,
    smc15m,
    ob5m,
    fvg5m,
    sweep5m,
    zone5m,
    dir,
    scorePoints: r2(points),
    triggerName,
    checks,
  };
}

/**
 * Indian index option round-trip charges for BUY entry -> EXIT (NSE / BSE F&O).
 * Follows `market-lab-main/lab/report.py` cost_r discipline so micro-SL traps get caught.
 */
export function computeOptionCostEstimate({ venue = 'NSE', entry = 100, target = 120, lotSize = 75, perLotRisk = 1000 }) {
  const e = Number(entry) || 0;
  const t = Number(target) || e;
  const qty = Math.max(1, Math.round(Number(lotSize) || 1));
  const buyVal = e * qty;
  const sellVal = ((e + t) / 2) * qty;
  const brokerage = 40; // ₹20 buy + ₹20 sell (Dhan F&O flat)
  const stt = sellVal * 0.001; // 0.1% on option sell leg (India statutory)
  const exchRate = String(venue).toUpperCase() === 'BSE' ? 0.000325 : 0.0003503;
  const exchTxn = (buyVal + sellVal) * exchRate;
  const sebi = (buyVal + sellVal) * 0.000001;
  const stamp = buyVal * 0.00003;
  const gst = (brokerage + exchTxn + sebi) * 0.18;
  const estCostPerLotINR = r2(brokerage + stt + exchTxn + sebi + stamp + gst);
  const risk = Math.max(1, Number(perLotRisk) || 1);
  const costR = r2(estCostPerLotINR / risk);
  return {
    estCostPerLotINR,
    costR,
    costOk: costR <= 0.28,
    strictCostOk: costR < 0.20,
  };
}

/**
 * Combines `optionsDesk` option card with Market-Lab intraday SMC/ORB structure + costR check.
 */
export function scoreFnoBoardCandidate(card, marketLab, opts = {}) {
  const sessionOpen = opts.sessionOpen ?? isNseMarketOpen();
  const istMin = opts.istMin ?? istMinutes();
  const sideSign = card?.type === 'PE' ? -1 : 1; // CE = bullish index (+1), PE = bearish index (-1)
  const isExpiryDay = card?.dte === 0;
  const entryWindowOpen = sessionOpen && istMin >= 9 * 60 + 20 && istMin <= (isExpiryDay ? 14 * 60 + 15 : 15 * 60);

  const mlAvailable = !!marketLab?.available;
  const mlAligned = mlAvailable && marketLab.dir === sideSign;
  const mlOpposed = mlAvailable && marketLab.dir === -sideSign;
  const orbAligned = mlAvailable && ((sideSign === 1 && marketLab.orb15?.state === 'BULL') || (sideSign === -1 && marketLab.orb15?.state === 'BEAR'));
  const trendAligned = mlAvailable && ((sideSign === 1 && marketLab.trendI === 'BULL') || (sideSign === -1 && marketLab.trendI === 'BEAR'));
  const smc5Aligned = mlAvailable && (marketLab.structure5m?.lastEvent?.dir === sideSign || marketLab.smc5m?.dir === sideSign);

  const cost = computeOptionCostEstimate({
    venue: card?.venue || (card?.symbol === 'SENSEX' ? 'BSE' : 'NSE'),
    entry: card?.entry,
    target: card?.target,
    lotSize: card?.lotSize,
    perLotRisk: card?.perLotRisk,
  });

  const baseScore = Number(card?.aiScore) || 50;
  let mlDelta = 0;
  if (mlAvailable) {
    if (mlAligned && orbAligned && trendAligned) mlDelta = 5;
    else if (mlAligned) mlDelta = 3;
    else if (mlOpposed) mlDelta = -8;
    else if (orbAligned || trendAligned) mlDelta = 1;
  }

  let fusedScore = Math.max(10, Math.min(98, Math.round(baseScore + mlDelta)));
  // Preserve honesty ceiling: synthetic/model or stale chain CANNOT reach STRONG (>= 80)
  if (!card?.liveChain || !card?.chainFresh) {
    const cap = Number(card?.scoreCap) || 74;
    fusedScore = Math.min(fusedScore, cap);
  }
  if (!cost.costOk) {
    fusedScore = Math.min(fusedScore, 76);
  }

  let tier = 'WATCH';
  if (fusedScore >= 85 && card?.liveChain && card?.chainFresh) tier = 'ELITE';
  else if (fusedScore >= 80 && card?.liveChain && card?.chainFresh) tier = 'STRONG';
  else if (fusedScore >= 65) tier = 'ACTION';

  const gates = {
    chainFresh: !!(card?.liveChain && card?.chainFresh),
    smcNotOpposed: !mlOpposed,
    smcAligned: mlAligned || orbAligned || trendAligned || smc5Aligned,
    chainFlowOk: !card?.chainConfluence?.opposed,
    aiConfirmOk: !card?.aiConflict,
    costOk: cost.costOk,
    rrOk: (Number(card?.rr) || 0) >= 1.25,
    entryWindowOpen,
  };

  const strongBoardQualified = !!(
    tier === 'ELITE' || tier === 'STRONG'
  ) && !!(
    card?.tradeable &&
    gates.chainFresh &&
    gates.smcNotOpposed &&
    gates.chainFlowOk &&
    gates.aiConfirmOk &&
    gates.costOk &&
    gates.rrOk
  );

  // Market-Lab checks preview
  const marketLabReasons = [];
  if (mlAligned) marketLabReasons.push(`Market-Lab aligned (${marketLab.triggerName})`);
  else if (mlOpposed) marketLabReasons.push(`CONFLICT vs Market-Lab (${marketLab.triggerName})`);
  else if (mlAvailable) marketLabReasons.push(`Market-Lab ${marketLab.triggerName}`);
  if (orbAligned) marketLabReasons.push(`ORB15 ${marketLab.orb15?.state}`);
  if (trendAligned) marketLabReasons.push(`Trend I ${marketLab.trendI}`);
  marketLabReasons.push(`Est cost ₹${cost.estCostPerLotINR}/lot (${cost.costR}R)`);

  return {
    ...card,
    exchangeSegment: card?.symbol === 'SENSEX' ? 'BSE_FNO' : 'NSE_FNO',
    baseAiScore: card?.aiScore ?? null,
    fusedScore,
    tier,
    strongBoardQualified,
    marketLabAligned: mlAligned,
    marketLabOpposed: mlOpposed,
    orbAligned,
    trendAligned,
    smcAligned: smc5Aligned,
    marketLabTrigger: marketLab?.triggerName || null,
    marketLabReasons,
    costEstimate: cost,
    gates,
    liveEligibleNow: strongBoardQualified && entryWindowOpen,
    paperEligibleNow: !!(card?.tradeable && !card?.aiConflict && gates.costOk && entryWindowOpen),
  };
}

function applyLiveAngelOverlay(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const angelFeed = angelPublicStatus();
  const isWs = angelFeedEnabled();
  const nextIndices = { ...(payload.indices || {}) };
  for (const sym of NSE_FNO_INDICES) {
    const idx = nextIndices[sym];
    if (!idx) continue;
    const t = isWs ? getAngelTick(sym, 60_000) : null;
    if (t && t.ltp > 0) {
      nextIndices[sym] = {
        ...idx,
        spot: t.ltp,
        spotChangePct: t.change ?? idx.spotChangePct,
        spotSource: 'angel-ws',
        spotTickAgeMs: Math.max(0, Date.now() - t.receivedAt),
      };
    } else {
      nextIndices[sym] = { ...idx, spotSource: idx.spotSource || 'chain-rest' };
    }
  }
  const enrichCard = (c) => {
    const ct = isWs ? getAngelContractTick({ underlying: c.symbol, expiry: c.expiry, strike: c.strike, optType: c.type, tradingSymbol: c.tradingSymbol }, 60_000) : null;
    if (ct && ct.ltp > 0) {
      return {
        ...c,
        ltp: ct.ltp,
        tickSource: 'angel-ws',
        tickAgeMs: Math.max(0, Date.now() - ct.receivedAt),
        tradingSymbol: ct.tradingSymbol || c.tradingSymbol,
        angelToken: ct.token || c.angelToken,
        angelExchange: c.symbol === 'SENSEX' ? 'BFO' : 'NFO',
      };
    }
    return {
      ...c,
      tickSource: c.liveChain ? 'chain-rest' : 'model',
      angelExchange: c.symbol === 'SENSEX' ? 'BFO' : 'NFO',
    };
  };
  const trades = (payload.trades || []).map(enrichCard);
  return {
    ...payload,
    angelFeed,
    indices: nextIndices,
    trades,
    strongTrades: trades.filter(t => t.strongBoardQualified),
  };
}

let _boardCache = { at: 0, promise: null, data: null };
const BOARD_CACHE_MS = 12_000;

export async function buildNseFnoBoard(deps, opts = {}) {
  const force = opts?.force === true;
  const now = Date.now();
  if (!force && _boardCache.data && now - _boardCache.at < BOARD_CACHE_MS) {
    return applyLiveAngelOverlay(_boardCache.data);
  }
  if (!force && _boardCache.promise) return _boardCache.promise;

  _boardCache.promise = (async () => {
    try {
      const [optView, n5, s5, n15, s15, niftyDeskDirect, sensexDeskDirect] = await Promise.all([
        getOptionSignalsView(deps, NSE_FNO_INDICES).catch(() => null),
        fetchYahoo5mCandles('NIFTY').catch(() => null),
        fetchYahoo5mCandles('SENSEX').catch(() => null),
        fetchYahooIntradayCandles('NIFTY', 'INDIA').catch(() => null),
        fetchYahooIntradayCandles('SENSEX', 'INDIA').catch(() => null),
        getOptionsDesk('NIFTY').catch(() => null),
        getOptionsDesk('SENSEX').catch(() => null),
      ]);

      const deskMap = {
        NIFTY: optView?.desks?.NIFTY || niftyDeskDirect || null,
        SENSEX: optView?.desks?.SENSEX || sensexDeskDirect || null,
      };

      const useAngel = angelFeedEnabled();
      const nSpotTick = useAngel ? getAngelTick('NIFTY', 60_000) : null;
      const sSpotTick = useAngel ? getAngelTick('SENSEX', 60_000) : null;
      const n5Bars = useAngel ? getAngelStitchedBars('NIFTY', 5, n5) : n5;
      const n15Bars = useAngel ? getAngelStitchedBars('NIFTY', 15, n15) : n15;
      const s5Bars = useAngel ? getAngelStitchedBars('SENSEX', 5, s5) : s5;
      const s15Bars = useAngel ? getAngelStitchedBars('SENSEX', 15, s15) : s15;

      const marketLabMap = {
        NIFTY: computeMarketLabIndex('NIFTY', n5Bars, n15Bars, nSpotTick?.ltp ?? deskMap.NIFTY?.spot),
        SENSEX: computeMarketLabIndex('SENSEX', s5Bars, s15Bars, sSpotTick?.ltp ?? deskMap.SENSEX?.spot),
      };

      const sessionOpen = isNseOpen() || isNseMarketOpen();
      const istMin = istMinutes();
      const today = istDayKey();

      const rawCards = Array.isArray(optView?.cards) ? optView.cards : [];
      // When Angel One WS is active, subscribe ATM +/- 6 weekly contracts for NIFTY (NFO) & SENSEX (BFO)
      if (useAngel) {
        const toWatch = [];
        for (const sym of NSE_FNO_INDICES) {
          const d = deskMap[sym];
          const exp = d?.expiry || nextWeeklyExpiryFor(sym);
          const sp = (sym === 'NIFTY' ? nSpotTick?.ltp : sSpotTick?.ltp) ?? d?.spot;
          if (exp && sp > 0) {
            const list = await getAngelWeeklyOptionContracts(sym, exp, sp, 6).catch(() => []);
            toWatch.push(...list);
          }
        }
        for (const c of rawCards) {
          const resolved = await resolveAngelOptionContract({
            underlying: c.symbol, expiry: c.expiry, strike: c.strike, optType: c.type,
          }).catch(() => null);
          if (resolved) toWatch.push(resolved);
        }
        if (toWatch.length > 0) watchAngelOptionContracts(toWatch);
      }

      const scored = rawCards.map(c =>
        scoreFnoBoardCandidate(c, marketLabMap[c.symbol], { sessionOpen, istMin }),
      );

      scored.sort((a, b) => {
        if (b.strongBoardQualified !== a.strongBoardQualified) {
          return Number(b.strongBoardQualified) - Number(a.strongBoardQualified);
        }
        if ((b.fusedScore || 0) !== (a.fusedScore || 0)) {
          return (b.fusedScore || 0) - (a.fusedScore || 0);
        }
        return (b.rr || 0) - (a.rr || 0);
      });

      const strongTrades = scored.filter(c => c.strongBoardQualified);

      const indices = {};
      for (const sym of NSE_FNO_INDICES) {
        const d = deskMap[sym];
        const ml = marketLabMap[sym];
        const expiry = d?.expiry || nextWeeklyExpiryFor(sym);
        const dte = expiry ? daysToExpiry(expiry) : null;
        indices[sym] = {
          symbol: sym,
          venue: sym === 'SENSEX' ? 'BSE' : 'NSE',
          exchange: sym === 'SENSEX' ? 'BFO' : 'NFO',
          exchangeSegment: sym === 'SENSEX' ? 'BSE_FNO' : 'NSE_FNO',
          expiryWeekdayLabel: sym === 'SENSEX' ? 'Weekly Thu' : 'Weekly Tue',
          expiry,
          expiryLabel: expiry ? expiryLabel(expiry) : null,
          dte,
          isExpiryDay: dte === 0,
          lotSize: d?.lotSize || (sym === 'SENSEX' ? 20 : 75),
          spot: d?.spot ?? ml?.spot ?? null,
          spotChangePct: d?.spotChangePct ?? ml?.changeFromOpenPct ?? null,
          vix: d?.vix ?? null,
          source: d?.source || null,
          sourceVia: d?.sourceVia || null,
          liveChain: !!d?.liveChain,
          chainFresh: !!d?.chainFresh,
          chainAgeMs: d?.chainAgeMs ?? null,
          chainExpiries: d?.chainExpiries || [],
          pcr: d?.analytics?.pcr ?? null,
          maxPain: d?.analytics?.maxPain ?? null,
          atmIV: d?.analytics?.atmIV ?? null,
          ivPercentile: d?.analytics?.ivPercentile ?? null,
          oiLean: d?.skewFlow?.oiLean ?? null,
          oiLeanRead: d?.skewFlow?.oiLeanRead ?? null,
          gammaFlip: d?.gex?.gammaFlip ?? null,
          callWall: d?.gex?.callWall ?? null,
          putWall: d?.gex?.putWall ?? null,
          totalNetGex: d?.gex?.totalNetGex ?? null,
          marketLab: ml,
        };
      }

      const payload = applyLiveAngelOverlay({
        ok: true,
        asOf: Date.now(),
        today,
        sessionOpen,
        istMin,
        marketStatusLabel: sessionOpen
          ? (istMin >= 14 * 60 + 15 ? 'EXPIRY CUTOFF ZONE' : 'NSE/BSE LIVE SESSION')
          : 'MARKET CLOSED (ANALYSIS / PREVIEW)',
        vix: indices.NIFTY?.vix ?? indices.SENSEX?.vix ?? null,
        indices,
        strongTrades,
        trades: scored,
        strongCount: strongTrades.length,
        llm: optView?.llm || null,
      });
      _boardCache = { at: Date.now(), promise: null, data: payload };
      return payload;
    } catch (e) {
      _boardCache.promise = null;
      throw e;
    }
  })();

  return _boardCache.promise;
}

export function __clearNseFnoBoardCacheForTests() {
  _boardCache = { at: 0, promise: null, data: null };
}
