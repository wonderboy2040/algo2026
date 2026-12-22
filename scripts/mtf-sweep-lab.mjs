#!/usr/bin/env node
// ============================================================
// scripts/mtf-sweep-lab.mjs — parameter sweep ON THE LAB'S OWN
// fetch + bias model (scripts/mtf-accuracy-lab.mjs), extended with
// the dimensions the live engine actually trades on:
//   • slMult 1.5 / 1.9 (live PRIMARY_5M uses 1.9)
//   • holdMin 45 / 90 / 120 (live PRIMARY_5M uses 90)
//   • targetR 1.05 / 2 (live PRIMARY_5M T1 = 1.05R, T2 = 2R)
//   • alignment requirement 0 / 2 / 4 TFs (live: dual-aligned)
//   • ADX filter 0 / 14 (live: weakAdxChop <15)
//   • RSI band gate on/off (live: entryTiming / fidelity gates)
//   • T1 partial-book 50% + runner (live closeAtTp1 / tp1ClosePct)
//   • MFE-based trailing: after +0.5R, trail SL at peak - 0.45R
//     (live deep-monitor Stage-4 giveback shape)
//   • per-market split (INDIA vs CRYPTO)
// Reuses the lab's fetch/indicator code by importing the original
// module's helpers — no duplicate Yahoo/indicator implementation.
// USAGE: node scripts/mtf-sweep-lab.mjs [--fast] [--days=30]
// OUTPUT: lab-out/mtf-sweep-results.json + .md
// HONESTY: same Yahoo window/cost model as the base lab; rows are
// per-symbol mean-of-means for comparability with the base report.
// ============================================================

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, '..', 'lab-out');

const argv = process.argv.slice(2);
const FAST = argv.includes('--fast');
const DAYS = Number((argv.find(a => a.startsWith('--days=')) || '').split('=')[1]) || 30;
const DELAY_MS = FAST ? 250 : 450;

const INDIA = [
  'RELIANCE.NS', 'TCS.NS', 'HDFCBANK.NS', 'ICICIBANK.NS', 'INFY.NS',
  'SBIN.NS', 'ITC.NS', 'LT.NS', 'AXISBANK.NS', 'KOTAKBANK.NS',
  'BHARTIARTL.NS', 'MARUTI.NS', 'TATAMOTORS.NS', 'SUNPHARMA.NS', 'HINDUNILVR.NS',
  'BAJFINANCE.NS', 'ASIANPAINT.NS', 'TITAN.NS', 'WIPRO.NS', 'ADANIENT.NS',
];
const CRYPTO = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const COST_PCT = { INDIA: 0.082, CRYPTO: 0.10 };

