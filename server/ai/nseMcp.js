// ============================================================
// server/ai/nseMcp.js — OFFICIAL NSE MCP CLIENT (no API key)
// ------------------------------------------------------------
// Two public MCP servers (stateless JSON-RPC over HTTP POST):
//   • https://mcp.nseindia.in/bhavcopy/cm/mcp
//       Historical daily OHLCV (Bhavcopy) — get_index_history
//       (NIFTY 50, 2-year hot window, chunked via next_end_date),
//       get_stock_history, get_index_snapshot, …
 //   • https://mcp.nseindia.in/cmmkt/mcp
//       Live cash-market: cm_get_index_quote, cm_get_live_indices
//       (refresh ~1 min), gainers/losers, stock quotes.
// No API key required. Bot Lab uses bhavcopy daily as the
// PRIMARY daily source for NIFTY (Yahoo fallback); cmmkt for
// the live NIFTY quote chip. SENSEX is a BSE index — no
// Bhavcopy coverage, so it stays on Yahoo (honest).
// ============================================================
export const NSE_MCP_BHAVCOPY = 'https://mcp.nseindia.in/bhavcopy/cm/mcp';
export const NSE_MCP_CMMKT = 'https://mcp.nseindia.in/cmmkt/mcp';

// Index display name (as NSE returns it) per Bot Lab symbol.
export const NSE_MCP_INDEX_NAME = { NIFTY: 'NIFTY 50', SENSEX: null };

let _id = 0;
async function _rpc(url, method, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++_id, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw Object.assign(new Error(`NSE MCP HTTP ${r.status}`), { status: r.status });
  const j = await r.json();
  if (j.error) throw new Error(`NSE MCP error: ${j.error.message || JSON.stringify(j.error).slice(0, 120)}`);
  return j.result;
}

// Single-flight initialize: parallel tool calls share ONE handshake.
// Without this, 6 concurrent calls fire 6 initialize waves and trip the
// circuit breaker instantly (runtimeFreezeAndMcpFixes regression test).
let _initialized = false;
let _sessionInflight = null;
async function _ensureSession(url) {
  if (_initialized) return true;
  if (!nseMcpHealth().available) return false;
  if (_sessionInflight) return _sessionInflight;
  _sessionInflight = (async () => {
    try {
      await _rpc(url, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'SmartAI-Trading-Suite', version: '21.54.0' },
      });
      _initialized = true;
      __noteNseMcpSuccess();
      return true;
    } catch {
      _initialized = false;
      __noteNseMcpFail();
      return false;
    } finally {
      _sessionInflight = null;
    }
  })();
  return _sessionInflight;
}

export async function mcpCallTool(url, name, args) {
  const res = await _rpc(url, 'tools/call', { name, arguments: args });
  const text = res?.content?.find((c) => c.type === 'text')?.text;
  if (text == null) throw new Error(`MCP tool ${name} returned no text`);
  return JSON.parse(text);
}

const _istMidnightMs = (dateStr) => {
  // 'YYYY-MM-DD' IST midnight → UTC ms
  return Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10)) - 5.5 * 3600_000;
};

export async function fetchNseMcpDaily(symbol) {
  const u = String(symbol || '').toUpperCase();
  const indexName = NSE_MCP_INDEX_NAME[u];
  if (!indexName) return null;
  // Chunked: each call returns ≤12 months + next_end_date. Walk
  // back until error/empty (server caps at ~2y, 2024-10-07).
  const all = [];
  let endDate = new Date(Date.now()).toISOString().slice(0, 10);
  for (let chunk = 0; chunk < 4; chunk++) {
    const payload = await mcpCallTool(NSE_MCP_BHAVCOPY, 'get_index_history', { indexName, months: 12, endDate }).catch(() => null);
    if (!payload || payload.error || !Array.isArray(payload.data) || !payload.data.length) break;
    for (const row of payload.data) {
      if (!row?.date || !(row.close > 0)) continue;
      all.push({
        time: _istMidnightMs(row.date),
        open: Number(row.open), high: Number(row.high), low: Number(row.low),
        close: Number(row.close), volume: Number(row.volume) || 0,
      });
    }
    if (!payload.next_end_date || payload.next_end_date >= endDate) break;
    endDate = payload.next_end_date;
  }
  const bars = [...new Map(all.map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time);
  return bars.length >= 60 ? bars : null;
}

export async function fetchNseMcpLiveIndex(indexName = 'NIFTY 50') {
  try {
    const payload = await mcpCallTool(NSE_MCP_CMMKT, 'cm_get_index_quote', { indexName });
    if (payload?.error) return null;
    return payload;
  } catch { return null; }
}

// ---- Circuit breaker (restored from the pre-rewrite client) ----
// The rewrite dropped the breaker that nseIndiaCandles gates on
// (`nseMcpHealth().available` is read synchronously there). Without it,
// every caller retried a dead MCP endpoint on every tick. Same semantics
// as before: 2 consecutive fails open the breaker; backoff escalates
// 60s -> 300s -> 900s -> 1800s (capped); a success resets to 60s.
export const NSE_MCP_BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 1_800_000];
const BREAKER_FAILS = 2;
const _breaker = { fails: 0, openedAt: 0, backoffMs: NSE_MCP_BACKOFF_STEPS_MS[0] };
let _mcpState = { ok: true, lastFailAt: null, lastSuccessAt: null, failures: 0 };

