// ============================================================
// server/ai/cryptoTrendEngine.js — REAL-TIME CRYPTO TREND-FOLLOW ENGINE
// ------------------------------------------------------------
// Computes a 10-check institutional Bullish vs Bearish indicator
// checklist, Kaufman Efficiency Ratio anti-chop filter, TTM/Bollinger
// squeeze breakout read, dual-TF SuperTrend tracking, and benchmark
// Crypto Pulse summary across CoinDCX Futures, Metals & Equity SIM.
//
// Pure & synchronous given candles — zero network calls or blocking.
// ============================================================
import { ensureAscending } from './lib/candles.js';
import {
  adx,
  atr,
  bollinger,
  efficiencyRatio,
  ema,
  macd,
  rsi,
  supertrend,
  supertrendDirections,
  ttmSqueeze,
  vwap,
} from './lib/indicators.js';
import { smcVote, swingStructure } from './lib/smc.js';
import { readPerpPositioning } from './perpIntel.js';
import { buildLuxQuantBundle } from './luxalgoQuant.js';
// v21.53.0 [ROOM-TO-EXTREME]: late-into-supply timing guard (OP #455).
import { evaluateWaveRoom, describeWaveRoom } from './waveRoom.js';

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const rPx = (v) => {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  if (a === 0) return 0;
  if (a >= 1000) return Math.round(v * 100) / 100;
  if (a >= 1) return Math.round(v * 1000) / 1000;
  if (a >= 0.01) return Math.round(v * 100000) / 100000;
  return Number(v.toPrecision(5));
};

function resampleOhlcBars(bars, factor = 3) {
  if (!Array.isArray(bars) || bars.length < factor * 6) return [];
  const out = [];
  for (let i = 0; i + factor <= bars.length; i += factor) {
    const chunk = bars.slice(i, i + factor);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    let hi = -Infinity;
    let lo = Infinity;
    let vol = 0;
    for (const c of chunk) {
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
      vol += Number(c.volume) || 0;
    }
    out.push({
      time: last.time ?? first.time,
      open: first.open,
      high: hi,
      low: lo,
      close: last.close,
      volume: vol,
    });
  }
  return out;
}

function detectFreshStFlip(bars, stNow) {
  if (!stNow || !Array.isArray(bars) || bars.length < 15) return false;
  const prev = supertrend(bars.slice(0, -2), 10, 3);
  return Boolean(prev && prev.direction !== stNow.direction);
}

/**
 * Count how many consecutive recent bars have closed in the current SuperTrend
 * direction (capped at maxLookback bars) so fresh breakouts (#1–#5) can be
 * distinguished from aged late waves (#14+).
 */
function countBarsInStDirection(bars, stDirNow, maxLookback = 24) {
  if (!stDirNow || !Array.isArray(bars) || bars.length < 16) return 0;
  const dirs = supertrendDirections(bars, 10, 3);
  if (!dirs) return 0;
  let count = 1;
  const limit = Math.min(maxLookback, bars.length - 14);
  for (let offset = 1; offset < limit; offset++) {
    if (dirs[bars.length - 1 - offset] === stDirNow) count++;
    else break;
  }
  return count;
}

/**
 * Institutional entry-timing & anti-late-entry classifier.
 * Answers "Bullish / Bearish me kab entry lena hai?" cleanly for BOTH
 * human operators and Auto Live / Paper execution engines so late/post-peak
 * chase entries (where reversal hits SL immediately) are hard-blocked.
 */
