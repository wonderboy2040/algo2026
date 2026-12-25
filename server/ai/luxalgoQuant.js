// ============================================================
// server/ai/luxalgoQuant.js — v21.55 LUXALGO QUANT & ANALYTICS ENGINE
// ------------------------------------------------------------
// Pure, deterministic, lookahead-free institutional quant suite
// inspired by the open-source LuxAlgo ecosystem:
//   1. Market Structure Matrix: Internal BOS (2-bar) vs Swing CHoCH/BOS
//      (5-bar), Volumetric Order Blocks & Unmitigated FVG Equilibrium (50%)
//      + Premium/Discount/OTE Dealing Range.
//   2. Session Liquidity Map: India NSE/BSE ORB15 (09:15-09:30),
//      Initial Balance (09:15-10:15 IST), PDH/PDL Sweep; Crypto UTC
//      PDH/PDL & Asia/London/NY session ranges + sweep reversals.
//   3. Regression Channel & Squeeze State Machine: Linear regression
//      slope/R^2, Z-score stretch filter & 4-stage Squeeze lifecycle.
//   4. Conditional Edge Stats (edge-stats): empirical P(win | regime, side,
//      mode) with Wilson 95% confidence interval & expectancy R.
//   5. Prop-Firm Monte Carlo Simulator (prop-firm-sim): deterministic
//      seeded bootstrap resampling for ruin/drawdown odds & risk scale.
//   6. MFE/MAE & Expectancy Leakage Analytics (trade-journal): capture
//      ratio, never-green %, went-green-then-lost %, close-reason leaks.
//   7. Lightweight Pine-Expression Evaluator (PineTS-compatible safe
//      series & cross evaluator — no eval/Function code execution).
// ============================================================
import { ensureAscending } from './lib/candles.js';
import { atr, bollinger, emaSeries, ttmSqueeze } from './lib/indicators.js';
import { detectSweep, equalLevels, swingStructure } from './lib/smc.js';

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
const rPx = (v) => {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  if (a === 0) return 0;
  if (a >= 1000) return Math.round(v * 100) / 100;
  if (a >= 1) return Math.round(v * 1000) / 1000;
  if (a >= 0.01) return Math.round(v * 100000) / 100000;
  return Number(v.toPrecision(6));
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Bounded FIFO closed-bar caches (<1ms hot path on live forming-bar ticks)
const _STRUCT_CACHE_MAX = 160;
const _structClosedCache = new Map();
const _sessClosedCache = new Map();

function closedPrefixKey(candles, extra = '') {
  const n = candles.length;
  if (n < 2) return '';
  const f = candles[0];
  const m = candles[n >> 1];
  const p4 = candles[Math.max(0, n - 4)];
  const p3 = candles[Math.max(0, n - 3)];
  const p2 = candles[n - 2];
  return `${extra}|${n}|${f.time}:${f.close}|${m.time}:${m.high}:${m.low}|${p4.high}:${p4.low}:${p4.close}|${p3.high}:${p3.low}:${p3.close}|${p2.time}:${p2.open}:${p2.high}:${p2.low}:${p2.close}:${p2.volume ?? 0}`;
}

function setBoundedCache(map, key, val) {
  if (!key) return;
  if (map.size >= _STRUCT_CACHE_MAX) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

function istParts(tsMs) {
  const t = Number(tsMs) > 1e12 ? Number(tsMs) : Number(tsMs) * 1000;
  const ist = new Date(t + (330 + new Date(t).getTimezoneOffset()) * 60_000);
  const y = ist.getFullYear();
  const m = String(ist.getMonth() + 1).padStart(2, '0');
  const d = String(ist.getDate()).padStart(2, '0');
  return { day: `${y}-${m}-${d}`, mins: ist.getHours() * 60 + ist.getMinutes() };
}

function utcParts(tsMs) {
  const t = Number(tsMs) > 1e12 ? Number(tsMs) : Number(tsMs) * 1000;
  const d = new Date(t);
  return {
    day: d.toISOString().slice(0, 10),
    mins: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

/**
 * 1. Market Structure Matrix: Internal vs Swing BOS/CHoCH,
 *    Volumetric Order Blocks, Unmitigated FVG stack (50% equilibrium),
 *    and Swing Dealing-Range Premium/Discount/OTE.
 */
export function computeLuxMarketStructure(candlesIn) {
  const candles = ensureAscending(candlesIn);
  if (!Array.isArray(candles) || candles.length < 25) {
    return { available: false, reason: 'insufficient candles' };
  }
  const n = candles.length;
  const last = candles[n - 1];
  const prevClosed = candles[n - 2];
  const ltp = last.close;
  const atrVal = atr(candles, 14) || ltp * 0.005;

  const internal = swingStructure(candles, { strength: 2, lookback: 60 });
  const swing5 = swingStructure(candles, { strength: 5, lookback: Math.min(180, n) });
  const swing3 = swing5?.bias ? swing5 : swingStructure(candles, { strength: 3, lookback: Math.min(180, n) });
  let swingBias = swing3?.bias ?? 0;
  if (swingBias === 0 && n >= 40) {
    // Monotonic smooth trend fallback (when clean fractal reversals didn't print)
    const half = Math.floor(n / 2);
    const p1 = candles.slice(0, half);
    const p2 = candles.slice(half);
    const h1 = Math.max(...p1.map(c => c.high)), l1 = Math.min(...p1.map(c => c.low));
    const h2 = Math.max(...p2.map(c => c.high)), l2 = Math.min(...p2.map(c => c.low));
    if (h2 > h1 && l2 > l1) swingBias = 1;
    else if (h2 < h1 && l2 < l1) swingBias = -1;
  }
  const swing = { ...(swing3 || {}), bias: swingBias };
  const eq = equalLevels(candles, { tolerancePct: 0.14, lookback: Math.min(100, n) });
  const sweep = detectSweep(candles, 4);

  // Memoize expensive closed-bar FVG, Volumetric OB, and closed Dealing Range scans
  const cKey = closedPrefixKey(candles, 'ms');
  let base = _structClosedCache.get(cKey);
  if (!base) {
    const baseFvgs = [];
    const startScan = Math.max(0, n - 45);
    for (let i = startScan; i <= n - 4; i++) {
      const a = candles[i];
      const b = candles[i + 1];
      const c = candles[i + 2];
      if (c.low > a.high) {
        const top = c.low;
        const bottom = a.high;
        let mitigated = false;
        let fillPct = 0;
        for (let k = i + 3; k < n - 1; k++) {
          if (candles[k].low <= bottom) { mitigated = true; fillPct = 100; break; }
          if (candles[k].low < top) {
            fillPct = Math.max(fillPct, ((top - candles[k].low) / (top - bottom)) * 100);
          }
        }
        if (!mitigated) {
          baseFvgs.push({
            dir: 1, type: 'bullish-fvg', top, bottom, mid: (top + bottom) / 2,
            fillPct, barAge: n - 1 - (i + 2), bodyImpulse: Math.abs(b.close - b.open),
          });
        }
      }
      if (c.high < a.low) {
        const top = a.low;
        const bottom = c.high;
        let mitigated = false;
        let fillPct = 0;
        for (let k = i + 3; k < n - 1; k++) {
          if (candles[k].high >= top) { mitigated = true; fillPct = 100; break; }
          if (candles[k].high > bottom) {
            fillPct = Math.max(fillPct, ((candles[k].high - bottom) / (top - bottom)) * 100);
          }
        }
        if (!mitigated) {
          baseFvgs.push({
            dir: -1, type: 'bearish-fvg', top, bottom, mid: (top + bottom) / 2,
            fillPct, barAge: n - 1 - (i + 2), bodyImpulse: Math.abs(b.close - b.open),
          });
        }
      }
    }

    const volsClosed = candles.slice(Math.max(0, n - 40), n - 1).map(c => Number(c.volume) || 0);
    const avgVolClosed = volsClosed.reduce((s, v) => s + v, 0) / (volsClosed.length || 1) || 1;
    const bodiesClosed = candles.slice(Math.max(0, n - 40), n - 1).map(c => Math.abs(c.close - c.open));
    const avgBodyClosed = bodiesClosed.reduce((s, v) => s + v, 0) / (bodiesClosed.length || 1) || 1e-9;

    const baseObs = [];
    for (let i = n - 2; i >= Math.max(2, n - 55); i--) {
      const c = candles[i];
      const body = c.close - c.open;
      const volRatio = (Number(c.volume) || avgVolClosed) / avgVolClosed;
      if (Math.abs(body) < 1.35 * avgBodyClosed) continue;
      for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
        const prev = candles[j];
        const prevBody = prev.close - prev.open;
        const opposite = body > 0 ? prevBody < 0 : prevBody > 0;
        if (!opposite) continue;
        const dir = body > 0 ? 1 : -1;
        const top = Math.max(prev.open, prev.close);
        const bottom = Math.min(prev.open, prev.close);
        let invalidated = false;
        for (let k = i + 1; k < n - 1; k++) {
          if ((dir === 1 && candles[k].close < bottom) || (dir === -1 && candles[k].close > top)) {
            invalidated = true;
            break;
          }
        }
        if (!invalidated) {
          baseObs.push({ dir, type: dir === 1 ? 'bullish-ob' : 'bearish-ob', top, bottom, mid: (top + bottom) / 2, volScore: r2(volRatio), barAge: n - 1 - j });
        }
        break;
      }
    }

    const rStart = Math.max(0, n - 80);
    let closedRangeHigh = -Infinity;
    let closedRangeLow = Infinity;
    for (let i = rStart; i < n - 1; i++) {
      if (candles[i].high > closedRangeHigh) closedRangeHigh = candles[i].high;
      if (candles[i].low < closedRangeLow) closedRangeLow = candles[i].low;
    }

    base = { baseFvgs, baseObs, closedRangeHigh, closedRangeLow };
    setBoundedCache(_structClosedCache, cKey, base);
  }

  // O(K) live-bar FVG update (check live bar mitigation + freshly completed n-3 FVG)
  const fvgs = [];
  for (const bf of base.baseFvgs) {
    const gapPct = ((bf.top - bf.bottom) / ltp) * 100;
    if (gapPct < 0.03) continue;
    let fillPct = bf.fillPct;
    if (bf.dir === 1) {
      if (last.low <= bf.bottom) continue;
      if (last.low < bf.top) fillPct = Math.max(fillPct, ((bf.top - last.low) / (bf.top - bf.bottom)) * 100);
      fvgs.push({
        dir: 1, type: 'bullish-fvg',
        top: rPx(bf.top), bottom: rPx(bf.bottom), mid: rPx(bf.mid),
        fillPct: Math.round(fillPct),
        distPct: r2(((ltp - bf.mid) / ltp) * 100),
        barAge: bf.barAge,
        bodyImpulseAtr: r2(bf.bodyImpulse / Math.max(atrVal, 1e-9)),
      });
    } else {
      if (last.high >= bf.top) continue;
      if (last.high > bf.bottom) fillPct = Math.max(fillPct, ((last.high - bf.bottom) / (bf.top - bf.bottom)) * 100);
      fvgs.push({
        dir: -1, type: 'bearish-fvg',
        top: rPx(bf.top), bottom: rPx(bf.bottom), mid: rPx(bf.mid),
        fillPct: Math.round(fillPct),
        distPct: r2(((bf.mid - ltp) / ltp) * 100),
        barAge: bf.barAge,
        bodyImpulseAtr: r2(bf.bodyImpulse / Math.max(atrVal, 1e-9)),
      });
    }
  }
  if (n >= 3) {
    const a = candles[n - 3], b = candles[n - 2], c = last;
    if (c.low > a.high && ((c.low - a.high) / ltp) * 100 >= 0.03) {
      const mid = (c.low + a.high) / 2;
      fvgs.push({
        dir: 1, type: 'bullish-fvg', top: rPx(c.low), bottom: rPx(a.high), mid: rPx(mid),
        fillPct: 0, distPct: r2(((ltp - mid) / ltp) * 100), barAge: 0,
        bodyImpulseAtr: r2(Math.abs(b.close - b.open) / Math.max(atrVal, 1e-9)),
      });
    } else if (c.high < a.low && ((a.low - c.high) / ltp) * 100 >= 0.03) {
      const mid = (a.low + c.high) / 2;
      fvgs.push({
        dir: -1, type: 'bearish-fvg', top: rPx(a.low), bottom: rPx(c.high), mid: rPx(mid),
        fillPct: 0, distPct: r2(((mid - ltp) / ltp) * 100), barAge: 0,
        bodyImpulseAtr: r2(Math.abs(b.close - b.open) / Math.max(atrVal, 1e-9)),
      });
    }
  }
  const activeBullFvg = fvgs.filter(f => f.dir === 1).sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))[0] || null;
  const activeBearFvg = fvgs.filter(f => f.dir === -1).sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))[0] || null;
  const nearestFvg = [...fvgs].sort((a, b) => Math.abs(a.distPct) - Math.abs(b.distPct))[0] || null;

  const obs = base.baseObs.map(o => {
    const distPct = Math.abs(ltp - o.mid) / ltp * 100;
    return {
      dir: o.dir, type: o.type, top: rPx(o.top), bottom: rPx(o.bottom), mid: rPx(o.mid),
      volScore: o.volScore, distPct: r2(distPct), inRetest: distPct <= 0.75, barAge: o.barAge,
    };
  });
  const bullOb = obs.filter(o => o.dir === 1).sort((a, b) => a.distPct - b.distPct)[0] || null;
  const bearOb = obs.filter(o => o.dir === -1).sort((a, b) => a.distPct - b.distPct)[0] || null;

  const rangeHigh = Math.max(base.closedRangeHigh, last.high);
  const rangeLow = Math.min(base.closedRangeLow, last.low);
  const span = Math.max(rangeHigh - rangeLow, 1e-9);
  const posPct = r1(((ltp - rangeLow) / span) * 100);
  let pdZone = 'EQUILIBRIUM';
  if (posPct >= 78.6) pdZone = 'EXTREME_PREMIUM';
  else if (posPct >= 61.8) pdZone = 'PREMIUM_OTE';
  else if (posPct <= 21.4) pdZone = 'EXTREME_DISCOUNT';
  else if (posPct <= 38.2) pdZone = 'DISCOUNT_OTE';

  const internalDir = internal?.bias ?? 0;
  const swingDir = swing?.bias ?? 0;
  const mtfAligned = internalDir !== 0 && swingDir !== 0 && internalDir === swingDir;

  // Fakeout / Sweep Trap Detector (EQH/EQL or swing liquidity grab + rejection close back inside)
  const fakeout = (() => {
    const lastRange = Math.max(last.high - last.low, 1e-9);
    const upperWickFrac = (last.high - Math.max(last.open, last.close)) / lastRange;
    const lowerWickFrac = (Math.min(last.open, last.close) - last.low) / lastRange;
    const eqHighLevel = eq?.eqh || null;
    const eqLowLevel = eq?.eql || null;
    if ((eqHighLevel && (last.high > eqHighLevel || prevClosed.high > eqHighLevel) && ltp < eqHighLevel && upperWickFrac >= 0.25)
      || (sweep?.type === 'BSL_SWEEP' && upperWickFrac >= 0.30)) {
      return {
        detected: true,
        kind: 'BULL_TRAP',
        sweptLevel: rPx(eqHighLevel || sweep?.level || last.high),
        reason: 'Upside sweep failed & closed back inside liquidity',
      };
    }
    if ((eqLowLevel && (last.low < eqLowLevel || prevClosed.low < eqLowLevel) && ltp > eqLowLevel && lowerWickFrac >= 0.25)
      || (sweep?.type === 'SSL_SWEEP' && lowerWickFrac >= 0.30)) {
      return {
        detected: true,
        kind: 'BEAR_TRAP',
        sweptLevel: rPx(eqLowLevel || sweep?.level || last.low),
        reason: 'Downside sweep reclaimed & closed back inside liquidity',
      };
    }
    return { detected: false, kind: null, sweptLevel: null, reason: null };
  })();

  // Sniper FVG 50% entry anchors + opposing Order Block / Dealing-Range TP1 magnets
  const bullMagnetCandidates = [
    bearOb?.bottom > ltp ? bearOb.bottom * 0.9992 : null,
    eq?.eqh > ltp ? eq.eqh * 0.9992 : null,
    rangeHigh > ltp ? rangeHigh * 0.9992 : null,
  ].filter(v => Number.isFinite(v) && v > ltp);
  const bearMagnetCandidates = [
    bullOb?.top < ltp ? bullOb.top * 1.0008 : null,
    eq?.eql < ltp ? eq.eql * 1.0008 : null,
    rangeLow < ltp ? rangeLow * 1.0008 : null,
  ].filter(v => Number.isFinite(v) && v < ltp);
  const tp1MagnetBull = bullMagnetCandidates.length ? rPx(Math.min(...bullMagnetCandidates)) : null;
  const tp1MagnetBear = bearMagnetCandidates.length ? rPx(Math.max(...bearMagnetCandidates)) : null;

  const levelsSummary = {
    fvgEntry50Bull: activeBullFvg && activeBullFvg.mid <= ltp * 1.004 ? activeBullFvg.mid : null,
    fvgEntry50Bear: activeBearFvg && activeBearFvg.mid >= ltp * 0.996 ? activeBearFvg.mid : null,
    tp1MagnetBull,
    tp1MagnetBear,
    structSlBull: bullOb ? rPx(bullOb.bottom * 0.9985) : (activeBullFvg ? rPx(activeBullFvg.bottom * 0.9985) : null),
    structSlBear: bearOb ? rPx(bearOb.top * 1.0015) : (activeBearFvg ? rPx(activeBearFvg.top * 1.0015) : null),
  };

  return {
    available: true,
    internalDir,
    internalEvent: internal?.event || null,
    swingDir,
    swingEvent: swing?.event || null,
    mtfAligned,
    eqh: eq?.eqh ? rPx(eq.eqh) : null,
    eql: eq?.eql ? rPx(eq.eql) : null,
    sweep,
    fakeout,
    levelsSummary,
    unmitigatedFvgCount: fvgs.length,
    activeBullFvg,
    activeBearFvg,
    nearestFvg,
    bullOb,
    bearOb,
    dealingRange: {
      high: rPx(rangeHigh),
      low: rPx(rangeLow),
      equilibrium: rPx((rangeHigh + rangeLow) / 2),
      posPct,
      zone: pdZone,
    },
  };
}

