// ============================================================
// server/ai/premiumFlow.js — PREMIUM DESK: FLOW / SPURTS /
// HEATMAP / SCALPER / PREMIUM CANDLES
// ------------------------------------------------------------
// Monetery Terminal (phadmahadev-ops/monetery-terminal, MIT)
// port, re-implemented on THIS repo's engines:
//   • Option-chain order flow (lab/angel.py option_flow): per-
//     strike OI Δ (NSE changeinOpenInterest) + live WS premium
//     move → buildup labels, PCR, Max Pain, CE/PE OI walls.
//   • OI spurts: strikes with large relative/absolute OI moves.
//   • F&O heatmap (sm/feed.py snapshot): day % for the F&O
//     universe + indices (Yahoo, delayed).
//   • Scalper V3: 5m VWAP / EMA 9-21 / RSI + PCR-gate verdict
//     with ATR entry/SL/target. (Monetery ships only a link.)
//   • Premium candles: Angel One historical getCandleData for
//     any contract — complements premiumCandleEngine.js, which
//     is ATM-only, 5m-only and signal-only.
// Read-only: never places orders. Flow/heatmap cached 30–60s.
// ============================================================
import { getOptionsDesk } from './optionsDesk.js';
import { fetchYahooQuotes, isNseOpen } from './data.js';
import { fetchYahoo5mCandles, fetchYahooIntradayCandles } from './signals.js';
import {
  angelHistoricalSingleFlight, angelHistoricalThrottled, angelHistoricalCooldownSecs,
  angelConnected, angelFeedEnabled,
  resolveAngelOptionContract, getAngelContractTick, watchAngelOptionContracts,
} from './angelOne.js';
import { INDIA_FULL_FALLBACK_SEED } from './indiaUniverse.js';
import { scorePremiumCandles, premiumTradePlan } from './premiumCandleEngine.js';
import {
  fetchDayOpenOi, mergeDayOpenOi, fetchOptionGreeks, mergeGreeks, __clearOiOpenCacheForTests, __clearGreeksCacheForTests,
} from './premiumUpgrades.js';

export { __clearOiOpenCacheForTests, __clearGreeksCacheForTests };

const r2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);

export const PC_UNDERLYINGS = ['NIFTY', 'SENSEX', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'];
const STEPS = { NIFTY: 50, BANKNIFTY: 100, SENSEX: 100, FINNIFTY: 50, MIDCPNIFTY: 25 };

const _cache = new Map(); // key -> { at, data }
const _prevLtp = new Map(); // `${side}:${strike}` -> last premium (tape deltas)
const _tape = []; // { at, text, up }
function cached(key, ttlMs, fn) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  return fn().then((data) => { _cache.set(key, { at: Date.now(), data }); return data; });
}
export function __clearPremiumFlowCacheForTests() {
  _cache.clear(); _prevLtp.clear(); _tape.length = 0;
  __clearOiOpenCacheForTests(); __clearGreeksCacheForTests();
}

function normUnderlying(sym) {
  const u = String(sym || 'NIFTY').toUpperCase();
  return PC_UNDERLYINGS.includes(u) ? u : 'NIFTY';
}

async function deskFor(symbol, expiry = '') {
  const desk = await getOptionsDesk(symbol);
  if (!desk?.ok || !Array.isArray(desk.rows) || !desk.rows.length) {
    throw Object.assign(new Error(desk?.reason || `${symbol} chain unavailable right now`), { status: 503 });
  }
  let rows = desk.rows;
  if (expiry && expiry !== desk.expiry) {
    rows = rows.filter((r) => r.expiry === expiry);
    if (rows.length < 3) throw Object.assign(new Error(`expiry ${expiry} has no contracts in the fetched chain`), { status: 404 });
  }
  return { ...desk, rows };
}

// ------------------------------------------------------------ pure math (test-locked)
export function buildupLabel(oiChg, ltpChg) {
  if (oiChg == null || !Number.isFinite(oiChg) || !ltpChg) return { dir: 0, label: '' };
  if (oiChg > 0 && ltpChg > 0) return { dir: 1, label: 'Long Buildup' };
  if (oiChg > 0 && ltpChg < 0) return { dir: -1, label: 'Short Buildup' };
  if (oiChg < 0 && ltpChg > 0) return { dir: 1, label: 'Short Covering' };
  if (oiChg < 0 && ltpChg < 0) return { dir: -1, label: 'Long Unwinding' };
  return { dir: 0, label: '' };
}

