// Paper auto-trade monitor: polls mtf-auto-state.json + /api/ping, prints
// ONLY changes (new entry, exit, server down/stale, config change).
// Run as supervised service: node scripts/paper-monitor.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'server/data/mtf-auto-state.json');
const CFG = path.join(ROOT, 'server/data/mtf-auto-config.json');
const POLL_MS = 20_000;
const STALE_MS = 90_000; // tick older than this = unhealthy

const seen = new Map(); // paperId -> status
let lastCfgUpdatedAt = null;
let lastTickAt = 0;
let lastPingOk = true;

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

async function tick() {
  // health
  let pingOk = false;
  try {
    // 20s: event-loop freeze spikes (4-22s lag) false DOWN alerts na dein;
    // real crash par supervisor ~minutes me restart karta hai, tabhi DOWN report hoga.
    const r = await fetch('http://localhost:8080/api/ping', { signal: AbortSignal.timeout(20000) });
    pingOk = r.ok;
  } catch { pingOk = false; }
  if (pingOk !== lastPingOk) {
    console.log(pingOk ? '[monitor] server UP again' : '[monitor] DOWN — /api/ping unreachable');
    lastPingOk = pingOk;
  }
  if (!pingOk) return;

  const st = readJson(STATE);
  if (!st) { console.log('[monitor] STALE — mtf-auto-state.json unreadable'); return; }
  if (st.lastTick?.at) {
    const age = Date.now() - st.lastTick.at;
    if (age > STALE_MS && st.lastTick.at !== lastTickAt) {
      console.log(`[monitor] STALE tick — lastTick ${Math.round(age / 1000)}s old`);
    }
    lastTickAt = st.lastTick.at;
  }
  for (const b of st.book || []) {
    const prev = seen.get(b.paperId);
    if (prev === undefined) { seen.set(b.paperId, b.status); continue; }
    if (prev !== b.status) {
      seen.set(b.paperId, b.status);
      if (b.status === 'OPEN') console.log(`ENTRY ${b.paperId} ${b.symbol} ${b.side} @ ${b.entry} SL ${b.stopLoss} T1 ${b.t1} score ${b.score} (${b.tier})`);
      else console.log(`EXIT ${b.paperId} ${b.symbol} ${b.side} ${b.closeReason || ''} pnl=${b.pnl ?? '?'} @ ${b.closedAt ? new Date(b.closedAt).toISOString() : '?'}`);
    }
  }
  // seed open book on first run without spam
  for (const b of st.book || []) if (!seen.has(b.paperId)) seen.set(b.paperId, b.status);

  const cfg = readJson(CFG);
  if (cfg?.updatedAt && cfg.updatedAt !== lastCfgUpdatedAt) {
    if (lastCfgUpdatedAt !== null) {
      console.log(`CONFIG changed — minScore=${cfg.minScore} futuresStopMinPct=${cfg.futuresStopMinPct} enabled=${cfg.enabled} mode=${cfg.executionMode} paperDailyLossCapINR=${cfg.paperDailyLossCapINR}`);
    }
    lastCfgUpdatedAt = cfg.updatedAt;
  }
}

console.log('[monitor] started — polling mtf-auto-state.json + /api/ping every 20s');
tick();
setInterval(tick, POLL_MS).unref();
process.stdin.resume();
