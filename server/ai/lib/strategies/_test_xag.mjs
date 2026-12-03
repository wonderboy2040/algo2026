import { BTC_STRATEGIES } from '../lib/strategies/btcStrategies.js';
import { ETH_STRATEGIES } from '../lib/strategies/ethStrategies.js';
import { XAU_STRATEGIES } from '../lib/strategies/xauStrategies.js';
import { XAG_STRATEGIES } from '../lib/strategies/xagStrategies.js';
import { evaluateStrategies } from '../lib/strategies/index.js';

const ASSET_STRATEGY_MAP = Object.freeze({
  BTC: BTC_STRATEGIES,
  ETH: ETH_STRATEGIES,
  XAU: XAU_STRATEGIES,
  XAG: XAG_STRATEGIES,
});

function resolveStrategies(symbol) {
  const sym = String(symbol).toUpperCase().trim();
  const direct = ASSET_STRATEGY_MAP[sym];
  if (direct && direct.length) return direct;
  const base = sym.replace(/^B-/, '').replace(/[._-](USDT|USDC|INR|USD|PERP|FUT|COIN)$/, '').replace(/(USDT|USDC|INR)$/, '');
  const mapped = ASSET_STRATEGY_MAP[base];
  if (mapped && mapped.length) return mapped;
  return null;
}

// Use timestamp anchoring so candles fall in NY open window (13-17 UTC)
const now = Date.now();
const nyOpenHour = 13; // UTC start
const baseDayMs = Math.floor(now / 86400000) * 86400000; // start of today UTC
const candles = [];
for (let i = 0; i < 60; i++) {
  // hour buckets: 12,13,14,15,16 UTC (one bar per hour)
  const hourOffset = 12 + (i % 5);
  const dayOffset = Math.floor(i / 5) * 86400000;
  const ts = baseDayMs - (5 - Math.floor(i / 5)) * 86400000 + hourOffset * 3600000;
  const spread = 0.6;
  candles.push({
    open: 22,
    high: 22 + spread,
    low: 22 - spread,
    close: i > 30 ? 22.5 : 21.5, // uptrend to trigger directional strategies
    volume: 1500 + (i > 30 ? 500 : 0),
    ts,
  });
}

for (const sym of ['XAG', 'XAG_USDT', 'B-XAG_USDT']) {
  const r = resolveStrategies(sym);
  console.log(`resolveStrategies("${sym}"):`, r ? `${r.length} strategies (${r[0]?.id})` : 'null');
}

const result = evaluateStrategies(candles, { symbol: 'XAG', market: 'CRYPTO' });
console.log('evaluateStrategies(XAG):');
console.log('  readyCount:', result.readyCount, '| totalStrategies:', result.totalStrategies, '| side:', result.side, '| confidence:', result.confidence);
console.log('  votesFor:', result.votesFor, '| votesAgainst:', result.votesAgainst);
if (result.votes?.length) {
  console.log('  votes:', result.votes.map(v => `${v.id}=${v.dir}/${v.strength.toFixed(2)}`).join(', '));
}
