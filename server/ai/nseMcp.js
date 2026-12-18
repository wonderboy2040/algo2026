// ============================================================
// server/ai/nseMcp.js — NSE MCP Client (nseindia.in/nse-mcp)
// ------------------------------------------------------------
// Connects to NSE's Model Context Protocol server at
// https://www.nseindia.in/nse-mcp for realtime India equity data.
//
// TRANSPORT: MCP Streamable HTTP (JSON-RPC 2.0)
//   POST https://www.nseindia.in/nse-mcp
//   Content-Type: application/json
//   Mcp-Session-Id header for session continuity
//
// TOOLS discovered at runtime via tools/list. Expected capabilities:
//   - NSE/BSE quotes (LTP, change, OHLC)
//   - Candle data (various TFs)
//   - Market status / session info
//   - Option chain (NIFTY/BANKNIFTY)
//
// AUTH: No API key required (public MCP endpoint).
// Rate-limited by NSE — we cache aggressively + circuit-break.
//
// CACHE STRATEGY:
//   - quotes: 3s hot cache (realtime-appropriate)
//   - candles: 60s warm cache (TA doesn't change intra-bar)
//   - tools/list: 10min cold cache
// ============================================================

const NSE_MCP_URL = 'https://mcp.nseindia.in/cmmkt/mcp';
const MCP_TIMEOUT_MS = 6_000;
const TOOLS_TTL = 10 * 60_000;
const WARN_COOLDOWN_MS = 60_000;

let _sessionId = null;
let _sessionInflight = null;
let _initialized = false;
let _rpcSeq = 0;
let _tools = null;
let _toolsAt = 0;
const _toolCache = new Map(); // toolName -> { at, result }
let _lastWarnAt = 0;

function warnOnce(msg, detail) {
  const now = Date.now();
  if (now - _lastWarnAt < WARN_COOLDOWN_MS) return;
  _lastWarnAt = now;
  console.warn(msg, detail);
}

// ---------------- MCP JSON-RPC helpers ----------------

async function mcpCall(method, params = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (_sessionId) headers['Mcp-Session-Id'] = _sessionId;

  const isNotification = String(method).startsWith('notifications/');
  const body = {
    jsonrpc: '2.0',
    // The NSE server rejects a non-integer JSON-RPC id (a Date.now()+random()
    // id came back HTTP 400), so ids are a plain integer sequence; protocol
    // notifications carry no id at all.
    ...(isNotification ? {} : { id: ++_rpcSeq }),
    method,
    params,
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MCP_TIMEOUT_MS);

  try {
    const res = await fetch(NSE_MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    // Capture session ID from response header
    const sid = res.headers.get('mcp-session-id');
    if (sid) _sessionId = sid;

    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    if (data.error) {
      const msg = data.error.message || String(data.error);
      throw new Error(`NSE MCP ${method} error: ${msg}`);
    }
    // The old URL (www.nseindia.in/nse-mcp) is an HTML marketing page, not an
    // MCP endpoint: an HTML answer must fail loudly, never parse as a result.
    if (data && data.raw !== undefined && data.result === undefined) {
      throw new Error(`NSE MCP ${method} returned a non-JSON response (HTTP ${res.status})`);
    }
    return data.result;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------- Session lifecycle ----------------

async function ensureSession() {
  if (_initialized) return true;
  if (!nseMcpHealth().available) return false;
  if (_sessionInflight) return _sessionInflight;
  _sessionInflight = (async () => {
    try {
      const result = await mcpCall('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'SmartAI-Trading-Suite', version: '21.37.0' },
      });
      if (!result) {
        __noteNseMcpFail();
        return false;
      }
      // Keep the Mcp-Session-Id the transport captured from the response
      // header (the standard initialize RESULT has no sessionId field) and
      // remember the handshake separately so a stateless server is not
      // re-initialized on every single tool call.
      _initialized = true;
      try { await mcpCall('notifications/initialized', {}); } catch { /* optional MCP notification */ }
      __noteNseMcpSuccess();
      return true;
    } catch (err) {
      _sessionId = null;
      _initialized = false;
      __noteNseMcpFail();
      warnOnce('[nseMcp] initialize failed:', err.message);
      return false;
    } finally {
      _sessionInflight = null;
    }
  })();
  return _sessionInflight;
}

// ---------------- Tools discovery ----------------

export async function listNseMcpTools(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _tools && now - _toolsAt < TOOLS_TTL) return _tools;
  if (!nseMcpHealth().available) return _tools || null;

  try {
    const sessionOk = await ensureSession();
    if (!sessionOk) return _tools || null;

    const result = await mcpCall('tools/list', {});
    _tools = result?.tools || null;
    _toolsAt = now;
    if (_tools) __noteNseMcpSuccess();
    return _tools;
  } catch (err) {
    __noteNseMcpFail();
    warnOnce('[nseMcp] tools/list failed:', err.message);
    return _tools || null;
  }
}

// ---------------- Tool calls ----------------

// The official cmmkt server names its tools cm_*/nse_*; legacy call sites in
// this app still ask for the old generic names. Map them, and quietly skip
// anything the connected server does not offer (a missing tool is not an
// error to log every minute).
const NSE_TOOL_ALIASES = { nse_quote: 'cm_get_stock_quote' };

export async function callNseMcpTool(toolName, args = {}, ttlMs = 3000) {
  const wantName = NSE_TOOL_ALIASES[toolName] || toolName;
  const cacheKey = `${wantName}:${JSON.stringify(args)}`;
  const now = Date.now();
  const hit = _toolCache.get(cacheKey);
  if (hit && now - hit.at < ttlMs) return hit.result;
  if (!nseMcpHealth().available) return null;

  try {
    const sessionOk = await ensureSession();
    if (!sessionOk) return null;

    const known = await listNseMcpTools();
    if (Array.isArray(known) && !known.some(t => t.name === wantName)) return null;

    const result = await mcpCall('tools/call', {
      name: wantName,
      arguments: args,
    });

    const parsed = _parseToolResult(result);
    __noteNseMcpSuccess();
    _toolCache.set(cacheKey, { at: now, result: parsed });
    if (_toolCache.size > 200) {
      const oldest = _toolCache.keys().next().value;
      if (oldest) _toolCache.delete(oldest);
    }
    return parsed;
  } catch (err) {
    __noteNseMcpFail();
    if (/session|init|404|401|abort/i.test(String(err.message))) { _sessionId = null; _initialized = false; }
    warnOnce(`[nseMcp] tool ${toolName} failed:`, err.message);
    return null;
  }
}

function _parseToolResult(result) {
  if (!result || typeof result !== 'object') return result;

  // MCP tool/call result: { content: [{ type: 'text', text: '...' }] }
  const content = result.content;
  if (Array.isArray(content)) {
    const textParts = [];
    for (const item of content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        textParts.push(item.text);
      } else if (item?.type === 'resource') {
        textParts.push(JSON.stringify(item));
      }
    }
    if (textParts.length === 1) {
      try { return JSON.parse(textParts[0]); }
      catch { return textParts[0]; }
    }
    if (textParts.length > 1) {
      try { return JSON.parse(textParts.join('')); }
      catch { return textParts; }
    }
  }

  // Direct result shape
  if (result.data) return result.data;
  return result;
}

