// Direct futures prints are opt-in: only the CoinDCX tab owns these channels.
// Store one forming OHLC per timeframe and pair, never an unbounded tick log.
const pairs = new Map();
const grids = [60000, 300000, 900000, 3600000, 14400000, 86400000];
const channel = pair => `${pair}@trades-futures`;
export function watchTrades(fut, glob, io, delta) {
  for (const [list, quote] of [[fut, 'USDT'], [glob, 'USDC']]) {
    for (const raw of list || []) {
      const base = String(raw).trim().toUpperCase();
      if (!/^[A-Z0-9.]{1,24}$/.test(base)) continue;
      const pair = `B-${base}_${quote}`;
      const entry = pairs.get(pair);
      if (!entry && delta > 0) {
        pairs.set(pair, { count: 1, bars: new Map() });
        io?.join(channel(pair));
      } else if (entry) {
        entry.count += delta;
        if (entry.count <= 0) { pairs.delete(pair); io?.leave(channel(pair)); }
      }
    }
  }
}
export function rejoinTrades(io) { for (const pair of pairs.keys()) io.join(channel(pair)); }
export function resetTrades() { pairs.clear(); }
export function recentTrade(pair, now = Date.now()) {
  const t = pairs.get(pair)?.last;
  return t && now - t.receivedAt < 3000 ? t : null;
}
export function tradeBar(pair, ms) { return pairs.get(pair)?.bars.get(ms); }
export function acceptTrade(payload, now, exchangeNow) {
  let d = payload?.data ?? payload;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return null; } }
  const pair = d?.s;
  const entry = pairs.get(pair);
  if (!entry || (d.pr && d.pr !== 'f')) return null;
  if (payload.channelName && payload.channelName !== channel(pair)) return null;
  const price = Number(d.p), atMs = Number(d.T);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(atMs) || atMs <= 0 ||
      atMs > exchangeNow + 3000 || exchangeNow - atMs > 5000 || atMs < (entry.last?.atMs || 0)) return null;
  if (entry.last?.atMs === atMs && entry.last.price === price) return null;
  entry.last = { price, atMs, receivedAt: now };
  for (const ms of grids) {
    const time = Math.floor(atMs / ms) * ms;
    const bar = entry.bars.get(ms);
    if (!bar || bar.time !== time) entry.bars.set(ms, { time, open: price, high: price, low: price });
    else { bar.high = Math.max(bar.high, price); bar.low = Math.min(bar.low, price); }
  }
  return { ...entry.last, domain: pair.endsWith('_USDC') ? 'GLOB' : 'FUT', sym: pair.slice(2, -5) };
}

// One sparse frame per non-empty window. Materialize ages only at dispatch.
export function createTradeBatch(send, enrich, exchangeNow) {
  const pending = new Map();
  const timer = setInterval(() => {
    if (!pending.size) return;
    const now = Date.now(), exchange = exchangeNow();
    const updates = {};
    for (const [key, tick] of pending) updates[key] = enrich(tick, now, exchange);
    pending.clear();
    send(updates);
  }, 100);
  timer.unref?.();
  return {
    push(key, tick) { pending.set(key, tick); },
    stop() { clearInterval(timer); pending.clear(); },
  };
}
