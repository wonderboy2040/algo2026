// ============================================================
// Deep Diagnostic: exact triggerFired blockers + FreeLLMAPI + timeframe check
// ============================================================
import { getDualMtfBoard } from './mtfDualBoard.js';
import { loadMtfAutoConfig } from './mtfAutoLink.js';

const SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];

async function main() {
  const cfg = loadMtfAutoConfig();
  console.log('[CONFIG]', JSON.stringify({ mode: cfg.mode, minScore: cfg.minScore, enabled: cfg.enabled, universalTradeAll: cfg.universalTradeAll }));

  const [cryptoBoard, metalsBoard] = await Promise.all([
    getDualMtfBoard({ market: 'CRYPTO', mode: cfg.mode, minScore: cfg.minScore, fresh: false }),
    getDualMtfBoard({ market: 'METALS', mode: cfg.mode, minScore: cfg.minScore, fresh: false }),
  ]);

  const allRows = [
    ...(cryptoBoard.rows || []),
    ...(metalsBoard.rows || []),
    ...(cryptoBoard.metalsRowsAll || []),
  ];

  const bySym = new Map();
  for (const r of allRows) bySym.set(String(r.symbol).toUpperCase(), r);

  console.log('\n═══════════════════════════════════════════════════════════════════');
  console.log('  DEEP TRIGGER ANALYSIS — exact blockers + FreeLLMAPI + timeframes');
  console.log('═══════════════════════════════════════════════════════════════════\n');

  for (const sym of SYMBOLS) {
    const row = bySym.get(sym);
    if (!row || !row.ok) {
      console.log(`\n◆ ${sym}: ❌ row missing/error`);
      continue;
    }

    console.log(`\n◆ ${sym} [${row.market}] score=${row.superScore} tier=${row.tier} side=${row.side}`);
    console.log(`   LTP=${row.ltp} entry=${row.plan?.entry} SL=${row.plan?.stopLoss} T1=${row.plan?.t1} T2=${row.plan?.t2}`);
    console.log(`   contextTf=${row.context?.tf ?? '?'} dir=${row.context?.dir} score=${row.context?.score}`);
    console.log(`   triggerTf=${row.trigger?.tf ?? '?'} dir=${row.trigger?.dir} score=${row.trigger?.score} broke=${row.trigger?.broke}`);
    console.log(`   opposingFlow=${row.trigger?.opposingFlow} reversalRisk=${row.trigger?.reversalRisk} overextended=${row.trigger?.overextended}`);
    console.log(`   trapVeto=${row.trapVeto} zoneWallVeto=${row.zoneWallVeto} counterTrend=${row.counterTrend}`);
    console.log(`   FreeLLMAPI=${row.freeLLMAPI?.ok ?? '?'} seats=${row.freeLLMAPI?.seats ?? '?'} verified=${row.freeLLMAPI?.verifiedSeats ?? '?'}`);
    console.log(`   triggerFired=${row.triggerFired} directionVerified=${row.directionVerified} autoEligible=${row.autoEligible}`);
    console.log(`   tfFit=${row.tfFit} earlyIgnition=${row.earlyIgnition} dualAligned=${row.dualAligned}`);

    const blockers = row.autoBlockers || [];
    console.log(`\n   ALL BLOCKERS (${blockers.length}):`);
    for (const b of blockers) {
      const marker = String(b).includes('HARD BLOCK') || String(b).includes('⛔') ? '⛔' : String(b).includes('VETO') ? '🚫' : '⚠';
      console.log(`      ${marker} ${b}`);
    }

    // Drivers
    const drivers = row.drivers || [];
    if (drivers.length) {
      console.log(`\n   DRIVERS:`);
      for (const d of drivers) console.log(`      + ${d}`);
    }

    // Final verdict
    const fv = row.finalVerdict;
    if (fv) {
      console.log(`\n   FINAL VERDICT: ${fv.decision} — ${fv.reason || 'fused MTF+deep'} confidence=${fv.confidence ?? '?'}`);
    }

    // Deep ensemble
    if (row.deepEnsemble) {
      console.log(`\n   DEEP ENSEMBLE: ok=${row.deepEnsemble.ok} side=${row.deepEnsemble.side} grade=${row.deepEnsemble.grade} conf=${row.deepEnsemble.confidence}%`);
    } else {
      console.log(`\n   DEEP ENSEMBLE: not stamped yet`);
    }

    // Signal stability
    if (row.signalStability) {
      console.log(`\n   SIGNAL STABILITY: stable=${row.signalStability.stable} reasons=${JSON.stringify(row.signalStability.reasons || [])}`);
    }
  }

  console.log('\n═══════════════════════════════════════════════════════════════════');
  console.log('  AUTO-CANDIDATE DETAILED CHECK');
  console.log('═══════════════════════════════════════════════════════════════════\n');

  const candidateRows = allRows.filter(r => r?.ok);
  const { dualAutoCandidates } = await import('./mtfDualBoard.js');
  const candidates = dualAutoCandidates(candidateRows, {
    minScore: cfg.minScore,
    closedBarConfirm: cfg.closedBarConfirm,
    universalTradeAll: cfg.universalTradeAll,
  }, {
    openSymbols: [],
    lastEntryAt: {},
    now: Date.now(),
  });

  for (const sym of SYMBOLS) {
    const c = candidates.find(c => String(c.symbol).toUpperCase() === sym);
    if (!c) {
      console.log(`   ${sym}: not in candidates`);
      continue;
    }
    const blockers = c.autoPickBlockers || [];
    if (blockers.length === 0) {
      console.log(`   ✅ ${sym}: AUTO-TRIGGER READY (score=${c.superScore} side=${c.side})`);
    } else {
      console.log(`   ❌ ${sym}: BLOCKED (${blockers.length} blockers):`);
      for (const b of blockers) {
        console.log(`      ⛔ ${b}`);
      }
    }
  }

  console.log('\n═══════════════════════════════════════════════════════════════════\n');
}

main().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