function evaluateCryptoEntryTiming({
  bars = [],
  spot = 0,
  tfDir = 0,
  isChop = false,
  counterAnchor = false,
  isSqueezeBreakout = false,
  stCtx = null,
  stTrigFlip = false,
  barsInDirection = 0,
  e9 = null,
  e21 = null,
  vwLine = null,
  atrTrig = null,
  rsiTrig = null,
  macdTrig = null,
} = {}) {
  const n = bars.length;
  const lastBar = n > 0 ? bars[n - 1] : null;
  const prevBar = n > 1 ? bars[n - 2] : null;
  const distEma21Atr = atrTrig > 0 && e21 != null ? r2((spot - e21) / atrTrig) : null;
  const distVwapAtr = atrTrig > 0 && vwLine != null ? r2((spot - vwLine) / atrTrig) : null;
  const distEma9Atr = atrTrig > 0 && e9 != null ? r2((spot - e9) / atrTrig) : null;

  const zoneCands = [e9, e21, vwLine].filter(v => Number.isFinite(v) && v > 0);
  const idealZoneLow = zoneCands.length ? rPx(Math.min(...zoneCands)) : null;
  const idealZoneHigh = zoneCands.length ? rPx(Math.max(...zoneCands)) : null;

  if (isChop) {
    return {
      action: 'NO_TRADE',
      badge: '⚠ CHOP / WAIT',
      headline: 'Sideways Chop — Breakout Ka Wait Karein',
      ruleText: 'ADX/ER kam hai (range-bound). Auto Live & Paper paused — clean SuperTrend breakout + EMA alignment ka wait karein.',
      allowAutoEntry: false,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: ['Sideways chop (low ER / ADX)'],
    };
  }
  if (tfDir === 0) {
    return {
      action: 'NO_TRADE',
      badge: '⏸ NEUTRAL / WAIT',
      headline: 'Mixed Signals — Clear Trend Confirm Pending',
      ruleText: 'Indicators split hain. Bullish/Bearish consensus (≥18 net score + SuperTrend align) ke baad hi entry lein.',
      allowAutoEntry: false,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: ['Mixed neutral trend balance'],
    };
  }
  if (counterAnchor) {
    return {
      action: 'WAIT_ANCHOR',
      badge: '⏳ WAIT ANCHOR ALIGN',
      headline: `Counter-Anchor Bounce — Anchor SuperTrend Abhi ${tfDir > 0 ? 'BEARISH' : 'BULLISH'} Hai`,
      ruleText: `5m par ${tfDir > 0 ? 'bullish' : 'bearish'} flick hai par 15m/Anchor SuperTrend abhi opposite hai — reversal trap se bachne ke liye anchor alignment ka wait karein.`,
      allowAutoEntry: false,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: ['Anchor SuperTrend still opposite'],
    };
  }

  const recent20 = bars.slice(-Math.min(n, 20));
  const upBars20 = recent20.filter(c => c.close > c.open).length;
  const downBars20 = recent20.filter(c => c.close < c.open).length;
  const avgVol = recent20.length ? recent20.reduce((s, c) => s + (Number(c.volume) || 0), 0) / recent20.length : 0;
  const volFlat = recent20.every(c => Math.abs((Number(c.volume) || 0) - avgVol) <= 1e-6);
  const stepUniform = recent20.length >= 6 && recent20.slice(-6).every((c, idx, arr) => idx === 0 || Math.abs((c.close - c.open) - (arr[0].close - arr[0].open)) <= Math.max(1e-6, Math.abs(arr[0].close - arr[0].open) * 0.25));
  const isSyntheticRamp = (upBars20 >= 18 || downBars20 >= 18) && (volFlat || stepUniform);

  const lastRange = lastBar ? Math.max(1e-9, lastBar.high - lastBar.low) : 0;
  const upperWickPct = lastBar && lastRange > 0 ? (lastBar.high - Math.max(lastBar.open, lastBar.close)) / lastRange : 0;
  const lowerWickPct = lastBar && lastRange > 0 ? (Math.min(lastBar.open, lastBar.close) - lastBar.low) / lastRange : 0;

  const roc3 = n >= 4 && bars[n - 4].close > 0 ? ((spot - bars[n - 4].close) / bars[n - 4].close) * 100 : 0;
  const roc6 = n >= 7 && bars[n - 7].close > 0 ? ((spot - bars[n - 7].close) / bars[n - 7].close) * 100 : 0;
  const atrPctEst = atrTrig > 0 && spot > 0 ? (atrTrig / spot) * 100 : 0.35;
  // v21.53.0 [ROOM-TO-EXTREME]: structure room, not EMA distance. A shallow
  // pullback at the top of a long run keeps distEma21 small and barsInDirection
  // fresh, so the old timing read said PULLBACK_READY right under resistance.
  const waveRoom = tfDir !== 0
    ? evaluateWaveRoom({ bars, side: tfDir === 1 ? 'LONG' : 'SHORT', atr: atrTrig, spot })
    : { available: false, lateIntoSupply: false };
  const lateIntoSupply = Boolean(waveRoom?.lateIntoSupply);

  const macdHist = macdTrig?.hist ?? null;
  const macdSlope = macdTrig?.histSlope ?? 0;

  const freshFlip = Boolean(stTrigFlip || (barsInDirection >= 1 && barsInDirection <= 4));
  const prior4 = bars.slice(-Math.min(n, 5), -1);
  const recentPullbackTouch = tfDir === 1
    ? Boolean(e21 != null && prior4.some(c => c.low <= Math.max(e21, e9 ?? e21) * 1.0018))
    : Boolean(e21 != null && prior4.some(c => c.high >= Math.min(e21, e9 ?? e21) * 0.9982));

  const exhaustionReasons = [];
  let waitPullbackReason = null;

  if (tfDir === 1 && !isSyntheticRamp) {
    if (freshFlip) {
      if ((rsiTrig != null && rsiTrig >= 76 && macdSlope < 0) || (distEma21Atr != null && distEma21Atr >= 2.8 && (lastBar?.close < lastBar?.open || upperWickPct >= 0.42))) {
        exhaustionReasons.push('Breakout climax candle fading immediately — reversal risk');
      }
    } else {
      if (rsiTrig != null && rsiTrig >= 72) {
        exhaustionReasons.push(`RSI ${r1(rsiTrig)} overbought climax (≥72)`);
      }
      if (distEma21Atr != null && distEma21Atr >= 2.05) {
        exhaustionReasons.push(`Price EMA21 se +${distEma21Atr}×ATR door (parabolic stretch)`);
      } else if (distVwapAtr != null && distVwapAtr >= 2.35 && (distEma21Atr == null || distEma21Atr >= 1.45) && barsInDirection >= 8) {
        exhaustionReasons.push(`Price VWAP (+${distVwapAtr}×ATR) aur EMA21 (+${distEma21Atr}×ATR) dono se door (Bar #${barsInDirection})`);
      }
      if (barsInDirection >= 14 && !recentPullbackTouch && (distEma21Atr == null || distEma21Atr >= 1.55)) {
        exhaustionReasons.push(`Aged bullish wave (Bar #${barsInDirection} bina pullback) — late entry reversal risk`);
      }
      if (distEma21Atr != null && distEma21Atr >= 1.45 && (macdSlope < 0 || (lastBar && lastBar.close < lastBar.open && upperWickPct >= 0.35))) {
        exhaustionReasons.push('Momentum decelerating after rally — mean-reversion reversal risk');
      }
      if (roc6 >= Math.max(0.9, atrPctEst * 2.8) && (rsiTrig == null || rsiTrig >= 65) && (lastBar?.close <= lastBar?.open || upperWickPct >= 0.38)) {
        exhaustionReasons.push(`6-bar spike +${r2(roc6)}% fading at top wick`);
      }
      if (!exhaustionReasons.length && ((distEma21Atr != null && distEma21Atr >= 1.35) || (distVwapAtr != null && distVwapAtr >= 1.65 && (distEma21Atr == null || distEma21Atr >= 1.1)) || (rsiTrig != null && rsiTrig >= 68))) {
        waitPullbackReason = `Trend BULLISH hai par price +${distEma21Atr ?? distVwapAtr}×ATR extended hai — EMA9/21 (${idealZoneLow ?? '—'}–${idealZoneHigh ?? '—'}) pullback par entry lo`;
      }
    }
  } else if (tfDir === -1 && !isSyntheticRamp) {
    if (freshFlip) {
      if ((rsiTrig != null && rsiTrig <= 24 && macdSlope > 0) || (distEma21Atr != null && distEma21Atr <= -2.8 && (lastBar?.close > lastBar?.open || lowerWickPct >= 0.42))) {
        exhaustionReasons.push('Breakdown climax candle bouncing immediately — short-squeeze risk');
      }
    } else {
      if (rsiTrig != null && rsiTrig <= 28) {
        exhaustionReasons.push(`RSI ${r1(rsiTrig)} oversold climax (≤28)`);
      }
      if (distEma21Atr != null && distEma21Atr <= -2.05) {
        exhaustionReasons.push(`Price EMA21 se ${distEma21Atr}×ATR neeche (oversold dump stretch)`);
      } else if (distVwapAtr != null && distVwapAtr <= -2.35 && (distEma21Atr == null || distEma21Atr <= -1.45) && barsInDirection >= 8) {
        exhaustionReasons.push(`Price VWAP (${distVwapAtr}×ATR) aur EMA21 (${distEma21Atr}×ATR) dono se door (Bar #${barsInDirection})`);
      }
      if (barsInDirection >= 14 && !recentPullbackTouch && (distEma21Atr == null || distEma21Atr <= -1.55)) {
        exhaustionReasons.push(`Aged bearish wave (Bar #${barsInDirection} bina bounce retest) — short-squeeze bounce risk`);
      }
      if (distEma21Atr != null && distEma21Atr <= -1.45 && (macdSlope > 0 || (lastBar && lastBar.close > lastBar.open && lowerWickPct >= 0.35))) {
        exhaustionReasons.push('Selling momentum decelerating — dead-cat bounce risk');
      }
      if (roc6 <= -Math.max(0.9, atrPctEst * 2.8) && (rsiTrig == null || rsiTrig <= 35) && (lastBar?.close >= lastBar?.open || lowerWickPct >= 0.38)) {
        exhaustionReasons.push(`6-bar dump ${r2(roc6)}% stalling with lower wick`);
      }
      if (!exhaustionReasons.length && ((distEma21Atr != null && distEma21Atr <= -1.35) || (distVwapAtr != null && distVwapAtr <= -1.65 && (distEma21Atr == null || distEma21Atr <= -1.1)) || (rsiTrig != null && rsiTrig <= 32))) {
        waitPullbackReason = `Trend BEARISH hai par price ${distEma21Atr ?? distVwapAtr}×ATR neeche ja chuka hai — EMA9/21 (${idealZoneLow ?? '—'}–${idealZoneHigh ?? '—'}) bounce/retest par short lo`;
      }
    }
  }

  if (lateIntoSupply) {
    exhaustionReasons.push(describeWaveRoom(waveRoom) || 'late into prior range extreme — wait breakout or pullback');
  }

  if (exhaustionReasons.length > 0) {
    return {
      action: 'LATE_EXHAUSTED',
      badge: '🛑 LATE / EXHAUSTED',
      headline: `Trend Already Ran — Reversal Risk (DO NOT CHASE ${tfDir > 0 ? 'LONG' : 'SHORT'})`,
      ruleText: `${exhaustionReasons[0]}. Late entry par turant pullback reversal SL hit karta hai — Auto Live & Paper BLOCKED jab tak fresh pullback (${idealZoneLow ?? '—'}–${idealZoneHigh ?? '—'}) na aaye.`,
      allowAutoEntry: false,
      isLateOrExhausted: true,
      lateIntoSupply,
      waveRoom,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons,
    };
  }

  if (waitPullbackReason) {
    return {
      action: 'WAIT_PULLBACK',
      badge: '⏳ WAIT PULLBACK',
      headline: `Extended — ${tfDir > 0 ? 'Dip' : 'Bounce'} Retest Par Entry Lo`,
      ruleText: waitPullbackReason,
      allowAutoEntry: false,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: [waitPullbackReason],
    };
  }

  // Check if recent 3 closed bars dipped/bounced to EMA9/21/VWAP and reclaimed cleanly
  const prior3 = bars.slice(-4, -1);
  const pullbackReclaimNow = tfDir === 1
    ? Boolean(e21 != null && prior3.some(c => c.low <= Math.max(e21, e9 ?? e21) * 1.0015) && spot >= (e9 ?? e21) && (lastBar == null || lastBar.close >= lastBar.open || spot > prevBar?.close))
    : Boolean(e21 != null && prior3.some(c => c.high >= Math.min(e21, e9 ?? e21) * 0.9985) && spot <= (e9 ?? e21) && (lastBar == null || lastBar.close <= lastBar.open || spot < prevBar?.close));

  const alignedAnchor = stCtx == null || stCtx.direction === tfDir;
  const sqNote = isSqueezeBreakout ? ' + TTM Squeeze Breakout' : '';

  if (pullbackReclaimNow && !freshFlip) {
    return {
      action: 'PULLBACK_READY',
      badge: `🎯 ENTER NOW · ${tfDir > 0 ? 'DIP RECLAIM' : 'BOUNCE REJECT'}`,
      headline: `${tfDir > 0 ? 'Bullish Pullback Reclaim' : 'Bearish Retest Rejection'} Ready`,
      ruleText: `EMA9/21/VWAP retest (${idealZoneLow ?? '—'}–${idealZoneHigh ?? '—'}) ke baad ${tfDir > 0 ? 'bullish reclaim' : 'bearish reject'} confirm${sqNote} — Auto Live & Paper ke liye optimal high-RR entry.`,
      allowAutoEntry: true,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: [],
    };
  }

  if (freshFlip || (alignedAnchor && (distEma9Atr == null || Math.abs(distEma9Atr) <= 1.2) && (macdHist == null || (tfDir > 0 ? macdHist >= 0 : macdHist <= 0)) && (tfDir > 0 ? roc3 >= 0 : roc3 <= 0))) {
    return {
      action: 'ENTER_NOW',
      badge: `⚡ ENTER NOW · ${freshFlip ? `FRESH BAR #${Math.max(1, barsInDirection)}` : 'TREND IN-ZONE'}`,
      headline: `${tfDir > 0 ? 'Fresh Bullish Entry' : 'Fresh Bearish Entry'}${sqNote}`,
      ruleText: `${freshFlip ? `SuperTrend abhi turn hua (Bar #${Math.max(1, barsInDirection)})` : 'Price EMA9/21/VWAP sweet-spot me hai'} aur RSI/MACD fresh hai — Auto Live & Paper entry ke liye safe window.`,
      allowAutoEntry: true,
      isLateOrExhausted: false,
      barsInDirection,
      distEma21Atr,
      distVwapAtr,
      idealZoneLow,
      idealZoneHigh,
      exhaustionReasons: [],
    };
  }

  return {
    action: 'WAIT_PULLBACK',
    badge: '⏳ WAIT TRIGGER / RETEST',
    headline: `Retest Ya Confirmation Candle Ka Wait Karein`,
    ruleText: `Trend ${tfDir > 0 ? 'BULLISH' : 'BEARISH'} hai par entry-bar trigger ya EMA9/21 (${idealZoneLow ?? '—'}–${idealZoneHigh ?? '—'}) retest pending hai — fake entry se bachne ke liye confirmation par enter karein.`,
    allowAutoEntry: false,
    isLateOrExhausted: false,
    barsInDirection,
    distEma21Atr,
    distVwapAtr,
    idealZoneLow,
    idealZoneHigh,
    exhaustionReasons: [],
  };
}

function rollingTwap(bars, n = 48) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const slice = bars.slice(-Math.min(bars.length, n));
  let tpSum = 0;
  for (const c of slice) tpSum += (c.high + c.low + c.close) / 3;
  return slice.length > 0 ? tpSum / slice.length : null;
}

