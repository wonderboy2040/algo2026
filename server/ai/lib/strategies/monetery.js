// ============================================================
// server/ai/lib/strategies/monetery.js — MONETERY ENTRY+STOP PACK
// ------------------------------------------------------------
// Ported from lab/strategies.py (39 entries) to the vote contract
// of lib/strategies/common.js. Only the genuinely NEW setups are
// here — EMA/SuperTrend/ADX/RSI/MACD/HA/OB/FVG/squeeze votes already
// exist in the 25-strategy registry. These evaluate the LAST bar
// only (no-lookahead: features masked until known) and emit
// rrLevels entry/stop/target geometry.
//   ORB15/ORB30, PDH break, CPR break, Pivot R1 break,
//   Donchian 20, Keltner break, NR7+ORB, Gap & Go,
//   RSI2 dip, VWAP pullback, PDL sweep, RSI pullback.
// ============================================================
import { atr, emaSeries, rsi } from '../indicators.js';
import { sessionFeatures, donchianChannel, keltnerBands, crossUpLevel, crossDownLevel } from '../sessionLevels.js';
import { vote, round2, rrLevels } from './common.js';

function lastIdx(arr) { return arr[arr.length - 1]; }
function prevIdx(arr) { return arr[arr.length - 2]; }
function need(arr, n) { return Array.isArray(arr) && arr.length >= n; }
function crossUpArr(arr, level) {
  if (arr.length < 2 || level == null) return false;
  return crossUpLevel(prevIdx(arr), lastIdx(arr), level);
}
function crossDownArr(arr, level) {
  if (arr.length < 2 || level == null) return false;
  return crossDownLevel(prevIdx(arr), lastIdx(arr), level);
}

function orbVoter(candles, { name, id, windowKey, weight }) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const hi = lastIdx(F[windowKey + 'h']), lo = lastIdx(F[windowKey + 'l']);
  if (hi == null || lo == null) return vote({ id, name, family: 'breakout', dir: 0, strength: 0, reasons: [`${name} forming — window not closed`] });
  const close = lastIdx(candles.map((c) => c.close));
  const up = crossUpArr(candles.map((c) => c.close), hi);
  const dn = crossDownArr(candles.map((c) => c.close), lo);
  const dir = up ? 1 : dn ? -1 : 0;
  const mid = (hi + lo) / 2;
  return vote({
    id, name, family: 'breakout', dir,
    strength: dir === 0 ? 0 : weight,
    reasons: [dir === 0 ? `Inside ${name} range ${round2(lo)}–${round2(hi)}` : `Closed ${dir === 1 ? 'above' : 'below'} ${name} (${round2(dir === 1 ? hi : lo)})`],
    levels: dir !== 0 ? rrLevels({ dir, entry: close, stop: mid }) : null,
    meta: { hi: round2(hi), lo: round2(lo), mid: round2(mid) },
  });
}
export function orb15Strategy(candles) {
  return orbVoter(candles, { id: 'monetery_orb15', name: 'ORB 15m', windowKey: 'or15', weight: 0.72 });
}
export function orb30Strategy(candles) {
  return orbVoter(candles, { id: 'monetery_orb30', name: 'ORB 30m', windowKey: 'or30', weight: 0.68 });
}

export function pdhBreakStrategy(candles) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const pdh = lastIdx(F.pdh), pdl = lastIdx(F.pdl);
  const closes = candles.map((c) => c.close);
  const dir = pdh != null && crossUpArr(closes, pdh) ? 1 : pdl != null && crossDownArr(closes, pdl) ? -1 : 0;
  const a = atr(candles, 14);
  const lo3 = Math.min(...candles.slice(-3).map((c) => c.low));
  const hi3 = Math.max(...candles.slice(-3).map((c) => c.high));
  return vote({
    id: 'monetery_pdh_break', name: 'PDH Break', family: 'breakout', dir,
    strength: dir === 0 ? 0 : 0.7,
    reasons: [dir === 0 ? 'No previous-day high/low break' : `Closed through ${dir === 1 ? 'PDH' : 'PDL'} ${round2(dir === 1 ? pdh : pdl)}`],
    levels: dir !== 0 && a ? rrLevels({ dir, entry: lastIdx(closes), stop: dir === 1 ? lo3 - 0.2 * a : hi3 + 0.2 * a }) : null,
    meta: { pdh: round2(pdh), pdl: round2(pdl) },
  });
}

