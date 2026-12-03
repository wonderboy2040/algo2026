// Place a single clean PAPER trade on the top crypto candidate with
// saved levels (plan block), so P/L tracks in the manual-trade monitor.
import fs from 'fs';
import path from 'path';

const env = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8');
const m = env.match(/^API_TOKEN=(.+)\r?$/m);
const token = (m ? m[1] : '').trim();
const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
const API = 'http://localhost:8080';

async function jfetch(path, opts = {}) {
  const r = await fetch(API + path, { ...opts, headers: H });
  let body = null;
  try { body = await r.json(); } catch { try { body = { raw: await r.text() }; } catch { body = { raw: String(r.status) }; } }
  return { status: r.status, body };
}

// 1) find the top usable plan RIGHT NOW
const syms = ['AVAX', 'LINK', 'XRP', 'OP', 'SOL', 'DOGE', 'INJ', 'WLD', 'ARB', 'SUI'];
let best = null;
for (const s of syms) {
  const { body: p } = await jfetch(`/api/ai/trade-plan/${s}?market=CRYPTO&holdMin=45`);
  if (p && p.ok && p.plan && p.plan.entry > 0 && p.plan.stopLoss > 0 && p.plan.t1 > 0) {
    const sc = Number(p.confidence ?? p.superScore ?? 0);
    if (!best || sc > best.sc) best = { sym: s, p, sc };
  }
}
if (!best) {
  console.log('NO usable plans right now (transient board state) — retry in a bit');
  process.exit(1);
}
const { sym, p, sc } = best;
const pl = p.plan;
const side = pl.side === 'SHORT' ? 'SELL' : 'BUY';
console.log(`TOP PLAN: ${sym} ${pl.side} (score ${sc}, grade ${p.grade ?? '-'}) entry=${pl.entry} SL=${pl.stopLoss} T1=${pl.t1} T2=${pl.t2} ltp=${p.ltp}`);

// 2) place one clean paper record with saved levels
const body = {
  symbol: sym, market: 'CRYPTO', side,
  entryPrice: pl.entry, qty: sym === 'AVAX' ? 60 : 50, ltp: p.ltp,
  plan: { entry: pl.entry, stopLoss: pl.stopLoss, target1: pl.t1, target2: pl.t2 },
  signal: {
    side: pl.side, confidence: p.confidence ?? null, grade: p.grade ?? null,
    plan: { entry: pl.entry, stopLoss: pl.stopLoss, target1: pl.t1, target2: pl.t2 },
  },
  note: 'operator-requested PAPER — clean record with saved levels',
};
const reg = await jfetch('/api/manual-trade', { method: 'POST', body: JSON.stringify(body) });
if (!reg.body || reg.body.ok !== true) {
  console.log('REGISTER FAILED:', JSON.stringify(reg.body).slice(0, 300));
  process.exit(1);
}
console.log(`PLACED #${reg.body.trade.id}: ${sym} ${reg.body.trade.side} @${reg.body.trade.entryPrice} qty ${reg.body.trade.qty} (${reg.body.trade.status})`);

// 3) verify the record carries saved levels (P/L tracking needs them)
const list = await jfetch('/api/manual-trades?status=OPEN');
const open = (list.body && list.body.trades) || [];
console.log('OPEN PAPER BOOK:');
for (const t of open) {
  console.log(` #${t.id} ${t.symbol} ${t.side} @${t.entryPrice} | levels: ${JSON.stringify(t.origin?.plan || null)} | LTP: ${t.ltp != null ? t.ltp : 'pending'} | P/L: ${t.pnl != null ? t.pnl : 'pending'}`);
}