/**
 * 2. Session Liquidity Levels:
 *    - INDIA / NSE_FNO: Today's 15m ORB (09:15-09:30), 60m Initial Balance
 *      (09:15-10:15 IST), Previous Day High/Low, and sweep/break state.
 *    - CRYPTO / METALS: Previous UTC Day PDH/PDL + Asia/London/NY ranges.
 */
export function computeSessionLiquidityLevels(candlesIn, market = 'CRYPTO') {
  const candles = ensureAscending(candlesIn);
  if (!Array.isArray(candles) || candles.length < 15) {
    return { available: false, reason: 'insufficient bars' };
  }
  const mkt = String(market || 'CRYPTO').toUpperCase();
  const isIndia = mkt === 'INDIA' || mkt === 'NSE' || mkt === 'NSE_FNO' || mkt === 'NFO' || mkt === 'BFO';
  const last = candles[candles.length - 1];
  const ltp = last.close;
  const partFn = isIndia ? istParts : utcParts;
  const lastInfo = partFn(last.time);
  const currentDay = lastInfo.day;

  const sKey = closedPrefixKey(candles, `${isIndia ? 'IN' : 'CR'}:${currentDay}`);
  let sBase = _sessClosedCache.get(sKey);
  if (!sBase) {
    let closedPdh = null;
    let closedPdl = null;
    const prevDays = new Map();
    const closedToday = [];
    for (let i = 0; i < candles.length - 1; i++) {
      const c = candles[i];
      const info = partFn(c.time);
      if (info.day === currentDay) closedToday.push({ ...c, mins: info.mins });
      else {
        if (!prevDays.has(info.day)) prevDays.set(info.day, []);
        prevDays.get(info.day).push(c);
      }
    }
    const sortedPrevKeys = [...prevDays.keys()].sort();
    const prevDayKey = sortedPrevKeys[sortedPrevKeys.length - 1] || null;
    const prevDayBars = prevDayKey ? prevDays.get(prevDayKey) : [];
    if (prevDayBars.length > 0) {
      closedPdh = rPx(Math.max(...prevDayBars.map(b => b.high)));
      closedPdl = rPx(Math.min(...prevDayBars.map(b => b.low)));
    }
    const ext = (arr) => arr.length
      ? { hi: Math.max(...arr.map(b => b.high)), lo: Math.min(...arr.map(b => b.low)), any: true }
      : { hi: null, lo: null, any: false };
    if (isIndia) {
      sBase = {
        pdh: closedPdh,
        pdl: closedPdl,
        orb: ext(closedToday.filter(b => b.mins >= 9 * 60 + 15 && b.mins < 9 * 60 + 30)),
        ib: ext(closedToday.filter(b => b.mins >= 9 * 60 + 15 && b.mins < 10 * 60 + 15)),
        orbCompletedClosed: closedToday.some(b => b.mins >= 9 * 60 + 30),
        ibCompletedClosed: closedToday.some(b => b.mins >= 10 * 60 + 15),
      };
    } else {
      sBase = {
        pdh: closedPdh,
        pdl: closedPdl,
        asia: ext(closedToday.filter(b => b.mins >= 0 && b.mins < 8 * 60)),
        london: ext(closedToday.filter(b => b.mins >= 8 * 60 && b.mins < 13 * 60)),
      };
    }
    setBoundedCache(_sessClosedCache, sKey, sBase);
  }

  const pdh = sBase.pdh;
  const pdl = sBase.pdl;
  let pdhPdlSweep = null;
  let fakeoutSide = null;
  if (pdh != null && pdl != null) {
    const recent = candles.slice(-3);
    if (recent.some(b => b.high > pdh) && ltp < pdh) {
      pdhPdlSweep = 'PDH_BEAR_SWEEP';
      fakeoutSide = 'BULL_TRAP';
    } else if (recent.some(b => b.low < pdl) && ltp > pdl) {
      pdhPdlSweep = 'PDL_BULL_SWEEP';
      fakeoutSide = 'BEAR_TRAP';
    } else if (ltp > pdh) pdhPdlSweep = 'ABOVE_PDH_BREAKOUT';
    else if (ltp < pdl) pdhPdlSweep = 'BELOW_PDL_BREAKDOWN';
    else pdhPdlSweep = 'INSIDE_PREV_DAY';
  }

  const mergeLiveRange = (baseExt, inWindow) => {
    let hi = baseExt.hi;
    let lo = baseExt.lo;
    let any = baseExt.any;
    if (inWindow) {
      hi = hi == null ? last.high : Math.max(hi, last.high);
      lo = lo == null ? last.low : Math.min(lo, last.low);
      any = true;
    }
    return { hi: any && hi != null ? rPx(hi) : null, lo: any && lo != null ? rPx(lo) : null, any };
  };

  if (isIndia) {
    const orbM = mergeLiveRange(sBase.orb, lastInfo.mins >= 9 * 60 + 15 && lastInfo.mins < 9 * 60 + 30);
    const ibM = mergeLiveRange(sBase.ib, lastInfo.mins >= 9 * 60 + 15 && lastInfo.mins < 10 * 60 + 15);
    const orbHigh = orbM.hi;
    const orbLow = orbM.lo;
    const ibHigh = ibM.hi;
    const ibLow = ibM.lo;
    const orbCompleted = sBase.orbCompletedClosed || lastInfo.mins >= 9 * 60 + 30;
    let orbState = 'FORMING';
    if (orbCompleted && orbHigh != null && orbLow != null) {
      if (ltp > orbHigh) orbState = 'ORB_BULL_BREAK';
      else if (ltp < orbLow) orbState = 'ORB_BEAR_BREAK';
      else {
        orbState = 'ORB_INSIDE';
        if (!fakeoutSide) {
          if (last.high > orbHigh && ltp <= orbHigh) fakeoutSide = 'BULL_TRAP';
          else if (last.low < orbLow && ltp >= orbLow) fakeoutSide = 'BEAR_TRAP';
        }
      }
    }
    let ibState = 'FORMING';
    if (ibM.any && (sBase.ibCompletedClosed || lastInfo.mins >= 10 * 60 + 15)) {
      if (ltp > ibHigh) ibState = 'IB_BULL_EXPANSION';
      else if (ltp < ibLow) ibState = 'IB_BEAR_EXPANSION';
      else ibState = 'IB_ROTATION';
    }
    return {
      available: true,
      sessionDomain: 'INDIA_IST',
      day: currentDay,
      pdh,
      pdl,
      pdhPdlSweep,
      fakeoutSide,
      orbHigh,
      orbLow,
      orbState,
      ibHigh,
      ibLow,
      ibState,
      ltp: rPx(ltp),
    };
  }

  // Crypto 24/7 UTC sessions: Asia (00-08), London (08-13), NY (13-21)
  const asiaM = mergeLiveRange(sBase.asia, lastInfo.mins >= 0 && lastInfo.mins < 8 * 60);
  const londonM = mergeLiveRange(sBase.london, lastInfo.mins >= 8 * 60 && lastInfo.mins < 13 * 60);
  const asiaHigh = asiaM.hi;
  const asiaLow = asiaM.lo;
  const londonHigh = londonM.hi;
  const londonLow = londonM.lo;
  let asiaRangeBreak = 'NONE';
  if (asiaHigh != null && asiaLow != null && lastInfo.mins >= 8 * 60) {
    if (ltp > asiaHigh) asiaRangeBreak = 'ABOVE_ASIA_HIGH';
    else if (ltp < asiaLow) asiaRangeBreak = 'BELOW_ASIA_LOW';
    else {
      asiaRangeBreak = 'INSIDE_ASIA';
      if (!fakeoutSide) {
        if (last.high > asiaHigh && ltp <= asiaHigh) fakeoutSide = 'BULL_TRAP';
        else if (last.low < asiaLow && ltp >= asiaLow) fakeoutSide = 'BEAR_TRAP';
      }
    }
  }
  return {
    available: true,
    sessionDomain: 'CRYPTO_UTC',
    day: currentDay,
    pdh,
    pdl,
    pdhPdlSweep,
    fakeoutSide,
    asiaHigh,
    asiaLow,
    londonHigh,
    londonLow,
    asiaRangeBreak,
    ltp: rPx(ltp),
  };
}

