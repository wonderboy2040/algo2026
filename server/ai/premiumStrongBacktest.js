// ============================================================
// server/ai/premiumStrongBacktest.js — STRONG-SCORE backtest
// ------------------------------------------------------------
// Walks the ACTUAL live desk scorer (scorePremiumCandles,
// premiumCandleEngine.js) bar-by-bar over closed premium history:
// every closed bar i, scorePremiumCandles(bars.slice(0, i+1), {dir:1})
// — the same indicators, layers, FVG/OB lifecycle and 80-pt STRONG
// threshold the live Premium Candles tab uses. On STRONG, entry is
// next-bar open with premiumTradePlan levels (SL 0.5xATR, T1 1.0xATR,
// T2 1.8xATR, long-premium), 1 trade/day. Exits + costs reuse the
// existing premiumExits harness (premiumUpgrades.js).
//
// SCOPE (honest): long-premium (CE) only. The PE leg's premium FALLS
// after a BEARISH signal, so it needs a mirrored exit model that
// premiumExits does not have — do not fake it. Spot-bias PAKKA gate is
// also NOT applied: _spotBias fetches Yahoo 5m/15m *current* history
// (range=1mo), so historical bias cannot be replayed faithfully. The
// result is "STRONG score alone", not the live PAKKA signal.
// ------------------------------------------------------------
import { scorePremiumCandles, premiumTradePlan, fetchPremiumCandles } from './premiumCandleEngine.js';
import { premiumExits, premiumFeatures } from './premiumUpgrades.js';

const IST_OFFSET_MS = 5.5 * 60 * 60_000;
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

function _istParts(ms) {
  const d = new Date(Number(ms) + IST_OFFSET_MS);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export const STRONG_SCORE_BACKTEST_EXITS = ['rr1', 'rr15', 'rr2', 'rr3', 'be2', 'scale', 'trail', 'eod'];

/**
 * Run the STRONG-score backtest over a closed-bar premium series.
 * Pure: bars only. Returns { ok, trades, ... }.
 */
export function runPremiumStrongBacktest(bars, { threshold = 80, entryMinMin = 560, entryMaxMin = 870, minBars = 55 } = {}) {
  if (!Array.isArray(bars) || bars.length < minBars) {
    return { ok: false, reason: `insufficient premium bars (< ${minBars})`, trades: [], threshold };
  }
  const trades = [];
  const takenDays = new Set();
  // Enrich bars with ATR once so the chandelier `trail` exit (which reads
  // bars[j].atr) actually trails — raw fetch bars carry no atr field.
  const feats = premiumFeatures(bars);
  const enriched = bars.map((b, i) => ({ ...b, atr: feats.atr[i] }));
  // Score from the last bar that can still have 55 bars behind it.
  for (let i = minBars - 1; i < bars.length - 1; i++) {
    // bars[i].time is already ms (premiumFlow / premiumCandleEngine).
    const mins = _istParts(bars[i].time).mins;
    if (mins < entryMinMin || mins > entryMaxMin) continue;
    const day = _istParts(bars[i].time).date;
    if (takenDays.has(day)) continue;
    const scored = scorePremiumCandles(bars.slice(0, i + 1), { dir: 1, optType: 'CE' });
    if (!scored.ok || scored.score < threshold) continue;
    const plan = premiumTradePlan(bars.slice(0, i + 1), scored);
    if (!plan) continue;
    const ie = i + 1;
    if (_istParts(bars[ie].time).date !== day) continue;
    const entry = bars[ie].open;
    const risk = entry - plan.sl;
    if (!(risk > 0)) continue;
    // Same cost model as runPremiumBacktest: STT 0.1% + txn 0.035% x2.
    const costR = (0.001 + 0.0007) / (risk / entry);
    if (costR > 0.2) continue;
    const exits = premiumExits(enriched, ie, plan.sl, STRONG_SCORE_BACKTEST_EXITS);
    if (!exits) continue;
    takenDays.add(day);
    trades.push({
      day, signalIdx: i, entryIdx: ie,
      score: scored.score, grade: scored.grade,
      entry: r2(entry), stop: r2(plan.sl), t1: r2(plan.t1), t2: r2(plan.t2), atr: r2(plan.atr),
      costR: r2(costR), exits, mfe: r2(exits.mfe),
    });
  }
  return { ok: true, trades, threshold, exits: STRONG_SCORE_BACKTEST_EXITS, count: trades.length };
}

export function summarizeStrongBacktest(trades, splitFrac = 0.67, minN = 20) {
  if (!Array.isArray(trades) || !trades.length) return { ok: false, reason: 'no STRONG-score trades', n: 0 };
  const days = [...new Set(trades.map((t) => t.day))].sort();
  const cut = days[Math.floor(days.length * splitFrac)] || days[0];
  const statsOf = (subset) => {
    const net = subset.flatMap((t) => STRONG_SCORE_BACKTEST_EXITS.map((m) => (t.exits[m] ?? 0) - t.costR));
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

/**
 * Fetch CE premium candles (Angel historical, 7d for 5m — same window
 * as the live desk) and run the STRONG-score backtest.
 * PE rejected explicitly: exit model is long-premium only.
 */
export async function getPremiumStrongBacktest({ symbol, expiry, strike, interval = '5' } = {}) {
  const u = String(symbol || '').toUpperCase();
  if (!u || !expiry || !(Number(strike) > 0)) {
    throw Object.assign(new Error('symbol, expiry and strike are required'), { status: 400 });
  }
  const tfMin = String(interval) === '1' ? 1 : String(interval) === '15' ? 15 : 5;
  const bars = await fetchPremiumCandles({ underlying: u, expiry, strike: Number(strike), optType: 'CE', tfMin });
  if (!bars || bars.length < 55) {
    throw Object.assign(new Error('Premium candles unavailable (Angel off / history < 55 bars) — connect Angel One in the NSE F&O desk'), { status: 503 });
  }
  const backtest = runPremiumStrongBacktest(bars);
  return {
    ok: true, symbol: u, expiry, strike: Number(strike), side: 'CE', interval: String(interval),
    count: bars.length,
    range: { from: new Date(bars[0].time).toISOString(), to: new Date(bars.at(-1).time).toISOString() },
    backtest, summary: summarizeStrongBacktest(backtest.trades),
  };
}
