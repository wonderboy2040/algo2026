// ============================================================
// server/ai/tradeGuards.js — v21.29.0 R3–R9 TRADE GUARDS
// ------------------------------------------------------------
// Pure, deterministic helpers for the audit cycle's remaining risk
// filters. Nothing here performs IO or mutates config:
//
//   R3 reversal guard v2   — tiered, closed-bar-aware reversal exit
//                             (1 class → tighten, 2 → reduce request,
//                              3+ → exit). Shadow default.
//   R4 event/session filter — macro-event blackout + open/close windows.
//   R5 regime filter        — no counter-regime entries in a trend; chop.
//   R6 perp veto            — funding / long-short ratio / basis extremes.
//   R7 score calibration    — per-bucket settled win-rate; only sufficient
//                             buckets may gate entries.
//   R8 runner / stall exit  — runner after TP2 + no-progress timeout.
//   R9 cluster guard        — correlation-cluster concentration cap.
//
// EVERY filter returns both `wouldBlock` (what it observed) and
// `blocked` (what it is allowed to DO in the current mode). `shadow`
// means: observe + report, never block. Callers persist the evidence
// through shadowHarness.js so a later enforce flip is an operator
// decision backed by data, not a guess.
// ============================================================
import { normalizeSide } from './directionCertificate.js';
import { classifyRowRegime } from './mtfRegime.js';

export const GUARD_MODES = Object.freeze(['off', 'shadow', 'enforce']);

/** Accept booleans/legacy aliases; unknown values fall back safely. */
export function normalizeGuardMode(raw, fallback = 'shadow') {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'enforce' || v === 'on' || v === '1' || v === 'true' || v === 'active') return 'enforce';
  if (v === 'off' || v === '0' || v === 'false' || v === 'disabled' || v === 'none') return 'off';
  if (v === 'shadow' || v === 'dry-run' || v === 'dryrun' || v === 'observe') return 'shadow';
  return fallback === 'enforce' || fallback === 'off' ? fallback : 'shadow';
}

export function guardActive(mode) { return normalizeGuardMode(mode) !== 'off'; }
export function guardShadow(mode) { return normalizeGuardMode(mode) === 'shadow'; }
export function guardEnforce(mode) { return normalizeGuardMode(mode) === 'enforce'; }

// ------------------------------------------------------------
// R9 — correlation clusters (deterministic, exchange-agnostic)
// ------------------------------------------------------------
const CLUSTER_MAP = Object.freeze({
  BTC: 'MAJORS',
  ETH: 'ETH',
  SOL: 'ALT_L1', AVAX: 'ALT_L1', DOT: 'ALT_L1', ADA: 'ALT_L1', NEAR: 'ALT_L1',
  SUI: 'ALT_L1', APT: 'ALT_L1', SEI: 'ALT_L1', TIA: 'ALT_L1', INJ: 'ALT_L1',
  LINK: 'ALT_L1', ATOM: 'ALT_L1', POL: 'ALT_L1', MATIC: 'ALT_L1',
  DOGE: 'MEME', SHIB: 'MEME', PEPE: 'MEME', WIF: 'MEME', BONK: 'MEME', FLOKI: 'MEME',
  XAU: 'METALS', XAG: 'METALS', GOLD: 'METALS', SILVER: 'METALS',
  NIFTY: 'INDIA_INDEX', BANKNIFTY: 'INDIA_INDEX', SENSEX: 'INDIA_INDEX',
  NVDA: 'US_EQ', TSLA: 'US_EQ', AAPL: 'US_EQ', MSFT: 'US_EQ', AMZN: 'US_EQ',
  META: 'US_EQ', GOOGL: 'US_EQ', AMD: 'US_EQ', NFLX: 'US_EQ',
});

/** Strip common ticket suffixes: BTCUSDT → BTC, B-BTC_USDT → BTC, XAU/USD → XAU. */
export function normalizeClusterSymbol(symbol) {
  let s = String(symbol || '').toUpperCase().trim();
  if (!s) return '';
  s = s.replace(/^B-/, '').replace(/[-/_].*$/, '');
  s = s.replace(/(USDT|USDC|INR|USD|PERP|FUT)$/g, '');
  return s;
}

export function correlationClusterOf(symbol) {
  const s = normalizeClusterSymbol(symbol);
  if (!s) return 'UNKNOWN';
  if (CLUSTER_MAP[s]) return CLUSTER_MAP[s];
  // Family prefixes: 1000PEPE, 1000SHIB, 1INCH, etc.
  if (s.startsWith('1000')) {
    const base = s.slice(4);
    if (CLUSTER_MAP[base]) return CLUSTER_MAP[base];
  }
  for (const key of Object.keys(CLUSTER_MAP)) {
    if (s.startsWith(key)) return CLUSTER_MAP[key];
  }
  return `OTHER:${s.slice(0, 3) || 'UNK'}`;
}

/**
 * R9 — block a new entry when its cluster already holds `maxPerCluster`
 * open positions. `openRows` may be the book or a paper summary; rows are
 * counted only when OPEN (status/open flag) and not explicitly untraded.
 */
export function evaluateClusterGuard({
  openRows = [], candidate = {}, maxPerCluster = 2, mode = 'shadow',
  clusterOf = correlationClusterOf, sameMarketOnly = true,
} = {}) {
  const m = normalizeGuardMode(mode);
  const sym = normalizeClusterSymbol(candidate.symbol);
  const market = String(candidate.execMarket || candidate.market || '').toUpperCase();
  const cluster = clusterOf(candidate.symbol);
  if (!sym) {
    return { filter: 'clusterGuard', mode: m, active: m !== 'off', cluster, count: 0, maxPerCluster, wouldBlock: false, blocked: false, shadow: m === 'shadow', reason: null, openSymbols: [] };
  }
  const sameCluster = (Array.isArray(openRows) ? openRows : []).filter((r) => {
    if (!r || r.traded === false) return false;
    const st = String(r.status || (r.open === true ? 'OPEN' : '')).toUpperCase();
    if (st && st !== 'OPEN') return false;
    if (!st && r.open !== true) return false;
    const rMkt = String(r.execMarket || r.market || '').toUpperCase();
    if (sameMarketOnly && market && rMkt && rMkt !== market) return false;
    return clusterOf(r.symbol) === cluster;
  });
  const count = sameCluster.length;
  const wouldBlock = count >= Math.max(1, Number(maxPerCluster) || 1);
  return {
    filter: 'clusterGuard', mode: m, active: m !== 'off', cluster, count,
    maxPerCluster: Math.max(1, Number(maxPerCluster) || 1),
    firstCount: sameCluster.length + 1,
    wouldBlock, blocked: m === 'enforce' && wouldBlock, shadow: m === 'shadow',
    openSymbols: sameCluster.map(r => r.symbol).filter(Boolean).slice(0, 8),
    reason: wouldBlock
      ? `${cluster} cluster already has ${count}/${maxPerCluster} open (${sameCluster.map(r => r.symbol).filter(Boolean).slice(0, 4).join(', ') || '—'})`
      : null,
  };
}

// ------------------------------------------------------------
// R5 — regime filter
// ------------------------------------------------------------
export const REGIMES = Object.freeze(['TREND_UP', 'TREND_DOWN', 'CHOP', 'HIGH_VOL', 'SQUEEZE', 'TRANSITION', 'UNKNOWN']);

