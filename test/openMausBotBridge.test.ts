// ============================================================
// test/openMausBotBridge.test.ts
// Tests for full LIVE + PAPER CoinDCX & NSE F&O auditing,
// OpenMausBot bridge discovery, deduplicated dispatch,
// and bidirectional Antigravity <-> OpenMausBot MCP configs.
// ============================================================
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('OpenMausBot Live & Paper Bridge + Auditor', () => {
  it('audits LIVE CoinDCX sync lag, PAPER orphans, and NSE F&O states in runLiveAndPaperAudit', async () => {
    const { runLiveAndPaperAudit, formatLiveAndPaperAuditBrief } = await import('../server/ai/cryptoAutoAudit.js');

    const snapshots = {
      cfg: {
        executionMode: 'LIVE',
        sniperMode: true,
        preTp1Trail: 'enforce',
        adverseProtectiveExit: 'enforce',
        adverseProtectiveThresholdR: -0.35,
        adverseProtectiveNeverGreenR: -0.20,
        inrPerUsdt: 106,
      },
      paper: {
        trades: [
          {
            id: 501,
            symbol: 'SOL',
            direction: 'LONG',
            source: 'mtf-auto',
            status: 'OPEN',
            entry: 150,
            initialStopLoss: 147,
            stopLoss: 147,
            fxRate: 106,
          },
          {
            id: 502,
            assetKind: 'OPTION',
            underlying: 'NIFTY',
            status: 'OPEN',
            entry: 120,
          },
        ],
      },
      state: {
        book: [
          {
            symbol: 'BTC',
            side: 'LONG',
            executionMode: 'LIVE',
            liveOrderId: 'ord-btc-1',
            livePositionId: 'pos-btc-1',
            status: 'OPEN',
            entry: 95000,
            stopLoss: 94000,
            initialStopLoss: 94000,
            slSyncPending: true,
            pnl: 12.5,
            fxUsed: 106,
          },
          {
            symbol: 'ETH',
            side: 'SHORT',
            executionMode: 'LIVE',
            liveOrderId: 'ord-eth-2',
            status: 'CLOSED',
            closeReason: 'TP1_HIT',
            pnlVerified: false,
            pnl: 8.2,
            fxUsed: 106,
          },
          {
            paperId: 501,
            symbol: 'SOL',
            side: 'LONG',
            status: 'CLOSED',
            closeReason: 'GEOMETRY_QUARANTINE',
            syncError: 'false trail quarantine',
          },
        ],
        events: [{ kind: 'sniper-entry', text: 'Sniper armed' }],
      },
      nseFnoCfg: { enabled: true, mode: 'LIVE' },
      nseFnoState: {
        autoTradesToday: 2,
        liveEntriesToday: 1,
        paperEntriesToday: 1,
        livePositions: [
          { underlying: 'NIFTY', contract: 'Nifty50 22Dec 25500 CE', status: 'OPEN', entryPrice: 110 },
        ],
        events: [
          { kind: 'LIVE_OPEN', symbol: 'NIFTY', reason: 'ELITE 91' },
        ],
      },
    };

    const report = runLiveAndPaperAudit({ limit: 5, snapshots, sniperStatus: { triggerWired: true } });
    expect(report.overallStatus).toBe('CRITICAL');
    expect(report.severityCounts.critical).toBeGreaterThanOrEqual(2);
    expect(report.liveSummary.openCount).toBe(1);
    expect(report.nseFno.liveOpenCount).toBe(1);
    expect(report.nseFno.paperOpenCount).toBe(1);

    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain('LIVE_SL_SYNC_PENDING');
    expect(codes).toContain('UNVERIFIED_LIVE_PNL');
    expect(codes).toContain('GEOMETRY_QUARANTINE_ORPHAN');

    const md = formatLiveAndPaperAuditBrief(report, 'test');
    expect(md).toContain('LIVE_SL_SYNC_PENDING');
    expect(md).toContain('NSE F&O: mode=LIVE');
  });

  it('prefers SmartAI Trade Auditor bot and deduplicates dispatch until fingerprint changes', async () => {
    const {
      selectAuditorBot,
      checkMcpConfigWiring,
      runOpenMausBotAuditCycle,
    } = await import('../server/ai/openMausBotBridge.js');

    const chosen = selectAuditorBot([
      { id: 'chief', name: 'MausBot', chiefOfStaff: true },
      { id: 'auditor', name: 'SmartAI Trade Auditor', chiefOfStaff: false },
    ]);
    expect(chosen?.id).toBe('auditor');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-bridge-'));
    try {
      const geminiMcp = path.join(tmp, 'mcp_config.json');
      const ombCfg = path.join(tmp, 'config.json');
      fs.writeFileSync(geminiMcp, JSON.stringify({
        mcpServers: {
          openmausbot: { command: 'OpenMausBot.exe' },
          'smartai-crypto-auditor': { command: 'node' },
        },
      }));
      fs.writeFileSync(ombCfg, JSON.stringify({
        mcpServers: {
          'smartai-crypto-auditor': { command: 'node' },
        },
      }));

      const wiring = checkMcpConfigWiring({ geminiMcpPath: geminiMcp, openMausBotCfgPath: ombCfg });
      expect(wiring.antigravityHasOpenMausBot).toBe(true);
      expect(wiring.antigravityHasAuditor).toBe(true);
      expect(wiring.openMausBotHasAuditor).toBe(true);

      let sentCount = 0;
      const stubReport = {
        overallStatus: 'ATTENTION',
        fingerprint: 'HIGH:APX_NOT_ENFORCED:BOTH:APX',
        severityCounts: { critical: 0, high: 1, warn: 0, total: 1 },
        issues: [{ severity: 'HIGH', scope: 'BOTH', code: 'APX_NOT_ENFORCED', symbol: 'APX', summary: 'test' }],
        liveSummary: { openCount: 0, closedRecentCount: 0, failedAttemptCount: 0 },
        summary: { openPaperCount: 0, wins: 0, losses: 0, totalNetUsdt: 0, totalNetInr: 0 },
        sampleSize: 0,
        nseFno: { mode: 'PAPER', autoTradesToday: 0, liveOpenCount: 0, paperOpenCount: 0 },
      };

      const cycleOpts = {
        dataDir: tmp,
        auditRunner: () => stubReport,
        probeFn: async () => ({ online: true, url: 'http://127.0.0.1:8799', version: '0.1.209' }),
        rosterFn: async () => [{ id: 'auditor', name: 'SmartAI Trade Auditor', threadId: 't1', chiefOfStaff: false }],
        authFn: async () => ({ signedIn: true, via: 'cli-session' }),
        mcpWiring: wiring,
        dispatchFn: async () => {
          sentCount += 1;
          return { delivered: true, transport: 'cli-send' };
        },
      };

      // Boot cycle dispatches
      const r1 = await runOpenMausBotAuditCycle('boot', { ...cycleOpts, force: true });
      expect(r1.dispatched).toBe(true);
      expect(sentCount).toBe(1);

      // Scheduled repeat with identical non-critical fingerprint skips duplicate dispatch
      const r2 = await runOpenMausBotAuditCycle('scheduled', cycleOpts);
      expect(r2.dispatched).toBe(false);
      expect(sentCount).toBe(1);

      // Fingerprint change dispatches again
      stubReport.fingerprint = 'CRITICAL:LIVE_SL_SYNC_PENDING:LIVE:BTC';
      stubReport.overallStatus = 'CRITICAL';
      stubReport.severityCounts = { critical: 1, high: 0, warn: 0, total: 1 };
      const r3 = await runOpenMausBotAuditCycle('scheduled', cycleOpts);
      expect(r3.dispatched).toBe(true);
      expect(sentCount).toBe(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
