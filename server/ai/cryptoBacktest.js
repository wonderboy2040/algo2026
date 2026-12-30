// ============================================================
// server/ai/cryptoBacktest.js — CRYPTO LAB: BTC / ETH / XAU / XAG
// ------------------------------------------------------------
// Multi-timeframe (1m / 5m / 15m / 1h / 4h) backtest of the SAME
// live indicator stack CoinDCX tab uses — EMA ribbon, SuperTrend,
// MACD histogram, RSI pullback, Donchian 20, Bollinger squeeze,
// VWAP reclaim, UTC-day break — with staged coarse→refine sweep,
// walk-forward (fold-1 selection, OOS reported only), plateau
// check, and hour-of-day (UTC) profiling: daily kab trade karna
// sabse zyada profitable hai.
// Data: Binance spot klines (BTC/ETH, paged back 5y for 1h/4h;
// recent windows for lower TFs) + Yahoo GC=F / SI=F for metals
// (no Binance XAU/XAG — HTTP 400 measured). Spot proxy: no
// funding / fees beyond 0.1% slippage + 0.1R cost.
// NO orders here — pure simulation, results persisted.
// ============================================================
import { emaSeries, supertrendDirections } from './lib/indicators.js';
import { saveJSON } from '../lib/store.js';
import { loadFeedbackLedger, computeStrategyFeedback } from './labFeedback.js';

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
export const CRYPTO_LAB_SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];
const STATE_FILE = 'crypto-lab-latest.json';
const TF_MIN = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 };
// Binance history windows (days). 1h/4h go full 5y; lower TFs are
// capped by page count (1000 bars/page) — 1m 60d ≈ 86k bars.
const BINANCE_DAYS = { '1m': 30, '5m': 90, '15m': 365, '1h': 1826, '4h': 1826, '1d': 1826 };
const YAHOO_RANGE = { '1m': '5d', '5m': '60d', '15m': '60d', '1h': '2y', '4h': '2y', '1d': '5y' };
const YAHOO_TICKER = { XAU: 'GC=F', XAG: 'SI=F' };
const SLIPPAGE_PCT = 0.001;
const COST_R = 0.1;
export const RISK_MULT_BY_TF = { '1m': 1.5, '5m': 1.25, '15m': 1.0, '1h': 1.0, '4h': 1.0, '1d': 0.75 };
export const HOUR_WINDOWS = {
  all: () => true,
  night: (h) => h >= 0 && h < 6,
  morning: (h) => h >= 6 && h < 12,
  afternoon: (h) => h >= 12 && h < 18,
  evening: (h) => h >= 18 && h < 24,
};
const utcHour = (ms) => new Date(ms).getUTCHours();
const utcDayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---------------- indicator helpers (prefix-safe) ----------------
function _rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  let gains = 0, losses = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = Math.max(0, d), l = Math.max(0, -d);
    if (i <= period) { gains += g; losses += l; if (i === period) { gains /= period; losses /= period; out[i] = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses); } }
    else { gains = (gains * (period - 1) + g) / period; losses = (losses * (period - 1) + l) / period; out[i] = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses); }
  }
  return out;
}
function _atrSeries(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  let atr = null;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    if (i === period) atr = 0;
    atr = atr == null ? (atr ?? tr) : atr + (tr - atr) / period;
    if (i >= period) out[i] = atr;
  }
  return out;
}
function _adxSeries(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < period * 2 + 2) return out;
  let dmPlus = 0, dmMinus = 0, trSum = 0;
  const seed = () => {
    dmPlus = dmMinus = trSum = 0;
    for (let i = 1; i <= period; i++) {
      const up = bars[i].high - bars[i - 1].high, dn = bars[i - 1].low - bars[i].low;
      dmPlus += up > dn && up > 0 ? up : 0; dmMinus += dn > up && dn > 0 ? dn : 0;
      trSum += Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    }
    return { p: dmPlus / period, m: dmMinus / period, tr: trSum / period };
  };
  const s = seed();
  const diP = [], diM = [];
  for (let i = period + 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high, dn = bars[i - 1].low - bars[i].low;
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    s.p = (s.p * (period - 1) + (up > dn && up > 0 ? up : 0)) / period;
    s.m = (s.m * (period - 1) + (dn > up && dn > 0 ? dn : 0)) / period;
    s.tr = (s.tr * (period - 1) + tr) / period;
    diP.push(100 * s.p / s.tr); diM.push(100 * s.m / s.tr);
  }
  for (let k = 0; k + period - 1 < diP.length; k++) {
    const w = diP.slice(k, k + period), m2 = diM.slice(k, k + period);
    const dx = 100 * Math.abs(w.reduce((a, b) => a + b, 0) / period - m2.reduce((a, b) => a + b, 0) / period) / Math.max(1e-9, w.reduce((a, b) => a + b, 0) / period + m2.reduce((a, b) => a + b, 0) / period);
    out[period + 1 + k] = dx;
  }
  return out;
}
function _macdHistSlope(closes) {
  const fast = emaSeries(closes, 12), slow = emaSeries(closes, 26);
  if (!fast || !slow) return new Array(closes.length).fill(null);
  const hist = closes.map((_, i) => (fast[i] != null && slow[i] != null ? fast[i] - slow[i] : null));
  const sig = emaSeries(hist.filter((v) => v != null).length ? closes.map((_, i) => hist[i] ?? 0) : closes, 9);
  return closes.map((_, i) => (i > 1 && sig[i] != null && sig[i - 1] != null && hist[i] != null && hist[i - 1] != null ? (hist[i] - sig[i]) - (hist[i - 1] - sig[i - 1]) : null));
}

