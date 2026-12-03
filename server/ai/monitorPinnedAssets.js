// ============================================================
// Continuous Monitor: BTC/ETH/XAU/XAG pinned assets + auto-trigger
// ============================================================
// Usage:
//   node server/ai/monitorPinnedAssets.js [intervalSec]
//
// Default: 10s interval
// Runs continuously, prints status changes + trade-ready alerts
// ============================================================

import { getDualMtfBoard } from './mtfDualBoard.js';
import { dualAutoCandidates } from './mtfDualBoard.js';
import { loadMtfAutoConfig } from './mtfAutoLink.js';

const SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];
const MARKETS = { BTC: 'CRYPTO', ETH: 'CRYPTO', XAU: 'METALS', XAG: 'METALS' };
const INTERVAL = Number(process.argv[2]) || 10;

// Previous state tracking
let prevState = {};

function diffState(sym, row) {
  const key = sym;
  const cur = {
    score: row.superScore ?? null,
    side: row.side ?? null,
    tier: row.tier ?? null,
    pinned: row.pinned ?? false,
    triggerFired: row.triggerFired ?? false,
    blockers: (row.autoBlockers || []).length,
    deep: row.deepEnsemble?.ok ? row.deepEnsemble.side : null,
    finalVerdict: row.finalVerdict?.decision ?? null,
  };
  const prev = prevState[key] || {};
  const changes = [];
  for (const k of Object.keys(cur)) {
    if (cur[k] !== prev[k]) {
      changes.push(`${k}: ${prev[k] ?? '—'} → ${cur[k] ?? '—'}`);
    }
  }
  prevState[key] = cur;
  return { changes, cur };
}

function formatRow(sym, row, changes) {
  const time = new Date().toLocaleTimeString('en-IN', { hour12: false });
  let out = `[${time}] ${sym.padEnd(5)}`;

  if (changes.length) {
    out += ` 🔄 CHANGED: ${changes.join(' | ')}`;
  }

  const score = row.superScore ?? 0;
  const tier = row.tier ?? '—';
  const side = row.side ?? '—';
  const bias = row.bias ?? '—';
  const pinned = row.pinned ? '📌' : '  ';
  const trigger = row.triggerFired ? '🔥' : '⏳';
  const deep = row.deepEnsemble?.ok ? row.deepEnsemble.side ?? '—' : 'warm';
  const fv = row.finalVerdict?.decision ?? '—';

  out += ` | score=${String(score).padStart(3)} tier=${tier.padEnd(8)} side=${side.padStart(6)} bias=${bias.padStart(11)} ${pinned} ${trigger} deep=${String(deep).padStart(8)} fv=${String(fv).padStart(12)}`;

  const blockers = row.autoBlockers || [];
  if (blockers.length) {
    const topBlockers = blockers.slice(0, 3).map(b => {
      if (String(b).includes('HARD BLOCK') || String(b).includes('⛔')) return '⛔';
      if (String(b).includes('trap') || String(b).includes('wall')) return '⚠️';
      return '⚠';
    });
    out += ` | blockers=${blockers.length} ${topBlockers.join('')}`;
  } else {
    out += ` | ✅ no blockers`;
  }

  if (row.plan?.netRR) {
    out += ` | RR T1=${row.plan.netRR.t1?.toFixed(2)} T2=${row.plan.netRR.t2?.toFixed(2)}`;
  }

  return out;
}

async function monitor() {
  const cfg = loadMtfAutoConfig();
  const market = cfg.mode === 'INTRADAY' ? 'CRYPTO' : 'INDIA';

  // Fetch both markets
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
  for (const r of allRows) {
    if (r?.symbol) bySym.set(String(r.symbol).toUpperCase(), r);
  }

  // Check auto-candidates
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

  // Header
  const time = new Date().toLocaleTimeString('en-IN', { hour12: false });
  const header = `\n${'═'.repeat(100)}\n[${time}] 📊 MONITOR CYCLE | pinnedSticky=${cryptoBoard.counts?.pinnedSticky ?? 0} | auto-enabled=${cfg.enabled} | minScore=${cfg.minScore} | fresh=${cryptoBoard.asOf ? new Date(cryptoBoard.asOf).toLocaleTimeString() : '—'}\n${'═'.repeat(100)}`;

  let output = header;
  let alerts = [];

  for (const sym of SYMBOLS) {
    const row = bySym.get(sym);
    if (!row) {
      output += `\n${sym.padEnd(5)} ❌ NOT FOUND`;
      continue;
    }

    const { changes, cur } = diffState(sym, row);
    output += '\n' + formatRow(sym, row, changes);

    // Check if auto-trigger ready
    const c = candidates.find(c => String(c.symbol).toUpperCase() === sym);
    if (c && !c.autoPickBlockers?.length && c.superScore >= 75) {
      const alert = `\n🚨 🚨 🚨 AUTO-TRIGGER READY: ${sym} | score=${c.superScore} side=${c.side} | Entry=${c.plan?.entry} SL=${c.plan?.stopLoss} T1=${c.plan?.t1} T2=${c.plan?.t2}`;
      output += alert;
      alerts.push(alert);
    }

    // Check for significant score changes
    if (changes.some(c => c.startsWith('score:'))) {
      const scoreChange = changes.find(c => c.startsWith('score:'));
      if (scoreChange) {
        const newScore = cur.score;
        if (newScore >= 75) {
          alerts.push(`\n✅ ${sym} crossed 75+ threshold: score=${newScore}`);
        } else if (newScore < 50 && prevState[sym]?.score >= 50) {
          alerts.push(`\n⚠️ ${sym} dropped below 50: score=${newScore}`);
        }
      }
    }

    // Check for trigger fired
    if (cur.triggerFired && !prevState[sym]?.triggerFired) {
      alerts.push(`\n🔥 ${sym} TRIGGER FIRED! side=${cur.side} score=${cur.score}`);
    }

    // Check for blockers clearing
    if (cur.blockers === 0 && prevState[sym]?.blockers > 0) {
      alerts.push(`\n✅ ${sym} all blockers cleared! side=${cur.side} score=${cur.score}`);
    }
  }

  // Auto-candidate summary
  output += '\n' + '─'.repeat(100);
  output += '\n[AUTO-CANDIDATES]';
  for (const sym of SYMBOLS) {
    const c = candidates.find(c => String(c.symbol).toUpperCase() === sym);
    if (!c) {
      output += `\n  ${sym}: not in candidates`;
      continue;
    }
    const blockers = c.autoPickBlockers || [];
    if (blockers.length === 0) {
      output += `\n  ✅ ${sym}: TRIGGER-READY (score=${c.superScore} side=${c.side})`;
    } else {
      output += `\n  ❌ ${sym}: ${blockers[0]}${blockers.length > 1 ? ` +${blockers.length - 1} more` : ''}`;
    }
  }

  // Print everything
  console.log(output);

  // Print alerts prominently
  if (alerts.length) {
    console.log('\n' + '🚨'.repeat(50));
    console.log('ALERTS:');
    alerts.forEach(a => console.log(a));
    console.log('🚨'.repeat(50));
  }
}

async function main() {
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║  📡  PINNED ASSETS MONITOR — BTC/ETH/XAU/XAG           ║');
  console.log(`║  Interval: ${INTERVAL}s | Auto-trade: ON                    ║`);
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('Press Ctrl+C to stop\n');

  // Initial run
  await monitor();

  // Continuous monitoring
  setInterval(async () => {
    try {
      await monitor();
    } catch (e) {
      console.error(`\n[ERROR] Monitor cycle failed: ${e.message}\n`);
    }
  }, INTERVAL * 1000);
}

main().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
