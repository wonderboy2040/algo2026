// ============================================================
// server/ai/nseFnoBoard.js — v21.54 NSE F&O INSTITUTIONAL BOARD
// ------------------------------------------------------------
// Real-time NIFTY (Weekly Tue / NFO) & SENSEX (Weekly Thu / BFO)
// Trend-Following & Weekly Options Strong Trade Board fusing:
//   1. Angel One WS 2.0 live ticks + live 1m/5m/15m candle stitching
//      (with live spot patching when WS is off so indicators never lag).
//   2. Real-Time Bullish / Bearish Trend-Follow Suite:
//        • SuperTrend (10×3) on BOTH 5m & 15m + fresh flip detect
//        • ADX (14) + +DI / -DI trend power & chop separation
//        • EMA Ribbon (9 / 21 / 50) + VWAP / TWAP institutional bias
//        • RSI (14) + MACD (12/26/9) + Stochastic + Bollinger Squeeze
//        • Kaufman Efficiency Ratio (20) anti-chop filter
//        • Market-Lab SMC (5m/15m BOS/CHoCH, OB, FVG, ORB15, PDH/PDL sweep)
//        • 25-Strategy Classic Institutional Engine on 5m & 15m
//   3. NSE/BSE Option Chain Confluence (PCR, OI Change Lean, GEX Walls,
//      Max Pain, Gamma Flip) + Direct Weekly CE/PE Signal Synthesis
//      + FreeLLMAPI second opinion + Indian statutory costR guard.
// ============================================================

import {
  getOptionSignalsView,
  getOptionsDesk,
  buildSyntheticChain,
  daysToExpiry,
  expiryLabel,
  nextWeeklyExpiryFor,
} from './optionsDesk.js';
import { chainConfluence, directionRead } from './optionsFlow.js';
import { bsPrice, bsGreeks, yearsToExpiry, normCdf } from './lib/blackScholes.js';
import {
  adx,
  atr,
  bollinger,
  detectPatterns,
  efficiencyRatio,
  emaSeries,
  fibonacciRetracement,
  macd,
  momentumAgreement,
  rsi,
  stochastic,
  supertrend,
  tapeFlowStats,
  volumeProfile,
} from './lib/indicators.js';
import { evaluateStrategies } from './lib/strategies/index.js';
import { evaluateMoneteryStrategies } from './lib/strategies/monetery.js';
import { promotionDelta } from './labPromotion.js';
import { sessionFeatures, dailyContext } from './lib/sessionLevels.js';
import { canonicalizeCandles as canonicalIndexBars } from './lib/candles.js';
import { fetchYahooCandles, fetchYahoo5mCandles, fetchYahooIntradayCandles } from './signals.js';
import {
  detectSweep,
  detectOrderBlock,
  detectFvg,
  smcVote,
  swingStructure,
  premiumDiscount,
} from './lib/smc.js';
import { buildLuxQuantBundle } from './luxalgoQuant.js';
import { isNseOpen } from './data.js';
import { istDayKey, istMinutes, isNseMarketOpen } from '../intraday/time.js';
import {
  angelFeedEnabled,
  angelPublicStatus,
  getAngelTick,
  getAngelContractTick,
  getAngelStitchedBars,
  getAngelWeeklyOptionContracts,
  refreshAngelOptionTicksIfIdle,
  watchAngelOptionContracts,
  resolveAngelOptionContract,
  warmupAngelIndexCandles,
} from './angelOne.js';

export const NSE_FNO_INDICES = ['NIFTY', 'SENSEX'];

const RISK_FREE = 0.069;
const STRIKE_STEPS = { NIFTY: 50, SENSEX: 100 };
const LOT_SIZES = { NIFTY: 75, SENSEX: 20 };
const INDEX_NAMES = { NIFTY: 'Nifty50', SENSEX: 'Sensex' };
const IV_FLOOR = 0.10;
const IV_CAP = 0.60;
const MODEL_CHAIN_SCORE_CAP = 74;

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const roundTick05 = (v) => Math.max(0.05, Math.round((Number(v) || 0.05) * 20) / 20);