export function regimeOf(row = {}) {
  const explicit = String(row.regime?.label ?? row.regime ?? row.context?.regime ?? '').trim().toUpperCase();
  const aliases = {
    BULL: 'TREND_UP', BULLISH: 'TREND_UP', UPTREND: 'TREND_UP', TREND_UP: 'TREND_UP',
    BEAR: 'TREND_DOWN', BEARISH: 'TREND_DOWN', DOWNTREND: 'TREND_DOWN', TREND_DOWN: 'TREND_DOWN',
    RANGE: 'CHOP', RANGING: 'CHOP', SIDEWAYS: 'CHOP', CHOP: 'CHOP', CHOPPY: 'CHOP',
    VOLATILE: 'HIGH_VOL', HIGH_VOL: 'HIGH_VOL', HIGHVOL: 'HIGH_VOL', EXPANSION: 'HIGH_VOL',
    SQUEEZE: 'SQUEEZE', COMPRESSION: 'SQUEEZE', COILED: 'SQUEEZE',
    TRANSITION: 'TRANSITION', MIXED: 'TRANSITION', UNSTABLE: 'TRANSITION',
  };
  if (aliases[explicit]) return aliases[explicit];
  // v21.30.0 [S5]: pure ADX/ATR/squeeze classifier before the legacy
  // dir/atr fallbacks. It returns UNKNOWN only when there is no evidence.
  const classified = classifyRowRegime(row);
  if (classified !== 'UNKNOWN') return classified;
  const dir = Number(row.context?.dir ?? row.dir ?? row.triggerDir);
  if (Number.isFinite(dir) && dir !== 0) return dir > 0 ? 'TREND_UP' : 'TREND_DOWN';
  const atrPct = Number(row.context?.atrPct ?? row.atrPct);
  if (Number.isFinite(atrPct) && atrPct >= 2.5) return 'HIGH_VOL';
  return 'UNKNOWN';
}

export function evaluateRegimeFilter({
  row = {}, side = null, mode = 'shadow', blockChop = true, blockHighVol = false,
} = {}) {
  const m = normalizeGuardMode(mode);
  const regime = regimeOf(row);
  const s = normalizeSide(side ?? row.side);
  const reasons = [];
  if (s === 'LONG' && regime === 'TREND_DOWN') reasons.push(`LONG against ${regime}`);
  if (s === 'SHORT' && regime === 'TREND_UP') reasons.push(`SHORT against ${regime}`);
  if (regime === 'CHOP' && blockChop) reasons.push('CHOP regime — no directional follow-through');
  if (regime === 'HIGH_VOL' && blockHighVol) reasons.push('HIGH_VOL regime — entry veto enabled');
  const wouldBlock = reasons.length > 0;
  return {
    filter: 'regimeFilter', mode: m, active: m !== 'off', regime, side: s,
    wouldBlock, blocked: m === 'enforce' && wouldBlock, shadow: m === 'shadow',
    reason: wouldBlock ? reasons[0] : null, reasons,
  };
}

// ------------------------------------------------------------
// R6 — perp derivatives veto
// ------------------------------------------------------------
export function evaluatePerpVeto({
  side = null, market = 'FUTURES', fundingBps8h = null, longShortRatio = null,
  basisPct = null, mode = 'shadow', fundingVetoBps = 30, ratioVeto = 3, basisVetoPct = 1,
} = {}) {
  const m = normalizeGuardMode(mode);
  const s = normalizeSide(side);
  const mkt = String(market || '').toUpperCase();
  const applicable = mkt === 'FUTURES' || mkt === 'CRYPTO' || mkt === 'PERP' || mkt === 'PERPS';
  const reasons = [];
  const num = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
  const funding = num(fundingBps8h);
  const ratio = num(longShortRatio);
  const basis = num(basisPct);
  if (applicable && s) {
    if (funding != null) {
      if (s === 'LONG' && funding >= fundingVetoBps) reasons.push(`funding +${funding}bps ≥ ${fundingVetoBps}bps — longs overcrowded`);
      if (s === 'SHORT' && funding <= -fundingVetoBps) reasons.push(`funding ${funding}bps ≤ -${fundingVetoBps}bps — shorts overcrowded`);
    }
    if (ratio != null && ratio > 0) {
      if (s === 'LONG' && ratio >= ratioVeto) reasons.push(`long/short ${ratio} ≥ ${ratioVeto} — crowded long`);
      if (s === 'SHORT' && ratio <= 1 / ratioVeto) reasons.push(`long/short ${ratio} ≤ ${(1 / ratioVeto).toFixed(3)} — crowded short`);
    }
    if (basis != null) {
      if (s === 'LONG' && basis >= basisVetoPct) reasons.push(`basis +${basis}% ≥ ${basisVetoPct}% — perp premium`);
      if (s === 'SHORT' && basis <= -basisVetoPct) reasons.push(`basis ${basis}% ≤ -${basisVetoPct}% — perp discount`);
    }
  }
  const wouldBlock = reasons.length > 0;
  return {
    filter: 'perpVeto', mode: m, active: m !== 'off', applicable, side: s,
    fundingBps8h: funding, longShortRatio: ratio, basisPct: basis,
    wouldBlock, blocked: m === 'enforce' && wouldBlock, shadow: m === 'shadow',
    reason: wouldBlock ? reasons[0] : null, reasons,
  };
}

// ------------------------------------------------------------
// R4 — event + session filter
// ------------------------------------------------------------
const IST_OFFSET_MIN = 330;
const MINUTE_MS = 60_000;

