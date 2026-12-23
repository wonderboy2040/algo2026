// ============================================================
// server/ai/premiumCandleEngine.js — PREMIUM CANDLE DESK
// ------------------------------------------------------------
// Monetery-terminal pattern, wired to Angel One SmartAPI:
//   • Option premium candles (Angel historical getCandleData, NFO)
//     for the ATM CE / PE of the current weekly expiry (NIFTY/SENSEX).
//   • Premium-candle quality layers (all from candle geometry, no
//     underlying spot guesswork):
//       - Body dominance + close-in-range (impulse vs chop)
//       - EMA 9/21/50 ribbon alignment (trend on the premium itself)
//       - SuperTrend(10,3) on premium bars
//       - RSI(14) in momentum zone (55-78 long / 22-45 short)
//       - ADX(14) >= 20 (trend power, anti-chop)
//       - Volume expansion > 1.2x SMA20 volume
//       - VWAP bias (premium above VWAP for CE, below for PE)
//       - 3-bar displacement >= 1.5x ATR(14)
//       - MACD histogram slope in the trade direction
//   • Strong (score >= 75) + PAKKA alignment (spot bias agrees with
//     the premium direction) => BULLISH (BUY CE) / BEARISH (BUY PE).
//     Spot bias comes from the existing NSE F&O board (5m/15m).
//   • Trade plan is on the PREMIUM: SL = 0.5xATR, T1 = 1.0xATR,
//     T2 = 1.8xATR from the last premium close.
// Honest by construction: Angel off / premium history empty =>
// available:false with a reason. No fabricated premium data.
// Signal-only desk — no order execution, no auto-trade.
// ============================================================

import {
  angelPrivate,
  angelFeedEnabled,
  resolveAngelOptionContract,
} from './angelOne.js';
import { getOptionsDesk } from './optionsDesk.js';
import { fetchYahoo5mCandles, fetchYahooIntradayCandles } from './signals.js';
import {
  ema,
  rsi,
  atr,
  adx,
  macd,
  supertrend,
  vwap,
} from './lib/indicators.js';
import { isNseOpen } from './data.js';
import { isNseMarketOpen } from '../intraday/time.js';
import { getPreSessionRegime, fvgLifecycle, orderBlockLifecycle } from './premiumUpgrades.js';