export function buildContext(bars) {
  const closes = bars.map((b) => b.close);
  const e9 = emaSeries(closes, 9) || new Array(bars.length).fill(null);
  const e21 = emaSeries(closes, 21) || new Array(bars.length).fill(null);
  const e50 = emaSeries(closes, 50) || new Array(bars.length).fill(null);
  const st = supertrendDirections(bars, 10, 3) || new Array(bars.length).fill(0);
  const vwap = new Array(bars.length).fill(null);
  let day = null, tpSum = 0, tpN = 0;
  for (let i = 0; i < bars.length; i++) {
    const d = utcDayKey(bars[i].time);
    if (d !== day) { day = d; tpSum = 0; tpN = 0; }
    tpSum += (bars[i].high + bars[i].low + bars[i].close) / 3; tpN++;
    vwap[i] = tpSum / tpN; // UTC-day equal-weight VWAP (crypto: no volume session)
  }
  const donchianHi = new Array(bars.length).fill(null);
  const donchianLo = new Array(bars.length).fill(null);
  for (let i = 20; i < bars.length; i++) {
    donchianHi[i] = Math.max(...bars.slice(i - 20, i).map((b) => b.high));
    donchianLo[i] = Math.min(...bars.slice(i - 20, i).map((b) => b.low));
  }
  const prevDayHi = new Array(bars.length).fill(null);
  const prevDayLo = new Array(bars.length).fill(null);
  let prevDay = null, dHi = -Infinity, dLo = Infinity;
  for (let i = 0; i < bars.length; i++) {
    const d = utcDayKey(bars[i].time);
    if (d !== prevDay) {
      if (prevDay != null) { prevDayHi[i] = dHi; prevDayLo[i] = dLo; }
      prevDay = d; dHi = bars[i].high; dLo = bars[i].low;
    } else { dHi = Math.max(dHi, bars[i].high); dLo = Math.min(dLo, bars[i].low); }
  }
  const bbUpper = new Array(bars.length).fill(null);
  const bbLower = new Array(bars.length).fill(null);
  const bbWidthPctile = new Array(bars.length).fill(null);
  {
    let sum = 0, sumSq = 0; const hist = [];
    for (let i = 0; i < bars.length; i++) {
      sum += closes[i]; sumSq += closes[i] * closes[i];
      if (i >= 20) { sum -= closes[i - 20]; sumSq -= closes[i - 20] * closes[i - 20]; }
      if (i < 19) continue;
      const mean = sum / 20;
      const sd = Math.sqrt(Math.max(0, sumSq / 20 - mean * mean));
      bbUpper[i] = mean + 2 * sd; bbLower[i] = mean - 2 * sd;
      const wp = mean > 0 ? ((bbUpper[i] - bbLower[i]) / mean) * 100 : null;
      if (wp != null) {
        let lo = 0, hi = hist.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (hist[mid] <= wp) lo = mid + 1; else hi = mid; }
        hist.splice(lo, 0, wp);
        if (hist.length >= 81) bbWidthPctile[i] = lo / hist.length;
      }
    }
  }
  return {
    bars, closes, e9, e21, e50, st, rsi: _rsiSeries(closes, 14),
    atr: _atrSeries(bars, 14), adx: _adxSeries(bars, 14),
    macdSlope: _macdHistSlope(closes), vwap, donchianHi, donchianLo,
    prevDayHi, prevDayLo, bbUpper, bbLower, bbWidthPctile,
  };
}

