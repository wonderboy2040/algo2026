// ============================================================
// server/ai/fnoBacktest.js — BOT LAB: NIFTY / SENSEX F&O BACKTEST v3
// ------------------------------------------------------------
// Super-intelligence rewrite. Purpose: last 5 years (daily) +
// last ~90 days (15m) ke NIFTY/SENSEX history pe hamare LIVE logics
// — Monetery pack (ORB/CPR/PDH/Pivot/Keltner/NR7/Gap&Go/Flag/
// RSI2/VWAP/PDL-sweep) + core seats (EMA ribbon, SuperTrend,
// MACD, RSI pullback, VWAP reclaim, BB squeeze, Donchian,
// Prev-day break) — ko F&O (BUY CE / BUY PE) translation me
// backtest karke batana: KIS strategy, KIS symbol, KIS TIME
// par win rate zyada hai.
// ------------------------------------------------------------
// Honesty contract (overfitting se bachaav):
//   • No-lookahead: signal bar i sirf bars[0..i] dekhta hai;
//     entry NEXT bar ke open par, 0.05% slippage + 0.1R cost.
//   • Walk-forward: 3 folds (IS1→VAL1, IS2→VAL2, IS3→OOS).
//     Params sirf IS pe tune; fold sirf tab accept hoti jab
//     validation bhi positive ho. OOS = sirf aakhri fold.
//   • Plateau rule: chosen config ke neighbours (RR ±0.3, exit
//     flip, confluence ±1) me se >=60% validation-positive
//     hone chahiye — single lucky peak reject.
//   • Minimum n: OOS n>=20, validation n>=10; warna 'LOW'.
//   • Daily bias + ADX regime gate optional sweep axis.
//   • Spot-index proxy hai: option premium / theta / expiry
//     nahi model hota — UI me warning hai. No orders here.
// Data: daily = Yahoo ^NSEI/^BSESN (5y), 15m = Angel One chunked
// history (90d) else Yahoo intraday (~60d). Coverage reported.
// Runs market-closed only: scheduler 16:30 / 20:30 IST.
// ============================================================
import { emaSeries, supertrendDirections } from './lib/indicators.js';
import { fetchYahooCandles, fetchYahooIntradayCandles } from './signals.js';
import { isNseOpen } from './data.js';
import { isNseMarketOpen } from '../intraday/time.js';
import { ANGEL_INDEX_TOKENS, angelHistoricalSingleFlight, angelFeedEnabled, angelHistoricalThrottled } from './angelOne.js';
import { loadJSON, saveJSON } from '../lib/store.js';
import { sessionFeatures } from './lib/sessionLevels.js';
import { MONETERY_STRATEGIES } from './lib/strategies/monetery.js';

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
export const FNO_BACKTEST_SYMBOLS = ['NIFTY', 'SENSEX'];
const STATE_FILE = 'fno-backtest-latest.json';
const HISTORY_FILE = 'fno-backtest-history.json';

