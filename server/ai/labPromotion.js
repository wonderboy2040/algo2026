// ============================================================
// server/ai/labPromotion.js — LAB → LIVE PROMOTION LAYER
// ------------------------------------------------------------
// The lab (Bot Lab / Crypto Lab) finds winners by backtest;
// this module turns the persisted `liveReady` winners into
// LIVE score adjustments. The loop is continuous by design:
//
//   lab runs daily (16:30 / 20:30 IST F&O scheduler, Crypto Lab
//   on demand) → persisted state → promotion table rebuilt →
//   live boards read it on every score.
//
// Safety contract (never a hard block — the boards already
// learned that hard vetoes zero the whole board):
//   • SOFT deltas only: +3 when a live-ready winner's signal
//     aligns with the side, −3 when opposed. Fused score is
//     already penalty-priced; this only tilts ranking.
//   • Flag-gated: AI_LAB_PROMOTION=1/on (default OFF).
//     Rollback = flag off. Zero behavior change when off.
//   • Freshness: a winner from a run older than 48h is stale
//     (data drift) — promotion skips it (honest degrade).
//   • Cache: the table is rebuilt at most once per 5 min from
//     the persisted JSON files; never recomputed per card.
// ============================================================
import { loadJSON } from '../lib/store.js';
import { loadFeedbackLedger, demotedStrategies } from './labFeedback.js';

export function labPromotionEnabled() {
  return ['true', '1', 'on', 'yes'].includes(String(process.env.AI_LAB_PROMOTION || '').trim().toLowerCase());
}

const MAX_AGE_MS = 48 * 3600_000;
const _cache = { at: 0, table: null };

// id → { timeframe, symbol, oosAvgR, oosWinPct, oosN, generatedAt }
// Desk key for the realized-feedback demotion guardrail:
// 'coindcx' for BTC/ETH/XAU/XAG, 'fno' for NIFTY/SENSEX.
const _deskFor = (symbol) => (['NIFTY', 'SENSEX'].includes(String(symbol || '').toUpperCase()) ? 'fno' : 'coindcx');

function _buildTable() {
  const table = new Map();
  const now = Date.now();
  // Realized-feedback guardrail: a backtest winner that lost money
  // on ≥8 REAL trades (avgR < 0) is demoted — backtest winners that
  // fail live should stop tilting live scores. Computed once per
  // rebuild (5-min cache), never per card.
  let demoted = new Set();
  try { demoted = demotedStrategies(loadFeedbackLedger().entries); } catch { /* ledger unreadable — backtest-only promotion */ }
  const ingest = (file) => {
    try {
      const state = loadJSON(file, null, { readOnly: true });
      if (!state?.runs?.length) return;
      for (const run of state.runs) {
        if (!run?.ok || !run.liveReady?.length) continue;
        const runTs = Date.parse(run.generatedAt || state.generatedAt || '');
        if (!Number.isFinite(runTs) || now - runTs > MAX_AGE_MS) continue;
        for (const w of run.liveReady) {
          const key = `${run.symbol}|${w.timeframe}|${w.strategy}`;
          if (demoted.has(`${_deskFor(run.symbol)}|${run.symbol}|${w.timeframe}|${w.strategy}`)) continue;
          table.set(key, {
            symbol: run.symbol, timeframe: w.timeframe, strategy: w.strategy,
            oosAvgR: w.oos?.avgR ?? null, oosWinPct: w.oos?.winPct ?? null,
            oosN: w.oos?.n ?? null, generatedAt: run.generatedAt || state.generatedAt,
          });
        }
      }
    } catch { /* one lab file unreadable — other lab still promotes */ }
  };
  ingest('fno-backtest-latest.json');
  ingest('crypto-lab-latest.json');
  return table;
}

export function getPromotionTable() {
  const now = Date.now();
  if (!_cache.table || now - _cache.at > 5 * 60_000) {
    _cache.table = _buildTable();
    _cache.at = now;
  }
  return _cache.table;
}

export function _resetPromotionCacheForTest() { _cache.table = null; _cache.at = 0; }

/**
 * Soft promotion delta for a side signal: +3 if a live-ready
 * winner for this symbol+TF is aligned with the side,
 * −3 if opposed. Returns { delta, hits } for auditability.
 * `winners` is the list of currently-fired strategy ids on the
 * board's side (e.g. Monetery votes); a winner counts only when
 * its strategy id appears in `winners` and its dir matches.
 */
export function promotionDelta({ symbol, timeframe, sideSign, firedIds, opposedIds, dirById } = {}) {
  if (!labPromotionEnabled()) return { delta: 0, hits: [] };
  const table = getPromotionTable();
  if (!table.size) return { delta: 0, hits: [] };
  const hits = [];
  for (const w of table.values()) {
    if (w.symbol !== symbol || w.timeframe !== timeframe) continue;
    // Direction-aware: `dirById` maps strategy id → fired dir (±1).
    // A winner aligned with the card side boosts; opposed penalizes.
    const dir = dirById ? Number(dirById[w.strategy]) : 0;
    if (dir !== 0 && sideSign) {
      hits.push({ ...w, relation: dir === sideSign ? 'aligned' : 'opposed' });
    } else if (Array.isArray(firedIds) && firedIds.includes(w.strategy)) {
      hits.push({ ...w, relation: 'aligned' });
    } else if (Array.isArray(opposedIds) && opposedIds.includes(w.strategy)) {
      hits.push({ ...w, relation: 'opposed' });
    }
  }
  if (!hits.length) return { delta: 0, hits: [] };
  const aligned = hits.filter((h) => h.relation === 'aligned').length;
  const opposed = hits.filter((h) => h.relation === 'opposed').length;
  // Net rule: winners on BOTH sides cancel (mixed evidence = no tilt).
  return { delta: aligned > opposed ? 3 : opposed > aligned ? -3 : 0, hits };
}

export function promotionStatus() {
  const table = getPromotionTable();
  return {
    enabled: labPromotionEnabled(),
    winners: table.size,
    maxAgeH: MAX_AGE_MS / 3600_000,
    builtAt: _cache.at ? new Date(_cache.at).toISOString() : null,
  };
}