export function cprBreakStrategy(candles) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const top = lastIdx(F.cprTop), bot = lastIdx(F.cprBot);
  const closes = candles.map((c) => c.close);
  const close = lastIdx(closes);
  if (top == null || bot == null || close == null) return vote({ id: 'monetery_cpr_break', name: 'CPR Break', family: 'breakout', dir: 0, strength: 0, reasons: ['CPR unavailable (no previous day)'] });
  const narrow = (top - bot) / close < 0.004;
  const dir = narrow && crossUpArr(closes, top) ? 1 : narrow && crossDownArr(closes, bot) ? -1 : 0;
  const a = atr(candles, 14);
  const lo3 = Math.min(...candles.slice(-3).map((c) => c.low));
  const hi3 = Math.max(...candles.slice(-3).map((c) => c.high));
  return vote({
    id: 'monetery_cpr_break', name: 'CPR Break', family: 'breakout', dir,
    strength: dir === 0 ? 0 : narrow ? 0.74 : 0,
    reasons: [dir === 0 ? (narrow ? 'Narrow CPR — waiting for break' : `Wide CPR (${round2((top - bot) / close * 100)}%) — no trade`) : `Narrow CPR break ${dir === 1 ? 'above' : 'below'} ${round2(dir === 1 ? top : bot)}`],
    levels: dir !== 0 && a ? rrLevels({ dir, entry: close, stop: dir === 1 ? Math.min(bot, lo3) - 0.1 * a : Math.max(bot, hi3) + 0.1 * a }) : null,
    meta: { cprTop: round2(top), cprBot: round2(bot), narrow },
  });
}

export function pivotR1Strategy(candles) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const r1 = lastIdx(F.r1), s1 = lastIdx(F.s1);
  const closes = candles.map((c) => c.close);
  const dir = r1 != null && crossUpArr(closes, r1) ? 1 : s1 != null && crossDownArr(closes, s1) ? -1 : 0;
  const a = atr(candles, 14);
  const lo3 = Math.min(...candles.slice(-3).map((c) => c.low));
  const hi3 = Math.max(...candles.slice(-3).map((c) => c.high));
  return vote({
    id: 'monetery_pivot_r1', name: 'Pivot R1 Break', family: 'breakout', dir,
    strength: dir === 0 ? 0 : 0.66,
    reasons: [dir === 0 ? 'No Pivot R1/S1 break' : `Closed through ${dir === 1 ? 'R1' : 'S1'} ${round2(dir === 1 ? r1 : s1)}`],
    levels: dir !== 0 && a ? rrLevels({ dir, entry: lastIdx(closes), stop: dir === 1 ? lo3 - 0.2 * a : hi3 + 0.2 * a }) : null,
    meta: { r1: round2(r1), s1: round2(s1) },
  });
}

export function donchianStrategy(candles) {
  if (!need(candles, 22)) return null;
  const ch = donchianChannel(candles, 20);
  if (!ch) return vote({ id: 'monetery_donchian20', name: 'Donchian 20', family: 'breakout', dir: 0, strength: 0, reasons: ['Donchian needs 20+ bars'] });
  const closes = candles.map((c) => c.close);
  const dir = crossUpArr(closes, ch.high) ? 1 : crossDownArr(closes, ch.low) ? -1 : 0;
  const lo6 = Math.min(...candles.slice(-6).map((c) => c.low));
  const hi6 = Math.max(...candles.slice(-6).map((c) => c.high));
  const a = atr(candles, 14);
  return vote({
    id: 'monetery_donchian20', name: 'Donchian 20', family: 'breakout', dir,
    strength: dir === 0 ? 0 : 0.62,
    reasons: [dir === 0 ? 'Inside Donchian 20 channel' : `Break of 20-bar ${dir === 1 ? 'high' : 'low'} ${round2(dir === 1 ? ch.high : ch.low)}`],
    levels: dir !== 0 && a ? rrLevels({ dir, entry: lastIdx(closes), stop: dir === 1 ? lo6 - 0.1 * a : hi6 + 0.1 * a }) : null,
    meta: { high: round2(ch.high), low: round2(ch.low) },
  });
}

export function keltnerStrategy(candles) {
  if (!need(candles, 22)) return null;
  const kb = keltnerBands(candles, { period: 20, mult: 1.5, atrPeriod: 10 });
  if (!kb) return vote({ id: 'monetery_keltner', name: 'Keltner Break', family: 'breakout', dir: 0, strength: 0, reasons: ['Keltner unavailable'] });
  const closes = candles.map((c) => c.close);
  const dir = crossUpArr(closes, kb.upper) ? 1 : crossDownArr(closes, kb.lower) ? -1 : 0;
  return vote({
    id: 'monetery_keltner', name: 'Keltner Break', family: 'breakout', dir,
    strength: dir === 0 ? 0 : 0.6,
    reasons: [dir === 0 ? 'Inside Keltner bands' : `Break of Keltner ${dir === 1 ? 'upper' : 'lower'} ${round2(dir === 1 ? kb.upper : kb.lower)}`],
    levels: dir !== 0 ? rrLevels({ dir, entry: lastIdx(closes), stop: kb.mid }) : null,
    meta: { upper: round2(kb.upper), lower: round2(kb.lower), mid: round2(kb.mid) },
  });
}