/** Max Pain: strike minimising total option payoff. */
export function computeMaxPain(rows, spot) {
  if (!Array.isArray(rows) || !rows.length || !(spot > 0)) return null;
  let best = null, bestCost = Infinity;
  for (const r of rows) {
    if (!Number.isFinite(r.strike)) continue;
    const cost = rows.reduce((acc, x) =>
      acc + (Number(x.callOI) || 0) * Math.max(spot - x.strike, 0)
          + (Number(x.putOI) || 0) * Math.max(x.strike - spot, 0), 0);
    if (cost < bestCost) { bestCost = cost; best = r.strike; }
  }
  return best;
}

export function computePcr(rows) {
  // accepts raw chain rows (callOI/putOI) or flow rows (ce_oi/pe_oi)
  const ce = rows.reduce((a, r) => a + (Number(r.callOI ?? r.ce_oi) || 0), 0);
  const pe = rows.reduce((a, r) => a + (Number(r.putOI ?? r.pe_oi) || 0), 0);
  return ce > 0 ? r2(pe / ce) : null;
}

function emaLast(bars, n) {
  if (bars.length < n) return null;
  let e = bars[0].close;
  const k = 2 / (n + 1);
  for (let i = 1; i < bars.length; i++) e = bars[i].close * k + e * (1 - k);
  return e;
}
function rsiLast(bars, n = 14) {
  if (bars.length < n + 1) return null;
  let g = 0, l = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const d = bars[i].close - bars[i - 1].close;
    if (d > 0) g += d; else l -= d;
  }
  if (l === 0) return 100;
  return r2(100 - 100 / (1 + (g / n) / (l / n)));
}
function atrLast(bars, n = 14) {
  if (bars.length < n + 1) return null;
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    s += Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
  }
  return r2(s / n);
}
function sessionVwap(bars) {
  let pv = 0, vol = 0;
  for (const b of bars) {
    const v = b.volume || 0;
    if (v > 0) { pv += (b.high + b.low + b.close) / 3 * v; vol += v; }
  }
  return vol > 0 ? pv / vol : null;
}