const IST_OFFSET_MS = 19_800_000;
function istTimeParts(tsMs) {
  const n = Number(tsMs);
  if (!Number.isFinite(n)) return { day: '1970-01-01', mins: 0 };
  const d = new Date(n + IST_OFFSET_MS);
  return {
    day: d.toISOString().slice(0, 10),
    mins: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function resampleBars(bars, bucketMin = 15) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const stepMs = bucketMin * 60_000;
  const map = new Map();
  for (const b of bars) {
    if (!Number.isFinite(b?.close) || !Number.isFinite(b?.time)) continue;
    const k = Math.floor(b.time / stepMs) * stepMs;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, {
        time: k,
        open: b.open ?? b.close,
        high: b.high ?? b.close,
        low: b.low ?? b.close,
        close: b.close,
        volume: Number(b.volume) || 0,
      });
    } else {
      prev.high = Math.max(prev.high, b.high ?? b.close);
      prev.low = Math.min(prev.low, b.low ?? b.close);
      prev.close = b.close;
      prev.volume += Number(b.volume) || 0;
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

/**
 * Bucket index candles into session-aligned bars (default 4h starting 09:15 IST).
 * Yahoo hourly NSE bars run 09:15..15:15 IST, so a 240m bucket yields the
 * standard two 4h bars per session (09:15-13:15 and 13:15-15:30).
 */
function resampleSessionAlignedBars(bars, bucketMin = 240, sessionOpenMin = 9 * 60 + 15) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const stepMs = bucketMin * 60_000;
  const sessionLenMin = (15 * 60 + 30) - sessionOpenMin;
  const maxBucketIdx = Math.max(0, Math.ceil(sessionLenMin / bucketMin) - 1);
  const map = new Map();
  for (const b of bars) {
    if (!Number.isFinite(b?.close) || !Number.isFinite(b?.time)) continue;
    const t = Number(b.time);
    const istDayStart = Math.floor((t + IST_OFFSET_MS) / 86_400_000) * 86_400_000 - IST_OFFSET_MS;
    const openAt = istDayStart + sessionOpenMin * 60_000;
    let k;
    if (t < openAt) k = Math.floor(t / stepMs) * stepMs;
    else k = openAt + Math.min(Math.floor((t - openAt) / stepMs), maxBucketIdx) * stepMs;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, {
        time: k,
        open: b.open ?? b.close,
        high: b.high ?? b.close,
        low: b.low ?? b.close,
        close: b.close,
        volume: Number(b.volume) || 0,
      });
    } else {
      prev.high = Math.max(prev.high, b.high ?? b.close);
      prev.low = Math.min(prev.low, b.low ?? b.close);
      prev.close = b.close;
      prev.volume += Number(b.volume) || 0;
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

// ------------------------------------------------------------
// v21.56 [HTF 4H/1D TREND FILTER]: higher-timeframe read for the
// NSE F&O board. Yahoo serves both indices' 1h/1d history; 4h is
// resampled locally onto the 09:15 IST session grid. Cached 5m/15m
// with a 60s negative cache so board rebuilds never hammer Yahoo.
// ------------------------------------------------------------
const HTF_CACHE_TTL_MS = { '4h': 5 * 60_000, '1d': 15 * 60_000 };
const HTF_MISS_TTL_MS = 60_000;
const _indexHtfCache = new Map();
async function fetchIndexHtfBars(symbol, tf) {
  const key = `${symbol}:${tf}`;
  const hit = _indexHtfCache.get(key);
  const now = Date.now();
  const ttl = hit?.data?.length ? (HTF_CACHE_TTL_MS[tf] || 300_000) : HTF_MISS_TTL_MS;
  if (hit && now - hit.at < ttl) return hit.data;
  let data = null;
  try {
    if (tf === '4h') {
      const h1 = await fetchYahooCandles(symbol, '3mo', '1h');
      data = Array.isArray(h1) && h1.length ? resampleSessionAlignedBars(h1, 240) : null;
    } else if (tf === '1d') {
      data = await fetchYahooCandles(symbol, '1y', '1d');
    }
  } catch { data = null; }
  const clean = Array.isArray(data) && data.length ? data : null;
  _indexHtfCache.set(key, { at: now, data: clean });
  while (_indexHtfCache.size > 16) {
    const k = _indexHtfCache.keys().next().value;
    if (k === undefined) break;
    _indexHtfCache.delete(k);
  }
  return clean;
}

function readHtfTimeframe(barsIn, tf) {
  const bars = (Array.isArray(barsIn) ? barsIn : [])
    .filter(b => Number.isFinite(b?.time) && Number.isFinite(b?.open) && Number.isFinite(b?.close)
      && Number.isFinite(b?.high) && Number.isFinite(b?.low))
    .slice()
    .sort((a, b) => a.time - b.time);
  if (bars.length < 30) return null;
  const closes = bars.map(b => b.close);
  const close = closes.at(-1);
  const e20s = emaSeries(closes, 20);
  const e50s = emaSeries(closes, 50);
  const e20 = Number.isFinite(e20s?.at(-1)) ? e20s.at(-1) : null;
  const e50 = Number.isFinite(e50s?.at(-1)) ? e50s.at(-1) : null;
  const st = supertrend(bars, 10, 3);
  let score = 0;
  if (e20 != null && e50 != null) score += e20 > e50 ? 1 : e20 < e50 ? -1 : 0;
  if (e20 != null) score += close > e20 ? 0.5 : close < e20 ? -0.5 : 0;
  if (e50 != null) score += close > e50 ? 0.25 : close < e50 ? -0.25 : 0;
  const stDir = Number(st?.direction) || 0;
  score += stDir * 0.5;
  const dir = score >= 1 ? 1 : score <= -1 ? -1 : 0;
  return {
    tf,
    available: true,
    dir,
    label: dir === 1 ? 'BULL' : dir === -1 ? 'BEAR' : 'NEUTRAL',
    score: r2(score),
    close: r2(close),
    ema20: r2(e20),
    ema50: r2(e50),
    superTrendDir: stDir || null,
    bars: bars.length,
    lastBarTime: bars.at(-1).time,
  };
}

/**
 * Pure higher-timeframe trend read (4h weight 1.0, 1d weight 1.5).
 * Returns dir 0 / available:false when both series are missing, so callers
 * degrade honestly instead of inventing a trend.
 */
export function computeIndexHtfTrend(bars4hIn = [], bars1dIn = []) {
  const h4 = readHtfTimeframe(bars4hIn, '4h');
  const d1 = readHtfTimeframe(bars1dIn, '1d');
  if (!h4 && !d1) {
    return {
      available: false,
      dir: 0,
      label: 'NO DATA',
      score: 0,
      parts: { '4h': null, '1d': null },
      availableTfs: [],
      reason: 'HTF 4h/1d data unavailable (filter neutral)',
    };
  }
  let weighted = 0;
  if (h4) weighted += h4.dir * 1.0;
  if (d1) weighted += d1.dir * 1.5;
  const dir = weighted >= 1 ? 1 : weighted <= -1 ? -1 : 0;
  const label = dir === 1 ? 'BULL' : dir === -1 ? 'BEAR' : 'NEUTRAL';
  return {
    available: true,
    dir,
    label,
    score: r2(weighted),
    parts: { '4h': h4, '1d': d1 },
    availableTfs: [h4 ? '4h' : null, d1 ? '1d' : null].filter(Boolean),
    reason: `HTF 4h ${h4?.label || 'n/a'} / 1d ${d1?.label || 'n/a'} => ${label}`,
  };
}

/**
 * Updates the active bar's close/high/low (or appends current live candle) with `liveSpot`
 * so SuperTrend / EMA / ORB15 react immediately even if Yahoo 5m bars lag by a few minutes.
 */
export function patchLiveSpotIntoBars(bars, liveSpot, tfMin = 5) {
  const arr = Array.isArray(bars)
    ? bars.filter(b => Number.isFinite(b?.close) && Number.isFinite(b?.open)).map(b => ({ ...b }))
    : [];
  if (arr.length === 0) return arr;
  arr.sort((a, b) => a.time - b.time);
  const sp = Number(liveSpot);
  if (!(sp > 0)) return arr;
  const last = arr[arr.length - 1];
  // Guard against corrupt mismatched quote (>10% jump)
  if (last.close > 0 && Math.abs(sp - last.close) / last.close > 0.10) return arr;

  const stepMs = tfMin * 60_000;
  const nowBucket = Math.floor(Date.now() / stepMs) * stepMs;
  const lastDay = istTimeParts(last.time).day;
  const nowParts = istTimeParts(Date.now());
  // Patch only when we're actively within today's live market day/session and reasonably close in time
  if (lastDay === nowParts.day && nowParts.mins >= 9 * 60 + 15 && nowParts.mins < 15 * 60 + 30) {
    if (nowBucket === last.time) {
      last.close = sp;
      last.high = Math.max(last.high, sp);
      last.low = Math.min(last.low, sp);
    } else if (nowBucket === last.time + stepMs) {
      arr.push({
        time: nowBucket,
        open: last.close,
        high: Math.max(last.close, sp),
        low: Math.min(last.close, sp),
        close: sp,
        volume: 0,
      });
    }
  }
  return arr;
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
  if (volSum > 0) return { vwap: r2(pvSum / volSum), mode: 'VWAP' };
  return { vwap: r2(tpSum / sessionBars.length), mode: 'TWAP' };
}

/**
 * Pure Market-Lab + Real-Time Multi-Indicator Trend-Follow Engine on 5m & 15m index bars.
 * Preserves legacy `computeMarketLabIndex` properties while adding full institutional trend reads.
 */
export function computeMarketLabIndex(symbol, bars5mIn = [], bars15mIn = [], spotHint = null, desk = null, htfIn = null, dailyIn = null) {
  const htf = htfIn && typeof htfIn === 'object' ? htfIn : null;
  const dailyBars = Array.isArray(dailyIn) ? dailyIn : null;
  const b5Raw = Array.isArray(bars5mIn)
    ? bars5mIn.filter(b => Number.isFinite(b?.close) && Number.isFinite(b?.open)).slice().sort((a, b) => a.time - b.time)
    : [];
  const b15Raw = Array.isArray(bars15mIn)
    ? bars15mIn.filter(b => Number.isFinite(b?.close) && Number.isFinite(b?.open)).slice().sort((a, b) => a.time - b.time)
    : [];

  const b5 = b5Raw.length >= 20 ? patchLiveSpotIntoBars(b5Raw, spotHint, 5) : b5Raw;
  const b15Base = b15Raw.length >= 20 ? b15Raw : (b5.length >= 30 ? resampleBars(b5, 15) : b15Raw);
  const b15 = b15Base.length >= 15 ? patchLiveSpotIntoBars(b15Base, spotHint, 15) : b15Base;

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
      tapeFlow: null,
      ema21: null,
      ema50: null,
      htf,
      checks: ['5m/15m candle feed unavailable'],
      trendFollow: {
        available: false,
        dir: 0,
        verdict: 'INSUFFICIENT DATA',
        tradeBias: 'WAIT / NO DATA',
        netScore: 0,
        bullishPct: 50,
        bearishPct: 50,
        regimeLabel: 'NO DATA',
        isChop: false,
        indicatorChecklist: [],
        strategies5m: null,
        strategies15m: null,
        chainFlow: null,
      },
    };
  }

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
  // Tape order flow (Tredye port, display-only): POC/CVD/Buy% from the
  // active session's 5m bars. CVD uses the tick rule (close vs open) —
  // Angel mode-2 ticks carry no aggressor side, so this is an OHLCV
  // approximation, never true aggressor CVD. No scoring gate reads it.
  const tapeFlow = tapeFlowStats(sessionBars);
  const sessionVolumeProfile = sessionBars.length >= 20
    ? volumeProfile(sessionBars, { bins: 60, lookback: sessionBars.length })
    : null;
  const priorDays = days.slice(0, -1);
  const prevDayKey = priorDays.at(-1) || null;
  const prevBars = prevDayKey ? (dayBuckets.get(prevDayKey) || []) : [];

  // Daily PDH / PDL / PDC & 20d avg range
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

  // Opening Range 15m (first 15m 09:15..09:29 IST)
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

  // VWAP / TWAP & EMA 9 / 21 / 50
  const { vwap, mode: vwapMode } = computeSessionVwapOrTwap(sessionBars);
  const closes = primary.map(c => c.close);
  const e9Ser = emaSeries(closes, 9);
  const e21Ser = emaSeries(closes, 21);
  const e50Ser = emaSeries(closes, 50);
  const e9 = e9Ser ? e9Ser.at(-1) : null;
  const e21 = e21Ser ? e21Ser.at(-1) : null;
  const e50 = e50Ser ? e50Ser.at(-1) : null;
  const ema9 = r2(e9);
  const ema21 = r2(e21);
  const ema50 = r2(e50);

  const trendBull = vwap != null && e21 != null && e50 != null && spot > vwap && e21 > e50;
  const trendBear = vwap != null && e21 != null && e50 != null && spot < vwap && e21 < e50;
  const trendI = trendBull ? 'BULL' : trendBear ? 'BEAR' : 'NEUTRAL';
  // Monetery trend_mask "DI": daily stack (EMA20>EMA50 on DAILY closes,
  // yesterday-close only — never intraday closes) AND intraday stack.
  // Kept separate from trendI so the DI gate can veto counter-daily
  // setups without flipping trendI.
  const _dailyCtx = dailyBars && dailyBars.length >= 21
    ? dailyContext(dailyBars.map((c) => c.close))
    : null;
  const dailyUp = _dailyCtx?.up === true;
  const dailyDn = _dailyCtx?.dn === true;
  const trendDI = dailyUp && trendBull ? 'BULL' : dailyDn && trendBear ? 'BEAR' : 'NEUTRAL';

  // Institutional Indicator Suite on 5m & 15m
  const st5 = supertrend(primary, 10, 3);
  const st5Prev = primary.length > 20 ? supertrend(primary.slice(0, -1), 10, 3) : null;
  const st5FreshFlip = Boolean(st5 && st5Prev && st5.direction !== st5Prev.direction);

  const st15 = b15.length >= 15 ? supertrend(b15, 10, 3) : null;
  const st15Prev = b15.length > 20 ? supertrend(b15.slice(0, -1), 10, 3) : null;
  const st15FreshFlip = Boolean(st15 && st15Prev && st15.direction !== st15Prev.direction);

  const adx5 = adx(primary, 14);
  const adx15 = b15.length >= 30 ? adx(b15, 14) : null;
  const rsi5 = rsi(closes, 14);
  const macd5 = macd(closes, 12, 26, 9);
  const stoch5 = stochastic(primary, 14, 3, 3);
  const bb5 = bollinger(closes, 20, 2);
  const er5 = efficiencyRatio(closes, 20);
  const atr5 = atr(primary, 14);
  const atr15 = b15.length >= 16 ? atr(b15, 14) : null;
  const patterns5 = detectPatterns(primary);
  const fibo5 = fibonacciRetracement(primary, { lookback: 80 });

  // SMC layers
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

  // PDH / PDL Sweeps & Breakouts
  const pdhSwept = pdh != null && dayHigh > pdh && spot < pdh;
  const pdlSwept = pdl != null && dayLow < pdl && spot > pdl;
  const pdhBreakout = pdh != null && spot > pdh;
  const pdlBreakdown = pdl != null && spot < pdl;

  // 25-Strategy Classic Institutional Playbook on 5m & 15m
  const strat5 = primary.length >= 30 ? evaluateStrategies(primary.slice(-160), { market: 'INDIA', symbol }) : null;
  const strat15 = b15.length >= 30 ? evaluateStrategies(b15.slice(-160), { market: 'INDIA', symbol }) : null;
  const chainFlow = desk && (desk.source === 'nse' || desk.source === 'bse') ? directionRead(desk) : null;

  // Monetery feature pack (lab/features.py): CPR/pivots, OR30, NR7, RVOL,
  // daily context (yesterday-close only), gap/RSI2 — no-lookahead.
  const sess = primary.length >= 20 ? sessionFeatures(primary) : null;
  const lastI = primary.length - 1;
  const moneteryPack = sess ? {
    or30: { hi: sess.or30h[lastI] ?? null, lo: sess.or30l[lastI] ?? null },
    cpr: sess.cprTop[lastI] != null ? { top: sess.cprTop[lastI], bottom: sess.cprBot[lastI], r1: sess.r1[lastI], s1: sess.s1[lastI], narrow: (sess.cprTop[lastI] - sess.cprBot[lastI]) / Math.max(1, spot) < 0.004 } : null,
    gapPct: sess.gapPct[lastI] ?? null,
    chgPct: sess.chgPct[lastI] ?? null,
    nr7: sess.nr7[lastI] ?? null,
    rvol: sess.rvol[lastI] ?? null,
    rsi2: sess.rsi2[lastI] != null ? r2(sess.rsi2[lastI]) : null,
    hod: sess.hod[lastI] ?? null,
    lod: sess.lod[lastI] ?? null,
    dailyUp: _dailyCtx?.up ?? null,
  } : null;
  // Monetery entry+stop pack (lab/strategies.py subset) on 5m & 15m
  const mon5 = primary.length >= 20 ? evaluateMoneteryStrategies(primary.slice(-120)) : null;
  const mon15 = b15.length >= 20 ? evaluateMoneteryStrategies(b15.slice(-120)) : null;
  const moneteryStrategies = {
    dir5: mon5?.dir ?? 0,
    dir15: mon15?.dir ?? 0,
    confidence5: mon5?.confidence ?? 0,
    confidence15: mon15?.confidence ?? 0,
    agreement5: mon5?.agreement ?? 0,
    agreement15: mon15?.agreement ?? 0,
    topDrivers5: (mon5?.topDrivers || []).slice(0, 4),
    topDrivers15: (mon15?.topDrivers || []).slice(0, 4),
    ready5: mon5?.readyCount ?? 0,
    ready15: mon15?.readyCount ?? 0,
    // Lab→live promotion: fired strategy ids by direction (15m is
    // the lab-validated frame for monetery winners).
    fired15: (mon15?.votes || []).filter((v) => v.dir !== 0).map((v) => v.id),
    // Promotion is direction-aware via dirById15 (id → dir ±1).
    dirById15: Object.fromEntries((mon15?.votes || []).filter((v) => v.dir !== 0).map((v) => [v.id, v.dir])),
  };

  // -------- Build 10-Check Real-Time Trend-Follow Checklist --------
  const checklist = [];
  const addCheck = (id, name, tf, state, value, weight, detail) => {
    checklist.push({ id, name, tf, state, value, weight, detail });
  };

  if (st5) {
    const dir = st5.direction === 1 ? 'BULL' : 'BEAR';
    const distPct = spot > 0 ? r2(((spot - st5.line) / spot) * 100) : null;
    addCheck(
      'supertrend_5m',
      'SuperTrend (10×3)',
      '5m',
      dir,
      `${dir} @ ${r2(st5.line)}${st5FreshFlip ? ' · FLIP' : ''}`,
      16,
      `${dir} trailing stop ₹${r2(st5.line)} (${distPct != null ? `${distPct >= 0 ? '+' : ''}${distPct}%` : '—'})${st5FreshFlip ? ' — FRESH FLIP!' : ''}`,
    );
  }

  if (st15) {
    const dir = st15.direction === 1 ? 'BULL' : 'BEAR';
    const distPct = spot > 0 ? r2(((spot - st15.line) / spot) * 100) : null;
    addCheck(
      'supertrend_15m',
      'SuperTrend Anchor',
      '15m',
      dir,
      `${dir} @ ${r2(st15.line)}${st15FreshFlip ? ' · FLIP' : ''}`,
      16,
      `Higher-TF anchor ${dir} @ ${r2(st15.line)} (${distPct != null ? `${distPct >= 0 ? '+' : ''}${distPct}%` : '—'})`,
    );
  }

  if (e9 != null && e21 != null) {
    const stackBull = e9 > e21 && (e50 == null || e21 > e50) && spot > e21;
    const stackBear = e9 < e21 && (e50 == null || e21 < e50) && spot < e21;
    const mildBull = e9 > e21 && spot > e9;
    const mildBear = e9 < e21 && spot < e9;
    const state = stackBull || mildBull ? 'BULL' : (stackBear || mildBear ? 'BEAR' : 'NEUTRAL');
    const lbl = stackBull ? '9>21>50' : stackBear ? '9<21<50' : (e9 > e21 ? '9>21 Mix' : '9<21 Mix');
    addCheck(
      'ema_ribbon',
      'EMA Stack (9/21/50)',
      '5m',
      state,
      lbl,
      12,
      `EMA9 ${ema9} · EMA21 ${ema21}${ema50 != null ? ` · EMA50 ${ema50}` : ''}`,
    );
  }

  if (vwap != null) {
    const offPct = vwap > 0 ? r2(((spot - vwap) / vwap) * 100) : 0;
    const state = spot > vwap * 1.0003 ? 'BULL' : spot < vwap * 0.9997 ? 'BEAR' : 'NEUTRAL';
    addCheck(
      'vwap',
      vwapMode || 'VWAP',
      'Session',
      state,
      `${state === 'BULL' ? 'ABOVE' : state === 'BEAR' ? 'BELOW' : 'AT'} ${vwap}`,
      10,
      `Spot ${offPct >= 0 ? '+' : ''}${offPct}% vs ${vwapMode || 'VWAP'} (${vwap})`,
    );
  }

  if (adx5) {
    const strong = adx5.adx >= 22;
    const chop = adx5.adx < 17;
    const diDiff = adx5.plusDI - adx5.minusDI;
    const state = !chop && Math.abs(diDiff) >= 2.5 ? (diDiff > 0 ? 'BULL' : 'BEAR') : 'NEUTRAL';
    addCheck(
      'adx_dmi',
      'ADX (14) + DI',
      '5m',
      state,
      `ADX ${r1(adx5.adx)} · +${r1(adx5.plusDI)}/-${r1(adx5.minusDI)}`,
      strong ? 11 : chop ? 5 : 8,
      chop
        ? `ADX ${r1(adx5.adx)} < 17 — low trend power (sideways chop warning)`
        : `+DI ${r1(adx5.plusDI)} vs -DI ${r1(adx5.minusDI)} (${strong ? 'strong trend' : 'developing'})`,
    );
  }

  if (rsi5 != null || macd5 != null) {
    const state = momentumAgreement(rsi5, macd5, 54);
    addCheck(
      'rsi_macd',
      'RSI & MACD Slope',
      '5m',
      state,
      `RSI ${r1(rsi5) ?? '—'} · Hist ${macd5 ? r2(macd5.hist) : '—'}`,
      10,
      `RSI(14)=${r1(rsi5) ?? '—'}${rsi5 > 76 ? ' (Overbought!)' : rsi5 != null && rsi5 < 24 ? ' (Oversold!)' : ''} · MACD hist=${macd5 ? r2(macd5.hist) : '—'}`,
    );
  }

  if (orHi != null && orLo != null) {
    const state = orbState === 'BULL' ? 'BULL' : orbState === 'BEAR' ? 'BEAR' : 'NEUTRAL';
    addCheck(
      'orb15',
      'Opening Range (ORB15)',
      '15m',
      state,
      `${orbState} (${r2(orLo)}–${r2(orHi)})`,
      9,
      orbState === 'BULL'
        ? `Breakout ABOVE OR15 high ${orHi}`
        : orbState === 'BEAR'
          ? `Breakdown BELOW OR15 low ${orLo}`
          : `Inside opening range ${orLo}–${orHi}`,
    );
  }

  {
    let smcPts = 0;
    if (structure5m?.lastEvent) smcPts += structure5m.lastEvent.dir * 2;
    else if (structure5m?.bias) smcPts += structure5m.bias;
    if (structure15m?.lastEvent) smcPts += structure15m.lastEvent.dir * 1.5;
    if (pdlSwept || pdhBreakout) smcPts += 1.5;
    if (pdhSwept || pdlBreakdown) smcPts -= 1.5;
    if (ob5m?.inRetest) smcPts += ob5m.dir;
    const state = smcPts >= 1.5 ? 'BULL' : smcPts <= -1.5 ? 'BEAR' : 'NEUTRAL';
    const evLbl = structure5m?.lastEvent
      ? `5m ${structure5m.lastEvent.type} ${structure5m.lastEvent.dir > 0 ? '▲' : '▼'}`
      : structure15m?.lastEvent
        ? `15m ${structure15m.lastEvent.type} ${structure15m.lastEvent.dir > 0 ? '▲' : '▼'}`
        : 'Neutral';
    addCheck(
      'smc_structure',
      'SMC (BOS / CHoCH / Sweep)',
      '5m/15m',
      state,
      pdlSwept ? 'PDL Sweep ▲' : pdhSwept ? 'PDH Sweep ▼' : evLbl,
      9,
      [
        structure5m?.lastEvent ? `5m ${structure5m.lastEvent.type} ${structure5m.lastEvent.dir > 0 ? 'BULL' : 'BEAR'}` : null,
        structure15m?.lastEvent ? `15m ${structure15m.lastEvent.type} ${structure15m.lastEvent.dir > 0 ? 'BULL' : 'BEAR'}` : null,
        pdlSwept ? 'PDL swept ▲' : pdhSwept ? 'PDH swept ▼' : null,
        ob5m?.inRetest ? `${ob5m.dir > 0 ? 'Bull' : 'Bear'} OB retest` : null,
      ].filter(Boolean).join(' · ') || 'No active BOS/CHoCH/Sweep trigger',
    );
  }

  if (strat5?.ok || strat15?.ok) {
    const d5 = strat5?.ok ? strat5.dir : 0;
    const d15 = strat15?.ok ? strat15.dir : 0;
    const cSum = (d5 * ((strat5?.agreement || 0.5) * 1.1)) + (d15 * (strat15?.agreement || 0.5));
    const state = cSum >= 0.45 ? 'BULL' : cSum <= -0.45 ? 'BEAR' : 'NEUTRAL';
    const topDrv = (strat5?.topDrivers || strat15?.topDrivers || []).slice(0, 3).map(d => d.name).join(', ');
    addCheck(
      'classic_strategies',
      '25-Strategy Playbook',
      '5m+15m',
      state,
      `${state === 'BULL' ? 'BULL' : state === 'BEAR' ? 'BEAR' : 'MIXED'} (${Math.round((strat5?.agreement || strat15?.agreement || 0) * 100)}%)`,
      8,
      topDrv ? `Drivers: ${topDrv}` : `5m regime ${strat5?.regime || '—'} · ready ${strat5?.readyCount || 0}`,
    );
  }

  if (chainFlow) {
    const state = chainFlow.pts >= 1 ? 'BULL' : chainFlow.pts <= -1 ? 'BEAR' : 'NEUTRAL';
    addCheck(
      'option_chain_flow',
      'Chain OI / PCR / GEX',
      'Live OI',
      state,
      `${chainFlow.direction} (${chainFlow.pts >= 0 ? '+' : ''}${chainFlow.pts})`,
      6,
      chainFlow.why?.slice(0, 2).join(' · ') || 'Option writers balanced',
    );
  }

  // Monetery levels: CPR narrow break / Pivot R1, OR30 break, RVOL/NR7 quality
  if (moneteryPack) {
    const cpr = moneteryPack.cpr;
    const cprState = cpr ? (spot > cpr.top ? 'BULL' : spot < cpr.bottom ? 'BEAR' : 'NEUTRAL') : 'NEUTRAL';
    if (cpr) {
      addCheck(
        'monetery_cpr',
        'CPR / Pivot (prev-day)',
        'Daily',
        cprState,
        cpr.narrow ? `Narrow CPR ${r2(cpr.bottom)}–${r2(cpr.top)}` : `Wide CPR ${r2(cpr.bottom)}–${r2(cpr.top)}`,
        6,
        cprState === 'NEUTRAL'
          ? `R1 ${r2(cpr.r1)} · S1 ${r2(cpr.s1)} · inside CPR`
          : `Closed ${cprState === 'BULL' ? 'above CPR top' : 'below CPR bottom'}${cpr.narrow ? ' (narrow = high conviction)' : ''}`,
      );
    }
    const or30 = moneteryPack.or30;
    if (or30.hi != null && or30.lo != null) {
      const or30State = spot > or30.hi ? 'BULL' : spot < or30.lo ? 'BEAR' : 'NEUTRAL';
      addCheck(
        'monetery_or30',
        'Opening Range 30m',
        '30m',
        or30State,
        `${or30State} (${r2(or30.lo)}–${r2(or30.hi)})`,
        5,
        or30State === 'NEUTRAL' ? 'Inside OR30' : `Break of ${or30State === 'BULL' ? 'OR30 high' : 'OR30 low'}`,
      );
    }
    if (moneteryPack.rvol != null || moneteryPack.nr7 != null || moneteryPack.gapPct != null) {
      const rvol = moneteryPack.rvol ?? 1;
      const state = rvol >= 1.5 && (spot > sessionOpen) ? 'BULL' : rvol >= 1.5 && (spot < sessionOpen) ? 'BEAR' : 'NEUTRAL';
      addCheck(
        'monetery_quality',
        'RVOL / NR7 / Gap',
        'Session',
        state,
        `RVOL ${rvol}x${moneteryPack.nr7 ? ' · NR7' : ''}`,
        4,
        `RVOL ${rvol}x vs 10-day same-bar avg · gap ${moneteryPack.gapPct != null ? `${moneteryPack.gapPct}%` : '—'}${moneteryPack.nr7 ? ' · NR7 compression yesterday' : ''}`,
      );
    }
    if ((moneteryStrategies.dir5 !== 0 || moneteryStrategies.dir15 !== 0)) {
      const d5 = moneteryStrategies.dir5, d15 = moneteryStrategies.dir15;
      const state = d5 !== 0 && d5 === d15 ? (d5 === 1 ? 'BULL' : 'BEAR') : d5 !== 0 ? (d5 === 1 ? 'BULL' : 'BEAR') : d15 !== 0 ? (d15 === 1 ? 'BULL' : 'BEAR') : 'NEUTRAL';
      const topDrv = [...moneteryStrategies.topDrivers5, ...moneteryStrategies.topDrivers15].slice(0, 3).map((d) => d.name).join(', ');
      addCheck(
        'monetery_pack',
        'Monetery Entry+Stop Pack',
        '5m+15m',
        state,
        `${state} (5m ${moneteryStrategies.confidence5}% · 15m ${moneteryStrategies.confidence15}%)`,
        7,
        topDrv ? `Drivers: ${topDrv}` : 'No Monetery setup active',
      );
    }
    // DI trend mask: daily + intraday stacks must agree
    if (trendDI !== 'NEUTRAL') {
      addCheck(
        'monetery_di',
        'DI Trend (daily + intraday)',
        'Daily+5m',
        trendDI === 'BULL' ? 'BULL' : 'BEAR',
        `DI ${trendDI} · daily ${dailyUp ? 'UP' : 'DOWN'}`,
        5,
        `Daily stack ${dailyUp ? 'EMA20>EMA50' : 'EMA20<EMA50'} + intraday ${trendI}`,
      );
    }
  }

  // LuxAlgo Institutional Quant Suite (IB 60m + Volumetric OB/FVG 50% + Regression Channel/Squeeze)
  const luxQuant = buildLuxQuantBundle({
    candles5m: primary,
    candles15m: b15,
    market: 'INDIA',
  });
  if (luxQuant?.available && luxQuant.channel?.available) {
    const ch = luxQuant.channel;
    const d = (ch.state === 'RELEASE_BULL' || ch.state === 'EXPANSION_BULL') ? 'BULL'
      : (ch.state === 'RELEASE_BEAR' || ch.state === 'EXPANSION_BEAR') ? 'BEAR' : 'NEUTRAL';
    addCheck(
      'lux_channel_squeeze',
      'LuxAlgo Channel & Squeeze',
      '5m',
      d,
      `${ch.state} (Z=${ch.zScore ?? 0}, R²=${ch.r2Trend ?? 0})`,
      7,
      `Reg slope ${ch.slopePctPerBar ?? 0}%/bar · Z ${ch.zScore ?? 0}${luxQuant.session?.ibState ? ` · IB ${luxQuant.session.ibState}` : ''}`,
    );
  }
  if (luxQuant?.structure?.available) {
    const ls = luxQuant.structure;
    const lDir = ls.swingDir !== 0 && ls.internalDir === ls.swingDir ? ls.swingDir : 0;
    addCheck(
      'lux_structure_ote',
      'LuxAlgo Swing + FVG OTE',
      '5m/15m',
      lDir === 1 ? 'BULL' : lDir === -1 ? 'BEAR' : 'NEUTRAL',
      `${ls.swingEvent?.type || (ls.swingDir > 0 ? 'BULL' : ls.swingDir < 0 ? 'BEAR' : 'NEUTRAL')} · ${ls.dealingRange?.zone || 'EQ'}`,
      7,
      [
        ls.nearestFvg ? `${ls.nearestFvg.type} 50% @ ${ls.nearestFvg.mid}` : null,
        luxQuant.session?.ibHigh != null ? `IB60 ${luxQuant.session.ibLow}–${luxQuant.session.ibHigh}` : null,
      ].filter(Boolean).join(' · ') || 'Dealing range balanced',
    );
  }

  // Compute weighted Bull vs Bear score (-100 .. +100)
  let bullWeight = 0;
  let bearWeight = 0;
  let activeWeight = 0;
  for (const item of checklist) {
    activeWeight += item.weight;
    if (item.state === 'BULL') bullWeight += item.weight;
    else if (item.state === 'BEAR') bearWeight += item.weight;
  }
  const denom = Math.max(1, activeWeight);
  const bullishPct = Math.round((bullWeight / denom) * 100);
  const bearishPct = Math.round((bearWeight / denom) * 100);
  const netScore = Math.max(-100, Math.min(100, Math.round(((bullWeight - bearWeight) / denom) * 100)));

  const erVal = er5 ?? 0.3;
  const adxVal = adx5?.adx ?? 20;
  const isChop = (erVal < 0.17 && adxVal < 18 && Math.abs(netScore) < 35) || (bb5?.widthPct != null && bb5.widthPct < 0.22 && Math.abs(netScore) < 28);
  const isSqueezeBreakout = Boolean(bb5 && bb5.widthPct < 0.45 && (bb5.percentB > 0.9 || bb5.percentB < 0.1) && Math.abs(netScore) >= 25);

  let regimeLabel = 'MIXED / BALANCED';
  if (isChop) regimeLabel = 'SIDEWAYS CHOP (WAIT)';
  else if (isSqueezeBreakout) regimeLabel = 'BOLLINGER SQUEEZE BREAKOUT';
  else if (adxVal >= 25 && erVal >= 0.28) regimeLabel = 'STRONG TRENDING';
  else if (Math.abs(netScore) >= 35) regimeLabel = 'DIRECTIONAL MOMENTUM';

  let verdict = 'SIDEWAYS / NEUTRAL';
  let tradeBias = 'NO DIRECTIONAL EDGE';
  let tfDir = 0;
  const stBothBull = st5?.direction === 1 && (!st15 || st15.direction === 1);
  const stBothBear = st5?.direction === -1 && (!st15 || st15.direction === -1);

  if (!isChop && netScore >= 42 && stBothBull) {
    verdict = 'STRONG BULLISH';
    tradeBias = 'BUY CE (CALL TREND)';
    tfDir = 1;
  } else if (!isChop && netScore >= 18 && (st5?.direction === 1 || e9 > e21)) {
    verdict = 'BULLISH TREND';
    tradeBias = 'BUY CE';
    tfDir = 1;
  } else if (!isChop && netScore <= -42 && stBothBear) {
    verdict = 'STRONG BEARISH';
    tradeBias = 'BUY PE (PUT TREND)';
    tfDir = -1;
  } else if (!isChop && netScore <= -18 && (st5?.direction === -1 || e9 < e21)) {
    verdict = 'BEARISH TREND';
    tradeBias = 'BUY PE';
    tfDir = -1;
  }

  // Legacy scorePoints (-6..+6 compatibility for ORB15/SMC checks)
  let points = 0;
  const checks = [];
  if (orbState === 'BULL') { points += 2; checks.push(`ORB15 ↑ above ${orHi}`); }
  else if (orbState === 'BEAR') { points -= 2; checks.push(`ORB15 ↓ below ${orLo}`); }
  else { checks.push(orHi && orLo ? `ORB15 range ${orLo}–${orHi} (${orbState})` : 'ORB15 forming'); }

  if (trendI === 'BULL') { points += 2; checks.push(`Trend I BULL (> ${vwapMode} ${vwap}, EMA21>50)`); }
  else if (trendI === 'BEAR') { points -= 2; checks.push(`Trend I BEAR (< ${vwapMode} ${vwap}, EMA21<50)`); }
  if (st5) checks.push(`SuperTrend 5m ${st5.direction === 1 ? 'BULL' : 'BEAR'} @ ${r2(st5.line)}`);
  if (st15) checks.push(`SuperTrend 15m ${st15.direction === 1 ? 'BULL' : 'BEAR'} @ ${r2(st15.line)}`);
  if (adx5) checks.push(`ADX14=${r1(adx5.adx)} (+DI ${r1(adx5.plusDI)} / -DI ${r1(adx5.minusDI)})`);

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
  if (st5) points += st5.direction * 1.5;

  const dir = tfDir !== 0 ? tfDir : (points >= 2 ? 1 : points <= -2 ? -1 : 0);
  let triggerName = 'Range / Wait Confirmation';
  if (dir === 1) {
    if (stBothBull && adxVal >= 22) triggerName = `SuperTrend 5m+15m Bull + ADX ${Math.round(adxVal)}${orbState === 'BULL' ? ' + ORB15' : ''}`;
    else if (orbState === 'BULL' && trendI === 'BULL') triggerName = `ORB15 + Trend I${structure5m?.lastEvent ? ` + 5m ${structure5m.lastEvent.type}` : ''}`;
    else if (pdlSwept) triggerName = `PDL Sweep${structure5m?.lastEvent?.dir === 1 ? ` + ${structure5m.lastEvent.type}` : ''}`;
    else if (st5?.direction === 1 && st5FreshFlip) triggerName = 'Fresh 5m SuperTrend Bull Flip';
    else triggerName = 'Bullish Multi-Indicator Trend';
  } else if (dir === -1) {
    if (stBothBear && adxVal >= 22) triggerName = `SuperTrend 5m+15m Bear + ADX ${Math.round(adxVal)}${orbState === 'BEAR' ? ' + ORB15' : ''}`;
    else if (orbState === 'BEAR' && trendI === 'BEAR') triggerName = `ORB15 Bear + Trend I${structure5m?.lastEvent ? ` + 5m ${structure5m.lastEvent.type}` : ''}`;
    else if (pdhSwept) triggerName = `PDH Sweep${structure5m?.lastEvent?.dir === -1 ? ` + ${structure5m.lastEvent.type}` : ''}`;
    else if (st5?.direction === -1 && st5FreshFlip) triggerName = 'Fresh 5m SuperTrend Bear Flip';
    else triggerName = 'Bearish Multi-Indicator Trend';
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
    tapeFlow,
    volumeProfile: sessionVolumeProfile,
    ema9,
    ema21,
    ema50,
    trendI,
    trendDI,
    moneteryPack,
    moneteryStrategies,
    htf,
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
    indicators: {
      superTrend5m: st5 ? { dir: st5.direction, line: r2(st5.line), freshFlip: st5FreshFlip } : null,
      superTrend15m: st15 ? { dir: st15.direction, line: r2(st15.line), freshFlip: st15FreshFlip } : null,
      adx5m: adx5 ? { adx: r1(adx5.adx), plusDI: r1(adx5.plusDI), minusDI: r1(adx5.minusDI) } : null,
      adx15m: adx15 ? { adx: r1(adx15.adx), plusDI: r1(adx15.plusDI), minusDI: r1(adx15.minusDI) } : null,
      rsi5m: r1(rsi5),
      macd5m: macd5 ? { macd: r2(macd5.macd), signal: r2(macd5.signal), hist: r2(macd5.hist), histSlope: r2(macd5.histSlope) } : null,
      stoch5m: stoch5 ? { k: r1(stoch5.k), d: r1(stoch5.d) } : null,
      bollinger5m: bb5 ? { upper: r2(bb5.upper), mid: r2(bb5.mid), lower: r2(bb5.lower), percentB: r2(bb5.percentB), widthPct: r2(bb5.widthPct) } : null,
      efficiencyRatio5m: r2(er5),
      atr5m: r2(atr5),
      atr15m: r2(atr15),
      patterns5m: patterns5,
      fibo5m: fibo5 ? { swingHigh: r2(fibo5.swingHigh), swingLow: r2(fibo5.swingLow), inGoldenPocket: fibo5.inGoldenPocket, direction: fibo5.direction } : null,
    },
    trendFollow: {
      available: true,
      dir: tfDir,
      verdict,
      tradeBias,
      netScore,
      bullishPct,
      bearishPct,
      regimeLabel,
      isChop,
      isSqueezeBreakout,
      indicatorChecklist: checklist,
      strategies5m: strat5?.ok ? {
        dir: strat5.dir,
        confidence: r1(strat5.confidence),
        agreement: r2(strat5.agreement),
        regime: strat5.regime,
        readyCount: strat5.readyCount,
        votesFor: strat5.votesFor,
        votesAgainst: strat5.votesAgainst,
        topDrivers: (strat5.topDrivers || []).slice(0, 5),
      } : null,
      strategies15m: strat15?.ok ? {
        dir: strat15.dir,
        confidence: r1(strat15.confidence),
        agreement: r2(strat15.agreement),
        regime: strat15.regime,
        readyCount: strat15.readyCount,
        votesFor: strat15.votesFor,
        votesAgainst: strat15.votesAgainst,
        topDrivers: (strat15.topDrivers || []).slice(0, 5),
        // Lab→live promotion: per-strategy fired directions on 15m
        // (same shape as moneteryStrategies.dirById15, core ids only).
        dirById: Object.fromEntries((strat15?.votes || []).filter((v) => v.dir !== 0).map((v) => [v.id, v.dir])),
      } : null,
      chainFlow,
      luxQuant,
    },
    luxQuant,
  };
}