// ---------------- Convenience: quotes ----------------

export async function nseQuote(symbol) {
  return callNseMcpTool('nse_quote', { symbol }, 3000);
}

export async function nseCandles(symbol, timeframe = '15m', limit = 100) {
  return callNseMcpTool('nse_candles', { symbol, timeframe, limit }, 15000);
}

export async function nseMarketStatus() {
  return callNseMcpTool('nse_market_status', {}, 10000);
}

// ---------------- Circuit breaker ----------------

const NSE_MCP_BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 1_800_000];
const _breaker = { fails: 0, openedAt: 0, backoffMs: NSE_MCP_BACKOFF_STEPS_MS[0] };
const BREAKER_FAILS = 2;

export function nseMcpHealth() {
  const now = Date.now();
  const isOpen = _breaker.fails >= BREAKER_FAILS && now - _breaker.openedAt < _breaker.backoffMs;
  return {
    available: !isOpen,
    fails: _breaker.fails,
    backoffMs: _breaker.backoffMs,
    sessionActive: !!_sessionId,
    toolsCached: !!_tools,
    toolsCount: _tools?.length || 0,
  };
}

export function __resetNseMcpForTests() {
  _sessionId = null;
  _sessionInflight = null;
  _initialized = false;
  _rpcSeq = 0;
  _tools = null;
  _toolsAt = 0;
  _toolCache.clear();
  _breaker.fails = 0;
  _breaker.openedAt = 0;
  _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[0];
  _lastWarnAt = 0;
}

// Note failure for circuit breaker
export function __noteNseMcpFail() {
  _breaker.fails++;
  if (_breaker.fails >= BREAKER_FAILS) {
    const stepIdx = Math.min(_breaker.fails - BREAKER_FAILS, NSE_MCP_BACKOFF_STEPS_MS.length - 1);
    _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[stepIdx];
    _breaker.openedAt = Date.now();
  }
}

// Note success resets the breaker
export function __noteNseMcpSuccess() {
  _breaker.fails = 0;
  _breaker.openedAt = 0;
  _breaker.backoffMs = NSE_MCP_BACKOFF_STEPS_MS[0];
}
