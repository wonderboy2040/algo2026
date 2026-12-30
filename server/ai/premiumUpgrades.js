// ============================================================
// server/ai/premiumUpgrades.js — MONETERY-DERIVED UPGRADES
// ------------------------------------------------------------
// Five upgrades from phadmahadev-ops/monetery-terminal (MIT),
// re-implemented on this repo's engines. All pure + test-locked
// except the two Angel One fetchers (getOIData / optionGreek).
//
//   1. Day-open OI (getOIData) — session-open OI per contract,
//      so buildup is intraday (vs 09:15) not vs previous close.
//   2. optionGreek merge — delta/gamma/theta/vega/IV per strike.
//   3. Pre-session regime (lab/regime.py): ER10 + VIX + trend,
//      computed ONLY from data known at yesterday's close.
//   4. FVG/OB lifecycle (sm/smc.py): touched/filled, tested/broken.
//   5. Premium-candle backtest harness (lab/engine.py rules):
//      next-bar-open entry, stop before entry, 8 exits evaluated
//      simultaneously, max 1/day, cost-in-R gate, 09:20–14:30
//      entries, 15:15 square-off, IS/OOS split. BUY-premium only
//      (CE long when premium rises, PE long when premium falls).
// ============================================================
import { angelHistorical, angelFeedEnabled } from './angelOne.js';
import { fetchYahooDailyCloses } from './data.js';
import { efficiencyRatio } from './lib/indicators.js';

const r2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);
const IST_OFFSET_MS = 19_800_000;

function istParts(ms) {
  const d = new Date(Number(ms) + IST_OFFSET_MS);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), weekday: d.getUTCDay() };
}
// Bar timestamps arrive in MILLISECONDS from every production fetch path
// (fetchPremiumCandles / premiumFlow) but older fixtures use SECONDS.
// Normalize once here: values < 1e12 are seconds (pre-2001 in ms), >= 1e12
// are already ms. All istParts call sites MUST go through barMs() — the
// previous `bars[i].time * 1000` assumed seconds and broke every
// production backtest (each 5m bar landed ~3.47 bogus days apart).
function barMs(bar) {
  const t = Number(bar?.time);
  if (!Number.isFinite(t) || t <= 0) return NaN;
  return t < 1e12 ? t * 1000 : t;
}

// ---------------------------------------------------------------- day-open OI
const _oiOpenCache = new Map(); // `${token}|${day}` -> { val, at }
export function __clearOiOpenCacheForTests() { _oiOpenCache.clear(); }

/** Session-day key for the 09:15 open OI. Before 09:15 (or weekend)
 *  the last trading day is used — same rule as monetery _oi_open. */
export function sessionOpenDayKey(nowMs = Date.now()) {
  const p = istParts(nowMs);
  let d = new Date(`${p.date}T00:00:00Z`);
  if (p.weekday >= 6 || p.mins < 555) {
    d = new Date(d.getTime() - 86_400_000);
    while (d.getUTCDay() >= 6) d = new Date(d.getTime() - 86_400_000);
  }
  return d.toISOString().slice(0, 10);
}

export async function fetchDayOpenOi(contract, { nowMs = Date.now(), ttlMs = 30 * 60_000 } = {}) {
  if (!contract?.token || !angelFeedEnabled()) return null;
  const key = `${contract.token}|${sessionOpenDayKey(nowMs)}`;
  const hit = _oiOpenCache.get(key);
  if (hit && nowMs - hit.at < ttlMs) return hit.val;
  const day = key.split('|')[1];
  let val = null;
  try {
    const data = await angelHistorical('/rest/secure/angelbroking/historical/v1/getOIData', {
      method: 'POST',
      body: { exchange: contract.exchange || 'NFO', symboltoken: String(contract.token), interval: 'FIVE_MINUTE', fromdate: `${day} 09:15`, todate: `${day} 15:30` },
    });
    if (Array.isArray(data) && data.length) {
      const first = data[0];
      const oi = Number(first?.oi ?? first?.openInterest ?? first?.[0]?.oi ?? NaN);
      if (Number.isFinite(oi)) val = oi;
    }
  } catch { val = null; }
  _oiOpenCache.set(key, { val, at: nowMs });
  return val;
}

