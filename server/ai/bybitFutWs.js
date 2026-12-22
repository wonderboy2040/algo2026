// ============================================================
// server/ai/bybitFutWs.js — v21.54.2 ULTRA-FAST FUTURES WS FEED
// ------------------------------------------------------------
// Why: CoinDCX's futures Socket.IO feed is connected but delivering zero
// attributable ticks (domains.fut:0), and Binance's fstream WS is unreachable
// from this host. The old fallback was REST every ~0.7–5s, so FUT_/board
// prices were seconds stale.
//
// Bybit's public linear USDT-perp WebSocket (wss://stream.bybit.com/v5/public/linear)
// is reachable from this host and pushes `tickers.<BASE>USDT` every ~100ms
// while trading is active (verified live: ~10 updates/sec for BTC, deltas
// carry lastPrice only when it changes, snapshots carry the full row).
//
// Every landed lastPrice:
//   • mergeFutBook(...) with source 'bybit-fut-ws' → futBookSnapshot() and
//     fetchFuturesPrices() leg 2 serve sub-second rows to the board/auto engine.
//   • setTick('FUT_<BASE>', ..., 'bybit-fut-ws') → /api/stream SSE pushes the
//     tick (the SSE wire already has a 100ms fast-key cap), signalRecheck reacts.
//
// Honest label: source is always `bybit-fut-ws` (never coindcx-*). If Bybit WS
// is unreachable the module backs off and the existing REST chain keeps serving.
// ============================================================
import WebSocket from 'ws';
import { recentTrade, acceptBybitTrade } from './cxTrades.js';
import { setTick } from '../liveFeed.js';
import { mergeFutBook, futBookRow } from './cxBookState.js';
const CX_PRIORITY_MS = 3_000; // live CoinDCX book print owns display while fresh

const BYBIT_FUT_WS_URL = 'wss://stream.bybit.com/v5/public/linear';
const PING_MS = 15_000;
const SILENT_KILL_MS = 45_000;
const CONNECT_TIMEOUT_MS = 8_000;
const FRESH_MS = 5_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const HARD_FAIL_LIMIT = 5;
const HARD_FAIL_COOLDOWN_MS = 60_000;
const MAX_SYMBOLS = 120;
// v21.54.3: XAUUSDT/XAGUSDT live-verified on Bybit linear too — include them
// so gold/silver get the same instant fallback when CoinDCX's book print is
// stale (CoinDCX still owns display while its own tick is fresh).
const NON_BYBIT_BASES = new Set();

const _desired = new Set();       // BASE names requested
const _subscribed = new Set();    // BASE names sent to the live socket
const _byBase = new Map();        // BASE -> merged ticker fields
let _ws = null;
let _connecting = false;
let _reconnectTimer = null;
let _pingTimer = null;
let _silentTimer = null;
let _failStreak = 0;
let _disabledUntil = 0;
let _lastTickAt = 0;              // last real lastPrice tick (health proof)
let _lastMsgAt = 0;               // last frame of any kind (liveness)
let _lastOpenedAt = 0;
let _lastError = '';
let _msgs = 0;
let _enabled = true;
let _wsFactory = null;
const _nowFn = () => Date.now();

function _normBase(raw) {
  return String(raw || '').trim().toUpperCase().replace(/^(B-|FUT_)/, '').replace(/[_-]?(USDT|USDC|USD)$/, '');
}
function _validBase(base) {
  return /^[A-Z0-9]{2,15}$/.test(base) && !NON_BYBIT_BASES.has(base);
}

/**
 * Ensure these bases are subscribed on the Bybit linear ticker socket.
 * Idempotent; starts the socket on first use. Returns the desired list.
 */
