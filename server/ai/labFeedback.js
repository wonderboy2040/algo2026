// ============================================================
// server/ai/labFeedback.js — LAB FEEDBACK LOOP
// ------------------------------------------------------------
// Real trade outcomes feed back into the labs so the hourly
// backtest optimizes against what actually happened, not only
// historical candles.
//
//   mtf-auto book (CoinDCX paper/live trades) + nse-fno state
//   (live/paper option trades) → attributed, deduped ledger
//   (lab-feedback.json) → per-strategy desk performance
//   (computeStrategyFeedback) → lab hourly runs + promotion
//   guardrail (a strategy with ≥8 realized trades and negative
//   realized avgR is demoted from promotion even if backtest
//   says it is liveReady).
//
// DESK ISOLATION (hard rule):
//   • CoinDCX desk reads ONLY mtf-auto-state.json (CRYPTO /
//     METALS / FUTURES markets) and writes to desk 'coindcx'.
//   • NSE F&O desk reads ONLY nse-fno-state.json and writes to
//     desk 'fno'. Never mixed.
//
// Attribution honesty: the mtf-auto book does not store a
// strategy-id field per row, so the strongest per-strategy
// signal is the driver evidence on the row (25-strategy
// consensus line, LAB PROMOTION audit, trend verdict). F&O
// positions record no strategy attribution at all, so F&O
// feedback is recorded at the underlying/TF level only —
// never fabricated per-strategy. Where no attribution exists,
// the ledger keeps the trade at desk/symbol level.
// ============================================================
import { loadJSON, saveJSON } from '../lib/store.js';

export const FEEDBACK_FILE = 'lab-feedback.json';
const MAX_ENTRIES = 2000;

const _r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** Map a closeReason to the outcome class used by the feedback loop. */
export function outcomeClass(closeReason) {
  const r = String(closeReason || '').toUpperCase();
  if (/TP|T1|T2|PROFIT|BOOKED|TRAIL/.test(r)) return 'profit';
  if (/SL|STOP|LOSS|ADVERSE|FLIP|STALL|TIME_STOP|PRE_TP1/.test(r)) return 'loss';
  return 'other';
}

/** Desk for an mtf-auto book row — only CoinDCX-desk markets feed here. */
export function coindcxDeskFor(row) {
  const m = String(row?.market || '').toUpperCase();
  return ['CRYPTO', 'METALS', 'FUTURES'].includes(m) ? 'coindcx' : null;
}

/**
 * Best-effort strategy attribution from a book row's driver
 * evidence. Returns { strategy, tf, relation } or null.
 * Only driver lines that name a strategy id are trusted
 * (25-strategy consensus names ids in the vote set, and the
 * LAB PROMOTION audit names the exact fired winner).
 */
export function attributeCoindcxRow(row) {
  const drivers = Array.isArray(row?.drivers) ? row.drivers : [];
  for (const d of drivers) {
    const text = String(d || '');
    const m = text.match(/LAB PROMOTION\s*[+-]?\d+\s*—\s*([a-z0-9-]+)\s*\((\d+[mhd])\)\s*(aligned|opposed)/i);
    if (m) return { strategy: m[1], tf: m[2], relation: m[3] };
  }
  // Consensus driver lists "N/M SIDE conf%" without ids — do not
  // invent an attribution. A future row shape with per-strategy
  // votes would be attributed here instead.
  return null;
}

function _ledger() {
  const l = loadJSON(FEEDBACK_FILE, null, { readOnly: true });
  return { entries: Array.isArray(l?.entries) ? l.entries.slice() : [], updatedAt: l?.updatedAt || null };
}

function _seenKeys(ledger) {
  const s = new Set();
  for (const e of ledger.entries) if (e?.key) s.add(e.key);
  return s;
}

/**
 * Ingest CLOSED mtf-auto book rows (CoinDCX desk only).
 * Deduped by entry id; idempotent — safe to call every hour.
 * Returns { added, scanned }.
 */
