// ============================================================
// scripts/fno-forward-donchian20.mjs — PAPER-ONLY forward tracker
// ------------------------------------------------------------
// NIFTY 15m Donchian 20 forward paper tracking. No orders, no
// broker writes — pure simulation on Angel/Yahoo 15m bars via
// fnoBacktest.simulateFromSignals. Two variants run in parallel:
//
//   A = monetery_donchian20 (live-ready winner): adx15, fixed
//       RR2.2, HTF daily-bias, retest entry, hold 12.
//   B = core donchian: adx20 + requireSt, trail RR2.2, HTF bias,
//       retest entry, hold 12.
//
// Idempotent: every run re-fetches the full 90d 15m history,
// simulates both variants, and appends ONLY trades with
// entryTime > stored checkpoint (dedupe by entryTime+dir), so a
// re-run never double-counts. State lives in
// server/data/paper-nifty-donchian20.json. Verdict fires at
// >=30 forward trades per variant (paper-only, no promotion).
// Usage: node scripts/fno-forward-donchian20.mjs [--dry-run]
// ============================================================
import { config } from 'dotenv';
config();
import { angelLogin } from '../server/ai/angelOne.js';
import {
  fetchFnoBacktestBars, buildContext, precomputeSignals, simulateFromSignals,
  summarizeTrades,
} from '../server/ai/fnoBacktest.js';
import { loadJSON, saveJSON } from '../server/lib/store.js';

export const TRACKER_FILE = 'paper-nifty-donchian20.json';
export const TARGET_FORWARD_TRADES = 30;

export const VARIANTS = [
  {
    id: 'A', label: 'monetery_donchian20 (live-ready)',
    signalId: 'monetery_donchian20',
    params: { adxMin: 15, requireSt: false, requireMacd: false, confluenceMin: 0, exitMode: 'fixed', rr: 2.2, htfMode: 'bias', timeWindow: 'all', entryMode: 'retest', nr7Only: false, rvolMin: 0 },
  },
  {
    id: 'B', label: 'core donchian (trail, requireSt, adx20)',
    signalId: 'donchian',
    params: { adxMin: 20, requireSt: true, requireMacd: false, confluenceMin: 0, exitMode: 'trail', rr: 2.2, htfMode: 'bias', timeWindow: 'all', entryMode: 'retest', nr7Only: false, rvolMin: 0 },
  },
];

function _filtersOf(p) {
  return { adxMin: p.adxMin, requireSt: p.requireSt, requireMacd: p.requireMacd, confluenceMin: p.confluenceMin, nr7Only: p.nr7Only, rvolMin: p.rvolMin };
}

/** Simulate one variant over the full frame; keep only forward trades
 *  (entryTime > checkpoint). Pure — no I/O. */
export function simulateForwardVariant(ctx15, sigs, ctxDaily, variant, checkpoint) {
  const { trades } = simulateFromSignals(ctx15, sigs[variant.signalId], {
    tf: '15m', filters: _filtersOf(variant.params),
    exitMode: variant.params.exitMode, rr: variant.params.rr,
    htfMode: variant.params.htfMode, ctxDaily,
    timeWindow: variant.params.timeWindow, entryMode: variant.params.entryMode,
    maxHoldBars: 12,
  });
  return trades
    .filter((t) => t.entryTime > checkpoint)
    .map((t) => ({ ...t, variant: variant.id, signalId: variant.signalId, paper: true }));
}

/** Merge new trades into stored state; dedupe by entryTime+dir. */
export function mergeForwardTrades(state, variantId, newTrades) {
  const existing = state.variants[variantId]?.trades || [];
  const seen = new Set(existing.map((t) => `${t.entryTime}:${t.dir}`));
  const fresh = newTrades.filter((t) => !seen.has(`${t.entryTime}:${t.dir}`));
  const merged = [...existing, ...fresh].sort((a, b) => a.entryTime - b.entryTime);
  return {
    ...state,
    variants: {
      ...state.variants,
      [variantId]: { ...state.variants[variantId], trades: merged },
    },
  };
}

export function verdictFor(trades) {
  const s = summarizeTrades(trades);
  if (!s || trades.length < TARGET_FORWARD_TRADES) return { ready: false, n: trades.length, need: TARGET_FORWARD_TRADES - (trades?.length || 0) };
  return { ready: true, n: trades.length, stats: s };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await angelLogin();
  const data = await fetchFnoBacktestBars('NIFTY');
  if (!data) { console.error('NIFTY data fetch failed'); process.exit(1); }
  const ctx15 = buildContext(data.frames['15m']); ctx15.symbol = 'NIFTY'; ctx15.tf = '15m';
  const ctxDaily = buildContext(data.frames['1d']);
  ctxDaily.dayIndex = new Map();
  ctxDaily.bars.forEach((b, i) => ctxDaily.dayIndex.set(new Date(b.time + 19800000).toISOString().slice(0, 10), i));
  const sigs = precomputeSignals(ctx15);
  const state = loadJSON(TRACKER_FILE, {
    startedAt: new Date().toISOString(), symbol: 'NIFTY', timeframe: '15m',
    paperOnly: true, targetForwardTrades: TARGET_FORWARD_TRADES,
    lastRunAt: null, lastBarsTo: null, variants: {},
  }) || {};
  let next = state;
  for (const variant of VARIANTS) {
    const checkpoint = state.variants?.[variant.id]?.checkpoint ?? 0;
    const fresh = simulateForwardVariant(ctx15, sigs, ctxDaily, variant, checkpoint);
    next = mergeForwardTrades(next, variant.id, fresh);
    const merged = next.variants[variant.id].trades;
    const checkpointNext = merged.at(-1)?.entryTime ?? checkpoint;
    next.variants[variant.id] = { ...next.variants[variant.id], checkpoint: checkpointNext, params: variant.params, signalId: variant.signalId, label: variant.label };
    console.log(`${variant.id} ${variant.label}: +${fresh.length} new forward trades (total ${merged.length}/${TARGET_FORWARD_TRADES})`);
  }
  next.lastRunAt = new Date().toISOString();
  next.lastBarsTo = data.frames['15m'].at(-1)?.time ?? null;
  if (!dryRun) saveJSON(TRACKER_FILE, next);
  for (const variant of VARIANTS) {
    const v = verdictFor(next.variants[variant.id].trades);
    console.log(`${variant.id}: ${v.ready ? `READY n=${v.n} win=${v.stats.winPct}% avgR=${v.stats.avgR} pf=${v.stats.pf}` : `${v.n}/${TARGET_FORWARD_TRADES} forward trades — need ${v.need} more`}`);
  }
  console.log(dryRun ? 'DRY RUN — nothing saved' : `saved ${TRACKER_FILE}`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('fno-forward-donchian20.mjs')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