export function ensureBybitFutSubscribed(bases = []) {
  const fresh = [];
  for (const raw of Array.isArray(bases) ? bases : []) {
    const base = _normBase(raw);
    if (!_validBase(base)) continue;
    if (_desired.has(base)) continue;
    if (_desired.size >= MAX_SYMBOLS) break;
    _desired.add(base);
    fresh.push(base);
  }
  if (!_enabled || _desired.size === 0) return [..._desired];
  if (_ws && _ws.readyState === 1 && fresh.length) {
    _subscribeMany(fresh);
  } else if (!_ws && !_connecting) {
    // New symbols arrived while disconnected (or before first start).
    if (_reconnectTimer) { /* reconnect already scheduled with fresh desired set */ }
    else _start();
  }
  return [..._desired];
}

// Bybit v5 caps one subscribe request at 10 args; batch in tens so a full
// 50-symbol crypto board is 5 control frames at open, not 50 rapid frames.
function _subscribeMany(bases) {
  if (!_ws || _ws.readyState !== 1) return;
  const args = [];
  for (const base of bases) {
    if (_subscribed.has(base)) continue;
    args.push(`tickers.${base}USDT`);
    _subscribed.add(base);
  }
  for (let i = 0; i < args.length; i += 10) {
    const chunk = args.slice(i, i + 10);
    try {
      _ws.send(JSON.stringify({ op: 'subscribe', args: chunk }));
    } catch (e) { _lastError = String(e?.message || e).slice(0, 160); }
  }
}

function _subscribeAll() {
  _subscribed.clear();
  _subscribeMany([..._desired]);
}

function _clearTimers() {
  if (_pingTimer) { clearInterval(_pingTimer); _pingTimer = null; }
  if (_silentTimer) { clearInterval(_silentTimer); _silentTimer = null; }
}

function _detachSocket(ws) {
  if (!ws) return;
  try { ws.removeAllListeners?.(); } catch { /* noop */ }
  try { ws.terminate?.(); } catch { /* noop */ }
}

function _start() {
  if (!_enabled || _ws || _connecting || _desired.size === 0) return;
  const now = _nowFn();
  if (now < _disabledUntil) {
    _scheduleReconnect(Math.max(50, _disabledUntil - now));
    return;
  }
  _connecting = true;
  let ws;
  try {
    ws = typeof _wsFactory === 'function'
      ? _wsFactory(BYBIT_FUT_WS_URL)
      : new WebSocket(BYBIT_FUT_WS_URL, { handshakeTimeout: CONNECT_TIMEOUT_MS, perMessageDeflate: false });
  } catch (e) {
    _connecting = false;
    _onSocketDown(null, e);
    return;
  }
  _ws = ws;
  let opened = false;
  ws.on('open', () => {
    if (_ws !== ws) return;
    opened = true;
    _connecting = false;
    _failStreak = 0;
    _lastOpenedAt = _nowFn();
    _lastMsgAt = _lastOpenedAt;
    _lastError = '';
    _subscribeAll();
    _clearTimers();
    _pingTimer = setInterval(() => {
      if (_ws !== ws || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify({ op: 'ping' })); } catch { /* close handler reconnects */ }
    }, PING_MS);
    if (typeof _pingTimer.unref === 'function') _pingTimer.unref();
    _silentTimer = setInterval(() => {
      if (_ws !== ws || ws.readyState !== 1) return;
      if (_nowFn() - _lastMsgAt > SILENT_KILL_MS) {
        _lastError = 'silent-watchdog';
        try { ws.terminate(); } catch { /* noop */ }
      }
    }, 10_000);
    if (typeof _silentTimer.unref === 'function') _silentTimer.unref();
  });
  ws.on('message', (buf) => {
    if (_ws !== ws) return;
    _onMessage(buf);
  });
  ws.on('pong', () => { if (_ws === ws) _lastMsgAt = _nowFn(); });
  ws.on('error', (e) => {
    if (_ws !== ws) return;
    _lastError = String(e?.message || e).slice(0, 160);
    // A failed handshake never fires 'close' on every ws build — force it.
    if (!opened && ws.readyState !== 1) { try { ws.terminate(); } catch { /* noop */ } }
  });
  ws.on('close', () => {
    if (_ws !== ws) return;
    const wasOpen = opened;
    _ws = null;
    _connecting = false;
    _subscribed.clear();
    _clearTimers();
    _onSocketDown(wasOpen);
  });
  // Belt-and-braces handshake timeout (some fake sockets never emit close).
  const t = setTimeout(() => {
    if (_ws === ws && !opened && ws.readyState !== 1) {
      _lastError = 'connect-timeout';
      try { ws.terminate(); } catch { /* noop */ }
    }
  }, CONNECT_TIMEOUT_MS + 500);
  if (typeof t.unref === 'function') t.unref();
}

