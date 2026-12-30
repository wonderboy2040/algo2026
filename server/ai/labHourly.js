// ============================================================
// server/ai/labHourly.js — HOURLY LAB LOOP (Bot Lab + Crypto Lab)
// ------------------------------------------------------------
// Every hour (IST :00), both labs run a fresh backtest and
// ingest the previous hour's REAL closed trades into the
// shared feedback ledger. Desk isolation is enforced here:
//
//   • NSE F&O  (Bot Lab)    — nse-fno-state.json → desk 'fno'
//     → fno-backtest-latest.json (NIFTY / SENSEX only)
//   • CoinDCX  (Crypto Lab) — mtf-auto-state.json → desk 'coindcx'
//     → crypto-lab-latest.json (BTC / ETH / XAU / XAG only)
//
// Safety: sequential per desk (Angel rate-limit / Binance
// fetch budget), single-flight per desk, never overlaps the
// existing daily F&O scheduler (16:30/20:30 IST — the hourly
// run is a superset: it re-fetches history, so the daily run
// becomes redundant but harmless). A failed desk never blocks
// the other. Flag-gated: LAB_HOURLY=1/on (default ON in .env).
// ============================================================
import { loadJSON, saveJSON } from '../lib/store.js';
import { runAllCryptoLab } from './cryptoBacktest.js';
import { runFnoBacktest } from './fnoBacktest.js';
import { FNO_BACKTEST_SYMBOLS } from './fnoBacktest.js';
import { ingestCoindcxOutcomes, ingestFnoOutcomes } from './labFeedback.js';

export const LAB_HOURLY_FILE = 'lab-hourly-state.json';

export function labHourlyEnabled() {
  const v = String(process.env.LAB_HOURLY || '').trim().toLowerCase();
  return v === '' || ['true', '1', 'on', 'yes'].includes(v);
}

const _running = new Set();
const _state = () => loadJSON(LAB_HOURLY_FILE, {}, { readOnly: true });
const _saveState = (s) => { try { saveJSON(LAB_HOURLY_FILE, s); } catch { /* non-fatal */ } };

/** Read the mtf-auto book (read-only; never touches the engine). */
function _readMtfAutoBook() {
  try {
    const s = loadJSON('mtf-auto-state.json', null, { readOnly: true });
    return Array.isArray(s?.book) ? s.book : [];
  } catch { return []; }
}

/** Read F&O closed positions (read-only). */
function _readFnoPositions() {
  try {
    const s = loadJSON('nse-fno-state.json', null, { readOnly: true });
    return Array.isArray(s?.livePositions) ? s.livePositions : [];
  } catch { return []; }
}

async function _runFnoHourly() {
  if (_running.has('fno')) return { desk: 'fno', skipped: true, reason: 'in-flight' };
  _running.add('fno');
  try {
    const ingested = ingestFnoOutcomes(_readFnoPositions());
    const runs = [];
    for (const sym of FNO_BACKTEST_SYMBOLS) {
      try { runs.push(await runFnoBacktest({ symbol: sym })); }
      catch { runs.push({ ok: false, symbol: sym, reason: 'run failed' }); }
    }
    if (runs.length) {
      saveJSON('fno-backtest-latest.json', { generatedAt: new Date().toISOString(), runs });
    }
    const st = _state();
    const fno = { lastRunAt: Date.now(), ingested: ingested.added ?? 0, ok: runs.filter((r) => r.ok).length, total: runs.length };
    _saveState({ ...st, fno });
    return { desk: 'fno', ...fno, runs: runs.map((r) => ({ symbol: r.symbol, ok: r.ok })) };
  } finally { _running.delete('fno'); }
}

async function _runCoindcxHourly() {
  if (_running.has('coindcx')) return { desk: 'coindcx', skipped: true, reason: 'in-flight' };
  _running.add('coindcx');
  try {
    const ingested = ingestCoindcxOutcomes(_readMtfAutoBook());
    const runsRaw = await runAllCryptoLab();
    const runs = Array.isArray(runsRaw) ? runsRaw : [];
    const st = _state();
    const coindcx = { lastRunAt: Date.now(), ingested: ingested.added ?? 0, ok: runs.filter((r) => r.ok).length, total: runs.length };
    _saveState({ ...st, coindcx });
    return { desk: 'coindcx', ...coindcx, runs: runs.map((r) => ({ symbol: r.symbol, ok: r.ok })) };
  } finally { _running.delete('coindcx'); }
}

/**
 * Run both desks once (sequential: F&O first so Angel history
 * fetches don't collide with Binance). Returns per-desk result.
 */
export async function runLabHourly() {
  if (!labHourlyEnabled()) return { skipped: true, reason: 'LAB_HOURLY off' };
  const fno = await _runFnoHourly().catch((e) => ({ desk: 'fno', error: String(e?.message || e) }));
  const coindcx = await _runCoindcxHourly().catch((e) => ({ desk: 'coindcx', error: String(e?.message || e) }));
  return { ok: true, at: new Date().toISOString(), fno, coindcx };
}

export function labHourlyStatus() {
  const st = _state();
  return { enabled: labHourlyEnabled(), fno: st.fno || null, coindcx: st.coindcx || null };
}

/**
 * 60s tick: fire both desks once per IST hour (starting at :02 so
 * the :00 closed candle has settled). Single-flight per desk.
 */
export function scheduleLabHourly({ intervalMs = 60_000 } = {}) {
  const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
  const fired = new Set();
  const tick = () => {
    try {
      if (!labHourlyEnabled()) return;
      const ist = new Date(Date.now() + IST_OFFSET_MS);
      const hourKey = `${ist.getUTCFullYear()}-${ist.getUTCMonth()}-${ist.getUTCDate()}:${ist.getUTCHours()}`;
      const min = ist.getUTCMinutes();
      if (min < 2 || fired.has(hourKey)) return;
      if (fired.size > 48) fired.clear();
      fired.add(hourKey);
      runLabHourly().catch(() => {});
    } catch { /* guarded */ }
  };
  const t = setInterval(tick, intervalMs);
  if (t.unref) t.unref();
  return t;
}
