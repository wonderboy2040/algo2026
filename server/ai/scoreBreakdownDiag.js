// ============================================================
// Score Breakdown Diagnostic: component-wise score analysis
// ============================================================
import { getDualMtfBoard } from './mtfDualBoard.js';
import { loadMtfAutoConfig } from './mtfAutoLink.js';

const SYMBOLS = ['BTC', 'ETH', 'XAU', 'XAG'];

async function main() {
  const cfg = loadMtfAutoConfig();
  const [cryptoBoard, metalsBoard] = await Promise.all([
    getDualMtfBoard({ market: 'CRYPTO', mode: cfg.mode, minScore: cfg.minScore, fresh: false }),
    getDualMtfBoard({ market: 'METALS', mode: cfg.mode, minScore: cfg.minScore, fresh: false }),
  ]);

  const allRows = [...(cryptoBoard.rows || []), ...(metalsBoard.rows || []), ...(cryptoBoard.metalsRowsAll || [])];
  const bySym = new Map();
  for (const r of allRows) if (r?.symbol) bySym.set(String(r.symbol).toUpperCase(), r);

  console.log('\n════════════════════════════════════════════════════════════════════════════');
  console.log('  SCORE COMPONENT BREAKDOWN — kon rok raha hai 75+ se');
  console.log('════════════════════════════════════════════════════════════════════════════\n');

  for (const sym of SYMBOLS) {
    const row = bySym.get(sym);
    if (!row || !row.ok) {
      console.log(`\n◆ ${sym}: ❌ row missing/error\n`);
      continue;
    }

    const plan = row.plan || {};
    const context = plan.context || {};
    const trigger = plan.trigger || {};

    console.log(`\n◆ ${sym} [${row.market}] FINAL SCORE=${row.superScore} tier=${row.tier} side=${row.side}`);
    console.log(`   LTP=${row.ltp} | entry=${plan.entry} | SL=${plan.stopLoss} | T1=${plan.t1} | T2=${plan.t2}`);

    // ---- COMPONENT SCORES ----
    console.log(`\n   [COMPONENT INPUTS]`);
    const trendScore = context.score ?? null;
    const trigScore = trigger.score ?? null;
    const planConf = plan.confidence ?? null;
    const adx = context.adx ?? null;
    const costR = plan.costs?.costR ?? null;

    console.log(`     contextTrend (30%): ${trendScore ?? 'null'}`);
    console.log(`     triggerAction (25%): ${trigScore ?? 'null'}`);
    console.log(`     planConfidence (20%): ${planConf ?? 'null'}`);
    console.log(`     extendedBias (15%): ${row.snap?.htfBias ?? '?'} → ${extBiasValue(row)}`);
    console.log(`     boardBase (10%): ${row.boardSig?.superIntel?.aiScore ?? 'null'}`);

    // ---- BONUSES ----
    console.log(`\n   [BONUSES]`);
    const dualAligned = row.dualAligned;
    const earlyIgnition = row.earlyIgnition;
    const svaAct = String(row.boardSig?.verify?.action || row.boardSig?.sva?.action || '').toUpperCase();
    const councilV = String(row.boardSig?.aiCouncil?.verdict || row.boardSig?.aiConfirm?.verdict || '').toUpperCase();

    let bonusTotal = 0;
    if (dualAligned) { console.log(`     +4 dual-TF aligned`); bonusTotal += 4; }
    if (row.tripleAligned) { console.log(`     +2 triple-aligned (1d+4h)`); bonusTotal += 2; }
    if (dualAligned && earlyIgnition) { console.log(`     +5 ultra-fast early ignition`); bonusTotal += 5; }
    if (svaAct === 'CONFIRM' || svaAct === 'STRONG_BUY' || svaAct === 'STRONG_SELL') { console.log(`     +2 SVA ${svaAct}`); bonusTotal += 2; }
    if (councilV === row.side || councilV === 'AGREE' || councilV === 'CONFIRM') { console.log(`     +2 AI Council ${councilV}`); bonusTotal += 2; }
    if (row.strategyConsensus?.ok && row.strategyConsensus.side === row.side) {
      const sb = strategyFitScore(row.strategyConsensus, row.side);
      console.log(`     +${sb} strategy consensus ${row.strategyConsensus.votesFor}/${row.strategyConsensus.readyCount} ${row.strategyConsensus.confidence}%`);
      bonusTotal += sb;
    }
    const wp = row.boardSig?.superIntel?.winProb;
    if (wp?.verdict === 'EDGE') { console.log(`     +3 P(win) EDGE ${wp.pWin}%`); bonusTotal += 3; }
    else if (wp?.verdict === 'NO-EDGE') { console.log(`     -5 P(win) NO-EDGE ${wp.pWin}%`); bonusTotal -= 5; }

    console.log(`     TOTAL BONUSES: +${bonusTotal}`);

    // ---- PENALTIES ----
    console.log(`\n   [PENALTIES / CAPS]`);
    let penaltyTotal = 0;
    let effectiveCap = null;

    const tfFit = plan.tfFit?.verdict;
    if (tfFit === 'MISMATCH') { effectiveCap = 70; console.log(`     TF-fit MISMATCH → cap=70`); }
    else if (tfFit === 'STRETCH') { console.log(`     -6 TF-fit STRETCH`); penaltyTotal += 6; }

    if (plan.counterTrend) {
      effectiveCap = effectiveCap == null ? 74 : Math.min(effectiveCap, 74);
      console.log(`     counterTrend → cap=${effectiveCap}`);
    }

    const counterHtf = row.snap?.htfBias ? (row.snap.htfBias === 'BEARISH' && row.side === 'LONG') || (row.snap.htfBias === 'BULLISH' && row.side === 'SHORT') : false;
    if (counterHtf) {
      penaltyTotal += 10;
      effectiveCap = effectiveCap == null ? 58 : Math.min(effectiveCap, 58);
      console.log(`     -10 counter-HTF → cap=${effectiveCap}`);
    }

    if (trigger.opposingFlow) {
      effectiveCap = effectiveCap == null ? 58 : Math.min(effectiveCap, 58);
      console.log(`     opposingFlow → cap=${effectiveCap}`);
    }
    if (trigger.reversalRisk) {
      penaltyTotal += 10;
      effectiveCap = effectiveCap == null ? 58 : Math.min(effectiveCap, 58);
      console.log(`     -10 reversalRisk → cap=${effectiveCap}`);
    } else if (context.exhausted) {
      penaltyTotal += 8;
      effectiveCap = effectiveCap == null ? 64 : Math.min(effectiveCap, 64);
      console.log(`     -8 exhausted → cap=${effectiveCap}`);
    }

    const trendDir = context.dir ?? null;
    const trigDir = trigger.dir ?? null;
    if (trendDir != null && row.dir !== 0 && trendDir !== row.dir) { console.log(`     -8 deep-TF context opposite`); penaltyTotal += 8; }
    if (row.dir !== 0 && trigDir === -row.dir) { console.log(`     -10 action-TF flow opposite`); penaltyTotal += 10; }
    if (trigger.overextended) { console.log(`     -6 overextended`); penaltyTotal += 6; }
    if (adx != null && adx < 15) { console.log(`     -4 ADX ${Math.round(adx)} weak`); penaltyTotal += 4; }
    if (costR != null && costR > 0.3) { console.log(`     -3 cost ${costR.toFixed(2)}R`); penaltyTotal += 3; }

    if (svaAct === 'AVOID' || svaAct === 'REJECT' || svaAct === 'FLIP') { console.log(`     -6 SVA ${svaAct}`); penaltyTotal += 6; }
    if (councilV === 'AVOID' || councilV === 'DISAGREE' || councilV === 'SKIP') { console.log(`     -5 Council ${councilV}`); penaltyTotal += 5; }

    if (row.strategyConsensus?.ok && row.strategyConsensus.side && row.strategyConsensus.side !== row.side) {
      const sp = strategyFitScore(row.strategyConsensus, row.side);
      if (sp > 0) { console.log(`     -${sp} strategy conflict`); penaltyTotal += sp; }
      if (row.strategyConsensus.confidence >= 75) {
        effectiveCap = effectiveCap == null ? 64 : Math.min(effectiveCap, 64);
        console.log(`     strategy conflict ≥75% → cap=${effectiveCap}`);
      }
    }

    if (row.boardSig?.side && row.side && String(row.boardSig.side).toUpperCase() !== row.side) {
      penaltyTotal += 12;
      effectiveCap = effectiveCap == null ? 64 : Math.min(effectiveCap, 64);
      console.log(`     -12 board opposes → cap=${effectiveCap}`);
    }
    if (row.boardSig?.verify?.finalCall || row.boardSig?.sva?.finalCall) {
      const fc = String(row.boardSig.verify?.finalCall || row.boardSig.sva?.finalCall || '').toUpperCase();
      if (fc && fc !== row.side) { penaltyTotal += 8; effectiveCap = effectiveCap == null ? 64 : Math.min(effectiveCap, 64); console.log(`     -8 SVA flip → cap=${effectiveCap}`); }
    }

    // Direction mismatch
    if (row.directionMismatch) {
      effectiveCap = 50;
      console.log(`     ⛔ HARD BLOCK: direction mismatch → cap=${effectiveCap}`);
    }

    // Trap/zone wall veto (from autoBlockers)
    const blockers = row.autoBlockers || [];
    const trapBlocker = blockers.find(b => /trap/i.test(String(b)));
    const zoneWallBlocker = blockers.find(b => /zone.?wall/i.test(String(b)));
    if (trapBlocker) { console.log(`     -18 trap/liquidity veto (from blockers)`); penaltyTotal += 18; }
    if (zoneWallBlocker) { console.log(`     -12 zone wall veto (from blockers)`); penaltyTotal += 12; }

    console.log(`     TOTAL PENALTIES: -${penaltyTotal}`);
    console.log(`     EFFECTIVE CAP: ${effectiveCap ?? 'none'}`);

    // ---- ESTIMATED SCORE ----
    const rawInputs = [trendScore, trigScore, planConf, extBiasValue(row), row.boardSig?.superIntel?.aiScore].filter(Number.isFinite);
    const rawAvg = rawInputs.length ? rawInputs.reduce((a, b) => a + b, 0) / rawInputs.length : 0;
    const estimated = Math.max(0, Math.min(100, rawAvg + bonusTotal - penaltyTotal));
    const capped = effectiveCap != null ? Math.min(estimated, effectiveCap) : estimated;

    console.log(`\n   [ESTIMATED SCORE]`);
    console.log(`     raw weighted avg ≈ ${rawAvg.toFixed(1)}`);
    console.log(`     + bonuses ${bonusTotal} - penalties ${penaltyTotal} = ${estimated.toFixed(1)}`);
    console.log(`     effective cap ${effectiveCap ?? 'none'} → FINAL ≈ ${capped.toFixed(1)}`);
    console.log(`     actual score = ${row.superScore} | match: ${Math.abs(capped - row.superScore) < 15 ? '✅' : '⚠ estimate rough'}`);

    // ---- MAIN BLOCKERS TO 75+ ----
    console.log(`\n   [ROOT CAUSE — why not 75+]`);
    if (effectiveCap != null && effectiveCap < 75) {
      console.log(`     ⛔ HARD CAP ${effectiveCap} < 75 — score CANNOT reach 75 until cap clears`);
      if (counterHtf) console.log(`       → Fix: 1d+4h HTF bias must align with ${row.side}`);
      if (trigger.opposingFlow) console.log(`       → Fix: action-TF flow must align`);
      if (trigger.reversalRisk) console.log(`       → Fix: reversal wick must clear`);
      if (context.exhausted) console.log(`       → Fix: deep-TF must reset from exhausted`);
      if (plan.counterTrend) console.log(`       → Fix: trend must align with ${row.side}`);
      if (row.directionMismatch) console.log(`       → Fix: context TF (${context.dir > 0 ? 'LONG' : 'SHORT'}) aur trigger TF (${trigger.dir > 0 ? 'LONG' : 'SHORT'}) must align`);
    }
    if (penaltyTotal >= 20) {
      console.log(`     ⚠ heavy penalties ${penaltyTotal} points — multiple quality issues`);
    }
    const missingInputs = [trendScore == null, trigScore == null, planConf == null].filter(Boolean).length;
    if (missingInputs > 0) {
      console.log(`     ⚠ ${missingInputs} component inputs null — score under-weighted`);
    }
    if (trapBlocker) console.log(`     ⚠ liquidity sweep/trap detected — -18 penalty`);
    if (zoneWallBlocker) console.log(`     ⚠ supply/demand zone wall — -12 penalty`);

    // ---- WHAT NEEDS TO HAPPEN ----
    console.log(`\n   [TO REACH 75+]`);
    const needed = 75 - (capped || row.superScore);
    if (needed > 0) {
      console.log(`     need +${needed} points from:`);
      if (trendScore != null && trendScore < 70) console.log(`     • context score ${trendScore} → ${70}+ (+${Math.max(0, 70 - trendScore)} potential)`);
      if (trigScore != null && trigScore < 70) console.log(`     • trigger score ${trigScore} → ${70}+ (+${Math.max(0, 70 - trigScore)} potential)`);
      if (planConf != null && planConf < 70) console.log(`     • plan confidence ${planConf} → ${70}+ (+${Math.max(0, 70 - planConf)} potential)`);
      if (trigger.reversalRisk) console.log(`     • reversalRisk must clear (+10 if clears)`);
      if (context.exhausted) console.log(`     • exhausted must clear (+8)`);
      if (trigger.opposingFlow) console.log(`     • opposingFlow must clear (removes cap 58)`);
      if (plan.counterTrend) console.log(`     • counterTrend must clear (removes cap 74)`);
      if (row.directionMismatch) console.log(`     • directionMismatch must resolve (removes cap 50)`);
    } else {
      console.log(`     ✅ score already ≥ 75 — check triggerFired / directionVerified gates`);
    }
  }

  console.log('\n════════════════════════════════════════════════════════════════════════════\n');
}

function extBiasValue(row) {
  const bias = row.snap?.htfBias;
  if (!bias || !row.side) return '?';
  const aligned = (bias === 'BULLISH' && row.side === 'LONG') || (bias === 'BEARISH' && row.side === 'SHORT');
  return aligned ? '78 (aligned)' : '22 (opposite)';
}

function strategyFitScore(strat, side) {
  if (!strat || !strat.side || !side) return 0;
  if (strat.side === side) return Math.min(8, Math.round((strat.confidence || 0) / 15));
  return Math.min(8, Math.round((strat.confidence || 0) / 15));
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
