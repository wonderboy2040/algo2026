// ============================================================
// test/cryptoAutoAuditAndMcp.test.ts
// Regression suite for the shared Antigravity + OpenMausBot
// crypto auto-paper trade auditor & MCP stdio server.
// ============================================================
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

describe('Crypto Auto Audit + OpenMausBot MCP Bridge', () => {
  it('detects distorted MFE R, GEOMETRY_QUARANTINE on profit-trail, APX shadow mode, and Sniper dormancy', async () => {
    const { runCryptoAutoAudit, formatAuditMarkdownBrief } = await import('../server/ai/cryptoAutoAudit.js');

    const snapshots = {
      cfg: {
        sniperMode: true,
        preTp1Trail: 'enforce',
        adverseProtectiveExit: 'shadow',
        adverseProtectiveThresholdR: -0.55,
        adverseProtectiveNeverGreenR: -0.45,
        ucFlipReverse: true,
        inrPerUsdt: 106,
      },
      paper: {
        trades: [
          {
            id: 435,
            symbol: 'NEAR',
            direction: 'LONG',
            source: 'mtf-auto',
            status: 'CLOSED',
            closeReason: 'SL_HIT',
            entry: 2.321,
            initialStopLoss: 2.3025,
            stopLoss: 2.326575,
            mfePrice: 2.332,
            maePrice: 2.319,
            mfeR: 1.97,
            netPnl: 0.13,
            fxRate: 106,
            slTrailedAt: 1797507798000,
            parts: [{ exitPrice: 2.326 }],
          },
          {
            id: 438,
            symbol: 'ETC',
            direction: 'SHORT',
            source: 'mtf-auto',
            status: 'CLOSED',
            closeReason: 'UC_FLIP_MINIMAL_LOSS_EXIT',
            entry: 4.6294,
            initialStopLoss: 4.6669,
            stopLoss: 4.6669,
            mfePrice: 4.627,
            maePrice: 4.643,
            mfeR: 0.06,
            netPnl: -1.04,
            fxRate: 106,
            parts: [{ exitPrice: 4.666 }],
          },
          {
            id: 439,
            symbol: 'TRX',
            direction: 'LONG',
            source: 'mtf-auto',
            status: 'OPEN',
            entry: 0.2794,
            initialStopLoss: 0.2772,
            stopLoss: 0.280259,
            mfePrice: 0.28165,
            maePrice: 0.2793,
            mfeR: 2.62,
            fxRate: 106,
          },
        ],
      },
      state: {
        book: [
          {
            paperId: 435,
            symbol: 'NEAR',
            side: 'LONG',
            entry: 2.321,
            initialStopLoss: 2.3025,
            trailedStopLoss: 2.326575,
            closeReason: 'SL_HIT',
          },
          {
            paperId: 438,
            symbol: 'ETC',
            side: 'SHORT',
            entry: 4.6294,
            initialStopLoss: 4.6669,
            trailedStopLoss: 4.6669,
            closeReason: 'UC_FLIP_MINIMAL_LOSS_EXIT',
          },
          {
            paperId: 439,
            symbol: 'TRX',
            side: 'LONG',
            status: 'CLOSED',
            entry: 0.279412,
            initialStopLoss: 0.2772,
            trailedStopLoss: 0.280259,
            closeReason: 'GEOMETRY_QUARANTINE',
            syncError: 'LONG stop 0.280259 is not below entry 0.279412',
          },
        ],
        events: [
          { kind: 'apx-shadow', text: 'shadow hit' },
          { kind: 'flip-skip', text: 'skipped' },
        ],
      },
    };

    const audit = runCryptoAutoAudit({ limit: 5, snapshots });
    expect(audit.sampleSize).toBe(3);
    expect(audit.summary.openParityMismatch).toBe(true);

    const near = audit.trades.find((t) => t.id === 435)!;
    expect(near.trueMfeR).toBe(0.59);
    expect(near.flags).toContain('MFE_R_DISTORTED_1.97R_VS_TRUE_0.59R');
    expect(near.flags).toContain('PROFIT_TRAIL_LABELED_AS_SL_HIT');

    const etc = audit.trades.find((t) => t.id === 438)!;
    expect(etc.trueRealizedR).toBe(-0.98);
    expect(etc.flags).toContain('LATE_UC_FLIP_-0.98R');

    const trx = audit.trades.find((t) => t.id === 439)!;
    expect(trx.trueMfeR).toBe(1.02);
    expect(trx.flags).toContain('GEOMETRY_QUARANTINE_ON_PROFIT_TRAIL');

    expect(audit.engines.sniperEntry.workingAccurately).toBe(false);
    expect(audit.engines.slTrail.quarantineCount).toBe(1);
    expect(audit.engines.apx.workingAccurately).toBe(false);

    const md = formatAuditMarkdownBrief(audit);
    expect(md).toContain('GEOMETRY_QUARANTINE_ON_PROFIT_TRAIL');
    expect(md).toContain('MISMATCH');
  });

  it('spawns algo-auditor-mcp.mjs over stdio and responds to initialize, tools/list, and tools/call', async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mcp-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'mtf-auto-config.json'), JSON.stringify({ sniperMode: true, adverseProtectiveExit: 'shadow', inrPerUsdt: 106 }));
      fs.writeFileSync(path.join(tmpDir, 'mtf-auto-state.json'), JSON.stringify({ book: [], events: [] }));
      fs.writeFileSync(path.join(tmpDir, 'paper-trades.json'), JSON.stringify({ trades: [] }));

      const child = spawn(process.execPath, ['scripts/algo-auditor-mcp.mjs'], {
        env: { ...process.env, SMARTAI_DATA_DIR: tmpDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const responses: Array<{ id: number; result?: unknown }> = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += String(chunk);
        const parts = buf.split('\n');
        buf = parts.pop() || '';
        for (const line of parts) {
          if (line.trim()) responses.push(JSON.parse(line));
        }
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'generate_mausbot_brief', arguments: { limit: 5 } } })}\n`);

      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`Timed out waiting for MCP responses, got ${responses.length}`)), 5000);
        const poll = setInterval(() => {
          if (responses.length >= 3) {
            clearTimeout(deadline);
            clearInterval(poll);
            resolve();
          }
        }, 25);
      });

      child.kill('SIGTERM');

      const initRes = responses.find((r) => r.id === 1)?.result as { serverInfo?: { name?: string } };
      expect(initRes?.serverInfo?.name).toBe('smartai-crypto-auditor');

      const toolsRes = responses.find((r) => r.id === 2)?.result as { tools?: Array<{ name: string }> };
      const toolNames = toolsRes?.tools?.map((t) => t.name) || [];
      expect(toolNames).toContain('audit_live_and_paper_trades');
      expect(toolNames).toContain('audit_crypto_auto_trades');
      expect(toolNames).toContain('analyze_four_engines');

      const callRes = responses.find((r) => r.id === 3)?.result as { content?: Array<{ text: string }> };
      expect(callRes?.content?.[0]?.text).toContain('Crypto Auto-Paper Audit');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('checks openmausbot team.yaml uses version 1 team schema with SmartAI Trade Auditor', () => {
    const mcpCfg = JSON.parse(fs.readFileSync(path.resolve('bots/openmausbot/mcp-config.json'), 'utf8'));
    expect(mcpCfg.mcpServers['smartai-crypto-auditor'].args[0]).toContain('algo-auditor-mcp.mjs');
    expect(mcpCfg.antigravityMcpServers.openmausbot.env.ELECTRON_RUN_AS_NODE).toBe('1');
    const teamYaml = fs.readFileSync(path.resolve('bots/openmausbot/team.yaml'), 'utf8');
    expect(teamYaml).toContain('version: 1');
    expect(teamYaml).toContain('name: SmartAI Trade Auditor');
    expect(fs.existsSync(path.resolve('.agents/skills/crypto-auto-auditor/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.resolve('bots/openmausbot/SKILL.md'))).toBe(true);
  });
});