function minutesOfDayUtc(now) {
  const d = new Date(now);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** Session micro-windows where impulse/liquidity is abnormal. */
export function sessionWindowsFor(desk, now = Date.now(), { usOpenBlackout = false } = {}) {
  const d = String(desk || '').toUpperCase();
  if (d === 'INDIA') {
    const ist = (minutesOfDayUtc(now) + IST_OFFSET_MIN) % (24 * 60);
    return [
      { key: 'NSE_OPEN', label: 'NSE open 09:15–09:30 IST', from: 9 * 60 + 15, to: 9 * 60 + 30, minutes: ist },
      { key: 'NSE_CLOSE', label: 'NSE close 15:15–15:30 IST', from: 15 * 60 + 15, to: 15 * 60 + 30, minutes: ist },
    ];
  }
  if (d === 'CRYPTO' || d === 'FUTURES' || !d) {
    const utc = minutesOfDayUtc(now);
    const out = [0, 8, 16].map(h => ({
      key: `FUNDING_${h}`, label: `${String(h).padStart(2, '0')}:00 UTC funding ±5m`,
      from: h * 60 - 5, to: h * 60 + 5, minutes: utc,
    }));
    // v21.58 [US-OPEN WHIPSAW GUARD]: opt-in window (13:30–15:00 UTC = 19:00–20:30 IST).
    // Ledger measured 16:00–20:59 IST as -6.57 USDT across 19 trades (NY equity open chop).
    if (usOpenBlackout) {
      out.push({
        key: 'US_OPEN_WHIPSAW',
        label: 'US open 19:00–20:30 IST (13:30–15:00 UTC)',
        from: 13 * 60 + 30,
        to: 15 * 60,
        minutes: utc,
      });
    }
    return out;
  }
  return [];
}

export function evaluateEventSessionFilter({
  now = Date.now(), desk = 'CRYPTO', mode = 'shadow',
  eventCheck = null, sessions = true, usOpenBlackout = false,
} = {}) {
  const m = normalizeGuardMode(mode);
  const reasons = [];
  let event = null;
  if (eventCheck && String(eventCheck.action || '').toLowerCase() === 'blackout') {
    event = eventCheck.event || null;
    reasons.push(eventCheck.reason || 'event blackout');
  } else if (eventCheck?.event) {
    event = eventCheck.event;
  }
  const windows = sessions ? sessionWindowsFor(desk, now, { usOpenBlackout }) : [];
  const hit = windows.find(w => w.minutes >= w.from && w.minutes < w.to);
  if (hit) reasons.push(`${hit.label} — session micro-window`);
  const wouldBlock = reasons.length > 0;
  return {
    filter: 'eventSessionFilter', mode: m, active: m !== 'off',
    desk: String(desk || '').toUpperCase(), event, session: hit ? hit.key : null,
    haircutMultiplier: eventCheck?.action === 'haircut' ? Number(eventCheck.multiplier) || null : null,
    wouldBlock, blocked: m === 'enforce' && wouldBlock, shadow: m === 'shadow',
    reason: wouldBlock ? reasons[0] : null, reasons,
  };
}

// ------------------------------------------------------------
// R7 — score calibration from settled rows
// ------------------------------------------------------------
export const DEFAULT_CALIBRATION_EDGES = Object.freeze([75, 80, 85, 90, 95, 101]);

export function buildScoreCalibration(rows = [], {
  minN = 30, edges = DEFAULT_CALIBRATION_EDGES, source = 'auto',
} = {}) {
  const cleanEdges = (Array.isArray(edges) ? edges : DEFAULT_CALIBRATION_EDGES)
    .map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const useEdges = cleanEdges.length >= 2 ? cleanEdges : [...DEFAULT_CALIBRATION_EDGES];
  const buckets = [];
  for (let i = 0; i < useEdges.length - 1; i += 1) {
    buckets.push({
      lo: useEdges[i], hi: useEdges[i + 1],
      label: `${useEdges[i]}–${useEdges[i + 1] - 1}`,
      n: 0, wins: 0, losses: 0, pnlSum: 0, pnlN: 0, rSum: 0, rN: 0,
    });
  }
  let settled = 0;
  let wins = 0;
  const sources = { book: 0, ledger: 0 };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const st = String(r.status || '').toUpperCase();
    // Two settled-row shapes are accepted:
    //   • CLOSED paper book rows — pnl (and optional win/risk) based.
    //   • resolved MTF scan-ledger rows (resolved:true) — outcomeR based.
    // An unresolved / OPEN row is never counted (no look-ahead).
    const hasOutcomeR = r.outcomeR != null && r.outcomeR !== ''
      && Number.isFinite(Number(r.outcomeR));
    const ledgerSettled = r.resolved === true && hasOutcomeR && st !== 'OPEN';
    const bookSettled = st === 'CLOSED';
    if (!ledgerSettled && !bookSettled) continue;
    const score = Number(r.score ?? r.superScore ?? r.aiScore);
    if (!(score >= 0 && score <= 100)) continue;
    const pnl = Number(r.pnl);
    const hasPnl = r.pnl != null && r.pnl !== '' && Number.isFinite(pnl);
    const explicitWin = typeof r.win === 'boolean' ? r.win : null;
    const outcomeR = ledgerSettled ? Number(r.outcomeR) : null;
    if (!hasPnl && explicitWin == null && outcomeR == null) continue;
    const win = explicitWin != null ? explicitWin
      : outcomeR != null ? outcomeR > 0
        : pnl > 0;
    // Only rows inside a configured score bucket are calibration evidence
    // (sub-floor scan rows like 20–60 are not tradeable MTF entries and must
    // not inflate `settled` / `overall` win-rate).
    const b = buckets.find(x => score >= x.lo && score < x.hi);
    if (!b) continue;
    settled += 1;
    if (win) wins += 1;
    if (bookSettled) sources.book += 1; else sources.ledger += 1;
    b.n += 1;
    if (win) b.wins += 1; else b.losses += 1;
    if (hasPnl) { b.pnlSum += pnl; b.pnlN += 1; }
    if (outcomeR != null) {
      // Ledger rows already carry the settled R-multiple — use it directly.
      b.rSum += outcomeR;
      b.rN += 1;
    } else {
      const risk = Number(r.riskINR ?? r.riskAmount ?? r.risk);
      if (hasPnl && Number.isFinite(risk) && risk > 0) { b.rSum += pnl / risk; b.rN += 1; }
    }
  }
  const min = Math.max(1, Number(minN) || 30);
  const finalized = buckets.map(b => ({
    ...b,
    winRate: b.n > 0 ? Math.round((b.wins / b.n) * 1000) / 10 : null,
    avgPnl: b.pnlN > 0 ? Math.round((b.pnlSum / b.pnlN) * 100) / 100 : null,
    expectancyR: b.rN > 0 ? Math.round((b.rSum / b.rN) * 100) / 100 : null,
    sufficient: b.n >= min,
  }));
  // v21.54.2 [CALIBRATION VALIDATION]: a score curve is only trustworthy when
  // higher score buckets do not realise a LOWER win-rate (monotonic) and at
  // least one bucket has enough settled n. Raw non-monotonic data must stay
  // informational (gate refuses to enforce it) instead of blocking entries.
  const evaluated = finalized.filter(b => b.n > 0 && b.winRate != null);
  const sufficientBuckets = evaluated.filter(b => b.sufficient);
  const violations = [];
  for (let i = 1; i < evaluated.length; i += 1) {
    const prev = evaluated[i - 1];
    const cur = evaluated[i];
    if (cur.winRate < prev.winRate) {
      violations.push({
        from: prev.label, fromWinRate: prev.winRate,
        to: cur.label, toWinRate: cur.winRate,
        dropPts: Math.round((prev.winRate - cur.winRate) * 10) / 10,
      });
    }
  }
  const monotonic = violations.length === 0;
  const sufficient = sufficientBuckets.length > 0;
  const validation = {
    source: String(source || 'auto'),
    sources,
    evaluatedBuckets: evaluated.length,
    sufficientBuckets: sufficientBuckets.length,
    monotonic,
    monotonicEvaluable: evaluated.length >= 2,
    violations,
    ready: Boolean(monotonic && sufficient),
    reasons: [
      ...(sufficient ? [] : [`no bucket reached n>=${min}`]),
      ...(violations.length > 0
        ? [`win-rate non-monotonic across score buckets (${violations.length} reversal${violations.length === 1 ? '' : 's'})`]
        : []),
    ],
  };
  return {
    ok: true, minN: min, settled,
    overall: {
      n: settled, wins,
      winRate: settled > 0 ? Math.round((wins / settled) * 1000) / 10 : null,
      sufficient: settled >= min,
    },
    buckets: finalized,
    sufficient,
    validation,
  };
}

export function applyScoreCalibration({
  score = null, calibration = null, minN = 30, minWinRate = 55,
} = {}) {
  if (score == null || score === '') {
    return { applied: false, sufficient: false, bucket: null, n: 0, winRate: null, calibratedWinProb: null, wouldBlock: false, reason: 'no-score' };
  }
  const s = Number(score);
  if (!(s >= 0 && s <= 100)) {
    return { applied: false, sufficient: false, bucket: null, n: 0, winRate: null, calibratedWinProb: null, wouldBlock: false, reason: 'no-score' };
  }
  const min = Math.max(1, Number(minN) || 30);
  const buckets = Array.isArray(calibration?.buckets) ? calibration.buckets : [];
  const bucket = buckets.find(b => s >= Number(b.lo) && s < Number(b.hi)) || null;
  const n = Number(bucket?.n) || 0;
  const wr = bucket?.winRate == null ? null : Number(bucket.winRate);
  const sufficient = Boolean(bucket && n >= min && wr != null);
  const wouldBlock = sufficient && wr < Number(minWinRate);
  return {
    applied: sufficient,
    sufficient,
    bucket: bucket ? bucket.label : null,
    n,
    winRate: wr,
    calibratedWinProb: sufficient ? wr : null,
    minN: min,
    minWinRate: Number(minWinRate),
    wouldBlock,
    reason: !bucket ? 'no-bucket'
      : !sufficient ? `insufficient bucket n=${n}/${min}`
        : wouldBlock ? `calibrated win-rate ${wr}% < ${minWinRate}% (n=${n})`
          : null,
  };
}