export const PREMIUM_INDICES = ['NIFTY', 'SENSEX'];
const STRIKE_STEPS = { NIFTY: 50, SENSEX: 100 };
const _cache = new Map();
const _CACHE_TTL_MS = 30_000;

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function _fmtIst(ms) {
  const d = new Date(ms + (330 + new Date(ms).getTimezoneOffset()) * 60_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

const INTERVAL_BY_MIN = { 1: 'ONE_MINUTE', 5: 'FIVE_MINUTE', 15: 'FIFTEEN_MINUTE' };
const DAYS_BY_MIN = { 1: 5, 5: 7, 15: 30 };

function _cacheKey(underlying, expiry, strike, optType, tfMin) {
  return `${underlying}|${expiry}|${strike}|${optType}|${tfMin}`;
}

/**
 * Premium candles for one option contract via Angel One historical API.
 * Returns ascending [{time(ms), open, high, low, close, volume}] or null
 * when Angel is off / contract unresolvable / history empty.
 */
export async function fetchPremiumCandles({ underlying, expiry, strike, optType, tfMin = 5 } = {}) {
  if (!angelFeedEnabled()) return null;
  const u = String(underlying || '').toUpperCase();
  const ot = String(optType || '').toUpperCase();
  const str = Math.round(Number(strike));
  const tf = INTERVAL_BY_MIN[tfMin] ? tfMin : 5;
  if (!u || !expiry || !Number.isFinite(str) || str <= 0 || (ot !== 'CE' && ot !== 'PE')) return null;

  const key = _cacheKey(u, expiry, str, ot, tf);
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < _CACHE_TTL_MS) return hit.bars;

  const meta = await resolveAngelOptionContract({ underlying: u, expiry, strike: str, optType: ot }).catch(() => null);
  if (!meta?.token) return null;
  const exchange = meta.exchange || 'NFO';
  const now = Date.now();
  const days = DAYS_BY_MIN[tf] || 7;
  const fromdate = _fmtIst(now - days * 86_400_000);
  const todate = _fmtIst(now);
  let raw = null;
  try {
    raw = await angelPrivate('/rest/secure/angelbroking/historical/v1/getCandleData', {
      method: 'POST',
      body: { exchange, symboltoken: String(meta.token), interval: INTERVAL_BY_MIN[tf], fromdate, todate },
    });
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length < 20) return null;
  const bars = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const tMs = Date.parse(String(row[0]));
    const o = Number(row[1]), h = Number(row[2]), l = Number(row[3]), c = Number(row[4]), v = Number(row[5]) || 0;
    if (!Number.isFinite(tMs) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
    bars.push({ time: tMs, open: o, high: h, low: l, close: c, volume: v });
  }
  bars.sort((a, b) => a.time - b.time);
  if (bars.length < 20) return null;
  _cache.set(key, { at: Date.now(), bars });
  return bars;
}

// ---------------- Pure scoring ----------------

/** Volume SMA over the last `period` bars (excluding current bar). */
function _volSma(bars, period = 20) {
  if (bars.length < period + 1) return null;
  const slice = bars.slice(-period - 1, -1);
  return slice.reduce((s, b) => s + (Number(b.volume) || 0), 0) / period;
}

/** Last-bar body dominance + close-in-range, direction-aware. */
function _bodyQuality(last, dir) {
  const range = last.high - last.low;
  if (!(range > 0)) return null;
  const body = Math.abs(last.close - last.open);
  const bodyPct = body / range;
  const closePos = dir === 1
    ? (last.close - last.low) / range
    : (last.high - last.close) / range;
  return { bodyPct, closePos, ok: bodyPct >= 0.6 && closePos >= 0.7 };
}

/**
 * Score one premium-candle series for the given leg direction.
 * dir: +1 = long premium (BUY CE, premium should rise), -1 = short premium (BUY PE).
 * Pure: no I/O. Returns { score, grade, direction, layers, indicators }.
 */
export function scorePremiumCandles(bars, { dir = 1, optType = 'CE' } = {}) {
  const direction = dir === 1 ? 'BULLISH' : 'BEARISH';
  const closes = Array.isArray(bars) ? bars.map((b) => b.close) : [];
  const last = bars?.at(-1);
  if (!last || closes.length < 55) {
    return { score: 0, grade: 'NO DATA', direction, layers: [], indicators: {}, ok: false, reason: 'premium candles < 55 bars' };
  }
  const layers = [];
  const indicators = {};
  let score = 0;

  // 1. Body dominance (impulse candle, not chop)
  const body = _bodyQuality(last, dir);
  if (body) {
    indicators.bodyPct = r2(body.bodyPct * 100);
    indicators.closePosPct = r2(body.closePos * 100);
    if (body.ok) { score += 18; layers.push({ id: 'body', ok: true, label: `Premium body ${Math.round(body.bodyPct * 100)}% · close ${Math.round(body.closePos * 100)}% range` }); }
    else layers.push({ id: 'body', ok: false, label: `Weak premium body ${Math.round(body.bodyPct * 100)}%` });
  }

  // 2. EMA ribbon alignment on premium
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  indicators.ema9 = r2(e9); indicators.ema21 = r2(e21); indicators.ema50 = r2(e50);
  if (e9 != null && e21 != null && e50 != null) {
    const aligned = dir === 1 ? e9 > e21 && e21 > e50 : e9 < e21 && e21 < e50;
    if (aligned) { score += 18; layers.push({ id: 'ema-ribbon', ok: true, label: 'EMA 9/21/50 ribbon aligned on premium' }); }
    else layers.push({ id: 'ema-ribbon', ok: false, label: 'EMA ribbon not aligned on premium' });
  }

  // 3. SuperTrend(10,3) on premium
  const st = supertrend(bars, 10, 3);
  indicators.supertrend = st ? st.direction : null;
  if (st && st.direction === dir) { score += 14; layers.push({ id: 'supertrend', ok: true, label: 'SuperTrend(10,3) in premium direction' }); }
  else layers.push({ id: 'supertrend', ok: false, label: 'SuperTrend not in premium direction' });

  // 4. RSI momentum zone (avoid blow-off longs / dead shorts)
  const r = rsi(closes, 14);
  indicators.rsi = r != null ? r2(r) : null;
  if (r != null) {
    const inZone = dir === 1 ? r >= 55 && r <= 78 : r >= 22 && r <= 45;
    if (inZone) { score += 12; layers.push({ id: 'rsi', ok: true, label: `RSI ${Math.round(r)} in momentum zone` }); }
    else layers.push({ id: 'rsi', ok: false, label: `RSI ${Math.round(r)} outside momentum zone` });
  }

  // 5. ADX trend power
  const ax = adx(bars, 14);
  indicators.adx = ax ? r2(ax.adx) : null;
  indicators.plusDI = ax ? r2(ax.plusDI) : null;
  indicators.minusDI = ax ? r2(ax.minusDI) : null;
  if (ax && ax.adx >= 20) { score += 12; layers.push({ id: 'adx', ok: true, label: `ADX ${Math.round(ax.adx)} — trend power` }); }
  else layers.push({ id: 'adx', ok: false, label: `ADX ${ax ? Math.round(ax.adx) : '—'} < 20 (chop risk)` });

  // 6. Volume expansion
  const volNow = Number(last.volume) || 0;
  const volSma = _volSma(bars, 20);
  indicators.volumeRatio = volSma && volSma > 0 ? r2(volNow / volSma) : null;
  if (volSma && volSma > 0 && volNow > 1.2 * volSma) { score += 8; layers.push({ id: 'volume', ok: true, label: `Premium volume ${Math.round(volNow / volSma * 100)}% of 20-bar avg` }); }
  else layers.push({ id: 'volume', ok: false, label: 'No premium volume expansion' });

  // 7. VWAP bias
  const vw = vwap(bars);
  indicators.vwap = r2(vw);
  if (vw != null && Number.isFinite(last.close)) {
    const ok = dir === 1 ? last.close > vw : last.close < vw;
    if (ok) { score += 10; layers.push({ id: 'vwap', ok: true, label: 'Premium on the trade side of VWAP' }); }
    else layers.push({ id: 'vwap', ok: false, label: 'Premium against VWAP' });
  }

  // 8. 3-bar displacement vs ATR
  const a = atr(bars, 14);
  indicators.atr = r2(a);
  if (a && a > 0 && bars.length >= 4) {
    const disp = dir === 1
      ? last.close - bars.at(-4).low
      : bars.at(-4).high - last.close;
    const dispRatio = disp / a;
    indicators.displacementAtr = r2(dispRatio);
    if (dispRatio >= 1.5) { score += 8; layers.push({ id: 'displacement', ok: true, label: `3-bar displacement ${dispRatio.toFixed(2)}x ATR` }); }
    else layers.push({ id: 'displacement', ok: false, label: `3-bar displacement only ${dispRatio.toFixed(2)}x ATR` });
  }

  // 9. MACD histogram slope in direction
  const m = macd(closes, 12, 26, 9);
  indicators.macdHistSlope = m ? r2(m.histSlope) : null;
  if (m && (dir === 1 ? m.histSlope > 0 : m.histSlope < 0)) { score += 6; layers.push({ id: 'macd', ok: true, label: 'MACD histogram rising in trade direction' }); }
  else layers.push({ id: 'macd', ok: false, label: 'MACD histogram not confirming' });

  // 10. FVG / OB lifecycle (monetery sm/smc.py): only UNFILLED FVGs and
  // UNBROKEN order blocks count; filled/broken levels are dead.
  try {
    const fvgs = fvgLifecycle(bars, 120);
    const liveFvg = fvgs.find((g) => g.dir === dir && g.status !== 'filled');
    indicators.fvgLive = liveFvg ? { lo: liveFvg.lo, hi: liveFvg.hi, status: liveFvg.status } : null;
    if (liveFvg && liveFvg.status === 'untouched') { score += 6; layers.push({ id: 'fvg', ok: true, label: `Live ${dir === 1 ? 'bullish' : 'bearish'} FVG untouched — magnet zone ${liveFvg.lo}–${liveFvg.hi}` }); }
    else if (liveFvg) { score += 3; layers.push({ id: 'fvg', ok: true, label: `Live FVG (${liveFvg.status}) — zone ${liveFvg.lo}–${liveFvg.hi}` }); }
    else layers.push({ id: 'fvg', ok: false, label: 'No live FVG in direction' });
    const events = [];
    for (let i = 1; i < bars.length; i++) {
      if (bars[i].close > bars[i - 1].high && dir === 1) events.push({ time: bars[i].time, dir: 1, type: 'BOS' });
      if (bars[i].close < bars[i - 1].low && dir === -1) events.push({ time: bars[i].time, dir: -1, type: 'BOS' });
    }
    const obs = orderBlockLifecycle(bars, events.slice(-6), 120);
    const liveOb = obs.find((o) => o.dir === dir && !o.broken);
    indicators.obLive = liveOb ? { lo: liveOb.lo, hi: liveOb.hi, status: liveOb.status } : null;
    if (liveOb && liveOb.status === 'untested') { score += 4; layers.push({ id: 'ob', ok: true, label: `Untested ${dir === 1 ? 'bullish' : 'bearish'} order block ${liveOb.lo}–${liveOb.hi}` }); }
    else if (liveOb) { score += 2; layers.push({ id: 'ob', ok: true, label: `Order block (${liveOb.status}) ${liveOb.lo}–${liveOb.hi}` }); }
    else layers.push({ id: 'ob', ok: false, label: 'No unbroken order block in direction' });
  } catch { /* lifecycle is best-effort */ }

  // max raw = 100 (9 layers) + 10 (FVG/OB lifecycle); keep STRONG at
  // the same difficulty as before (75/100 -> 80/110).
  const grade = score >= 80 ? 'STRONG' : score >= 65 ? 'WATCH' : 'FLAT';
  return { score: clamp(Math.round(score), 0, 110), grade, direction, layers, indicators, ok: true, optType };
}

/** Trade plan on the premium (not the underlying). */
export function premiumTradePlan(bars, scoreResult) {
  const last = bars?.at(-1);
  const a = atr(bars, 14);
  if (!last || !(a > 0)) return null;
  const entry = last.close;
  if (scoreResult.direction === 'BULLISH') {
    return {
      leg: 'BUY CE', entry: r2(entry),
      sl: r2(entry - 0.5 * a), t1: r2(entry + 1.0 * a), t2: r2(entry + 1.8 * a),
      atr: r2(a), rr: 2.0,
    };
  }
  return {
    leg: 'BUY PE', entry: r2(entry),
    sl: r2(entry + 0.5 * a), t1: r2(entry - 1.0 * a), t2: r2(entry - 1.8 * a),
    atr: r2(a), rr: 2.0,
  };
}

/**
 * Spot bias from the existing NSE F&O data paths (5m + 15m).
 * Returns +1 / -1 / 0. Uses EMA 9/21/50 alignment + SuperTrend on 5m,
 * confirmed by 15m EMA direction. 0 = no read.
 */
async function _spotBias(symbol) {
  try {
    const [b5, b15] = await Promise.all([
      fetchYahoo5mCandles(symbol).catch(() => null),
      fetchYahooIntradayCandles(symbol, 'INDIA').catch(() => null),
    ]);
    const closes5 = (b5 || []).map((b) => b.close);
    const closes15 = (b15 || []).map((b) => b.close);
    if (closes5.length < 50) return { bias: 0, detail: 'spot 5m insufficient' };
    const e9 = ema(closes5, 9); const e21 = ema(closes5, 21); const e50 = ema(closes5, 50);
    const st = supertrend(b5, 10, 3);
    const e21_15 = ema(closes15, 21); const e50_15 = ema(closes15, 50);
    let vote = 0;
    if (e9 != null && e21 != null && e50 != null) vote += e9 > e21 && e21 > e50 ? 1 : e9 < e21 && e21 < e50 ? -1 : 0;
    if (st) vote += st.direction;
    if (e21_15 != null && e50_15 != null) vote += e21_15 > e50_15 ? 1 : e21_15 < e50_15 ? -1 : 0;
    const bias = vote >= 2 ? 1 : vote <= -2 ? -1 : 0;
    return {
      bias,
      detail: bias === 1 ? 'Spot 5m/15m bullish alignment' : bias === -1 ? 'Spot 5m/15m bearish alignment' : 'Spot neutral / mixed',
      spot: closes5.at(-1) ?? null,
    };
  } catch {
    return { bias: 0, detail: 'spot bias unavailable' };
  }
}

function _atmStrike(symbol, spot) {
  const step = STRIKE_STEPS[symbol] || 50;
  return Math.round(spot / step) * step;
}

function _withBudget(promise, ms, fallback = null) {
  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    if (typeof t.unref === 'function') t.unref();
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]);
}

