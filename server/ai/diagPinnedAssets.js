// ============================================================
// Diagnostic: BTC/ETH/XAU/XAG deep analysis + auto-trigger check
// ============================================================
// Usage:
//   node server/ai/diagPinnedAssets.js
//
// Shows:
//   - Board rows for pinned assets (score, side, blockers)
//   - Deep ensemble verdict (29-model)
//   - Auto-link eligibility + blockers
//   - Direction mismatch check
//   - Final verdict: safe to trade or NOT
// ============================================================

import { getDualMtfBoard } from './mtfDualBoard.js';
import { dualAutoCandidates } from './mtfDualBoard.js';
import { loadMtfAutoConfig } from './mtfAutoLink.js';

const SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];
const MARKETS = { BTC: 'CRYPTO', ETH: 'CRYPTO', XAU: 'METALS', XAG: 'METALS' };

async function main() {
  console.log('\n========================================');
  console.log('  PINNED ASSETS DIAGNOSTIC — DEEP ANALYSIS');
  console.log('========================================\n');

  const cfg = loadMtfAutoConfig();
  console.log(`[CONFIG] mode=${cfg.mode} · minScore=${cfg.minScore} · holdMin=${cfg.holdMin}`);
  console.log(`[CONFIG] auto-enabled=${cfg.enabled} · universalTradeAll=${cfg.universalTradeAll}`);

  // 1) Get board for both markets
  const cryptoBoard = await getDualMtfBoard({ market: 'CRYPTO', mode: cfg.mode, minScore: cfg.minScore, fresh: true });
  const metalsBoard = await getDualMtfBoard({ market: 'METALS', mode: cfg.mode, minScore: cfg.minScore, fresh: true });

  console.log(`\n[BOARD] crypto rows=${cryptoBoard.rows?.length ?? 0} · metals rows=${metalsBoard.rows?.length ?? 0}`);
  console.log(`[BOARD] pinnedSticky crypto=${cryptoBoard.counts?.pinnedSticky ?? 0} · metals=${metalsBoard.counts?.pinnedSticky ?? 0}`);

  // 2) Extract our 4 symbols from board
  const allRows = [
    ...(cryptoBoard.rows || []),
    ...(metalsBoard.rows || []),
    ...(cryptoBoard.metalsRows || []),
    ...(cryptoBoard.metalsRowsAll || []),
  ];

  const bySym = new Map();
  for (const r of allRows) {
    if (r?.symbol) bySym.set(String(r.symbol).toUpperCase(), r);
  }

  console.log('\n----------------------------------------');
  console.log('  ASSET ANALYSIS');
  console.log('----------------------------------------\n');

  for (const sym of SYMBOLS) {
    const row = bySym.get(sym);
    const mkt = MARKETS[sym];

    console.log(`◆ ${sym} [${mkt}]`);

    if (!row) {
      console.log(`   ❌ NOT FOUND on board — candle fetch failed or engine error`);
      console.log(`   → Check: data source for ${mkt} active?`);
      continue;
    }

    if (!row.ok) {
      console.log(`   ❌ ROW ERROR: ${row.error || 'compute failed'}`);
      continue;
    }

    // Core fields
    const score = row.superScore ?? null;
    const tier = row.tier ?? '—';
    const side = row.side ?? '—';
    const pinned = row.pinned ? '✅ PINNED' : 'no';
    const bias = row.bias ?? '—';
    const triggerFired = row.triggerFired ? '✅ FIRED' : '⏳ pending';

    console.log(`   Score: ${score} · Tier: ${tier} · Side: ${side}`);
    console.log(`   Pinned: ${pinned} · Bias: ${bias} · Trigger: ${triggerFired}`);
    console.log(`   LTP: ${row.ltp ?? '—'} · Entry: ${row.plan?.entry ?? '—'} · SL: ${row.plan?.stopLoss ?? '—'} · T1: ${row.plan?.t1 ?? '—'} · T2: ${row.plan?.t2 ?? '—'}`);

    // Blockers
    const blockers = row.autoBlockers || [];
    if (blockers.length) {
      console.log(`   ⚠ BLOCKERS (${blockers.length}):`);
      for (const b of blockers.slice(0, 8)) {
        const marker = String(b).includes('HARD BLOCK') || String(b).includes('⛔') ? '⛔' : '⚠';
        console.log(`      ${marker} ${b}`);
      }
    } else {
      console.log(`   ✅ NO BLOCKERS — auto-eligible = ${row.autoEligible ? 'TRUE' : 'FALSE'}`);
    }

    // Deep ensemble
    const deep = row.deepEnsemble;
    if (deep) {
      if (deep.ok) {
        console.log(`   [DEEP] side=${deep.side} · grade=${deep.grade} · conf=${deep.confidence}%`);
        console.log(`         SVA=${deep.svaAction} · councilGate=${deep.councilGate} · edge=${deep.edge ? `WR=${deep.edge.winRate}%` : '—'}`);
      } else {
        console.log(`   [DEEP] ${deep.note || 'warming / unavailable'}`);
      }
    } else {
      console.log(`   [DEEP] not stamped yet (background warm)`);
    }

    // Final verdict
    const fv = row.finalVerdict;
    if (fv) {
      console.log(`   [VERDICT] ${fv.decision} — ${fv.reason || 'fused MTF+deep'}`);
      if (fv.confidence) console.log(`             confidence=${fv.confidence}%`);
    }

    // Direction lock
    const dirLock = row.directionLockLabel || row.directionLockConflict;
    if (dirLock) console.log(`   [DIR LOCK] ${dirLock}`);

    // Drivers/gates summary
    if (row.drivers?.length) {
      const topDrivers = row.drivers.slice(0, 3);
      console.log(`   [DRIVERS] ${topDrivers.join(' | ')}`);
    }

    // Auto-eligibility verdict
    const autoElig = row.autoEligible;
    const pickBlockers = row.autoPickBlockers || [];
    console.log(`   [AUTO-LINK] eligible=${autoElig} · pickBlockers=${pickBlockers.length ? pickBlockers.join(', ') : 'none'}`);

    // Risk/Reward
    if (row.plan?.netRR) {
      console.log(`   [RR] T1=${row.plan.netRR.t1?.toFixed(2)}R · T2=${row.plan.netRR.t2?.toFixed(2)}R`);
    }

    console.log('');
  }

  // 3) Auto-candidate check
  console.log('----------------------------------------');
  console.log('  AUTO-LINK CANDIDATE CHECK');
  console.log('----------------------------------------\n');

  const candidateRows = allRows.filter(r => r?.ok);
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
      console.log(`   ${sym}: not in candidates list`);
      continue;
    }
    const blockers = c.autoPickBlockers || [];
    if (blockers.length === 0) {
      console.log(`   ✅ ${sym}: AUTO-TRIGGER READY (score=${c.superScore} side=${c.side})`);
    } else {
      console.log(`   ❌ ${sym}: BLOCKED — ${blockers[0]}`);
      if (blockers.length > 1) console.log(`      +${blockers.length - 1} more blockers`);
    }
  }

  // 4) Trade signal validity
  console.log('\n----------------------------------------');
  console.log('  TRADE SIGNAL VALIDITY');
  console.log('----------------------------------------\n');

  for (const sym of SYMBOLS) {
    const row = bySym.get(sym);
    if (!row || !row.ok) {
      console.log(`   ${sym}: ❌ no valid row — NO TRADE`);
      continue;
    }

    const side = row.side;
    const ctxDir = row.context?.dir ?? null;
    const trigDir = row.trigger?.dir ?? null;
    const deepSide = row.deepEnsemble?.side;

    let verdict = '✅ SAFE';
    const reasons = [];

    // Direction mismatch check
    if (side && ctxDir && trigDir && ctxDir !== 0 && trigDir !== 0 && ctxDir !== trigDir) {
      verdict = '⛔ BLOCKED';
      reasons.push('context TF vs trigger TF opposite');
    }

    // Deep ensemble mismatch
    if (side && deepSide && deepSide !== side) {
      verdict = '⛔ BLOCKED';
      reasons.push(`deep ensemble says ${deepSide} but MTF says ${side}`);
    }

    // Trap/wall veto
    if (row.trapVeto) { verdict = '⛔ BLOCKED'; reasons.push('trap veto'); }
    if (row.zoneWallVeto) { verdict = '⛔ BLOCKED'; reasons.push('zone wall veto'); }

    // Score too low
    if ((row.superScore ?? 0) < 50) { verdict = '⚠ WEAK'; reasons.push(`score ${row.superScore} < 50`); }

    if (reasons.length === 0) {
      console.log(`   ${sym}: ${verdict} — side=${side} score=${row.superScore} trigger=${row.triggerFired ? 'FIRED' : 'pending'}`);
    } else {
      console.log(`   ${sym}: ${verdict} — ${reasons.join(', ')}`);
    }
  }

  console.log('\n========================================');
  console.log('  DIAGNOSTIC COMPLETE');
  console.log('========================================\n');
}

main().catch(e => {
  console.error('DIAG ERROR:', e);
  process.exit(1);
});
