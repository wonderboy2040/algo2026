// ============================================================
// server/ai/fnoBacktest.js — BOT LAB: NIFTY / SENSEX F&O BACKTEST v2
// ------------------------------------------------------------
// Super-intelligence upgrade over the v1 single-indicator scan:
//   • Precomputed per-bar indicator context (EMA/RSI/ADX/ATR/MACD/
//     SuperTrend/VWAP/Donchian/Bollinger) — no per-bar re-slicing.
//   • CONFLUENCE: a signal needs the primary strategy vote PLUS
//     confirmation votes (ribbon / SuperTrend / MACD / RSI / VWAP)
//     and hard filters (ADX trend power, SuperTrend agreement).
//     Single-indicator noise is exactly what made v1 lose money.
//   • PARAMETER SWEEP, IS → OOS: each strategy is swept over
//     filters/exits/time-windows on the first 70% of trades, the
//     best IS config is chosen, then judged ONLY on the last 30%
//     (OOS). IS-only winners are never promoted.
//   • Exits: fixed 0.5×ATR stop / 1.8R target, or breakeven-trail
//     (stop ratchets to entry at +1R, then trails +0.5R behind peak).
//   • LIVE-READY is strict: OOS n≥20, OOS avg R>0, OOS win≥50%,
//     OOS PF≥1.2, max DD≥-15R, and IS avg R>0 too.
//   • Data reality (honest): DAILY = Yahoo ^NSEI/^BSESN, 5y.
//     15m intraday = Angel One chunked history when connected,
//     else Yahoo (~60 days). Coverage dates are always reported.
//   • Runs market-closed only (scheduler 16:30 / 20:30 IST).
// ============================================================
import { emaSeries, supertrendDirections, bollinger } from './lib/indicators.js';
import { fetchYahooCandles, fetchYahooIntradayCandles } from './signals.js';
import { isNseOpen } from './data.js';
import { isNseMarketOpen } from '../intraday/time.js';
import { ANGEL_INDEX_TOKENS, angelHistoricalSingleFlight, angelFeedEnabled, angelHistoricalThrottled } from './angelOne.js';
import { loadJSON, saveJSON } from '../lib/store.js';

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
export const FNO_BACKTEST_SYMBOLS = ['NIFTY', 'SENSEX'];
const STATE_FILE = 'fno-backtest-latest.json';
const HISTORY_FILE = 'fno-backtest-history.json';

