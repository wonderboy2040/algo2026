#!/usr/bin/env node
// ============================================================
// scripts/algo-auditor-mcp.mjs — Shared Stdio MCP Server
// ------------------------------------------------------------
// Connects BOTH OpenMausBot (Connect apps / MCP config) AND
// Antigravity IDE to live SmartAI Pro Crypto Auto-Paper trade
// telemetry and the 4-engine forensic analyzer (Sniper Entry,
// SL-Trail, APX, UC-Flip).
//
// Read-only by design: zero trade mutations, safe to run while
// localhost:8080 executes live or paper trades.
// ============================================================
import readline from 'node:readline';
import {
  runCryptoAutoAudit,
  analyzeFourEngines,
  loadAutoAuditSnapshots,
  formatAuditMarkdownBrief,
} from '../server/ai/cryptoAutoAudit.js';

const SERVER_INFO = {
  name: 'smartai-crypto-auditor',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'audit_crypto_auto_trades',
    description: 'Audit the latest N Crypto MTF auto-paper trades with true initial-SL 1R calculation, MFE/MAE distortion detection, PnL (USDT & INR), and GEOMETRY_QUARANTINE parity checks.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of recent mtf-auto/sniper/uc-flip trades to analyze (1-25, default 5)' },
      },
    },
  },
  {
    name: 'analyze_four_engines',
    description: 'Inspect live health, configuration, events, and failure modes of Sniper Entry, SL-Trail, APX (Adverse Protective Exit), and UC-Flip.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'inspect_quarantined_positions',
    description: 'Detect positions killed in mtf-auto-state book by GEOMETRY_QUARANTINE (e.g. profit-trailed SL above entry) or left mismatched against paper-trades.json.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'generate_mausbot_brief',
    description: 'Return a concise Markdown briefing summarizing the last N Crypto auto-paper trades and action items for MausBot / Antigravity.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of recent auto-paper trades (default 5)' },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'audit_crypto_auto_trades') {
    const report = runCryptoAutoAudit({ limit: args?.limit ?? 5 });
    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], isError: false };
  }
  if (name === 'analyze_four_engines') {
    const snaps = loadAutoAuditSnapshots();
    const engines = analyzeFourEngines(snaps);
    return { content: [{ type: 'text', text: JSON.stringify(engines, null, 2) }], isError: false };
  }
  if (name === 'inspect_quarantined_positions') {
    const snaps = loadAutoAuditSnapshots();
    const engines = analyzeFourEngines(snaps);
    const openPaper = (snaps.paper?.trades || []).filter((t) => t.status === 'OPEN').map((t) => ({
      id: t.id, symbol: t.symbol, direction: t.direction, source: t.source, entry: t.entry, stopLoss: t.stopLoss, initialStopLoss: t.initialStopLoss,
    }));
    const openBook = (snaps.state?.book || []).filter((b) => b.status === 'OPEN').map((b) => ({
      paperId: b.paperId, symbol: b.symbol, side: b.side, stage: b.deepMonitorStage,
    }));
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          quarantineCount: engines.slTrail.quarantineCount,
          quarantinedTrades: engines.slTrail.quarantinedTrades,
          openPaper,
          openBook,
        }, null, 2),
      }],
      isError: false,
    };
  }
  if (name === 'generate_mausbot_brief') {
    const report = runCryptoAutoAudit({ limit: args?.limit ?? 5 });
    return { content: [{ type: 'text', text: formatAuditMarkdownBrief(report) }], isError: false };
  }
  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export async function processRpcMessage(req) {
  if (!req || typeof req !== 'object') return null;
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === 'initialized') return null;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const res = await handleToolCall(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result: res };
    }
    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || 'Internal error' },
    };
  }
}

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const resp = await processRpcMessage(parsed);
    if (resp) send(resp);
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  startStdioServer();
}
