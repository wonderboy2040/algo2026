// ============================================================
// server/ai/cryptoTrendEngine.js — REAL-TIME CRYPTO TREND-FOLLOW ENGINE
// ------------------------------------------------------------
// Computes a 10-check institutional Bullish vs Bearish indicator
// checklist, Kaufman Efficiency Ratio anti-chop filter, TTM/Bollinger
// squeeze breakout read, dual-TF SuperTrend tracking, and benchmark
// Crypto Pulse summary across CoinDCX Futures, Metals & Equity SIM.
//
// Pure & synchronous given candles — zero network calls or blocking.
// ============================================================
import { ensureAscending } from './lib/candles.js';
import {
  adx,
  atr,
  bollinger,
  efficiencyRatio,
  ema,
  macd,
  rsi,
  supertrend,
  ttmSqueeze,
  vwap,
} from './lib/indicators.js';
import { smcVote, swingStructure } from './lib/smc.js';
import { readPerpPositioning } from './perpIntel.js';

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const rPx = (v) => {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  if (a === 0) return 0;
  if (a >= 1000) return Math.round(v * 100) / 100;
  if (a >= 1) return Math.round(v * 1000) / 1000;
  if (a >= 0.01) return Math.round(v * 100000) / 100000;
  return Number(v.toPrecision(5));
};

function resampleOhlcBars(bars, factor = 3) {
  if (!Array.isArray(bars) || bars.length < factor * 6) return [];
  const out = [];
  for (let i = 0; i + factor <= bars.length; i += factor) {
    const chunk = bars.slice(i, i + factor);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    let hi = -Infinity;
    let lo = Infinity;
    let vol = 0;
    for (const c of chunk) {
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
      vol += Number(c.volume) || 0;
    }
    out.push({
      time: last.time ?? first.time,
      open: first.open,
      high: hi,
      low: lo,
      close: last.close,
      volume: vol,
    });
  }
  return out;
}

function detectFreshStFlip(bars, stNow) {
  if (!stNow || !Array.isArray(bars) || bars.length < 15) return false;
  const prev = supertrend(bars.slice(0, -2), 10, 3);
  return Boolean(prev && prev.direction !== stNow.direction);
}

function rollingTwap(bars, n = 48) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const slice = bars.slice(-Math.min(bars.length, n));
  let tpSum = 0;
  for (const c of slice) tpSum += (c.high + c.low + c.close) / 3;
  return slice.length > 0 ? tpSum / slice.length : null;
}

function emptyTrendFollow(reason = 'Insufficient candle data') {
  return {
    available: false,
    dir: 0,
    verdict: 'INSUFFICIENT DATA',
    tradeBias: 'WAIT / NO DATA',
    netScore: 0,
    bullishPct: 50,
    bearishPct: 50,
    regimeLabel: 'NO DATA',
    isChop: false,
    isSqueezeBreakout: false,
    squeezeOn: false,
    squeezeFired: false,
    efficiencyRatio: null,
    levels: null,
    perpPositioning: null,
    indicatorChecklist: [],
    reason,
  };
}

/**
 * Evaluate real-time Bullish vs Bearish indicator matrix on Action & Context bars.
 */