export function evaluateScoreCalibrationGate({
  row = {}, closedRows = [], mode = 'off', minN = 30, minWinRate = 55,
  calibration = null, requireValidation = true,
} = {}) {
  const m = normalizeGuardMode(mode, 'off');
  const cal = calibration || buildScoreCalibration(closedRows, { minN });
  const score = Number(row.superScore ?? row.score ?? row.aiScore);
  const applied = applyScoreCalibration({ score, calibration: cal, minN, minWinRate });
  const validation = cal?.validation && typeof cal.validation === 'object' ? cal.validation : null;
  const validationFailed = Boolean(requireValidation && validation && validation.ready === false);
  const wouldBlock = Boolean(applied.wouldBlock && !validationFailed);
  return {
    filter: 'scoreCalibration', mode: m, active: m !== 'off', score: Number.isFinite(score) ? score : null,
    ...applied,
    wouldBlock,
    blocked: m === 'enforce' && wouldBlock,
    shadow: m === 'shadow',
    validation: validation ? {
      ready: validation.ready === true,
      monotonic: validation.monotonic === true,
      sufficientBuckets: Number(validation.sufficientBuckets) || 0,
      evaluatedBuckets: Number(validation.evaluatedBuckets) || 0,
      violations: Array.isArray(validation.violations) ? validation.violations : [],
      reasons: Array.isArray(validation.reasons) ? validation.reasons : [],
    } : null,
    note: m === 'off'
      ? 'calibration OFF — raw score decides'
      : validationFailed
        ? `calibration NOT VALIDATED — raw score decides (${(validation.reasons || []).join('; ') || 'failed validation'})`
        : (applied.sufficient ? 'calibrated bucket available' : 'insufficient per-bucket n — raw score decides'),
  };
}

// ------------------------------------------------------------
// R3 — reversal guard v2 (exit side)
// ------------------------------------------------------------
function candleDirectionClass(closedCandles, isLong) {
  if (!Array.isArray(closedCandles) || closedCandles.length < 2) return null;
  const bars = closedCandles.filter(c => Number(c?.close) > 0);
  if (bars.length < 2) return null;
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const o = Number(last.open);
  const c = Number(last.close);
  const pc = Number(prev.close);
  if (!(Number.isFinite(o) && Number.isFinite(c) && Number.isFinite(pc))) return null;
  const against = isLong ? (c < o && c < pc) : (c > o && c > pc);
  return {
    key: 'closed-bar-against',
    detail: `${isLong ? 'bearish' : 'bullish'} closed bar ${c} ${isLong ? '<' : '>'} ${isLong ? 'open' : 'open'} + prev close`,
    against,
  };
}

function structureBreakClass(closedCandles, ltp, isLong) {
  if (!Array.isArray(closedCandles) || closedCandles.length < 5 || !(ltp > 0)) return null;
  const bars = closedCandles.filter(c => Number(c?.high) > 0 && Number(c?.low) > 0).slice(-10);
  if (bars.length < 5) return null;
  const low = Math.min(...bars.map(c => Number(c.low)));
  const high = Math.max(...bars.map(c => Number(c.high)));
  const against = isLong ? ltp < low : ltp > high;
  return {
    key: 'structure-break',
    detail: isLong ? `price ${ltp} < ${bars.length}-bar swing low ${low}` : `price ${ltp} > ${bars.length}-bar swing high ${high}`,
    against,
  };
}

/**
 * R3 — tiered reversal detection. A class only counts when its evidence is
 * present (no fabricated classes from missing feeds):
 *   1. board flipped opposite + fired/score>=65
 *   2. last CLOSED bar closed against the position
 *   3. price broke the recent swing (10 closed bars)
 *   4. exhaustion hint + deep giveback (>= 0.5R from peak)
 * Tier: 1 → tighten, 2 → reduce request, 3+ → exit.
 *
 * LIVE enforce is gated: without `liveEnabled` the guard stays shadow (the
 * existing fee-safe reversal exit keeps running). Paper can enforce after
 * an explicit operator flip.
 */
export function evaluateReversalGuardV2({
  side = null, entry = 0, stopLoss = 0, ltp = 0, peakPrice = 0, risk = 0,
  tp1Hit = false, tp2Hit = false, boardFlipped = false, reversalRiskHint = false,
  closedCandles = null, mode = 'shadow', executionMode = 'PAPER', liveEnabled = false,
  feeCovered = true, givebackR = 0.5, lockR = 0.75, reducePct = 50,
} = {}) {
  const m = normalizeGuardMode(mode);
  const s = normalizeSide(side);
  const isLong = s === 'LONG';
  const riskV = Math.max(1e-8, Number(risk) || Math.abs(Number(entry) - Number(stopLoss)) || 0);
  const peak = Number(peakPrice) > 0 ? Number(peakPrice) : Number(entry) || 0;
  const price = Number(ltp) > 0 ? Number(ltp) : peak;
  const peakR = riskV > 0 ? (isLong ? peak - Number(entry) : Number(entry) - peak) / riskV : 0;
  const giveback = riskV > 0 ? (isLong ? peak - price : price - peak) / riskV : 0;
  const classes = [];
  if (s) {
    if (boardFlipped) classes.push({ key: 'board-flip', detail: 'board flipped opposite side and fired' });
    const bar = candleDirectionClass(closedCandles, isLong);
    if (bar?.against) classes.push(bar);
    const structure = structureBreakClass(closedCandles, price, isLong);
    if (structure?.against) classes.push(structure);
    if (reversalRiskHint && peakR >= 0.75 && giveback >= givebackR) {
      classes.push({ key: 'exhaustion-giveback', detail: `exhaustion hint + ${giveback.toFixed(2)}R giveback from peak` });
    }
  }
  const classCount = classes.length;
  const tier = classCount >= 3 ? 3 : classCount === 2 ? 2 : classCount === 1 ? 1 : 0;
  const tierLabel = ['NONE', 'TIGHTEN', 'REDUCE', 'CLOSE'][tier];
  const liveGated = m === 'enforce' && String(executionMode).toUpperCase() === 'LIVE' && liveEnabled !== true;
  const applied = m === 'enforce' && tier > 0 && !liveGated;
  const floor = Number(stopLoss) > 0 ? Number(stopLoss) : 0;
  const entryNum = Number(entry) > 0 ? Number(entry) : 0;
  const rawLockPrice = peakR >= 0.15
    ? (isLong ? peak - lockR * riskV : peak + lockR * riskV)
    : 0;
  // v21.58 [NO PREMATURE LOSS-SIDE RV2 TIGHTEN]: On a single-class reversal
  // (tier 1 — e.g. one closed candle against the trade, as seen on MEME #164:
  // entry 0.000409, peak 0.000411 = 0.50R, SL tightened to 0.000408 after 31s),
  // `peak - 0.75R` falls STRICTLY BELOW entry whenever 0.15 <= peakR < 0.75,
  // strangling the trade into a guaranteed loss + fees. Only tighten on tier 1
  // when the locked stop is at or better than entry (breakeven/profit side);
  // tier >= 2 (multi-class reversal) keeps defensive loss-side tightening.
  const lockNotBelowEntry = !(entryNum > 0) || (isLong ? rawLockPrice >= entryNum : rawLockPrice <= entryNum);
  const lockPrice = rawLockPrice > 0 && (tier >= 2 || lockNotBelowEntry) ? rawLockPrice : 0;
  const proposed = lockPrice > 0
    ? (isLong ? Math.max(floor || lockPrice, lockPrice) : Math.min(floor || lockPrice, lockPrice))
    : floor;
  const tightenSl = proposed > 0 ? +proposed.toFixed(6) : null;
  const tighterThanFloor = proposed > 0 && (!(floor > 0) || (isLong ? proposed > floor + 1e-9 : proposed < floor - 1e-9));
  const wouldExit = tier >= 3;
  const shouldExit = applied && wouldExit && (!(String(executionMode).toUpperCase() === 'LIVE') || feeCovered);
  return {
    filter: 'reversalGuardV2', mode: m, active: m !== 'off', side: s,
    tp1Hit: tp1Hit === true, tp2Hit: tp2Hit === true,
    classCount, classes, tier, tierLabel,
    peakR: +peakR.toFixed(2), givebackR: +giveback.toFixed(2),
    wouldTighten: tier >= 1 && tighterThanFloor, wouldReduce: tier >= 2, wouldExit,
    shouldTighten: applied && tier >= 1 && tighterThanFloor,
    shouldReduce: applied && tier >= 2,
    reducePct: applied && tier >= 2 ? reducePct : 0,
    shouldExit,
    tightenSl,
    liveGated,
    applied,
    shadow: m === 'shadow',
    reason: classCount === 0 ? null : classes.map(c => c.key).join(' + '),
    note: m === 'off'
      ? 'RV2 OFF — legacy reversal logic decides'
      : liveGated
        ? 'RV2 ENFORCE requested but LIVE gate is closed (liveEnabled=false) — shadow only'
        : m === 'shadow'
          ? 'RV2 SHADOW — telemetry only; legacy reversal logic decides'
          : `RV2 ENFORCE — tier ${tier} (${tierLabel})`,
  };
}

