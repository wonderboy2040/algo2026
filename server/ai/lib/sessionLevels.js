// ============================================================
// server/ai/lib/sessionLevels.js — SESSION / LEVEL FEATURES
// ------------------------------------------------------------
// Monetery Terminal (MIT) lab/features.py port, re-implemented
// for the NSE F&O board's 5m/15m intraday bars. All features are
// no-lookahead: value at bar i uses bars <= i only, and opening
// ranges / previous-day levels are masked until known (opening
// range exists only after its window; PDH/PDL/PDC only from the
// previous session). `time` is epoch ms (UTC); IST = UTC+05:30.
// ============================================================
const IST_OFFSET_MS = 19_800_000;
const r2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);

function istParts(tsMs) {
  const d = new Date(Number(tsMs) + IST_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = new Array(period - 1).fill(null);
  out.push(e);
  for (let i = period; i < values.length; i++) { e = values[i] * k + e * (1 - k); out.push(e); }
  return out;
}

function wilderRsiSeries(closes, period) {
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  g /= period; l /= period;
  for (let i = period; i < closes.length; i++) {
    if (i > period) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) g = (g * (period - 1) + d) / period; else l = (l * (period - 1) - d) / period;
    }
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / Math.max(l, 1e-12));
  }
  return out;
}

/**
 * CPR / pivots from previous-day high/low/close (monetery features.py).
 * P = (H+L+C)/3, BC = (H+L)/2, top = max(BC, 2P-BC), bot = min(...).
 * r1 = 2P - L, s1 = 2P - H. `narrow` = (top-bot)/close < 0.004.
 */
export function centralPivotRange(pdh, pdl, pdc) {
  if (!(pdh > 0) || !(pdl > 0) || !(pdc > 0)) return null;
  const p = (pdh + pdl + pdc) / 3;
  const bc = (pdh + pdl) / 2;
  const alt = 2 * p - bc;
  const top = Math.max(bc, alt);
  const bot = Math.min(bc, alt);
  return { p: r2(p), bc: r2(bc), top: r2(top), bottom: r2(bot), r1: r2(2 * p - pdl), s1: r2(2 * p - pdh), widthPct: r2(((top - bot) / pdc) * 100) };
}

/**
 * Full session feature pack for intraday bars (oldest-first).
 * Returns per-bar arrays aligned with `bars` plus session context.
 * features: or15h/or15l, or30h/or30l (masked until window closes),
 *   pdh/pdl/pdc, cprTop/cprBot, r1/s1, gapPct, chgPct, hod/lod,
 *   hodPrev/lodPrev, nr7 (previous day), rvol (cumulative volume vs
 *   same-bar 10-day avg), rsi2, k (bar index in day), mins, day.
 */
export function sessionFeatures(bars) {
  const n = Array.isArray(bars) ? bars.length : 0;
  const empty = {
    or15h: [], or15l: [], or30h: [], or30l: [], pdh: [], pdl: [], pdc: [],
    cprTop: [], cprBot: [], r1: [], s1: [], gapPct: [], chgPct: [],
    hod: [], lod: [], hodPrev: [], lodPrev: [], nr7: [], rvol: [], rsi2: [], k: [], mins: [], day: [],
  };
  if (n < 2) return empty;
  const enriched = bars.map((b) => ({ ...b, ...istParts(b.time) }));
  const closes = enriched.map((b) => b.close);
  const rsi2 = wilderRsiSeries(closes, 2);
  const byDay = new Map();
  for (let i = 0; i < enriched.length; i++) {
    if (!byDay.has(enriched[i].day)) byDay.set(enriched[i].day, []);
    byDay.get(enriched[i].day).push(i);
  }
  const days = [...byDay.keys()].sort();
  const F = { ...empty };
  // per-day passes
  let prevStats = null; // { high, low, close, nr7Range } of previous session
  const dayOf = {};
  for (let di = 0; di < days.length; di++) {
    const idxs = byDay.get(days[di]);
    const first = enriched[idxs[0]];
    const prev = prevStats;
    let hod = -Infinity, lod = Infinity;
    const or15Bars = idxs.filter((i) => enriched[i].mins >= 555 && enriched[i].mins < 570);
    const or30Bars = idxs.filter((i) => enriched[i].mins >= 555 && enriched[i].mins < 585);
    // OR15/OR30 are known only AFTER the window closes (no look-ahead):
    // per-bar masking, same as monetery `np.where(k >= nb, hh, np.nan)`.
    const or15h = or15Bars.length ? Math.max(...or15Bars.map((i) => enriched[i].high)) : null;
    const or15l = or15Bars.length ? Math.min(...or15Bars.map((i) => enriched[i].low)) : null;
    const or30h = or30Bars.length ? Math.max(...or30Bars.map((i) => enriched[i].high)) : null;
    const or30l = or30Bars.length ? Math.min(...or30Bars.map((i) => enriched[i].low)) : null;
    const cpr = prev ? centralPivotRange(prev.high, prev.low, prev.close) : null;
    for (let j = 0; j < idxs.length; j++) {
      const i = idxs[j];
      const b = enriched[i];
      hod = Math.max(hod, b.high); lod = Math.min(lod, b.low);
      F.k[i] = j; F.mins[i] = b.mins; F.day[i] = b.day; F.rsi2[i] = rsi2[i];
      F.hod[i] = hod; F.lod[i] = lod;
      F.hodPrev[i] = j > 0 ? Math.max(...idxs.slice(0, j).map((x) => enriched[x].high)) : null;
      F.lodPrev[i] = j > 0 ? Math.min(...idxs.slice(0, j).map((x) => enriched[x].low)) : null;
      F.or15h[i] = b.mins >= 570 ? or15h : null; F.or15l[i] = b.mins >= 570 ? or15l : null;
      F.or30h[i] = b.mins >= 585 ? or30h : null; F.or30l[i] = b.mins >= 585 ? or30l : null;
      F.pdh[i] = prev?.high ?? null; F.pdl[i] = prev?.low ?? null; F.pdc[i] = prev?.close ?? null;
      F.cprTop[i] = cpr?.top ?? null; F.cprBot[i] = cpr?.bottom ?? null;
      F.r1[i] = cpr?.r1 ?? null; F.s1[i] = cpr?.s1 ?? null;
      F.gapPct[i] = prev?.close ? r2(((first.open / prev.close) - 1) * 100) : null;
      F.chgPct[i] = prev?.close ? r2(((b.close / prev.close) - 1) * 100) : null;
      F.nr7[i] = prev?.nr7 ?? null;
    }
    prevStats = {
      high: Math.max(...idxs.map((i) => enriched[i].high)),
      low: Math.min(...idxs.map((i) => enriched[i].low)),
      close: enriched[idxs.at(-1)].close,
      nr7: null, // filled below (needs 7-day window)
    };
    dayOf[days[di]] = idxs;
  }
  // NR7: today's range is the smallest of the last 7 daily ranges (yesterday's flag)
  const dailyRanges = days.map((d) => {
    const idxs = dayOf[d];
    return Math.max(...idxs.map((i) => enriched[i].high)) - Math.min(...idxs.map((i) => enriched[i].low));
  });
  for (let di = 1; di < days.length; di++) {
    const window = dailyRanges.slice(Math.max(0, di - 7), di + 1);
    const flag = dailyRanges[di] <= Math.min(...window) + 1e-12;
    for (const i of dayOf[days[di]]) F.nr7[i] = flag;
  }
  // RVOL: today's cumulative volume vs mean of last 10 days at same bar index
  const cumByDay = days.map((d) => {
    let cum = 0;
    return dayOf[d].map((i) => { cum += Number(enriched[i].volume) || 0; return cum; });
  });
  for (let di = 0; di < days.length; di++) {
    const idxs = dayOf[days[di]];
    for (let j = 0; j < idxs.length; j++) {
      const hist = [];
      for (let p = Math.max(0, di - 10); p < di; p++) {
        if (cumByDay[p][j] != null) hist.push(cumByDay[p][j]);
      }
      F.rvol[idxs[j]] = hist.length >= 5 ? r2(cumByDay[di][j] / (hist.reduce((a, b) => a + b, 0) / hist.length)) : null;
    }
  }
  return F;
}