export function scalperVerdict(bars5m, { pcr = null, oiLean = null } = {}) {
  if (!Array.isArray(bars5m) || bars5m.length < 30) {
    return { ok: false, reason: 'insufficient 5m bars', signals: [], score: 0, direction: 'NEUTRAL' };
  }
  const last = bars5m[bars5m.length - 1];
  const ema9 = emaLast(bars5m, 9), ema21 = emaLast(bars5m, 21);
  const rsi = rsiLast(bars5m, 14);
  const vwap = sessionVwap(bars5m);
  const atr = atrLast(bars5m, 14);
  const bullSignals = [];
  let bullScore = 0;
  const addBull = (ok, pts, label, detail) => { if (ok) { bullScore += pts; bullSignals.push({ label, detail, pts }); } };
  const aboveVwap = vwap != null && last.close >= vwap;
  const emaBull = ema9 != null && ema21 != null && ema9 > ema21;
  addBull(aboveVwap, 2, 'VWAP', vwap != null ? `close ${r2(last.close)} vs VWAP ${r2(vwap)}` : 'no VWAP');
  addBull(emaBull, 2, 'EMA 9>21', `9=${ema9 ? r2(ema9) : '—'} 21=${ema21 ? r2(ema21) : '—'}`);
  addBull(rsi != null && rsi >= 52 && rsi <= 68, 1, 'RSI', `RSI14=${rsi ?? '—'}`);
  addBull(oiLean === 'CE' || (pcr != null && pcr < 0.9), 1, 'CHAIN', `PCR=${pcr ?? '—'} lean=${oiLean ?? '—'}`);
  const bearSignals = [];
  let bearScore = 0;
  const addBear = (ok, pts, label, detail) => { if (ok) { bearScore += pts; bearSignals.push({ label, detail, pts }); } };
  addBear(vwap != null && last.close <= vwap, 2, 'VWAP', 'below VWAP');
  addBear(ema9 != null && ema21 != null && ema9 < ema21, 2, 'EMA 9<21', 'bearish ribbon');
  addBear(rsi != null && rsi >= 32 && rsi <= 48, 1, 'RSI', `RSI14=${rsi ?? '—'}`);
  addBear(oiLean === 'PE' || (pcr != null && pcr > 1.1), 1, 'CHAIN', `PCR=${pcr ?? '—'} lean=${oiLean ?? '—'}`);
  const direction = bearScore >= 4 && bearScore > bullScore ? 'BEARISH' : bullScore >= 4 ? 'BULLISH' : 'NEUTRAL';
  const signals = direction === 'BEARISH' ? bearSignals : bullSignals;
  const score = direction === 'BEARISH' ? bearScore : bullScore;
  return {
    ok: true,
    direction,
    score,
    tier: score >= 5 ? 'STRONG' : score >= 4 ? 'WATCH' : 'NO-TRADE',
    signals,
    spot: r2(last.close),
    vwap: vwap != null ? r2(vwap) : null,
    ema9: ema9 != null ? r2(ema9) : null,
    ema21: ema21 != null ? r2(ema21) : null,
    rsi,
    atr,
    entry: r2(last.close),
    // long: stop below, target above; short: stop above, target below (0.8xATR / 1.6xATR)
    stopLoss: atr != null ? r2(last.close + (direction === 'BEARISH' ? 0.8 * atr : -0.8 * atr)) : null,
    target: atr != null ? r2(last.close + (direction === 'BEARISH' ? -1.6 * atr : 1.6 * atr)) : null,
    timeframe: '5m',
    note: 'Scalper V3 (re-implemented — monetery repo ships only a /scalper-v3 link, no code). Spot confluence only; option premium entry comes from the NSE F&O board.',
  };
}

// ------------------------------------------------------------ flow
function rowFlowParts(row, live) {
  const out = {};
  for (const [side, oiKey, chgKey, ltpKey] of [
    ['ce', 'callOI', 'callOIChange', 'callLTP'],
    ['pe', 'putOI', 'putOIChange', 'putLTP'],
  ]) {
    const oi = Number(row[oiKey]) || 0;
    const oiChg = Number(row[chgKey]) || 0;
    const tick = live?.[side];
    const ltp = tick?.ltp > 0 ? tick.ltp : Number(row[ltpKey]) || 0;
    const ltpChgPct = tick?.change != null ? tick.change : null;
    // change vs prev close only when a fresh WS tick exists; else unknown (never fake)
    const ltpChg = ltpChgPct != null && tick?.prevClose > 0 ? ltp - tick.prevClose : null;
    const b = buildupLabel(oiChg, ltpChg);
    out[`${side}_oi`] = oi;
    out[`${side}_oi_chg`] = oiChg;
    out[`${side}_oi_chg_pct`] = oi > 0 ? r2((oiChg / oi) * 100) : null;
    out[`${side}_ltp`] = ltp;
    out[`${side}_ltp_chg_pct`] = ltpChgPct;
    out[`${side}_delta`] = row[side === 'ce' ? 'callGreeks' : 'putGreeks']?.delta ?? null;
    out[`${side}_iv`] = row[side === 'ce' ? 'callIV' : 'putIV'] ?? null;
    out[`${side}_volume`] = Number(row[side === 'ce' ? 'callVolume' : 'putVolume']) || 0;
    out[`${side}_label`] = b.label;
    out[`${side}_dir`] = b.dir;
    out[`${side}_live`] = !!(tick?.ltp > 0);
  }
  return out;
}