// ------------------------------------------------------------
// v21.46.x — ADVERSE-PROTECTIVE EXIT (fills the "never went green +
// now reversing" gap the no-loss pre-TP1 trail cannot cover).
//
// The pre-TP1 no-loss trail is by design a NO-LOSS tool: it only locks the
// stop to fee-breakeven AFTER a trade has gone green enough to cover fees
// (reason "fee_not_covered" = it correctly did nothing). A trade that peaked
// ~flat (peakR < 1.0) and has since turned ADVERSE has no profit to lock —
// the far initial stop (≈ −1R) is the only protection, so the position bleeds
// to full risk on a clean reversal. This guard closes it EARLY, at a bounded
// loss, but ONLY when a real contra-signal is present (R3 reversalGuardV2
// tier ≥ 1: board-flip / structure-break / closed-bar against). A routine
// pullback with no contra-class never fires — it lets the trade breathe.
//
// Pure + deterministic (no IO). `mode` shadow = observe `wouldExit` only;
// enforce = `shouldExit`. The caller (mtfAutoLink sweep) owns the live-close
// verdict check, the 90s grace, and any reverse entry — this guard only says
// "cut it now, at a bounded loss, because it's confirmed turning the other
// way and there's no profit left to protect."
// ------------------------------------------------------------
// APX VELOCITY GEAR (v21.56+): the 12s rolling tick window from
// autoTradeSuperAgent (_velocity) already proves a fast adverse move
// (hard ≥0.35% or ≥0.18% + 4 consecutive adverse ticks). When that velocity
// confirmation is present AND the trade is already in the red, APX no
// longer waits for the board/RV2 contra-signal to catch up — the cut
// threshold relaxes one gear (default −0.25R → −0.18R), still inside the
// same never-loosen contract (peakR < 1.0, floor −1R, no TP2). Only ever
// cuts earlier, and only when velocityAdverse is a real boolean (the
// non-super-agent callers pass nothing → legacy behaviour, untouched).
export function evaluateAdverseProtectiveExit({
  mode = 'shadow', side = null,
  currentR = 0, peakR = 0,
  contraTier = 0,           // reversalGuardV2 tier (0 none / 1 tighten / 2 reduce / 3+ close)
  contraReason = null,     // reversalGuardV2 reason string (evidence)
  boardFlipped = false,
  tp2Hit = false,
  adverseThresholdR = -0.35, // cut only once clearly in the red (below the "AGAINST" band)
  neverGreenThresholdR = null, // optional early bounded cut when peakR<=0.12 && boardFlipped===true (e.g. -0.20R)
  adverseFloorR = -1.0,      // never cut beyond full risk — the exchange stop is the backstop
  peakRMax = 1.0,            // only the no-real-peak band (winners are owned by the no-loss trail)
  velocityAdverse = false,  // 12s-window adverse velocity confirmed (super-agent only)
  velocityThresholdR = -0.18, // gear-1 early cut line when velocity is confirmed
  pullbackPhase = null,    // v21.56+ phase machine: PULLBACK/RETEST = hold, CONFIRMED = cut
} = {}) {
  const m = normalizeGuardMode(mode);
  const cur = Number(currentR);
  const peak = Number(peakR);
  const tier = Number(contraTier) || 0;
  const baseThresholdR = Number.isFinite(Number(adverseThresholdR)) ? Number(adverseThresholdR) : -0.35;
  // Velocity gear: a valid (negative, strictly earlier-than-base) line that
  // only activates when the caller has actually confirmed adverse velocity.
  const velThresholdR = Number.isFinite(Number(velocityThresholdR)) ? Number(velocityThresholdR) : -0.18;
  const velGear = velocityAdverse === true && velThresholdR < 0 && velThresholdR > baseThresholdR;
  // PULLBACK-PHASE HOLD: in PULLBACK/RETEST the last closed bars show a
  // normal retest (inside swing, above entry) — a cut here is exactly the
  // premature exit that gave back winners (LTC 0.89 -> -0.82R). APX stays
  // vetoed until the phase becomes CONFIRMED (swing break / through entry)
  // or no phase evidence exists (legacy behavior). EXPANSION/FLAT also
  // allow the cut (no evidence of a healthy retest).
  const phaseHold = ['PULLBACK', 'RETEST'].includes(String(pullbackPhase || '').toUpperCase());
  const contraSignal = (tier >= 1 || boardFlipped === true || velGear) && !phaseHold;
  const effectiveThresholdR = (
    neverGreenThresholdR != null
    && Number.isFinite(Number(neverGreenThresholdR))
    && Number.isFinite(peak) && peak <= 0.12
    && boardFlipped === true
  )
    ? Math.max(adverseThresholdR, Number(neverGreenThresholdR))
    : (velGear ? Math.max(adverseThresholdR, velThresholdR) : adverseThresholdR);

  const base = {
    filter: 'adverseProtectiveExit', mode: m, active: m !== 'off',
    side: normalizeSide(side) || side || null,
    currentR: +cur.toFixed(2), peakR: +peak.toFixed(2),
    contraTier: tier, contraSignal, contraReason: contraReason || null,
    boardFlipped: boardFlipped === true,
    adverseThresholdR: effectiveThresholdR, adverseFloorR, peakRMax,
    velocityAdverse: velocityAdverse === true, velocityGear: velGear, velocityThresholdR: velGear ? velThresholdR : null,
    pullbackPhase: String(pullbackPhase || '').toUpperCase() || null, phaseHold,
  };
  if (m === 'off') return { ...base, wouldExit: false, shouldExit: false, reason: 'off' };

  // The exact gap: red (below entry) + no meaningful peak (peakR < 1.0 → the
  // no-loss trail can't help) + a CONFIRMED contra-signal + not past the loss
  // floor (the exchange stop is still the backstop; we only ever cut earlier).
  const isAdverse = Number.isFinite(cur) && cur <= effectiveThresholdR;
  const noRealPeak = Number.isFinite(peak) && peak < peakRMax;
  const withinFloor = !Number.isFinite(cur) || cur >= adverseFloorR;
  // Reject missing evidence and misconfigured positive cut thresholds.
  const validRisk = currentR != null && peakR != null && Number.isFinite(peak) &&
    Number.isFinite(Number(effectiveThresholdR)) && effectiveThresholdR < 0 &&
    Number.isFinite(Number(adverseFloorR)) && adverseFloorR <= effectiveThresholdR;
  const eligible = validRisk && contraSignal && isAdverse && noRealPeak && withinFloor && tp2Hit !== true;

  const wouldExit = Boolean(eligible);
  const shouldExit = m === 'enforce' && eligible;
  const reason = eligible
    ? (velGear && tier < 1 && !boardFlipped
      ? 'velocity gear + adverse'
      : `adverse + confirmed contra (${tier >= 1 ? `RV2 tier ${tier}` : 'board-flip'})`)
    : null;
  return {
    ...base,
    wouldExit, shouldExit,
    reason,
    note: m === 'shadow'
      ? (eligible ? `APX SHADOW — would cut at ${cur.toFixed(2)}R (${reason}); flip to enforce to act` : 'APX SHADOW — not eligible')
      : m === 'enforce'
        ? (eligible ? `APX ENFORCE — cutting at ${cur.toFixed(2)}R (${reason})` : 'APX ENFORCE — not eligible')
        : 'APX OFF',
  };
}