export function computeCryptoTrendFollow({
  symbol = null,
  contextTf = '5m',
  triggerTf = '5m',
  ctxCandles = [],
  trigCandles = [],
  liveLtp = null,
  strategyConsensus = null,
  perpIntel = null,
  htfBias = null,
  worldIndicators = null,
} = {}) {
  const trigBars = ensureAscending(Array.isArray(trigCandles) ? trigCandles : [])
    .filter(c => Number.isFinite(c?.close) && Number.isFinite(c?.open) && c.close > 0);
  const rawCtx = ensureAscending(Array.isArray(ctxCandles) ? ctxCandles : [])
    .filter(c => Number.isFinite(c?.close) && Number.isFinite(c?.open) && c.close > 0);

  const sameTf = String(contextTf).toLowerCase() === String(triggerTf).toLowerCase();
  const ctxBars = (!sameTf && rawCtx.length >= 20)
    ? rawCtx
    : (trigBars.length >= 45 ? resampleOhlcBars(trigBars, 3) : rawCtx);
  const ctxLabel = (!sameTf && rawCtx.length >= 20) ? contextTf : '15m*';

  if (trigBars.length < 20 && ctxBars.length < 20) {
    return emptyTrendFollow(`Insufficient bars (${trigBars.length})`);
  }

  const primary = trigBars.length >= 20 ? trigBars : ctxBars;
  const closes = primary.map(c => c.close);
  const lastBar = primary[primary.length - 1];
  const spot = Number(liveLtp) > 0 ? Number(liveLtp) : lastBar.close;

  const stTrig = supertrend(primary, 10, 3);
  const stTrigFlip = detectFreshStFlip(primary, stTrig);
  const stCtx = ctxBars.length >= 14 ? supertrend(ctxBars, 10, 3) : null;
  const stCtxFlip = stCtx ? detectFreshStFlip(ctxBars, stCtx) : false;

  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  const e200 = closes.length >= 200 ? ema(closes, 200) : null;

  const vwRaw = vwap(primary.slice(-Math.min(primary.length, 96)));
  const vwLine = vwRaw ?? rollingTwap(primary, 48);
  const vwMode = vwRaw != null ? 'VWAP' : 'TWAP';

  const adxTrig = adx(primary, 14);
  const rsiTrig = rsi(closes, 14);
  const macdTrig = macd(closes);
  const bbTrig = bollinger(closes, 20, 2);
  const sqTrig = ttmSqueeze(primary, { period: 20 });
  const erTrig = efficiencyRatio(closes, 20);
  const atrTrig = atr(primary, 14);
  const atrPct = atrTrig && spot > 0 ? r2((atrTrig / spot) * 100) : null;

  const smcTail = primary.length >= 20 ? primary.slice(-140) : null;
  const smcRes = smcTail ? smcVote(smcTail) : null;
  const structRes = smcTail ? swingStructure(smcTail, { strength: 2, lookback: 120 }) : null;

  const checklist = [];
  const pushCheck = (id, name, tf, state, value, weight, detail) => {
    checklist.push({ id, name, tf, state, value, weight, detail });
  };

  if (stTrig) {
    const d = stTrig.direction === 1 ? 'BULL' : 'BEAR';
    const dist = spot > 0 ? r2(((spot - stTrig.line) / spot) * 100) : null;
    pushCheck(
      'supertrend_trig',
      'SuperTrend (10×3)',
      triggerTf,
      d,
      `${d} @ ${rPx(stTrig.line)}${stTrigFlip ? ' · FLIP' : ''}`,
      15,
      `${d} trailing line ${rPx(stTrig.line)} (${dist != null ? `${dist >= 0 ? '+' : ''}${dist}%` : '—'})${stTrigFlip ? ' — FRESH FLIP' : ''}`,
    );
  }

  if (stCtx) {
    const d = stCtx.direction === 1 ? 'BULL' : 'BEAR';
    const dist = spot > 0 ? r2(((spot - stCtx.line) / spot) * 100) : null;
    pushCheck(
      'supertrend_ctx',
      'SuperTrend Anchor',
      ctxLabel,
      d,
      `${d} @ ${rPx(stCtx.line)}${stCtxFlip ? ' · FLIP' : ''}`,
      15,
      `Anchor ${ctxLabel} ${d} @ ${rPx(stCtx.line)} (${dist != null ? `${dist >= 0 ? '+' : ''}${dist}%` : '—'})`,
    );
  }

  if (e9 != null && e21 != null) {
    const fullBull = e9 > e21 && (e50 == null || e21 > e50) && spot > e21;
    const fullBear = e9 < e21 && (e50 == null || e21 < e50) && spot < e21;
    const mildBull = e9 > e21 && spot > e9;
    const mildBear = e9 < e21 && spot < e9;
    const state = fullBull || mildBull ? 'BULL' : (fullBear || mildBear ? 'BEAR' : 'NEUTRAL');
    const lbl = fullBull ? '9>21>50' : fullBear ? '9<21<50' : (e9 > e21 ? '9>21 Mix' : '9<21 Mix');
    pushCheck(
      'ema_ribbon',
      'EMA Stack (9/21/50)',
      triggerTf,
      state,
      lbl,
      12,
      `EMA9 ${rPx(e9)} · EMA21 ${rPx(e21)}${e50 != null ? ` · EMA50 ${rPx(e50)}` : ''}`,
    );
  }

  if (vwLine != null && vwLine > 0) {
    const offPct = r2(((spot - vwLine) / vwLine) * 100);
    const state = spot > vwLine * 1.0003 ? 'BULL' : spot < vwLine * 0.9997 ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'vwap',
      vwMode,
      'Session',
      state,
      `${state === 'BULL' ? 'ABOVE' : state === 'BEAR' ? 'BELOW' : 'AT'} ${rPx(vwLine)}`,
      10,
      `Spot ${offPct >= 0 ? '+' : ''}${offPct}% vs ${vwMode} (${rPx(vwLine)})`,
    );
  }

  if (adxTrig) {
    const strong = adxTrig.adx >= 22;
    const chop = adxTrig.adx < 17;
    const diff = adxTrig.plusDI - adxTrig.minusDI;
    const state = !chop && Math.abs(diff) >= 2.0 ? (diff > 0 ? 'BULL' : 'BEAR') : 'NEUTRAL';
    pushCheck(
      'adx_dmi',
      'ADX (14) + DI',
      triggerTf,
      state,
      `ADX ${r1(adxTrig.adx)} · +${r1(adxTrig.plusDI)}/-${r1(adxTrig.minusDI)}`,
      strong ? 11 : chop ? 5 : 8,
      chop
        ? `ADX ${r1(adxTrig.adx)} < 17 — weak trend power (chop risk)`
        : `+DI ${r1(adxTrig.plusDI)} vs -DI ${r1(adxTrig.minusDI)} (${strong ? 'strong trend' : 'developing'})`,
    );
  }

  if (rsiTrig != null || macdTrig != null) {
    const rBull = rsiTrig != null && rsiTrig >= 53;
    const rBear = rsiTrig != null && rsiTrig <= 47;
    const mBull = macdTrig != null && macdTrig.hist > 0 && macdTrig.histSlope >= 0;
    const mBear = macdTrig != null && macdTrig.hist < 0 && macdTrig.histSlope <= 0;
    let state = 'NEUTRAL';
    if ((rBull && (!macdTrig || macdTrig.hist >= 0)) || (mBull && (rsiTrig == null || rsiTrig >= 49))) state = 'BULL';
    else if ((rBear && (!macdTrig || macdTrig.hist <= 0)) || (mBear && (rsiTrig == null || rsiTrig <= 51))) state = 'BEAR';
    pushCheck(
      'rsi_macd',
      'RSI & MACD Slope',
      triggerTf,
      state,
      `RSI ${r1(rsiTrig) ?? '—'} · H ${macdTrig ? rPx(macdTrig.hist) : '—'}`,
      10,
      `RSI(14)=${r1(rsiTrig) ?? '—'}${rsiTrig > 76 ? ' (Overbought)' : rsiTrig < 24 ? ' (Oversold)' : ''} · MACD hist=${macdTrig ? rPx(macdTrig.hist) : '—'}`,
    );
  }

  if (bbTrig || sqTrig) {
    let state = 'NEUTRAL';
    if (sqTrig?.squeezeFired && sqTrig.dir !== 0) state = sqTrig.dir > 0 ? 'BULL' : 'BEAR';
    else if (bbTrig && bbTrig.percentB >= 0.70 && (!erTrig || erTrig >= 0.20)) state = 'BULL';
    else if (bbTrig && bbTrig.percentB <= 0.30 && (!erTrig || erTrig >= 0.20)) state = 'BEAR';
    const sqTag = sqTrig?.squeezeFired ? 'FIRED' : sqTrig?.squeezeOn ? 'SQUEEZE' : 'EXPAND';
    pushCheck(
      'squeeze_bb',
      'Squeeze & BB Regime',
      triggerTf,
      state,
      `${sqTag} · %B ${bbTrig ? r2(bbTrig.percentB) : '—'}`,
      sqTrig?.squeezeFired ? 9 : 7,
      `BB width ${bbTrig ? `${r2(bbTrig.widthPct)}%` : '—'} · ER ${erTrig != null ? r2(erTrig) : '—'} · TTM ${sqTag}`,
    );
  }

  {
    const w8 = worldIndicators?.institutional8 || [];
    const wAligned = Number(worldIndicators?.aligned8Count ?? worldIndicators?.alignedCount ?? 0);
    let smcPts = 0;
    if (structRes?.lastEvent) smcPts += structRes.lastEvent.dir * 2;
    else if (structRes?.bias) smcPts += structRes.bias;
    if (smcRes?.dir) smcPts += smcRes.dir;
    const state = smcPts >= 1.5 ? 'BULL' : smcPts <= -1.5 ? 'BEAR' : 'NEUTRAL';
    const ev = structRes?.lastEvent
      ? `${structRes.lastEvent.type} ${structRes.lastEvent.dir > 0 ? '▲' : '▼'}`
      : (w8.length ? `${wAligned}/8 Inst` : 'Neutral');
    pushCheck(
      'smc_inst',
      'SMC + 8 Inst Pillars',
      triggerTf,
      state,
      ev,
      10,
      structRes?.lastEvent
        ? `SMC ${structRes.lastEvent.type} ${structRes.lastEvent.dir > 0 ? 'BULL' : 'BEAR'} · ${wAligned}/8 institutional pillars aligned`
        : `${wAligned}/8 institutional pillars aligned`,
    );
  }

  if (strategyConsensus?.ok) {
    const d = strategyConsensus.side === 'LONG' ? 'BULL' : strategyConsensus.side === 'SHORT' ? 'BEAR' : 'NEUTRAL';
    const topDrv = (strategyConsensus.topDrivers || []).slice(0, 2).map(x => x.name || x.id).join(', ');
    pushCheck(
      'strategy_playbook',
      `${strategyConsensus.totalStrategies || 25}-Strat Playbook`,
      triggerTf,
      d,
      `${d === 'BULL' ? 'BULL' : d === 'BEAR' ? 'BEAR' : 'FLAT'} (${strategyConsensus.confidence ?? 0}%)`,
      9,
      topDrv ? `${strategyConsensus.votesFor}/${strategyConsensus.readyCount} votes · ${topDrv}` : `${strategyConsensus.readyCount} strategies scanned`,
    );
  }

  const perpRead = perpIntel?.ok ? readPerpPositioning(perpIntel) : null;
  if (perpRead) {
    const d = perpRead.bias === 'BULLISH' ? 'BULL' : perpRead.bias === 'BEARISH' ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'perp_flow',
      'Perp OI / Funding',
      'FAPI',
      d,
      `${perpRead.matrix || perpRead.bias} (${perpRead.score})`,
      7,
      perpRead.reasons?.slice(0, 2).join(' · ') || 'Perp positioning balanced',
    );
  } else if (htfBias) {
    const hb = String(htfBias).toUpperCase();
    const d = hb === 'BULLISH' ? 'BULL' : hb === 'BEARISH' ? 'BEAR' : 'NEUTRAL';
    pushCheck(
      'htf_bias',
      'Higher-TF Bias',
      '4h+1d',
      d,
      hb,
      7,
      `4h + 1d macro trend bias is ${hb}`,
    );
  }

  let bullWeight = 0;
  let bearWeight = 0;
  let activeWeight = 0;
  for (const item of checklist) {
    activeWeight += item.weight;
    if (item.state === 'BULL') bullWeight += item.weight;
    else if (item.state === 'BEAR') bearWeight += item.weight;
  }
  const denom = Math.max(1, activeWeight);
  const bullishPct = Math.round((bullWeight / denom) * 100);
  const bearishPct = Math.round((bearWeight / denom) * 100);
  const netScore = Math.max(-100, Math.min(100, Math.round(((bullWeight - bearWeight) / denom) * 100)));

  const erVal = erTrig ?? 0.30;
  const adxVal = adxTrig?.adx ?? 20;
  const tightBb = bbTrig?.widthPct != null && bbTrig.widthPct < 0.25 && !sqTrig?.squeezeFired;
  const isChop = Boolean(
    (erVal < 0.14 && (adxVal < 18 || tightBb))
    || (erVal < 0.17 && adxVal < 17 && Math.abs(netScore) < 48)
    || (tightBb && Math.abs(netScore) < 40),
  );
  const isSqueezeBreakout = Boolean(
    !isChop
    && Math.abs(netScore) >= 22
    && (sqTrig?.squeezeFired || (bbTrig && bbTrig.widthPct < 1.1 && (bbTrig.percentB > 0.88 || bbTrig.percentB < 0.12))),
  );

  let regimeLabel = 'MIXED / BALANCED';
  if (isChop) regimeLabel = 'SIDEWAYS CHOP (WAIT)';
  else if (isSqueezeBreakout) regimeLabel = 'SQUEEZE BREAKOUT';
  else if (adxVal >= 25 && erVal >= 0.28) regimeLabel = 'STRONG TRENDING';
  else if (Math.abs(netScore) >= 35) regimeLabel = 'DIRECTIONAL MOMENTUM';

  const stBothBull = stTrig?.direction === 1 && (!stCtx || stCtx.direction === 1);
  const stBothBear = stTrig?.direction === -1 && (!stCtx || stCtx.direction === -1);

  let verdict = isChop ? 'SIDEWAYS / CHOP' : 'NEUTRAL / MIXED';
  let tradeBias = isChop ? 'WAIT / NO EDGE' : 'NO DIRECTIONAL EDGE';
  let tfDir = 0;
  if (!isChop && netScore >= 40 && stBothBull) {
    verdict = 'STRONG BULLISH';
    tradeBias = 'BUY / LONG TREND';
    tfDir = 1;
  } else if (!isChop && netScore >= 18 && (stTrig?.direction === 1 || (e9 != null && e21 != null && e9 > e21))) {
    verdict = 'BULLISH TREND';
    tradeBias = 'BUY / LONG';
    tfDir = 1;
  } else if (!isChop && netScore <= -40 && stBothBear) {
    verdict = 'STRONG BEARISH';
    tradeBias = 'SELL / SHORT TREND';
    tfDir = -1;
  } else if (!isChop && netScore <= -18 && (stTrig?.direction === -1 || (e9 != null && e21 != null && e9 < e21))) {
    verdict = 'BEARISH TREND';
    tradeBias = 'SELL / SHORT';
    tfDir = -1;
  }

  return {
    symbol,
    available: true,
    dir: tfDir,
    verdict,
    tradeBias,
    netScore,
    bullishPct,
    bearishPct,
    regimeLabel,
    isChop,
    isSqueezeBreakout,
    squeezeOn: Boolean(sqTrig?.squeezeOn),
    squeezeFired: Boolean(sqTrig?.squeezeFired),
    efficiencyRatio: erTrig != null ? r2(erTrig) : null,
    levels: {
      spot: rPx(spot),
      stTrigDir: stTrig?.direction ?? 0,
      stTrigLine: stTrig ? rPx(stTrig.line) : null,
      stTrigFreshFlip: stTrigFlip,
      stCtxDir: stCtx?.direction ?? 0,
      stCtxLine: stCtx ? rPx(stCtx.line) : null,
      stCtxFreshFlip: stCtxFlip,
      vwapLine: vwLine != null ? rPx(vwLine) : null,
      vwapMode: vwMode,
      ema9: e9 != null ? rPx(e9) : null,
      ema21: e21 != null ? rPx(e21) : null,
      ema50: e50 != null ? rPx(e50) : null,
      ema200: e200 != null ? rPx(e200) : null,
      adx: adxTrig ? r1(adxTrig.adx) : null,
      plusDI: adxTrig ? r1(adxTrig.plusDI) : null,
      minusDI: adxTrig ? r1(adxTrig.minusDI) : null,
      rsi: rsiTrig != null ? r1(rsiTrig) : null,
      macdHist: macdTrig ? rPx(macdTrig.hist) : null,
      macdSlope: macdTrig ? rPx(macdTrig.histSlope) : null,
      bbWidthPct: bbTrig ? r2(bbTrig.widthPct) : null,
      bbPercentB: bbTrig ? r2(bbTrig.percentB) : null,
      atrPct,
    },
    perpPositioning: perpRead ? {
      bias: perpRead.bias,
      score: perpRead.score,
      matrix: perpRead.matrix,
      label: perpRead.label,
      crowdedLongs: perpRead.crowdedLongs,
      crowdedShorts: perpRead.crowdedShorts,
    } : null,
    indicatorChecklist: checklist,
  };
}

