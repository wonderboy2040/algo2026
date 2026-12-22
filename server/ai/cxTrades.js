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

/**
 * v21.55.3 [BYBIT FALLBACK PRINT]: CoinDCX's public futures socket
 * delivers ZERO attributable trades in this host's probe (cxRt
 * domains.fut:0 — only the book channel flows), so the 100ms trade-
 * based forming-bar overlay in cxWsCandles.js never fired and charts
 * rode the 30-60s REST anchor instead. Bybit's linear WS (bybitFutWs)
 * is live ~10/s on this host and lands every FUT lastPrice in the
 * shared book — feed those prints into the SAME per-TF trade-bar
 * grids here (pair-keyed, subscription-gated, 5s exchange-time
 * freshness) so the chart overlay has a real live source. Returns
 * the accepted print, or null when the pair is not watched / stale /
 * out-of-order — same guards as acceptTrade.
 */
export function acceptBybitTrade(pair, price, atMs, now = Date.now()) {
  const key = String(pair || '').toUpperCase();
  const entry = pairs.get(key);
  if (!entry) return null;
  const p = Number(price), t = Number(atMs);
  if (!(p > 0) || !Number.isFinite(t) || t <= 0 ||
      t > now + 3000 || now - t > 5000 || t < (entry.last?.atMs || 0)) return null;
  if (entry.last?.atMs === t && entry.last.price === p) return null;
  entry.last = { price: p, atMs: t, receivedAt: now };
  for (const ms of grids) {
    const time = Math.floor(t / ms) * ms;
    const bar = entry.bars.get(ms);
    if (!bar || bar.time !== time) entry.bars.set(ms, { time, open: p, high: p, low: p });
    else { bar.high = Math.max(bar.high, p); bar.low = Math.min(bar.low, p); }
  }
  return { ...entry.last, domain: 'FUT', sym: key.slice(2, -5) };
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