// ------------------------------------------------------------
// v21.46.x — FAST-EXIT TRIPWIRE (close the 3s-vs-30s desync).
//
// The 3s SL-trail loop already computes a fresh-LTP deep monitor per open
// trade, but the EXIT *decisions* that need the board (reversal profit-book,
// Adverse Protective Exit, flip-reverse) only ACT on the 30s board-recheck
// lane. So a fast reversal can move the price far worse in the 30s before
// anything cuts it. This detector answers one question, on the fresh LTP:
//
//   "Would an APPROVED exit condition be true RIGHT NOW?"
//
// It reuses the EXACT conditions the slower lane already approves (reversal-
// guard close / reversal profit-book / APX) — it does NOT introduce new risk
// logic, it just DETECTS the same event earlier so the caller can kick the
// existing tested close lane early. Bounded + monotonic: it only ever says
// "cut now"; it can never loosen any gate, and the actual close still runs
// through the normal close path (live-close verdict-check + dedup + reverse-
// entry), which re-checks everything on a fresh board.
// ------------------------------------------------------------
export function evaluateFastExitTripwire({
  mode = 'shadow', executionMode = 'PAPER',
  // from the fresh-LTP deep monitor (per open trade):
  shouldReversalGuardClose = false,   // RV2 tier≥3 exit approved
  reversalDetected = false,           // board-flip / structure / closed-bar against
  shouldBookProfitNow = false,        // deep-monitor booked-profit close
  reversalGuardTier = 0,
  reversalGuardReason: _reversalGuardReason = null,
  currentR = 0, peakR = 0,
  // the APX evaluation for this trade (already computed, shadow-or-enforce):
  apxWouldExit = false, apxMode = 'shadow',
} = {}) {
  const m = normalizeGuardMode(mode);
  // Only an exit that the 30s lane would itself approve qualifies — this is a
  // "detect earlier" tripwire, not a new decision. A plain SL-hit is already
  // fast (native exchange stop, synced ~4.5s), so it's deliberately NOT here.
  const conditions = [];
  if (shouldReversalGuardClose === true) conditions.push('reversal-guard-close');
  if (reversalDetected === true && shouldBookProfitNow === true) conditions.push('reversal-profit-book');
  if (apxWouldExit === true && apxMode === 'enforce') conditions.push('adverse-protective-exit');
  const wouldExit = conditions.length > 0;
  const reason = wouldExit ? conditions.join(' + ') : null;
  return {
    filter: 'fastExitTripwire', mode: m, active: m !== 'off',
    executionMode: String(executionMode || '').toUpperCase(),
    currentR: +Number(currentR).toFixed(2), peakR: +Number(peakR).toFixed(2),
    reversalGuardTier: Number(reversalGuardTier) || 0,
    conditions,
    wouldExit,
    // enforce: caller should kick the fast close lane now. shadow: observe only.
    shouldTrip: m === 'enforce' && wouldExit,
    reason,
    note: m === 'shadow'
      ? (wouldExit ? `FAST-EXIT SHADOW — ${reason} would fire now; flip fastExitLane to enforce to cut in ~3s` : 'FAST-EXIT SHADOW — no approved exit pending')
      : m === 'enforce'
        ? (wouldExit ? `FAST-EXIT ENFORCE — tripping fast close (${reason})` : 'FAST-EXIT ENFORCE — idle')
        : 'FAST-EXIT OFF',
  };
}

// ------------------------------------------------------------
// v21.46.x — PULLBACK vs REVERSAL DISCRIMINATOR ("advance-level" super-
// intelligence for the exit/flip path).
//
// ROOT CAUSE this cures: the "confirmed flip" (revByRow) used to count ANY
// opposing triggerFired as a pakka reversal. A normal PULLBACK makes the
// trigger TF flick against for a few ticks (a sub-65 / NEUTRAL score read),
// and the engine then flip-reverses + minimal-loss-exits the still-valid trade
// — price resumes the original direction, so the operator loses again on
// every dip. The trade journal shows it: repeated UC_FLIP_MINIMAL_LOSS_EXIT /
// ADVERSE_PROTECTIVE_LOSS_EXIT at peakR 0–0.06 (never green), then resumption.
//
// A REVERSAL is only CONFIRMED when at least one INDEPENDENT higher-structure
// agrees with the opposing flicker:
//   1. htfAgainst       — the 1d+4h HTF bias ITSELF is now against the open
//                         side (the highest-confidence "the trend turned").
//   2. pakkaOppScore    — the fused board row is a pakka opposing read
//                         (superScore >= 65 AND side opposite the open trade).
//   3. dualTfAgainst    — BOTH the context TF and the trigger TF point against
//                         (two-timeframe structural agreement, independent of
//                         the fused score).
// Otherwise it is a PULLBACK: hold the trade and let the SL trail manage it —
// never flip-reverse, never adverse-cut. Pure + deterministic (no IO).
// ------------------------------------------------------------
function _signInt(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}
/** BULLISH/BEARISH/NEUTRAL → +1/−1/0 (the row's htfBias is a label). */
function _dirOfHtfBias(bias) {
  const b = String(bias || '').toUpperCase();
  return b === 'BULLISH' ? 1 : b === 'BEARISH' ? -1 : b === 'NEUTRAL' ? 0 : 0;
}
export function classifyPullbackVsReversal({
  side = null,              // the OPEN trade side (LONG/SHORT)
  boardRow = null,          // the dual-board row (effRow)
  // optional overrides (tests / callers that read the fields themselves):
  htfBias = undefined,
  contextDir = undefined,
  triggerDir = undefined,
  oppSide = null,
  oppScore = undefined,
  minPakkaScore = 65,
} = {}) {
  const s = normalizeSide(side);
  const out = {
    filter: 'pullbackReversal', side: s, confirmed: false, verdict: 'UNKNOWN',
    htfAgainst: false, pakkaOppScore: false, dualTfAgainst: false, trendFollowAgainst: false,
    boardPointsAgainst: false, evidence: [], reason: null,
  };
  if (!s) { out.reason = 'no open side to classify'; return out; }
  const row = boardRow || {};
  const htf = htfBias !== undefined ? htfBias : row.htfBias;
  const ctxDir = contextDir !== undefined ? contextDir : (row.context?.dir ?? row.contextDir);
  const trgDir = triggerDir !== undefined ? triggerDir : row.triggerDir;
  const oSide = oppSide || (s === 'LONG' ? 'SHORT' : 'LONG');
  const oDirNum = oSide === 'LONG' ? 1 : oSide === 'SHORT' ? -1 : 0;
  const score = oppScore !== undefined ? Number(oppScore) : Number(row.superScore) || 0;

  // "against the open side": LONG is against when direction is negative.
  const against = (d) => { const sig = _signInt(d); return sig !== 0 && (s === 'LONG' ? sig < 0 : sig > 0); };

  out.htfAgainst = against(_dirOfHtfBias(htf)) === true;
  out.pakkaOppScore = normalizeSide(row.side) === oSide && score >= minPakkaScore;
  out.dualTfAgainst = against(ctxDir) && against(trgDir); // SUPPORTING only, not a confirmer
  const tfDir = Number(row?.trendFollow?.dir || 0);
  const tfNet = Number(row?.trendFollow?.netScore || 0);
  out.trendFollowAgainst = Boolean(
    oDirNum !== 0
    && row?.trendFollow?.available
    && !row?.trendFollow?.isChop
    && tfDir === oDirNum
    && Math.abs(tfNet) >= 35
    && row?.trendFollow?.levels?.stTrigDir === oDirNum,
  );
  out.boardPointsAgainst =
    normalizeSide(row.side) === oSide || against(ctxDir) || against(trgDir) || out.trendFollowAgainst;

  // CONFIRMED = 1d+4h HTF against, OR fused opposing score >= minPakkaScore, OR
  // real-time 10-indicator + SuperTrend Trend-Follow confirms strong opposing reversal
  // alongside dual-TF / opposing board side (prevents holding a losing wrong-way trade
  // solely because counter-HTF capped superScore at 58).
  const confirmed = out.boardPointsAgainst && (
    out.htfAgainst
    || out.pakkaOppScore
    || (out.dualTfAgainst && out.trendFollowAgainst)
    || (normalizeSide(row.side) === oSide && out.trendFollowAgainst)
  );
  out.confirmed = confirmed;
  if (!out.boardPointsAgainst) {
    out.verdict = 'NO_OPPOSE';
    out.reason = 'board does not point against the open side — nothing to act on';
  } else if (confirmed) {
    out.verdict = 'CONFIRMED_REVERSAL';
    out.evidence = [
      out.htfAgainst ? 'htf-against(1d+4h)' : null,
      out.pakkaOppScore ? `pakka-opp-score-${Math.round(score)}` : null,
      out.trendFollowAgainst ? `trend-follow(${tfNet >= 0 ? `+${tfNet}` : tfNet})` : null,
      out.dualTfAgainst ? 'dual-tf-against(supporting)' : null,
    ].filter(Boolean);
    out.reason = `confirmed reversal of ${s} (${out.evidence.join(' + ')})`;
  } else {
    out.verdict = 'PULLBACK';
    out.reason = `opposing flick only — HTF still aligned + no pakka score (score ${Math.round(score)} < ${minPakkaScore}${out.dualTfAgainst ? ', dual-TF supporting' : ''}) — HOLD ${s}, SL trail manages it`;
  }
  return out;
}