/** Merge day-open OI into flow rows: ce/pe_oi_day_open, ce/pe_oi_intra_chg.
 *  Rows without a day-open value keep the daily changeinOpenInterest read. */
export function mergeDayOpenOi(rows, dayOpen) {
  if (!Array.isArray(rows) || !dayOpen) return rows;
  return rows.map((r) => {
    const out = { ...r };
    for (const side of ['ce', 'pe']) {
      const key = `${side}:${r.strike}`;
      const open = dayOpen[key];
      if (Number.isFinite(open) && open >= 0) {
        out[`${side}_oi_day_open`] = open;
        out[`${side}_oi_intra_chg`] = r[`${side}_oi`] - open;
        out[`${side}_oi_intra_chg_pct`] = open > 0 ? r2(((r[`${side}_oi`] - open) / open) * 100) : null;
        out[`${side}_oi_source`] = 'day-open';
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------- optionGreek
const _greekCache = new Map();
export function __clearGreeksCacheForTests() { _greekCache.clear(); }

/** Angel optionGreek for one expiry: strike -> { CE: {...greeks}, PE: {...} }.
 *  Best-effort: returns {} when Angel is off or the call fails. */
export async function fetchOptionGreeks(name, expiry) {
  const u = String(name || '').toUpperCase();
  const exp = String(expiry || '');
  if (!u || !exp || !angelFeedEnabled()) return {};
  const key = `${u}|${exp}`;
  const hit = _greekCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  let data = null;
  try {
    data = await angelHistorical('/rest/secure/angelbroking/marketData/v1/optionGreek', {
      method: 'POST', body: { name: u, expirydate: exp },
    });
  } catch { data = null; }
  const out = {};
  if (Array.isArray(data)) {
    for (const r of data) {
      const k = Number(r?.strikePrice);
      if (!(k > 0)) continue;
      const side = String(r?.optionType || '').toUpperCase().endsWith('CE') ? 'CE' : 'PE';
      (out[k] || (out[k] = {}))[side] = {
        delta: r2(r?.delta), gamma: r2(r?.gamma), theta: r2(r?.theta), vega: r2(r?.vega),
        iv: r2(r?.impliedVolatility), tradeVolume: r2(r?.tradeVolume),
      };
    }
  }
  _greekCache.set(key, { at: Date.now(), data: out });
  return out;
}

/** Attach greeks to desk rows (callGreeks/putGreeks, callIV/putIV fallback). */
export function mergeGreeks(rows, greeks) {
  if (!Array.isArray(rows) || !greeks) return rows;
  return rows.map((r) => {
    const g = greeks[r.strike];
    if (!g) return r;
    return {
      ...r,
      callGreeks: g.CE || r.callGreeks,
      putGreeks: g.PE || r.putGreeks,
      callIV: g.CE?.iv ?? r.callIV,
      putIV: g.PE?.iv ?? r.putIV,
      greeksLive: Boolean(g.CE || g.PE),
    };
  });
}

// ---------------------------------------------------------------- pre-session regime
/** Yesterday-close-only regime. closes: ascending daily closes (last = yesterday).
 *  vixCloses: ascending daily VIX closes aligned by date position (last = yesterday). */
export function preSessionRegime(closes, vixCloses = null, { nowMs = Date.now() } = {}) {
  if (!Array.isArray(closes) || closes.length < 12) {
    return { ok: false, reason: 'insufficient daily history', regime: 'UNKNOWN', allowStrong: true, checks: [] };
  }
  const clean = closes.map(Number).filter((v) => Number.isFinite(v) && v > 0);
  if (clean.length < 12) return { ok: false, reason: 'insufficient daily history', regime: 'UNKNOWN', allowStrong: true, checks: [] };
  const er10 = efficiencyRatio(clean, 10);
  const ema20 = emaLast(clean, 20), ema50 = emaLast(clean, 50);
  const last = clean[clean.length - 1];
  const uptrend = ema20 != null && ema50 != null && last > ema20 && ema20 > ema50;
  const downtrend = ema20 != null && ema50 != null && last < ema20 && ema20 < ema50;
  const rng5 = rangePct(clean.slice(-6));
  const vix = Array.isArray(vixCloses) && vixCloses.length >= 6 ? vixCloses.map(Number).filter((v) => Number.isFinite(v) && v > 0) : null;
  const vixNow = vix?.at(-1) ?? null;
  const vixChg5 = vix && vix.length >= 6 ? r2(((vix.at(-1) - vix.at(-6)) / vix.at(-6)) * 100) : null;
  const trending = er10 != null && er10 >= 0.28;
  const chop = er10 != null && er10 < 0.17;
  const regime = chop ? 'CHOP' : uptrend ? 'UPTREND' : downtrend ? 'DOWNTREND' : 'MIXED';
  const vixHot = vixNow != null && vixNow >= 18;
  const vixSpiking = vixChg5 != null && vixChg5 >= 10;
  // STRONG premium signals are blocked only on chop + VIX stress (honest
  // degrade: unknown regime never blocks).
  const allowStrong = !(chop && (vixHot || vixSpiking));
  return {
    ok: true, regime, trending, chop, uptrend, downtrend,
    er10: er10 != null ? r2(er10) : null, rng5,
    vix: vixNow != null ? r2(vixNow) : null, vixChg5,
    allowStrong,
    computedAt: nowMs,
    asOf: 'yesterday-close',
    checks: [
      `ER10 ${er10 != null ? r2(er10) : '—'} ${trending ? '(trending)' : chop ? '(chop)' : ''}`,
      `EMA20/50 ${uptrend ? 'bull stack' : downtrend ? 'bear stack' : 'no stack'}`,
      `VIX ${vixNow != null ? r2(vixNow) : '—'} (${vixChg5 != null ? `${vixChg5}% / 5d` : 'n/a'})`,
      allowStrong ? 'STRONG allowed' : 'STRONG blocked: chop + VIX stress',
    ],
  };
}
function emaLast(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
function rangePct(closes) {
  if (!Array.isArray(closes) || closes.length < 2 || !(closes.at(-1) > 0)) return null;
  const highs = closes.slice(-5);
  return r2(((Math.max(...highs) - Math.min(...highs)) / closes.at(-1)) * 100);
}

export async function getPreSessionRegime() {
  try {
    const [nifty, vix] = await Promise.all([
      fetchYahooDailyCloses('^NSEI', '6mo').catch(() => []),
      fetchYahooDailyCloses('^INDIAVIX', '6mo').catch(() => []),
    ]);
    return preSessionRegime(nifty, vix);
  } catch { return { ok: false, reason: 'regime fetch failed', regime: 'UNKNOWN', allowStrong: true, checks: [] }; }
}

// ---------------------------------------------------------------- FVG / OB lifecycle
/** Scan all FVGs in the window and track touched/filled (monetery sm/smc.fvgs). */
export function fvgLifecycle(candles, lookback = 300) {
  if (!Array.isArray(candles) || candles.length < 3) return [];
  const win = candles.slice(-lookback);
  const n = win.length;
  const out = [];
  for (let i = 2; i < n; i++) {
    if (win[i].low > win[i - 2].high) {
      out.push({ dir: 1, lo: win[i - 2].high, hi: win[i].low, formedAt: win[i].time, _i: i });
    } else if (win[i].high < win[i - 2].low) {
      out.push({ dir: -1, lo: win[i].high, hi: win[i - 2].low, formedAt: win[i].time, _i: i });
    }
  }
  for (const g of out) {
    let touched = false, filled = false;
    for (let j = g._i + 1; j < n; j++) {
      if (g.dir > 0) {
        if (win[j].low <= g.hi) touched = true;
        if (win[j].low <= g.lo) { filled = true; break; }
      } else {
        if (win[j].high >= g.lo) touched = true;
        if (win[j].high >= g.hi) { filled = true; break; }
      }
    }
    g.status = filled ? 'filled' : touched ? 'touched' : 'untouched';
    delete g._i;
  }
  return out.reverse();
}

/** Order blocks from structure events: last opposite candle before the
 *  impulse, with tested/broken state (monetery sm/smc.order_blocks). */
export function orderBlockLifecycle(candles, events, lookback = 300) {
  if (!Array.isArray(candles) || !Array.isArray(events) || !events.length) return [];
  const win = candles.slice(-lookback);
  const idx = new Map(win.map((c, i) => [c.time, i]));
  const out = [];
  for (const e of events) {
    const k = idx.get(e.time);
    if (k == null || k === 0) continue;
    const s = e.dir > 0 ? 1 : -1;
    let j = null;
    for (let m = k - 1; m >= Math.max(0, k - 15); m--) {
      const bearish = win[m].close < win[m].open;
      if ((s > 0 && bearish) || (s < 0 && !bearish)) { j = m; break; }
    }
    if (j == null) continue;
    const ob = {
      dir: s, type: e.type, lo: win[j].low, hi: win[j].high,
      formed: win[j].time, breakTime: e.time,
    };
    let tested = false, broken = false;
    for (let t = k + 1; t < win.length; t++) {
      if (s > 0) {
        if (win[t].low <= ob.hi) tested = true;
        if (win[t].close < ob.lo) { broken = true; break; }
      } else {
        if (win[t].high >= ob.lo) tested = true;
        if (win[t].close > ob.hi) { broken = true; break; }
      }
    }
    ob.tested = tested; ob.broken = broken; ob.status = broken ? 'broken' : tested ? 'tested' : 'untested';
    out.push(ob);
  }
  return out.reverse();
}

// ---------------------------------------------------------------- premium backtest
/** Build no-lookahead premium features (ATR, EMA9/21/50, VWAP, RSI14)
 *  from the bars array. Returns per-bar arrays aligned with bars. */
export function premiumFeatures(bars) {
  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const atrSeries = new Array(n).fill(null);
  let atr = null;
  for (let i = 1; i < n; i++) {
    const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    atr = atr == null ? tr : (atr * 13 + tr) / 14;
    atrSeries[i] = atr;
  }
  const emaArr = (period) => {
    const out = new Array(n).fill(null);
    if (n < period) return out;
    const k = 2 / (period + 1);
    let e = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
    out[period - 1] = e;
    for (let i = period; i < n; i++) { e = closes[i] * k + e * (1 - k); out[i] = e; }
    return out;
  };
  const vwapSeries = new Array(n).fill(null);
  const byDay = new Map();
  for (let i = 0; i < n; i++) {
    const d = istParts(barMs(bars[i])).date;
    const arr = byDay.get(d) || [];
    arr.push(i); byDay.set(d, arr);
  }
  for (const arr of byDay.values()) {
    let pv = 0, vol = 0;
    for (const i of arr) {
      const v = bars[i].volume || 0;
      pv += (bars[i].high + bars[i].low + bars[i].close) / 3 * v;
      vol += v;
      vwapSeries[i] = vol > 0 ? pv / vol : null;
    }
  }
  const rsiSeries = new Array(n).fill(null);
  if (n > 14) {
    let g = 0, l = 0;
    for (let i = 1; i <= 14; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= 14; l /= 14;
    for (let i = 14; i < n; i++) {
      if (i > 14) {
        const d = closes[i] - closes[i - 1];
        if (d > 0) g = (g * 13 + d) / 14; else l = (l * 13 - d) / 14;
      }
      rsiSeries[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
  }
  return { atr: atrSeries, ema9: emaArr(9), ema21: emaArr(21), ema50: emaArr(50), vwap: vwapSeries, rsi: rsiSeries };
}

/** Exit evaluation for a BUY-premium trade. Entry at bar ie open,
 *  stop set before entry. Returns { mode -> R } (gross, before costs). */
export function premiumExits(bars, ie, stop, modeSet = ['rr1', 'rr15', 'rr2', 'rr3', 'be2', 'scale', 'trail', 'eod']) {
  const e = bars[ie].open;
  const r = e - stop;
  if (!(r > 0)) return null;
  const xe = exitIdx(bars, ie); // last bar closing ≤ 15:15 IST
  const H = bars.slice(ie, xe + 1).map((b) => b.high);
  const L = bars.slice(ie, xe + 1).map((b) => b.low);
  const C = bars.slice(ie, xe + 1).map((b) => b.close);
  const m = H.length;
  const out = {};
  const ks = firstIdx(L, (v) => v <= stop);
  const eodR = (C[m - 1] - e) / r;
  const mfeSlice = H.slice(0, ks >= 0 ? ks + 1 : m);
  out.mfe = r2((Math.max(...mfeSlice) - e) / r);
  for (const [name, rr] of [['rr1', 1], ['rr15', 1.5], ['rr2', 2], ['rr3', 3]]) {
    const kt = firstIdx(H, (v) => v >= e + rr * r);
    out[name] = ks >= 0 && (kt < 0 || ks <= kt) ? -1 : kt >= 0 ? rr : eodR;
  }
  out.eod = ks >= 0 ? -1 : eodR;
  const k1 = firstIdx(H, (v) => v >= e + r);
  const after = (target) => {
    for (let j = k1 + 1; j < m; j++) {
      if (L[j] <= e) return 0;
      if (H[j] >= e + target * r) return target;
    }
    return Math.min(C[m - 1] - e, 0) / r < 0 ? 0 : (C[m - 1] - e) / r;
  };
  if (ks >= 0 && (k1 < 0 || ks <= k1)) { out.be2 = -1; out.scale = -1; }
  else if (k1 < 0) { out.be2 = eodR; out.scale = eodR; }
  else { out.be2 = after(2); out.scale = 0.5 + 0.5 * after(3); }
  // chandelier trail: 2.5xATR under peak, breakeven after 1R
  let stopCur = stop, peak = e, res = eodR;
  for (let j = 0; j < m; j++) {
    if (L[j] <= stopCur) { res = (Math.min(stopCur, bars[ie + j].open) - e) / r; break; }
    peak = Math.max(peak, H[j]);
    if (peak >= e + r) stopCur = Math.max(stopCur, e);
    const a = bars[ie + j].atr || 0;
    if (a > 0) stopCur = Math.max(stopCur, peak - 2.5 * a);
  }
  out.trail = res;
  const picked = {};
  for (const k of modeSet) if (k in out) picked[k] = out[k];
  if ('mfe' in out) picked.mfe = out.mfe;
  return picked;
}
function firstIdx(arr, pred) {
  for (let i = 0; i < arr.length; i++) if (pred(arr[i], i)) return i;
  return -1;
}
export function exitIdx(bars, ie) {
  // last bar whose close is at or before 15:15 IST (915) on the entry day
  const day = istParts(barMs(bars[ie])).date;
  let last = ie;
  for (let i = ie; i < bars.length; i++) {
    if (istParts(barMs(bars[i])).date !== day) break;
    if (istParts(barMs(bars[i])).mins + 5 <= 915) last = i;
  }
  return last;
}

/** Signal: last closed bar i qualifies when premium closes above VWAP
 *  and EMA9>EMA21>EMA50 (long premium). Stop = 0.5xATR below entry
 *  (premiumTradePlan convention). No-lookahead: only bars ≤ i. */
export function premiumSignalAt(bars, f, i) {
  if (!f || !f.ema9[i] || !f.ema21[i] || !f.ema50[i] || !f.atr[i] || !f.vwap[i]) return null;
  const b = bars[i];
  if (b.close > f.vwap[i] && f.ema9[i] > f.ema21[i] && f.ema21[i] > f.ema50[i]) {
    const stop = b.close - 0.5 * f.atr[i];
    return { dir: 1, stop, atr: f.atr[i] };
  }
  return null;
}

export const PREMIUM_EXITS = ['rr1', 'rr15', 'rr2', 'rr3', 'be2', 'scale', 'trail', 'eod'];

/** Full harness over one premium series. Cost in R: options STT 0.1% of
 *  premium per round trip → cost_r = (0.001 * 2 + 0.00035*2) / riskPct. */
export function runPremiumBacktest(bars, { maxCostR = 0.2, entryMaxMin = 870, entryMinMin = 560 } = {}) {
  if (!Array.isArray(bars) || bars.length < 55) return { ok: false, reason: 'insufficient premium bars', trades: [] };
  const f = premiumFeatures(bars);
  const enriched = bars.map((b, i) => ({ ...b, atr: f.atr[i] }));
  const trades = [];
  const takenDays = new Set();
  for (let i = 54; i < bars.length - 1; i++) {
    const mins = istParts(barMs(bars[i])).mins;
    if (mins < entryMinMin || mins > entryMaxMin) continue;
    const day = istParts(barMs(bars[i])).date;
    if (takenDays.has(day)) continue;
    const sig = premiumSignalAt(bars, f, i);
    if (!sig) continue;
    const ie = i + 1;
    if (istParts(barMs(bars[ie])).date !== day) continue;
    const entry = bars[ie].open;
    const risk = entry - sig.stop;
    if (!(risk > 0)) continue;
    const costR = (0.001 + 0.0007) / (risk / entry); // STT 0.1% + txn 0.035% x2, per monetery cost model
    if (costR > maxCostR) continue;
    const exits = premiumExits(enriched, ie, sig.stop);
    if (!exits) continue;
    takenDays.add(day);
    trades.push({
      day, ie, entry: r2(entry), stop: r2(sig.stop), atr: r2(sig.atr),
      costR: r2(costR), exits, mfe: r2(exits.mfe),
    });
  }
  return { ok: true, trades, exits: PREMIUM_EXITS, maxCostR, count: trades.length };
}

export function summarizePremiumTrades(trades, splitFrac = 0.67, minN = 20) {
  if (!Array.isArray(trades) || !trades.length) return { ok: false, reason: 'no trades' };
  const days = [...new Set(trades.map((t) => t.day))].sort();
  const cut = days[Math.floor(days.length * splitFrac)] || days[0];
  const statsOf = (subset) => {
    const net = subset.flatMap((t) => PREMIUM_EXITS.map((m) => (t.exits[m] ?? 0) - t.costR));
    if (!net.length) return { n: 0, avgR: 0, winPct: 0, PF: null };
    const pos = net.filter((v) => v > 0).reduce((a, b) => a + b, 0);
    const neg = -net.filter((v) => v < 0).reduce((a, b) => a + b, 0);
    return { n: net.length, avgR: r2(net.reduce((a, b) => a + b, 0) / net.length), winPct: r2(net.filter((v) => v > 0).length / net.length * 100), PF: neg > 0 ? r2(pos / neg) : null };
  };
  const all = statsOf(trades);
  const isT = trades.filter((t) => t.day < cut), oosT = trades.filter((t) => t.day >= cut);
  return {
    ok: true, n: trades.length, days: days.length, splitAt: cut,
    all, is: isT.length >= minN ? statsOf(isT) : { n: isT.length, insufficient: true },
    oos: oosT.length >= minN ? statsOf(oosT) : { n: oosT.length, insufficient: true },
  };
}

export async function getPremiumBacktest({ symbol, expiry, strike, side, interval = '5' }) {
  const { getPremiumCandles } = await import('./premiumFlow.js');
  const pc = await getPremiumCandles({ symbol, expiry, strike, side, interval });
  const bt = runPremiumBacktest(pc.candles);
  return { ...pc, backtest: bt, summary: summarizePremiumTrades(bt.trades) };
}