export function ingestCoindcxOutcomes(book = []) {
  const ledger = _ledger();
  const seen = _seenKeys(ledger);
  let added = 0;
  for (const row of Array.isArray(book) ? book : []) {
    if (row?.status !== 'CLOSED' || row?.closedAt == null) continue;
    const desk = coindcxDeskFor(row);
    if (!desk) continue;
    const key = `coindcx:${row.id ?? row.symbol}:${row.closedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pnl = Number(row.pnl);
    const ccy = String(row.ccy || '').toUpperCase();
    const unitRisk = Math.abs(Number(row.entry) - Number(row.initialStopLoss ?? row.stopLoss));
    const qty = Number(row.originalQty ?? row.qty);
    const totalRisk = (ccy === 'USDT' || ccy === 'USDC') && Number(row.riskUsdt) > 0
      ? Number(row.riskUsdt)
      : (ccy === 'INR' && Number(row.riskINR) > 0
        ? Number(row.riskINR)
        : (unitRisk > 0 && Number.isFinite(qty) && qty > 0 ? unitRisk * qty : unitRisk));
    const r = totalRisk > 0 && Number.isFinite(pnl) ? _r2(pnl / totalRisk) : null;
    const attr = attributeCoindcxRow(row);
    ledger.entries.push({
      key, desk, source: 'mtf-auto-book',
      symbol: String(row.symbol || '').toUpperCase(),
      tf: attr?.tf || null,
      strategy: attr?.strategy || null,
      relation: attr?.relation || null,
      side: row.side || null,
      mode: row.mode || null,
      openedAt: row.openedAt ?? null,
      closedAt: row.closedAt,
      closeReason: String(row.closeReason || 'UNKNOWN'),
      outcome: outcomeClass(row.closeReason),
      pnl: Number.isFinite(pnl) ? _r2(pnl) : null,
      r,
      executionMode: row.executionMode || 'PAPER',
      score: row.score ?? null,
      tier: row.tier || null,
    });
    added++;
  }
  if (added) {
    ledger.entries = ledger.entries.slice(-MAX_ENTRIES);
    ledger.updatedAt = new Date().toISOString();
    saveJSON(FEEDBACK_FILE, ledger);
  }
  return { added, scanned: Array.isArray(book) ? book.length : 0 };
}

/**
 * Ingest CLOSED nse-fno livePositions (F&O desk only).
 * No strategy attribution exists on F&O position records —
 * recorded at underlying level only (strategy: null).
 */
export function ingestFnoOutcomes(positions = []) {
  const ledger = _ledger();
  const seen = _seenKeys(ledger);
  let added = 0;
  for (const p of Array.isArray(positions) ? positions : []) {
    if (p?.status !== 'CLOSED' || p?.closedAt == null) continue;
    const key = `fno:${p.id ?? p.underlying}:${p.closedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pnl = Number(p.netPnlINR ?? p.pnlINR);
    ledger.entries.push({
      key, desk: 'fno', source: 'nse-fno-state',
      symbol: String(p.underlying || '').toUpperCase(),
      tf: null,
      strategy: null,
      relation: null,
      side: p.side || p.direction || null,
      mode: null,
      openedAt: p.openedAt ?? null,
      closedAt: p.closedAt,
      closeReason: String(p.closeReason || 'UNKNOWN'),
      outcome: outcomeClass(p.closeReason),
      pnl: Number.isFinite(pnl) ? _r2(pnl) : null,
      r: null,
      executionMode: p.executionMode || 'LIVE',
      score: null,
      tier: null,
    });
    added++;
  }
  if (added) {
    ledger.entries = ledger.entries.slice(-MAX_ENTRIES);
    ledger.updatedAt = new Date().toISOString();
    saveJSON(FEEDBACK_FILE, ledger);
  }
  return { added, scanned: Array.isArray(positions) ? positions.length : 0 };
}

export function loadFeedbackLedger() {
  const l = _ledger();
  return { entries: l.entries, updatedAt: l.updatedAt };
}

/**
 * Per-strategy realized performance for one desk.
 * Returns rows: { desk, symbol, tf, strategy, n, wins, winPct,
 * avgR, pnlSum, lastClosedAt } sorted by avgR desc.
 * Only strategies with an attribution (strategy != null) appear.
 */
export function computeStrategyFeedback(entries = [], { desk = null, minN = 1 } = {}) {
  const by = new Map();
  for (const e of entries) {
    if (!e || !e.strategy || e.outcome === 'other') continue;
    if (desk && e.desk !== desk) continue;
    const k = `${e.desk}|${e.symbol}|${e.tf || 'any'}|${e.strategy}`;
    let g = by.get(k);
    if (!g) { g = { desk: e.desk, symbol: e.symbol, tf: e.tf, strategy: e.strategy, n: 0, wins: 0, rSum: 0, rN: 0, pnlSum: 0, lastClosedAt: 0 }; by.set(k, g); }
    g.n++;
    if (e.outcome === 'profit') g.wins++;
    if (Number.isFinite(e.r)) { g.rSum += e.r; g.rN++; }
    if (Number.isFinite(e.pnl)) g.pnlSum += e.pnl;
    if ((e.closedAt || 0) > g.lastClosedAt) g.lastClosedAt = e.closedAt || 0;
  }
  return [...by.values()]
    .filter((g) => g.n >= minN)
    .map((g) => ({
      ...g,
      winPct: _r2((g.wins / g.n) * 100),
      avgR: g.rN ? _r2(g.rSum / g.rN) : null,
      pnlSum: _r2(g.pnlSum),
    }))
    .sort((a, b) => (b.avgR ?? -Infinity) - (a.avgR ?? -Infinity));
}

/**
 * Guardrail: a promoted strategy with enough realized trades and
 * a negative realized avgR is demoted — backtest winners that lose
 * money live should not keep tilting live scores. Returns the set
 * of `${desk}|${symbol}|${tf}|${strategy}` keys to suppress.
 */
export function demotedStrategies(entries = [], { minN = 8 } = {}) {
  const out = new Set();
  for (const g of computeStrategyFeedback(entries, { minN })) {
    if (g.avgR != null && g.avgR < 0) out.add(`${g.desk}|${g.symbol}|${g.tf}|${g.strategy}`);
  }
  return out;
}

/**
 * Desk-level outcome summary for the UI (counts + win rate).
 */
export function feedbackSummary(entries = []) {
  const desks = {};
  for (const e of entries) {
    if (!e || !e.desk) continue;
    const d = (desks[e.desk] ??= { desk: e.desk, n: 0, wins: 0, losses: 0, pnl: 0, attributed: 0 });
    d.n++;
    if (e.outcome === 'profit') d.wins++;
    else if (e.outcome === 'loss') d.losses++;
    if (Number.isFinite(e.pnl)) d.pnl += e.pnl;
    if (e.strategy) d.attributed++;
  }
  return Object.values(desks).map((d) => ({
    ...d,
    winPct: d.n ? _r2((d.wins / d.n) * 100) : null,
    pnl: _r2(d.pnl),
  }));
}
