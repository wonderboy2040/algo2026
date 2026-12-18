// ============================================================
// server/ai/openMausBotBridge.js — Automatic Boot + Continuous
// Live & Paper Auto-Trade Auditor Bridge (SmartAI <-> OpenMausBot)
// ------------------------------------------------------------
// Responsibilities:
//   1. Discovers running OpenMausBot desktop/headless server via:
//      OPENMAUSBOT_URL / OMB_PORT / ~/.openmausbot/listen-url.json /
//      standard loopback ports (8799, 18799, 28799).
//   2. Optionally launches OpenMausBot.exe at SmartAI server boot
//      on desktop Windows if configured & not already running.
//   3. Runs continuous LIVE + PAPER audit (CoinDCX MTF + NSE F&O)
//      via runLiveAndPaperAudit() on boot + interval + trade triggers.
//   4. Dispatches boot activation & NEW/escalated issue briefs to
//      OpenMausBot's Super-Intelligent Auditor bot (`SmartAI Trade Auditor`
//      or Chief `MausBot`) when paired/authorized (`OPENMAUSBOT_TOKEN`
//      or signed-in CLI `openmausbot.js`), plus optional critical
//      Telegram alerts — throttled cleanly by issue fingerprint.
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { runLiveAndPaperAudit, formatLiveAndPaperAuditBrief } from './cryptoAutoAudit.js';

const execFileAsync = promisify(execFile);

const DEFAULT_PORTS = [8799, 18799, 28799];
const PREFERRED_BOT_NAMES = [
  'SmartAI Trade Auditor',
  'Four-Engine & Risk Specialist',
  'Crypto Trade Expert',
  'MausBot',
];

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function defaultOpenMausBotDataDir() {
  return process.env.OMB_DATA_DIR || path.join(homeDir(), '.openmausbot');
}

function defaultOpenMausBotExe() {
  const localApp = process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local');
  return path.join(localApp, 'Programs', 'OpenMausBot', 'OpenMausBot.exe');
}

function defaultOpenMausBotCliScript(exePath = defaultOpenMausBotExe()) {
  return path.join(path.dirname(exePath), 'resources', 'server', 'openmausbot.js');
}

