// ============================================================
// server/mcp/luxalgo.js — LUXALGO MCP CLIENT + LOCAL QUANT FALLBACK
// ------------------------------------------------------------
// Connects over Streamable HTTP JSON-RPC 2.0 to the official LuxAlgo
// MCP Server (default https://mcp.luxalgo.com/mcp, configurable via
// LUXALGO_MCP_URL) with strict timeouts and fail-open behavior so an
// unreachable network endpoint can NEVER stall trading loops.
//
// In parallel, exposes curated offline concept catalog + live
// edge-stats / prop-firm-sim / MFE-MAE analytics powered by local
// server/ai/luxalgoQuant.js.
// ============================================================
import {
  analyzeMfeMaeLeakage,
  computeConditionalEdgeStats,
  simulateMonteCarloRisk,
} from '../ai/luxalgoQuant.js';

const DEFAULT_LUXALGO_MCP_URL = 'https://mcp.luxalgo.com/mcp';
const RPC_TIMEOUT_MS = 6_000;
const TOOLS_CACHE_TTL_MS = 10 * 60_000;

let _toolsCache = { at: 0, endpoint: null, tools: null, error: null, mode: 'local-hybrid' };
let _rpcSeq = 1;

export function luxalgoMcpUrl() {
  const envUrl = String(process.env.LUXALGO_MCP_URL || '').trim();
  return envUrl || DEFAULT_LUXALGO_MCP_URL;
}