// ------------------------------------------------------------
// v21.56+ [PULLBACK-PHASE STATE MACHINE] — dynamic trail intelligence.
//
// A pullback is NORMAL in every trend (12/55 paper trades gave back >=0.15R
// from peak and still profited: AAVE 0.77->0.49, LTC 0.61->0.33, NEAR
// 0.75->0.50). A reversal is the SAME shape until a closed bar confirms it.
// This classifier names the phase from the LAST TWO CLOSED BARS + excursion:
//
//   FLAT       no meaningful move yet (peakR < 0.20) — initial SL only.
//   EXPANSION  price making new favourable highs/lows (last closed bar
//              closed favourable vs previous) — trail follows, giveback
//              room stays wide (normal volatility).
//   PULLBACK   giveback >= 0.15R from peak, last closed bar against, but
//              price still INSIDE the last N-bar swing (no structure
//              break) and price still above entry.
//              -> HOLD: do not tighten the trail early; the pullback is
//              the retest, not the exit.
//   RETEST     pullback followed by a favourable closed bar that reclaims
//              >= 50% of the excursion since the peak — the retest holds.
//              -> HOLD, trail resumes ratcheting behind the new peak.
//   CONFIRMED  structure break: price through the recent swing low/high
//              (last N closed bars) OR price through entry. Only here may
//              APX / UC-flip / stall cut.
//
// Pure + deterministic (no IO). Callers persist the evidence; the trail
// uses phase only to WIDEN giveback in PULLBACK/RETEST and to allow the
// exit guards to cut in CONFIRMED. Missing candles -> FLAT (conservative:
// never invent a phase from missing evidence).
// ------------------------------------------------------------
export function classifyPullbackPhase({
  side = null, entry = 0, stopLoss = 0, ltp = 0, peakPrice = 0,
  closedCandles = null, swingLookback = 10,
} = {}) {
  const s = normalizeSide(side);
  const out = {
    filter: 'pullbackPhase', side: s, phase: 'FLAT', givebackR: 0, peakR: 0,
    swingBreak: false, throughEntry: false, lastBarAgainst: false,
    reclaimed: false, evidence: [], reason: 'insufficient data',
  };
  if (!s) return { ...out, reason: 'no side' };
  const isLong = s === 'LONG';
  const riskV = Math.max(1e-8, Math.abs(Number(entry) - Number(stopLoss)) || 0);
  const peak = Number(peakPrice) > 0 ? Number(peakPrice) : Number(entry) || 0;
  const price = Number(ltp) > 0 ? Number(ltp) : peak;
  const peakR = riskV > 0 ? (isLong ? peak - Number(entry) : Number(entry) - peak) / riskV : 0;
  const givebackR = riskV > 0 ? (isLong ? peak - price : price - peak) / riskV : 0;
  out.peakR = +peakR.toFixed(2);
  out.givebackR = +Math.max(0, givebackR).toFixed(2);
  out.throughEntry = isLong ? price < Number(entry) : price > Number(entry);
  if (!Array.isArray(closedCandles)) return { ...out, reason: 'no closed candles — FLAT (conservative)' };
  const bars = closedCandles.filter(c => Number(c?.close) > 0 && Number(c?.high) > 0 && Number(c?.low) > 0);
  if (bars.length < 2) return { ...out, reason: 'fewer than 2 closed bars — FLAT (conservative)' };
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const lastAgainst = isLong ? (Number(last.close) < Number(last.open) && Number(last.close) < Number(prev.close)) : (Number(last.close) > Number(last.open) && Number(last.close) > Number(prev.close));
  const lastFavourable = isLong ? (Number(last.close) > Number(last.open) && Number(last.close) > Number(prev.close)) : (Number(last.close) < Number(last.open) && Number(last.close) < Number(prev.close));
  out.lastBarAgainst = lastAgainst;
  const windowBars = bars.slice(-Math.max(2, swingLookback));
  const swingLow = Math.min(...windowBars.map(c => Number(c.low)));
  const swingHigh = Math.max(...windowBars.map(c => Number(c.high)));
  const swingBreak = isLong ? price < swingLow : price > swingHigh;
  out.swingBreak = swingBreak;
  out.evidence = [
    lastAgainst ? 'last-closed-bar-against' : null,
    lastFavourable ? 'last-closed-bar-favourable' : null,
    swingBreak ? `swing-break (${isLong ? 'below' : 'above'} ${swingLookback}-bar swing)` : null,
    out.throughEntry ? 'through-entry' : null,
  ].filter(Boolean);
  if (swingBreak || out.throughEntry) {
    out.phase = 'CONFIRMED';
    out.reason = `confirmed reversal: ${out.evidence.join(' + ')}`;
    return out;
  }
  // RETEST first: a pullback that just turned — last closed bar is
  // favourable again AND price reclaimed at least half the giveback
  // (giveback <= 50% of peakR). A favourable bar with deep giveback
  // (>= 50% of peak) is not yet a retest — it is still a pullback.
  if (givebackR >= 0.15 && lastFavourable && givebackR <= peakR * 0.5) {
    out.phase = 'RETEST';
    out.reclaimed = true;
    out.evidence.push(`retest-reclaim (giveback ${out.givebackR}R <= 50% of peak ${out.peakR}R)`);
    out.reason = 'pullback followed by favourable reclaim — retest holding';
    return out;
  }
  if (givebackR >= 0.15 && lastAgainst) {
    out.phase = 'PULLBACK';
    out.reason = `pullback: giveback ${out.givebackR}R, closed bar against, but inside swing — hold`;
    return out;
  }
  if (lastFavourable && peakR >= 0.20) {
    out.phase = 'EXPANSION';
    out.reason = 'new favourable closed bar — trend expanding';
    return out;
  }
  out.phase = 'FLAT';
  out.reason = 'no meaningful excursion / no adverse evidence';
  return out;
}