/** Daily context from daily closes (yesterday-close only): daily up/down
 *  stack (EMA20 > EMA50), daily ATR %, 5-day return. */
export function dailyContext(dailyCloses) {
  if (!Array.isArray(dailyCloses) || dailyCloses.length < 21) return null;
  const closes = dailyCloses.map(Number).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 21) return null;
  const e20 = emaSeries(closes, 20).at(-1);
  const e50 = closes.length >= 50 ? emaSeries(closes, 50).at(-1) : null;
  const last = closes.at(-1);
  const up = e20 != null && e50 != null && last > e20 && e20 > e50;
  const dn = e20 != null && e50 != null && last < e20 && e20 < e50;
  const ret5 = closes.length >= 6 ? r2(((last - closes.at(-6)) / closes.at(-6)) * 100) : null;
  return { up, dn, stack: up ? 1 : dn ? -1 : 0, ema20: r2(e20), ema50: r2(e50), ret5, close: r2(last) };
}

/** Relative strength vs index: symbol 5-day return minus index 5-day return. */
export function relativeStrength(symbolCloses, indexCloses) {
  const ret5 = (arr) => (Array.isArray(arr) && arr.length >= 6 && arr.at(-6) > 0
    ? ((arr.at(-1) - arr.at(-6)) / arr.at(-6)) * 100 : null);
  const s = ret5(symbolCloses), i = ret5(indexCloses);
  return s != null && i != null ? r2(s - i) : null;
}

/** Donchian channel (previous `period` bars, excluding current bar). */
export function donchianChannel(bars, period = 20) {
  if (!Array.isArray(bars) || bars.length <= period) return null;
  const prev = bars.slice(-period - 1, -1);
  if (prev.length < period) return null;
  return { high: Math.max(...prev.map((b) => b.high)), low: Math.min(...prev.map((b) => b.low)) };
}

/** Keltner upper/lower: EMA(period) ± mult × ATR(atrPeriod). */
export function keltnerBands(bars, { period = 20, mult = 1.5, atrPeriod = 10 } = {}) {
  if (!Array.isArray(bars) || bars.length < Math.max(period, atrPeriod) + 1) return null;
  const closes = bars.map((b) => b.close);
  const mid = emaSeries(closes, period).at(-1);
  let atr = null;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    atr = atr == null ? tr : (atr * (atrPeriod - 1) + tr) / atrPeriod;
  }
  if (mid == null || !(atr > 0)) return null;
  return { mid: r2(mid), upper: r2(mid + mult * atr), lower: r2(mid - mult * atr), atr: r2(atr) };
}

/** Cross-up: previous close <= level and current close > level. */
export function crossUpLevel(prevClose, close, level) {
  return level != null && prevClose != null && prevClose <= level && close > level;
}
export function crossDownLevel(prevClose, close, level) {
  return level != null && prevClose != null && prevClose >= level && close < level;
}