/**
 * 3. Volatility-Adaptive Linear Regression Channel & TTM Squeeze State Machine.
 */
export function computeSqueezeTrendChannel(candlesIn, period = 25) {
  const candles = ensureAscending(candlesIn);
  if (!Array.isArray(candles) || candles.length < period + 2) {
    return { available: false, reason: 'insufficient candles' };
  }
  const win = candles.slice(-period);
  const closes = win.map(c => c.close);
  const n = closes.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += closes[i];
    sxx += i * i;
    sxy += i * closes[i];
  }
  const den = n * sxx - sx * sx;
  const slope = den !== 0 ? (n * sxy - sx * sy) / den : 0;
  const intercept = (sy - slope * sx) / n;
  const midNow = intercept + slope * (n - 1);

  let ssRes = 0;
  let ssTot = 0;
  const meanY = sy / n;
  for (let i = 0; i < n; i++) {
    const pred = intercept + slope * i;
    ssRes += (closes[i] - pred) ** 2;
    ssTot += (closes[i] - meanY) ** 2;
  }
  const r2Trend = ssTot > 0 ? clamp(1 - ssRes / ssTot, 0, 1) : 0;
  const stdDev = Math.sqrt(ssRes / Math.max(1, n - 2));
  const ltp = closes[n - 1];
  const zScore = stdDev > 0 ? (ltp - midNow) / stdDev : 0;
  const slopePctPerBar = midNow > 0 ? (slope / midNow) * 100 : 0;

  const sq = ttmSqueeze(candles);
  const bb = bollinger(candles);
  let state = 'NEUTRAL';
  if (sq?.squeezeOn) state = 'COMPRESSION';
  else if (sq?.squeezeFired && (sq.momentumDir || 0) > 0) state = 'RELEASE_BULL';
  else if (sq?.squeezeFired && (sq.momentumDir || 0) < 0) state = 'RELEASE_BEAR';
  else if (Math.abs(zScore) >= 1.9 && r2Trend < 0.55) state = 'EXHAUSTION';
  else if (r2Trend >= 0.45 && slopePctPerBar > 0.02) state = 'EXPANSION_BULL';
  else if (r2Trend >= 0.45 && slopePctPerBar < -0.02) state = 'EXPANSION_BEAR';

  return {
    available: true,
    state,
    midline: rPx(midNow),
    upper2: rPx(midNow + 2 * stdDev),
    lower2: rPx(midNow - 2 * stdDev),
    slopePctPerBar: r4(slopePctPerBar),
    r2Trend: r2(r2Trend),
    zScore: r2(zScore),
    squeezeOn: Boolean(sq?.squeezeOn),
    squeezeFired: Boolean(sq?.squeezeFired),
    // v21.54.2: stale release flag — squeeze band hone ke baad bhi
    // momentum strong hai, lekin fresh release nahi. Fuse ise sirf
    // strong-trend (R² ≥ 0.75, |Z| < 1.9) me bonus ke liye use karta hai.
    squeezeReleaseStale: Boolean(sq?.squeezeReleaseStale),
    bbWidthPct: bb ? r2(bb.widthPct) : null,
    isStretched: Math.abs(zScore) >= 1.85,
  };
}