export function __resetNseMcpForTests() {
  _breaker.fails = 0;
  _breaker.openedAt = 0;
  _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[0];
  _mcpState = { ok: true, lastFailAt: null, lastSuccessAt: null, failures: 0 };
  _initialized = false;
  _sessionInflight = null;
}

export function __noteNseMcpFail() {
  _breaker.fails++;
  _mcpState = { ..._mcpState, ok: false, lastFailAt: Date.now(), failures: _breaker.fails };
  if (_breaker.fails >= BREAKER_FAILS) {
    const stepIdx = Math.min(_breaker.fails - BREAKER_FAILS, NSE_MCP_BACKOFF_STEPS_MS.length - 1);
    _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[stepIdx];
    _breaker.openedAt = Date.now();
  }
}

export function __noteNseMcpSuccess() {
  _breaker.fails = 0;
  _breaker.openedAt = 0;
  _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[0];
  _mcpState = { ..._mcpState, ok: true, lastSuccessAt: Date.now(), failures: 0 };
}

// Synchronous breaker view for callers (nseIndiaCandles). The async
// probe below stays for the HTTP health endpoint.
export function nseMcpHealth() {
  const now = Date.now();
  const isOpen = _breaker.fails >= BREAKER_FAILS && now - _breaker.openedAt < _breaker.backoffMs;
  return {
    available: !isOpen,
    fails: _breaker.fails,
    backoffMs: _breaker.backoffMs,
    ..._mcpState,
  };
}

export async function nseMcpProbe() {
  const t0 = Date.now();
  const [bhav, cmmkt] = await Promise.all([
    _rpc(NSE_MCP_BHAVCOPY, 'tools/list', {}).then(() => true).catch(() => false),
    _rpc(NSE_MCP_CMMKT, 'tools/list', {}).then(() => true).catch(() => false),
  ]);
  return { bhavcopy: bhav, cmmkt, ms: Date.now() - t0, at: new Date().toISOString() };
}

export function nseMcpState() { return { ..._mcpState }; }

// Generic tool caller — `nse_candles`/`nse_quote`/`nse_scanner` style
// names map to the real Bhavcopy/CMMKT tools; unknown names pass
// through to Bhavcopy so the caller gets an honest error instead
// of a silent stub.
const _TOOL_ROUTE = {
  nse_candles: { url: NSE_MCP_BHAVCOPY, name: 'get_index_history' },
  nse_quote: { url: NSE_MCP_CMMKT, name: 'cm_get_stock_quote' },
  nse_scanner: { url: NSE_MCP_CMMKT, name: 'cm_get_equity_stocks' },
};
export async function callNseMcpTool(name, args = {}, ttlMs = 0) {
  void ttlMs;
  // Breaker open: fail fast (null) — never hammer a dead endpoint, and
  // never throw into callers that treat a null as "try next source".
  if (!nseMcpHealth().available) return null;
  const route = _TOOL_ROUTE[name] || { url: NSE_MCP_BHAVCOPY, name };
  // One shared initialize per server; parallel callers coalesce here.
  if (!(await _ensureSession(route.url))) return null;
  try {
    const out = await mcpCallTool(route.url, route.name, args);
    __noteNseMcpSuccess();
    return out;
  } catch (e) {
    __noteNseMcpFail();
    // AbortError (timeout) must not double-retry: one attempt, null out.
    return null;
  }
}