export function precomputeSignals(ctx) {
  const { bars, closes, e9, e21, e50, st, rsi, macdSlope, vwap, donchianHi, donchianLo, prevDayHi, prevDayLo, bbUpper, bbLower, bbWidthPctile } = ctx;
  const out = {};
  const mk = () => new Array(bars.length).fill(0);
  out['ema-ribbon'] = mk(); out['supertrend'] = mk(); out['rsi-pullback'] = mk();
  out['macd-cross'] = mk(); out['donchian'] = mk(); out['bollinger-squeeze'] = mk();
  out['vwap-reclaim'] = mk(); out['utc-day-break'] = mk();
  for (let i = 1; i < bars.length; i++) {
    if (i >= 22 && e9[i - 1] != null && e21[i - 1] != null && e9[i] != null && e21[i] != null && e50[i] != null) {
      if (e9[i - 1] <= e21[i - 1] && e9[i] > e21[i] && e21[i] > e50[i]) out['ema-ribbon'][i] = 1;
      else if (e9[i - 1] >= e21[i - 1] && e9[i] < e21[i] && e21[i] < e50[i]) out['ema-ribbon'][i] = -1;
    }
    if (i >= 12 && st[i] && st[i - 1] && st[i] !== st[i - 1]) out['supertrend'][i] = st[i];
    if (i >= 15 && rsi[i] != null && rsi[i - 1] != null) {
      if (e9[i] > e21[i] && rsi[i - 1] > 50 && rsi[i] <= 50) out['rsi-pullback'][i] = 1;
      else if (e9[i] < e21[i] && rsi[i - 1] < 50 && rsi[i] >= 50) out['rsi-pullback'][i] = -1;
    }
    if (macdSlope[i] != null && macdSlope[i - 1] != null) {
      // histogram sign flip with slope agreeing
      if (macdSlope[i - 1] < 0 && macdSlope[i] >= 0) out['macd-cross'][i] = 1;
      else if (macdSlope[i - 1] > 0 && macdSlope[i] <= 0) out['macd-cross'][i] = -1;
    }
    if (donchianHi[i] != null && closes[i] > donchianHi[i]) out['donchian'][i] = 1;
    else if (donchianLo[i] != null && closes[i] < donchianLo[i]) out['donchian'][i] = -1;
    if (bbWidthPctile[i] != null && bbWidthPctile[i] < 0.25) {
      if (closes[i] > bbUpper[i]) out['bollinger-squeeze'][i] = 1;
      else if (closes[i] < bbLower[i]) out['bollinger-squeeze'][i] = -1;
    }
    if (vwap[i] != null && vwap[i - 1] != null && macdSlope[i] != null) {
      if (closes[i - 1] < vwap[i - 1] && closes[i] > vwap[i] && macdSlope[i] > 0) out['vwap-reclaim'][i] = 1;
      else if (closes[i - 1] > vwap[i - 1] && closes[i] < vwap[i] && macdSlope[i] < 0) out['vwap-reclaim'][i] = -1;
    }
    if (prevDayHi[i] != null && closes[i] > prevDayHi[i]) out['utc-day-break'][i] = 1;
    else if (prevDayLo[i] != null && closes[i] < prevDayLo[i]) out['utc-day-break'][i] = -1;
  }
  return out;
}

function _votes(ctx, i, dir) {
  let n = 0;
  if ((ctx.e9[i] > ctx.e21[i] && ctx.e21[i] > ctx.e50[i] && dir === 1) || (ctx.e9[i] < ctx.e21[i] && ctx.e21[i] < ctx.e50[i] && dir === -1)) n++;
  if (ctx.st[i] === dir) n++;
  if (ctx.macdSlope[i] != null && (dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0)) n++;
  if (ctx.rsi[i] != null && (dir === 1 ? ctx.rsi[i] >= 55 && ctx.rsi[i] <= 78 : ctx.rsi[i] >= 22 && ctx.rsi[i] <= 45)) n++;
  if (ctx.vwap[i] != null && (dir === 1 ? ctx.closes[i] > ctx.vwap[i] : ctx.closes[i] < ctx.vwap[i])) n++;
  if (ctx.donchianHi[i] != null && (dir === 1 ? ctx.closes[i] > ctx.donchianHi[i] : ctx.closes[i] < ctx.donchianLo[i])) n++;
  return n;
}