export function nr7OrbStrategy(candles) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const nr7 = lastIdx(F.nr7);
  const orb = orb15Strategy(candles);
  if (!orb || orb.dir === 0) return vote({ id: 'monetery_nr7_orb', name: 'NR7 + ORB', family: 'breakout', dir: 0, strength: 0, reasons: [nr7 ? 'NR7 day — waiting for ORB break' : 'No NR7 / ORB break'] });
  if (!nr7) return vote({ id: 'monetery_nr7_orb', name: 'NR7 + ORB', family: 'breakout', dir: 0, strength: 0, reasons: ['ORB break but no NR7 compression yesterday'] });
  return vote({
    id: 'monetery_nr7_orb', name: 'NR7 + ORB', family: 'breakout', dir: orb.dir,
    strength: 0.76,
    reasons: [`NR7 compression yesterday + ${orb.dir === 1 ? 'ORB high' : 'ORB low'} break`],
    levels: orb.levels, meta: orb.meta,
  });
}

export function gapAndGoStrategy(candles) {
  if (!need(candles, 12)) return null;
  const F = sessionFeatures(candles);
  const gap = lastIdx(F.gapPct);
  const closes = candles.map((c) => c.close);
  // first bar of the day must be green, gap > 0.4%, close through first-bar high
  const dayIdx = F.k.map((k, i) => (k === 0 ? i : -1)).filter((i) => i >= 0);
  const firstIdx = dayIdx.at(-1);
  if (firstIdx == null || firstIdx === 0 || gap == null || gap <= 0.4) {
    return vote({ id: 'monetery_gap_go', name: 'Gap & Go', family: 'breakout', dir: 0, strength: 0, reasons: [`Gap ${gap != null ? round2(gap) + '%' : '—'} — needs >0.4% up-gap`] });
  }
  const fb = candles[firstIdx];
  const green = fb.close > fb.open;
  const dir = green && lastIdx(closes) > fb.high ? 1 : 0;
  return vote({
    id: 'monetery_gap_go', name: 'Gap & Go', family: 'breakout', dir,
    strength: dir === 1 ? 0.64 : 0,
    reasons: [dir === 1 ? `Up-gap ${round2(gap)}% + break of first-bar high` : 'Gap-up but first bar not green / no break'],
    levels: dir === 1 ? rrLevels({ dir: 1, entry: lastIdx(closes), stop: fb.low }) : null,
    meta: { gapPct: round2(gap), firstHigh: round2(fb.high), firstLow: round2(fb.low) },
  });
}

export function rsi2DipStrategy(candles) {
  if (!need(candles, 30)) return null;
  const closes = candles.map((c) => c.close);
  const e50 = emaSeries(closes, 50).at(-1);
  // Previous bar's Wilder RSI(2) from the shared feature pack (no look-ahead)
  const F = sessionFeatures(candles);
  const prevRsi2 = F.rsi2.at(-2) ?? null;
  const last = candles.at(-1);
  const dir = prevRsi2 != null && prevRsi2 < 10 && last.close > last.open && e50 != null && last.close > e50 ? 1 : 0;
  const a = atr(candles, 14);
  return vote({
    id: 'monetery_rsi2_dip', name: 'RSI2 Dip', family: 'meanReversion', dir,
    strength: dir === 1 ? 0.58 : 0,
    reasons: [dir === 1 ? `RSI2 washout ${round2(prevRsi2)} < 10, turning up above EMA50` : `RSI2 ${round2(prevRsi2)} — no dip-buy`],
    levels: dir === 1 && a ? rrLevels({ dir: 1, entry: last.close, stop: last.close - 1.5 * a }) : null,
    meta: { rsi2Prev: round2(prevRsi2), ema50: round2(e50) },
  });
}