// ---- copy of lab helpers (kept local so the sweep stays self-contained) ----
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}
function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gains += d; else losses += -d; }
  let avgG = gains / period, avgL = losses / period;
  const rsi = () => avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  out[period] = rsi();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(0, d)) / period;
    avgL = (avgL * (period - 1) + Math.max(0, -d)) / period;
    out[i] = rsi();
  }
  return out;
}
function atrSeries(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const tr = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i++) {
    const p = candles[i - 1];
    tr[i] = p ? Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - p.close), Math.abs(candles[i].low - p.close)) : candles[i].high - candles[i].low;
  }
  let prev = tr.slice(1, period + 1).reduce((a, b) => a + b, 0) / period;
  out[period] = prev;
  for (let i = period + 1; i < candles.length; i++) { prev = (prev * (period - 1) + tr[i]) / period; out[i] = prev; }
  return out;
}
function macdHistSeries(closes, fast = 12, slow = 26, sig = 9) {
  const ef = emaSeries(closes, fast), es = emaSeries(closes, slow);
  const macd = closes.map((_, i) => (ef[i] != null && es[i] != null ? ef[i] - es[i] : null));
  const valid = macd.filter(v => v != null);
  const sigArr = emaSeries(valid, sig);
  const out = new Array(closes.length).fill(null);
  let k = 0;
  for (let i = 0; i < closes.length; i++) { if (macd[i] == null) continue; out[i] = sigArr[k] != null ? macd[i] - sigArr[k] : null; k++; }
  return out;
}
function adxSeries(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  if (n < period * 2) return out;
  const tr = new Array(n).fill(0), plusDM = new Array(n).fill(0), minusDM = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    const up = c.high - p.high, dn = p.low - c.low;
    plusDM[i] = up > dn && up > 0 ? up : 0;
    minusDM[i] = dn > up && dn > 0 ? dn : 0;
  }
  const smooth = (arr) => {
    const s = new Array(n).fill(null);
    let sum = arr.slice(1, period + 1).reduce((a, b) => a + b, 0);
    s[period] = sum;
    for (let i = period + 1; i < n; i++) { sum = sum - sum / period + arr[i]; s[i] = sum; }
    return s;
  };
  const trS = smooth(tr), pS = smooth(plusDM), mS = smooth(minusDM);
  const dx = new Array(n).fill(null);
  for (let i = period; i < n; i++) {
    if (trS[i] == null || trS[i] === 0) continue;
    const pdi = 100 * (pS[i] / trS[i]), mdi = 100 * (mS[i] / trS[i]);
    const sum = pdi + mdi;
    dx[i] = sum === 0 ? 0 : 100 * Math.abs(pdi - mdi) / sum;
  }
  const first = dx.findIndex((v, i) => v != null && i >= period * 2 - 1);
  if (first === -1) return out;
  const seed = dx.slice(period, first + 1).filter(v => v != null);
  let prev = seed.reduce((a, b) => a + b, 0) / Math.max(1, seed.length);
  out[first] = prev;
  for (let i = first + 1; i < n; i++) { if (dx[i] == null) { out[i] = prev; continue; } prev = (prev * (period - 1) + dx[i]) / period; out[i] = prev; }
  return out;
}
function volSmaSeries(candles, period = 20) {
  const out = new Array(candles.length).fill(null);
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].volume || 0;
    if (i >= period) sum -= candles[i - period].volume || 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}