function _onSocketDown(wasOpen, err = null) {
  if (err) _lastError = String(err?.message || err).slice(0, 160);
  _connecting = false;
  _subscribed.clear();
  _clearTimers();
  if (wasOpen) {
    // Clean drop after data flowed — reconnect fast.
    _scheduleReconnect(500);
    return;
  }
  _failStreak += 1;
  if (_failStreak >= HARD_FAIL_LIMIT) {
    _disabledUntil = _nowFn() + HARD_FAIL_COOLDOWN_MS;
    _failStreak = 0;
    _scheduleReconnect(HARD_FAIL_COOLDOWN_MS);
    return;
  }
  _scheduleReconnect(Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.max(0, _failStreak - 1))));
}

function _scheduleReconnect(ms) {
  if (!_enabled || _desired.size === 0) return;
  if (_reconnectTimer) return;
  const delay = Math.max(50, Number(ms) || RECONNECT_BASE_MS);
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    if (!_enabled || _desired.size === 0) return;
    _start();
  }, delay);
  if (typeof _reconnectTimer.unref === 'function') _reconnectTimer.unref();
}

function _num(v) {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
}

function _onMessage(buf) {
  _lastMsgAt = _nowFn();
  let j;
  try { j = JSON.parse(typeof buf === 'string' ? buf : buf.toString()); } catch { return; }
  if (!j || typeof j !== 'object') return;
  if (j.op === 'pong') return;
  const topic = typeof j.topic === 'string' ? j.topic : '';
  const m = topic.match(/^tickers\.([A-Z0-9]{2,15})USDT$/);
  if (!m || !j.data || typeof j.data !== 'object') {
    if (j.success === false && j.ret_msg) _lastError = `subscribe: ${String(j.ret_msg).slice(0, 120)}`;
    return;
  }
  const base = m[1];
  if (!_desired.has(base)) return;
  const d = j.data;
  const prev = _byBase.get(base) || {};
  const next = { ...prev };
  let hasLast = false;
  if (d.lastPrice != null) {
    const p = _num(d.lastPrice);
    if (p > 0) { next.last = p; hasLast = true; }
  }
  if (d.markPrice != null) { const p = _num(d.markPrice); if (p > 0) next.mark = p; }
  if (d.price24hPcnt != null) {
    const pc = _num(d.price24hPcnt);
    if (Number.isFinite(pc)) next.changePct = pc * 100;
  }
  if (d.highPrice24h != null) { const h = _num(d.highPrice24h); if (h > 0) next.high = h; }
  if (d.lowPrice24h != null) { const l = _num(d.lowPrice24h); if (l > 0) next.low = l; }
  if (d.volume24h != null) { const v = _num(d.volume24h); if (v >= 0) next.volume = v; }
  next.ts = _num(d.ts) || _num(j.ts) || _nowFn();
  _byBase.set(base, next);
  if (!(next.last > 0)) return;
  const chg = Number(next.changePct) || 0;
  // v21.54.3 [COINDCX PRICE MATCH]: while the official CoinDCX book has a
  // fresh print for this pair, displayed LTP must match CoinDCX — Bybit WS
  // only fills in when CoinDCX is dark/stale (>3s) or not subscribed. The
  // internal _byBase cache stays warm so failover is instant.
  if (hasLast) _lastTickAt = _nowFn();
  const cxRow = futBookRow(`B-${base}_USDT`);
  const cxFresh = !!cxRow && cxRow.source === 'ws-book' && (_nowFn() - Number(cxRow.at || 0)) < CX_PRIORITY_MS;
  // v21.55.3 [CHART FEED BEFORE CX-FRESH GATE]: the trade-bar feed is
  // the forming-bar source for cxFutOverlayCandles — it must land even
  // when CoinDCX's own book print is fresh (that only guards the
  // DISPLAYED LTP, not the chart's high/low envelope). Skipping here
  // left the chart on the REST anchor whenever CoinDCX printed first.
  // Guarded: acceptBybitTrade no-ops for unwatched pairs and rejects
  // stale/out-of-order prints, so a busy chart can never be poisoned.
  if (hasLast) {
    try { acceptBybitTrade(`B-${base}_USDT`, next.last, next.ts, _nowFn()); } catch { /* non-fatal */ }
  }
  if (cxFresh || recentTrade(`B-${base}_USDT`, _nowFn())) return;
  // Shared book: keep `at` fresh on every frame (heartbeat), even when the
  // delta only moved bid/ask/volume. futBookSnapshot() serves these rows.
  mergeFutBook({
    [`B-${base}_USDT`]: {
      ls: next.last,
      mp: next.mark || next.last,
      pc: chg,
      v: next.volume || 0,
    },
  }, next.ts, { source: 'bybit-fut-ws' });
  // liveFeed: only a real lastPrice frame moves the tick (a volume-only delta
  // is not a new price). Snapshots and price-changing deltas land here.
  if (hasLast) {
    _msgs += 1;
    // (trade-bar feed lives above the CoinDCX-fresh gate — see
    // v21.55.3 note there; feeding here too would be a no-op duplicate)
    setTick(`FUT_${base}`, {
      price: next.last,
      change: chg,
      high: next.high > 0 ? next.high : next.last,
      low: next.low > 0 ? next.low : next.last,
      volume: next.volume || 0,
      time: next.ts,
      exchangeTime: next.ts,
      prevClose: chg > -100 ? next.last / (1 + chg / 100) : undefined,
    }, 'bybit-fut-ws');
  }
}