export async function getPremiumFlow(symbol = 'NIFTY', expiry = '') {
  const u = normUnderlying(symbol);
  return cached(`flow:${u}:${expiry || ''}`, 30_000, async () => {
    const desk = await deskFor(u, expiry);
    const spot = Number(desk.spot) || 0;
    const step = STEPS[u] || 50;
    const atm = spot > 0 ? Math.round(spot / step) * step : null;
    const live = {};
    if (angelFeedEnabled()) {
      for (const r of desk.rows) {
        live[r.strike] = {};
        for (const side of ['ce', 'pe']) {
          const t = getAngelContractTick({ underlying: u, expiry: desk.expiry, strike: r.strike, optType: side.toUpperCase() }, 60_000);
          if (t) live[r.strike][side] = t;
        }
      }
    }
    const near = desk.rows
      .filter((r) => !atm || Math.abs(r.strike - atm) <= 6 * step)
      .sort((a, b) => a.strike - b.strike)
      .slice(0, 13)
      .map((r) => ({ strike: r.strike, expiry: r.expiry, ...rowFlowParts(r, live[r.strike] || null) }));
    // Monetery upgrade: day-open OI (getOIData) + Angel optionGreek merge,
    // best-effort only when Angel One is connected — chain rows stay
    // valid (daily OI Δ) when either fetch fails.
    let oiSource = 'daily-changeinOpenInterest';
    if (angelFeedEnabled()) {
      try {
        const greeks = await fetchOptionGreeks(u, desk.expiry);
        if (Object.keys(greeks).length) {
          // mergeGreeks preserves existing flow fields; only greek/IV slots move
          const merged = mergeGreeks(near, greeks);
          for (let i = 0; i < merged.length; i++) {
            near[i] = { ...near[i], callGreeks: merged[i].callGreeks, putGreeks: merged[i].putGreeks, callIV: merged[i].callIV, putIV: merged[i].putIV, greeksLive: merged[i].greeksLive };
          }
        }
      } catch { /* greeks are best-effort */ }
      try {
        const dayOpen = {};
        await Promise.all(near.slice(0, 7).map(async (r) => {
          for (const side of ['CE', 'PE']) {
            const contract = await resolveAngelOptionContract({ underlying: u, expiry: desk.expiry, strike: r.strike, optType: side }).catch(() => null);
            const v = await fetchDayOpenOi(contract).catch(() => null);
            if (Number.isFinite(v)) dayOpen[`${side.toLowerCase()}:${r.strike}`] = v;
          }
        }));
        if (Object.keys(dayOpen).length) {
          const withOpen = mergeDayOpenOi(near, dayOpen);
          for (let i = 0; i < withOpen.length; i++) near[i] = withOpen[i];
          oiSource = 'day-open (getOIData)';
        }
      } catch { /* day-open OI is best-effort */ }
    }
    const posCe = near.reduce((a, r) => a + Math.max(r.ce_oi_chg, 0), 0);
    const posPe = near.reduce((a, r) => a + Math.max(r.pe_oi_chg, 0), 0);
    const netCe = near.reduce((a, r) => a + r.ce_oi_chg, 0);
    const netPe = near.reduce((a, r) => a + r.pe_oi_chg, 0);
    // tape: premium moves vs previous poll (monetery fno-flow.html tapePush)
    for (const r of near) {
      for (const side of ['ce', 'pe']) {
        const k = `${side}:${r.strike}`;
        const prev = _prevLtp.get(k);
        if (prev && r[`${side}_ltp`] > 0 && Math.abs(r[`${side}_ltp`] - prev) / prev >= 0.008) {
          _tape.unshift({ at: Date.now(), text: `${r.strike} ${side.toUpperCase()} premium ₹${r2(r[`${side}_ltp`])} (${((r[`${side}_ltp`] - prev) / prev * 100).toFixed(2)}%)`, up: r[`${side}_ltp`] > prev });
        }
        if (r[`${side}_ltp`] > 0) _prevLtp.set(k, r[`${side}_ltp`]);
      }
    }
    _tape.length = Math.min(_tape.length, 30);
    return {
      ok: true,
      symbol: u,
      expiry: desk.expiry,
      spot: r2(spot),
      atm,
      chainSource: desk.source,
      liveChain: !!desk.liveChain,
      chainFresh: !!desk.chainFresh,
      rows: near,
      oiSource,
      greeksLive: near.some((r) => r.greeksLive),
      tot_ce: near.reduce((a, r) => a + r.ce_oi, 0),
      tot_pe: near.reduce((a, r) => a + r.pe_oi, 0),
      pcr: computePcr(near),
      max_pain: computeMaxPain(near, spot),
      pos_ce_chg: posCe,
      pos_pe_chg: posPe,
      net_ce_chg: netCe,
      net_pe_chg: netPe,
      res: [...near].sort((a, b) => b.ce_oi - a.ce_oi).slice(0, 2).map((r) => r.strike),
      sup: [...near].sort((a, b) => b.pe_oi - a.pe_oi).slice(0, 2).map((r) => r.strike),
      tape: _tape.slice(0, 15),
      asOf: Date.now(),
    };
  });
}