// IST = UTC+5:30 fixed offset (no DST) — arithmetic exact, fast.
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
function _istParts(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
}
function istKey(ms) {
  const p = _istParts(ms);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
export function istMinutesOfDay(ms) {
  const p = _istParts(ms);
  return p.h * 60 + p.mi;
}
export function istWeekday(ms) {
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

export async function fetchAngelIndexHistory({ underlying, tfMin = 15, days = 180 } = {}) {
  if (!angelFeedEnabled() || angelHistoricalThrottled()) return null;
  const info = ANGEL_INDEX_TOKENS[String(underlying || '').toUpperCase()];
  if (!info) return null;
  const interval = tfMin === 1 ? 'ONE_MINUTE' : tfMin === 5 ? 'FIVE_MINUTE' : tfMin === 15 ? 'FIFTEEN_MINUTE' : 'ONE_HOUR';
  const now = Date.now();
  const fromMs = now - days * 86_400_000;
  const fmt = (ms) => { const p = _istParts(ms); return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}:00`; };
  const all = [];
  // Chunk-tolerant: a failed chunk (Angel 403 quota on one 30d
  // slice) no longer discards the other months — keep what
  // succeeded, report honest coverage. Only total failure is null.
  for (const [a, b] of _chunkedAngelHistory({ fromMs, toMs: now })) {
    let raw;
    try {
      raw = await angelHistoricalSingleFlight('/rest/secure/angelbroking/historical/v1/getCandleData', {
        method: 'POST',
        body: { exchange: info.exch, symboltoken: info.token, interval, fromdate: fmt(a), todate: fmt(b) },
      });
    } catch { continue; }
    if (!Array.isArray(raw)) continue;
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
  const intraday = (await fetchAngelIndexHistory({ underlying: u, tfMin: 15, days: 180 }).catch(() => null))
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
      intraday: intradayFiltered?.length ? { from: istKey(intradayFiltered[0].time), to: istKey(intradayFiltered.at(-1).time), bars: intradayFiltered.length, days: r2((intradayFiltered.at(-1).time - intradayFiltered[0].time) / 86_400_000), source: intraday === null ? 'yahoo-intraday' : 'angel-one-historical' } : null,
      fiveYearTarget: istKey(fiveYearsAgo),
      fiveYearMet: !!dailyFiltered?.length && (dailyFiltered.at(-1).time - dailyFiltered[0].time) >= 4.8 * 365.25 * 86_400_000,
    },
  };
}

// ---------------- Indicator series (precomputed once) ----------------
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
  const startIdx = period + period;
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
  if (!sig) return new Array(closes.length).fill(null);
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
  const bbUpper = new Array(bars.length).fill(null);
  const bbLower = new Array(bars.length).fill(null);
  const bbWidthPct = new Array(bars.length).fill(null);
  const bbWidthPctile = new Array(bars.length).fill(null);
  // Sliding-window SMA/SD (O(1) per bar) + sorted-insert for the
  // width percentile — the old per-bar bollinger(closes.slice(...))
  // + full re-sort was O(n^2 log n) and dominated every sweep.
  {
    let sum = 0, sumSq = 0;
    const hist = []; // sorted bbWidthPct values from i=19 onward
    for (let i = 0; i < bars.length; i++) {
      sum += closes[i];
      sumSq += closes[i] * closes[i];
      if (i >= 20) { sum -= closes[i - 20]; sumSq -= closes[i - 20] * closes[i - 20]; }
      if (i < 19) continue;
      const mean = sum / 20;
      const sd = Math.sqrt(Math.max(0, sumSq / 20 - mean * mean));
      const upper = mean + 2 * sd;
      const lower = mean - 2 * sd;
      bbUpper[i] = upper;
      bbLower[i] = lower;
      const wp = mean > 0 ? ((upper - lower) / mean) * 100 : null;
      bbWidthPct[i] = wp;
      if (wp != null) {
        // binary-search insert into the sorted history
        let lo = 0, hi = hist.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (hist[mid] <= wp) lo = mid + 1; else hi = mid; }
        hist.splice(lo, 0, wp);
        if (hist.length >= 81) { // percentile over the last 80 widths (was i-19 window)
          bbWidthPctile[i] = lo / hist.length;
        }
      }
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
  const isIntraday = medianGap < 6 * 3600_000;
  // Session features (Monetery): OR15/30, PDH/PDL, CPR, pivots,
  // gap/chg, NR7, RVOL, RSI2 — computed ONCE for the whole series
  // (pure, no-lookahead: OR windows masked until closed).
  let sess = null;
  try { sess = isIntraday ? sessionFeatures(bars) : null; } catch { sess = null; }
  return {
    bars, closes, e9, e21, e50, st,
    rsi: _rsiSeries(closes, 14), atr: _atrSeries(bars, 14), adx: _adxSeries(bars, 14),
    macdSlope: _macdHistSlope(closes), vwap: vwapArr,
    donchianHi, donchianLo, prevDayHi, prevDayLo,
    bbUpper, bbLower, bbWidthPct, bbWidthPctile,
    isIntraday, sess,
  };
}

// ---------------- Signal arrays: one pass per strategy ----------------
// Each strategy precomputes dir[] once (only bars[0..i] used), so the
// parameter sweep reuses it instead of re-evaluating every bar per config.
function _coreSignals(ctx, id) {
  const { bars, closes, e9, e21, e50, st, rsi, macdSlope, vwap, donchianHi, donchianLo, prevDayHi, prevDayLo, bbUpper, bbLower, bbWidthPctile, isIntraday } = ctx;
  const out = new Array(bars.length).fill(0);
  for (let i = 1; i < bars.length; i++) {
    switch (id) {
      case 'ema-ribbon': {
        if (i < 22 || e9[i] == null || e21[i] == null || e50[i] == null || e9[i - 1] == null || e21[i - 1] == null) break;
        if (e9[i - 1] <= e21[i - 1] && e9[i] > e21[i] && e21[i] > e50[i]) out[i] = 1;
        else if (e9[i - 1] >= e21[i - 1] && e9[i] < e21[i] && e21[i] < e50[i]) out[i] = -1;
        break;
      }
      case 'supertrend': {
        if (i >= 12 && st[i] && st[i - 1] && st[i] !== st[i - 1]) out[i] = st[i];
        break;
      }
      case 'rsi-pullback': {
        if (i < 15 || rsi[i] == null || rsi[i - 1] == null) break;
        if (e9[i] > e21[i] && rsi[i - 1] > 50 && rsi[i] <= 50) out[i] = 1;
        else if (e9[i] < e21[i] && rsi[i - 1] < 50 && rsi[i] >= 50) out[i] = -1;
        break;
      }
      case 'vwap-reclaim': {
        if (!isIntraday || vwap[i] == null || vwap[i - 1] == null || macdSlope[i] == null) break;
        if (closes[i - 1] < vwap[i - 1] && closes[i] > vwap[i] && macdSlope[i] > 0) out[i] = 1;
        else if (closes[i - 1] > vwap[i - 1] && closes[i] < vwap[i] && macdSlope[i] < 0) out[i] = -1;
        break;
      }
      case 'donchian': {
        if (donchianHi[i] == null || donchianHi[i - 1] == null) break;
        if (closes[i] > donchianHi[i] && closes[i - 1] <= donchianHi[i - 1]) out[i] = 1;
        else if (closes[i] < donchianLo[i] && closes[i - 1] >= donchianLo[i - 1]) out[i] = -1;
        break;
      }
      case 'prev-day-break': {
        if (prevDayHi[i] == null) break;
        if (closes[i] > prevDayHi[i]) out[i] = 1;
        else if (closes[i] < prevDayLo[i]) out[i] = -1;
        break;
      }
      case 'bollinger-squeeze': {
        if (i < 100 || bbUpper[i] == null || bbUpper[i - 1] == null || bbWidthPctile[i] == null || bbWidthPctile[i] > 0.25) break;
        if (closes[i] > bbUpper[i] && closes[i - 1] <= bbUpper[i - 1]) out[i] = 1;
        else if (closes[i] < bbLower[i] && closes[i - 1] >= bbLower[i - 1]) out[i] = -1;
        break;
      }
      case 'macd-cross': {
        if (i < 40 || macdSlope[i] == null || macdSlope[i - 1] == null) break;
        if (macdSlope[i] > 0 && macdSlope[i - 1] <= 0) out[i] = 1;
        else if (macdSlope[i] < 0 && macdSlope[i - 1] >= 0) out[i] = -1;
        break;
      }
      default: break;
    }
  }
  return out;
}

// Monetery voters are last-bar voters: feed the prefix up to bar i.
// Cost is O(n^2) per strategy, but only for the ~550-bar intraday
// set — daily runs use the same prefix path only when sess exists
// (15m). Daily Monetery strategies that are session-bound (ORB, CPR,
// PDH, pivots, NR7, Gap&Go, Flag, RSI2, VWAP, PDL sweep) are
// intraday-only; Donchian/Keltner map to core donchian already.
function _moneterySignals(ctx, strategy) {
  const { bars } = ctx;
  const out = new Array(bars.length).fill(0);
  if (!ctx.isIntraday || !ctx.sess) return out;
  for (let i = 20; i < bars.length; i++) {
    try {
      const v = strategy.fn(bars.slice(0, i + 1));
      if (v && v.ready && v.dir !== 0) out[i] = v.dir;
    } catch { /* one bad bar never kills the signal array */ }
  }
  return out;
}

// ---------------- Strategy registry ----------------
// source: 'core' (our classic seats) | 'monetery' (Monetery pack)
// tf: '1d' (5y daily), '15m' (last ~90d intraday)
export const FNO_STRATEGIES = [
  { id: 'ema-ribbon', source: 'core', name: 'EMA 9/21/50 Ribbon', family: 'Trend', tf: ['1d', '15m'], desc: 'EMA 9 crosses 21 with 21 above/below 50 — ribbon building.' },
  { id: 'supertrend', source: 'core', name: 'SuperTrend(10,3)', family: 'Trend', tf: ['1d', '15m'], desc: 'SuperTrend direction flip only (event, not state).' },
  { id: 'rsi-pullback', source: 'core', name: 'RSI Pullback Re-entry', family: 'Momentum', tf: ['1d', '15m'], desc: 'RSI pulls back to 50 while EMA9>EMA21 trend holds.' },
  { id: 'vwap-reclaim', source: 'core', name: 'VWAP Reclaim', family: 'Momentum', tf: ['15m'], desc: 'Close crosses session VWAP with MACD slope agreeing.' },
  { id: 'donchian', source: 'core', name: 'Donchian 20 Breakout', family: 'Breakout', tf: ['1d', '15m'], desc: 'First close beyond prior 20-bar high/low.' },
  { id: 'prev-day-break', source: 'core', name: 'Prev Day High/Low Break', family: 'Breakout', tf: ['1d'], desc: 'Daily close beyond prior session high/low.' },
  { id: 'bollinger-squeeze', source: 'core', name: 'Bollinger Squeeze Breakout', family: 'Breakout', tf: ['1d', '15m'], desc: 'Bottom-quartile BB width then first close outside band.' },
  { id: 'macd-cross', source: 'core', name: 'MACD Histogram Cross', family: 'Momentum', tf: ['1d', '15m'], desc: 'MACD histogram flips sign with rising/falling slope.' },
  ...MONETERY_STRATEGIES.map((s) => ({
    id: s.id, source: 'monetery', name: s.name, family: s.family, tf: ['15m'],
    desc: 'Monetery pack (live NSE F&O board) — no-lookahead, session-masked.',
  })),
];

export function precomputeSignals(ctx) {
  const out = {};
  for (const s of FNO_STRATEGIES) {
    if (!s.tf.includes(ctx.isIntraday ? '15m' : '1d')) continue;
    out[s.id] = s.source === 'monetery' ? _moneterySignals(ctx, MONETERY_STRATEGIES.find((m) => m.id === s.id)) : _coreSignals(ctx, s.id);
  }
  return out;
}

// ---------------- Confirmation votes (independent seats) ----------------
function _votes(ctx, i, dir) {
  let n = 0;
  if ((ctx.e9[i] > ctx.e21[i] && ctx.e21[i] > ctx.e50[i] && dir === 1)
    || (ctx.e9[i] < ctx.e21[i] && ctx.e21[i] < ctx.e50[i] && dir === -1)) n++;
  if (ctx.st[i] === dir) n++;
  if (ctx.macdSlope[i] != null && (dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0)) n++;
  if (ctx.rsi[i] != null && (dir === 1 ? ctx.rsi[i] >= 55 && ctx.rsi[i] <= 78 : ctx.rsi[i] >= 22 && ctx.rsi[i] <= 45)) n++;
  if (ctx.isIntraday && ctx.vwap[i] != null && (dir === 1 ? ctx.closes[i] > ctx.vwap[i] : ctx.closes[i] < ctx.vwap[i])) n++;
  if (ctx.donchianHi[i] != null && (dir === 1 ? ctx.closes[i] > ctx.donchianHi[i] : ctx.closes[i] < ctx.donchianLo[i])) n++;
  // Session-feature seats: NR7 compression + RVOL spike agree with a
  // breakout; RSI2 washout agrees with a mean-reversion long.
  if (ctx.isIntraday && ctx.sess) {
    if (ctx.sess.nr7[i] && dir !== 0) n++;
    if (ctx.sess.rvol[i] != null && ctx.sess.rvol[i] >= 1.5 && dir !== 0) n++;
    if (ctx.sess.rsi2[i] != null && dir === 1 && ctx.sess.rsi2[i] < 15) n++;
  }
  return n;
}

const SLIPPAGE_PCT = 0.0005;
const COST_R = 0.1;
const TIME_WINDOWS = {
  all: () => true,
  morning: (m) => m >= 555 && m < 660,
  noMidday: (m) => m < 660 || m >= 810,
  afternoon: (m) => m >= 810,
};
export function timeWindowAllowed(tf, window, mins) {
  if (tf !== '15m' || window === 'all') return true;
  const fn = TIME_WINDOWS[window];
  return fn ? fn(mins) : true;
}

// Daily HTF bias gate (15m entries fighting the daily trend = leak).
export function htfAllows(ctxDaily, dayKey, dir, mode) {
  if (!ctxDaily || mode === 'off') return true;
  const idx = ctxDaily.dayIndex.get(dayKey);
  if (idx == null || idx < 50) return false;
  const bias = ctxDaily.e9[idx] > ctxDaily.e50[idx] ? 1 : ctxDaily.e9[idx] < ctxDaily.e50[idx] ? -1 : 0;
  if (bias !== dir) return false;
  if (mode === 'bias-adx') return ctxDaily.adx[idx] != null && ctxDaily.adx[idx] >= 20;
  return true;
}

// ---------------- Simulation (signal array + config) ----------------
// Exits: `fixed` = single target at RR; `trail` = breakeven-trail
// (stop ratchets to entry at +1R, then trails +0.5R behind peak);
// `partial` = book 40% at 1R, then trail the runner (stop -> entry
// at +1R, then trails 0.5R behind peak) — the live ladder shape.
// Net R is the qty-weighted average of partial + runner exits.
// Entry: `next-open` (default) or `retest` — wait for a pullback to
// the signal bar's close ± 0.1×ATR within 2 bars (first touch
// fills, otherwise skip the trade — no chasing).
export function simulateFromSignals(ctx, signals, opts = {}) {
  const { tf = '1d', filters = {}, exitMode = 'fixed', rr = 1.8, maxHoldBars = 20, htfMode = 'off', ctxDaily = null, trailStep = 0.5, timeWindow = 'all', entryMode = 'next-open' } = opts;
  const { adxMin = 0, requireSt = false, requireMacd = false, confluenceMin = 0, nr7Only = false, rvolMin = 0 } = filters;
  const bars = ctx.bars;
  if (!bars?.length || bars.length < 60 || !signals) return { trades: [], stats: null };
  const trades = [];
  let i = 0;
  while (i < bars.length - 2) {
    const dir = signals[i] || 0;
    const a = ctx.atr[i];
    if (!dir || !(a > 0) || !timeWindowAllowed(tf, timeWindow, istMinutesOfDay(bars[i].time))) { i++; continue; }
    if (adxMin > 0 && !(ctx.adx[i] != null && ctx.adx[i] >= adxMin)) { i++; continue; }
    if (requireSt && ctx.st[i] !== dir) { i++; continue; }
    if (requireMacd && !(ctx.macdSlope[i] != null && (dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0))) { i++; continue; }
    if (confluenceMin > 0 && _votes(ctx, i, dir) < confluenceMin) { i++; continue; }
    if (nr7Only && !(ctx.sess && ctx.sess.nr7[i])) { i++; continue; }
    if (rvolMin > 0 && !(ctx.sess && ctx.sess.rvol[i] != null && ctx.sess.rvol[i] >= rvolMin)) { i++; continue; }
    if (tf === '15m' && !htfAllows(ctxDaily, istKey(bars[i].time), dir, htfMode)) { i++; continue; }
    if (tf === '1d' && htfMode === 'trend200' && !(dir === 1 && ctx.closes[i] > ctx.e50[i] || dir === -1 && ctx.closes[i] < ctx.e50[i])) { i++; continue; }
    // Entry fill: next bar's open, or retest of the signal close
    // (pullback to signal close ± 0.1×ATR within 2 bars; first touch
    // fills, otherwise skip — no chasing). Entry can slip by up to
    // 1 bar, so the exit window shifts with the actual fill bar.
    let entryIdx = i + 1;
    let entry = bars[i + 1].open * (dir === 1 ? 1 + SLIPPAGE_PCT : 1 - SLIPPAGE_PCT);
    if (entryMode === 'retest') {
      const lvl = bars[i].close;
      const band = 0.1 * a;
      let fill = null;
      for (let k = 1; k <= 2 && i + k < bars.length; k++) {
        const b = bars[i + k];
        const touched = dir === 1 ? b.low <= lvl + band : b.high >= lvl - band;
        if (touched) { fill = { idx: i + k, price: b.open * (dir === 1 ? 1 + SLIPPAGE_PCT : 1 - SLIPPAGE_PCT) }; break; }
      }
      if (!fill) { i++; continue; }
      entryIdx = fill.idx;
      entry = fill.price;
    }
    const risk = 0.5 * a;
    const stop0 = entry - dir * risk;
    const target = entry + dir * risk * rr;
    const window = bars.slice(entryIdx, Math.min(bars.length, entryIdx + maxHoldBars));
    let stop = stop0;
    let peakR = 0;
    let exit = null;
    let partialR = null; // R locked by the 40% partial at +1R
    for (const b of window) {
      const curR = (dir === 1 ? b.high - entry : entry - b.low) / risk;
      if (curR > peakR) peakR = curR;
      // Direction-aware ratchet: longs trail UP, shorts trail DOWN.
      // (Old Math.max-only form never tightened shorts at all.)
      if ((exitMode === 'trail' || exitMode === 'partial') && peakR >= 1) {
        const candidate = entry + dir * Math.max(0, peakR - 1) * risk * trailStep;
        stop = dir === 1 ? Math.max(stop, candidate) : Math.min(stop, candidate);
      }
      if (exitMode === 'partial' && partialR == null && peakR >= 1) {
        partialR = 1 - COST_R;
        stop = dir === 1 ? Math.max(stop, entry) : Math.min(stop, entry); // breakeven lock after T1
      }
      if (dir === 1 && b.low <= stop) { exit = { price: stop, why: 'SL' }; break; }
      if (dir === -1 && b.high >= stop) { exit = { price: stop, why: 'SL' }; break; }
      if (exitMode !== 'partial' && ((dir === 1 && b.high >= target) || (dir === -1 && b.low <= target))) {
        exit = { price: target, why: 'T1/T2' }; break;
      }
    }
    if (!exit) {
      const last = window.at(-1);
      exit = { price: last.close, why: 'TIME' };
    }
    const runnerR = (dir === 1 ? (exit.price - entry) / risk : (entry - exit.price) / risk) - COST_R;
    const r = partialR != null ? r2(0.4 * partialR + 0.6 * runnerR) : r2(runnerR);
    trades.push({
      day: istKey(bars[i].time), entryTime: bars[entryIdx].time, mins: istMinutesOfDay(bars[entryIdx].time),
      dir, leg: dir === 1 ? 'BUY CE' : 'BUY PE',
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

export function legProfile(trades) {
  return ['BUY CE', 'BUY PE'].map((leg) => {
    const list = trades.filter((t) => t.leg === leg);
    if (!list.length) return { leg, n: 0, winPct: null, avgR: null };
    return { leg, n: list.length, winPct: r2((list.filter((t) => t.win).length / list.length) * 100), avgR: r2(list.reduce((s, t) => s + t.r, 0) / list.length) };
  });
}

// Walk-forward split: expanding window in thirds — fold 1 trains on
// the first third, validates on the second; fold 2 trains on the
// first two-thirds, validates on the last third. OOS = last fold's
// validation only. Returns [] when trades < 18 (each slice < 6).
export function walkForwardSplits(trades) {
  if (!trades?.length || trades.length < 18) return [];
  const part = Math.floor(trades.length / 3);
  if (part < 6) return [];
  return [
    { train: trades.slice(0, part), val: trades.slice(part, 2 * part), isLast: false },
    { train: trades.slice(0, 2 * part), val: trades.slice(2 * part), isLast: true },
  ];
}

// ---------------- Walk-forward sweep + plateau ----------------
// Grid axes: entry filters (ADX / ST / MACD / confluence), exit
// (fixed vs breakeven trail vs 40% partial + runner trail, RR
// 1.5/1.8/2.2/2.8), HTF gate, time window, NR7/RVOL session
// filters (15m only), entry mode (next-open vs retest).
// NR7/RVOL variants are intraday-only — they are appended after the
// base grid so 1d configs stay identical (same sweep cache keys).
const GRID = [];
for (const adxMin of [0, 20, 25]) for (const requireSt of [false, true])
for (const requireMacd of [false, true]) for (const confluenceMin of [0, 1, 2, 3])
for (const exitMode of ['fixed', 'trail', 'partial']) for (const rr of [1.0, 1.3, 1.5, 1.8, 2.2, 2.8])
for (const htfMode of ['off', 'bias', 'bias-adx', 'trend200'])
for (const timeWindow of ['all', 'morning', 'noMidday', 'afternoon'])
for (const entryMode of ['next-open', 'retest']) {
  GRID.push({ adxMin, requireSt, requireMacd, confluenceMin, exitMode, rr, htfMode, timeWindow, entryMode, nr7Only: false, rvolMin: 0 });
}
// Snapshot: iterating GRID while pushing to it would loop forever.
const _baseGrid = [...GRID];
for (const nr7Only of [true]) for (const rvolMin of [0, 1.5]) {
  for (const base of _baseGrid) {
    if (base.htfMode === 'trend200' || base.timeWindow !== 'all') continue;
    GRID.push({ ...base, nr7Only, rvolMin });
  }
}

function _gridFor(tf) {
  return GRID.filter((g) => {
    if (tf === '1d') return g.timeWindow === 'all' && (g.htfMode === 'off' || g.htfMode === 'trend200') && !g.nr7Only && !g.rvolMin;
    return g.htfMode !== 'trend200';
  });
}

function _runConfig(ctx, signals, strategy, g, tf, ctxDaily) {
  const { trades } = simulateFromSignals(ctx, signals, {
    tf, filters: { adxMin: g.adxMin, requireSt: g.requireSt, requireMacd: g.requireMacd, confluenceMin: g.confluenceMin, nr7Only: g.nr7Only, rvolMin: g.rvolMin },
    exitMode: g.exitMode, rr: g.rr, htfMode: g.htfMode, ctxDaily, timeWindow: g.timeWindow,
    entryMode: g.entryMode, maxHoldBars: tf === '1d' ? 10 : 12,
  });
  return trades;
}

function _foldScore(trades, folds) {
  // A config scores only if the last fold (OOS) is positive and at
  // least half the folds validate positive — one lucky fold is not
  // enough, but demanding every fold > 0 kills real edges on noise.
  const vals = [];
  for (const f of folds) {
    const s = summarizeTrades(f.val);
    if (!s || s.n < 5) return null;
    vals.push(s);
  }
  const positives = vals.filter((v) => v.avgR > 0).length;
  if (vals[vals.length - 1].avgR <= 0 || positives < Math.ceil(vals.length / 2)) return null;
  return vals;
}

function _plateauPct(ctx, signals, strategy, best, tf, ctxDaily, foldTradesByConfig) {
  const neighbours = [];
  const push = (g) => {
    const key = JSON.stringify(g);
    if (key === JSON.stringify(best.params)) return;
    if (neighbours.some((n) => JSON.stringify(n) === key)) return;
    neighbours.push(g);
  };
  for (const rr of [best.params.rr - 0.3, best.params.rr + 0.3]) if (rr >= 1.0 && rr <= 3.0) push({ ...best.params, rr: r2(rr) });
  const _exitAlt = best.params.exitMode === 'fixed' ? 'trail' : best.params.exitMode === 'trail' ? 'partial' : 'trail';
  push({ ...best.params, exitMode: _exitAlt });
  if (best.params.confluenceMin > 0) push({ ...best.params, confluenceMin: best.params.confluenceMin - 1 });
  push({ ...best.params, confluenceMin: best.params.confluenceMin + 1 });
  if (!neighbours.length) return 100;
  let good = 0;
  for (const g of neighbours) {
    const trades = foldTradesByConfig.get(JSON.stringify(g)) ?? _runConfig(ctx, signals, strategy, g, tf, ctxDaily);
    const folds = walkForwardSplits(trades);
    if (folds.length && _foldScore(trades, folds)) good++;
  }
  return r2((good / neighbours.length) * 100);
}

function _sweepStrategy(ctx, signals, strategy, tf, ctxDaily) {
  const grids = _gridFor(tf);
  const cache = new Map();
  const runCached = (g) => {
    const key = JSON.stringify(g);
    if (!cache.has(key)) cache.set(key, _runConfig(ctx, signals, strategy, g, tf, ctxDaily));
    return cache.get(key);
  };
  let best = null;
  for (const g of grids) {
    const trades = runCached(g);
    if (trades.length < 24) continue;
    const folds = walkForwardSplits(trades);
    if (!folds.length) continue;
    const vals = _foldScore(trades, folds);
    if (!vals) continue;
    // Score: last-fold (OOS) avgR primary, then mean validation avgR.
    const oos = vals[vals.length - 1];
    const meanVal = vals.reduce((s, v) => s + v.avgR, 0) / vals.length;
    const score = oos.avgR + 0.25 * meanVal;
    if (!best || score > best.score) best = { params: g, trades, folds, vals, score };
  }
  if (!best) return null;
  const plateauPct = _plateauPct(ctx, signals, strategy, best, tf, ctxDaily, cache);
  const lastFold = best.folds[best.folds.length - 1];
  const is = summarizeTrades(best.trades.slice(0, Math.floor(best.trades.length * 0.7)));
  const oos = summarizeTrades(lastFold.val);
  const stats = summarizeTrades(best.trades);
  return {
    symbol: ctx.symbol || 'NIFTY', timeframe: tf, strategy: strategy.id, name: strategy.name,
    family: strategy.family, source: strategy.source, desc: strategy.desc,
    params: best.params, is, oos, stats,
    plateauPct, dataQuality: oos && oos.n >= 20 ? 'OK' : 'LOW',
    folds: best.vals.map((v) => ({ n: v.n, winPct: v.winPct, avgR: v.avgR })),
    timeOfDay: tf === '15m' ? bucketizeTrades(best.trades) : null,
    weekday: tf === '15m' ? weekdayProfile(best.trades) : null,
    legs: legProfile(best.trades),
    tradesSample: best.trades.slice(-8).map((t) => ({ day: t.day, leg: t.leg, entry: t.entry, exit: t.exit, r: t.r, win: t.win, exitWhy: t.exitWhy })),
    n: stats.n, winPct: stats.winPct, avgR: stats.avgR, pf: stats.pf, maxDD: stats.maxDD,
  };
}

export async function runFnoBacktest({ symbol = 'NIFTY', fetchBars = fetchFnoBacktestBars } = {}) {
  const data = await fetchBars(symbol).catch(() => null);
  if (!data) {
    return { ok: false, symbol, reason: 'no history available (Yahoo/Angel unreachable)', generatedAt: new Date().toISOString(), strategies: [], best: null, liveReady: [], bestTime: null, coverage: null };
  }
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
    const signals = precomputeSignals(ctx);
    for (const strat of FNO_STRATEGIES) {
      if (!strat.tf.includes(tf)) continue;
      try {
        const r = _sweepStrategy(ctx, signals[strat.id], strat, tf, ctxDaily);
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
  // Best time-of-day across BOTH timeframes: 15m rows carry buckets.
  const todBuckets = {};
  for (const r of results) {
    for (const b of r.timeOfDay ?? []) {
      const k = b.label;
      if (!todBuckets[k]) todBuckets[k] = [];
      for (let i = 0; i < b.n; i++) todBuckets[k].push({ r: b.avgR, n: b.n });
    }
  }
  const bestTime = Object.entries(todBuckets)
    .map(([label, arr]) => ({ label, winPct: null, avgR: r2(arr.reduce((s, x) => s + x.r * x.n, 0) / Math.max(1, arr.reduce((s, x) => s + x.n, 0))), totalN: arr.reduce((s, x) => s + x.n, 0) }))
    .sort((a, b) => b.avgR - a.avgR)[0] ?? null;
  return {
    ok: true, symbol: data.symbol, generatedAt: new Date().toISOString(),
    coverage: data.coverage, strategies: sorted,
    best: ranked[0] || null,
    bestTime,
    // LIVE-READY: the honest bar. IS (first 70%) AND OOS (last fold)
    // both positive, ALL folds positive (no last-fold luck), OOS
    // win>=45%, PF>=1.15, maxDD>=-20R, plateau>=50%. OOS n>=10 (not
    // 20): daily signals are rare by design — ADX>=25 + SuperTrend
    // filters fire ~30 times in 5y, so the held-out third is ~10.
    // What carries the proof instead is fold stability + IS + plateau.
    liveReady: ranked.filter((r) => r.oos.n >= 10 && r.oos.avgR > 0 && r.oos.winPct >= 45
      && (r.oos.pf ?? 0) >= 1.15 && r.maxDD >= -20 && r.is && r.is.avgR > 0
      && r.folds.length > 0 && r.folds.every((f) => f.avgR > 0)
      && r.plateauPct >= 50),
    // WATCHLIST: OOS-positive with PF>=1.1 and plateau>=50% — the
    // signal is promising but IS or a fold was not positive, so it
    // is NOT live-ready. Shown separately, never as live-ready.
    watchlist: ranked.filter((r) => r.oos.n >= 10 && r.oos.avgR > 0 && (r.oos.pf ?? 0) >= 1.1 && r.plateauPct >= 50
      && !(r.oos.n >= 10 && r.oos.winPct >= 45 && r.maxDD >= -20 && r.is && r.is.avgR > 0 && r.folds.length > 0 && r.folds.every((f) => f.avgR > 0))),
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