// ------------------------------------------------------------
// R8 — runner after TP2 + stall exit
// ------------------------------------------------------------
export function evaluateRunnerAfterTp2({
  mode = 'off', executionMode = 'PAPER', liveRunner = false, liveTp1Partial = false,
  liveSafeReduce = false, liveOrderIdempotency = false,
  tp2Hit = false, side = null, entry = 0, tp1 = 0, risk = 0, peakPrice = 0, ltp = 0,
  trailR = 0.75, runnerQtyPct = 25, remainingQtyPct = null,
} = {}) {
  const m = normalizeGuardMode(mode, 'off');
  const s = normalizeSide(side);
  const isLong = s === 'LONG';
  const riskV = Math.max(1e-8, Number(risk) || 0);
  const peak = Number(peakPrice) > 0 ? Number(peakPrice) : Number(entry) || 0;
  const price = Number(ltp) > 0 ? Number(ltp) : peak;
  const floor = Number(tp1) > 0 ? Number(tp1) : Number(entry) || 0;
  const rawTrail = peak > 0 && riskV > 0
    ? (isLong ? peak - trailR * riskV : peak + trailR * riskV)
    : 0;
  const trailSl = rawTrail > 0
    ? +(isLong ? Math.max(floor || rawTrail, rawTrail) : Math.min(floor || rawTrail, rawTrail)).toFixed(6)
    : null;
  // LIVE is reported gated until EVERY prerequisite is proven: the operator's
  // liveRunner + liveTp1Partial flags, R0 safe-reduce wiring, and R1 order
  // idempotency. The native exchange TP closes the full position, so a live
  // runner must stay shadow until those `[VERIFY-LIVE]` items are signed off.
  const liveReady = liveRunner === true && liveTp1Partial === true
    && liveSafeReduce === true && liveOrderIdempotency === true;
  const liveGated = String(executionMode).toUpperCase() === 'LIVE' && !liveReady;
  const applied = m === 'enforce' && tp2Hit && Boolean(s) && !liveGated;
  const trailHit = Boolean(applied && trailSl > 0 && (isLong ? price <= trailSl : price >= trailSl));
  const active = Boolean(applied && !trailHit);
  const remPct = Number(remainingQtyPct);
  const remaining = Number.isFinite(remPct) && remPct >= 0 ? Math.round(remPct * 10) / 10 : null;
  const rider = remaining != null ? `remaining ${remaining}%` : 'remaining position';
  return {
    filter: 'runnerAfterTp2', mode: m, active, applied, shadow: m === 'shadow',
    liveGated, tp2Hit: tp2Hit === true, trailR, runnerQtyPct,
    remainingQtyPct: remaining,
    trailSl: active ? trailSl : null,
    shouldClose: trailHit,
    reason: trailHit ? `runner trail ${trailSl} hit at ${price}` : null,
    note: m === 'off'
      ? 'runner OFF — TP2 closes the full position'
      : liveGated
        ? 'runner LIVE gated (needs liveRunner + liveTp1Partial + R0 safe reduce + R1 idempotency) — TP2 still closes full'
        : m === 'shadow'
          ? `runner SHADOW — would hold the ${rider} with trail ${trailSl ?? '—'}`
          : (active ? `runner ACTIVE — ${rider} rides, trail ${trailSl}` : (trailHit ? 'runner TRAIL EXIT' : 'runner armed — waiting for TP2')),
  };
}

export function evaluateStallExit({
  mode = 'off', executionMode = 'PAPER', allowLive = false,
  openedAt = 0, now = Date.now(), stallMin = 45, peakR = 0, currentR = 0,
  t1Hit = false, tp2Hit = false, minPeakR = 0.25,
} = {}) {
  const m = normalizeGuardMode(mode, 'off');
  const ageMin = openedAt > 0 ? Math.max(0, (Number(now) - Number(openedAt)) / MINUTE_MS) : 0;
  const isLive = String(executionMode).toUpperCase() === 'LIVE';
  const liveGated = isLive && allowLive !== true;
  const stalled = ageMin >= Math.max(0, Number(stallMin) || 0)
    && !t1Hit && !tp2Hit && Number(peakR) < Number(minPeakR);
  const applied = m === 'enforce' && stalled && !liveGated && Number(stallMin) > 0;
  return {
    filter: 'stallExit', mode: m, active: applied, applied, shadow: m === 'shadow',
    liveGated, stalled, ageMin: Math.round(ageMin), currentR: Number(currentR) || 0,
    stallMin: Number(stallMin) || 0, minPeakR: Number(minPeakR),
    shouldExit: applied,
    reason: stalled ? `no progress: ${Math.round(ageMin)}m elapsed, peak ${Number(peakR).toFixed(2)}R < ${minPeakR}R, T1 not hit` : null,
    note: m === 'off'
      ? 'stall exit OFF'
      : liveGated
        ? 'stall exit LIVE gated (allowLive=false) — shadow/off'
        : m === 'shadow'
          ? (stalled ? 'stall exit SHADOW — would close' : 'stall exit SHADOW — trade progressing')
          : (applied ? 'stall exit ENFORCE — closing' : 'stall exit armed'),
  };
}

// ------------------------------------------------------------
// Entry-guard aggregator (R4/R5/R6/R7/R9)
// ------------------------------------------------------------
/**
 * Evaluate every entry-side guard for one candidate row. `blocked` is true
 * only when at least one filter is in ENFORCE and fired. Shadow observations
 * are returned separately so the caller can persist them as evidence.
 */
export function evaluateEntryGuards({
  cfg = {}, row = {}, openRows = [], closedRows = [], now = Date.now(),
  desk = null, eventCheck = null, calibration = null,
  clusterOf = correlationClusterOf,
} = {}) {
  const deskN = String(desk || row.execMarket || row.market || 'CRYPTO').toUpperCase();
  const eventSessionFilter = evaluateEventSessionFilter({
    now, desk: deskN, mode: cfg.eventSessionFilter, eventCheck,
    sessions: cfg.eventSessionFilterSessions !== false,
    usOpenBlackout: cfg.eventSessionUsOpenBlackout === true,
  });
  const regimeFilter = evaluateRegimeFilter({
    row, side: row.side, mode: cfg.regimeFilter,
    blockChop: cfg.regimeBlockChop !== false,
    blockHighVol: cfg.regimeBlockHighVol === true,
  });
  const perpVeto = evaluatePerpVeto({
    side: row.side,
    market: row.execMarket || row.market || (deskN === 'INDIA' ? 'INDIA' : 'FUTURES'),
    fundingBps8h: row.fundingBps8h ?? row.context?.fundingBps8h ?? row.funding?.bps8h ?? null,
    longShortRatio: row.longShortRatio ?? row.context?.longShortRatio ?? row.positioning?.longShortRatio ?? null,
    basisPct: row.basisPct ?? row.context?.basisPct ?? null,
    mode: cfg.perpVeto,
    fundingVetoBps: cfg.perpFundingVetoBps,
    ratioVeto: cfg.perpRatioVeto,
    basisVetoPct: cfg.perpBasisVetoPct,
  });
  const clusterGuard = evaluateClusterGuard({
    openRows, candidate: { symbol: row.symbol, market: row.market, execMarket: row.execMarket },
    maxPerCluster: cfg.clusterGuardMax, mode: cfg.clusterGuard, clusterOf,
    sameMarketOnly: cfg.clusterGuardSameMarketOnly !== false,
  });
  const scoreCalibration = evaluateScoreCalibrationGate({
    row, closedRows, mode: cfg.scoreCalibration,
    minN: cfg.calibrationMinN, minWinRate: cfg.calibrationMinWinProb,
    calibration,
  });
  const filters = { eventSessionFilter, regimeFilter, perpVeto, clusterGuard, scoreCalibration };
  const blockers = Object.values(filters)
    .filter(f => f.mode === 'enforce' && f.wouldBlock)
    .map(f => ({ filter: f.filter, reason: f.reason }));
  const shadowWarnings = Object.values(filters)
    .filter(f => f.mode === 'shadow' && f.wouldBlock)
    .map(f => ({ filter: f.filter, reason: f.reason }));
  return {
    ok: blockers.length === 0,
    blocked: blockers.length > 0,
    blockers,
    shadowWarnings,
    filters,
  };
}