/**
 * Wilson score 95% confidence interval [low, high] in 0..1.
 */
export function wilsonInterval(wins, n, z = 1.96) {
  if (!(n > 0)) return { low: 0, high: 1, rate: 0 };
  const p = clamp(wins / n, 0, 1);
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return {
    rate: r4(p),
    low: r4(Math.max(0, (center - half) / denom)),
    high: r4(Math.min(1, (center + half) / denom)),
  };
}

/**
 * 4. Conditional Edge Stats (edge-stats engine): computes empirical P(win),
 *    Wilson 95% CI & expectancy R over resolved board ledger rows.
 */
export function computeConditionalEdgeStats(rows = [], filters = {}) {
  const resolved = (Array.isArray(rows) ? rows : []).filter(r => r && r.resolved === true);
  const wantMarket = filters.market ? String(filters.market).toUpperCase() : null;
  const wantRegime = filters.regime ? String(filters.regime).toUpperCase() : null;
  const wantMode = filters.mode ? String(filters.mode).toUpperCase() : null;
  const wantSide = filters.side ? String(filters.side).toUpperCase() : null;
  const minScore = Number.isFinite(Number(filters.minScore)) ? Number(filters.minScore) : null;

  const matched = resolved.filter(r => {
    if (wantMarket && String(r.market || '').toUpperCase() !== wantMarket) return false;
    if (wantRegime && String(r.regime || '').toUpperCase() !== wantRegime) return false;
    if (wantMode && String(r.mode || '').toUpperCase() !== wantMode) return false;
    if (wantSide && String(r.side || '').toUpperCase() !== wantSide) return false;
    if (minScore != null && Number(r.superScore || 0) < minScore) return false;
    return true;
  });

  const n = matched.length;
  if (n === 0) {
    return {
      n: 0, wins: 0, winRatePct: null, wilsonLowPct: null, wilsonHighPct: null,
      expectancyR: null, verdict: 'INSUFFICIENT_DATA',
    };
  }
  let wins = 0;
  let sumR = 0;
  for (const r of matched) {
    const outR = Number(r.outcomeR);
    if (outR > 0 || r.outcome === 'T1_HIT' || r.outcome === 'T2_HIT' || r.directionHit === true && !(outR < 0)) {
      if (outR > 0) wins++;
    }
    if (Number.isFinite(outR)) sumR += outR;
  }
  const ci = wilsonInterval(wins, n);
  const expectancyR = r4(sumR / n);
  let verdict = 'NEUTRAL';
  if (n >= 15) {
    if (expectancyR >= 0.10 && ci.low >= 0.42) verdict = 'POSITIVE_EDGE';
    else if (expectancyR <= -0.10 && ci.high < 0.52) verdict = 'NEGATIVE_EDGE';
  }
  return {
    n,
    wins,
    winRatePct: r1(ci.rate * 100),
    wilsonLowPct: r1(ci.low * 100),
    wilsonHighPct: r1(ci.high * 100),
    expectancyR,
    verdict,
  };
}