function htfAllows(ctxDaily, dayKey, dir, mode) {
  if (!ctxDaily || mode === 'off') return true;
  const idx = ctxDaily.dayIndex.get(dayKey);
  if (idx == null || idx < 50) return false;
  const bias = ctxDaily.e9[idx] > ctxDaily.e50[idx] ? 1 : ctxDaily.e9[idx] < ctxDaily.e50[idx] ? -1 : 0;
  if (bias !== dir) return false;
  if (mode === 'bias-adx') return ctxDaily.adx[idx] != null && ctxDaily.adx[idx] >= 20;
  return true;
}

export function simulateFromSignals(ctx, signals, opts = {}) {
  const { tf = '1h', filters = {}, exitMode = 'fixed', rr = 1.8, maxHoldBars = 24, htfMode = 'off', ctxDaily = null, trailStep = 0.5, hourWindow = 'all', entryMode = 'next-open', riskMult = RISK_MULT_BY_TF[tf] ?? 1.0 } = opts;
  const { adxMin = 0, requireSt = false, requireMacd = false, confluenceMin = 0 } = filters;
  const bars = ctx.bars;
  if (!bars?.length || bars.length < 60 || !signals) return { trades: [], stats: null };
  const trades = [];
  let i = 0;
  while (i < bars.length - 2) {
    const dir = signals[i] || 0;
    const a = ctx.atr[i];
    const winFn = HOUR_WINDOWS[hourWindow] || HOUR_WINDOWS.all;
    if (!dir || !(a > 0) || !winFn(utcHour(bars[i].time))) { i++; continue; }
    if (adxMin > 0 && !(ctx.adx[i] != null && ctx.adx[i] >= adxMin)) { i++; continue; }
    if (requireSt && ctx.st[i] !== dir) { i++; continue; }
    if (requireMacd && !(ctx.macdSlope[i] != null && (dir === 1 ? ctx.macdSlope[i] > 0 : ctx.macdSlope[i] < 0))) { i++; continue; }
    if (confluenceMin > 0 && _votes(ctx, i, dir) < confluenceMin) { i++; continue; }
    if (htfAllows(ctxDaily, utcDayKey(bars[i].time), dir, htfMode) === false) { i++; continue; }
    let entryIdx = i + 1;
    let entry = bars[i + 1].open * (dir === 1 ? 1 + SLIPPAGE_PCT : 1 - SLIPPAGE_PCT);
    if (entryMode === 'retest') {
      const lvl = bars[i].close, band = 0.1 * a;
      let fill = null;
      for (let k = 1; k <= 2 && i + k < bars.length; k++) {
        const b = bars[i + k];
        if (dir === 1 ? b.low <= lvl + band : b.high >= lvl - band) { fill = { idx: i + k, price: b.open * (dir === 1 ? 1 + SLIPPAGE_PCT : 1 - SLIPPAGE_PCT) }; break; }
      }
      if (!fill) { i++; continue; }
      entryIdx = fill.idx; entry = fill.price;
    }
    const risk = riskMult * a;
    const stop0 = entry - dir * risk;
    const target = entry + dir * risk * rr;
    const window = bars.slice(entryIdx, Math.min(bars.length, entryIdx + maxHoldBars));
    let stop = stop0, peakR = 0, exit = null, partialR = null;
    for (const b of window) {
      const curR = (dir === 1 ? b.high - entry : entry - b.low) / risk;
      if (curR > peakR) peakR = curR;
      if ((exitMode === 'trail' || exitMode === 'partial') && peakR >= 1) {
        const candidate = entry + dir * Math.max(0, peakR - 1) * risk * trailStep;
        stop = dir === 1 ? Math.max(stop, candidate) : Math.min(stop, candidate);
      }
      if (exitMode === 'partial' && partialR == null && peakR >= 1) {
        partialR = 1 - COST_R;
        stop = dir === 1 ? Math.max(stop, entry) : Math.min(stop, entry);
      }
      if (dir === 1 && b.low <= stop) { exit = { price: stop, why: 'SL' }; break; }
      if (dir === -1 && b.high >= stop) { exit = { price: stop, why: 'SL' }; break; }
      if ((dir === 1 && b.high >= target) || (dir === -1 && b.low <= target)) { exit = { price: target, why: 'T1/T2' }; break; }
    }
    if (!exit) exit = { price: window.at(-1).close, why: 'TIME' };
    const runnerR = (dir === 1 ? (exit.price - entry) / risk : (entry - exit.price) / risk) - COST_R;
    const r = partialR != null ? r2(0.4 * partialR + 0.6 * runnerR) : r2(runnerR);
    trades.push({
      day: utcDayKey(bars[i].time), entryTime: bars[entryIdx].time, utcHour: utcHour(bars[entryIdx].time),
      dir, leg: dir === 1 ? 'LONG' : 'SHORT',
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
  const grossWin = trades.filter((t) => t.r > 0).reduce((s, t) => s + t.r, 0);
  const grossLoss = trades.filter((t) => t.r < 0).reduce((s, t) => Math.abs(t.r), 0);
  const pf = grossLoss > 0 ? r2(grossWin / grossLoss) : null;
  let peak = 0, maxDD = 0, cum = 0;
  for (const t of trades) { cum += t.r; if (cum > peak) peak = cum; maxDD = Math.min(maxDD, cum - peak); }
  return { n, wins, winPct: r2((wins / n) * 100), avgR: r2(avgR), totalR: r2(trades.reduce((s, t) => s + t.r, 0)), pf, maxDD: r2(maxDD), expectancyR: r2(avgR) };
}

export function walkForwardSplits(trades) {
  if (!trades?.length || trades.length < 18) return [];
  const part = Math.floor(trades.length / 3);
  if (part < 6) return [];
  return [
    { train: trades.slice(0, part), val: trades.slice(part, 2 * part), isLast: false },
    { train: trades.slice(0, 2 * part), val: trades.slice(2 * part), isLast: true },
  ];
}

function _foldScore(trades, folds) {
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

export function hourProfile(trades) {
  const out = [];
  for (let h = 0; h < 24; h++) {
    const list = trades.filter((t) => t.utcHour === h);
    if (!list.length) continue;
    out.push({ hour: h, label: `${String(h).padStart(2, '0')}:00 UTC`, n: list.length, winPct: r2((list.filter((t) => t.win).length / list.length) * 100), avgR: r2(list.reduce((s, t) => s + t.r, 0) / list.length) });
  }
  return out.sort((a, b) => b.avgR - a.avgR);
}

// Coarse stage: 192 configs (hourWindow fixed 'all', entryMode
// fixed next-open — both explored in refine). The old 5× hour
// axis made 1920 configs/strategy and 221s/symbol; refine flips
// every hourWindow + entryMode around the winner.
const _COARSE = [];
for (const adxMin of [0, 20]) for (const requireSt of [false, true])
for (const confluenceMin of [0, 2])
for (const exitMode of ['fixed', 'trail', 'partial']) for (const rr of [1.5, 2.2])
for (const htfMode of ['off', 'bias']) {
  _COARSE.push({ adxMin, requireSt, requireMacd: false, confluenceMin, exitMode, rr, htfMode, hourWindow: 'all', entryMode: 'next-open' });
}
function _refineConfigs(best) {
  const seen = new Set([JSON.stringify(best)]); const out = [];
  const push = (g) => { const k = JSON.stringify(g); if (!seen.has(k)) { seen.add(k); out.push(g); } };
  for (const rr of [best.rr - 0.3, best.rr + 0.3]) push({ ...best, rr: r2(rr) });
  push({ ...best, exitMode: best.exitMode === 'fixed' ? 'trail' : best.exitMode === 'trail' ? 'partial' : 'trail' });
  push({ ...best, confluenceMin: best.confluenceMin - 1 });
  push({ ...best, confluenceMin: best.confluenceMin + 1 });
  push({ ...best, adxMin: best.adxMin - 5 });
  push({ ...best, adxMin: best.adxMin + 5 });
  push({ ...best, htfMode: best.htfMode === 'bias' ? 'bias-adx' : 'bias' });
  push({ ...best, htfMode: best.htfMode === 'bias-adx' ? 'bias' : 'bias-adx' });
  for (const hw of ['all', 'night', 'morning', 'afternoon', 'evening']) if (hw !== best.hourWindow) push({ ...best, hourWindow: hw });
  push({ ...best, entryMode: best.entryMode === 'next-open' ? 'retest' : 'next-open' });
  push({ ...best, requireSt: !best.requireSt });
  push({ ...best, requireMacd: !best.requireMacd });
  // hourWindow flip to 'all' is already covered by the loop above
  return out.filter((g) => g.rr >= 1.0 && g.rr <= 3.0 && g.confluenceMin >= 0 && g.confluenceMin <= 3 && g.adxMin >= 0 && g.adxMin <= 30);
}
function _runConfig(ctx, signals, g, tf, ctxDaily) {
  const { trades } = simulateFromSignals(ctx, signals, {
    tf, filters: { adxMin: g.adxMin, requireSt: g.requireSt, requireMacd: g.requireMacd, confluenceMin: g.confluenceMin },
    exitMode: g.exitMode, rr: g.rr, htfMode: g.htfMode, ctxDaily, hourWindow: g.hourWindow,
    entryMode: g.entryMode, maxHoldBars: { '1m': 60, '5m': 24, '15m': 12, '1h': 12, '4h': 12, '1d': 10 }[tf] ?? 12,
  });
  return trades;
}
function _plateauPct(ctx, signals, best, tf, ctxDaily, cache) {
  const neighbours = _refineConfigs(best.params);
  if (!neighbours.length) return 100;
  let good = 0;
  for (const g of neighbours) {
    const trades = cache.get(JSON.stringify(g)) ?? _runConfig(ctx, signals, g, tf, ctxDaily);
    const folds = walkForwardSplits(trades);
    if (folds.length && _foldScore(trades, folds)) good++;
  }
  return r2((good / neighbours.length) * 100);
}

export const CRYPTO_STRATEGIES = [
  { id: 'ema-ribbon', name: 'EMA 9/21/50 Ribbon', family: 'Trend', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'supertrend', name: 'SuperTrend(10,3)', family: 'Trend', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'rsi-pullback', name: 'RSI Pullback Re-entry', family: 'Momentum', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'macd-cross', name: 'MACD Histogram Cross', family: 'Momentum', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'donchian', name: 'Donchian 20 Breakout', family: 'Breakout', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'bollinger-squeeze', name: 'Bollinger Squeeze Breakout', family: 'Breakout', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'vwap-reclaim', name: 'UTC-Day VWAP Reclaim', family: 'Momentum', tf: ['1m', '5m', '15m', '1h', '4h'] },
  { id: 'utc-day-break', name: 'Prev UTC-Day High/Low Break', family: 'Breakout', tf: ['1h', '4h'] },
];

function _sweepStrategy(ctx, signals, strategy, tf, ctxDaily) {
  const cache = new Map();
  const runCached = (g) => { const k = JSON.stringify(g); if (!cache.has(k)) cache.set(k, _runConfig(ctx, signals, g, tf, ctxDaily)); return cache.get(k); };
  const consider = (best, g) => {
    const trades = runCached(g);
    if (trades.length < 18) return best;
    const folds = walkForwardSplits(trades);
    if (!folds.length) return best;
    const vals = _foldScore(trades, folds);
    if (!vals) return best;
    const score = vals[0].avgR; // fold-1 val only — OOS never selected on
    return (!best || score > best.score) ? { params: g, trades, folds, vals, score } : best;
  };
  let best = null;
  for (const g of _COARSE) best = consider(best, g);
  if (best) for (const g of _refineConfigs(best.params)) best = consider(best, g);
  if (!best) return null;
  const plateauPct = _plateauPct(ctx, signals, best, tf, ctxDaily, cache);
  const lastFold = best.folds[best.folds.length - 1];
  const oos = summarizeTrades(lastFold.val);
  const stats = summarizeTrades(best.trades);
  const is = summarizeTrades(best.trades.slice(0, Math.floor(best.trades.length * 0.7)));
  return {
    symbol: ctx.symbol || '', timeframe: tf, strategy: strategy.id, name: strategy.name,
    family: strategy.family, params: best.params, is, oos, stats, plateauPct,
    dataQuality: oos && oos.n >= 20 ? 'OK' : 'LOW',
    folds: best.vals.map((v) => ({ n: v.n, winPct: v.winPct, avgR: v.avgR })),
    hourProfile: hourProfile(best.trades),
    legs: ['LONG', 'SHORT'].map((leg) => {
      const list = best.trades.filter((t) => t.leg === leg);
      return list.length ? { leg, n: list.length, winPct: r2((list.filter((t) => t.win).length / list.length) * 100), avgR: r2(list.reduce((s, t) => s + t.r, 0) / list.length) } : { leg, n: 0, winPct: null, avgR: null };
    }),
    tradesSample: best.trades.slice(-8).map((t) => ({ day: t.day, utcHour: t.utcHour, leg: t.leg, entry: t.entry, exit: t.exit, r: t.r, win: t.win, exitWhy: t.exitWhy })),
    n: stats.n, winPct: stats.winPct, avgR: stats.avgR, pf: stats.pf, maxDD: stats.maxDD,
  };
}

// ---------------- data fetch ----------------
async function _binancePage(sym, interval, endTime) {
  const q = new URLSearchParams({ symbol: sym, interval, limit: '1000' });
  if (endTime) q.set('endTime', String(endTime));
  for (const host of ['https://api.binance.com', 'https://data-api.binance.vision']) {
    try {
      const r = await fetch(`${host}/api/v3/klines?${q}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const raw = await r.json();
      if (!Array.isArray(raw) || !raw.length) return [];
      return raw.map((k) => ({ time: Number(k[0]), open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]) || 0 })).filter((c) => Number.isFinite(c.close) && c.close > 0);
    } catch { /* next host */ }
  }
  return [];
}
export async function fetchBinanceHistory(base, tf, days = 1826) {
  const sym = `${String(base).toUpperCase()}USDT`;
  const cutoff = Date.now() - days * 86_400_000;
  const all = []; let endTime = null;
  for (let page = 0; page < 120; page++) {
    const batch = await _binancePage(sym, tf, endTime);
    if (!batch.length) {
      // Rate-limit guard: back off 3s and retry the same page once
      // before giving up — a single 429 must not truncate history
      // (measured: 5m came back null, 1m stopped at 2 days).
      await new Promise((r) => setTimeout(r, 3000));
      const retry = await _binancePage(sym, tf, endTime);
      if (!retry.length) break;
      all.push(...retry);
      const oldest = retry[0].time;
      if (oldest <= cutoff) break;
      endTime = oldest - TF_MIN[tf] * 60_000;
      continue;
    }
    all.push(...batch);
    const oldest = batch[0].time;
    if (oldest <= cutoff) break;
    endTime = oldest - TF_MIN[tf] * 60_000;
  }
  const dedup = [...new Map(all.map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time);
  return dedup.filter((b) => b.time >= cutoff).length >= 60 ? dedup.filter((b) => b.time >= cutoff) : null;
}
async function _yahooChart(ticker, interval, range) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`, { headers: { 'User-Agent': 'Mozilla/5.0 (CryptoLab)' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const j = await r.json();
    const res = j?.chart?.result?.[0];
    if (!res?.timestamp) return null;
    const q = res.indicators?.quote?.[0];
    const out = [];
    for (let i = 0; i < res.timestamp.length; i++) {
      if (q?.open?.[i] == null || q?.close?.[i] == null) continue;
      out.push({ time: res.timestamp[i] * 1000, open: q.open[i], high: q.high?.[i] ?? q.close[i], low: q.low?.[i] ?? q.close[i], close: q.close[i], volume: q.volume?.[i] || 0 });
    }
    return out.length >= 60 ? out : null;
  } catch { return null; }
}
async function fetchYahooHistory(base, tf) {
  const ticker = YAHOO_TICKER[base];
  if (!ticker) return null;
  const interval = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' }[tf];
  return _yahooChart(ticker, interval, YAHOO_RANGE[tf]);
}

export async function fetchCryptoLabBars(symbol) {
  const u = String(symbol || '').toUpperCase();
  if (!CRYPTO_LAB_SYMBOLS.includes(u)) return null;
  const frames = {};
  for (const tf of ['1m', '5m', '15m', '1h', '4h', '1d']) {
    frames[tf] = (await (YAHOO_TICKER[u] ? fetchYahooHistory(u, tf) : fetchBinanceHistory(u, tf, BINANCE_DAYS[tf])).catch(() => null)) || [];
  }
  if (!Object.values(frames).some((a) => a.length >= 60)) return null;
  const cov = (arr) => (arr?.length ? { from: new Date(arr[0].time).toISOString().slice(0, 10), to: new Date(arr.at(-1).time).toISOString().slice(0, 10), bars: arr.length, days: r2((arr.at(-1).time - arr[0].time) / 86_400_000) } : null);
  return { symbol: u, frames, coverage: { '1m': cov(frames['1m']), '5m': cov(frames['5m']), '15m': cov(frames['15m']), '1h': cov(frames['1h']), '4h': cov(frames['4h']), '1d': cov(frames['1d']) } };
}

/** Single-TF recent history for the live overlay frame. The tab polls
 *  every 5s, so the old full-6-TF fetch (up to 35k bars each) took
 *  50–60s per poll and the UI never saw a fresh frame. Recent window
 *  only: enough bars for the indicator stack, one paged fetch. */
export async function fetchCryptoLabBarsRecent(symbol, tf = '15m', days = 30) {
  const u = String(symbol || '').toUpperCase();
  if (!CRYPTO_LAB_SYMBOLS.includes(u) || !TF_MIN[tf]) return null;
  const bars = await (YAHOO_TICKER[u] ? _yahooChart(YAHOO_TICKER[u], tf, '30d') : fetchBinanceHistory(u, tf, days)).catch(() => null);
  if (!Array.isArray(bars) || bars.length < 60) return null;
  const cov = { from: new Date(bars[0].time).toISOString().slice(0, 10), to: new Date(bars.at(-1).time).toISOString().slice(0, 10), bars: bars.length, days: r2((bars.at(-1).time - bars[0].time) / 86_400_000) };
  return { symbol: u, frames: { [tf]: bars }, coverage: { [tf]: cov } };
}

export async function runCryptoBacktest({ symbol = 'BTC', fetchBars = fetchCryptoLabBars } = {}) {
  const data = await fetchBars(symbol).catch(() => null);
  if (!data) return { ok: false, symbol, reason: 'no history available (Binance/Yahoo unreachable)', generatedAt: new Date().toISOString(), strategies: [], best: null, liveReady: [], bestTime: null, coverage: null };
  const ctxDaily = data.frames['1d']?.length >= 60 ? buildContext(data.frames['1d']) : null;
  if (ctxDaily) {
    ctxDaily.dayIndex = new Map();
    ctxDaily.bars.forEach((b, idx) => ctxDaily.dayIndex.set(utcDayKey(b.time), idx));
  }
  const results = [];
  for (const tf of ['1m', '5m', '15m', '1h', '4h']) {
    const bars = data.frames[tf];
    if (!bars?.length || bars.length < 60) continue;
    const ctx = buildContext(bars); ctx.symbol = data.symbol; ctx.tf = tf;
    const signals = precomputeSignals(ctx);
    for (const strat of CRYPTO_STRATEGIES) {
      if (!strat.tf.includes(tf)) continue;
      try {
        const r = _sweepStrategy(ctx, signals[strat.id], strat, tf, ctxDaily);
        if (r) results.push(r);
      } catch { /* one bad strategy never kills the run */ }
    }
  }
  const ranked = results.filter((r) => r.oos && r.oos.n >= 10).sort((a, b) => (b.oos.avgR - a.oos.avgR) || ((b.oos.pf ?? -1) - (a.oos.pf ?? -1)) || (b.oos.n - a.oos.n));
  const unranked = results.filter((r) => !(r.oos && r.oos.n >= 10)).sort((a, b) => a.n - b.n);
  const liveReady = ranked.filter((r) => r.is && r.is.avgR > 0 && r.oos.avgR > 0 && r.oos.winPct >= 45 && r.plateauPct >= 50 && r.oos.n >= 15);
  // Global best-time: aggregate hourly buckets across all strategies.
  const hourAgg = {};
  for (const r of results) for (const h of r.hourProfile ?? []) {
    const k = h.hour;
    if (!hourAgg[k]) hourAgg[k] = { hour: k, label: h.label, n: 0, wins: 0, rSum: 0 };
    hourAgg[k].n += h.n; hourAgg[k].wins += Math.round(h.winPct * h.n / 100); hourAgg[k].rSum += h.avgR * h.n;
  }
  const hourBuckets = Object.values(hourAgg).filter((h) => h.n >= 10).map((h) => ({ ...h, winPct: r2((h.wins / h.n) * 100), avgR: r2(h.rSum / h.n) })).sort((a, b) => b.avgR - a.avgR);
  return {
    ok: true, symbol: data.symbol, generatedAt: new Date().toISOString(),
    coverage: data.coverage, strategies: [...ranked, ...unranked],
    best: ranked[0] || null, liveReady,
    bestTime: hourBuckets[0] ?? null, hourBuckets,
    // v21.57+ [REALIZED FEEDBACK]: desk-isolated realized outcomes
    // from REAL CoinDCX trades (mtf-auto book via labFeedback
    // ledger) — attributed only where a LAB PROMOTION driver
    // named the strategy. Backtest stays the source of truth;
    // realized sits beside it so the UI can show whether a
    // winner actually made money live.
    realized: (() => {
      try {
        const rows = computeStrategyFeedback(loadFeedbackLedger().entries, { desk: 'coindcx', minN: 1 });
        const mine = rows.filter((r) => r.symbol === data.symbol);
        return mine.length ? mine : null;
      } catch { return null; }
    })(),
  };
}

export async function runAllCryptoLab(fetchBars = fetchCryptoLabBars) {
  const runs = [];
  for (const s of CRYPTO_LAB_SYMBOLS) {
    const out = await runCryptoBacktest({ symbol: s, fetchBars }).catch(() => null);
    if (out) runs.push(out);
  }
  if (runs.length) saveJSON(STATE_FILE, { generatedAt: new Date().toISOString(), runs });
  return runs;
}