async function _evaluateUnderlying(deps, symbol, spotBiasFn) {
  const desk = await _withBudget(getOptionsDesk(symbol), 6000, null);
  if (!desk?.ok || !(desk.spot > 0)) {
    return { symbol, available: false, reason: desk?.reason || 'desk unavailable', legs: [], signal: null };
  }
  const spot = Number(desk.spot);
  const expiry = desk.expiry || null;
  const strike = _atmStrike(symbol, spot);
  const bias = await spotBiasFn(symbol).catch(() => ({ bias: 0, detail: 'unavailable' }));
  const legs = [];
  for (const leg of [{ optType: 'CE', dir: 1 }, { optType: 'PE', dir: -1 }]) {
    const bars = expiry ? await _withBudget(fetchPremiumCandles({ underlying: symbol, expiry, strike, optType: leg.optType, tfMin: 5 }), 9000, null) : null;
    if (!bars) {
      legs.push({ optType: leg.optType, available: false, reason: 'premium candles unavailable (Angel off / no history)' });
      continue;
    }
    const scored = scorePremiumCandles(bars, { dir: leg.dir, optType: leg.optType });
    const plan = premiumTradePlan(bars, scored);
    legs.push({
      ...scored, available: true, strike, expiry, tfMin: 5,
      entry: plan?.entry ?? null, sl: plan?.sl ?? null, t1: plan?.t1 ?? null, t2: plan?.t2 ?? null,
      lastBar: bars.at(-1), bars: bars.slice(-60),
    });
  }
  // Best leg: highest score; STRONG only when spot bias agrees (PAKKA).
  const ready = legs.filter((l) => l.available).sort((a, b) => b.score - a.score);
  const top = ready[0] || null;
  const pakka = top ? (top.direction === 'BULLISH' ? bias.bias === 1 : bias.bias === -1) : false;
  const signal = top && top.grade === 'STRONG' && pakka
    ? {
        direction: top.direction, leg: top.optType === 'CE' ? 'BUY CE' : 'BUY PE',
        strike, expiry, score: top.score, grade: 'STRONG', pakka: true,
        spotBias: bias.detail, spot,
        entry: top.entry, sl: top.sl, t1: top.t1, t2: top.t2, rr: 2.0,
        reasons: top.layers.filter((l) => l.ok).map((l) => l.label),
      }
    : null;
  return { symbol, available: ready.length > 0, spot, expiry, strike, spotBias: bias, legs, signal };
}

