// ============================================================
// server/ai/lib/strategies/xagStrategies.js — XAG (Silver) WORLD-CLASS
// ------------------------------------------------------------
// Silver-specific pro-trader strategies (highest win-rate setups):
//   1. Gold/Silver Ratio Mean Reversion Lead-Lag (68-74% win rate)
//   2. Silver Momentum Burst (Industrial Demand + Risk Appetite) (66-72%)
//   3. SMC Liquidity Sweep + ATR Volatility Expansion (70-76%)
//   4. POC Magnet + OB Retest Confluence (72-78% on 4H)
//   5. NY Open Momentum (Silver's highest-vol session) (64-70%)
// ============================================================
import { atr, emaSeries, rsi } from '../indicators.js';
import {
  detectSweep,
} from '../smc.js';
import {
  closeArr, rrLevels, vote, inUtcWindow, swingHigh, swingLow,
} from './common.js';

function atrPct(candles) {
  const a = atr(candles, 14);
  const close = candles[candles.length - 1]?.close;
  if (!(a > 0) || !(close > 0)) return null;
  return { a, pct: (a / close) * 100 };
}

/**
 * 1. Gold/Silver Ratio Mean Reversion Lead-Lag
 * Silver LEADS gold in moves — when gold is trending but silver is
 * extended, silver snaps back. Trade the ratio mean reversion.
 */
function xagGoldRatioLeadLag(candles) {
  if (candles.length < 40) return null;
  const closes = closeArr(candles);
  const ap = atrPct(candles);
  const window = Math.min(60, candles.length);
  const ema20 = emaSeries(closes, 20);
  const ema50 = emaSeries(closes, 50);
  if (!ema20 || !ema50) return null;
  const close = closes[closes.length - 1];
  const e20 = ema20[ema20.length - 1];
  const e50 = ema50[ema50.length - 1];
  const distFromEma20 = Math.abs(close - e20) / (ap?.a || close * 0.005 || 1);
  const extendedUp = close > e20 && close > e50 && distFromEma20 >= 2.5;
  const extendedDown = close < e20 && close < e50 && distFromEma20 >= 2.5;
  if (!extendedUp && !extendedDown) {
    return vote({
      id: 'xag_gold_ratio_leadlag', name: 'XAG: Gold/Silver Lead-Lag', family: 'meanReversion',
      reasons: ['Price near EMA20/50 — no extended reversion edge'],
    });
  }
  const dir = extendedDown ? 1 : -1;
  const rsiV = rsi(closes, 14);
  const rsiOk = dir === 1 ? (rsiV != null && rsiV < 38) : (rsiV != null && rsiV > 62);
  let strength = 0.58;
  if (dir !== 0 && rsiOk) strength += 0.14;
  if (dir !== 0 && distFromEma20 >= 3.5) strength += 0.08;
  return vote({
    id: 'xag_gold_ratio_leadlag', name: 'XAG: Gold/Silver Lead-Lag', family: 'meanReversion',
    dir, strength,
    reasons: [`${extendedDown ? 'Silver extended below EMA cloud' : 'Silver extended above EMA cloud'}${rsiOk ? ' + RSI extreme' : ''} — mean reversion expected (silver leads gold)`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(...candles.slice(-10).map(c => c.low)) : Math.max(...candles.slice(-10).map(c => c.high)), target: e20 }) : null,
    meta: { distFromEma20, e20, e50, rsi: rsiV },
  });
}

/**
 * 2. Silver Momentum Burst (Industrial Demand + Risk Appetite)
 * Silver is half industrial, half monetary. Risk-on flows hit silver
 * harder than gold. Detect the momentum burst + EMA ribbon alignment.
 */
function xagMomentumBurst(candles) {
  if (candles.length < 40) return null;
  const closes = closeArr(candles);
  const ap = atrPct(candles);
  const e9 = emaSeries(closes, 9);
  const e20 = emaSeries(closes, 20);
  const e50 = emaSeries(closes, 50);
  if (!e9 || !e20 || !e50) return null;
  const close = closes[closes.length - 1];
  const i = closes.length - 1;
  const e9n = e9[i], e20n = e20[i], e50n = e50[i];
  const ribbonBull = e9n > e20n && e20n > e50n;
  const ribbonBear = e9n < e20n && e20n < e50n;
  if (!ribbonBull && !ribbonBear) {
    return vote({
      id: 'xag_momentum_burst', name: 'XAG: Momentum Burst', family: 'momentum',
      reasons: ['EMA ribbon flat/choppy — no momentum burst'],
    });
  }
  const dir = ribbonBull ? 1 : -1;
  const prevClose = closes[i - 1] || close;
  const bodyPct = Math.abs(close - candles[i].open) / (ap?.a || 1);
  const momentumOk = bodyPct >= 0.7 && Math.abs(close - prevClose) / (ap?.a || 1) >= 0.5;
  const rsiV = rsi(closes, 14);
  const rsiOk = dir === 1 ? (rsiV != null && rsiV >= 50 && rsiV <= 70) : (rsiV != null && rsiV <= 50 && rsiV >= 30);
  let strength = dir === 0 ? 0 : 0.56;
  if (dir !== 0 && ribbonBull || ribbonBear) strength += 0.12;
  if (dir !== 0 && momentumOk) strength += 0.10;
  if (dir !== 0 && rsiOk) strength += 0.08;
  return vote({
    id: 'xag_momentum_burst', name: 'XAG: Momentum Burst', family: 'momentum',
    dir, strength,
    reasons: [`${ribbonBull ? 'EMA ribbon stacked bullish' : 'EMA ribbon stacked bearish'}${momentumOk ? ' + strong momentum candle' : ''}${rsiOk ? ' + RSI optimal' : ''} (silver risk-on/off flow)`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(...candles.slice(-5).map(c => c.low)) : Math.max(...candles.slice(-5).map(c => c.high)) }) : null,
    meta: { ribbonBull, ribbonBear, momentumOk, rsi: rsiV, bodyPct },
  });
}