export async function getOiSpurts(symbol = 'NIFTY', expiry = '') {
  const u = normUnderlying(symbol);
  return cached(`spurts:${u}:${expiry || ''}`, 30_000, async () => {
    const desk = await deskFor(u, expiry);
    const spot = Number(desk.spot) || 0;
    const step = STEPS[u] || 50;
    const atm = spot > 0 ? Math.round(spot / step) * step : null;
    const items = [];
    for (const r of desk.rows) {
      for (const [side, oi, chg, ltp] of [
        ['CE', r.callOI, r.callOIChange, r.callLTP],
        ['PE', r.putOI, r.putOIChange, r.putLTP],
      ]) {
        const a = Math.abs(Number(chg) || 0);
        if (a <= 0) continue;
        const rel = Number(oi) > 0 ? (a / Number(oi)) * 100 : 0;
        items.push({
          strike: r.strike, side, expiry: r.expiry,
          oi: Number(oi) || 0, oiChg: Number(chg) || 0,
          oiChgPct: rel, ltp: Number(ltp) || 0,
          moneyness: atm != null ? Math.round(((r.strike - atm) / step) * 100) / 100 : null,
          spurtScore: r2(rel * 10 + Math.log10(1 + a) * 10),
        });
      }
    }
    const topAbs = [...items].sort((a, b) => Math.abs(b.oiChg) - Math.abs(a.oiChg)).slice(0, 3).map((i) => i.strike + i.side);
    const spurts = items
      .filter((i) => i.oiChgPct >= 3 || topAbs.includes(i.strike + i.side))
      .sort((a, b) => b.spurtScore - a.spurtScore)
      .slice(0, 8)
      .map((i) => ({ ...i, kind: i.oiChg > 0 ? 'OI-INCREASE' : 'OI-DROP' }));
    return {
      ok: true, symbol: u, expiry: desk.expiry, spot: r2(spot), atm,
      spurts, asOf: Date.now(),
      note: 'OI Δ = NSE daily changeinOpenInterest (vs previous close). Spurt = ≥3% relative OI move or top-3 absolute mover.',
    };
  });
}