/** Sub-second FUT coverage live? (a real bybit-fut-ws lastPrice tick < 5s old + socket open) */
export function bybitFutHealthy() {
  return !!_ws && _ws.readyState === 1 && _lastTickAt > 0 && (_nowFn() - _lastTickAt) < FRESH_MS;
}

/** Status snapshot for cxRtWsStatus()/feed-status/health. */
export function bybitFutStatus() {
  const now = _nowFn();
  return {
    enabled: _enabled,
    connected: !!_ws && _ws.readyState === 1,
    healthy: bybitFutHealthy(),
    lastTickAt: _lastTickAt || null,
    lastMsgAt: _lastMsgAt || null,
    openedAt: _lastOpenedAt || null,
    msgs: _msgs,
    subscribed: _subscribed.size,
    universe: _desired.size,
    failStreak: _failStreak,
    cooldownRemainMs: now < _disabledUntil ? (_disabledUntil - now) : 0,
    lastError: _lastError || null,
    url: BYBIT_FUT_WS_URL,
    source: 'bybit-fut-ws',
  };
}

// ---------------- test hooks ----------------
export function _setBybitFutWsFactoryForTest(fn) { _wsFactory = fn || null; }
export function _setBybitFutWsEnabledForTest(v) { _enabled = !!v; }
export function _feedBybitMessageForTest(obj) { _onMessage(typeof obj === 'string' ? obj : JSON.stringify(obj)); }
export function _resetBybitFutWsForTest() {
  _enabled = false;
  if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
  _clearTimers();
  const ws = _ws;
  _ws = null;
  _connecting = false;
  _detachSocket(ws);
  _desired.clear();
  _subscribed.clear();
  _byBase.clear();
  _wsFactory = null;
  _failStreak = 0;
  _disabledUntil = 0;
  _lastTickAt = 0;
  _lastMsgAt = 0;
  _lastOpenedAt = 0;
  _lastError = '';
  _msgs = 0;
}
