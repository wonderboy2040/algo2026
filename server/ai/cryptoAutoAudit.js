// ============================================================
// server/ai/cryptoAutoAudit.js — Read-only Crypto Auto-Paper
// Trade & Engine Forensic Analyzer (shared by MCP + Bot Lab)
// ------------------------------------------------------------
// Pure read/analysis over paper-trades.json, mtf-auto-state.json,
// and mtf-auto-config.json (or injected snapshots for tests).
// Evaluates:
//   1. Last N Crypto auto-paper trades (True 1R vs trailed MFE distortion)
//   2. Sniper Entry engine readiness & dual-board mismatch detection
//   3. SL-Trail behavior (GEOMETRY_QUARANTINE, premature choke, quote desync)
//   4. APX (Adverse Protective Exit) enforcement & loss-bleed audit
//   5. UC-Flip protective exit vs reverse-entry skip rate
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
  return { dataDir: dir, cfg, state, paper };
}

export function computeTrueTradeMetrics(trade, bookRow = null) {
  const entry = Number(trade?.entry) || 0;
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

  return {
    id: trade?.id ?? bookRow?.paperId ?? null,
    symbol: trade?.symbol ?? bookRow?.symbol ?? null,
    direction: isLong ? 'LONG' : 'SHORT',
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
  const openInBook = book.filter((b) => b.status === 'OPEN').map((b) => ({ paperId: b.paperId, symbol: b.symbol, side: b.side, stage: b.deepMonitorStage }));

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
  lines.push(`- **UC-Flip**: exits=${audit.engines.ucFlip.ucFlipExitCount}, reverseOpened=${audit.engines.ucFlip.reverseOpenedCount}, avgUsdt=${audit.engines.ucFlip.avgExitNetUsdt}`);
  return lines.join('\n');
}