// ------------------------------------------------------------ premium candles (any contract)
// Angel One historical interval names — '60' must be ONE_HOUR (SIXTY_MINUTE
// is rejected by the API with a 400, seen live on the Premium tab 1h button).
const PC_INTERVALS = { '1': 'ONE_MINUTE', '5': 'FIVE_MINUTE', '15': 'FIFTEEN_MINUTE', '60': 'ONE_HOUR', '1d': 'ONE_DAY' };
export async function getPremiumCandles({ symbol, expiry, strike, side, interval = '5' }) {
  const u = normUnderlying(symbol);
  const iv = PC_INTERVALS[String(interval)] || 'FIVE_MINUTE';
  // Historical bars are cached 60s (Angel rate-limit), but the live WS
  // tick overlay runs on EVERY request so the forming candle moves
  // with the market instead of waiting for the cache to expire.
  const base = await cached(`pc:${u}:${expiry}:${strike}:${side}:${interval}`, 60_000, async () => {
    if (!angelConnected() || !angelFeedEnabled()) {
      throw Object.assign(new Error('Premium candles need Angel One connected — connect in the Angel One panel (NSE F&O desk)'), { status: 503 });
    }
    const contract = await resolveAngelOptionContract({ underlying: u, expiry, strike, optType: String(side || 'CE').toUpperCase() });
    if (!contract?.token) throw Object.assign(new Error(`No Angel One contract for ${u} ${expiry} ${strike} ${side}`), { status: 404 });
    if (angelHistoricalThrottled()) {
      throw Object.assign(new Error(`Angel One historical API rate-limited — retry in ${angelHistoricalCooldownSecs()}s`), { status: 429 });
    }
    const now = new Date();
    const from = new Date(now - (iv === 'ONE_DAY' ? 180 : 7) * 86_400_000);
    const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const data = await angelHistoricalSingleFlight('/rest/secure/angelbroking/historical/v1/getCandleData', {
      method: 'POST',
      body: { exchange: contract.exchange, symboltoken: contract.token, interval: iv, fromdate: fmt(from), todate: fmt(now) },
    });
    const candles = (Array.isArray(data) ? data : []).filter((c) => Array.isArray(c) && c.length >= 5 && Number(c[4]) > 0)
      .map((c) => ({ time: Math.floor(Date.parse(String(c[0]).replace(' ', 'T')) / 1000) * 1000, open: Number(c[1]), high: Number(c[2]), low: Number(c[3]), close: Number(c[4]), volume: Number(c[5] || 0) }));
    if (!candles.length) throw Object.assign(new Error('Angel One returned no candles for this contract'), { status: 502 });
    return {
      ok: true, symbol: u, expiry: contract.expiry, strike: contract.strike, side: contract.optType,
      tradingSymbol: contract.tradingSymbol, interval, candles, count: candles.length,
      source: 'angel-one-historical', live: null, signal: null, _contract: contract,
    };
  });
  // Live overlay OUTSIDE the 60s cache: subscribe + fresh tick on every
  // call, patch the forming candle. No tick => closed bars, unchanged.
  try {
    const contract = base._contract;
    watchAngelOptionContracts([{
      token: contract.token,
      exchange: contract.exchange,
      exchangeType: contract.exchangeType,
      underlying: contract.underlying,
      expiry: contract.expiry,
      strike: contract.strike,
      optType: contract.optType,
      tradingSymbol: contract.tradingSymbol,
    }]);
    const tick = getAngelContractTick({
      underlying: contract.underlying, expiry: contract.expiry,
      strike: contract.strike, optType: contract.optType,
      tradingSymbol: contract.tradingSymbol,
    }, 15_000);
    if (tick && Number(tick.ltp) > 0) {
      const tfMin = interval === '1' ? 1 : interval === '5' ? 5 : interval === '15' ? 15 : interval === '60' ? 60 : 1440;
      const bucketMs = tfMin * 60_000;
      const tickMs = Number(tick.exchangeTime) || Number(tick.receivedAt) || Date.now();
      const bucketStart = Math.floor(tickMs / bucketMs) * bucketMs;
      const last = base.candles.at(-1);
      const inBucket = last && Math.abs(last.time - bucketStart) < bucketMs;
      const formed = {
        ...(inBucket ? last : {}),
        time: inBucket ? last.time : bucketStart,
        open: inBucket ? last.open : (tick.open > 0 ? tick.open : tick.ltp),
        high: Math.max(inBucket ? last.high : (tick.high || tick.open || tick.ltp), tick.ltp),
        low: Math.min(inBucket ? last.low : (tick.low || tick.open || tick.ltp), tick.ltp),
        close: tick.ltp,
        volume: tick.volume || (inBucket ? last.volume : 0) || 0,
        live: true,
      };
      base.candles = inBucket ? [...base.candles.slice(0, -1), formed] : [...base.candles, formed];
      base.count = base.candles.length;
      base.source = 'angel-one-historical+ws-live';
      base.live = { ltp: tick.ltp, tickAgeMs: Date.now() - (tick.receivedAt || Date.now()), asOf: tick.receivedAt || Date.now() };
    }
  } catch { /* live overlay is best-effort; closed bars are still valid */ }
  // Score the (live-patched) premium series for this contract so the UI
  // shows score + Entry/SL/T1/T2 under the chart without a second round
  // trip. Pure scoring — same engine as the ATM board.
  try {
    const dir = String(base.side || 'CE').toUpperCase() === 'CE' ? 1 : -1;
    const scored = scorePremiumCandles(base.candles, { dir, optType: base.side });
    if (scored.ok) {
      const plan = premiumTradePlan(base.candles, scored);
      base.signal = {
        direction: scored.direction, leg: base.side === 'CE' ? 'BUY CE' : 'BUY PE',
        score: scored.score, grade: scored.grade, signalState: scored.signalState,
        ptsToStrong: scored.ptsToStrong, missing: scored.missing, layers: scored.layers,
        indicators: scored.indicators,
        entry: plan?.entry ?? null, sl: plan?.sl ?? null, t1: plan?.t1 ?? null, t2: plan?.t2 ?? null,
        rr: plan?.rr ?? null, atr: plan?.atr ?? null,
        liveLtp: base.live?.ltp ?? base.candles.at(-1)?.close ?? null,
        asOf: base.live?.asOf ?? Date.now(), interval: base.interval,
      };
    }
  } catch { /* signal is additive; candles stay usable without it */ }
  const { _contract, ...rest } = base;
  return rest;
}