/**
 * Direct Real-Time Option Signal Card Synthesizer from `trendFollow` + Live Option Chain.
 * Ensures accurate NIFTY & SENSEX CE/PE signals always populate from 5m/15m SuperTrend,
 * ADX, EMA Stack, SMC, and 25-Strategy Ensemble even when slow macro deep consensus is FLAT!
 */
export function synthesizeTrendOptionCards(symbol, desk, marketLab, liveSpot = null, opts = {}) {
  const allowNeutralWatch = opts?.allowNeutralWatch === true;
  const tf = marketLab?.trendFollow;
  const dir = tf?.dir || 0;
  if (!desk?.ok) return [];
  if (dir === 0 && !allowNeutralWatch) return [];
  const spot = Number(liveSpot) > 0 ? Number(liveSpot) : Number(desk.spot);
  if (!(spot > 0) || !Array.isArray(desk.rows) || desk.rows.length === 0) return [];

  let expiry = desk.expiry || nextWeeklyExpiryFor(symbol);
  let T = yearsToExpiry(`${expiry}T15:30:00+05:30`);
  if (!(T > 0) && desk.source !== 'nse' && desk.source !== 'bse') {
    expiry = nextWeeklyExpiryFor(symbol);
    T = yearsToExpiry(`${expiry}T15:30:00+05:30`);
  }
  if (!(T > 0)) return [];

  const netScore = Number(tf?.netScore) || 0;
  const rows = desk.rows;
  const lotSize = Number(desk.lotSize) > 0 ? Math.floor(Number(desk.lotSize)) : (LOT_SIZES[symbol] || 1);
  const step = STRIKE_STEPS[symbol] || 50;
  const atm = rows.reduce((best, r) => (Math.abs(r.strike - spot) < Math.abs(best.strike - spot) ? r : best), rows[0]);
  const byStrike = (k) => rows.find(r => Math.round(r.strike) === Math.round(k));

  const legs = dir !== 0
    ? [
        { row: atm, bias: 'ATM', legType: dir === 1 ? 'CE' : 'PE', legDir: dir },
        { row: byStrike(atm.strike - (dir === 1 ? 1 : -1) * step), bias: 'ITM', legType: dir === 1 ? 'CE' : 'PE', legDir: dir },
        { row: byStrike(atm.strike + (dir === 1 ? 1 : -1) * step), bias: 'OTM', legType: dir === 1 ? 'CE' : 'PE', legDir: dir },
      ]
    : (netScore >= 0
      ? [
          { row: atm, bias: 'ATM WATCH', legType: 'CE', legDir: 1 },
          { row: atm, bias: 'ATM WATCH', legType: 'PE', legDir: -1 },
        ]
      : [
          { row: atm, bias: 'ATM WATCH', legType: 'PE', legDir: -1 },
          { row: atm, bias: 'ATM WATCH', legType: 'CE', legDir: 1 },
        ]);

  const cands = [];
  for (const leg of legs) {
    if (!leg.row) continue;
    const rawLtp = leg.legType === 'CE' ? leg.row.callLTP : leg.row.putLTP;
    const ws = angelFeedEnabled()
      ? getAngelContractTick({ underlying: symbol, expiry, strike: leg.row.strike, optType: leg.legType }, 60_000)
      : null;
    const ltp = Number(ws?.ltp) > 0 ? Number(ws.ltp) : Number(rawLtp);
    if (!(ltp >= 2.0)) continue;
    cands.push({ row: leg.row, bias: leg.bias, strike: leg.row.strike, type: leg.legType, side: leg.legType === 'CE' ? 'LONG' : 'SHORT', legDir: leg.legDir, ltp, ws });
  }
  if (cands.length === 0) return [];

  const deskLiveChain = desk.source === 'nse' || desk.source === 'bse';
  const ageFromFetched = Number.isFinite(Number(desk.chainFetchedAt)) ? Math.max(0, Date.now() - Number(desk.chainFetchedAt)) : null;
  const chainAgeMs = deskLiveChain
    ? (Number.isFinite(Number(desk.chainAgeMs)) ? Math.max(0, Number(desk.chainAgeMs), ageFromFetched ?? 0) : ageFromFetched)
    : null;
  const deskFreshness = !deskLiveChain ? 'model' : chainAgeMs == null ? 'live-untimed' : chainAgeMs <= 45_000 ? 'live' : chainAgeMs <= 300_000 ? 'recent' : 'stale';
  const venue = desk.venue || (symbol === 'SENSEX' ? 'BSE' : 'NSE');
  const dte = daysToExpiry(expiry);
  const expLbl = expiryLabel(expiry);

  const absNet = Math.abs(netScore);
  const stratAgree = Number(tf?.strategies5m?.agreement ?? tf?.strategies15m?.agreement ?? 0.55);
  const atr5 = Number(marketLab?.indicators?.atr5m) > 0 ? Number(marketLab.indicators.atr5m) : spot * 0.0022;
  const stLine = Number(marketLab?.indicators?.superTrend5m?.line);

  return cands.map(({ row, bias, strike, type, side, legDir, ltp, ws }) => {
    const rawStDist = Number.isFinite(stLine) && stLine > 0 && ((legDir === 1 && stLine < spot) || (legDir === -1 && stLine > spot))
      ? Math.abs(spot - stLine)
      : atr5 * 1.4;
    const slSpotDist = Math.max(atr5 * 0.8, Math.min(atr5 * 2.4, rawStDist));
    const spotStopLoss = legDir === 1 ? spot - slSpotDist : spot + slSpotDist;
    const spotT1 = legDir === 1 ? spot + slSpotDist * 1.35 : spot - slSpotDist * 1.35;
    const spotT2 = legDir === 1 ? spot + slSpotDist * 2.25 : spot - slSpotDist * 2.25;

    const bothSt = marketLab?.indicators?.superTrend5m?.dir === legDir && marketLab?.indicators?.superTrend15m?.dir === legDir;
    const confScore = dir === 0
      ? Math.min(64, Math.round(42 + absNet * 0.5))
      : Math.min(95, Math.round(52 + absNet * 0.35 + (bothSt ? 8 : 0) + stratAgree * 12));

    const hasAngelOptionWs = !!(angelFeedEnabled() && ws && Number(ws.ltp) > 0);
    const liveChain = deskLiveChain || hasAngelOptionWs;
    const freshness = deskFreshness === 'live' ? 'live' : (hasAngelOptionWs ? 'live' : deskFreshness);
    const chainFresh = freshness === 'live';
    const scoreCap = dir === 0
      ? 68
      : (freshness === 'live' ? 100 : freshness === 'recent' ? 79 : MODEL_CHAIN_SCORE_CAP);
    const confluence = chainConfluence(desk, side);

    const ivPct = (type === 'CE' ? row.callIV : row.putIV) || desk.analytics?.atmIV || 13;
    const sigma = Math.min(IV_CAP, Math.max(IV_FLOOR, ivPct / 100));
    const g = bsGreeks(spot, strike, T, RISK_FREE, sigma, type);
    const entry = roundTick05(ltp);

    const bsAtSpot = bsPrice(spot, strike, T, RISK_FREE, sigma, type);
    const bsAtSl = bsPrice(spotStopLoss, strike, T, RISK_FREE, sigma, type);
    const bsAtT1 = bsPrice(spotT1, strike, T, RISK_FREE, sigma, type);
    const bsAtT2 = bsPrice(spotT2, strike, T, RISK_FREE, sigma, type);

    const dropSl = Math.max(entry * 0.14, bsAtSpot - bsAtSl);
    const gainT1 = Math.max(dropSl * 1.15, bsAtT1 - bsAtSpot);
    const gainT2 = Math.max(gainT1 * 1.35, bsAtT2 - bsAtSpot);

    let stopLoss = roundTick05(Math.max(entry * 0.45, entry - dropSl));
    if (stopLoss >= entry) stopLoss = roundTick05(Math.max(0.05, entry * 0.8));
    const target1 = roundTick05(entry + gainT1);
    const target = roundTick05(entry + gainT2);

    const risk = entry - stopLoss;
    const reward = target - entry;
    const rr = risk > 0 ? r2(reward / risk) : null;

    const kEff = type === 'CE' ? strike + entry : strike - entry;
    let pop = null;
    if (kEff > 0) {
      const d2 = (Math.log(spot / kEff) + (RISK_FREE - 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
      const p = type === 'CE' ? normCdf(d2) : 1 - normCdf(d2);
      pop = Math.round(Math.max(0, Math.min(1, p)) * 1000) / 10;
    }

    const rrScore = rr != null ? Math.max(0, Math.min(1, rr / 2.2)) * 100 : 0;
    const deltaFit = g.delta != null ? Math.max(0, 100 - (Math.abs(Math.abs(g.delta) - 0.5) / 0.5) * 100) : 50;
    // v21.54 [POP WEIGHT UP]: trend-confluence confidence was dominating the
    // model score (0.42) while POP-at-expiry carried only 0.18 — cheap OTM
    // lottery tickets could still print ELITE. POP now carries 0.26.
    const rawScore = 0.34 * confScore + 0.26 * (pop ?? 45) + 0.20 * rrScore + 0.20 * deltaFit + (confluence.score || 0);
    const aiScore = Math.max(30, Math.min(scoreCap, Math.round(rawScore)));
    const tier = dir === 0
      ? (aiScore >= 65 ? 'ACTION' : 'WATCH')
      : (aiScore >= 85 ? 'ELITE' : aiScore >= 80 ? 'STRONG' : aiScore >= 65 ? 'ACTION' : 'WATCH');
    const name = `${INDEX_NAMES[symbol] || symbol} ${expLbl || expiry} ${strike} ${type}`;
    const verdictTxt = tf?.verdict || (dir === 0 ? 'SIDEWAYS WATCH' : 'TREND');

    return {
      kind: 'option-signal',
      origin: dir === 0 ? 'angel-watch' : 'trend-follow',
      name,
      symbol,
      type,
      strike,
      direction: side,
      expiry,
      expiryLabel: expLbl,
      dte,
      entry,
      target,
      stopLoss,
      ltp: r2(ltp),
      delta: r2(g.delta),
      theta: r2(g.theta),
      iv: r1(ivPct),
      lotSize,
      perLotCost: Math.round(entry * lotSize),
      perLotRisk: Math.round(risk * lotSize),
      perLotReward: Math.round(reward * lotSize),
      rr,
      aiScore,
      tier,
      strongSignal: dir !== 0 && chainFresh && !confluence.opposed && (tier === 'ELITE' || tier === 'STRONG'),
      signalLabel: `${tier} ${type} (${verdictTxt})`,
      venue,
      liveChain,
      chainFresh,
      chainAgeMs: hasAngelOptionWs ? Math.max(0, Date.now() - Number(ws.receivedAt || Date.now())) : chainAgeMs,
      freshness,
      scoreCap: scoreCap < 100 ? scoreCap : null,
      tradingSymbol: ws?.tradingSymbol || null,
      angelToken: ws?.token || null,
      tickSource: hasAngelOptionWs ? 'angel-ws' : (deskLiveChain ? 'chain-rest' : 'model'),
      chainConfluence: {
        aligned: confluence.aligned,
        opposed: confluence.opposed,
        pts: confluence.pts,
        direction: confluence.direction,
        score: confluence.score,
        checks: confluence.checks,
        warnings: confluence.warnings,
      },
      chainContext: desk.analytics ? {
        spot: r2(spot),
        pcr: r2(desk.analytics.pcr),
        maxPain: desk.analytics.maxPain ?? null,
        atmIV: r1(desk.analytics.atmIV),
        ivPercentile: desk.analytics.ivPercentile ?? null,
        oiLean: r2(desk.analytics.flow?.oiLean),
        oiLeanRead: desk.analytics.flow?.oiLeanRead || null,
        gammaFlip: desk.analytics.gex?.gammaFlip ?? null,
        callWall: desk.analytics.gex?.callWall ?? null,
        putWall: desk.analytics.gex?.putWall ?? null,
      } : null,
      pop,
      breakeven: r1(type === 'CE' ? strike + entry : strike - entry),
      expectedMovePct: spot > 0 ? r1((Math.abs(spotT1 - spot) / spot) * 100) : null,
      strikeBias: bias,
      trendTag: legDir === 1 ? `▲ ${verdictTxt}` : `▼ ${verdictTxt}`,
      exitPlan: {
        t1: target1,
        t1Note: 'book 50% · SL → breakeven',
        t2: target,
        t2Note: 'trail remainder via SuperTrend',
        hardStop: stopLoss,
        timeExit: '15:10 IST (expiry-day 14:30)',
      },
      consensus: {
        side,
        confidence: confScore,
        grade: tier,
        agreement: r2(stratAgree),
      },
      tradeable: dir !== 0 && tier !== 'WATCH',
      basis: { target: 'supertrend-atr->bs-delta', stopLoss: 'supertrend-atr->bs-delta' },
      indexLevels: { spot: r2(spot), target1: r2(spotT1), stopLoss: r2(spotStopLoss) },
      source: hasAngelOptionWs && !deskLiveChain ? 'angel-ws' : desk.source,
      note: dir === 0
        ? `Live ATM ${type} Watch (${verdictTxt} · Net ${netScore >= 0 ? '+' : ''}${netScore}) — breakout + direction confirmation pending.`
        : `Real-time 5m/15m ${verdictTxt} (${marketLab?.triggerName || 'Setup'}) · SuperTrend SL ₹${r2(spotStopLoss)} -> Target ₹${r2(spotT2)}.`,
    };
  });
}

/**
 * Indian index option round-trip charges for BUY entry -> EXIT (NSE / BSE F&O).
 */
export function computeOptionCostEstimate({ venue = 'NSE', entry = 100, target = 120, lotSize = 75, perLotRisk = 1000, maxCostR = 0.30 }) {
  const e = Number(entry) || 0;
  const t = Number(target) || e;
  const qty = Math.max(1, Math.round(Number(lotSize) || 1));
  const buyVal = e * qty;
  const sellVal = ((e + t) / 2) * qty;
  const brokerage = 40;
  const stt = sellVal * 0.001;
  const exchRate = String(venue).toUpperCase() === 'BSE' ? 0.000325 : 0.0003503;
  const exchTxn = (buyVal + sellVal) * exchRate;
  const sebi = (buyVal + sellVal) * 0.000001;
  const stamp = buyVal * 0.00003;
  const gst = (brokerage + exchTxn + sebi) * 0.18;
  const estCostPerLotINR = r2(brokerage + stt + exchTxn + sebi + stamp + gst);
  const risk = Math.max(1, Number(perLotRisk) || 1);
  const costR = r2(estCostPerLotINR / risk);
  // Operator-tunable fee-aware gate (config maxEntryCostR; default 0.30R):
  // costR above the cap = round-trip charges eat too much of 1R risk.
  // Exactly 0 = gate OFF (costOk always true). Unset/invalid = default 0.30.
  const cap = Number(maxCostR) === 0 ? 0 : (Number.isFinite(Number(maxCostR)) && Number(maxCostR) > 0 ? Number(maxCostR) : 0.30);
  return {
    estCostPerLotINR,
    costR,
    maxCostR: cap,
    costOk: cap === 0 || costR <= cap,
    strictCostOk: costR < 0.20,
  };
}

/**
 * v21.54 [EXTENSION-RISK PENALTY]:
 * Trend-confluence scores were rewarding entries AFTER the move had already
 * stretched (RSI 17–30 + BB%B ≤ 0.2 + EXTREME_DISCOUNT on PE, mirrored on CE).
 * Those are chase entries: a small mean-reversion bounce hits the premium SL.
 * This pure helper measures how extended price is IN THE TRADE'S DIRECTION:
 *   • RSI5m beyond 68 (CE) / below 32 (PE), max 6 pts at 82/18
 *   • BB%B beyond 0.80 (CE) / below 0.20 (PE), max 6 pts at 1.0/0.0
 *   • Spot distance from VWAP beyond 1 ATR, max 5 pts at 3 ATR
 * Total capped at 15 pts. ≥ 9 pts = severe chase (strong-board gate blocks it).
 */
export function computeFnoExtensionRisk(marketLab, sideSign = 1) {
  const ind = marketLab?.indicators || {};
  const rsi = Number(ind.rsi5m);
  const bbB = Number(ind.bollinger5m?.percentB);
  const spot = Number(marketLab?.spot);
  const vwap = Number(marketLab?.vwap);
  const atr = Number(ind.atr5m);
  const dir = sideSign === -1 ? -1 : 1;
  let penalty = 0;
  const parts = [];
  let rsiPenalty = 0;
  let bbPenalty = 0;
  let vwapPenalty = 0;
  if (Number.isFinite(rsi)) {
    const ext = dir === 1 ? (rsi - 68) / 14 : (32 - rsi) / 14;
    if (ext > 0) {
      rsiPenalty = Math.min(6, ext * 6);
      penalty += rsiPenalty;
      parts.push(`RSI5m ${r2(rsi)} ${dir === 1 ? 'overbought' : 'oversold'} −${rsiPenalty.toFixed(1)}`);
    }
  }
  if (Number.isFinite(bbB)) {
    const ext = dir === 1 ? (bbB - 0.80) / 0.20 : (0.20 - bbB) / 0.20;
    if (ext > 0) {
      bbPenalty = Math.min(6, ext * 6);
      penalty += bbPenalty;
      parts.push(`BB%B ${r2(bbB)} stretched −${bbPenalty.toFixed(1)}`);
    }
  }
  let vwapDistAtr = null;
  if (spot > 0 && vwap > 0 && atr > 0) {
    vwapDistAtr = dir === 1 ? (spot - vwap) / atr : (vwap - spot) / atr;
    const ext = (vwapDistAtr - 1.0) / 2.0;
    if (ext > 0) {
      vwapPenalty = Math.min(5, ext * 5);
      penalty += vwapPenalty;
      parts.push(`VWAP dist ${vwapDistAtr.toFixed(2)} ATR −${vwapPenalty.toFixed(1)}`);
    }
  }
  const capped = Math.round(Math.min(15, penalty) * 10) / 10;
  return {
    penalty: capped,
    severe: capped >= 9,
    parts,
    rsi5m: Number.isFinite(rsi) ? rsi : null,
    percentB: Number.isFinite(bbB) ? bbB : null,
    vwapDistAtr: vwapDistAtr != null ? +vwapDistAtr.toFixed(2) : null,
  };
}

/**
 * Scores an option candidate against Real-Time Dual Trend Follow + 25-Strategy Ensemble
 * + SMC/ORB + Chain OI Confluence + AI Confirm + CostR reality.
 */
function spotAboveCpr(monPack, marketLab) {
  const cpr = monPack?.cpr;
  if (!cpr || cpr.top == null) return false;
  const spot = Number(marketLab?.spot);
  return Number.isFinite(spot) && spot > cpr.top;
}
function spotBelowCpr(monPack, marketLab) {
  const cpr = monPack?.cpr;
  if (!cpr || cpr.bottom == null) return false;
  const spot = Number(marketLab?.spot);
  return Number.isFinite(spot) && spot < cpr.bottom;
}

export function scoreFnoBoardCandidate(card, marketLab, opts = {}) {
  const sessionOpen = opts.sessionOpen ?? isNseMarketOpen();
  const istMin = opts.istMin ?? istMinutes();
  const sideSign = card?.type === 'PE' ? -1 : 1;
  const isExpiryDay = card?.dte === 0;
  const entryWindowOpen = sessionOpen && istMin >= 9 * 60 + 20 && istMin <= (isExpiryDay ? 14 * 60 + 15 : 15 * 60);

  const mlAvailable = !!marketLab?.available;
  const tf = marketLab?.trendFollow || null;
  const st5Dir = marketLab?.indicators?.superTrend5m?.dir ?? 0;
  const st15Dir = marketLab?.indicators?.superTrend15m?.dir ?? 0;

  const mlAligned = mlAvailable && (tf?.dir === sideSign || marketLab.dir === sideSign);
  const mlOpposed = mlAvailable && (tf?.dir === -sideSign || marketLab.dir === -sideSign);
  const dualTrendAligned = mlAvailable && st5Dir === sideSign && (st15Dir === 0 || st15Dir === sideSign);
  const nonChopRegime = !tf?.isChop;
  const orbAligned = mlAvailable && ((sideSign === 1 && marketLab.orb15?.state === 'BULL') || (sideSign === -1 && marketLab.orb15?.state === 'BEAR'));
  const trendAligned = mlAvailable && ((sideSign === 1 && marketLab.trendI === 'BULL') || (sideSign === -1 && marketLab.trendI === 'BEAR'));
  const smc5Aligned = mlAvailable && (marketLab.structure5m?.lastEvent?.dir === sideSign || marketLab.smc5m?.dir === sideSign);
  const stratAligned = Boolean(tf?.strategies5m?.dir === sideSign || tf?.strategies15m?.dir === sideSign);
  // Monetery pack: DI trend mask (daily+intraday) + entry+stop pack consensus
  const mon = marketLab?.moneteryStrategies || null;
  const diAligned = mlAvailable && ((sideSign === 1 && marketLab.trendDI === 'BULL') || (sideSign === -1 && marketLab.trendDI === 'BEAR'));
  const diOpposed = mlAvailable && ((sideSign === 1 && marketLab.trendDI === 'BEAR') || (sideSign === -1 && marketLab.trendDI === 'BULL'));
  const monAligned = Boolean(mon && (mon.dir5 === sideSign || mon.dir15 === sideSign));
  const monOpposed = Boolean(mon && ((mon.dir5 !== 0 && mon.dir5 === -sideSign) || (mon.dir15 !== 0 && mon.dir15 === -sideSign)));
  const monPack = marketLab?.moneteryPack || null;
  const cprAligned = Boolean(monPack?.cpr && ((sideSign === 1 && spotAboveCpr(monPack, marketLab)) || (sideSign === -1 && spotBelowCpr(monPack, marketLab))));

  // v21.56 [HTF 4H/1D FILTER]: counter-HTF option setups are penalised.
  // HARD block only when the NEARER horizon (4h) is clearly opposed —
  // a daily-only read (4h NEUTRAL, 1d BULL) must not veto a strong
  // 5m/15m counter-trend setup: options are intraday instruments and
  // the daily stack lags the live tape. Missing/neutral HTF data never
  // blocks (honest degrade, mirrors `strategyAligned || !mlAvailable`).
  const htf = marketLab?.htf?.available ? marketLab.htf : null;
  const htfDir = Number(htf?.dir) || 0;
  const htf4hDir = Number(htf?.parts?.['4h']?.dir) || 0;
  const htfAligned = !!htf && htfDir === sideSign;
  const htfOpposed = !!htf && htf4hDir === -sideSign;
  // Daily-only opposition (4h neutral, 1d against) = soft penalty only.
  const htfDailyOpposed = !!htf && !htfOpposed && htfDir === -sideSign;

  const cost = computeOptionCostEstimate({
    venue: card?.venue || (card?.symbol === 'SENSEX' ? 'BSE' : 'NSE'),
    entry: card?.entry,
    target: card?.target,
    lotSize: card?.lotSize,
    perLotRisk: card?.perLotRisk,
    maxCostR: opts.maxEntryCostR,
  });

  const baseScore = Number(card?.aiScore) || 50;
  const mlDeltaBase = (() => {
    let d = 0;
    if (mlAvailable) {
      if (mlAligned && dualTrendAligned && (orbAligned || trendAligned)) d = 6;
      else if (mlAligned && dualTrendAligned) d = 4;
      else if (mlAligned) d = 3;
      else if (mlOpposed) d = -10;
      else if (orbAligned || trendAligned || stratAligned) d = 1;
      if (tf?.isChop) d -= 6;
      if (diAligned) d += 3;
      else if (diOpposed) d -= 5;
      if (monAligned) d += 2;
      else if (monOpposed) d -= 3;
      if (cprAligned) d += 2;
      const ch = marketLab?.luxQuant?.channel;
      const ls = marketLab?.luxQuant?.structure;
      const sess = marketLab?.luxQuant?.session;
      const fk = marketLab?.luxQuant?.fakeout || ls?.fakeout;
      if (ch?.available) {
        if (mlAligned && (ch.r2Trend ?? 0) >= 0.40 && !ch.isStretched) d += 2;
        // v21.54: never skip stretch risk just because a squeeze fired — that
        // exemption is what let 09:33/10:05 late chase entries score ELITE.
        if (ch.isStretched && ((sideSign === 1 && (ch.zScore ?? 0) >= 1.9) || (sideSign === -1 && (ch.zScore ?? 0) <= -1.9))) {
          d -= 4;
        }
      }
      if (ls?.available) {
        const z = String(ls.dealingRange?.zone || '');
        if (sideSign === 1 && (z === 'DISCOUNT_OTE' || z === 'EXTREME_DISCOUNT') && (mlAligned || st5Dir === 1)) d += 2;
        else if (sideSign === -1 && (z === 'PREMIUM_OTE' || z === 'EXTREME_PREMIUM') && (mlAligned || st5Dir === -1)) d += 2;
        else if (sideSign === 1 && z === 'EXTREME_PREMIUM') d -= 3;
        else if (sideSign === -1 && z === 'EXTREME_DISCOUNT') d -= 3;
      }
      if (sess?.available) {
        if (sideSign === 1 && sess.ibState === 'IB_BULL_EXPANSION') d += 1;
        else if (sideSign === -1 && sess.ibState === 'IB_BEAR_EXPANSION') d += 1;
        else if ((sideSign === 1 && sess.ibState === 'IB_BEAR_EXPANSION') || (sideSign === -1 && sess.ibState === 'IB_BULL_EXPANSION')) d -= 2;
      }
      if (fk?.detected) {
        if ((sideSign === 1 && fk.kind === 'BULL_TRAP') || (sideSign === -1 && fk.kind === 'BEAR_TRAP')) d -= 4;
        else if ((sideSign === 1 && fk.kind === 'BEAR_TRAP') || (sideSign === -1 && fk.kind === 'BULL_TRAP')) d += 2;
      }
    }
    if (htfAligned) d += 3;
    else if (htfOpposed) d -= 6;
    else if (htfDailyOpposed) d -= 3;
    return d;
  })();
  const extension = computeFnoExtensionRisk(marketLab, sideSign);
  // LAB→LIVE PROMOTION (flag AI_LAB_PROMOTION): persisted live-ready
  // winners from the latest Bot Lab backtest tilt the rank ±3 when
  // their 15m signal aligns/opposes the card side. Soft only — never
  // a hard block. Off (default) → delta 0, zero behavior change.
  const promotion = promotionDelta({
    symbol: card?.symbol, timeframe: '15m', sideSign,
    // Monetery pack (lab) + core strategy ensemble — lab winners use
    // BOTH id namespaces (monetery_* and core ids like donchian /
    // supertrend), so promotion must see both. Core wins on a clash
    // (it is the lab-validated ensemble for the TF).
    dirById: {
      ...(marketLab?.moneteryStrategies?.dirById15 || {}),
      ...(marketLab?.trendFollow?.strategies15m?.dirById || {}),
    },
  });
  // v21.54 [POP WEIGHT]: POP now also tilts the board rank directly (±6 pts
  // around neutral 45). Synthesized aiScore already carries 26% POP weight;
  // this keeps externally confirmed cards honest too. Missing POP = neutral.
  const popVal = Number(card?.pop);
  const popDelta = Number.isFinite(popVal) ? Math.max(-6, Math.min(6, (popVal - 45) * 0.15)) : 0;
  const mlDelta = mlDeltaBase + popDelta - extension.penalty + promotion.delta;

  let fusedScore = Math.max(10, Math.min(98, Math.round(baseScore + mlDelta)));
  if (!card?.liveChain || !card?.chainFresh) {
    const cap = Number(card?.scoreCap) || MODEL_CHAIN_SCORE_CAP;
    fusedScore = Math.min(fusedScore, cap);
  }
  if (!cost.costOk) fusedScore = Math.min(fusedScore, 76);
  if (tf?.isChop) fusedScore = Math.min(fusedScore, 74);
  // Severe extension is priced by the penalty above (max -15 pts) — no
  // extra hard cap. The old 79 cap double-punished stretched tapes and
  // zeroed the whole board (live 2026-12-24: penalty 13.8, aiScore 89,
  // fused pinned at 79 ACTION for all 6 cards). A 79+ penalty already
  // keeps non-extreme setups below STRONG on its own.
  // Only a clear 4h counter-trend caps below STRONG; daily-only opposition
  // (4h neutral) is already priced by the -3 penalty above.
  if (htfOpposed) fusedScore = Math.min(fusedScore, 78);

  let tier = 'WATCH';
  if (fusedScore >= 85 && card?.liveChain && card?.chainFresh) tier = 'ELITE';
  else if (fusedScore >= 80 && card?.liveChain && card?.chainFresh) tier = 'STRONG';
  else if (fusedScore >= 65) tier = 'ACTION';

  const popNum = Number(card?.pop);
  // POP hard floor = lottery-ticket screen only (25). ATM strikes — the
  // only strikes this board generates — naturally sit at POP 29-40%, so a
  // 40 floor vetoed every ATM setup (live 2026-12-24: all cards 89/86/82
  // ELITE/STRONG with popOk=false). POP still tilts fusedScore ±6 around
  // 45, so low-POP cards rank lower without a blanket veto.
  const popOk = Number.isFinite(popNum) ? popNum >= 25 : true;

  const gates = {
    chainFresh: !!(card?.liveChain && card?.chainFresh),
    smcNotOpposed: !mlOpposed,
    smcAligned: mlAligned || orbAligned || trendAligned || smc5Aligned || dualTrendAligned,
    dualTrendAligned: mlAvailable ? (dualTrendAligned || (st5Dir === sideSign && !mlOpposed)) : true,
    nonChopRegime,
    strategyAligned: stratAligned || !mlAvailable,
    chainFlowOk: !card?.chainConfluence?.opposed,
    aiConfirmOk: !card?.aiConflict,
      costOk: cost.costOk,
      rrOk: (Number(card?.rr) || 0) >= 1.25,
      extensionOk: !extension.severe,
      popOk,
      htfNotOpposed: !htfOpposed,
      htfDailyOpposed,
      diAligned,
      moneteryAligned: monAligned,
      entryWindowOpen,
    };

  const strongBoardQualified = !!(
    tier === 'ELITE' || tier === 'STRONG'
  ) && !!(
    card?.tradeable &&
    gates.chainFresh &&
    gates.smcNotOpposed &&
    gates.smcAligned &&
    gates.dualTrendAligned &&
    gates.nonChopRegime &&
    gates.chainFlowOk &&
    gates.aiConfirmOk &&
    gates.costOk &&
    gates.rrOk &&
    gates.popOk &&
    gates.htfNotOpposed &&
    // Extension risk is soft for setups that already cleared the
    // 80+ STRONG/ELITE bar (penalty already priced into fusedScore).
    (tier === 'ELITE' || tier === 'STRONG' || gates.extensionOk)
  );
  // NOTE: diOpposed / monOpposed are SOFT penalties (-5 / -3 in mlDeltaBase)
  // only. A daily-stack DI veto would block every intraday counter-trend
  // setup (daily stack lags the live tape), and a 14-voter Monetery pack
  // with dir 0 on both TFs is abstention, not opposition — hard vetoes on
  // either zeroed the whole board (live 2026-12-24: Sensex 82/80 STRONG
  // blocked solely by "Monetery pack opposed").
  // Extension risk is likewise soft for setups that already cleared the
  // 80+ STRONG/ELITE bar (the -penalty is already priced into fusedScore
  // and the 79 cap only binds below STRONG). A hard extensionOk veto
  // zeroed every card in a stretched tape (live 2026-12-24: RSI 21,
  // VWAP 3.6 ATR away — all 6 cards capped at 79 ACTION).

  const marketLabReasons = [];
  if (tf?.verdict) marketLabReasons.push(`Trend: ${tf.verdict} (${tf.bullishPct}%B / ${tf.bearishPct}%S)`);
  if (diAligned) marketLabReasons.push(`DI trend ${marketLab.trendDI} aligned: +3pts`);
  else if (diOpposed) marketLabReasons.push(`DI trend ${marketLab.trendDI} against: -5pts`);
  if (monAligned) marketLabReasons.push(`Monetery pack aligned (5m ${marketLab.moneteryStrategies?.dir5 ?? 0} / 15m ${marketLab.moneteryStrategies?.dir15 ?? 0})`);
  else if (monOpposed) marketLabReasons.push(`Monetery pack opposed: -3pts`);
  if (cprAligned) marketLabReasons.push(`CPR break aligned (narrow ${monPack?.cpr?.narrow})`);
  if (htfOpposed) {
    const h4L = htf?.parts?.['4h']?.label || 'n/a';
    const d1L = htf?.parts?.['1d']?.label || 'n/a';
    marketLabReasons.push(`HTF ${htf.label} (4h ${h4L} / 1d ${d1L}) against ${sideSign === 1 ? 'CE' : 'PE'}: -6pts, Strong Board blocked`);
  } else if (htfDailyOpposed) {
    const h4L = htf?.parts?.['4h']?.label || 'n/a';
    const d1L = htf?.parts?.['1d']?.label || 'n/a';
    marketLabReasons.push(`HTF ${htf.label} (4h ${h4L} / 1d ${d1L}) daily-only against ${sideSign === 1 ? 'CE' : 'PE'}: -3pts (4h neutral — soft, not blocked)`);
  } else if (htfAligned) {
    const h4L = htf?.parts?.['4h']?.label || 'n/a';
    const d1L = htf?.parts?.['1d']?.label || 'n/a';
    marketLabReasons.push(`HTF ${htf.label} (4h ${h4L} / 1d ${d1L}) aligned: +3pts`);
  } else if (htf) {
    const h4L = htf?.parts?.['4h']?.label || 'n/a';
    const d1L = htf?.parts?.['1d']?.label || 'n/a';
    marketLabReasons.push(`HTF ${htf.label} (4h ${h4L} / 1d ${d1L})`);
  }
  if (mlOpposed) marketLabReasons.push(`CONFLICT vs ${marketLab.triggerName}`);
  else if (mlAligned && marketLab?.triggerName) marketLabReasons.push(`Trigger: ${marketLab.triggerName}`);
  if (tf?.strategies5m?.topDrivers?.length) {
    marketLabReasons.push(`Strategies: ${tf.strategies5m.topDrivers.slice(0, 2).map(d => d.name).join(' + ')}`);
  }
  if (marketLab?.luxQuant?.fakeout?.detected) {
    marketLabReasons.push(`Lux Trap: ${marketLab.luxQuant.fakeout.kind}`);
  } else if (marketLab?.luxQuant?.session?.ibState && marketLab.luxQuant.session.ibState !== 'FORMING') {
    marketLabReasons.push(`IB60: ${marketLab.luxQuant.session.ibState}`);
  }
  if (extension.penalty > 0) {
    marketLabReasons.push(`Extension risk −${extension.penalty}pts: ${extension.parts.join(', ')}`);
  }
  if (promotion.delta !== 0) {
    const hits = promotion.hits.map((h) => `${h.strategy} (${h.timeframe}) ${h.relation}`).join(', ');
    marketLabReasons.push(`Lab promotion ${promotion.delta > 0 ? '+' : ''}${promotion.delta}pts: ${hits} — backtest live-ready`);
  }
  marketLabReasons.push(`Est cost ₹${cost.estCostPerLotINR}/lot (${cost.costR}R)`);

  return {
    ...card,
    exchangeSegment: card?.symbol === 'SENSEX' ? 'BSE_FNO' : 'NSE_FNO',
    angelExchange: card?.symbol === 'SENSEX' ? 'BFO' : 'NFO',
    baseAiScore: card?.aiScore ?? null,
    fusedScore,
    tier,
    strongBoardQualified,
    marketLabAligned: mlAligned,
    marketLabOpposed: mlOpposed,
    dualTrendAligned,
    orbAligned,
    trendAligned,
    smcAligned: smc5Aligned,
    strategyAligned: stratAligned,
    marketLabTrigger: marketLab?.triggerName || null,
    trendVerdict: tf?.verdict || null,
    htfTrend: htf ? {
      available: true,
      dir: htfDir,
      label: htf.label || (htfDir === 1 ? 'BULL' : htfDir === -1 ? 'BEAR' : 'NEUTRAL'),
      parts: htf.parts || null,
      reason: htf.reason || null,
    } : { available: false, dir: 0, label: 'NO DATA', parts: null, reason: 'HTF 4h/1d data unavailable (filter neutral)' },
    htfAligned,
    htfOpposed,
    htfDailyOpposed,
    marketLabReasons,
    labPromotion: promotion.delta !== 0 ? promotion : undefined,
    costEstimate: cost,
    gates,
    extensionRisk: extension,
    popGate: { value: Number.isFinite(popNum) ? popNum : null, min: 25, ok: popOk },
    scoreMeaning: 'trend-confluence setup rank (not a calibrated win probability)',
    tierLabel: tier === 'ELITE' ? 'ELITE SETUP' : tier === 'STRONG' ? 'STRONG SETUP' : tier,
    liveEligibleNow: strongBoardQualified && entryWindowOpen,
    paperEligibleNow: !!(card?.tradeable && !card?.aiConflict && gates.costOk && entryWindowOpen),
  };
}

// Share tick-driven indicator work across SSE clients and cached board reads.
// Only raw anchors are retained; every read includes ALL intervening WS highs/lows.
const liveLabs = new Map();
export function liveIndexLabs(ticks) {
  const result = {};
  for (const sym of NSE_FNO_INDICES) {
    const tick = ticks?.[sym];
    const ctx = liveLabs.get(sym);
    if (!ctx || !tick || !(tick.ltp > 0) || Date.now() - ctx.at > 45_000 || Date.now() - tick.receivedAt > 5000) continue;
    try {
      if (ctx.seq !== tick.seq || !ctx.lab) {
        const b5 = getAngelStitchedBars(sym, 5, ctx.base5);
        const b15 = getAngelStitchedBars(sym, 15, ctx.base15);
        ctx.lab = computeMarketLabIndex(sym, b5, b15, tick.ltp, ctx.desk, ctx.htf || null, ctx.daily || null);
        ctx.seq = tick.seq;
      }
      if (ctx.lab.available) result[sym] = ctx.lab;
    } catch { /* Indicator failures must never interrupt price delivery. */ }
  }
  return result;
}

export function applyLiveAngelOverlay(payload) {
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
        marketLab: liveIndexLabs({ [sym]: t })[sym] ?? idx.marketLab,
        spot: t.ltp,
        spotChangePct: t.change ?? idx.spotChangePct,
        spotSource: t.source || 'angel-ws',
        spotTickAgeMs: Math.max(0, Date.now() - t.receivedAt),
      };
    } else {
      nextIndices[sym] = { ...idx, spotSource: idx.spotSource || 'chain-rest' };
    }
  }
  const enrichCard = (c) => {
    const ct = isWs ? getAngelContractTick({ underlying: c.symbol, expiry: c.expiry, strike: c.strike, optType: c.type, tradingSymbol: c.tradingSymbol }, 60_000) : null;
    let out = c;
    if (ct && ct.ltp > 0) {
      const livePx = roundTick05(ct.ltp);
      const oldEntry = Number(c.entry) || livePx;
      const changed = isWs && oldEntry > 0 && Math.abs(livePx - oldEntry) >= 0.05;
      const scale = changed ? (livePx / oldEntry) : 1;
      const nextEntry = changed ? livePx : oldEntry;
      const oldSl = Number(c.stopLoss);
      const nextSl = changed && oldSl > 0
        ? roundTick05(Math.max(0.05, Math.min(nextEntry - 0.5, oldSl * scale)))
        : oldSl;
      const nextRisk = Math.max(0.5, nextEntry - (nextSl || nextEntry * 0.8));
      const oldT1 = Number(c.exitPlan?.t1);
      const nextT1 = changed && oldT1 > oldEntry
        ? roundTick05(nextEntry + (oldT1 - oldEntry) * scale)
        : (c.exitPlan?.t1 ?? roundTick05(nextEntry + nextRisk));
      const oldT2 = Number(c.target);
      const nextT2 = changed && oldT2 > oldEntry
        ? roundTick05(nextEntry + (oldT2 - oldEntry) * scale)
        : (c.target ?? roundTick05(nextEntry + nextRisk * 2));
      const lotSize = Number(c.lotSize) || (c.symbol === 'SENSEX' ? 20 : 75);
      out = {
        ...c,
        ltp: ct.ltp,
        entry: nextEntry,
        stopLoss: nextSl,
        target: nextT2,
        perLotCost: changed ? Math.round(nextEntry * lotSize) : c.perLotCost,
        perLotRisk: changed ? Math.round(nextRisk * lotSize) : c.perLotRisk,
        perLotReward: changed ? Math.round(Math.max(0, nextT2 - nextEntry) * lotSize) : c.perLotReward,
        exitPlan: c.exitPlan ? { ...c.exitPlan, t1: nextT1, t2: nextT2, hardStop: nextSl } : c.exitPlan,
        liveChain: true,
        chainFresh: true,
        tickSource: ct.source || 'angel-ws',
        tickAgeMs: Math.max(0, Date.now() - ct.receivedAt),
        tradingSymbol: ct.tradingSymbol || c.tradingSymbol,
        token: ct.token || c.token || c.angelToken,
        angelToken: ct.token || c.angelToken || c.token,
        angelExchange: c.symbol === 'SENSEX' ? 'BFO' : 'NFO',
        gates: c.gates ? { ...c.gates, chainFresh: true } : c.gates,
      };
    } else {
      out = {
        ...c,
        tickSource: c.liveChain ? 'chain-rest' : 'model',
        angelExchange: c.symbol === 'SENSEX' ? 'BFO' : 'NFO',
      };
    }

    // Live Spot Invalidation Guard: never fire or advertise a stale STRONG CE/PE call
    // after live Angel WS/LTP index spot breaches Spot SL or flips across both ST(5m) & VWAP.
    const idxSnap = nextIndices[c.symbol] || null;
    const liveSpot = Number(idxSnap?.spot) || 0;
    const sideSign = c.type === 'PE' ? -1 : 1;
    const spotSl = Number(c.indexLevels?.stopLoss) || 0;
    const st5Line = Number(idxSnap?.marketLab?.indicators?.superTrend5m?.line) || 0;
    const vwapLine = Number(idxSnap?.marketLab?.vwap) || 0;
    const spotSlBroken = liveSpot > 0 && spotSl > 0
      && ((sideSign === 1 && liveSpot <= spotSl) || (sideSign === -1 && liveSpot >= spotSl));
    const bothOpposite = liveSpot > 0 && st5Line > 0 && vwapLine > 0 && (
      (sideSign === 1 && liveSpot < st5Line * 0.9997 && liveSpot < vwapLine * 0.9997)
      || (sideSign === -1 && liveSpot > st5Line * 1.0003 && liveSpot > vwapLine * 1.0003)
    );
    if (spotSlBroken || bothOpposite) {
      out = {
        ...out,
        tradeable: false,
        strongBoardQualified: false,
        liveEligibleNow: false,
        paperEligibleNow: false,
        spotInvalidated: true,
        spotInvalidationReason: spotSlBroken
          ? `Live ${c.symbol} spot ${liveSpot} crossed Spot SL ${spotSl}`
          : `Live ${c.symbol} spot ${liveSpot} flipped against ST(5m) & VWAP`,
      };
    }
    return out;
  };
  const trades = (payload.trades || []).map(enrichCard);
  const strongTrades = trades.filter(t => t.strongBoardQualified);
  return {
    ...payload,
    angelFeed,
    indices: nextIndices,
    trades,
    strongTrades,
    strongCount: strongTrades.length,
  };
}