export function vwapPullbackStrategy(candles) {
  if (!need(candles, 20)) return null;
  // session VWAP on the IST trading day (volume-weighted; equal-weight fallback)
  const F = sessionFeatures(candles);
  const lastDay = lastIdx(F.day);
  const sess = candles.filter((_, i) => F.day[i] === lastDay);
  let pv = 0, vol = 0;
  for (const b of sess) {
    const v = Number(b.volume) || 0;
    if (v > 0) { pv += (b.high + b.low + b.close) / 3 * v; vol += v; }
  }
  const vwap = vol > 0 ? pv / vol : sess.reduce((a, b) => a + (b.high + b.low + b.close) / 3, 0) / sess.length;
  const last = candles.at(-1);
  const prev = candles.at(-2);
  const dir = last.low <= vwap * 1.0008 && last.close > vwap && last.close > last.open && prev.close <= vwap ? 1 : 0;
  const a = atr(candles, 14);
  return vote({
    id: 'monetery_vwap_pullback', name: 'VWAP Pullback', family: 'meanReversion', dir,
    strength: dir === 1 ? 0.6 : 0,
    reasons: [dir === 1 ? `Touched VWAP ${round2(vwap)} and reclaimed` : `VWAP ${round2(vwap)} — no pullback reclaim`],
    levels: dir === 1 && a ? rrLevels({ dir: 1, entry: last.close, stop: Math.min(last.low, candles.at(-3)?.low ?? last.low) - 0.2 * a }) : null,
    meta: { vwap: round2(vwap) },
  });
}

export function pdlSweepStrategy(candles) {
  if (!need(candles, 20)) return null;
  const F = sessionFeatures(candles);
  const pdl = lastIdx(F.pdl), pdh = lastIdx(F.pdh);
  const last = candles.at(-1);
  const dir = pdl != null && last.low < pdl && last.close > pdl ? 1 : pdh != null && last.high > pdh && last.close < pdh ? -1 : 0;
  const a = atr(candles, 14);
  return vote({
    id: 'monetery_pdl_sweep', name: 'PDH/PDL Sweep', family: 'smartMoney', dir,
    strength: dir === 0 ? 0 : 0.62,
    reasons: [dir === 0 ? 'No previous-day level sweep' : dir === 1 ? `PDL ${round2(pdl)} swept, closed back above` : `PDH ${round2(pdh)} swept, closed back below`],
    levels: dir !== 0 && a ? rrLevels({ dir, entry: last.close, stop: dir === 1 ? last.low - 0.1 * a : last.high + 0.1 * a }) : null,
    meta: { pdh: round2(pdh), pdl: round2(pdl) },
  });
}

export function rsiPullbackStrategy(candles) {
  if (!need(candles, 30)) return null;
  const closes = candles.map((c) => c.close);
  const r = rsi(closes, 14);
  if (r == null) return vote({ id: 'monetery_rsi_pullback', name: 'RSI Pullback', family: 'meanReversion', dir: 0, strength: 0, reasons: ['RSI unavailable'] });
  // previous 6-bar RSI min < 40 and current RSI crossing 50 up
  const rsiArr = [];
  for (let i = 0; i < closes.length; i++) rsiArr.push(rsi(closes.slice(0, i + 1), 14));
  const prevMin = Math.min(...rsiArr.slice(-7, -1).filter((v) => v != null));
  const prevRsi = rsiArr.at(-2) ?? null;
  const dir = prevRsi != null && prevRsi <= 50 && r > 50 && prevMin < 40 ? 1 : 0;
  const a = atr(candles, 14);
  const lo6 = Math.min(...candles.slice(-6).map((c) => c.low));
  return vote({
    id: 'monetery_rsi_pullback', name: 'RSI Pullback', family: 'meanReversion', dir,
    strength: dir === 1 ? 0.58 : 0,
    reasons: [dir === 1 ? `RSI ${round2(r)} crossed 50 after dip to ${round2(prevMin)}` : `RSI ${round2(r)} — no pullback cross`],
    levels: dir === 1 && a ? rrLevels({ dir: 1, entry: lastIdx(closes), stop: lo6 - 0.1 * a }) : null,
    meta: { rsi: round2(r), prevMin: round2(prevMin) },
  });
}

