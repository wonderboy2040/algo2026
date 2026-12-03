// Bounded-poll: watch the MTF auto-lane for a PAKKA signal maturing and the
// auto-lane placing a LIVE trade on it. One status fetch per round; emit
// clean events; exit on TRADE-PLACED or window expiry.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8');
const m = env.match(/^API_TOKEN=(.+)\r?$/m);
const token = (m ? m[1] : '').trim();
const H = { Authorization: 'Bearer ' + token };

const STATUS = 'http://localhost:8080/api/ai/mtf-auto/status';
const BOARD = 'http://localhost:8080/api/ai/mtf-board?market=CRYPTO&limit=60';

const ROUNDS = 40;          // 40 x 30s = 20 min window (bounded)
const SLEEP_MS = 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const r = await fetch(url, { headers: H, signal: AbortSignal.timeout(15000) });
  return r.json();
}

// A PAKKA-eligible candidate = directionVerified + triggerFired + STRONG/ELITE
// + score>=75 + no trap/zone/counter-trend. This is exactly what the auto-lane
// will open a live trade on.
function pakkaCandidates(b) {
  const out = [];
  for (const s of (b.signals || [])) {
    if (!s.ok) continue;
    const a = s.autoTrade || {};
    const tier = (s.super && s.super.tier) || (s.superIntel && s.superIntel.tier) || '';
    const sc = Number(s.superScore != null ? s.superScore : s.confluenceScore);
    const eligible =
      a.verified === true && a.triggerFired === true &&
      (tier === 'STRONG' || tier === 'ELITE') &&
      sc >= 75 &&
      !a.trapVeto && !a.zoneWallVeto && !(s.counterTrend === true);
    if (eligible) out.push({ sym: s.symbol, side: s.side, tier, sc });
  }
  return out;
}

let seenOpen = new Set();
let serverUp = false;

for (let round = 1; round <= ROUNDS; round++) {
  let st = null;
  try { st = await get(STATUS); } catch { st = null; }
  if (st && st.error) { console.log(`[poll ${round}/${ROUNDS}] status auth/err: ${JSON.stringify(st.error)}`); await sleep(SLEEP_MS); continue; }

  // server up marker
  if (st && st.ok !== false && st.executionMode != null) {
    if (!serverUp) { console.log(`[poll] server OK · v${st._v || ''} · executionMode=${st.executionMode} · open=${st.openCount}`); serverUp = true; }
  }

  // 1) Did the auto-lane just place a trade? (lastTick.opened is non-empty & new)
  let opened = st ? (st.lastTick && st.lastTick.opened) || [] : [];
  const newTrades = opened.filter((o) => {
    const k = typeof o === 'string' ? o : (o && (o.symbol || o.id)) || JSON.stringify(o);
    return !seenOpen.has(k);
  });
  if (newTrades.length > 0) {
    for (const o of newTrades) {
      const k = typeof o === 'string' ? o : (o && (o.symbol || o.id));
      seenOpen.add(k);
      const detail = typeof o === 'string' ? o : JSON.stringify(o);
      console.log(`TRADE-PLACED: ${detail}`);
    }
    // pull the open book for entry/SL/TP details
    try {
      const st2 = await get(STATUS);
      const book = (st2.book || []).filter((t) => ['OPEN', 'PARTIAL'].includes(t.status));
      for (const t of book) {
        console.log(`OPEN-BOOK: ${t.symbol} ${t.side} mode=${t.executionMode || st2.executionMode} entry=${t.entry} SL=${t.stopLoss} T1=${t.t1} T2=${t.t2} qty=${t.qty}`);
      }
      console.log(`TRADE-PLACED-CONFIRMED openCount=${st2.openCount} → window complete, exiting`);
    } catch {}
    process.exit(0);
  }

  // 2) PAKKA precursor on the board?
  let b = null;
  try { b = await get(BOARD); } catch {}
  if (b && b.ok) {
    const pc = pakkaCandidates(b);
    if (pc.length > 0) {
      console.log(`PAKKA-CANDIDATE: ${pc.map((p) => `${p.sym} ${p.side} (${p.tier} ${p.sc})`).join(', ')} → auto-lane should open on next tick`);
    }
  }

  // 3) periodic wait marker every 5 rounds with the top skip reason
  if (round % 5 === 0) {
    const skip = st && st.lastTick && st.lastTick.skipped ? st.lastTick.skipped.find((s) => /CRYPTO/i.test(s)) || st.lastTick.skipped[0] : '(no skip data)';
    console.log(`[wait ${round}/${ROUNDS}] ${skip}`);
  }

  await sleep(SLEEP_MS);
}

console.log(`WINDOW-EXPIRED: no PAKKA live trade placed in ${ROUNDS} rounds (${(ROUNDS * SLEEP_MS / 60000).toFixed(0)} min) — auto-lane kept skipping non-PAKKA candidates`);
process.exit(0);