function readJsonSafe(p, fallback = null) {
  try {
    if (!p || !fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

export function checkMcpConfigWiring({
  geminiMcpPath = path.join(homeDir(), '.gemini', 'config', 'mcp_config.json'),
  openMausBotCfgPath = path.join(homeDir(), '.openmausbot', 'config.json'),
} = {}) {
  const geminiCfg = readJsonSafe(geminiMcpPath, {});
  const ombCfg = readJsonSafe(openMausBotCfgPath, {});
  return {
    antigravityHasOpenMausBot: Boolean(geminiCfg?.mcpServers?.openmausbot),
    antigravityHasAuditor: Boolean(geminiCfg?.mcpServers?.['smartai-crypto-auditor']),
    openMausBotHasAuditor: Boolean(ombCfg?.mcpServers?.['smartai-crypto-auditor']),
    geminiMcpPath,
    openMausBotCfgPath,
  };
}

export function readOpenMausBotListenUrl(dataDir = defaultOpenMausBotDataDir()) {
  const explicit = process.env.OPENMAUSBOT_URL?.trim()
    || (process.env.OMB_PORT ? `http://127.0.0.1:${Number(process.env.OMB_PORT)}` : null);
  if (explicit) return explicit.replace(/\/+$/, '');
  const rec = readJsonSafe(path.join(dataDir, 'listen-url.json'), null);
  if (rec?.url && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(rec.url)) {
    return rec.url;
  }
  return null;
}

export async function probeOpenMausBot({
  dataDir = defaultOpenMausBotDataDir(),
  fetchFn = globalThis.fetch,
  timeoutMs = 1800,
} = {}) {
  if (typeof fetchFn !== 'function') return { online: false, error: 'fetch unavailable' };
  const candidates = [];
  const preferred = readOpenMausBotListenUrl(dataDir);
  if (preferred) candidates.push(preferred);
  for (const port of DEFAULT_PORTS) {
    const url = `http://127.0.0.1:${port}`;
    if (!candidates.includes(url)) candidates.push(url);
  }

  for (const origin of candidates) {
    try {
      const res = await fetchFn(`${origin}/api/health`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res?.ok) continue;
      const health = await res.json().catch(() => null);
      if (health?.app === 'openmausbot') {
        return {
          online: true,
          url: origin,
          version: health.version || null,
          pid: health.pid || null,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return { online: false, url: null, candidates };
}

export async function fetchOpenMausBotRoster(baseUrl, { fetchFn = globalThis.fetch, timeoutMs = 2000 } = {}) {
  if (!baseUrl || typeof fetchFn !== 'function') return [];
  try {
    const res = await fetchFn(`${baseUrl}/api/bots?messages=0`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) return [];
    const body = await res.json().catch(() => null);
    return Array.isArray(body?.bots) ? body.bots : [];
  } catch {
    return [];
  }
}

export function selectAuditorBot(bots = []) {
  if (!Array.isArray(bots) || bots.length === 0) return null;
  for (const name of PREFERRED_BOT_NAMES) {
    const found = bots.find((b) => String(b?.name || '').toLowerCase() === name.toLowerCase());
    if (found) return found;
  }
  return bots.find((b) => b?.chiefOfStaff === true) || bots[0];
}

export async function checkOpenMausBotCliAuth({
  exePath = defaultOpenMausBotExe(),
  cliPath = defaultOpenMausBotCliScript(exePath),
  timeoutMs = 3500,
} = {}) {
  if (process.env.OPENMAUSBOT_TOKEN?.trim()) {
    return { signedIn: true, via: 'env-token' };
  }
  if (!fs.existsSync(exePath) || !fs.existsSync(cliPath)) {
    return { signedIn: false, via: 'missing-binary' };
  }
  try {
    const { stdout } = await execFileAsync(exePath, [cliPath, 'whoami'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: timeoutMs,
      windowsHide: true,
    });
    const text = String(stdout || '').trim();
    const signedIn = !/not signed in/i.test(text) && Boolean(text);
    return { signedIn, via: 'cli-session', detail: text };
  } catch (err) {
    return { signedIn: false, via: 'cli-error', detail: err?.message || 'whoami failed' };
  }
}

export async function dispatchBriefToOpenMausBot({
  baseUrl,
  bot,
  text,
  sendId,
  fetchFn = globalThis.fetch,
  exePath = defaultOpenMausBotExe(),
  cliPath = defaultOpenMausBotCliScript(exePath),
} = {}) {
  if (!bot?.id || !text) return { delivered: false, reason: 'missing bot or text' };
  const token = process.env.OPENMAUSBOT_TOKEN?.trim();
  const safeSendId = (sendId || `smartai_audit_${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 72);

  // 1. Direct authenticated HTTP dispatch if OPENMAUSBOT_TOKEN is provided
  if (token && baseUrl && typeof fetchFn === 'function') {
    try {
      const res = await fetchFn(`${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text,
          threadId: bot.threadId,
          sendId: safeSendId,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        return { delivered: true, transport: 'http-token', messageId: body?.message?.id || null };
      }
      const errText = await res.text().catch(() => '');
      return { delivered: false, transport: 'http-token', status: res.status, reason: errText || res.statusText };
    } catch (err) {
      return { delivered: false, transport: 'http-token', reason: err?.message || 'http send failed' };
    }
  }

  // 2. Signed-in OpenMausBot CLI session dispatch (`openmausbot send`)
  if (fs.existsSync(exePath) && fs.existsSync(cliPath)) {
    const auth = await checkOpenMausBotCliAuth({ exePath, cliPath });
    if (!auth.signedIn) {
      return {
        delivered: false,
        transport: 'needs-auth',
        reason: 'OpenMausBot local CLI session not signed in yet (run `openmausbot login` and click Allow, or set OPENMAUSBOT_TOKEN).',
      };
    }
    try {
      const args = [cliPath, 'send', '--bot', bot.id, '--text', text, '--send-id', safeSendId];
      if (baseUrl) args.push('--url', baseUrl);
      const { stdout } = await execFileAsync(exePath, args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 8000,
        windowsHide: true,
      });
      return { delivered: true, transport: 'cli-send', output: String(stdout || '').trim() };
    } catch (err) {
      return { delivered: false, transport: 'cli-send', reason: err?.message || 'cli send failed' };
    }
  }

  return { delivered: false, transport: 'unavailable', reason: 'OpenMausBot binary not found' };
}

const _bridgeState = {
  armed: false,
  startedAt: null,
  lastRunAt: null,
  lastReason: null,
  lastReport: null,
  lastFingerprint: null,
  lastAlertAtByFingerprint: new Map(),
  lastDispatch: null,
  openMausBot: { online: false, url: null, version: null, targetBot: null, signedIn: false },
  mcpWiring: null,
  timer: null,
  running: false,
  dataDir: null,
  sendTelegramFn: null,
  auditRunner: runLiveAndPaperAudit,
};

function persistBridgeSnapshot(snapshot) {
  try {
    const dir = _bridgeState.dataDir || path.resolve(process.cwd(), 'server', 'data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'openmausbot-audit-state.json'), JSON.stringify(snapshot, null, 2));
  } catch {
    // non-fatal disk persistence error
  }
}

export async function runOpenMausBotAuditCycle(reason = 'scheduled', opts = {}) {
  if (_bridgeState.running && !opts.force) {
    return { skipped: true, reason: 'already running', state: getOpenMausBotBridgeStatus() };
  }
  _bridgeState.running = true;
  try {
    const now = Date.now();
    const auditRunner = opts.auditRunner || _bridgeState.auditRunner || runLiveAndPaperAudit;
    const report = auditRunner({
      limit: opts.limit || 5,
      dataDir: opts.dataDir || _bridgeState.dataDir || undefined,
      sniperStatus: opts.sniperStatus || null,
    });

    const probeFn = opts.probeFn || probeOpenMausBot;
    const rosterFn = opts.rosterFn || fetchOpenMausBotRoster;
    const dispatchFn = opts.dispatchFn || dispatchBriefToOpenMausBot;
    const authFn = opts.authFn || checkOpenMausBotCliAuth;
    const mcpWiring = opts.mcpWiring || checkMcpConfigWiring();

    const probe = await probeFn();
    let bots = [];
    let targetBot = null;
    let auth = { signedIn: false, via: 'offline' };
    if (probe.online && probe.url) {
      bots = await rosterFn(probe.url);
      targetBot = selectAuditorBot(bots);
      auth = await authFn();
    }

    const prevFp = _bridgeState.lastFingerprint;
    const fpChanged = prevFp !== report.fingerprint;
    const cooldownMs = Math.max(60_000, Number(process.env.OPENMAUSBOT_ALERT_COOLDOWN_MS) || 600_000);
    const lastAlertAt = _bridgeState.lastAlertAtByFingerprint.get(report.fingerprint) || 0;
    const cooldownElapsed = now - lastAlertAt >= cooldownMs;
    const isBoot = reason === 'boot' || reason === 'manual';
    const shouldDispatch = Boolean(
      probe.online
      && targetBot
      && (isBoot || (fpChanged && (report.fingerprint !== 'HEALTHY' || prevFp != null)) || (report.severityCounts.critical > 0 && cooldownElapsed)),
    );

    let dispatchResult = _bridgeState.lastDispatch;
    if (shouldDispatch) {
      const brief = formatLiveAndPaperAuditBrief(report, reason);
      const sendId = `smartai_${reason}_${Math.floor(now / 1000)}`;
      dispatchResult = await dispatchFn({
        baseUrl: probe.url,
        bot: targetBot,
        text: brief,
        sendId,
      });
      if (dispatchResult?.delivered) {
        _bridgeState.lastAlertAtByFingerprint.set(report.fingerprint, now);
      }
    }

    // Optional critical Telegram alert on NEW critical LIVE/PAPER issue
    if (
      typeof _bridgeState.sendTelegramFn === 'function'
      && report.severityCounts.critical > 0
      && (fpChanged || cooldownElapsed)
      && reason !== 'boot'
    ) {
      const tgText = formatLiveAndPaperAuditBrief(report, `CRITICAL:${reason}`).slice(0, 1500);
      Promise.resolve(_bridgeState.sendTelegramFn(tgText)).catch(() => {});
    }

    _bridgeState.lastRunAt = new Date(now).toISOString();
    _bridgeState.lastReason = reason;
    _bridgeState.lastReport = report;
    _bridgeState.lastFingerprint = report.fingerprint;
    _bridgeState.lastDispatch = dispatchResult;
    _bridgeState.mcpWiring = mcpWiring;
    _bridgeState.openMausBot = {
      online: Boolean(probe.online),
      url: probe.url || null,
      version: probe.version || null,
      botCount: bots.length,
      signedIn: Boolean(auth?.signedIn),
      authVia: auth?.via || 'unknown',
      targetBot: targetBot ? { id: targetBot.id, name: targetBot.name, activity: targetBot.activity || 'idle' } : null,
    };

    const persisted = {
      armed: _bridgeState.armed,
      lastRunAt: _bridgeState.lastRunAt,
      lastReason: _bridgeState.lastReason,
      overallStatus: report.overallStatus,
      fingerprint: report.fingerprint,
      severityCounts: report.severityCounts,
      issues: report.issues,
      liveSummary: report.liveSummary,
      nseFno: report.nseFno,
      openMausBot: _bridgeState.openMausBot,
      mcpWiring,
      lastDispatch: dispatchResult,
    };
    persistBridgeSnapshot(persisted);
    return { ok: true, dispatched: Boolean(dispatchResult?.delivered && shouldDispatch), report, status: persisted };
  } finally {
    _bridgeState.running = false;
  }
}

export function startOpenMausBotAuditLoop({
  dataDir = null,
  sendTelegram = null,
  sniperStatusFn = null,
  intervalMs = Number(process.env.OPENMAUSBOT_AUDIT_INTERVAL_MS) || 90_000,
  autoLaunch = process.env.OPENMAUSBOT_AUTO_LAUNCH !== 'false',
} = {}) {
  if (String(process.env.OPENMAUSBOT_AUTO_AUDIT || '').toLowerCase() === 'false') {
    return { armed: false, reason: 'disabled via OPENMAUSBOT_AUTO_AUDIT=false' };
  }
  if (_bridgeState.timer) clearInterval(_bridgeState.timer);
  _bridgeState.armed = true;
  _bridgeState.startedAt = new Date().toISOString();
  if (dataDir) _bridgeState.dataDir = dataDir;
  if (typeof sendTelegram === 'function') _bridgeState.sendTelegramFn = sendTelegram;

  const isTestEnv = process.env.VITEST !== undefined || process.env.NODE_ENV === 'test';
  const safeInterval = Math.max(15_000, intervalMs);

  // Non-blocking boot activation (waits 4s after server listen, optionally wakes OpenMausBot.exe if not up)
  const bootTimer = setTimeout(async () => {
    try {
      const initialProbe = await probeOpenMausBot();
      if (!initialProbe.online && autoLaunch && !isTestEnv && process.platform === 'win32') {
        const exe = defaultOpenMausBotExe();
        if (fs.existsSync(exe)) {
          try {
            const launchEnv = { ...process.env };
            // Clear ELECTRON_RUN_AS_NODE if inherited from parent IDE/tool shells so OpenMausBot launches as full app
            delete launchEnv.ELECTRON_RUN_AS_NODE;
            const child = spawn(exe, [], {
              cwd: path.dirname(exe),
              env: launchEnv,
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
            });
            child.unref?.();
            await new Promise((r) => setTimeout(r, 4500));
          } catch {
            // non-fatal desktop launch skip
          }
        }
      }
      const res = await runOpenMausBotAuditCycle('boot', {
        force: true,
        sniperStatus: typeof sniperStatusFn === 'function' ? sniperStatusFn() : null,
      });
      const st = res?.status;
      console.log(
        `[openmausbot-bridge] active on boot — status=${st?.overallStatus || '?'} (CRIT=${st?.severityCounts?.critical ?? 0} HIGH=${st?.severityCounts?.high ?? 0}) · OMB=${st?.openMausBot?.online ? `UP(${st.openMausBot.url}, bot=${st.openMausBot.targetBot?.name || 'none'}, signedIn=${st.openMausBot.signedIn})` : 'OFFLINE'} · MCP=${st?.mcpWiring?.antigravityHasOpenMausBot && st?.mcpWiring?.openMausBotHasAuditor ? 'CONNECTED' : 'PARTIAL'}`,
      );
    } catch (e) {
      console.log(`[openmausbot-bridge] boot audit skip: ${String(e?.message || e).slice(0, 120)}`);
    }
  }, isTestEnv ? 50 : 4000);
  bootTimer.unref?.();

  _bridgeState.timer = setInterval(() => {
    runOpenMausBotAuditCycle('scheduled', {
      sniperStatus: typeof sniperStatusFn === 'function' ? sniperStatusFn() : null,
    }).catch(() => {});
  }, safeInterval);
  _bridgeState.timer.unref?.();

  return { armed: true, intervalMs: safeInterval };
}

export function stopOpenMausBotAuditLoop() {
  if (_bridgeState.timer) {
    clearInterval(_bridgeState.timer);
    _bridgeState.timer = null;
  }
  _bridgeState.armed = false;
}

export function getOpenMausBotBridgeStatus() {
  return {
    armed: _bridgeState.armed,
    startedAt: _bridgeState.startedAt,
    lastRunAt: _bridgeState.lastRunAt,
    lastReason: _bridgeState.lastReason,
    overallStatus: _bridgeState.lastReport?.overallStatus || 'PENDING',
    fingerprint: _bridgeState.lastFingerprint,
    severityCounts: _bridgeState.lastReport?.severityCounts || { critical: 0, high: 0, warn: 0, total: 0 },
    issues: _bridgeState.lastReport?.issues || [],
    liveSummary: _bridgeState.lastReport?.liveSummary || null,
    nseFno: _bridgeState.lastReport?.nseFno || null,
    openMausBot: _bridgeState.openMausBot,
    mcpWiring: _bridgeState.mcpWiring || checkMcpConfigWiring(),
    lastDispatch: _bridgeState.lastDispatch,
  };
}