export function flagStrategy(candles) {
  if (!need(candles, 12)) return null;
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high), lows = candles.map((c) => c.low);
  const a = atr(candles, 14);
  if (!(a > 0)) return vote({ id: 'monetery_flag', name: 'Bull Flag', family: 'breakout', dir: 0, strength: 0, reasons: ['ATR unavailable'] });
  const poleTop = closes.at(-6), poleBot = closes.at(-11);
  if (poleTop == null || poleBot == null) return null;
  const pole = poleTop - poleBot;
  const flagHigh = Math.max(...highs.slice(-5, -1));
  const flagLow = Math.min(...lows.slice(-5, -1));
  const ok = pole > 2 * a && (flagHigh - flagLow) < 0.8 * a && flagLow > poleBot + 0.5 * pole;
  const dir = ok && closes.at(-1) > flagHigh ? 1 : 0;
  return vote({
    id: 'monetery_flag', name: 'Bull Flag', family: 'breakout', dir,
    strength: dir === 1 ? 0.6 : 0,
    reasons: [dir === 1 ? `Pole ${(pole / a).toFixed(1)}×ATR + tight flag break` : ok ? 'Flag formed — waiting for break' : 'No pole + tight flag'],
    levels: dir === 1 ? rrLevels({ dir: 1, entry: closes.at(-1), stop: flagLow - 0.1 * a }) : null,
    meta: { poleAtr: round2(pole / a), flagHigh: round2(flagHigh), flagLow: round2(flagLow) },
  });
}

export const MONETERY_STRATEGIES = [
  { id: 'monetery_orb15', name: 'ORB 15m', family: 'breakout', fn: orb15Strategy },
  { id: 'monetery_orb30', name: 'ORB 30m', family: 'breakout', fn: orb30Strategy },
  { id: 'monetery_pdh_break', name: 'PDH Break', family: 'breakout', fn: pdhBreakStrategy },
  { id: 'monetery_cpr_break', name: 'CPR Break', family: 'breakout', fn: cprBreakStrategy },
  { id: 'monetery_pivot_r1', name: 'Pivot R1 Break', family: 'breakout', fn: pivotR1Strategy },
  { id: 'monetery_donchian20', name: 'Donchian 20', family: 'breakout', fn: donchianStrategy },
  { id: 'monetery_keltner', name: 'Keltner Break', family: 'breakout', fn: keltnerStrategy },
  { id: 'monetery_nr7_orb', name: 'NR7 + ORB', family: 'breakout', fn: nr7OrbStrategy },
  { id: 'monetery_gap_go', name: 'Gap & Go', family: 'breakout', fn: gapAndGoStrategy },
  { id: 'monetery_flag', name: 'Bull Flag', family: 'breakout', fn: flagStrategy },
  { id: 'monetery_rsi2_dip', name: 'RSI2 Dip', family: 'meanReversion', fn: rsi2DipStrategy },
  { id: 'monetery_vwap_pullback', name: 'VWAP Pullback', family: 'meanReversion', fn: vwapPullbackStrategy },
  { id: 'monetery_rsi_pullback', name: 'RSI Pullback', family: 'meanReversion', fn: rsiPullbackStrategy },
  { id: 'monetery_pdl_sweep', name: 'PDH/PDL Sweep', family: 'smartMoney', fn: pdlSweepStrategy },
];

/** Evaluate the Monetery pack only (last-bar voters). Returns consensus. */
export function evaluateMoneteryStrategies(candlesIn) {
  const candles = Array.isArray(candlesIn) ? candlesIn : [];
  if (candles.length < 20) {
    return { ok: false, reason: `insufficient candles (${candles.length}/20)`, votes: [], readyCount: 0, totalStrategies: MONETERY_STRATEGIES.length, dir: 0, confidence: 0, agreement: 0, topDrivers: [] };
  }
  const votes = [];
  for (const s of MONETERY_STRATEGIES) {
    try {
      const v = s.fn(candles);
      if (v && v.ready === true) votes.push({ ...v, id: v.id || s.id, name: v.name || s.name, family: v.family || s.family });
    } catch { /* one bad voter must not take the board down */ }
  }
  const directional = votes.filter((v) => v.dir !== 0);
  const bull = directional.filter((v) => v.dir === 1).reduce((a, v) => a + v.strength, 0);
  const bear = directional.filter((v) => v.dir === -1).reduce((a, v) => a + v.strength, 0);
  const total = bull + bear;
  const dir = total > 0 && (bull - bear) / total >= 0.3 ? 1 : total > 0 && (bear - bull) / total >= 0.3 ? -1 : 0;
  const agreement = total > 0 ? Math.max(bull, bear) / total : 0;
  return {
    ok: votes.length > 0,
    votes,
    readyCount: votes.length,
    totalStrategies: MONETERY_STRATEGIES.length,
    dir,
    confidence: dir !== 0 ? Math.round(Math.min(100, agreement * 100)) : 0,
    agreement: round2(agreement),
    topDrivers: directional.sort((a, b) => b.strength - a.strength).slice(0, 4).map((v) => ({ name: v.name, dir: v.dir, strength: v.strength })),
    levels: dir !== 0 ? (directional.find((v) => v.levels)?.levels ?? null) : null,
  };
}