function buildLevel(candles, tfMin) {
  const closes = candles.map(c => c.close);
  return {
    candles, tfMin,
    ema9: emaSeries(closes, 9), ema20: emaSeries(closes, 20), ema50: emaSeries(closes, 50),
    rsi: rsiSeries(closes, 14), atr: atrSeries(candles, 14), macdH: macdHistSeries(closes),
    adx: adxSeries(candles, 14), vSma: volSmaSeries(candles, 20),
  };
}
function lastClosedIdx(candles, ts, tfMin) {
  let lo = 0, hi = candles.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (candles[mid].t + tfMin * 60_000 <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
function biasAt(lv, i) {
  if (i == null || i < 55) return 0;
  const { ema20, ema50, macdH, adx } = lv;
  if (ema20[i] == null || ema50[i] == null) return 0;
  const up = ema20[i] > ema50[i] && lv.candles[i].close > ema20[i];
  const dn = ema20[i] < ema50[i] && lv.candles[i].close < ema20[i];
  const strong = (adx[i] ?? 0) >= 14;
  const mom = (macdH[i] ?? 0);
  if (up && strong && mom > 0) return 1;
  if (dn && strong && mom < 0) return -1;
  if (up) return 1;
  if (dn) return -1;
  return 0;
}
function istMinutes(ms) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
async function yahoo(ticker, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}&includePrePost=false`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (SmartAI mtf-sweep)' }, signal: AbortSignal.timeout(20_000) });
      if (r.status === 429 || r.status >= 500) { await sleep(1200 * (attempt + 1)); continue; }
      if (!r.ok) return null;
      const j = await r.json();
      const res = j?.chart?.result?.[0];
      const ts = res?.timestamp, q = res?.indicators?.quote?.[0];
      if (!Array.isArray(ts) || !q) return null;
      const out = [];
      for (let i = 0; i < ts.length; i++) {
        if (q.open?.[i] == null || q.close?.[i] == null || q.high?.[i] == null || q.low?.[i] == null) continue;
        out.push({ t: ts[i] * 1000, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume?.[i] || 0 });
      }
      return out.length ? out : null;
    } catch { await sleep(800 * (attempt + 1)); }
  }
  return null;
}
function filterSession(candles, isIndia) {
  if (!isIndia) return candles;
  return candles.filter(c => { const m = istMinutes(c.t); return m >= 9 * 60 + 15 && m <= 15 * 60 + 30; });
}

// ---- extended simulator ----
// opts: { slMult, targetR, holdBars, partialPct, trailArmR, trailGivebackR }
// partialPct: fraction booked at T1 (0 = no partial, full exit at targetR)
// trailArmR: after peak >= trailArmR, SL ratchets to peak - givebackR*risk
function simulateX({ candles: lv, tfMin, signalIdx, dir, slMult, targetR, holdBars, partialPct = 0, trailArmR = 0, trailGivebackR = 0 }) {
  const entryIdx = signalIdx + 1;
  if (entryIdx >= lv.length) return null;
  const a = lv.atr?.[signalIdx] ?? null;
  if (!a || a <= 0) return null;
  const entry = lv.candles[entryIdx].open;
  const risk = slMult * a;
  if (!(entry > 0) || !(risk > 0)) return null;
  const sl0 = dir > 0 ? entry - risk : entry + risk;
  const tgt = dir > 0 ? entry + targetR * risk : entry - targetR * risk;
  const lastIdx = Math.min(lv.candles.length - 1, entryIdx + holdBars - 1);
  let mfe = 0, mae = 0, sl = sl0, peakFav = entry, booked = false, bookedR = 0;
  let exitR = null, exitIdx = lastIdx, reason = 'TIME';
  for (let j = entryIdx; j <= lastIdx; j++) {
    const c = lv.candles[j];
    const fav = dir > 0 ? (c.high - entry) / risk : (entry - c.low) / risk;
    const adv = dir > 0 ? (entry - c.low) / risk : (c.high - entry) / risk;
    mfe = Math.max(mfe, fav); mae = Math.max(mae, adv);
    if (dir > 0) peakFav = Math.max(peakFav, c.high); else peakFav = Math.min(peakFav, c.low);
    // Trail update FIRST (v21.55.2): ratchet the SL behind the peak
    // before hit checks, but never place it through this bar's adverse
    // extreme — clamp to 0.05R inside the bar's low (LONG) / high
    // (SHORT) so a same-bar spike cannot self-stop a winning trade.
    // The hit checks below then use the FRESH SL, not a stale one.
    // v21.55.2b: trail moves ONLY on bars AFTER the arm bar. The arm
    // bar itself keeps the initial SL — a same-bar spike defines the
    // peak but must not instantly tighten the stop through the bar's
    // own adverse extreme (the -0.5R catastrophe above). Trail then
    // ratchets from the NEXT bar onward, still clamped 0.05R inside
    // that bar's adverse extreme.
    if (trailArmR > 0 && mfe >= trailArmR && !booked && j > entryIdx) {
      const rawTrail = dir > 0 ? peakFav - trailGivebackR * risk : peakFav + trailGivebackR * risk;
      const cushion = 0.05 * risk;
      const trailSl = dir > 0 ? Math.min(rawTrail, c.low + cushion) : Math.max(rawTrail, c.high - cushion);
      if (dir > 0 ? trailSl > sl : trailSl < sl) sl = trailSl;
    }
    const hitSl = dir > 0 ? c.low <= sl : c.high >= sl;
    const hitTp = dir > 0 ? c.high >= tgt : c.low <= tgt;
    if (hitSl && hitTp) { exitR = booked ? bookedR + (1 - partialPct) * -1 : -1; exitIdx = j; reason = 'SL'; break; }
    if (hitSl) { exitR = booked ? bookedR + (1 - partialPct) * ((dir > 0 ? (sl - entry) : (entry - sl)) / risk) : (dir > 0 ? (sl - entry) : (entry - sl)) / risk; exitIdx = j; reason = 'SL'; break; }
    if (hitTp) {
      if (partialPct > 0 && !booked) {
        booked = true; bookedR = partialPct * targetR;
        // runner continues: SL -> entry (breakeven), no partial re-book
        sl = entry;
        continue;
      }
      exitR = booked ? bookedR + (1 - partialPct) * targetR : targetR;
      exitIdx = j; reason = 'TP'; break;
    }
  }
  if (exitR == null) {
    const c = lv.candles[lastIdx];
    exitR = (dir > 0 ? (c.close - entry) : (entry - c.close)) / risk;
    reason = 'TIME';
    if (booked) exitR = bookedR + (1 - partialPct) * exitR;
  }
  const minutes = Math.max(1, (exitIdx - entryIdx + 1) * (tfMin || 5));
  return { exitR, mfe, mae, reason, minutes, riskPct: risk / entry };
}
function summarize(rows, costPct) {
  if (!rows.length) return { n: 0 };
  const Rs = rows.map(r => r.exitR);
  const wins = rows.filter(r => r.exitR > 0);
  const losses = rows.filter(r => r.exitR <= 0);
  const byReason = rows.reduce((acc, r) => { acc[r.reason] = (acc[r.reason] || 0) + 1; return acc; }, {});
  return {
    n: rows.length,
    winPct: +(100 * wins.length / rows.length).toFixed(1),
    grossExpR: +mean(Rs).toFixed(3),
    netExpR: +mean(rows.map(r => r.exitR - (costPct / 100) / Math.max(1e-9, r.riskPct))).toFixed(3),
    avgWinR: +mean(wins.map(r => r.exitR)).toFixed(2),
    avgLossR: +mean(losses.map(r => r.exitR)).toFixed(2),
    tpPct: +(100 * (byReason.TP || 0) / rows.length).toFixed(1),
    slPct: +(100 * (byReason.SL || 0) / rows.length).toFixed(1),
    timePct: +(100 * (byReason.TIME || 0) / rows.length).toFixed(1),
    medianMin: Math.round(median(rows.map(r => r.minutes))),
    avgRiskPct: +(100 * mean(rows.map(r => r.riskPct))).toFixed(2),
  };
}

// ---- variant generator ----
// A variant = { name, slMult, holdBars, targetR, alignMin, adxMin, rsiGate, partialPct, trailArmR, trailGivebackR }
function buildVariants() {
  const base = { slMult: 1.9, holdBars: 18, targetR: 2, alignMin: 2, adxMin: 0, rsiGate: true, partialPct: 0, trailArmR: 0, trailGivebackR: 0 };
  const V = [];
  const push = (name, patch) => V.push({ name, ...base, ...patch });
  push('baseline-live PRIMARY_5M (1.9x,90m,2R,align2)', {});
  push('sl1.5 (lab)', { slMult: 1.5 });
  push('sl1.9 hold45', { holdBars: 9 });
  push('sl1.9 hold120', { holdBars: 24 });
  push('sl1.9 hold60', { holdBars: 12 });
  push('align4 (15m+1h+1d)', { alignMin: 4 });
  push('align3', { alignMin: 3 });
  push('align0 (no HTF filter)', { alignMin: 0 });
  push('adx>=14', { adxMin: 14 });
  push('no rsi gate', { rsiGate: false });
  push('T1 1.05R partial 50%', { targetR: 1.05, partialPct: 0.5 });
  push('T1 1.05R partial 40%', { targetR: 1.05, partialPct: 0.4 });
  push('T1 1.05R full (no partial)', { targetR: 1.05, partialPct: 0 });
  push('T1 1.05R partial 50% + trail 0.5R/0.45', { targetR: 1.05, partialPct: 0.5, trailArmR: 0.5, trailGivebackR: 0.45 });
  push('2R + trail 0.5R/0.45', { trailArmR: 0.5, trailGivebackR: 0.45 });
  push('2R + trail 1.0R/0.45', { trailArmR: 1.0, trailGivebackR: 0.45 });
  push('2R + trail 0.5R/0.35', { trailArmR: 0.5, trailGivebackR: 0.35 });
  push('combo: align3 + adx14 + T1 1.05 partial50% + trail', { alignMin: 3, adxMin: 14, targetR: 1.05, partialPct: 0.5, trailArmR: 0.5, trailGivebackR: 0.45 });
  push('combo: align4 + adx14 + T1 1.05 partial50% + trail', { alignMin: 4, adxMin: 14, targetR: 1.05, partialPct: 0.5, trailArmR: 0.5, trailGivebackR: 0.45 });
  push('combo: align4 + adx14 + 2R + trail', { alignMin: 4, adxMin: 14, trailArmR: 0.5, trailGivebackR: 0.45 });
  push('combo: align3 + adx14 + 2R + trail', { alignMin: 3, adxMin: 14, trailArmR: 0.5, trailGivebackR: 0.45 });
  push('combo: align2 + adx14 + 2R + trail', { adxMin: 14, trailArmR: 0.5, trailGivebackR: 0.45 });
  return V;
}

function analyzeSymbol(name, market, levels, variants) {
  const { m5, m15, h1, d } = levels;
  const costPct = COST_PCT[market] || 0.08;
  const out = { symbol: name, market, variants: {} };
  for (const v of variants) {
    const rows = [];
    for (let i = 60; i < m5.candles.length - 2; i++) {
      const c = m5.candles[i], p = m5.candles[i - 1];
      const dir = c.close > p.high ? 1 : (c.close < p.low ? -1 : 0);
      if (!dir) continue;
      if ((m5.vSma[i] ?? 0) > 0 && (c.volume || 0) < 1.1 * m5.vSma[i]) continue;
      const bodyOk = dir > 0 ? c.close > c.open : c.close < c.open;
      if (!bodyOk) continue;
      if (v.rsiGate) {
        const r5 = m5.rsi[i] ?? 50;
        if (dir > 0 ? !(r5 >= 48 && r5 <= 78) : !(r5 <= 52 && r5 >= 22)) continue;
      }
      const tsClose = c.t + m5.tfMin * 60_000;
      const b5 = biasAt(m5, i);
      const b15 = biasAt(m15, lastClosedIdx(m15.candles, tsClose, m15.tfMin));
      const b1h = biasAt(h1, lastClosedIdx(h1.candles, tsClose, h1.tfMin));
      const b1d = biasAt(d, lastClosedIdx(d.candles, tsClose, d.tfMin));
      const align = [b5, b15, b1h, b1d].filter(b => b === dir).length;
      if (align < v.alignMin) continue;
      if (v.adxMin > 0) {
        const adx15 = m15.adx?.[lastClosedIdx(m15.candles, tsClose, m15.tfMin)] ?? 0;
        if (adx15 < v.adxMin) continue;
      }
      const sim = simulateX({ candles: m5, tfMin: m5.tfMin, signalIdx: i, dir, slMult: v.slMult, targetR: v.targetR, holdBars: v.holdBars, partialPct: v.partialPct, trailArmR: v.trailArmR, trailGivebackR: v.trailGivebackR });
      if (sim) rows.push(sim);
    }
    out.variants[v.name] = summarize(rows, costPct);
  }
  return out;
}

async function main() {
  const t0 = Date.now();
  const symbols = FAST ? [...INDIA.slice(0, 6), ...CRYPTO] : [...INDIA, ...CRYPTO];
  const variants = buildVariants();
  const results = [];
  const ranges = { '5m': `${Math.max(5, Math.min(60, DAYS))}d`, '15m': `${Math.max(5, Math.min(60, DAYS))}d`, '1h': '6mo', '1d': '1y' };
  for (const ticker of symbols) {
    const isIndia = ticker.endsWith('.NS');
    const market = isIndia ? 'INDIA' : 'CRYPTO';
    process.stdout.write(`[sweep] ${ticker} … `);
    const raw = {};
    for (const [tf, range] of Object.entries(ranges)) { raw[tf] = await yahoo(ticker, tf, range); await sleep(DELAY_MS); }
    const m5raw = filterSession(raw['5m'] || [], isIndia);
    const m15raw = filterSession(raw['15m'] || [], isIndia);
    const h1raw = filterSession(raw['1h'] || [], isIndia);
    const draw = raw['1d'] || [];
    if (m5raw.length < 400 || m15raw.length < 120 || h1raw.length < 120 || draw.length < 60) {
      console.log(`SKIP (thin: 5m=${m5raw.length} 15m=${m15raw.length} 1h=${h1raw.length} 1d=${draw.length})`);
      continue;
    }
    const levels = { m5: buildLevel(m5raw, 5), m15: buildLevel(m15raw, 15), h1: buildLevel(h1raw, 60), d: buildLevel(draw, 1440) };
    results.push(analyzeSymbol(ticker, market, levels, variants));
    console.log(`ok (5m bars=${m5raw.length})`);
  }
  const agg = (rows) => rows.filter(Boolean).map(r => r);
  const table = [];
  for (const v of variants) {
    const all = agg(results.map(r => r.variants[v.name]));
    const ind = agg(results.filter(r => r.market === 'INDIA').map(r => r.variants[v.name]));
    const cry = agg(results.filter(r => r.market === 'CRYPTO').map(r => r.variants[v.name]));
    const sum = (arr) => arr.length ? {
      n: arr.reduce((a, r) => a + (r.n || 0), 0),
      winPct: +mean(arr.map(r => r.winPct || 0)).toFixed(1),
      grossExpR: +mean(arr.map(r => r.grossExpR || 0)).toFixed(3),
      netExpR: +mean(arr.map(r => r.netExpR || 0)).toFixed(3),
      tpPct: +mean(arr.map(r => r.tpPct || 0)).toFixed(1),
      slPct: +mean(arr.map(r => r.slPct || 0)).toFixed(1),
      timePct: +mean(arr.map(r => r.timePct || 0)).toFixed(1),
      medianMin: Math.round(mean(arr.map(r => r.medianMin || 0))),
    } : null;
    table.push({ variant: v.name, slMult: v.slMult, holdBars: v.holdBars, targetR: v.targetR, alignMin: v.alignMin, adxMin: v.adxMin, rsiGate: v.rsiGate, partialPct: v.partialPct, trailArmR: v.trailArmR, all: sum(all), india: sum(ind), crypto: sum(cry) });
  }
  table.sort((a, b) => (b.all?.netExpR ?? -99) - (a.all?.netExpR ?? -99));
  const report = { generatedAt: new Date().toISOString(), windowDays: DAYS, runtimeSec: Math.round((Date.now() - t0) / 1000), symbols: results.map(r => r.symbol), variants: table, perSymbol: results };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(OUT_DIR, 'mtf-sweep-results.json'), JSON.stringify(report, null, 2));
  const L = [];
  L.push('# MTF Parameter Sweep — measured results (Yahoo data)', '');
  L.push(`Generated: ${report.generatedAt} · window ≈ ${DAYS} days · symbols: ${results.length} · runtime ${report.runtimeSec}s · sorted by ALL netExpR`, '');
  L.push('| Variant | n | win% | gross R | NET R | TP% | SL% | time% | med min |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const r of table) if (r.all) L.push(`| ${r.variant} | ${r.all.n} | ${r.all.winPct} | ${r.all.grossExpR} | **${r.all.netExpR}** | ${r.all.tpPct} | ${r.all.slPct} | ${r.all.timePct} | ${r.all.medianMin} |`);
  L.push('', '## Per-market (best 10 by ALL netExpR)', '');
  for (const r of table.slice(0, 10)) {
    L.push(`- **${r.variant}** — ALL net ${r.all?.netExpR} (n=${r.all?.n}) · INDIA net ${r.india?.netExpR} (n=${r.india?.n}, win ${r.india?.winPct}%) · CRYPTO net ${r.crypto?.netExpR} (n=${r.crypto?.n}, win ${r.crypto?.winPct}%)`);
  }
  writeFileSync(path.join(OUT_DIR, 'mtf-sweep-results.md'), L.join('\n'));
  console.log('\n' + L.join('\n'));
  console.log(`\n[sweep] wrote ${path.join(OUT_DIR, 'mtf-sweep-results.json')} + .md in ${report.runtimeSec}s`);
}
main().catch(e => { console.error('[sweep] FATAL', e); process.exit(1); });