function emptyTrendFollow(reason = 'Insufficient candle data') {
  return {
    available: false,
    dir: 0,
    verdict: 'INSUFFICIENT DATA',
    tradeBias: 'WAIT / NO DATA',
    netScore: 0,
    bullishPct: 50,
    bearishPct: 50,
    regimeLabel: 'NO DATA',
    isChop: false,
    counterAnchor: false,
    anchorAligned: false,
    isSqueezeBreakout: false,
    squeezeOn: false,
    squeezeFired: false,
    efficiencyRatio: null,
    entryTiming: {
      action: 'NO_TRADE',
      badge: 'WAIT / NO DATA',
      headline: reason,
      ruleText: 'Candles unavailable — wait for live feed.',
      allowAutoEntry: false,
      isLateOrExhausted: false,
      barsInDirection: 0,
      distEma21Atr: null,
      distVwapAtr: null,
      idealZoneLow: null,
      idealZoneHigh: null,
      exhaustionReasons: [reason],
    },
    levels: null,
    perpPositioning: null,
    indicatorChecklist: [],
    reason,
  };
}

/**
 * Evaluate real-time Bullish vs Bearish indicator matrix on Action & Context bars.
 */
export function computeCryptoTrendFollow({
  symbol = null,
  contextTf = '5m',
  triggerTf = '5m',
  ctxCandles = [],
  trigCandles = [],
  liveLtp = null,
  strategyConsensus = null,
  perpIntel = null,
  htfBias = null,
  worldIndicators = null,
} = {}) {
  const trigBars = ensureAscending(Array.isArray(trigCandles) ? trigCandles : [])
    .filter(c => Number.isFinite(c?.close) && Number.isFinite(c?.open) && c.close > 0);
  const rawCtx = ensureAscending(Array.isArray(ctxCandles) ? ctxCandles : [])
    .filter(c => Number.isFinite(c?.close) && Number.isFinite(c?.open) && c.close > 0);

  const sameTf = String(contextTf).toLowerCase() === String(triggerTf).toLowerCase();
  const ctxBars = (!sameTf && rawCtx.length >= 20)
    ? rawCtx
    : (trigBars.length >= 45 ? resampleOhlcBars(trigBars, 3) : rawCtx);
  const ctxLabel = (!sameTf && rawCtx.length >= 20) ? contextTf : '15m*';

  if (trigBars.length < 20 && ctxBars.length < 20) {
    return emptyTrendFollow(`Insufficient bars (${trigBars.length})`);
  }

  const primary = trigBars.length >= 20 ? trigBars : ctxBars;
  const closes = primary.map(c => c.close);
  const lastBar = primary[primary.length - 1];
  const spot = Number(liveLtp) > 0 ? Number(liveLtp) : lastBar.close;

  const stTrig = supertrend(primary, 10, 3);
  const stTrigFlip = detectFreshStFlip(primary, stTrig);
  const stCtx = ctxBars.length >= 14 ? supertrend(ctxBars, 10, 3) : null;
  const stCtxFlip = stCtx ? detectFreshStFlip(ctxBars, stCtx) : false;

  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  const e200 = closes.length >= 200 ? ema(closes, 200) : null;

  const vwRaw = vwap(primary.slice(-Math.min(primary.length, 96)));
  const vwLine = vwRaw ?? rollingTwap(primary, 48);
  const vwMode = vwRaw != null ? 'VWAP' : 'TWAP';

  const adxTrig = adx(primary, 14);
  const rsiTrig = rsi(closes, 14);
  const macdTrig = macd(closes);
  const bbTrig = bollinger(closes, 20, 2);
  const sqTrig = ttmSqueeze(primary, { period: 20 });
  const erTrig = efficiencyRatio(closes, 20);
  const atrTrig = atr(primary, 14);
  const atrPct = atrTrig && spot > 0 ? r2((atrTrig / spot) * 100) : null;

  const smcTail = primary.length >= 20 ? primary.slice(-140) : null;
  const smcRes = smcTail ? smcVote(smcTail) : null;
  const structRes = smcTail ? swingStructure(smcTail, { strength: 2, lookback: 120 }) : null;

  const checklist = [];
  const pushCheck = (id, name, tf, state, value, weight, detail) => {
    checklist.push({ id, name, tf, state, value, weight, detail });
  };

  if (stTrig) {
    const d = stTrig.direction === 1 ? 'BULL' : 'BEAR';
    const dist = spot > 0 ? r2(((spot - stTrig.line) / spot) * 100) : null;
    pushCheck(
      'supertrend_trig',
      'SuperTrend (10×3)',
      triggerTf,
      d,
      `${d} @ ${rPx(stTrig.line)}${stTrigFlip ? ' · FLIP' : ''}`,
      15,
      `${d} trailing line ${rPx(stTrig.line)} (${dist != null ? `${dist >= 0 ? '+' : ''}${dist}%` : '—'})${stTrigFlip ? ' — FRESH FLIP' : ''}`,
    );
  }

  if (stCtx) {
    const d = stCtx.direction === 1 ? 'BULL' : 'BEAR';
    const dist = spot > 0 ? r2(((spot - stCtx.line) / spot) * 100) : null;
    pushCheck(
      'supertrend_ctx',
      'SuperTrend Anchor',
      ctxLabel,
      d,
      `${d} @ ${rPx(stCtx.line)}${stCtxFlip ? ' · FLIP' : ''}`,
      15,
      `Anchor ${ctxLabel} ${d} @ ${rPx(stCtx.line)} (${dist != null ? `${dist >= 0 ? '+' : ''}${dist}%` : '—'})`,
    );
  }

  if (e9 != null && e21 != null) {
    const fullBull = e9 > e21 && (e50 == null || e21 > e50) && spot > e21;
    const fullBear = e9 < e21 && (e50 == null || e21 < e50) && spot < e21;
    const mildBull = e9 > e21 && spot > e9;
    const mildBear = e9 < e21 && spot < e9;
    const state = fullBull || mildBull ? 'BULL' : (fullBear || mildBear ? 'BEAR' : 'NEUTRAL');
    const lbl = fullBull ? '9>21>50' : fullBear ? '9<21<50' : (e9 > e21 ? '9>21 Mix' : '9<21 Mix');
    pushCheck(
      'ema_ribbon',
      'EMA Stack (9/21/50)',
      triggerTf,
      state,
      lbl,
      12,
      `EMA9 ${rPx(e9)} · EMA21 ${rPx(e21)}${e50 != null ? ` · EMA50 ${rPx(e50)}` : ''}`,
    );
  }

  if (vwLine != null && vwLine > 0) {
    const offPct = r2(((spot - vwLine) / vwLine) * 100);
    const state = spot > vwLine * 1.0003 ? 'BULL' : spot < vwLine * 0.9997 ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'vwap',
      vwMode,
      'Session',
      state,
      `${state === 'BULL' ? 'ABOVE' : state === 'BEAR' ? 'BELOW' : 'AT'} ${rPx(vwLine)}`,
      10,
      `Spot ${offPct >= 0 ? '+' : ''}${offPct}% vs ${vwMode} (${rPx(vwLine)})`,
    );
  }

  if (adxTrig) {
    const strong = adxTrig.adx >= 22;
    const chop = adxTrig.adx < 17;
    const diff = adxTrig.plusDI - adxTrig.minusDI;
    const state = !chop && Math.abs(diff) >= 2.0 ? (diff > 0 ? 'BULL' : 'BEAR') : 'NEUTRAL';
    pushCheck(
      'adx_dmi',
      'ADX (14) + DI',
      triggerTf,
      state,
      `ADX ${r1(adxTrig.adx)} · +${r1(adxTrig.plusDI)}/-${r1(adxTrig.minusDI)}`,
      strong ? 11 : chop ? 5 : 8,
      chop
        ? `ADX ${r1(adxTrig.adx)} < 17 — weak trend power (chop risk)`
        : `+DI ${r1(adxTrig.plusDI)} vs -DI ${r1(adxTrig.minusDI)} (${strong ? 'strong trend' : 'developing'})`,
    );
  }

  if (rsiTrig != null || macdTrig != null) {
    const rBull = rsiTrig != null && rsiTrig >= 53;
    const rBear = rsiTrig != null && rsiTrig <= 47;
    const mBull = macdTrig != null && macdTrig.hist > 0 && macdTrig.histSlope >= 0;
    const mBear = macdTrig != null && macdTrig.hist < 0 && macdTrig.histSlope <= 0;
    let state = 'NEUTRAL';
    if ((rBull && (!macdTrig || macdTrig.hist >= 0)) || (mBull && (rsiTrig == null || rsiTrig >= 49))) state = 'BULL';
    else if ((rBear && (!macdTrig || macdTrig.hist <= 0)) || (mBear && (rsiTrig == null || rsiTrig <= 51))) state = 'BEAR';
    pushCheck(
      'rsi_macd',
      'RSI & MACD Slope',
      triggerTf,
      state,
      `RSI ${r1(rsiTrig) ?? '—'} · H ${macdTrig ? rPx(macdTrig.hist) : '—'}`,
      10,
      `RSI(14)=${r1(rsiTrig) ?? '—'}${rsiTrig > 76 ? ' (Overbought)' : rsiTrig < 24 ? ' (Oversold)' : ''} · MACD hist=${macdTrig ? rPx(macdTrig.hist) : '—'}`,
    );
  }

  if (bbTrig || sqTrig) {
    let state = 'NEUTRAL';
    if (sqTrig?.squeezeFired && sqTrig.dir !== 0) state = sqTrig.dir > 0 ? 'BULL' : 'BEAR';
    else if (bbTrig && bbTrig.percentB >= 0.70 && (!erTrig || erTrig >= 0.20)) state = 'BULL';
    else if (bbTrig && bbTrig.percentB <= 0.30 && (!erTrig || erTrig >= 0.20)) state = 'BEAR';
    const sqTag = sqTrig?.squeezeFired ? 'FIRED' : sqTrig?.squeezeOn ? 'SQUEEZE' : 'EXPAND';
    pushCheck(
      'squeeze_bb',
      'Squeeze & BB Regime',
      triggerTf,
      state,
      `${sqTag} · %B ${bbTrig ? r2(bbTrig.percentB) : '—'}`,
      sqTrig?.squeezeFired ? 9 : 7,
      `BB width ${bbTrig ? `${r2(bbTrig.widthPct)}%` : '—'} · ER ${erTrig != null ? r2(erTrig) : '—'} · TTM ${sqTag}`,
    );
  }

  {
    const w8 = worldIndicators?.institutional8 || [];
    const wAligned = Number(worldIndicators?.aligned8Count ?? worldIndicators?.alignedCount ?? 0);
    let smcPts = 0;
    if (structRes?.lastEvent) smcPts += structRes.lastEvent.dir * 2;
    else if (structRes?.bias) smcPts += structRes.bias;
    if (smcRes?.dir) smcPts += smcRes.dir;
    const state = smcPts >= 1.5 ? 'BULL' : smcPts <= -1.5 ? 'BEAR' : 'NEUTRAL';
    const ev = structRes?.lastEvent
      ? `${structRes.lastEvent.type} ${structRes.lastEvent.dir > 0 ? '▲' : '▼'}`
      : (w8.length ? `${wAligned}/8 Inst` : 'Neutral');
    pushCheck(
      'smc_inst',
      'SMC + 8 Inst Pillars',
      triggerTf,
      state,
      ev,
      10,
      structRes?.lastEvent
        ? `SMC ${structRes.lastEvent.type} ${structRes.lastEvent.dir > 0 ? 'BULL' : 'BEAR'} · ${wAligned}/8 institutional pillars aligned`
        : `${wAligned}/8 institutional pillars aligned`,
    );
  }

  if (strategyConsensus?.ok) {
    const d = strategyConsensus.side === 'LONG' ? 'BULL' : strategyConsensus.side === 'SHORT' ? 'BEAR' : 'NEUTRAL';
    const topDrv = (strategyConsensus.topDrivers || []).slice(0, 2).map(x => x.name || x.id).join(', ');
    pushCheck(
      'strategy_playbook',
      `${strategyConsensus.totalStrategies || 25}-Strat Playbook`,
      triggerTf,
      d,
      `${d === 'BULL' ? 'BULL' : d === 'BEAR' ? 'BEAR' : 'FLAT'} (${strategyConsensus.confidence ?? 0}%)`,
      9,
      topDrv ? `${strategyConsensus.votesFor}/${strategyConsensus.readyCount} votes · ${topDrv}` : `${strategyConsensus.readyCount} strategies scanned`,
    );
  }

  const perpRead = perpIntel?.ok ? readPerpPositioning(perpIntel) : null;
  if (perpRead) {
    const d = perpRead.bias === 'BULLISH' ? 'BULL' : perpRead.bias === 'BEARISH' ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'perp_flow',
      'Perp OI / Funding',
      'FAPI',
      d,
      `${perpRead.matrix || perpRead.bias} (${perpRead.score})`,
      7,
      perpRead.reasons?.slice(0, 2).join(' · ') || 'Perp positioning balanced',
    );
  } else if (htfBias) {
    const hb = String(htfBias).toUpperCase();
    const d = hb === 'BULLISH' ? 'BULL' : hb === 'BEARISH' ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'htf_bias',
      'Higher-TF Bias',
      '4h+1d',
      d,
      hb,
      7,
      `4h + 1d macro trend bias is ${hb}`,
    );
  }

  // Checks #11 & #12 — LuxAlgo Market Structure Matrix (BOS/CHoCH + FVG + OTE) + Regression Channel/Squeeze
  const ctxResampled = Array.isArray(ctxBars) && ctxBars.length >= 25 ? ctxBars : resampleOhlcBars(primary, 3);
  const luxQuant = buildLuxQuantBundle({
    candles5m: primary,
    candles15m: ctxResampled,
    market: 'CRYPTO',
  });
  if (luxQuant?.available && luxQuant.structure?.available) {
    const ls = luxQuant.structure;
    const fvgDir = ls.activeBullFvg?.distPct != null && Math.abs(ls.activeBullFvg.distPct) <= 0.8 ? 1
      : (ls.activeBearFvg?.distPct != null && Math.abs(ls.activeBearFvg.distPct) <= 0.8 ? -1 : 0);
    const lPts = (ls.swingDir || 0) * 1.5 + (ls.internalDir || 0) + fvgDir;
    const d = lPts >= 1.5 ? 'BULL' : lPts <= -1.5 ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'lux_structure',
      'LuxAlgo Structure & FVG',
      `${triggerTf}+${contextTf}`,
      d,
      `${ls.swingEvent?.type || (ls.swingDir > 0 ? 'SWING UP' : ls.swingDir < 0 ? 'SWING DOWN' : 'FLAT')} · ${ls.dealingRange?.zone || 'EQ'}`,
      8,
      [
        ls.swingEvent ? `Swing ${ls.swingEvent.type} ${ls.swingEvent.dir > 0 ? 'BULL' : 'BEAR'}` : null,
        ls.nearestFvg ? `${ls.nearestFvg.type} 50% @ ${ls.nearestFvg.mid}` : null,
        ls.dealingRange ? `Range ${ls.dealingRange.posPct}%` : null,
      ].filter(Boolean).join(' · ') || 'Structure balanced',
    );
  }
  if (luxQuant?.channel?.available) {
    const ch = luxQuant.channel;
    const slopeOk = Math.abs(ch.slopePctPerBar || 0) >= 0.02 && (ch.r2Trend ?? 0) >= 0.35;
    const d = ch.state === 'RELEASE_BULL' || (ch.state === 'EXPANSION_BULL' && slopeOk)
      ? 'BULL'
      : ch.state === 'RELEASE_BEAR' || (ch.state === 'EXPANSION_BEAR' && slopeOk)
        ? 'BEAR'
        : 'NEUTRAL';
    pushCheck(
      'lux_channel_squeeze',
      'LuxAlgo Channel & Squeeze',
      triggerTf,
      d,
      `${ch.state} (Z=${ch.zScore ?? 0}, R²=${ch.r2Trend ?? 0})`,
      7,
      `Reg slope ${ch.slopePctPerBar ?? 0}%/bar · R² ${ch.r2Trend ?? 0} · Z ${ch.zScore ?? 0}${ch.isStretched ? ' (stretched)' : ''}`,
    );
  }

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

  const erVal = erTrig ?? 0.30;
  const adxVal = adxTrig?.adx ?? 20;
  const tightBb = bbTrig?.widthPct != null && bbTrig.widthPct < 0.25 && !sqTrig?.squeezeFired;
  const deadAdxChop = Boolean(adxVal < 15 && !sqTrig?.squeezeFired && erVal < 0.42);
  const isChop = Boolean(
    deadAdxChop
    || (erVal < 0.14 && (adxVal < 18 || tightBb))
    || (erVal < 0.17 && adxVal < 17 && Math.abs(netScore) < 48)
    || (tightBb && Math.abs(netScore) < 40),
  );
  const isSqueezeBreakout = Boolean(
    !isChop
    && Math.abs(netScore) >= 22
    && (sqTrig?.squeezeFired || (bbTrig && bbTrig.widthPct < 1.1 && (bbTrig.percentB > 0.88 || bbTrig.percentB < 0.12))),
  );

  let regimeLabel = 'MIXED / BALANCED';
  if (isChop) regimeLabel = 'SIDEWAYS CHOP (WAIT)';
  else if (isSqueezeBreakout) regimeLabel = 'SQUEEZE BREAKOUT';
  else if (adxVal >= 25 && erVal >= 0.28) regimeLabel = 'STRONG TRENDING';
  else if (Math.abs(netScore) >= 35) regimeLabel = 'DIRECTIONAL MOMENTUM';

  const stBothBull = stTrig?.direction === 1 && (!stCtx || stCtx.direction === 1);
  const stBothBear = stTrig?.direction === -1 && (!stCtx || stCtx.direction === -1);

  let verdict = isChop ? 'SIDEWAYS / CHOP' : 'NEUTRAL / MIXED';
  let tradeBias = isChop ? 'WAIT / NO EDGE' : 'NO DIRECTIONAL EDGE';
  let tfDir = 0;
  if (!isChop && netScore >= 40 && stBothBull) {
    verdict = 'STRONG BULLISH';
    tradeBias = 'BUY / LONG TREND';
    tfDir = 1;
  } else if (!isChop && netScore >= 18 && (stTrig?.direction === 1 || (e9 != null && e21 != null && e9 > e21))) {
    verdict = 'BULLISH TREND';
    tradeBias = 'BUY / LONG';
    tfDir = 1;
  } else if (!isChop && netScore <= -40 && stBothBear) {
    verdict = 'STRONG BEARISH';
    tradeBias = 'SELL / SHORT TREND';
    tfDir = -1;
  } else if (!isChop && netScore <= -18 && (stTrig?.direction === -1 || (e9 != null && e21 != null && e9 < e21))) {
    verdict = 'BEARISH TREND';
    tradeBias = 'SELL / SHORT';
    tfDir = -1;
  }

  const counterAnchor = Boolean(
    !isChop
    && tfDir !== 0
    && stCtx
    && stCtx.direction !== 0
    && stCtx.direction === -tfDir
    && adxVal < 28
    && !(isSqueezeBreakout && Math.abs(netScore) >= 48),
  );
  const anchorAligned = Boolean(!isChop && tfDir !== 0 && (!stCtx || stCtx.direction === tfDir));

  const barsInDirection = stTrig ? countBarsInStDirection(primary, stTrig.direction, 24) : 0;
  const entryTiming = evaluateCryptoEntryTiming({
    bars: primary,
    spot,
    tfDir,
    isChop,
    counterAnchor,
    isSqueezeBreakout,
    stCtx,
    stTrigFlip,
    barsInDirection,
    e9,
    e21,
    vwLine,
    atrTrig,
    rsiTrig,
    macdTrig,
  });

  return {
    symbol,
    available: true,
    dir: tfDir,
    verdict,
    tradeBias,
    netScore,
    bullishPct,
    bearishPct,
    regimeLabel,
    isChop,
    counterAnchor,
    anchorAligned,
    isSqueezeBreakout,
    squeezeOn: Boolean(sqTrig?.squeezeOn),
    squeezeFired: Boolean(sqTrig?.squeezeFired),
    efficiencyRatio: erTrig != null ? r2(erTrig) : null,
    entryTiming,
    levels: {
      spot: rPx(spot),
      stTrigDir: stTrig?.direction ?? 0,
      stTrigLine: stTrig ? rPx(stTrig.line) : null,
      stTrigFreshFlip: stTrigFlip,
      stCtxDir: stCtx?.direction ?? 0,
      stCtxLine: stCtx ? rPx(stCtx.line) : null,
      stCtxFreshFlip: stCtxFlip,
      vwapLine: vwLine != null ? rPx(vwLine) : null,
      vwapMode: vwMode,
      ema9: e9 != null ? rPx(e9) : null,
      ema21: e21 != null ? rPx(e21) : null,
      ema50: e50 != null ? rPx(e50) : null,
      ema200: e200 != null ? rPx(e200) : null,
      adx: adxTrig ? r1(adxTrig.adx) : null,
      plusDI: adxTrig ? r1(adxTrig.plusDI) : null,
      minusDI: adxTrig ? r1(adxTrig.minusDI) : null,
      rsi: rsiTrig != null ? r1(rsiTrig) : null,
      macdHist: macdTrig ? rPx(macdTrig.hist) : null,
      macdSlope: macdTrig ? rPx(macdTrig.histSlope) : null,
      bbWidthPct: bbTrig ? r2(bbTrig.widthPct) : null,
      bbPercentB: bbTrig ? r2(bbTrig.percentB) : null,
      atrPct,
    },
    perpPositioning: perpRead ? {
      bias: perpRead.bias,
      score: perpRead.score,
      matrix: perpRead.matrix,
      label: perpRead.label,
      crowdedLongs: perpRead.crowdedLongs,
      crowdedShorts: perpRead.crowdedShorts,
    } : null,
    luxQuant,
    indicatorChecklist: checklist,
  };
}