const PULSE_ANCHORS = ['BTC', 'ETH', 'SOL', 'XAU', 'XAG'];

/**
 * Summarize real-time Bullish vs Bearish regime across anchor symbols & board universe.
 */
export function buildCryptoMarketPulse(rows = [], metalsRows = [], allRows = []) {
  const bySym = new Map();
  for (const r of [...(allRows || []), ...(metalsRows || []), ...(rows || [])]) {
    if (!r?.symbol) continue;
    const s = String(r.symbol).toUpperCase();
    if (!bySym.has(s) || (r.trendFollow?.available && !bySym.get(s)?.trendFollow?.available)) {
      bySym.set(s, r);
    }
  }

  const anchors = [];
  for (const sym of PULSE_ANCHORS) {
    const r = bySym.get(sym);
    if (!r) continue;
    const tf = r.trendFollow || null;
    anchors.push({
      symbol: sym,
      assetClass: r.assetClass || (sym === 'XAU' || sym === 'XAG' ? 'METALS' : 'CRYPTO'),
      side: r.side ?? null,
      ltp: r.ltp ?? r.plan?.entry ?? null,
      quoteCcy: r.quoteCcy || 'USDT',
      superScore: r.superScore ?? null,
      tier: r.tier ?? null,
      dir: tf?.dir ?? (r.side === 'LONG' ? 1 : r.side === 'SHORT' ? -1 : 0),
      verdict: tf?.verdict || (r.side === 'LONG' ? 'BULLISH TREND' : r.side === 'SHORT' ? 'BEARISH TREND' : 'NEUTRAL'),
      bullishPct: tf?.bullishPct ?? (r.side === 'LONG' ? 65 : r.side === 'SHORT' ? 35 : 50),
      bearishPct: tf?.bearishPct ?? (r.side === 'SHORT' ? 65 : r.side === 'LONG' ? 35 : 50),
      netScore: tf?.netScore ?? 0,
      regimeLabel: tf?.regimeLabel || r.regime || 'MIXED',
      isChop: Boolean(tf?.isChop),
      isSqueezeBreakout: Boolean(tf?.isSqueezeBreakout),
      stTrigLine: tf?.levels?.stTrigLine ?? null,
      stTrigDir: tf?.levels?.stTrigDir ?? 0,
      vwapLine: tf?.levels?.vwapLine ?? null,
      adx: tf?.levels?.adx ?? r.context?.adx ?? null,
      rsi: tf?.levels?.rsi ?? r.context?.rsi ?? null,
      efficiencyRatio: tf?.efficiencyRatio ?? r.context?.er ?? null,
      perpBias: tf?.perpPositioning?.bias ?? null,
    });
  }

  const evaluated = [...bySym.values()].filter(r => r?.trendFollow?.available);
  let bullCount = 0;
  let bearCount = 0;
  let chopCount = 0;
  for (const r of evaluated) {
    const tf = r.trendFollow;
    if (tf.isChop) chopCount++;
    if (tf.dir > 0) bullCount++;
    else if (tf.dir < 0) bearCount++;
  }
  const total = evaluated.length;
  const btc = bySym.get('BTC')?.trendFollow;
  const eth = bySym.get('ETH')?.trendFollow;
  const majorChop = Boolean(btc?.available && eth?.available && btc.isChop && eth.isChop);
  const marketBullishPct = total > 0
    ? Math.round(evaluated.reduce((s, r) => s + (r.trendFollow.bullishPct ?? 50), 0) / total)
    : 50;
  const marketBearishPct = total > 0
    ? Math.round(evaluated.reduce((s, r) => s + (r.trendFollow.bearishPct ?? 50), 0) / total)
    : 50;

  let marketVerdict = 'MIXED / SELECTIVE';
  if (majorChop || (total > 0 && chopCount >= Math.ceil(total * 0.6))) marketVerdict = 'SIDEWAYS CHOP REGIME';
  else if (bullCount > bearCount && bullCount >= Math.ceil(total * 0.45)) marketVerdict = 'BULLISH TREND DOMINANT';
  else if (bearCount > bullCount && bearCount >= Math.ceil(total * 0.45)) marketVerdict = 'BEARISH TREND DOMINANT';

  return {
    anchors,
    totalScanned: total,
    bullCount,
    bearCount,
    chopCount,
    marketBullishPct,
    marketBearishPct,
    majorChop,
    marketVerdict,
    asOf: Date.now(),
  };
}
