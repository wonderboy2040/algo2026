import { readFileSync, writeFileSync } from 'fs';
const p = new URL('../src/components/aitrading/SignalCard.tsx', import.meta.url);
let s = readFileSync(p, 'utf8');
const c = (re) => (s.match(re) || []).length;

s = s
  .replace(/⚠ QUORUM/g, 'QUORUM')
  .replace('label: \'🔒 SL FLOORED\'', "label: 'SL FLOORED'")
  .replace(/🇮🇳 NSE TRADE SLIP —/g, 'NSE trade slip —')
  .replace(/📋 TRADE SLIP — MANUAL BROKER FLOW \(NSE\)/g, 'Trade slip — manual broker flow (NSE)')
  .replace(/⚡ LIVE order executed/g, 'Live order executed')
  .replace(/🚀 SIMPLE TRADE TICKET —/g, 'Simple trade ticket —')
  .replace(/⚡ LIVE EXECUTE/g, 'LIVE EXECUTE')
  .replace(/⚡ EXECUTE LIVE/g, 'EXECUTE LIVE')
  .replace(/✅ Liquidation/g, 'Liquidation')
  .replace(/shadow-\[0_0_10px_rgba\(34,211,238,0\.25\)\]/g, '')
  .replace(/font-black/g, 'font-semibold');

// leftover 🔒 chips (SL FLOORED / SWING SL / ATR SL already cleaned) — any remaining 🔒 in a label
s = s.replace(/🔒 /g, '');

const before = c(/[🚀🔥💰📈📉🏆❌🟢🔴🔓🔬🌞🌙🤖🇮🇳₿✨⚡🛡⏳🚨]/g);
writeFileSync(p, s);
console.log('SignalCard: decorative emoji before', before, '→ after', c(/[🚀🔥💰📈📉🏆❌🟢🔴🔓🔬🌞🌙🤖🇮🇳₿✨⚡🛡⏳🚨]/g));