/** Deterministic PRNG (Mulberry32) so simulations are repeatable in tests & audits. */
function mulberry32(seed = 21550) {
  let t = seed >>> 0;
  return () => {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 5. Prop-Firm Monte Carlo Risk-of-Ruin & Dynamic Risk Scaler (prop-firm-sim).
 * @param {number[]} rSeries - empirical realized R-multiples from closed trades
 */
export function simulateMonteCarloRisk(rSeries = [], {
  iterations = 1500,
  horizonTrades = 30,
  riskPerTradePct = 1,
  ruinDrawdownPct = 15,
  seed = 21550,
} = {}) {
  const clean = (Array.isArray(rSeries) ? rSeries : []).map(Number).filter(Number.isFinite);
  if (clean.length < 5) {
    return {
      ok: false,
      sampleSize: clean.length,
      recommendedRiskScale: 1.0,
      verdict: 'INSUFFICIENT_SAMPLE',
    };
  }
  const rand = mulberry32(seed);
  const n = clean.length;
  const endEquityChanges = [];
  let positiveCount = 0;
  let dd10Count = 0;
  let ruinCount = 0;

  let wins = 0;
  let sumWin = 0;
  let sumLoss = 0;
  for (const r of clean) {
    if (r > 0) { wins++; sumWin += r; }
    else if (r < 0) { sumLoss += Math.abs(r); }
  }
  const pWin = wins / n;
  const avgWinR = wins > 0 ? sumWin / wins : 0;
  const avgLossR = (n - wins) > 0 ? sumLoss / (n - wins) : 1;
  const expectancyR = clean.reduce((s, x) => s + x, 0) / n;
  const profitFactor = sumLoss > 0 ? r2(sumWin / sumLoss) : (sumWin > 0 ? 9.9 : 0);

  for (let it = 0; it < iterations; it++) {
    let equity = 100;
    let peak = 100;
    let maxDd = 0;
    for (let k = 0; k < horizonTrades; k++) {
      const r = clean[Math.floor(rand() * n)];
      equity = equity * (1 + (riskPerTradePct / 100) * r);
      if (equity > peak) peak = equity;
      const dd = ((peak - equity) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
      if (equity <= 0) { maxDd = 100; break; }
    }
    const netPct = equity - 100;
    endEquityChanges.push(netPct);
    if (netPct > 0) positiveCount++;
    if (maxDd >= 10) dd10Count++;
    if (maxDd >= ruinDrawdownPct) ruinCount++;
  }
  endEquityChanges.sort((a, b) => a - b);
  const medianPct = r2(endEquityChanges[Math.floor(endEquityChanges.length * 0.5)]);
  const p5WorstPct = r2(endEquityChanges[Math.floor(endEquityChanges.length * 0.05)]);
  const pRuinPct = r1((ruinCount / iterations) * 100);
  const pDd10Pct = r1((dd10Count / iterations) * 100);
  const pPositivePct = r1((positiveCount / iterations) * 100);

  // Fractional Kelly (quarter-Kelly bounded safely to avoid over-betting)
  const rawKelly = avgWinR > 0 ? (pWin - (1 - pWin) / (avgWinR / Math.max(0.1, avgLossR))) : 0;
  const quarterKellyPct = r2(clamp(rawKelly * 25, 0, 2.0));

  let recommendedRiskScale = 1.0;
  let verdict = 'NORMAL';
  if (expectancyR < 0 || pRuinPct >= 20) {
    recommendedRiskScale = 0.6;
    verdict = 'THROTTLE_DRAWDOWN';
  } else if (expectancyR >= 0.25 && profitFactor >= 1.5 && pPositivePct >= 65 && pRuinPct < 5) {
    recommendedRiskScale = 1.25;
    verdict = 'SCALE_UP_EDGE';
  } else if (pPositivePct < 45) {
    recommendedRiskScale = 0.75;
    verdict = 'CAUTIOUS';
  }

  return {
    ok: true,
    sampleSize: n,
    iterations,
    horizonTrades,
    riskPerTradePct,
    winRatePct: r1(pWin * 100),
    expectancyR: r2(expectancyR),
    profitFactor,
    quarterKellyPct,
    pPositivePct,
    pDd10Pct,
    pRuinPct,
    medianReturnPct: medianPct,
    p5WorstReturnPct: p5WorstPct,
    recommendedRiskScale,
    verdict,
  };
}

/**
 * 6. MFE/MAE & Expectancy Leakage Analytics (trade-journal engine).
 */
export function analyzeMfeMaeLeakage(closedRows = []) {
  const rows = (Array.isArray(closedRows) ? closedRows : []).filter(r => r && r.status === 'CLOSED');
  const n = rows.length;
  if (n === 0) {
    return {
      n: 0, rSeries: [], byReason: {}, captureRatio: null,
      neverGreenPct: null, wentGreenThenLostPct: null,
      leaks: [],
    };
  }
  let wins = 0;
  let losses = 0;
  let sumMfe = 0;
  let sumRealizedR = 0;
  let neverGreen = 0;
  let wentGreenThenLost = 0;
  let sumPnl = 0;
  const rSeries = [];
  const byReason = {};

  for (const t of rows) {
    const entry = Number(t.entry);
    const sl = Number(t.initialStopLoss ?? t.stopLoss);
    const risk = entry > 0 && sl > 0 ? Math.abs(entry - sl) : 0;
    const pnl = Number(t.netPnl ?? t.realizedPnl ?? t.pnl ?? 0);
    sumPnl += Number.isFinite(pnl) ? pnl : 0;
    let r = Number(t.rMultiple ?? t.realizedR);
    if (!Number.isFinite(r)) {
      if (risk > 0 && Number(t.exitPrice) > 0) {
        const isShort = String(t.side || t.direction || '').toUpperCase() === 'SHORT';
        r = (isShort ? (entry - Number(t.exitPrice)) : (Number(t.exitPrice) - entry)) / risk;
      } else if (Number.isFinite(Number(t.currentR))) {
        r = Number(t.currentR);
      } else {
        r = pnl > 0 ? 0.5 : pnl < 0 ? -0.5 : 0;
      }
    }
    const peakR = Number.isFinite(Number(t.peakR ?? t.mfeR)) ? Number(t.peakR ?? t.mfeR) : Math.max(0, r);
    sumMfe += peakR;
    sumRealizedR += r;
    rSeries.push(r2(r));
    if (r > 0.02) wins++;
    else if (r < -0.02) losses++;
    if (peakR <= 0.05) neverGreen++;
    if (peakR >= 0.25 && pnl <= 0 && t.closeReason !== 'MANUAL') wentGreenThenLost++;

    const reason = String(t.closeReason || 'UNKNOWN');
    byReason[reason] = byReason[reason] || { n: 0, pnl: 0, sumR: 0, sumPeakR: 0 };
    byReason[reason].n++;
    byReason[reason].pnl = r4(byReason[reason].pnl + (Number.isFinite(pnl) ? pnl : 0));
    byReason[reason].sumR = r2(byReason[reason].sumR + r);
    byReason[reason].sumPeakR = r2(byReason[reason].sumPeakR + peakR);
  }

  const avgMfeR = r2(sumMfe / n);
  const avgRealizedR = r2(sumRealizedR / n);
  const captureRatio = avgMfeR > 0 ? r2(avgRealizedR / avgMfeR) : null;
  const neverGreenPct = r1((neverGreen / n) * 100);
  const wentGreenThenLostPct = r1((wentGreenThenLost / n) * 100);

  const leaks = [];
  if (wentGreenThenLostPct >= 25) {
    leaks.push({ code: 'PRE_TP1_CHOKE', severity: 'HIGH', detail: `${wentGreenThenLostPct}% trades +0.25R+ green hone ke baad <= 0 par close hue` });
  }
  const earlyCutN = (byReason.SUPER_AGENT_MINIMAL_LOSS_EXIT?.n || 0) + (byReason.ADVERSE_PROTECTIVE_LOSS_EXIT?.n || 0);
  if (earlyCutN / n >= 0.20) {
    leaks.push({ code: 'EARLY_CUT_NOISE', severity: 'HIGH', detail: `${earlyCutN}/${n} trades noise pullback par minimal-loss cut hue` });
  }
  if (neverGreenPct >= 25) {
    leaks.push({ code: 'LATE_OR_CHOP_ENTRY', severity: 'MED', detail: `${neverGreenPct}% trades kabhi +0.05R bhi green nahi gaye (entry timing filter tight rakhein)` });
  }

  return {
    n,
    wins,
    losses,
    winRatePct: r1((wins / n) * 100),
    netPnl: r4(sumPnl),
    avgMfeR,
    avgRealizedR,
    captureRatio,
    neverGreenPct,
    wentGreenThenLostPct,
    byReason,
    rSeries,
    leaks,
  };
}

/**
 * 7. Lightweight Safe Pine-Expression Evaluator (PineTS-compatible subset,
 *    no eval/Function code execution).
 *    Supports:
 *      - Series tokens: close, open, high, low, volume, hl2, hlc3, ohlc4
 *      - Functions: ta.sma(src, len), ta.ema(src, len), ta.rsi(src, len),
 *        ta.crossover(a, b), ta.crossunder(a, b), ta.highest(src, len),
 *        ta.lowest(src, len)
 *      - Arithmetic: +, -, *, /
 *      - Comparisons: >, <, >=, <=, ==, !=
 *      - Logical ops: and, or
 *    Returns per-bar boolean/numeric readout for the latest closed bar + history.
 */
function _resolveSeriesArg(arg, candles) {
  const s = arg.trim().toLowerCase();
  if (s === 'close') return candles.map(c => c.close);
  if (s === 'open') return candles.map(c => c.open);
  if (s === 'high') return candles.map(c => c.high);
  if (s === 'low') return candles.map(c => c.low);
  if (s === 'volume') return candles.map(c => Number(c.volume) || 0);
  if (s === 'hl2') return candles.map(c => (c.high + c.low) / 2);
  if (s === 'hlc3') return candles.map(c => (c.high + c.low + c.close) / 3);
  if (s === 'ohlc4') return candles.map(c => (c.open + c.high + c.low + c.close) / 4);
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const val = Number(s);
    return candles.map(() => val);
  }
  return _evalSeriesExpr(arg, candles);
}

function _rollingExtreme(arr, len, isHigh) {
  const out = new Array(arr.length).fill(null);
  const k = Math.max(1, Math.min(200, Math.round(len)));
  for (let i = k - 1; i < arr.length; i++) {
    let best = isHigh ? -Infinity : Infinity;
    for (let j = i - k + 1; j <= i; j++) {
      best = isHigh ? Math.max(best, arr[j]) : Math.min(best, arr[j]);
    }
    out[i] = best;
  }
  return out;
}

function _smaSeries(values, period) {
  const n = Math.max(1, Math.min(200, Math.round(period)));
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += Number(values[i]) || 0;
    if (i >= n) sum -= Number(values[i - n]) || 0;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function _rsiSeries(values, period) {
  const n = Math.max(2, Math.min(100, Math.round(period)));
  const out = new Array(values.length).fill(null);
  if (values.length <= n) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= n; i++) {
    const chg = (Number(values[i]) || 0) - (Number(values[i - 1]) || 0);
    if (chg >= 0) avgGain += chg;
    else avgLoss -= chg;
  }
  avgGain /= n;
  avgLoss /= n;
  out[n] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = n + 1; i < values.length; i++) {
    const chg = (Number(values[i]) || 0) - (Number(values[i - 1]) || 0);
    const gain = chg > 0 ? chg : 0;
    const loss = chg < 0 ? -chg : 0;
    avgGain = (avgGain * (n - 1) + gain) / n;
    avgLoss = (avgLoss * (n - 1) + loss) / n;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function _evalFuncCall(name, rawArgs, candles) {
  const args = [];
  let depth = 0, cur = '';
  for (const ch of rawArgs) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { args.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());

  const fn = name.trim().toLowerCase().replace(/^ta\./, '');
  if (fn === 'sma') {
    const src = _resolveSeriesArg(args[0] || 'close', candles);
    const len = Math.max(1, Math.min(200, Number(args[1]) || 14));
    return _smaSeries(src, len);
  }
  if (fn === 'ema') {
    const src = _resolveSeriesArg(args[0] || 'close', candles);
    const len = Math.max(1, Math.min(200, Number(args[1]) || 14));
    const vals = emaSeries(src, len);
    if (!Array.isArray(vals)) return candles.map(() => null);
    const off = src.length - vals.length;
    return src.map((_, i) => (i >= off ? vals[i - off] : null));
  }
  if (fn === 'rsi') {
    const src = _resolveSeriesArg(args[0] || 'close', candles);
    const len = Math.max(2, Math.min(100, Number(args[1]) || 14));
    return _rsiSeries(src, len);
  }
  if (fn === 'atr') {
    const len = Math.max(2, Math.min(100, Number(args[0]) || 14));
    const val = atr(candles, len);
    return candles.map((_, i) => (i === candles.length - 1 ? val : val));
  }
  if (fn === 'highest') return _rollingExtreme(_resolveSeriesArg(args[0] || 'high', candles), Number(args[1]) || 14, true);
  if (fn === 'lowest') return _rollingExtreme(_resolveSeriesArg(args[0] || 'low', candles), Number(args[1]) || 14, false);
  if (fn === 'crossover' || fn === 'crossunder') {
    const a = _resolveSeriesArg(args[0] || 'close', candles);
    const b = _resolveSeriesArg(args[1] || 'close', candles);
    const isOver = fn === 'crossover';
    return candles.map((_, i) => {
      if (i < 1 || a[i] == null || b[i] == null || a[i - 1] == null || b[i - 1] == null) return 0;
      return isOver ? (a[i - 1] <= b[i - 1] && a[i] > b[i] ? 1 : 0) : (a[i - 1] >= b[i - 1] && a[i] < b[i] ? 1 : 0);
    });
  }
  throw new Error(`Unsupported Pine function: ${name}`);
}

function _splitTopLevelOp(expr, ops) {
  const lower = expr.toLowerCase();
  let depth = 0;
  for (const op of ops) {
    for (let i = expr.length - op.length; i >= 0; i--) {
      const ch = expr[i];
      if (ch === ')') depth++;
      else if (ch === '(') depth--;
      if (depth !== 0) continue;
      if (lower.slice(i, i + op.length) === op) {
        if (/^[a-z]+$/.test(op.trim())) {
          const leftOk = i === 0 || /\s|\)/.test(expr[i - 1]);
          const rightOk = i + op.length === expr.length || /\s|\(/.test(expr[i + op.length]);
          if (!leftOk || !rightOk) continue;
        }
        return { op: op.trim(), left: expr.slice(0, i).trim(), right: expr.slice(i + op.length).trim() };
      }
    }
  }
  return null;
}

function _stripOuterParens(s) {
  let out = s.trim();
  while (out.startsWith('(') && out.endsWith(')')) {
    let depth = 0, enclosed = true;
    for (let i = 0; i < out.length - 1; i++) {
      if (out[i] === '(') depth++;
      else if (out[i] === ')') depth--;
      if (depth === 0) { enclosed = false; break; }
    }
    if (!enclosed) break;
    out = out.slice(1, -1).trim();
  }
  return out;
}

function _evalSeriesExpr(exprIn, candles) {
  const expr = _stripOuterParens(exprIn);
  if (!expr) throw new Error('Empty Pine expression');
  const logic = _splitTopLevelOp(expr, [' or ', ' and ']);
  if (logic) {
    const L = _evalSeriesExpr(logic.left, candles);
    const R = _evalSeriesExpr(logic.right, candles);
    return candles.map((_, i) => (logic.op === 'and' ? ((L[i] && R[i]) ? 1 : 0) : ((L[i] || R[i]) ? 1 : 0)));
  }
  const cmp = _splitTopLevelOp(expr, ['>=', '<=', '==', '!=', '>', '<']);
  if (cmp) {
    const L = _evalSeriesExpr(cmp.left, candles);
    const R = _evalSeriesExpr(cmp.right, candles);
    return candles.map((_, i) => {
      if (L[i] == null || R[i] == null) return 0;
      if (cmp.op === '>') return L[i] > R[i] ? 1 : 0;
      if (cmp.op === '<') return L[i] < R[i] ? 1 : 0;
      if (cmp.op === '>=') return L[i] >= R[i] ? 1 : 0;
      if (cmp.op === '<=') return L[i] <= R[i] ? 1 : 0;
      if (cmp.op === '==') return Math.abs(L[i] - R[i]) < 1e-9 ? 1 : 0;
      return Math.abs(L[i] - R[i]) >= 1e-9 ? 1 : 0;
    });
  }
  const addSub = _splitTopLevelOp(expr, ['+', '-']);
  if (addSub && addSub.left.length > 0) {
    const L = _evalSeriesExpr(addSub.left, candles);
    const R = _evalSeriesExpr(addSub.right, candles);
    return candles.map((_, i) => (L[i] == null || R[i] == null ? null : addSub.op === '+' ? L[i] + R[i] : L[i] - R[i]));
  }
  const mulDiv = _splitTopLevelOp(expr, ['*', '/']);
  if (mulDiv) {
    const L = _evalSeriesExpr(mulDiv.left, candles);
    const R = _evalSeriesExpr(mulDiv.right, candles);
    return candles.map((_, i) => (L[i] == null || R[i] == null ? null : mulDiv.op === '*' ? L[i] * R[i] : (R[i] !== 0 ? L[i] / R[i] : null)));
  }
  const fnM = expr.match(/^([a-zA-Z_][a-zA-Z0-9_.]*)\s*\((.*)\)$/);
  if (fnM) return _evalFuncCall(fnM[1], fnM[2], candles);
  return _resolveSeriesArg(expr, candles);
}

export function evaluatePineFormula(candlesIn, scriptText = '') {
  const candles = ensureAscending(candlesIn);
  if (!Array.isArray(candles) || candles.length < 20) {
    return { ok: false, error: 'At least 20 OHLCV candles required' };
  }
  const raw = String(scriptText || '').trim();
  if (!raw || raw.length > 400) {
    return { ok: false, error: 'Formula must be 1..400 characters' };
  }
  try {
    const series = _evalSeriesExpr(raw, candles);
    const latest = series[series.length - 1];
    const prev = series[series.length - 2];
    const recentTrueBars = series.slice(-20).filter(v => v === 1).length;
    return {
      ok: true,
      formula: raw,
      barsEvaluated: candles.length,
      latestValue: Number.isFinite(latest) ? r4(latest) : null,
      prevValue: Number.isFinite(prev) ? r4(prev) : null,
      triggered: latest === 1 || (Number.isFinite(latest) && latest > 0 && /crossover|crossunder|>|<|and|or/.test(raw.toLowerCase())),
      recentTrueBars,
      tail: series.slice(-15).map(v => (v == null ? null : r4(v))),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Formula parse error' };
  }
}

/**
 * Combined LuxAlgo quant snapshot for any desk/timeframe.
 */
export function buildLuxQuantBundle({ candles5m = [], candles15m = [], market = 'CRYPTO', ledgerRows = [], mode = 'PRIMARY_5M', regime = null, side = null } = {}) {
  const bars = (candles5m?.length || 0) >= 25 ? candles5m : candles15m;
  const structure = computeLuxMarketStructure(bars);
  const swing15m = (candles15m?.length || 0) >= 25 ? computeLuxMarketStructure(candles15m) : null;
  const session = computeSessionLiquidityLevels(bars, market);
  const channel = computeSqueezeTrendChannel(bars, 25);
  const edge = ledgerRows?.length
    ? computeConditionalEdgeStats(ledgerRows, { market, regime, mode, side })
    : null;

  return {
    available: Boolean(structure.available),
    market,
    structure,
    swing15m: swing15m?.available ? {
      swingDir: swing15m.swingDir,
      swingEvent: swing15m.swingEvent,
      pdZone: swing15m.dealingRange?.zone || null,
      posPct: swing15m.dealingRange?.posPct ?? null,
    } : null,
    session,
    channel,
    edge,
    levelsSummary: structure?.levelsSummary || null,
    fakeout: structure?.fakeout?.detected
      ? structure.fakeout
      : (session?.fakeoutSide ? {
          detected: true,
          kind: session.fakeoutSide,
          sweptLevel: session.fakeoutSide === 'BULL_TRAP' ? (session.pdh ?? session.orbHigh ?? session.asiaHigh ?? null) : (session.pdl ?? session.orbLow ?? session.asiaLow ?? null),
          reason: session.pdhPdlSweep || session.orbState || session.asiaRangeBreak || 'Session sweep fakeout',
        } : { detected: false, kind: null, sweptLevel: null, reason: null }),
  };
}