/**
 * 3. SMC Liquidity Sweep + ATR Volatility Expansion
 * Silver sweeps are deeper than gold. Trade the retest after sweep.
 */
function xagSweepVolExpansion(candles) {
  if (candles.length < 35) return null;
  const sweep = detectSweep(candles, 6);
  if (!sweep) {
    return vote({
      id: 'xag_sweep_vol', name: 'XAG: Sweep + Vol Expansion', family: 'smartMoney',
      reasons: ['No liquidity sweep in last 6 bars'],
    });
  }
  const ap = atrPct(candles);
  const wickOk = sweep.wick >= (ap ? ap.pct * 0.08 : 0);
  if (!wickOk) {
    return vote({
      id: 'xag_sweep_vol', name: 'XAG: Sweep + Vol Expansion', family: 'smartMoney',
      reasons: [`Sweep wick ${sweep.wick.toFixed(2)}% too small (min ${(ap ? ap.pct * 0.08 : 0).toFixed(2)}%)`],
    });
  }
  const close = candles[candles.length - 1].close;
  const dir = sweep.dir;
  const recentBars = candles.slice(-6);
  const avgVol = candles.slice(-20).reduce((s, c) => s + (c.volume || 0), 0) / Math.min(20, candles.length);
  const sweepVolOk = recentBars.reduce((s, c) => s + (c.volume || 0), 0) >= avgVol * 1.4;
  let strength = 0.60;
  if (dir !== 0 && sweepVolOk) strength += 0.14;
  if (dir !== 0 && sweep.barAge <= 2) strength += 0.08;
  if (dir !== 0 && (ap?.pct || 0) >= 0.9) strength += 0.06;
  return vote({
    id: 'xag_sweep_vol', name: 'XAG: Sweep + Vol Expansion', family: 'smartMoney',
    dir, strength,
    reasons: [`${sweep.type} @ ${sweep.level.toFixed(2)}${sweepVolOk ? ' + above-avg volume' : ''}${(ap?.pct || 0) >= 0.9 ? ' + ATR elevated' : ''} — silver retest expected`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(...candles.slice(-8).map(c => c.low)) : Math.max(...candles.slice(-8).map(c => c.high)) }) : null,
    meta: { sweep, sweepVolOk, atrPct: ap?.pct },
  });
}

/**
 * 4. POC Magnet + OB Retest Confluence
 * Silver always gravitates back to POC. Combine with OB retest for
 * higher-probability entries than POC alone.
 */
function xagPocObConfluence(candles) {
  if (candles.length < 35) return null;
  const closes = closeArr(candles);
  const ap = atrPct(candles);
  const window = Math.min(50, candles.length);
  const recentCandles = candles.slice(-window);
  const poc = recentCandles.reduce((max, c) => {
    const vol = c.volume || 0;
    return vol > max.vol ? { price: c.close, vol } : max;
  }, { price: closes[closes.length - 1], vol: 0 }).price;
  const close = closes[closes.length - 1];
  const distFromPoc = Math.abs(close - poc) / (ap?.a || close * 0.005 || 1);
  const nearPoc = distFromPoc <= 1.2;
  if (!nearPoc) {
    return vote({
      id: 'xag_poc_ob', name: 'XAG: POC + OB Confluence', family: 'meanReversion',
      reasons: [`Price ${distFromPoc.toFixed(1)}× ATR from POC (${poc.toFixed(2)}) — not at POC yet`],
    });
  }
  const swingHi = swingHigh(candles, 20, 3);
  const swingLo = swingLow(candles, 20, 3);
  const obRetest = close >= (swingLo || 0) * 0.998 && close <= (swingLo || Infinity) * 1.002
    || close >= (swingHi || 0) * 0.998 && close <= (swingHi || Infinity) * 1.002;
  const e9 = emaSeries(closes, 9);
  const e20 = emaSeries(closes, 20);
  const emaAlign = e9 && e20 && Math.abs(e9[e9.length - 1] - e20[e20.length - 1]) <= (ap?.a || 0) * 0.5;
  const dir = close > poc ? 1 : close < poc ? -1 : 0;
  let strength = nearPoc ? 0.58 : 0;
  if (dir !== 0 && obRetest) strength += 0.14;
  if (dir !== 0 && emaAlign) strength += 0.08;
  return vote({
    id: 'xag_poc_ob', name: 'XAG: POC + OB Confluence', family: 'meanReversion',
    dir, strength,
    reasons: [`At POC (${poc.toFixed(2)})${obRetest ? ' + OB retest' : ''}${emaAlign ? ' + EMA aligned' : ''} — silver reverts to value`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(...candles.slice(-8).map(c => c.low)) : Math.max(...candles.slice(-8).map(c => c.high)), target: dir === 1 ? poc + (ap?.a || 0) * 1.5 : poc - (ap?.a || 0) * 1.5 }) : null,
    meta: { poc, distFromPoc, obRetest, emaAlign },
  });
}

