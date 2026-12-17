// ============================================================
// test/stabilityHangFix.test.ts
// Regression suite for post-boot hang/freeze, false OS-sleep
// kills, QuickEdit inheritance, nseMcp retry/backoff storm,
// nseIndiaCandles null cache crash, orphan bot guard, and
// Node v26 [DEP0187] fs.existsSync deprecation fix.
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('Stability, Hang/Sleep Guard & DEP0187 Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('1) consoleGuard spawns PowerShell without windowsHide by default so it inherits parent console handle', async () => {
    const { disableQuickEditMode, __resetConsoleGuardForTests } = await import('../server/ai/consoleGuard.js');
    __resetConsoleGuardForTests();

    const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeSpawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      spawnCalls.push({ cmd, args, opts });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit('data', 'QEDIT_OFF\n');
        child.emit('close', 0);
      });
      return child;
    };

    const res = await disableQuickEditMode({ platformFn: () => 'win32', spawnFn: fakeSpawn });
    expect(res.disabled).toBe(true);
    expect(res.reason).toBe('quickedit-disabled');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].opts.windowsHide).toBeUndefined();
    __resetConsoleGuardForTests();
  });

  it('2) selfHeal resets lag histogram on OS sleep/suspend wakeup jump (>150s) instead of logging false EVENT-LOOP FREEZE', async () => {
    const {
      initSelfHeal,
      __driveWatchTickForTests,
      selfHealthSnapshot,
      __resetSelfHealForTests,
      _setJournalFileForTest,
    } = await import('../server/ai/selfHeal.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-sleep-'));
    try {
      let nowVal = 1_700_000_000_000;
      const logs: string[] = [];
      const emitter = new EventEmitter();
      __resetSelfHealForTests();
      _setJournalFileForTest(path.join(tmpDir, 'exit-reasons.log'));
      initSelfHeal({
        env: { SELFHEAL_ENABLED: 'true' },
        emitter,
        nowFn: () => nowVal,
        memFn: () => ({ rss: 200 * 1048576, heapUsed: 100 * 1048576, heapTotal: 150 * 1048576, external: 0 }),
        log: (m: string) => logs.push(String(m)),
      });

      // Normal 60s tick
      nowVal += 60_000;
      __driveWatchTickForTests();

      // Simulate 15-minute Windows standby sleep jump (900s)
      nowVal += 900_000;
      __driveWatchTickForTests();

      const snap = selfHealthSnapshot();
      expect(snap.counts.lagAlerts).toBe(0);
      expect(snap.loopLagMs.max30s).toBe(0);
      expect(logs.some((l) => l.includes('OS sleep/suspend wake detected'))).toBe(true);
      expect(logs.some((l) => l.includes('EVENT-LOOP FREEZE'))).toBe(false);
    } finally {
      __resetSelfHealForTests();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3) supervisor wakeGraceUntil absorbs reconnect fails after OS sleep and clears once probe OK returns', async () => {
    const { createSupervisor } = await import('../server/supervisor.js');
    let nowVal = 1_700_000_000_000;
    const logs: string[] = [];
    const child = new EventEmitter() as EventEmitter & { pid: number; kill: (sig?: string) => boolean };
    child.pid = 42424;
    child.kill = () => true;

    const sup = createSupervisor({
      env: {},
      probesOn: false,
      depsOn: false,
      nowFn: () => nowVal,
      logFn: (l: string) => logs.push(l),
      journalAppendFn: () => {},
      spawnFn: () => child,
    });
    sup._i.state.started = true;
    sup._i.startChild();
    nowVal += 60_000; // past boot grace
    sup._i.state.wakeGraceUntil = nowVal + 35_000;

    // 4 consecutive failures inside wakeGraceUntil must NOT kill or advance failsStreak
    for (let i = 0; i < 4; i++) {
      nowVal += 5_000;
      sup._i.onProbeResult({ ok: false, why: 'timeout' });
    }
    expect(sup._i.state.failsStreak).toBe(0);
    expect(sup._i.state.pendingReason).toBeNull();
    expect(logs.some((l) => l.includes('wake grace active'))).toBe(true);

    // Once /api/ping succeeds, wakeGraceUntil clears back to 0
    nowVal += 2_000;
    sup._i.onProbeResult({ ok: true, why: 'status-200' });
    expect(sup._i.state.wakeGraceUntil).toBe(0);
  });

  it('4) nseMcp applies exponential backoff (60s -> 300s -> 900s -> 1800s) and does not double-retry AbortError', async () => {
    const {
      nseMcpHealth,
      callNseMcpTool,
      __noteNseMcpFail,
      __noteNseMcpSuccess,
      __resetNseMcpForTests,
    } = await import('../server/ai/nseMcp.js');
    __resetNseMcpForTests();

    __noteNseMcpFail();
    expect(nseMcpHealth().available).toBe(true);
    __noteNseMcpFail(); // fails=2 -> 60s
    expect(nseMcpHealth().available).toBe(false);
    expect(nseMcpHealth().backoffMs).toBe(60_000);
    __noteNseMcpFail(); // fails=3 -> 300s
    expect(nseMcpHealth().backoffMs).toBe(300_000);
    __noteNseMcpFail(); // fails=4 -> 900s
    expect(nseMcpHealth().backoffMs).toBe(900_000);
    __noteNseMcpFail(); // fails=5 -> 1800s cap
    expect(nseMcpHealth().backoffMs).toBe(1_800_000);
    __noteNseMcpFail(); // stays capped at 1800s
    expect(nseMcpHealth().backoffMs).toBe(1_800_000);

    __noteNseMcpSuccess();
    expect(nseMcpHealth().backoffMs).toBe(60_000);
    expect(nseMcpHealth().available).toBe(true);

    // Verify AbortError does NOT trigger a duplicate retry request
    __resetNseMcpForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const fetchMock = vi.fn().mockRejectedValue(abortErr);
    vi.stubGlobal('fetch', fetchMock);
    const out = await callNseMcpTool('nse_candles', { symbol: 'NIFTY', timeframe: '5m', limit: 20 }, 1000);
    expect(out).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    __resetNseMcpForTests();
  });

  it('5) nseIndiaCandles handles negative-cache null hit safely without TypeError', async () => {
    const { callNseMcpTool, __resetNseMcpForTests } = await import('../server/ai/nseMcp.js');
    const { fetchNseMcpCandles } = await import('../server/ai/nseIndiaCandles.js');
    __resetNseMcpForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

    // Populate negative cache for a unique symbol
    const sym = `TESTNEG_${Date.now()}`;
    const first = await fetchNseMcpCandles(sym, '5m', 50);
    expect(first).toBeNull();
    // Second call hits negative cache; before fix this threw Cannot read properties of null (reading 'slice')
    const second = await fetchNseMcpCandles(sym, '5m', 50);
    expect(second).toBeNull();
    // Also verify callNseMcpTool import keeps module clean
    expect(typeof callNseMcpTool).toBe('function');
    __resetNseMcpForTests();
  });

  it('6) botState guards invalid/missing stateDir with zero DEP0187 existsSync warnings', async () => {
    const {
      activeKillSwitches,
      globalPauseActive,
      loadBotState,
      readEvents,
      killSwitchActive,
    } = await import('../server/bots/botState.js');

    const depWarnings: string[] = [];
    const onWarn = (w: Error & { code?: string }) => {
      if (w?.code === 'DEP0187' || String(w?.message || '').includes('existsSync')) {
        depWarnings.push(String(w.message));
      }
    };
    process.on('warning', onWarn);
    try {
      expect(Array.isArray(activeKillSwitches(undefined))).toBe(true);
      expect(activeKillSwitches(null as unknown as string)).toEqual([]);
      expect(typeof globalPauseActive(undefined)).toBe('boolean');
      expect(globalPauseActive(null as unknown as string)).toBe(false);
      expect(loadBotState(undefined as unknown as string, 'x')).toBeNull();
      expect(loadBotState(null as unknown as string, 'x')).toBeNull();
      expect(readEvents(null as unknown as string, 'x')).toEqual([]);
      expect(killSwitchActive(null as unknown as string, 'x')).toBe(false);
      expect(depWarnings).toHaveLength(0);
    } finally {
      process.off('warning', onWarn);
    }
  });

  it('7) server/index.js passes SMARTAI_PARENT_PID and telegram-bot watches parent liveness', () => {
    const idxSrc = fs.readFileSync(path.resolve('server/index.js'), 'utf8');
    const botSrc = fs.readFileSync(path.resolve('telegram-bot/bot.mjs'), 'utf8');
    expect(idxSrc).toContain('SMARTAI_PARENT_PID: String(process.pid)');
    expect(botSrc).toContain('SMARTAI_PARENT_PID');
    expect(botSrc).toContain('isProcessAlive');
    expect(botSrc).toContain("shutdown('parent-dead', 0)");
  });
});