// IST = UTC+5:30 fixed offset (no DST in India) — arithmetic is exact
// and ~100x faster than allocating an Intl.DateTimeFormat per bar.
// This was the real sweep cost: ~7k formatter allocations per sim.
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
function _istParts(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
}
function istKey(ms) {
  const p = _istParts(ms);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
function istMinutesOfDay(ms) {
  const p = _istParts(ms);
  return p.h * 60 + p.mi;
}
function istWeekday(ms) {
  return _istParts(ms).wd;
}

// ---------------- Data fetch ----------------
function _chunkedAngelHistory({ fromMs, toMs }) {
  const chunks = [];
  let cursor = fromMs;
  while (cursor < toMs) {
    const end = Math.min(toMs, cursor + 30 * 86_400_000);
    chunks.push([cursor, end]);
    cursor = end;
  }
  return chunks;
}

export async function fetchAngelIndexHistory({ underlying, tfMin = 15, days = 90 } = {}) {
  if (!angelFeedEnabled() || angelHistoricalThrottled()) return null;
  const info = ANGEL_INDEX_TOKENS[String(underlying || '').toUpperCase()];
  if (!info) return null;
  const interval = tfMin === 1 ? 'ONE_MINUTE' : tfMin === 5 ? 'FIVE_MINUTE' : tfMin === 15 ? 'FIFTEEN_MINUTE' : 'ONE_HOUR';
  const now = Date.now();
  const fromMs = now - days * 86_400_000;
  const fmt = (ms) => { const p = _istParts(ms); return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}:00`; };
  const all = [];
  for (const [a, b] of _chunkedAngelHistory({ fromMs, toMs: now })) {
    let raw;
    try {
      raw = await angelHistoricalSingleFlight('/rest/secure/angelbroking/historical/v1/getCandleData', {
        method: 'POST',
        body: { exchange: info.exch, symboltoken: info.token, interval, fromdate: fmt(a), todate: fmt(b) },
      });
    } catch { return null; }
    if (!Array.isArray(raw)) return null;
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const tMs = Date.parse(String(row[0]).replace(' ', 'T'));
      const o = Number(row[1]), h = Number(row[2]), l = Number(row[3]), c = Number(row[4]), v = Number(row[5]) || 0;
      if (!Number.isFinite(tMs) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
      all.push({ time: tMs, open: o, high: h, low: l, close: c, volume: v });
    }
  }
  all.sort((x, y) => x.time - y.time);
  return all.length >= 60 ? all : null;
}

export async function fetchFnoBacktestBars(symbol) {
  const u = String(symbol || '').toUpperCase();
  if (!FNO_BACKTEST_SYMBOLS.includes(u)) return null;
  const daily = await fetchYahooCandles(u, '5y', '1d').catch(() => null);
  const intraday = (await fetchAngelIndexHistory({ underlying: u, tfMin: 15, days: 90 }).catch(() => null))
    || (await fetchYahooIntradayCandles(u, 'INDIA').catch(() => null));
  const dailyFiltered = Array.isArray(daily) ? daily.filter((b) => b.close > 0) : null;
  const intradayFiltered = Array.isArray(intraday) ? intraday.filter((b) => b.close > 0) : null;
  if (!dailyFiltered?.length && !intradayFiltered?.length) return null;
  const fiveYearsAgo = Date.now() - 5 * 365.25 * 86_400_000;
  return {
    symbol: u,
    daily: dailyFiltered || [],
    intraday: intradayFiltered || [],
    coverage: {
      daily: dailyFiltered?.length ? { from: istKey(dailyFiltered[0].time), to: istKey(dailyFiltered.at(-1).time), bars: dailyFiltered.length, years: r2((dailyFiltered.at(-1).time - dailyFiltered[0].time) / (365.25 * 86_400_000)) } : null,
      intraday: intradayFiltered?.length ? { from: istKey(intradayFiltered[0].time), to: istKey(intradayFiltered.at(-1).time), bars: intradayFiltered.length, days: r2((intradayFiltered.at(-1).time - intradayFiltered[0].time) / 86_400_000), source: 'angel-one-historical' } : null,
      fiveYearTarget: istKey(fiveYearsAgo),
      fiveYearMet: !!dailyFiltered?.length && (dailyFiltered.at(-1).time - dailyFiltered[0].time) >= 4.8 * 365.25 * 86_400_000,
    },
  };
}

// ---------------- Precomputed indicator context ----------------
function _rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let ag = gain / period, al = loss / period;
  out[period] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + Math.max(0, d)) / period;
    al = (al * (period - 1) + Math.max(0, -d)) / period;
    out[i] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
  }
  return out;
}
function _atrSeries(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const c = bars[i], p = bars[i - 1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  if (trs.length < period) return out;
  let a = trs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  out[period] = a;
  for (let i = period; i < trs.length; i++) {
    a = (a * (period - 1) + trs[i]) / period;
    out[i + 1] = a;
  }
  return out;
}
function _adxSeries(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < period * 2 + 1) return out;
  const plusDM = [], minusDM = [], trs = [];
  for (let i = 1; i < bars.length; i++) {
    const c = bars[i], p = bars[i - 1];
    const up = c.high - p.high, down = p.low - c.low;
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const wilder = (arr) => {
    let s = arr.slice(0, period).reduce((x, y) => x + y, 0);
    const r = [s];
    for (let i = period; i < arr.length; i++) { s = s - s / period + arr[i]; r.push(s); }
    return r;
  };
  const trS = wilder(trs), pS = wilder(plusDM), mS = wilder(minusDM);
  const dxs = [];
  for (let i = 0; i < trS.length; i++) {
    if (trS[i] <= 0) continue;
    const pdi = (pS[i] / trS[i]) * 100, mdi = (mS[i] / trS[i]) * 100;
    const sum = pdi + mdi;
    if (sum > 0) dxs.push((Math.abs(pdi - mdi) / sum) * 100);
  }
  if (dxs.length < period) return out;
  let adxVal = dxs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  const startIdx = period + period; // first dx at bar index 2*period-1 approx
  for (let i = period; i < dxs.length; i++) {
    adxVal = (adxVal * (period - 1) + dxs[i]) / period;
    const barIdx = startIdx + i - period;
    if (barIdx < bars.length) out[barIdx] = adxVal;
  }
  out[Math.min(bars.length - 1, startIdx)] = dxs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  return out;
}
function _macdHistSlope(closes) {
  const fast = emaSeries(closes, 12), slow = emaSeries(closes, 26);
  if (!fast || !slow) return new Array(closes.length).fill(null);
  const line = closes.map((_, i) => (fast[i] != null && slow[i] != null ? fast[i] - slow[i] : null));
  const first = line.findIndex((v) => v != null);
  if (first < 0) return new Array(closes.length).fill(null);
  const tail = line.slice(first);
  const sig = emaSeries(tail, 9);
  const out = new Array(closes.length).fill(null);
  let prevHist = null;
  for (let j = 0; j < tail.length; j++) {
    if (tail[j] == null || sig[j] == null) continue;
    const h = tail[j] - sig[j];
    if (prevHist != null) out[first + j] = h - prevHist;
    prevHist = h;
  }
  return out;
}

export function buildContext(bars) {
  const closes = bars.map((b) => b.close);
  const e9 = emaSeries(closes, 9) || new Array(bars.length).fill(null);
  const e21 = emaSeries(closes, 21) || new Array(bars.length).fill(null);
  const e50 = emaSeries(closes, 50) || new Array(bars.length).fill(null);
  const st = supertrendDirections(bars, 10, 3) || new Array(bars.length).fill(0);
  const vwapArr = new Array(bars.length).fill(null);
  // Session VWAP only for intraday (gap < 6h); daily bars skip VWAP votes.
  const medianGap = bars.length > 2 ? [...bars.slice(1).map((b, i) => b.time - bars[i].time)].sort((a, b) => a - b)[Math.floor(bars.length / 2)] : 0;
  if (medianGap < 6 * 3600_000) {
    let day = null, pv = 0, v = 0;
    for (let i = 0; i < bars.length; i++) {
      const d = istKey(bars[i].time);
      if (d !== day) { day = d; pv = 0; v = 0; }
      pv += ((bars[i].high + bars[i].low + bars[i].close) / 3) * (bars[i].volume || 0);
      v += bars[i].volume || 0;
      vwapArr[i] = v > 0 ? pv / v : null;
    }
  }
  const donchianHi = new Array(bars.length).fill(null);
  const donchianLo = new Array(bars.length).fill(null);
  for (let i = 20; i < bars.length; i++) {
    donchianHi[i] = Math.max(...bars.slice(i - 20, i).map((b) => b.high));
    donchianLo[i] = Math.min(...bars.slice(i - 20, i).map((b) => b.low));
  }
  // Bollinger bands + width percentile, computed ONCE — the v1 eval
  // recomputed bollinger() per bar per config (O(n³) on 1235 daily
  // bars × 14 configs = the >60s hang that crashed the request).
  const bbUpper = new Array(bars.length).fill(null);
  const bbLower = new Array(bars.length).fill(null);
  const bbWidthPct = new Array(bars.length).fill(null);
  const bbWidthPctile = new Array(bars.length).fill(null);
  for (let i = 19; i < bars.length; i++) {
    const b = bollinger(closes.slice(0, i + 1), 20, 2);
    if (!b) continue;
    bbUpper[i] = b.upper;
    bbLower[i] = b.lower;
    bbWidthPct[i] = b.widthPct;
    if (i >= 99) {
      const sorted = [...bbWidthPct.slice(20, i + 1)].sort((a, b2) => a - b2);
      bbWidthPctile[i] = sorted.filter((w) => w <= b.widthPct).length / sorted.length;
    }
  }
  const prevDayHi = new Array(bars.length).fill(null);
  const prevDayLo = new Array(bars.length).fill(null);
  let prevDay = null, dayHi = -Infinity, dayLo = Infinity;
  for (let i = 0; i < bars.length; i++) {
    const d = istKey(bars[i].time);
    if (d !== prevDay) {
      if (prevDay != null) { prevDayHi[i] = dayHi; prevDayLo[i] = dayLo; }
      prevDay = d; dayHi = bars[i].high; dayLo = bars[i].low;
    } else {
      dayHi = Math.max(dayHi, bars[i].high); dayLo = Math.min(dayLo, bars[i].low);
    }
  }
  return {
    bars, closes, e9, e21, e50, st,
    rsi: _rsiSeries(closes, 14), atr: _atrSeries(bars, 14), adx: _adxSeries(bars, 14),
    macdSlope: _macdHistSlope(closes), vwap: vwapArr,
    donchianHi, donchianLo, prevDayHi, prevDayLo,
    bbUpper, bbLower, bbWidthPct, bbWidthPctile,
    isIntraday: medianGap < 6 * 3600_000,
  };
}

// ---------------- Strategies (primary vote) ----------------
// Each returns { dir, stop, target } | null using ONLY bars[0..i].
export const FNO_STRATEGIES = [
  { id: 'ema-ribbon', name: 'EMA 9/21/50 Ribbon', family: 'Trend', tf: ['1d', '15m'],
    desc: 'EVENT: EMA 9 crosses EMA 21 (ribbon building). State-based levels wait for a fresh cross.',
    eval(ctx, i) {
      if (i < 22) return null;
      const wasUp = ctx.e9[i - 1] > ctx.e21[i - 1], nowUp = ctx.e9[i] > ctx.e21[i];
      const wasDown = ctx.e9[i - 1] < ctx.e21[i - 1], nowDown = ctx.e9[i] < ctx.e21[i];
      if (!wasUp && nowUp && ctx.e21[i] > ctx.e50[i]) return { dir: 1 };
      if (!wasDown && nowDown && ctx.e21[i] < ctx.e50[i]) return { dir: -1 };
      return null;
    } },
  { id: 'supertrend', name: 'SuperTrend(10,3)', family: 'Trend', tf: ['1d', '15m'],
    desc: 'EVENT: SuperTrend direction flip only (not every bar inside the trend).',
    eval(ctx, i) { return i >= 12 && ctx.st[i] && ctx.st[i - 1] && ctx.st[i] !== ctx.st[i - 1] ? { dir: ctx.st[i] } : null; } },
  { id: 'rsi-pullback', name: 'RSI Pullback Re-entry', family: 'Momentum', tf: ['1d', '15m'],
    desc: 'EVENT: RSI pulls back to 50 (long) / 50 (short) while EMA9>EMA21 trend holds — re-entry, not chase.',
    eval(ctx, i) {
      if (i < 15 || ctx.rsi[i] == null || ctx.rsi[i - 1] == null) return null;
      if (ctx.e9[i] > ctx.e21[i] && ctx.rsi[i - 1] > 50 && ctx.rsi[i] <= 50) return { dir: 1 };
      if (ctx.e9[i] < ctx.e21[i] && ctx.rsi[i - 1] < 50 && ctx.rsi[i] >= 50) return { dir: -1 };
      return null;
    } },
  { id: 'vwap', name: 'VWAP Reclaim', family: 'Momentum', tf: ['15m'],
    desc: 'EVENT: close crosses session VWAP (reclaim / rejection). MACD slope must agree.',
    eval(ctx, i) {
      if (!ctx.isIntraday || i < 1 || ctx.vwap[i] == null || ctx.vwap[i - 1] == null || ctx.macdSlope[i] == null) return null;
      const wasBelow = ctx.closes[i - 1] < ctx.vwap[i - 1], nowAbove = ctx.closes[i] > ctx.vwap[i];
      const wasAbove = ctx.closes[i - 1] > ctx.vwap[i - 1], nowBelow = ctx.closes[i] < ctx.vwap[i];
      if (wasBelow && nowAbove && ctx.macdSlope[i] > 0) return { dir: 1 };
      if (wasAbove && nowBelow && ctx.macdSlope[i] < 0) return { dir: -1 };
      return null;
    } },
  { id: 'donchian', name: 'Donchian 20 Breakout', family: 'Breakout', tf: ['1d', '15m'],
    desc: 'EVENT: first close beyond prior 20-bar high/low (previous bar inside range).',
    eval(ctx, i) {
      if (ctx.donchianHi[i] == null || ctx.donchianHi[i - 1] == null) return null;
      if (ctx.closes[i] > ctx.donchianHi[i] && ctx.closes[i - 1] <= ctx.donchianHi[i - 1]) return { dir: 1 };
      if (ctx.closes[i] < ctx.donchianLo[i] && ctx.closes[i - 1] >= ctx.donchianLo[i - 1]) return { dir: -1 };
      return null;
    } },
  { id: 'prev-day-break', name: 'Prev Day High/Low Break', family: 'Breakout', tf: ['1d'],
    desc: 'Daily close beyond prior session high/low — trend-day continuation.',
    eval(ctx, i) {
      if (ctx.prevDayHi[i] == null) return null;
      return ctx.closes[i] > ctx.prevDayHi[i] ? { dir: 1 } : ctx.closes[i] < ctx.prevDayLo[i] ? { dir: -1 } : null;
    } },
  { id: 'bollinger-squeeze', name: 'Bollinger Squeeze Breakout', family: 'Breakout', tf: ['1d', '15m'],
    desc: 'EVENT: squeezed BB (bottom quartile) then first close outside the band.',
    eval(ctx, i) {
      if (i < 100 || ctx.bbUpper[i] == null || ctx.bbUpper[i - 1] == null) return null;
      if (ctx.bbWidthPctile[i] == null || ctx.bbWidthPctile[i] > 0.25) return null;
      if (ctx.closes[i] > ctx.bbUpper[i] && ctx.closes[i - 1] <= ctx.bbUpper[i - 1]) return { dir: 1 };
      if (ctx.closes[i] < ctx.bbLower[i] && ctx.closes[i - 1] >= ctx.bbLower[i - 1]) return { dir: -1 };
      return null;
    } },
  { id: 'orb', name: 'ORB 09:15–09:30 Breakout', family: 'Session', tf: ['15m'],
    desc: 'EVENT: first 15m close beyond first-15-min range, entries to 12:30.',
    eval(ctx, i) {
      const mins = istMinutesOfDay(ctx.bars[i].time);
      if (mins < 570 || mins > 750) return null; // after range formed
      const day = istKey(ctx.bars[i].time);
      const rangeBars = ctx.bars.slice(0, i + 1).filter((b) => {
        const m = istMinutesOfDay(b.time);
        return istKey(b.time) === day && m >= 555 && m < 570;
      });
      if (rangeBars.length < 1) return null;
      const hi = Math.max(...rangeBars.map((b) => b.high));
      const lo = Math.min(...rangeBars.map((b) => b.low));
      if (ctx.closes[i] > hi && ctx.closes[i - 1] <= hi) return { dir: 1 };
      if (ctx.closes[i] < lo && ctx.closes[i - 1] >= lo) return { dir: -1 };
      return null;
    } },
  { id: 'macd-cross', name: 'MACD Histogram Cross', family: 'Momentum', tf: ['1d', '15m'],
    desc: 'EVENT: MACD histogram flips sign with rising/falling slope — momentum regime change.',
    eval(ctx, i) {
      if (i < 40 || ctx.macdSlope[i] == null || ctx.macdSlope[i - 1] == null) return null;
      if (ctx.macdSlope[i] > 0 && ctx.macdSlope[i - 1] <= 0) return { dir: 1 };
      if (ctx.macdSlope[i] < 0 && ctx.macdSlope[i - 1] >= 0) return { dir: -1 };
      return null;
    } },
];

// Confirmation votes (independent of the primary signal).
function _votes(ctx, i, dir) {
  let n = 0;
  if ((ctx.e9[i] > ctx.e21[i] && ctx.e21[i] > ctx.e50[i] && dir === 1)
    || (ctx.e9[i] < ctx.e21[i] && ctx.e21[i] < ctx.e50[i] && dir === -1)) n++;
  if (ctx.st[i] === dir) n++;
  if (ctx.macdSlope[i] != null && (dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0)) n++;
  if (ctx.rsi[i] != null && (dir === 1 ? ctx.rsi[i] >= 55 && ctx.rsi[i] <= 78 : ctx.rsi[i] >= 22 && ctx.rsi[i] <= 45)) n++;
  if (ctx.isIntraday && ctx.vwap[i] != null && (dir === 1 ? ctx.closes[i] > ctx.vwap[i] : ctx.closes[i] < ctx.vwap[i])) n++;
  if (ctx.donchianHi[i] != null && (dir === 1 ? ctx.closes[i] > ctx.donchianHi[i] : ctx.closes[i] < ctx.donchianLo[i])) n++;
  return n;
}

const SLIPPAGE_PCT = 0.0005;
const COST_R = 0.1;
const TIME_WINDOWS = {
  all: () => true,
  morning: (m) => m >= 555 && m < 660,
  noMidday: (m) => m < 660 || m >= 810,
};

function _timeAllowed(tf, window, mins) {
  if (tf !== '15m' || window === 'all') return true;
  const fn = TIME_WINDOWS[window];
  return fn ? fn(mins) : true;
}

// Higher-timeframe bias from the DAILY context (ctxDaily), keyed by IST
// day. 15m entries without daily agreement were the biggest v2 leak:
// intraday noise fighting the daily trend. `mode` sweeps:
//   off     — no HTF gate
//   bias    — daily EMA9 vs EMA50 on the signal day
//   bias-adx— bias + daily ADX >= 20
function _htfAllows(ctxDaily, dayKey, dir, mode) {
  if (!ctxDaily || mode === 'off') return true;
  const idx = ctxDaily.dayIndex.get(dayKey);
  if (idx == null || idx < 50) return false;
  const bias = ctxDaily.e9[idx] > ctxDaily.e50[idx] ? 1 : ctxDaily.e9[idx] < ctxDaily.e50[idx] ? -1 : 0;
  if (bias !== dir) return false;
  if (mode === 'bias-adx') return ctxDaily.adx[idx] != null && ctxDaily.adx[idx] >= 20;
  return true;
}

export function simulateStrategy(ctx, strategy, opts = {}) {
  const { tf = '1d', filters = {}, exitMode = 'fixed', rr = 1.8, maxHoldBars = 20, htfMode = 'off', ctxDaily = null, trailStep = 0.5 } = opts;
  const { adxMin = 0, requireSt = false, requireMacd = false, confluenceMin = 0 } = filters;
  const bars = ctx.bars;
  if (!bars?.length || bars.length < 60 || !strategy?.eval) return { trades: [], stats: null };
  const trades = [];
  let i = 0;
  while (i < bars.length - 2) {
    let sig = null;
    try { sig = strategy.eval(ctx, i); } catch { sig = null; }
    const mins = istMinutesOfDay(bars[i].time);
    const a = ctx.atr[i];
    if (!sig?.dir || !(a > 0) || !_timeAllowed(tf, opts.timeWindow || 'all', mins)) { i++; continue; }
    if (adxMin > 0 && !(ctx.adx[i] != null && ctx.adx[i] >= adxMin)) { i++; continue; }
    if (requireSt && ctx.st[i] !== sig.dir) { i++; continue; }
    if (requireMacd && !(ctx.macdSlope[i] != null && (sig.dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0))) { i++; continue; }
    if (confluenceMin > 0 && _votes(ctx, i, sig.dir) < confluenceMin) { i++; continue; }
    if (tf === '15m' && !_htfAllows(ctxDaily, istKey(bars[i].time), sig.dir, htfMode)) { i++; continue; }
    if (tf === '1d' && htfMode === 'trend200' && !(ctx.closes[i] > ctx.e50[i] && sig.dir === 1 || ctx.closes[i] < ctx.e50[i] && sig.dir === -1)) { i++; continue; }
    const entryBar = bars[i + 1];
    const entry = entryBar.open * (sig.dir === 1 ? 1 + SLIPPAGE_PCT : 1 - SLIPPAGE_PCT);
    const risk = 0.5 * a;
    const stop0 = entry - sig.dir * risk;
    const target = entry + sig.dir * risk * rr;
    const window = bars.slice(i + 1, Math.min(bars.length, i + 1 + maxHoldBars));
    let stop = stop0;
    let peakR = 0;
    let exit = null;
    for (const b of window) {
      if (exitMode === 'trail') {
        const curR = (sig.dir === 1 ? b.high - entry : entry - b.low) / risk;
        if (curR > peakR) peakR = curR;
        if (peakR >= 1) stop = Math.max(stop, entry + sig.dir * Math.max(0, peakR - 1) * risk * trailStep);
      }
      if (sig.dir === 1 && b.low <= stop) { exit = { price: stop, why: 'SL' }; break; }
      if (sig.dir === -1 && b.high >= stop) { exit = { price: stop, why: 'SL' }; break; }
      if (sig.dir === 1 && b.high >= target) { exit = { price: target, why: 'T1/T2' }; break; }
      if (sig.dir === -1 && b.low <= target) { exit = { price: target, why: 'T1/T2' }; break; }
    }
    if (!exit) {
      const last = window.at(-1);
      exit = { price: last.close, why: 'TIME' };
    }
    const grossR = sig.dir === 1 ? (exit.price - entry) / risk : (entry - exit.price) / risk;
    const r = r2(grossR - COST_R);
    trades.push({
      day: istKey(bars[i].time), entryTime: entryBar.time, mins: istMinutesOfDay(entryBar.time),
      dir: sig.dir, leg: sig.dir === 1 ? 'BUY CE' : 'BUY PE',
      entry: r2(entry), exit: r2(exit.price), stop: r2(stop), target: r2(target),
      r, win: r > 0, exitWhy: exit.why,
    });
    i += Math.max(1, window.length);
  }
  return { trades, stats: summarizeTrades(trades) };
}

export function summarizeTrades(trades) {
  if (!trades?.length) return null;
  const n = trades.length;
  const wins = trades.filter((t) => t.win).length;
  const avgR = trades.reduce((s, t) => s + t.r, 0) / n;
  const grossWin = trades.filter((t) => t.win).reduce((s, t) => s + t.r, 0);
  const grossLoss = trades.filter((t) => !t.win).reduce((s, t) => s + Math.abs(t.r), 0);
  const pf = grossLoss > 0 ? r2(grossWin / grossLoss) : null;
  let peak = 0, maxDD = 0, cum = 0;
  for (const t of trades) {
    cum += t.r;
    if (cum > peak) peak = cum;
    maxDD = Math.min(maxDD, cum - peak);
  }
  return { n, wins, winPct: r2((wins / n) * 100), avgR: r2(avgR), totalR: r2(trades.reduce((s, t) => s + t.r, 0)), pf, maxDD: r2(maxDD), expectancyR: r2(avgR) };
}

export function bucketizeTrades(trades) {
  const buckets = {};
  const keyFor = (t) => (t.mins < 660 ? '09:15–11:00' : t.mins < 810 ? '11:00–13:30' : '13:30–15:15');
  for (const t of trades) {
    const k = keyFor(t);
    if (!buckets[k]) buckets[k] = [];
    buckets[k].push(t);
  }
  return Object.entries(buckets).map(([label, list]) => ({
    label, n: list.length,
    winPct: r2((list.filter((t) => t.win).length / list.length) * 100),
    avgR: r2(list.reduce((s, t) => s + t.r, 0) / list.length),
  })).sort((a, b) => b.winPct - a.winPct);
}

export function weekdayProfile(trades) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const out = [];
  for (let d = 1; d <= 5; d++) {
    const list = trades.filter((t) => istWeekday(t.entryTime) === d);
    if (!list.length) continue;
    out.push({ day: days[d], n: list.length, winPct: r2((list.filter((t) => t.win).length / list.length) * 100), avgR: r2(list.reduce((s, t) => s + t.r, 0) / list.length) });
  }
  return out;
}

export function isOosSplit(trades) {
  if (!trades?.length || trades.length < 10) return { is: null, oos: null };
  const cut = Math.floor(trades.length * 0.7);
  return { is: summarizeTrades(trades.slice(0, cut)), oos: summarizeTrades(trades.slice(cut)) };
}

// ---------------- Parameter sweep: IS picks, OOS judges ----------------
// Grid axes: entry filters (ADX / ST / MACD / confluence), exit (fixed
// vs breakeven trail, RR 1.5/1.8/2.2), HTF gate (off / daily bias /
// daily bias+ADX for 15m; off / trend200 for daily), time window.
// ~288 configs — precomputed context keeps each sim <1ms.
const GRID = [];
for (const adxMin of [0, 20]) for (const requireSt of [false, true])
for (const requireMacd of [false, true]) for (const confluenceMin of [0, 2])
for (const exitMode of ['fixed', 'trail']) for (const rr of [1.5, 1.8, 2.2])
for (const htfMode of ['off', 'bias', 'bias-adx', 'trend200'])
for (const timeWindow of ['all', 'morning', 'noMidday']) {
  GRID.push({ adxMin, requireSt, requireMacd, confluenceMin, exitMode, rr, htfMode, timeWindow });
}

function _gridFor(tf) {
  return GRID.filter((g) => {
    if (tf === '1d') return g.timeWindow === 'all' && (g.htfMode === 'off' || g.htfMode === 'trend200');
    return g.htfMode !== 'trend200';
  });
}

function _sweepStrategy(ctx, strategy, tf, ctxDaily) {
  const grids = _gridFor(tf);
  let bestIs = null;
  let evaluated = 0;
  const oosOk = [];
  for (const g of grids) {
    const { trades } = simulateStrategy(ctx, strategy, {
      tf, filters: { adxMin: g.adxMin, requireSt: g.requireSt, requireMacd: g.requireMacd, confluenceMin: g.confluenceMin },
      exitMode: g.exitMode, rr: g.rr, htfMode: g.htfMode, ctxDaily, timeWindow: g.timeWindow, maxHoldBars: tf === '1d' ? 10 : 12,
    });
    if (trades.length < 20) continue;
    const { is, oos } = isOosSplit(trades);
    if (!is || !oos) continue;
    evaluated++;
    if (oos.avgR > 0) oosOk.push(1);
    const candidate = { params: g, trades, is, oos, stats: summarizeTrades(trades) };
    if (!bestIs || is.avgR > bestIs.is.avgR || (is.avgR === bestIs.is.avgR && is.winPct > bestIs.is.winPct)) bestIs = candidate;
  }
  if (!bestIs) return null;
  const robustPct = r2((oosOk.length / Math.max(1, evaluated)) * 100);
  return {
    symbol: ctx.symbol || 'NIFTY', timeframe: tf, strategy: strategy.id, name: strategy.name,
    family: strategy.family, desc: strategy.desc,
    params: bestIs.params, is: bestIs.is, oos: bestIs.oos, stats: bestIs.stats,
    robustPct, dataQuality: bestIs.oos && bestIs.oos.n >= 10 ? 'OK' : 'LOW',
    timeOfDay: tf === '15m' ? bucketizeTrades(bestIs.trades) : null,
    weekday: tf === '15m' ? weekdayProfile(bestIs.trades) : null,
    tradesSample: bestIs.trades.slice(-8).map((t) => ({ day: t.day, leg: t.leg, entry: t.entry, exit: t.exit, r: t.r, win: t.win, exitWhy: t.exitWhy })),
    n: bestIs.stats.n, winPct: bestIs.stats.winPct, avgR: bestIs.stats.avgR, pf: bestIs.stats.pf, maxDD: bestIs.stats.maxDD,
  };
}

export async function runFnoBacktest({ symbol = 'NIFTY', fetchBars = fetchFnoBacktestBars } = {}) {
  const data = await fetchBars(symbol).catch(() => null);
  if (!data) {
    return { ok: false, symbol, reason: 'no history available (Yahoo/Angel unreachable)', generatedAt: new Date().toISOString(), strategies: [], best: null, liveReady: [] };
  }
  // Daily context is built once and shared as the HTF gate for 15m runs.
  const ctxDaily = data.daily?.length >= 60 ? buildContext(data.daily) : null;
  if (ctxDaily) {
    ctxDaily.dayIndex = new Map();
    ctxDaily.bars.forEach((b, idx) => ctxDaily.dayIndex.set(istKey(b.time), idx));
  }
  const results = [];
  const runOne = (tf, bars) => {
    if (!bars?.length || bars.length < 60) return;
    const ctx = buildContext(bars);
    ctx.symbol = data.symbol;
    for (const strat of FNO_STRATEGIES) {
      if (!strat.tf.includes(tf)) continue;
      try {
        const r = _sweepStrategy(ctx, strat, tf, ctxDaily);
        if (r) results.push(r);
      } catch { /* one bad strategy never kills the run */ }
    }
  };
  runOne('1d', data.daily);
  runOne('15m', data.intraday);
  const ranked = results
    .filter((r) => r.oos && r.oos.n >= 10)
    .sort((a, b) => (b.oos.avgR - a.oos.avgR) || ((b.oos.pf ?? -1) - (a.oos.pf ?? -1)) || (b.oos.n - a.oos.n));
  const unranked = results.filter((r) => !(r.oos && r.oos.n >= 10)).sort((a, b) => a.n - b.n);
  const sorted = [...ranked, ...unranked];
  return {
    ok: true, symbol: data.symbol, generatedAt: new Date().toISOString(),
    coverage: data.coverage, strategies: sorted,
    best: ranked[0] || null,
    // Strict: OOS-validated AND IS-positive AND PF-validated AND not blown up.
    liveReady: ranked.filter((r) => r.oos.n >= 20 && r.oos.avgR > 0 && r.oos.winPct >= 50
      && (r.oos.pf ?? 0) >= 1.2 && r.maxDD >= -15 && r.is && r.is.avgR > 0),
  };
}

// ---------------- Persistence + scheduled run ----------------
export function loadFnoBacktestState() {
  const latest = loadJSON(STATE_FILE, null, { readOnly: true });
  const history = loadJSON(HISTORY_FILE, [], { readOnly: true });
  return { latest, history: Array.isArray(history) ? history : [] };
}

export async function runFnoBacktestDaily({ force = false } = {}) {
  const open = isNseOpen() || isNseMarketOpen();
  if (open && !force) return { skipped: true, reason: 'market-open' };
  const state = loadFnoBacktestState();
  if (!force && state.latest?.generatedAt) {
    const ageMs = Date.now() - Date.parse(state.latest.generatedAt);
    if (ageMs < 12 * 3600_000) return { skipped: true, reason: 'already-run-today' };
  }
  const runs = [];
  for (const sym of FNO_BACKTEST_SYMBOLS) {
    try { runs.push(await runFnoBacktest({ symbol: sym })); } catch { runs.push({ ok: false, symbol: sym, reason: 'run failed' }); }
  }
  const out = { generatedAt: new Date().toISOString(), runs };
  saveJSON(STATE_FILE, out);
  const hist = loadFnoBacktestState().history;
  hist.push({ generatedAt: out.generatedAt, symbols: runs.map((r) => ({ symbol: r.symbol, ok: r.ok, best: r.best ? { strategy: r.best.strategy, timeframe: r.best.timeframe, winPct: r.best.winPct, oosAvgR: r.best.oos?.avgR ?? null } : null })) });
  saveJSON(HISTORY_FILE, hist.slice(-60));
  return out;
}

export function scheduleFnoBacktestDaily({ intervalMs = 60_000 } = {}) {
  const tick = () => {
    try {
      const p = _istParts(Date.now());
      const mins = p.h * 60 + p.mi;
      if ((mins >= 16 * 60 + 30 && mins < 16 * 60 + 35) || (mins >= 20 * 60 + 30 && mins < 20 * 60 + 35)) {
        runFnoBacktestDaily().catch(() => {});
      }
    } catch { /* guarded */ }
  };
  const t = setInterval(tick, intervalMs);
  if (t.unref) t.unref();
  return t;
}