// ------------------------------------------------------------ heatmap
async function yahooDayPct(sym) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(`${sym}.NS`)}?interval=1d&range=5d`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return null;
    const meta = (await r.json())?.chart?.result?.[0]?.meta;
    const price = meta?.regularMarketPrice;
    const prev = meta?.previousClose ?? meta?.chartPreviousClose;
    if (!(price > 0) || !(prev > 0)) return null;
    return { sym, ltp: r2(price), pct: r2(((price - prev) / prev) * 100) };
  } catch { return null; }
}
export async function getFnoHeatmap() {
  return cached('heatmap', isNseOpen() ? 60_000 : 300_000, async () => {
    const [idxQ, ...stockRes] = await Promise.all([
      fetchYahooQuotes(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX']).catch(() => ({})),
      ...INDIA_FULL_FALLBACK_SEED.slice(0, 60).map((s) => yahooDayPct(s)),
    ]);
    const stocks = stockRes.filter(Boolean);
    const indices = {};
    for (const [k, v] of Object.entries(idxQ || {})) indices[k] = { ltp: r2(v.price), pct: r2(v.changePct) };
    const sorted = [...stocks].sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 60);
    return {
      ok: true, asOf: Date.now(), marketOpen: isNseOpen(),
      indices, stocks: sorted,
      sectors: [{
        name: 'Indices',
        pct: r2(Object.values(indices).reduce((a, x) => a + (x?.pct || 0), 0) / Math.max(1, Object.keys(indices).length)),
        n: Object.keys(indices).length,
      }],
      niftyPct: indices.NIFTY?.pct ?? 0,
      count: stocks.length,
      source: 'Yahoo Finance (delayed 15-20m) — live Angel ticks overlay on the NSE F&O desk when connected',
    };
  });
}

// ------------------------------------------------------------ scalper V3
export async function getScalperV3(symbol = 'NIFTY') {
  const u = normUnderlying(symbol);
  return cached(`scalper:${u}`, 30_000, async () => {
    const [bars5m, desk] = await Promise.all([
      fetchYahoo5mCandles(u).catch(() => null),
      getOptionsDesk(u).catch(() => null),
    ]);
    const bars = (bars5m || []).map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 }));
    if (bars.length < 30) {
      const b15 = await fetchYahooIntradayCandles(u, 'INDIA').catch(() => null);
      if (!Array.isArray(b15) || b15.length < 30) throw Object.assign(new Error(`Not enough ${u} bars for Scalper V3 right now`), { status: 503 });
      return { ...scalperVerdict(b15.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 })),
        { pcr: desk?.analytics?.pcr ?? null, oiLean: desk?.analytics?.flow?.oiLeanRead ?? null }),
        symbol: u, source: 'yahoo-15m', chain: chainSummary(desk) };
    }
    return { ...scalperVerdict(bars, { pcr: desk?.analytics?.pcr ?? null, oiLean: desk?.analytics?.flow?.oiLeanRead ?? null }),
      symbol: u, source: 'yahoo-5m', chain: chainSummary(desk) };
  });
}
function chainSummary(desk) {
  if (!desk?.ok) return null;
  return { spot: desk.spot, expiry: desk.expiry, pcr: desk.analytics?.pcr ?? null, maxPain: desk.analytics?.maxPain ?? null, liveChain: !!desk.liveChain, source: desk.source };
}
export { PC_INTERVALS };