/**
 * Build the premium-candle board for NIFTY + SENSEX.
 * deps is accepted for signature parity with other board builders
 * (depsForSignals()); the engine itself reads Angel + Yahoo directly.
 */
export async function buildPremiumBoard(deps, opts = {}) {
  const force = opts?.force === true;
  const now = Date.now();
  const cached = _boardCache;
  if (!force && cached.data && now - cached.at < _CACHE_TTL_MS) return cached.data;
  if (!force && cached.promise) return cached.promise;
  cached.promise = (async () => {
    const angel = angelFeedEnabled();
    const marketOpen = isNseOpen() || isNseMarketOpen();
    const spotBiasFn = (symbol) => _spotBias(symbol);
    // Pre-session regime gate (monetery lab/regime.py): yesterday-close
    // only. On chop + VIX stress, STRONG signals are downgraded, never
    // hidden — they stay visible with regimeBlocked flagged.
    const regime = await getPreSessionRegime().catch(() => ({ ok: false, regime: 'UNKNOWN', allowStrong: true, checks: [] }));
    const desks = await Promise.allSettled(
      PREMIUM_INDICES.map((sym) => _evaluateUnderlying(deps, sym, spotBiasFn)),
    );
    const rows = desks.map((r) => (r.status === 'fulfilled' ? r.value : { symbol: '?', available: false, reason: r.reason?.message || 'failed', legs: [], signal: null }));
    let signals = rows.filter((r) => r.signal).map((r) => r.signal);
    if (regime && regime.allowStrong === false) {
      signals = signals.map((s) => ({ ...s, regimeBlocked: true, regime: regime.regime }));
    }
    const out = {
      ok: true,
      source: angel ? 'Angel One SmartAPI premium candles (NFO 5m)' : 'Angel One feed OFF',
      angelFeed: angel,
      marketOpen,
      generatedAt: new Date().toISOString(),
      desks: rows,
      signals,
      strongCount: signals.length,
      regime: regime || null,
    };
    _boardCache.data = out;
    _boardCache.at = now;
    return out;
  })().finally(() => { _boardCache.promise = null; });
  return cached.promise;
}

const _boardCache = { data: null, at: 0, promise: null };

export function __clearPremiumCacheForTests() {
  _cache.clear();
  _boardCache.data = null;
  _boardCache.at = 0;
  _boardCache.promise = null;
}