const PULSE_ANCHORS = ['BTC', 'ETH', 'SOL', 'XAU', 'XAG'];
const NON_CRYPTO_PULSE_SYMBOLS = new Set([
  'NVDA', 'TSLA', 'AAPL', 'MSFT', 'META', 'AMZN', 'GOOGL', 'AMD', 'SPY', 'QQQ',
  'RELIANCE', 'TCS', 'HDFCBANK', 'ICICIBANK', 'INFY', 'SBIN', 'BHARTIARTL',
  'LT', 'AXISBANK', 'KOTAKBANK', 'ITC', 'SUNPHARMA', 'BAJFINANCE', 'MARUTI',
  'NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY',
]);

function isCryptoOrMetalPulseRow(r) {
  if (!r?.symbol) return false;
  const s = String(r.symbol).toUpperCase().replace(/^B-/, '');
  const mkt = String(r.market || '').toUpperCase();
  const ac = String(r.assetClass || '').toUpperCase();
  if (ac === 'EQUITY_SIM' || ac === 'INDIA') return false;
  if (mkt === 'GLOBALFUTURES' || mkt === 'EQUITY_SIM' || mkt === 'INDIA') return false;
  if (NON_CRYPTO_PULSE_SYMBOLS.has(s)) return false;
  return true;
}

