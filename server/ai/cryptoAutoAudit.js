// ============================================================
// server/ai/cryptoAutoAudit.js — Read-only Live & Paper Trade
// & 4-Engine Forensic Analyzer (shared by MCP + OpenMausBot)
// ------------------------------------------------------------
// Pure read/analysis over paper-trades.json, mtf-auto-state.json,
// mtf-auto-config.json, nse-fno-config.json, and nse-fno-state.json
// (or injected snapshots for unit tests).
// Evaluates:
//   1. Last N Crypto auto-paper trades (True 1R vs trailed MFE distortion)
//   2. LIVE CoinDCX book positions (SL/TP exchange sync lag, syncError, pnlVerified)
//   3. NSE F&O LIVE & PAPER Nifty/Sensex trades and status
//   4. 4 execution engines: Sniper Entry, SL-Trail, APX, UC-Flip
//   5. Deterministic issue list + fingerprint for continuous delta monitoring
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = process.env.SMARTAI_DATA_DIR
  ? path.resolve(process.env.SMARTAI_DATA_DIR)
  : path.resolve(__dirname, '..', 'data');

const r2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);
const r6 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000000) / 1000000 : null);

function readJsonSafe(filePath, fallback) {
  try {
    if (typeof filePath !== 'string' || !filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function loadAutoAuditSnapshots(dataDir = DEFAULT_DATA_DIR) {
  const dir = typeof dataDir === 'string' && dataDir ? dataDir : DEFAULT_DATA_DIR;
  const cfg = readJsonSafe(path.join(dir, 'mtf-auto-config.json'), {});
  const state = readJsonSafe(path.join(dir, 'mtf-auto-state.json'), {});
  const paper = readJsonSafe(path.join(dir, 'paper-trades.json'), {});
  const nseFnoCfg = readJsonSafe(path.join(dir, 'nse-fno-config.json'), {});
  const nseFnoState = readJsonSafe(path.join(dir, 'nse-fno-state.json'), {});
  return { dataDir: dir, cfg, state, paper, nseFnoCfg, nseFnoState };
}

export function computeTrueTradeMetrics(trade, bookRow = null) {
  const entry = Number(trade?.entry ?? bookRow?.entry) || 0;
  const isLong = String(trade?.direction || bookRow?.side || '').toUpperCase() === 'LONG';
  const initSl = Number(trade?.initialStopLoss ?? bookRow?.initialStopLoss ?? trade?.stopLoss ?? bookRow?.stopLoss) || 0;
  const finalSl = Number(trade?.stopLoss ?? bookRow?.trailedStopLoss ?? bookRow?.stopLoss) || 0;
  const risk1R = (entry > 0 && initSl > 0) ? Math.abs(entry - initSl) : 0;
  const exitPx = Number(trade?.parts?.[0]?.exitPrice ?? trade?.lastPrice ?? bookRow?.ltp) || 0;
  const mfePx = Number(trade?.mfePrice ?? bookRow?.peakPrice) || 0;
  const maePx = Number(trade?.maePrice) || 0;

  const trueMfeR = (risk1R > 0 && mfePx > 0)
    ? r2((isLong ? (mfePx - entry) : (entry - mfePx)) / risk1R)
    : null;
  const trueMaeR = (risk1R > 0 && maePx > 0)
    ? r2((isLong ? (maePx - entry) : (entry - maePx)) / risk1R)
    : null;
  const trueRealizedR = (risk1R > 0 && exitPx > 0)
    ? r2((isLong ? (exitPx - entry) : (entry - exitPx)) / risk1R)
    : null;
  const fx = Number(trade?.fxRate ?? bookRow?.fxUsed) || 106;
  const netPnlUsdt = Number.isFinite(Number(trade?.netPnl))
    ? r2(trade.netPnl)
    : (Number.isFinite(Number(bookRow?.pnl)) ? r2(bookRow.pnl) : null);
  const netPnlInr = netPnlUsdt != null ? r2(netPnlUsdt * fx) : null;

  const storedMfeR = Number.isFinite(Number(trade?.mfeR)) ? Number(trade.mfeR) : null;
  const mfeDistorted = Boolean(
    storedMfeR != null && trueMfeR != null && Math.abs(storedMfeR - trueMfeR) >= 0.25,
  );
  const quarantineConflict = Boolean(
    bookRow?.closeReason === 'GEOMETRY_QUARANTINE' && (
      (isLong && finalSl > entry) || (!isLong && finalSl < entry)
    ),
  );
  const mislabeledSlHit = Boolean(
    trade?.closeReason === 'SL_HIT' && trade?.slTrailedAt && netPnlUsdt != null && netPnlUsdt > 0,
  );

  const flags = [];
  if (quarantineConflict) flags.push('GEOMETRY_QUARANTINE_ON_PROFIT_TRAIL');
  if (mfeDistorted) flags.push(`MFE_R_DISTORTED_${storedMfeR}R_VS_TRUE_${trueMfeR}R`);
  if (mylabelSl(mislabeledSlHit)) flags.push('PROFIT_TRAIL_LABELED_AS_SL_HIT');
  if (bookRow?.closeReason === 'UC_FLIP_MINIMAL_LOSS_EXIT' && trueRealizedR != null && trueRealizedR <= -0.5) {
    flags.push(`LATE_UC_FLIP_${trueRealizedR}R`);
  }

  const executionMode = isLiveBookRow(bookRow) ? 'LIVE' : 'PAPER';

  return {
    id: trade?.id ?? bookRow?.paperId ?? bookRow?.livePositionId ?? bookRow?.liveOrderId ?? null,
    symbol: trade?.symbol ?? bookRow?.symbol ?? null,
    direction: isLong ? 'LONG' : 'SHORT',
    executionMode,
    source: trade?.source ?? 'mtf-auto',
    openedBy: bookRow?.openedBy || 'AUTO',
    status: trade?.status || bookRow?.status || null,
    closeReason: trade?.closeReason ?? null,
    bookCloseReason: bookRow?.closeReason ?? null,
    bookStage: bookRow?.deepMonitorStage ?? null,
    score: Number(trade?.sourceMeta?.score ?? bookRow?.score) || null,
    openedAt: trade?.openedAt ? new Date(trade.openedAt).toISOString() : null,
    closedAt: trade?.closedAt ? new Date(trade.closedAt).toISOString() : null,
    entry: r6(entry),
    initialStopLoss: r6(initSl),
    finalStopLoss: r6(finalSl),
    target1: r6(trade?.target1 ?? bookRow?.t1),
    exitPrice: r6(exitPx),
    mfePrice: r6(mfePx),
    maePrice: r6(maePx),
    initRisk1R: r6(risk1R),
    storedMfeR,
    trueMfeR,
    trueMaeR,
    trueRealizedR,
    netPnlUsdt,
    netPnlInr,
    fxRate: fx,
    leverage: Number(trade?.leverage ?? bookRow?.leverage) || null,
    preTp1TrailReason: bookRow?.preTp1Trail?.reason ?? null,
    slTrailed: Boolean(trade?.slTrailedAt || bookRow?.lastSlTrailAt || (initSl > 0 && finalSl > 0 && Math.abs(finalSl - initSl) > 1e-8)),
    flags,
  };
}

function mylabelSl(v) { return Boolean(v); }

function isLiveBookRow(row) {
  return Boolean(
    row && (
      row.executionMode === 'LIVE'
      || row.liveOrderId
      || row.livePositionId
      || row.openedInLiveMode === true
    ),
  );
}

export function analyzeFourEngines(snapshots, runtimeCtx = {}) {
  const cfg = snapshots?.cfg || {};
  const state = snapshots?.state || {};
  const sniperRt = runtimeCtx?.sniperStatus || snapshots?.sniperStatus || null;
  const book = Array.isArray(state.book) ? state.book : [];
  const events = Array.isArray(state.events) ? state.events : [];
  const trades = Array.isArray(snapshots?.paper?.trades) ? snapshots.paper.trades : [];
  const mtfAutoTrades = trades.filter((t) => String(t?.source || '').toLowerCase() === 'mtf-auto');
  const sniperTrades = trades.filter((t) => String(t?.source || '').toLowerCase() === 'sniper');

  const sniperEvents = events.filter((e) => /sniper/i.test(String(e?.kind || '')) || /sniper/i.test(String(e?.text || '')));
  const slTrailEvents = events.filter((e) => e?.kind === 'sl-trail' || /sl trailed/i.test(String(e?.text || '')));
  const apxShadowEvents = events.filter((e) => e?.kind === 'apx-shadow');
  const apxEnforceEvents = events.filter((e) => /adverse_protective|apx/i.test(String(e?.kind || '')) && e?.kind !== 'apx-shadow');
  const flipExits = events.filter((e) => e?.kind === 'flip-exit' || /UC FLIP MINIMAL-LOSS/i.test(String(e?.text || '')));
  const flipSkips = events.filter((e) => e?.kind === 'flip-skip');
  const pullbackHeldEvents = events.filter((e) => e?.kind === 'pullback-held');

  const quarantineRows = book.filter((b) => b?.closeReason === 'GEOMETRY_QUARANTINE');
  const ucFlipTrades = mtfAutoTrades.filter((t) => t?.closeReason === 'UC_FLIP_MINIMAL_LOSS_EXIT');
  const ucFlipAvgUsdt = ucFlipTrades.length
    ? r2(ucFlipTrades.reduce((s, t) => s + (Number(t.netPnl) || 0), 0) / ucFlipTrades.length)
    : null;
  const reverseOpenedCount = book.filter((b) => b?.source === 'uc-flip-reverse' || /UC FLIP-REVERSE/i.test(String(b?.label || ''))).length;

  const bookById = new Map(book.map((b) => [b.paperId, b]));
  const distortedMfeTrades = mtfAutoTrades
    .map((t) => computeTrueTradeMetrics(t, bookById.get(t.id)))
    .filter((m) => m.flags.some((f) => f.startsWith('MFE_R_DISTORTED')));

  const sniperWired = sniperRt?.triggerWired === true;
  const sniperWorking = Boolean(cfg.sniperMode === true && (sniperWired || sniperEvents.length > 0 || sniperTrades.length > 0));

  return {
    sniperEntry: {
      configuredOn: cfg.sniperMode === true,
      workingAccurately: sniperWorking,
      triggerWired: sniperWired,
      sniperTradesCount: sniperTrades.length,
      sniperEventCount: sniperEvents.length,
      issues: sniperWorking ? [] : [
        'sniperEntryEngine.js has not triggered on live mtfDualBoard ticks yet or sniperMode/handler is not armed.',
      ],
      recommendation: 'Ensure sniperMode=true and mtfDualBoard warm ticks are streaming through setSniperTriggerHandler().',
    },
    slTrail: {
      mode: cfg.preTp1Trail || 'enforce',
      workingAccurately: quarantineRows.length === 0 && distortedMfeTrades.length === 0,
      slTrailEventCount: slTrailEvents.length,
      quarantineCount: quarantineRows.length,
      quarantinedTrades: quarantineRows.map((b) => ({
        paperId: b.paperId,
        symbol: b.symbol,
        side: b.side,
        entry: b.entry,
        initialStopLoss: b.initialStopLoss,
        trailedStopLoss: b.trailedStopLoss,
        syncError: b.syncError,
      })),
      distortedMfeCount: distortedMfeTrades.length,
      issues: [
        'mtfAutoLink._loadState() checks ticketGeometryError() against trailed b.stopLoss instead of b.initialStopLoss — falsely quarantining winning profit-locked trades (GEOMETRY_QUARANTINE) on restart.',
        'paperTrading.evaluatePaper() computes _risk0 using trailed t.stopLoss instead of t.initialStopLoss, inflating mfeR/maeR metrics 2x-3x when SL trails past breakeven.',
        'paperTrading.evaluatePaper() labels profitable trailed stops as SL_HIT instead of TRAILED_SL_PROFIT_BOOKED.',
        'Cross-source quote mismatch between mtfUsdtQuoteMap() and paperQuotes can trail SL in 3s loop right above another quote feed price (1ms stop-out pattern).',
      ],
      recommendation: 'Anchor ticketGeometryError + _risk0 on initialStopLoss, recognize profit-locked trailed SL hits as TRAILED_SL_PROFIT_BOOKED, and require cross-source quote tolerance / minAgeMs guard before arming.',
    },
    apx: {
      mode: cfg.adverseProtectiveExit || 'shadow',
      adverseProtectiveThresholdR: cfg.adverseProtectiveThresholdR ?? -0.35,
      adverseProtectiveNeverGreenR: cfg.adverseProtectiveNeverGreenR ?? -0.2,
      workingAccurately: (cfg.adverseProtectiveExit === 'enforce') && Number(cfg.adverseProtectiveThresholdR) >= -0.45,
      shadowAlertCount: apxShadowEvents.length,
      enforcedExitCount: apxEnforceEvents.length,
      issues: [
        `APX is set to "${cfg.adverseProtectiveExit || 'shadow'}" mode, so it only logs observations and never cuts losing trades early.`,
        `adverseProtectiveThresholdR (${cfg.adverseProtectiveThresholdR ?? 'unset'}) and adverseProtectiveNeverGreenR (${cfg.adverseProtectiveNeverGreenR ?? 'unset'}) are too loose — never-green trades like ETC #438 bled to -0.98R.`,
      ],
      recommendation: 'Set adverseProtectiveExit: "enforce", adverseProtectiveThresholdR: -0.35, adverseProtectiveNeverGreenR: -0.20, superAgentMinLossR: -0.35.',
    },
    ucFlip: {
      enabled: cfg.ucFlipReverse !== false,
      pullbackReversalGate: cfg.pullbackReversalGate || 'enforce',
      pullbackReversalMinScore: cfg.pullbackReversalMinScore ?? 65,
      workingAccurately: ucFlipTrades.length > 0 && reverseOpenedCount > 0 && (ucFlipAvgUsdt ?? 0) > -0.35,
      ucFlipExitCount: ucFlipTrades.length,
      flipExitEvents: flipExits.length,
      flipSkipEvents: flipSkips.length,
      reverseOpenedCount,
      avgExitNetUsdt: ucFlipAvgUsdt,
      pullbackHeldLogCount: pullbackHeldEvents.length,
      issues: [
        `UC-Flip closed ${ucFlipTrades.length} trades at an avg of ${ucFlipAvgUsdt ?? 0} USDT, while opening ${reverseOpenedCount} reverse legs (${flipSkips.length} flip-skip events in recent log).`,
        'Reverse readiness requires strict synchronous flags on the exact close tick, causing reverse entries to skip almost every time while keeping all loss cuts.',
        `pullback-held logs fired ${pullbackHeldEvents.length} times (every 2-3s), flooding the ${events.length}-event ring buffer and delaying adverse exits until -0.98R.`,
      ],
      recommendation: 'Dedupe pullback-held event logging per symbol/3m window, decouple APX fast adverse protection from UC-Flip full reversal, and allow reverse entry only when opposite score >= 75 and dualAligned.',
    },
  };
}

export function runCryptoAutoAudit(opts = {}) {
  const limit = Math.max(1, Math.min(25, Number(opts.limit) || 5));
  const snapshots = opts.snapshots || loadAutoAuditSnapshots(opts.dataDir);
  const trades = Array.isArray(snapshots.paper?.trades) ? snapshots.paper.trades : [];
  const book = Array.isArray(snapshots.state?.book) ? snapshots.state.book : [];
  const bookById = new Map(book.map((b) => [b.paperId, b]));

  const autoTrades = trades
    .filter((t) => String(t?.source || '').toLowerCase() === 'mtf-auto' || String(t?.source || '').toLowerCase() === 'sniper' || String(t?.source || '').toLowerCase() === 'uc-flip-reverse')
    .slice(-limit);

  const analyzedTrades = autoTrades.map((t) => computeTrueTradeMetrics(t, bookById.get(t.id)));
  const totalNetUsdt = r2(analyzedTrades.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0));
  const fx = Number(snapshots.cfg?.inrPerUsdt) || 106;
  const totalNetInr = totalNetUsdt != null ? r2(totalNetUsdt * fx) : null;
  const openInPaper = trades.filter((t) => t.status === 'OPEN').map((t) => computeTrueTradeMetrics(t, bookById.get(t.id)));
  const openInBook = book.filter((b) => b.status === 'OPEN').map((b) => ({
    paperId: b.paperId,
    symbol: b.symbol,
    side: b.side,
    executionMode: isLiveBookRow(b) ? 'LIVE' : 'PAPER',
    stage: b.deepMonitorStage,
  }));

  return {
    generatedAt: new Date().toISOString(),
    sampleSize: analyzedTrades.length,
    summary: {
      totalNetUsdt,
      totalNetInr,
      wins: analyzedTrades.filter((t) => (t.netPnlUsdt ?? 0) > 0).length,
      losses: analyzedTrades.filter((t) => (t.netPnlUsdt ?? 0) < 0).length,
      openPaperCount: openInPaper.length,
      openBookCount: openInBook.length,
      openParityMismatch: openInPaper.length !== openInBook.length,
    },
    trades: analyzedTrades,
    engines: analyzeFourEngines(snapshots, { sniperStatus: opts.sniperStatus || null }),
    configTuning: {
      current: {
        adverseProtectiveExit: snapshots.cfg?.adverseProtectiveExit,
        adverseProtectiveThresholdR: snapshots.cfg?.adverseProtectiveThresholdR,
        adverseProtectiveNeverGreenR: snapshots.cfg?.adverseProtectiveNeverGreenR,
        superAgentMinLossR: snapshots.cfg?.superAgentMinLossR,
        sniperMode: snapshots.cfg?.sniperMode,
        closeAtTp1: snapshots.cfg?.closeAtTp1,
      },
      recommended: {
        adverseProtectiveExit: 'enforce',
        adverseProtectiveThresholdR: -0.35,
        adverseProtectiveNeverGreenR: -0.20,
        superAgentMinLossR: -0.35,
        sniperMode: true,
        closeAtTp1: true,
      },
    },
  };
}

/**
 * Full-spectrum LIVE & PAPER auto-trade auditor across CoinDCX MTF (LIVE + PAPER)
 * and NSE F&O (NIFTY + SENSEX LIVE & PAPER). Produces deterministic severity-ranked
 * issues and an anomaly fingerprint for continuous OpenMausBot monitoring.
 */
export function runLiveAndPaperAudit(opts = {}) {
  const snapshots = opts.snapshots || loadAutoAuditSnapshots(opts.dataDir);
  const cryptoAudit = runCryptoAutoAudit({ ...opts, snapshots });
  const book = Array.isArray(snapshots.state?.book) ? snapshots.state.book : [];
  const trades = Array.isArray(snapshots.paper?.trades) ? snapshots.paper.trades : [];
  const failedLiveAttempts = Array.isArray(snapshots.state?.failedLiveAttempts)
    ? snapshots.state.failedLiveAttempts
    : [];
  const fx = Number(snapshots.cfg?.inrPerUsdt) || 106;

  // 1. CoinDCX LIVE positions from mtf-auto-state book
  const liveRows = book.filter(isLiveBookRow);
  const liveOpen = liveRows.filter((b) => b.status === 'OPEN').map((b) => ({
    symbol: b.symbol,
    side: b.side,
    entry: r6(b.entry),
    stopLoss: r6(b.trailedStopLoss ?? b.stopLoss),
    slSyncPending: b.slSyncPending === true,
    tpSyncPending: b.tpSyncPending === true,
    syncError: b.syncError || null,
    liveOrderId: b.liveOrderId || null,
    livePositionId: b.livePositionId || null,
    pnlUsdt: Number.isFinite(Number(b.pnl)) ? r2(b.pnl) : null,
    pnlInr: Number.isFinite(Number(b.pnl)) ? r2(Number(b.pnl) * (Number(b.fxUsed) || fx)) : null,
  }));
  const liveClosedRecent = liveRows.filter((b) => b.status !== 'OPEN').slice(-10).map((b) => ({
    symbol: b.symbol,
    side: b.side,
    closeReason: b.closeReason || b.status,
    pnlUsdt: Number.isFinite(Number(b.pnl)) ? r2(b.pnl) : null,
    pnlInr: Number.isFinite(Number(b.pnl)) ? r2(Number(b.pnl) * (Number(b.fxUsed) || fx)) : null,
    pnlVerified: b.pnlVerified !== false,
    syncError: b.syncError || null,
  }));

  // 2. NSE F&O LIVE & PAPER summary
  const fnoCfg = snapshots.nseFnoCfg || {};
  const fnoState = snapshots.nseFnoState || {};
  const fnoLivePositions = Array.isArray(fnoState.livePositions) ? fnoState.livePositions : [];
  const fnoLiveOpen = fnoLivePositions.filter((p) => p?.status === 'OPEN' || p?.status === 'UNKNOWN');
  const fnoPaperOpen = trades.filter(
    (t) => t?.status === 'OPEN' && t?.assetKind === 'OPTION' && (t?.underlying === 'NIFTY' || t?.underlying === 'SENSEX'),
  );
  const fnoRecentEvents = Array.isArray(fnoState.events) ? fnoState.events.slice(-10) : [];

  // 3. Collect severity-ranked issues across LIVE, PAPER, and NSE_FNO
  const issues = [];
  const pushIssue = (code, severity, scope, symbol, summary, details = null) => {
    issues.push({ code, severity, scope, symbol: symbol || 'SYSTEM', summary, details });
  };

  for (const row of liveOpen) {
    if (row.slSyncPending) {
      pushIssue('LIVE_SL_SYNC_PENDING', 'CRITICAL', 'LIVE', row.symbol,
        `LIVE ${row.symbol} ${row.side} has unconfirmed exchange SL (slSyncPending=true).`,
        { livePositionId: row.livePositionId, syncError: row.syncError });
    }
    if (row.tpSyncPending) {
      pushIssue('LIVE_TP_SYNC_PENDING', 'HIGH', 'LIVE', row.symbol,
        `LIVE ${row.symbol} ${row.side} TP order not confirmed on exchange (tpSyncPending=true).`,
        { livePositionId: row.livePositionId });
    }
    if (row.syncError) {
      pushIssue('LIVE_SYNC_ERROR', 'CRITICAL', 'LIVE', row.symbol,
        `LIVE ${row.symbol} exchange sync error: ${row.syncError}`,
        { liveOrderId: row.liveOrderId });
    }
  }

  for (const row of liveClosedRecent) {
    if (!row.pnlVerified) {
      pushIssue('UNVERIFIED_LIVE_PNL', 'HIGH', 'LIVE', row.symbol,
        `Closed LIVE ${row.symbol} (${row.closeReason}) has unverified realized exchange P&L.`,
        { pnlUsdt: row.pnlUsdt });
    }
  }

  if (failedLiveAttempts.length > 0 && (snapshots.cfg?.executionMode === 'LIVE' || snapshots.cfg?.mode === 'LIVE')) {
    const latestFail = failedLiveAttempts[failedLiveAttempts.length - 1];
    pushIssue('LIVE_ORDER_FAILED', 'HIGH', 'LIVE', latestFail?.symbol || 'COINDX',
      `${failedLiveAttempts.length} failed LIVE order attempt(s); latest: ${latestFail?.reason || latestFail?.error || 'unknown'}`,
      latestFail);
  }

  // Orphan PAPER vs Book mismatch (only count crypto/mtf trades against book)
  const cryptoOpenPaper = trades.filter((t) => t?.status === 'OPEN' && t?.assetKind !== 'OPTION');
  const openBookIds = new Set(book.filter((b) => b?.status === 'OPEN').map((b) => b.paperId));
  for (const t of cryptoOpenPaper) {
    const bookRow = book.find((b) => b?.paperId === t.id);
    if (bookRow?.closeReason === 'GEOMETRY_QUARANTINE') {
      pushIssue('GEOMETRY_QUARANTINE_ORPHAN', 'CRITICAL', 'PAPER', t.symbol,
        `Paper #${t.id} ${t.symbol} is still OPEN while book row is closed as GEOMETRY_QUARANTINE.`,
        { entry: t.entry, stopLoss: t.stopLoss });
    } else if (!openBookIds.has(t.id) && String(t.source || '').toLowerCase() === 'mtf-auto') {
      pushIssue('PAPER_BOOK_DESYNC', 'HIGH', 'PAPER', t.symbol,
        `Open crypto paper #${t.id} ${t.symbol} is missing an OPEN deep-monitor book row.`);
    }
  }

  for (const qt of cryptoAudit.engines.slTrail.quarantinedTrades || []) {
    pushIssue('GEOMETRY_QUARANTINE_TRIGGERED', 'HIGH', 'PAPER', qt.symbol,
      `Book quarantined #${qt.paperId ?? '?'} ${qt.symbol}: ${qt.syncError || 'geometry error'}`,
      qt);
  }

  for (const t of cryptoAudit.trades) {
    if (t.trueMfeR != null && t.trueMfeR >= 0.65 && t.netPnlUsdt != null && t.netPnlUsdt < 0 && t.status !== 'OPEN') {
      pushIssue('PROFIT_LEFT_ON_TABLE', 'WARN', t.executionMode || 'PAPER', t.symbol,
        `#${t.id} ${t.symbol} reached +${t.trueMfeR}R MFE but closed negative (${t.netPnlUsdt} USDT / ₹${t.netPnlInr}).`);
    }
    if (t.flags.some((f) => f.startsWith('MFE_R_DISTORTED'))) {
      pushIssue('MFE_R_DISTORTED', 'WARN', t.executionMode || 'PAPER', t.symbol,
        `#${t.id} ${t.symbol} stored mfeR ${t.storedMfeR}R vs true ${t.trueMfeR}R.`);
    }
  }

  if (cryptoAudit.engines.sniperEntry.configuredOn && !cryptoAudit.engines.sniperEntry.workingAccurately) {
    pushIssue('SNIPER_DORMANT', 'HIGH', 'BOTH', 'SNIPER',
      cryptoAudit.engines.sniperEntry.issues[0] || 'Sniper Entry enabled but not triggering.');
  }
  if (!cryptoAudit.engines.apx.workingAccurately) {
    pushIssue('APX_NOT_ENFORCED', 'HIGH', 'BOTH', 'APX',
      `APX mode="${cryptoAudit.engines.apx.mode}", threshold=${cryptoAudit.engines.apx.adverseProtectiveThresholdR}R.`);
  }
  if (cryptoAudit.engines.ucFlip.ucFlipExitCount > 0 && cryptoAudit.engines.ucFlip.reverseOpenedCount === 0) {
    pushIssue('UC_FLIP_REVERSE_SKIPPED', 'WARN', 'BOTH', 'UC_FLIP',
      `UC-Flip closed ${cryptoAudit.engines.ucFlip.ucFlipExitCount} trade(s) with 0 reverse opens (${cryptoAudit.engines.ucFlip.flipSkipEvents} skip events).`);
  }

  // NSE F&O live & paper anomalies
  for (const p of fnoLiveOpen) {
    if (p?.syncError || p?.status === 'UNKNOWN') {
      pushIssue('NSE_FNO_LIVE_SYNC', 'CRITICAL', 'NSE_FNO', p.underlying || 'NSE_FNO',
        `NSE F&O LIVE ${p.contract || p.underlying} status=${p.status} ${p.syncError || ''}`.trim());
    }
  }
  const fnoErrorEvts = fnoRecentEvents.filter((e) => /ERROR|FAIL|REJECT/i.test(String(e?.kind || '') + ' ' + String(e?.reason || '')));
  if (fnoErrorEvts.length > 0) {
    const latest = fnoErrorEvts[fnoErrorEvts.length - 1];
    pushIssue('NSE_FNO_EVENT_ERROR', 'HIGH', 'NSE_FNO', latest.symbol || 'NSE_FNO',
      `NSE F&O ${latest.kind || 'ERROR'}: ${latest.reason || 'execution error'}`, latest);
  }

  const criticalCount = issues.filter((i) => i.severity === 'CRITICAL').length;
  const highCount = issues.filter((i) => i.severity === 'HIGH').length;
  const warnCount = issues.filter((i) => i.severity === 'WARN').length;
  const overallStatus = criticalCount > 0 ? 'CRITICAL' : (highCount > 0 || warnCount > 0 ? 'ATTENTION' : 'HEALTHY');
  const fingerprint = issues.length === 0
    ? 'HEALTHY'
    : [...new Set(issues.map((i) => `${i.severity}:${i.code}:${i.scope}:${i.symbol}`))].sort().join('|');

  return {
    ...cryptoAudit,
    overallStatus,
    fingerprint,
    severityCounts: { critical: criticalCount, high: highCount, warn: warnCount, total: issues.length },
    issues,
    liveSummary: {
      configuredMode: snapshots.cfg?.executionMode || (snapshots.cfg?.liveMode ? 'LIVE' : 'PAPER'),
      openCount: liveOpen.length,
      closedRecentCount: liveClosedRecent.length,
      failedAttemptCount: failedLiveAttempts.length,
      openPositions: liveOpen,
      closedRecent: liveClosedRecent,
    },
    nseFno: {
      enabled: Boolean(fnoCfg?.enabled),
      mode: fnoCfg?.mode || 'PAPER',
      autoTradesToday: Number(fnoState.autoTradesToday) || 0,
      liveEntriesToday: Number(fnoState.liveEntriesToday) || 0,
      paperEntriesToday: Number(fnoState.paperEntriesToday) || 0,
      liveOpenCount: fnoLiveOpen.length,
      paperOpenCount: fnoPaperOpen.length,
      lastDecision: fnoState.lastDecision || null,
      recentEventsCount: fnoRecentEvents.length,
    },
  };
}

export function formatAuditMarkdownBrief(audit) {
  const lines = [
    `# Crypto Auto-Paper Audit (${audit.sampleSize} Trades)`,
    `- Net PnL: **${audit.summary.totalNetUsdt} USDT** (₹${audit.summary.totalNetInr}) | Wins: ${audit.summary.wins} / Losses: ${audit.summary.losses}`,
    `- Open Parity: Paper Open = ${audit.summary.openPaperCount} vs Deep-Monitor Book Open = ${audit.summary.openBookCount}${audit.summary.openParityMismatch ? ' **(MISMATCH)**' : ''}`,
    '',
    '## Trade-by-Trade (True 1R vs Stored R)',
  ];
  for (const t of audit.trades) {
    lines.push(
      `- **#${t.id} ${t.symbol} ${t.direction}** (${t.closeReason || t.status}) | Net: ${t.netPnlUsdt ?? '—'} USDT (₹${t.netPnlInr ?? '—'}) | True MFE: ${t.trueMfeR}R (stored ${t.storedMfeR}R) | Realized: ${t.trueRealizedR}R${t.flags.length ? ` | Flags: \`${t.flags.join(', ')}\`` : ''}`,
    );
  }
  lines.push('', '## Engine Health Verdicts');
  lines.push(`- **Sniper Entry**: ${audit.engines.sniperEntry.workingAccurately ? 'OK' : 'BROKEN / DORMANT'} (events=${audit.engines.sniperEntry.sniperEventCount})`);
  lines.push(`- **SL-Trail**: ${audit.engines.slTrail.workingAccurately ? 'OK' : 'ISSUES FOUND'} (quarantined=${audit.engines.slTrail.quarantineCount}, distortedMfeR=${audit.engines.slTrail.distortedMfeCount})`);
  lines.push(`- **APX**: mode=${audit.engines.apx.mode}, working=${audit.engines.apx.workingAccurately} (thresh=${audit.engines.apx.adverseProtectiveThresholdR}R, neverGreen=${audit.engines.apx.adverseProtectiveNeverGreenR}R)`);
  lines.push(`- **UC-Flip**: exits=${audit.engines.ucFlip.ucFlipExitCount}, reverseOpened=${audit.engines.ucFlip.reverseOpenedCount}, skips=${audit.engines.ucFlip.flipSkipEvents}, avgNet=${audit.engines.ucFlip.avgExitNetUsdt ?? 0} USDT`);
  return lines.join('\n');
}

export function formatLiveAndPaperAuditBrief(report, reason = 'scheduled') {
  const lines = [
    `[SmartAI Auditor · ${reason}] Status: **${report.overallStatus}** (CRITICAL=${report.severityCounts.critical} HIGH=${report.severityCounts.high} WARN=${report.severityCounts.warn})`,
    `- CoinDCX LIVE: open=${report.liveSummary.openCount}, closedRecent=${report.liveSummary.closedRecentCount}, failed=${report.liveSummary.failedAttemptCount}`,
    `- CoinDCX PAPER: open=${report.summary.openPaperCount}, recentSample=${report.sampleSize} (W=${report.summary.wins}/L=${report.summary.losses}, net=${report.summary.totalNetUsdt} USDT / ₹${report.summary.totalNetInr})`,
    `- NSE F&O: mode=${report.nseFno.mode}, autoToday=${report.nseFno.autoTradesToday}, liveOpen=${report.nseFno.liveOpenCount}, paperOpen=${report.nseFno.paperOpenCount}`,
  ];
  if (report.issues.length > 0) {
    lines.push('', 'Active Issues:');
    for (const iss of report.issues.slice(0, 8)) {
      lines.push(`- [${iss.severity}][${iss.scope}] ${iss.code} (${iss.symbol}): ${iss.summary}`);
    }
  } else {
    lines.push('- Zero CRITICAL/HIGH/WARN issues detected across LIVE & PAPER desks.');
  }
  return lines.join('\n');
}