const LOCAL_CONCEPT_CATALOG = Object.freeze([
  { id: 'smc-bos-choch', family: 'Smart Money Concepts', name: 'Internal BOS & Swing CHoCH', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Separates 5m pullbacks from 15m structural reversals' },
  { id: 'volumetric-ob', family: 'Smart Money Concepts', name: 'Volumetric Order Blocks', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Ranks institutional accumulation/distribution zones by displacement volume' },
  { id: 'fvg-mean-threshold', family: 'Imbalances', name: 'Unmitigated FVG 50% Equilibrium', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Precision pullback limit entries inside fair value gaps to shrink SL width' },
  { id: 'orb-ib-session', family: 'Edge Stats / Session', name: 'NSE ORB15 / Initial Balance & PDH-PDL Sweep', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Session liquidity highs/lows and stop-run reclaim triggers' },
  { id: 'squeeze-reg-channel', family: 'Volatility / Trend', name: 'Regression Channel + TTM Squeeze State', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'R^2 linearity and Z-score stretch prevent chasing climax spikes' },
  { id: 'conditional-edge-stats', family: 'Quantitative Stats', name: 'Conditional Edge Stats (Wilson 95% CI)', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Queries empirical P(win | regime, side, mode) with confidence bounds' },
  { id: 'prop-firm-monte-carlo', family: 'Risk Simulation', name: 'Monte Carlo Risk-of-Ruin & Kelly Scaler', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Bootstraps realized R-multiples to dynamically scale trade size during drawdowns' },
  { id: 'mfe-mae-leakage', family: 'Trade Journal', name: 'MFE / MAE Capture Ratio & Leakage Audit', markets: ['INDIA', 'NSE_FNO', 'CRYPTO'], edgeNote: 'Measures realizedR / mfeR leakage across pre-TP1 stops and minimal-loss cuts' },
]);

async function jsonRpc(method, params = {}, opts = {}) {
  const endpoint = opts.url || luxalgoMcpUrl();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const token = String(process.env.LUXALGO_MCP_TOKEN || opts.token || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: _rpcSeq++,
    method,
    params,
  });

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(opts.timeoutMs || RPC_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`LuxAlgo MCP HTTP ${resp.status}: ${text.slice(0, 140)}`);
  }
  // Support either plain JSON or Streamable HTTP SSE ("data: {...}")
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLine = text.split(/\r?\n/).reverse().find(l => l.startsWith('data:'));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  if (!parsed) throw new Error('Invalid JSON-RPC payload from LuxAlgo MCP');
  if (parsed.error) throw new Error(parsed.error.message || 'LuxAlgo MCP RPC error');
  return parsed.result;
}

export async function listLuxalgoTools(opts = {}) {
  const endpoint = luxalgoMcpUrl();
  const force = opts.force === true;
  if (!force && _toolsCache.tools && _toolsCache.endpoint === endpoint && Date.now() - _toolsCache.at < TOOLS_CACHE_TTL_MS) {
    return {
      ok: true,
      endpoint,
      remoteConnected: true,
      cached: true,
      tools: _toolsCache.tools,
      localConcepts: LOCAL_CONCEPT_CATALOG,
    };
  }
  try {
    await jsonRpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'SmartAI-Pro', version: '21.55.0' },
    }, { url: endpoint });
    const res = await jsonRpc('tools/list', {}, { url: endpoint });
    const tools = Array.isArray(res?.tools) ? res.tools : [];
    _toolsCache = { at: Date.now(), endpoint, tools, error: null, mode: 'remote-mcp' };
    return {
      ok: true,
      endpoint,
      remoteConnected: true,
      cached: false,
      tools,
      localConcepts: LOCAL_CONCEPT_CATALOG,
    };
  } catch (err) {
    const msg = err?.message || 'remote unreachable';
    _toolsCache = { at: Date.now(), endpoint, tools: null, error: msg, mode: 'local-hybrid' };
    return {
      ok: true,
      endpoint,
      remoteConnected: false,
      remoteError: msg,
      tools: [],
      localConcepts: LOCAL_CONCEPT_CATALOG,
    };
  }
}

export async function callLuxalgoTool(name, args = {}) {
  const endpoint = luxalgoMcpUrl();
  const toolName = String(name || '').trim();
  if (!toolName) return { ok: false, error: 'Tool name is required' };
  try {
    const res = await jsonRpc('tools/call', { name: toolName, arguments: args || {} }, { url: endpoint });
    return { ok: true, endpoint, remote: true, tool: toolName, result: res };
  } catch (err) {
    return {
      ok: false,
      endpoint,
      remote: false,
      tool: toolName,
      error: err?.message || 'LuxAlgo remote MCP call failed',
    };
  }
}

export function luxalgoStatus() {
  return {
    ok: true,
    endpoint: luxalgoMcpUrl(),
    remoteConnected: Boolean(_toolsCache.tools && _toolsCache.tools.length > 0),
    remoteToolCount: Array.isArray(_toolsCache.tools) ? _toolsCache.tools.length : 0,
    remoteError: _toolsCache.error || null,
    localEngine: 'luxalgoQuant-v21.55 (in-process active)',
    localConcepts: LOCAL_CONCEPT_CATALOG,
  };
}

export function searchLuxalgoConcepts(query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return LOCAL_CONCEPT_CATALOG;
  return LOCAL_CONCEPT_CATALOG.filter(c =>
    `${c.name} ${c.family} ${c.edgeNote} ${c.id}`.toLowerCase().includes(q),
  );
}

/**
 * Compute full live Analytics snapshot across MTF Auto book, India paper book,
 * and MTF Row Ledger (MFE/MAE leakage + Monte Carlo risk + Conditional Edge Stats).
 */
export function computeLuxalgoAnalyticsSnapshot({
  mtfBook = [],
  paperTrades = [],
  ledgerRows = [],
  riskPerTradePct = 1,
} = {}) {
  const cryptoLeakage = analyzeMfeMaeLeakage(mtfBook);
  const indiaClosed = (Array.isArray(paperTrades) ? paperTrades : [])
    .filter(t => String(t?.market || '').toUpperCase() === 'INDIA' && t?.status === 'CLOSED');
  const indiaLeakage = analyzeMfeMaeLeakage(indiaClosed);

  const monteCarloCrypto = simulateMonteCarloRisk(cryptoLeakage.rSeries, { riskPerTradePct });
  const monteCarloIndia = simulateMonteCarloRisk(indiaLeakage.rSeries, { riskPerTradePct });

  const regimes = ['TREND_UP', 'TREND_DOWN', 'SQUEEZE', 'TRANSITION', 'CHOP', 'HIGH_VOL'];
  const edgeByRegime = {};
  for (const reg of regimes) {
    edgeByRegime[reg] = computeConditionalEdgeStats(ledgerRows, { regime: reg });
  }
  const edgeByMode = {
    PRIMARY_5M: computeConditionalEdgeStats(ledgerRows, { mode: 'PRIMARY_5M' }),
    INTRADAY: computeConditionalEdgeStats(ledgerRows, { mode: 'INTRADAY' }),
  };

  return {
    ok: true,
    asOf: Date.now(),
    cryptoLeakage,
    indiaLeakage,
    monteCarloCrypto,
    monteCarloIndia,
    edgeByRegime,
    edgeByMode,
  };
}