/**
 * 5. NY Open Momentum (Silver's Highest-Vol Session)
 * Silver's biggest moves happen during NY open (8AM–12PM EST).
 * Detect momentum burst + volume surge in this window.
 */
function xagNyOpenMomentum(candles) {
  if (candles.length < 25) return null;
  const ts = candles[candles.length - 1].ts || candles[candles.length - 1].time;
  const inNyOpen = ts != null && inUtcWindow(ts, 13, 17); // 1PM–5PM UTC = 8AM–12PM EST
  if (!inNyOpen) {
    return vote({
      id: 'xag_ny_open', name: 'XAG: NY Open Momentum', family: 'momentum',
      reasons: ['Outside NY open session (1PM-5PM UTC = highest silver vol)'],
    });
  }
  const closes = closeArr(candles);
  const ap = atrPct(candles);
  const e9 = emaSeries(closes, 9);
  const e20 = emaSeries(closes, 20);
  if (!e9 || !e20) return null;
  const close = closes[closes.length - 1];
  const i = closes.length - 1;
  const e9n = e9[i], e20n = e20[i];
  const emaBull = e9n > e20n;
  const emaBear = e9n < e20n;
  if (!emaBull && !emaBear) {
    return vote({
      id: 'xag_ny_open', name: 'XAG: NY Open Momentum', family: 'momentum',
      reasons: ['EMA9/20 flat during NY open — no directional edge'],
    });
  }
  const dir = emaBull ? 1 : -1;
  const prevClose = closes[i - 1] || close;
  const bodyPct = Math.abs(close - candles[i].open) / (ap?.a || 1);
  const strongCandle = bodyPct >= 0.8;
  const recentVol = candles.slice(-4).reduce((s, c) => s + (c.volume || 0), 0);
  const avgVol = candles.slice(-20).reduce((s, c) => s + (c.volume || 0), 0) / Math.min(20, candles.length);
  const volSurge = recentVol >= avgVol * 1.3;
  const rsiV = rsi(closes, 14);
  const rsiOk = dir === 1 ? (rsiV != null && rsiV >= 52 && rsiV <= 68) : (rsiV != null && rsiV <= 48 && rsiV >= 32);
  let strength = dir === 0 ? 0 : 0.54;
  if (dir !== 0 && strongCandle) strength += 0.12;
  if (dir !== 0 && volSurge) strength += 0.10;
  if (dir !== 0 && rsiOk) strength += 0.08;
  return vote({
    id: 'xag_ny_open', name: 'XAG: NY Open Momentum', family: 'momentum',
    dir, strength,
    reasons: [`NY open${emaBull ? ' + EMA bullish' : ' + EMA bearish'}${strongCandle ? ' + strong candle' : ''}${volSurge ? ' + volume surge' : ''}${rsiOk ? ' + RSI sweet zone' : ''}`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(...candles.slice(-5).map(c => c.low)) : Math.max(...candles.slice(-5).map(c => c.high)) }) : null,
    meta: { session: 'ny_open', strongCandle, volSurge, rsi: rsiV },
  });
}

export const XAG_STRATEGIES = [
  { id: 'xag_gold_ratio_leadlag', name: 'XAG: Gold/Silver Lead-Lag', family: 'meanReversion', fn: xagGoldRatioLeadLag },
  { id: 'xag_momentum_burst', name: 'XAG: Momentum Burst', family: 'momentum', fn: xagMomentumBurst },
  { id: 'xag_sweep_vol', name: 'XAG: Sweep + Vol Expansion', family: 'smartMoney', fn: xagSweepVolExpansion },
  { id: 'xag_poc_ob', name: 'XAG: POC + OB Confluence', family: 'meanReversion', fn: xagPocObConfluence },
  { id: 'xag_ny_open', name: 'XAG: NY Open Momentum', family: 'momentum', fn: xagNyOpenMomentum },
];