/**
 * Summarize real-time Bullish vs Bearish regime across Crypto & Metals (XAU/XAG) ONLY.
 * Never counts US stocks (EQUITY_SIM / GLOBALFUTURES) or India NSE equities.
 */
function normalizePulseBase(sym) {
  return String(sym || '')
    .toUpperCase()
    .trim()
    .replace(/^B-/, '')
    .replace(/(USDT|USDC|USD|INR)$/i, '');
}

/**
 * Summarize real-time Bullish vs Bearish regime across Crypto & Metals (XAU/XAG) ONLY.
 * Never counts US stocks (EQUITY_SIM / GLOBALFUTURES) or India NSE equities.
 * Reconciles every anchor & market count strictly with final MTF Dual Board state
 * so Pulse banner and Signal Cards never display contradictory Bullish/Bearish calls.
 */
export function buildCryptoMarketPulse(rows = [], metalsRows = [], allRows = []) {
  const bySym = new Map();
  // Prefer final enriched/fused board rows (`rows`, then `metalsRows`) over raw `allRows`
  for (const r of [...(rows || []), ...(metalsRows || []), ...(allRows || [])]) {
    if (!isCryptoOrMetalPulseRow(r)) continue;
    const s = normalizePulseBase(r.symbol);
    if (!s) continue;
    const prev = bySym.get(s);
    const rScore = (r.finalVerdict ? 4 : 0) + (r.trendFollow?.available ? 2 : 0) + (r.side ? 1 : 0);
    const pScore = prev ? ((prev.finalVerdict ? 4 : 0) + (prev.trendFollow?.available ? 2 : 0) + (prev.side ? 1 : 0)) : -1;
    if (!prev || rScore > pScore) {
      bySym.set(s, r);
    }
  }

  const reconcileRow = (r) => {
    const tf = r.trendFollow || null;
    const boardSide = r.side === 'LONG' || r.side === 'SHORT' ? r.side : null;
    const rawTfDir = tf?.available
      ? Number(tf.dir || 0)
      : (boardSide === 'LONG' ? 1 : boardSide === 'SHORT' ? -1 : 0);
    const tfConflict = Boolean(
      r.trendFollowConflict
      || (boardSide && rawTfDir !== 0 && ((boardSide === 'LONG' && rawTfDir === -1) || (boardSide === 'SHORT' && rawTfDir === 1))),
    );
    const deepConflict = Boolean(r.finalVerdict?.decision === 'STAND_ASIDE' || r.boardSideConflict);
    const conflict = tfConflict || deepConflict;
    const isChop = Boolean(tf?.isChop) || (!conflict && rawTfDir === 0);
    const dir = (conflict || isChop) ? 0 : rawTfDir;
    const side = dir > 0 ? 'LONG' : dir < 0 ? 'SHORT' : null;
    const verdict = conflict
      ? (deepConflict && !tfConflict ? 'ENGINE CONFLICT · WAIT' : 'CONFLICT · WAIT')
      : isChop
        ? (tf?.verdict || 'SIDEWAYS / CHOP')
        : (tf?.verdict || (dir > 0 ? 'BULLISH TREND' : 'BEARISH TREND'));
    const syncStatus = conflict ? 'CONFLICT' : isChop ? 'CHOP' : 'SYNCED';
    return {
      tf,
      boardSide,
      rawTfDir,
      conflict,
      isChop,
      dir,
      side,
      verdict,
      syncStatus,
    };
  };

  const anchors = [];
  for (const sym of PULSE_ANCHORS) {
    const r = bySym.get(sym);
    if (!r) continue;
    const rec = reconcileRow(r);
    const tf = rec.tf;
    anchors.push({
      symbol: sym,
      assetClass: r.assetClass || (sym === 'XAU' || sym === 'XAG' ? 'METALS' : 'CRYPTO'),
      side: rec.side,
      boardSide: rec.boardSide,
      conflict: rec.conflict,
      syncStatus: rec.syncStatus,
      trendVerdict: tf?.verdict ?? null,
      ltp: r.ltp ?? r.plan?.entry ?? null,
      quoteCcy: r.quoteCcy || 'USDT',
      superScore: r.superScore ?? null,
      tier: r.tier ?? null,
      dir: rec.dir,
      verdict: rec.verdict,
      bullishPct: tf?.bullishPct ?? (rec.side === 'LONG' ? 65 : rec.side === 'SHORT' ? 35 : 50),
      bearishPct: tf?.bearishPct ?? (rec.side === 'SHORT' ? 65 : rec.side === 'LONG' ? 35 : 50),
      netScore: tf?.netScore ?? 0,
      regimeLabel: rec.conflict ? 'CONFLICT (BOARD ≠ TREND)' : (tf?.regimeLabel || r.regime || 'MIXED'),
      isChop: rec.isChop,
      isSqueezeBreakout: Boolean(tf?.isSqueezeBreakout) && !rec.conflict,
      entryAction: rec.conflict ? 'CONFLICT_WAIT' : (tf?.entryTiming?.action ?? null),
      entryBadge: rec.conflict
        ? `⛔ Board ${rec.boardSide || '—'} vs TF ${tf?.verdict || 'Opposite'} — Wait Sync`
        : (tf?.entryTiming?.badge ?? null),
      allowAutoEntry: rec.conflict ? false : (tf?.entryTiming?.allowAutoEntry ?? null),
      stTrigLine: tf?.levels?.stTrigLine ?? null,
      stTrigDir: tf?.levels?.stTrigDir ?? 0,
      vwapLine: tf?.levels?.vwapLine ?? null,
      adx: tf?.levels?.adx ?? r.context?.adx ?? null,
      rsi: tf?.levels?.rsi ?? r.context?.rsi ?? null,
      efficiencyRatio: tf?.efficiencyRatio ?? r.context?.er ?? null,
      perpBias: tf?.perpPositioning?.bias ?? null,
    });
  }

  const evaluated = [...bySym.values()].filter(r => r?.trendFollow?.available);
  let bullCount = 0;
  let bearCount = 0;
  let chopCount = 0;
  let conflictCount = 0;
  for (const r of evaluated) {
    const rec = reconcileRow(r);
    if (rec.conflict) conflictCount++;
    else if (rec.isChop) chopCount++;
    if (rec.dir > 0) bullCount++;
    else if (rec.dir < 0) bearCount++;
  }
  const total = evaluated.length;
  const btc = bySym.get('BTC')?.trendFollow;
  const eth = bySym.get('ETH')?.trendFollow;
  const majorChop = Boolean(btc?.available && eth?.available && btc.isChop && eth.isChop);
  const marketBullishPct = total > 0
    ? Math.round(evaluated.reduce((s, r) => s + (r.trendFollow.bullishPct ?? 50), 0) / total)
    : 50;
  const marketBearishPct = total > 0
    ? Math.round(evaluated.reduce((s, r) => s + (r.trendFollow.bearishPct ?? 50), 0) / total)
    : 50;

  let marketVerdict = 'MIXED / SELECTIVE';
  if (majorChop || (total > 0 && chopCount >= Math.ceil(total * 0.6))) marketVerdict = 'SIDEWAYS CHOP REGIME';
  else if (conflictCount > 0 && bullCount === 0 && bearCount === 0) marketVerdict = 'CONFLICT · WAIT FOR SYNC';
  else if (bullCount > bearCount && bullCount >= Math.ceil(total * 0.45)) marketVerdict = 'BULLISH TREND DOMINANT';
  else if (bearCount > bullCount && bearCount >= Math.ceil(total * 0.45)) marketVerdict = 'BEARISH TREND DOMINANT';

  return {
    anchors,
    totalScanned: total,
    bullCount,
    bearCount,
    chopCount,
    conflictCount,
    marketBullishPct,
    marketBearishPct,
    majorChop,
    marketVerdict,
    asOf: Date.now(),
  };
}