let _boardCache = { at: 0, promise: null, data: null };
export function getCachedNseFnoBoard(maxAgeMs = 45_000) {
  if (_boardCache.data && (Date.now() - _boardCache.at) <= maxAgeMs) {
    return applyLiveAngelOverlay(_boardCache.data);
  }
  return null;
}
function _boardCacheTtl() {
  try {
    return (isNseOpen() || isNseMarketOpen()) && angelFeedEnabled() ? 5_000 : 10_000;
  } catch {
    return 10_000;
  }
}

function withBoardBudget(promise, ms, fallback = null) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout])
    .finally(() => { if (timer) clearTimeout(timer); });
}

export async function buildNseFnoBoard(deps, opts = {}) {
  const force = opts?.force === true;
  const now = Date.now();
  if (!force && _boardCache.data && now - _boardCache.at < _boardCacheTtl()) {
    return applyLiveAngelOverlay(_boardCache.data);
  }
  if (!force && _boardCache.promise) return _boardCache.promise;

  _boardCache.promise = (async () => {
    try {
      const useAngel = angelFeedEnabled();
      const marketOpenNow = isNseOpen() || isNseMarketOpen();
      const yahooBudgetMs = useAngel ? 3_000 : (marketOpenNow ? 5_000 : 3_000);
      const deskBudgetMs = marketOpenNow ? 4_500 : 3_000;
      const [optView, n5, s5, n15, s15, nH4, nD1, sH4, sD1, niftyDeskDirect, sensexDeskDirect] = await Promise.all([
        withBoardBudget(getOptionSignalsView(deps, NSE_FNO_INDICES), 3_500, null),
        withBoardBudget(fetchYahoo5mCandles('NIFTY'), yahooBudgetMs, null),
        withBoardBudget(fetchYahoo5mCandles('SENSEX'), yahooBudgetMs, null),
        withBoardBudget(fetchYahooIntradayCandles('NIFTY', 'INDIA'), yahooBudgetMs, null),
        withBoardBudget(fetchYahooIntradayCandles('SENSEX', 'INDIA'), yahooBudgetMs, null),
        withBoardBudget(fetchIndexHtfBars('NIFTY', '4h'), yahooBudgetMs, null),
        withBoardBudget(fetchIndexHtfBars('NIFTY', '1d'), yahooBudgetMs, null),
        withBoardBudget(fetchIndexHtfBars('SENSEX', '4h'), yahooBudgetMs, null),
        withBoardBudget(fetchIndexHtfBars('SENSEX', '1d'), yahooBudgetMs, null),
        withBoardBudget(getOptionsDesk('NIFTY'), deskBudgetMs, null),
        withBoardBudget(getOptionsDesk('SENSEX'), deskBudgetMs, null),
        useAngel ? withBoardBudget(warmupAngelIndexCandles(NSE_FNO_INDICES), 2_500, null) : Promise.resolve(null),
      ]);

      const deskMap = {
        NIFTY: optView?.desks?.NIFTY || niftyDeskDirect || null,
        SENSEX: optView?.desks?.SENSEX || sensexDeskDirect || null,
      };
      const nSpotTick = useAngel ? getAngelTick('NIFTY', 60_000) : null;
      const sSpotTick = useAngel ? getAngelTick('SENSEX', 60_000) : null;
      const n5Bars = useAngel ? getAngelStitchedBars('NIFTY', 5, n5) : n5;
      const n15Bars = useAngel ? getAngelStitchedBars('NIFTY', 15, n15) : n15;
      const s5Bars = useAngel ? getAngelStitchedBars('SENSEX', 5, s5) : s5;
      const s15Bars = useAngel ? getAngelStitchedBars('SENSEX', 15, s15) : s15;

      const nSpotLive = nSpotTick?.ltp ?? deskMap.NIFTY?.spot ?? n5Bars?.at(-1)?.close ?? null;
      const sSpotLive = sSpotTick?.ltp ?? deskMap.SENSEX?.spot ?? s5Bars?.at(-1)?.close ?? null;

      // Ensure deskMap always has an active contract grid whenever Angel One live spot is available,
      // even if NSE/BSE/Yahoo HTTP chain/quote requests are dark or offline.
      for (const sym of NSE_FNO_INDICES) {
        const sp = sym === 'NIFTY' ? nSpotLive : sSpotLive;
        if (!deskMap[sym]?.ok && Number(sp) > 0) {
          const exp = nextWeeklyExpiryFor(sym);
          const synthChain = buildSyntheticChain(sym, Number(sp), 0.13, exp, 15, 'angel-ws-chain');
          if (synthChain) {
            deskMap[sym] = {
              ok: true,
              symbol: sym,
              spot: Number(sp),
              expiry: exp,
              lotSize: LOT_SIZES[sym] || 75,
              venue: sym === 'SENSEX' ? 'BSE' : 'NSE',
              source: 'angel-ws-chain',
              liveChain: false,
              chainFresh: false,
              rows: synthChain.rows,
              analytics: null,
            };
          }
        }
      }

      // Subscribe active weekly contracts to Angel One WS 2.0 BEFORE card synthesis
      // so live WS option LTPs are immediately available to Strong Trade Board cards.
      if (useAngel) {
        await withBoardBudget((async () => {
          const toWatchPre = [];
          for (const sym of NSE_FNO_INDICES) {
            const d = deskMap[sym];
            const exp = d?.expiry || nextWeeklyExpiryFor(sym);
            const sp = sym === 'NIFTY' ? nSpotLive : sSpotLive;
            if (exp && Number(sp) > 0) {
              const list = await getAngelWeeklyOptionContracts(sym, exp, Number(sp), 10).catch(() => []);
              toWatchPre.push(...list);
            }
          }
          if (toWatchPre.length > 0) watchAngelOptionContracts(toWatchPre);
        })(), 2_000, null);
      }

      const htfMap = {
        NIFTY: computeIndexHtfTrend(nH4 || [], nD1 || []),
        SENSEX: computeIndexHtfTrend(sH4 || [], sD1 || []),
      };
      const marketLabMap = {
        NIFTY: computeMarketLabIndex('NIFTY', n5Bars, n15Bars, nSpotLive, deskMap.NIFTY, htfMap.NIFTY, nD1 || null),
        SENSEX: computeMarketLabIndex('SENSEX', s5Bars, s15Bars, sSpotLive, deskMap.SENSEX, htfMap.SENSEX, sD1 || null),
      };

      const sessionOpen = isNseOpen() || isNseMarketOpen();
      const istMin = istMinutes();
      const today = istDayKey();

      // Merge macro deep consensus cards + live real-time 5m/15m Trend-Follow synthesized cards
      // (+ live ATM Watch cards when chop/neutral so Strong Trade Board never goes blank while Angel ticks live).
      const baseCards = Array.isArray(optView?.cards) ? optView.cards : [];
      const synthCards = [];
      for (const sym of NSE_FNO_INDICES) {
        const d = deskMap[sym];
        const ml = marketLabMap[sym];
        const sp = sym === 'NIFTY' ? nSpotLive : sSpotLive;
        const tfDir = ml?.trendFollow?.dir || 0;
        // ALWAYS synthesize the live 5m/15m trend cards and let the
        // byContractKey dedupe below keep the higher aiScore per contract.
        // The old `hasAligned` gate skipped synthesis whenever the slow
        // macro consensus had ANY card of the same side — even a weak
        // aiScore-61 consensus card suppressed the live aiScore-90 trend
        // card (live 2026-12-24: every NIFTY PE card stayed WATCH 61).
        if (tfDir !== 0) {
          synthCards.push(...synthesizeTrendOptionCards(sym, d, ml, sp));
        } else if (d?.ok && Number(sp) > 0 && !baseCards.some(c => c.symbol === sym)) {
          synthCards.push(...synthesizeTrendOptionCards(sym, d, ml, sp, { allowNeutralWatch: true }));
        }
      }

      // Optional FreeLLMAPI confirm on newly synthesized directional cards
      const dirSynthCards = synthCards.filter(c => c.origin !== 'angel-watch');
      if (dirSynthCards.length > 0) {
        try {
          const llmMod = await import('./optionsAiConfirm.js');
          await llmMod.confirmOptionCards(dirSynthCards);
        } catch { /* non-fatal if FreeLLMAPI offline */ }
      }

      const byContractKey = new Map();
      for (const c of [...baseCards, ...synthCards]) {
        const key = `${c.symbol}|${c.expiry}|${Math.round(c.strike)}|${c.type}`;
        const prev = byContractKey.get(key);
        if (!prev || (c.aiScore || 0) > (prev.aiScore || 0)) {
          byContractKey.set(key, c);
        }
      }
      const rawCards = [...byContractKey.values()];

      // Ensure any extra resolved contract in rawCards carries its Angel token/tradingSymbol & is WS-subscribed
      if (useAngel && rawCards.length > 0) {
        await withBoardBudget((async () => {
          const extraWatch = [];
          let missingRecentTick = false;
          for (const c of rawCards) {
            const resolved = await resolveAngelOptionContract({
              underlying: c.symbol, expiry: c.expiry, strike: c.strike, optType: c.type, tradingSymbol: c.tradingSymbol || null,
            }).catch(() => null);
            if (resolved) {
              if (!c.tradingSymbol && resolved.tradingSymbol) c.tradingSymbol = resolved.tradingSymbol;
              if (!c.token && resolved.token) c.token = resolved.token;
              if (!c.angelToken && resolved.token) c.angelToken = resolved.token;
              extraWatch.push(resolved);
            }
            const t = getAngelContractTick({ underlying: c.symbol, expiry: c.expiry, strike: c.strike, optType: c.type, tradingSymbol: c.tradingSymbol }, 4_000);
            if (!t || !(t.ltp > 0)) missingRecentTick = true;
          }
          if (extraWatch.length > 0) watchAngelOptionContracts(extraWatch);
          if (missingRecentTick && typeof refreshAngelOptionTicksIfIdle === 'function') {
            await refreshAngelOptionTicksIfIdle(extraWatch.length ? extraWatch : null, 4_000, extraWatch).catch(() => 0);
          }
        })(), 3_500, null);
      }

  const scored = rawCards.map(c =>
    scoreFnoBoardCandidate(c, marketLabMap[c.symbol], { sessionOpen, istMin, maxEntryCostR: opts.maxEntryCostR }),
  );

      scored.sort((a, b) => {
        if (b.strongBoardQualified !== a.strongBoardQualified) {
          return Number(b.strongBoardQualified) - Number(a.strongBoardQualified);
        }
        if (Boolean(b.marketLabAligned) !== Boolean(a.marketLabAligned)) {
          return Number(Boolean(b.marketLabAligned)) - Number(Boolean(a.marketLabAligned));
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

      liveLabs.clear();
      if (useAngel && sessionOpen) {
        const at = Date.now();
        liveLabs.set('NIFTY', { at, base5: n5, base15: n15, desk: deskMap.NIFTY, htf: htfMap.NIFTY, daily: nD1 || null });
        liveLabs.set('SENSEX', { at, base5: s5, base15: s15, desk: deskMap.SENSEX, htf: htfMap.SENSEX, daily: sD1 || null });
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
  liveLabs.clear();
  _boardCache = { at: 0, promise: null, data: null };
  _indexHtfCache.clear();
  indexHistory.clear();
}

// Display only. Do not use an option premium or scale a historical index to a new quote.
const indexHistory = new Map();
export async function indexSpotChart(symbol, tf) {
  if (!NSE_FNO_INDICES.includes(symbol) || !['1m', '5m', '15m', '1h', '4h', '1d'].includes(tf)) {
    return { ok: false, error: 'Unsupported index or interval' };
  }
  const key = `${symbol}:${tf}`;
  const cached = indexHistory.get(key);
  const ttl = tf === '1m' ? 15_000 : tf === '1h' ? 60_000 : (tf === '4h' || tf === '1d') ? 300_000 : 15_000;
  const fresh = cached && Date.now() - cached.at < (cached.rows?.length ? ttl : Math.min(ttl, 30_000));
  let rows = cached?.rows || null;
  let fetchedAt = cached?.at || 0;
  if (!fresh) {
    let next = null;
    if (tf === '1m') next = await fetchYahooCandles(symbol, '1d', '1m');
    else if (tf === '5m') next = await fetchYahoo5mCandles(symbol);
    else if (tf === '15m') next = await fetchYahooIntradayCandles(symbol, 'INDIA');
    else if (tf === '4h') {
      // Yahoo has no clean session-aligned 4h for NSE indices: resample 1h locally.
      const h1 = await fetchYahooCandles(symbol, '3mo', '1h');
      next = Array.isArray(h1) && h1.length ? resampleSessionAlignedBars(h1, 240) : null;
    } else next = await fetchYahooCandles(symbol, tf === '1d' ? '1y' : '1mo', tf);
    fetchedAt = Date.now();
    rows = Array.isArray(next) && next.length ? next : null;
    indexHistory.set(key, { at: fetchedAt, rows });
  }
  // Angel One 1m live bars also back 1m/5m/15m chart; 1m works from the
  // warmed 1m map even before Yahoo's first intraday page fills up.
  if (angelFeedEnabled() && (tf === '1m' || tf === '5m' || tf === '15m')) {
    rows = getAngelStitchedBars(symbol, parseInt(tf, 10), rows || []);
  }
  const candles = canonicalIndexBars(rows, { label: key, minBars: tf === '1m' ? 15 : 20 });
  if (!candles) return { ok: false, error: 'Index history unavailable' };
  return { ok: true, symbol, tf, fetchedAt, candles: candles.slice(-96) };
}
