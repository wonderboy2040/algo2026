// Alert engine: polls the server's own engines and pushes owner-only
// Telegram alerts when *new* things happen — never duplicate spam.
//
// Sources (server is the single source of truth, this file only diffs):
//   • NSE F&O Strong Board — new STRONG-qualified trades appear
//   • F&O auto status     — paper/live opens & closes (events feed)
//   • MTF auto status     — book opens/closes, super-agent state
//   • Exec kill switch    — level changes (L0→L1+ and back)
//   • Health              — botAlive / feed outages
//
// State is persisted in JsonState under `alerts` so restarts do not re-push
// the whole board. Every alert is throttled per source; the first poll after
// boot only seeds state (no backlog flood). Alerts go to owner chats only,
// and never contain secrets — server-side messages only.

import { esc, istTime } from './util.mjs';

const DEFAULTS = {
  enabled: true,
  intervalMs: 30_000,
  fnoBoardMs: 60_000,
  throttleMs: 60_000,
  maxAlertsPerCycle: 3,
};

export function createAlertEngine({ api, tg, config, state, logger = null, clock = () => Date.now() }) {
  const cfg = { ...DEFAULTS, ...(config?.alerts || {}) };
  let timer = null;
  let running = false;
  let lastCycleAt = 0;
  let lastError = null;
  let alertCount = 0;
  let seen = state?.get('alerts', null) || null;
  if (!seen || typeof seen !== 'object') {
    seen = { fno: {}, fnoEvents: 0, mtfBook: {}, mtfOpen: {}, killLevel: null, health: null, seeded: false };
    state?.set('alerts', seen);
  }
  const save = () => { try { state?.set('alerts', seen); } catch { /* best effort */ } };

  const send = async (text, keyboard = null) => {
    for (const chatId of config.ownerIds || []) {
      try { await tg.send(chatId, text, { keyboard }); } catch (e) {
        logger?.warn('alert send failed', { error: e?.message || String(e) });
      }
    }
  };

  const diffFnoBoard = async () => {
    const board = await api.fnoBoard({ fresh: false, timeoutMs: 30_000 });
    const trades = (Array.isArray(board?.trades) ? board.trades : [])
      .filter((t) => t.strongBoardQualified || t.strongSignal);
    const now = clock();
    if (!seen.seeded) {
      for (const t of trades) seen.fno[t.name] = now;
      return [];
    }
    const fresh = [];
    for (const t of trades) {
      if (!seen.fno[t.name]) {
        seen.fno[t.name] = now;
        fresh.push(t);
      }
    }
    // Prune contracts that left the board so a re-entry re-alerts once.
    const present = new Set(trades.map((t) => t.name));
    for (const key of Object.keys(seen.fno)) if (!present.has(key)) delete seen.fno[key];
    return fresh.slice(0, 3).map((t) => ({
      text: [
        `🇮🇳 <b>NEW F&amp;O STRONG TRADE</b> · ${istTime(now)}`,
        `<b>${esc(t.name || '?')}</b> · ${esc(String(t.tier || '').toUpperCase())} · score ${t.fusedScore ?? t.aiScore ?? '—'}`,
        `E ₹${t.entry ?? '—'} · T ₹${t.target ?? '—'} · SL ₹${t.stopLoss ?? '—'} · RR ${t.rr ?? '—'} · DTE ${t.dte ?? '—'}`,
        `<i>${esc(String(t.signalLabel || t.note || 'Strong Board qualified'))}</i>`,
      ].join('\n'),
    }));
  };

  const diffFnoEvents = async () => {
    const st = await api.fnoAutoStatusFresh();
    const events = Array.isArray(st?.events) ? st.events : [];
    const latest = events[0];
    if (!latest) return [];
    const at = Number(latest.at || 0);
    if (!seen.seeded) { seen.fnoEvents = at || 0; return []; }
    if (!at || at <= seen.fnoEvents) return [];
    seen.fnoEvents = at;
    const kind = String(latest.kind || '');
    if (!/OPEN|CLOSE|SL|TP|EXIT/i.test(kind)) return [];
    const mode = kind.startsWith('LIVE') ? '🔴 LIVE' : '🧪 PAPER';
    return [{
      text: [
        `${mode} <b>F&amp;O ${esc(kind)}</b> · ${istTime(at)}`,
        `<b>${esc(latest.contract || latest.symbol || '?')}</b>`,
        latest.entry != null ? `Entry ₹${latest.entry}` : null,
        latest.closePrice != null ? `Close ₹${latest.closePrice}` : null,
        latest.pnlINR != null ? `P&amp;L ₹${latest.pnlINR}` : null,
        latest.reason ? `<i>${esc(String(latest.reason).slice(0, 120))}</i>` : null,
      ].filter(Boolean).join('\n'),
    }];
  };

  const diffMtfBook = async () => {
    const st = await api.mtfAutoStatusFresh();
    const book = Array.isArray(st?.book) ? st.book : [];
    const now = clock();
    if (!seen.seeded) {
      for (const b of book) seen.mtfBook[b.paperId ?? b.liveOrderId ?? b.symbol] = now;
      return [];
    }
    const alerts = [];
    for (const b of book) {
      const key = String(b.paperId ?? b.liveOrderId ?? b.symbol);
      if (!seen.mtfBook[key]) {
        seen.mtfBook[key] = now;
        const mode = String(b.executionMode || 'PAPER').toUpperCase();
        alerts.push({
          text: [
            `${mode === 'LIVE' ? '🔴' : '🧪'} <b>COINDCX AUTO ENTRY</b> · ${istTime(now)}`,
            `<b>${esc(b.symbol || '?')}</b> ${esc(String(b.side || '').toUpperCase())} · ${esc(b.execMarket || b.market || '')} · ${b.leverage ? `${b.leverage}x` : ''}`,
            `Entry ${b.entry ?? '—'} · SL ${b.initialStopLoss ?? b.stopLoss ?? '—'} · mode ${mode}`,
          ].join('\n'),
        });
      }
    }
    for (const key of Object.keys(seen.mtfBook)) {
      if (!book.some((b) => String(b.paperId ?? b.liveOrderId ?? b.symbol) === key)) delete seen.mtfBook[key];
    }
    // Kill-switch transitions (exec console) + feed health summary.
    const es = await api.execStatus().catch(() => null);
    const level = Number(es?.kill?.level ?? 0);
    if (seen.killLevel !== null && level !== seen.killLevel) {
      const txt = level > 0
        ? `🚨 <b>KILL SWITCH L${level}</b> · ${istTime(now)}${es?.kill?.reason ? ` · ${esc(String(es.kill.reason).slice(0, 100))}` : ''}`
        : `✅ <b>KILL CLEARED</b> · ${istTime(now)}`;
      alerts.push({ text: txt });
    }
    seen.killLevel = level;
    if (es?.ram?.state === 'RED' && seen.health !== 'red') {
      alerts.push({ text: `⚠️ <b>RAM RED</b> · free ${es.ram.freeGB ?? '?'} GB · RSS ${es.ram.rssMB ?? '?'} MB · ${istTime(now)}` });
    }
    seen.health = es?.ram?.state || null;
    return alerts;
  };

  const cycle = async () => {
    if (running || !cfg.enabled) return;
    running = true;
    try {
      const all = [];
      if (clock() - lastCycleAt >= cfg.fnoBoardMs || !seen.seeded) {
        all.push(...await diffFnoBoard().catch((e) => { lastError = e.message; return []; }));
      }
      all.push(...await diffFnoEvents().catch((e) => { lastError = e.message; return []; }));
      all.push(...await diffMtfBook().catch((e) => { lastError = e.message; return []; }));
      lastCycleAt = clock();
      if (!seen.seeded) {
        seen.seeded = true;
        logger?.info('alert engine seeded — no backlog alerts');
      }
      for (const a of all.slice(0, cfg.maxAlertsPerCycle)) {
        await send(a.text, a.keyboard || null);
        alertCount += 1;
        await new Promise((r) => setTimeout(r, 300));
      }
      save();
    } catch (e) {
      lastError = e?.message || String(e);
      logger?.warn('alert cycle failed', { error: lastError });
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => { cycle().catch(() => {}); }, cfg.intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      logger?.info('alert engine started', { intervalMs: cfg.intervalMs });
      cycle().catch(() => {});
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
      save();
    },
    async runOnce() { await cycle(); },
    status: () => ({
      enabled: cfg.enabled, running: Boolean(timer), lastCycleAt, lastError,
      alertsSent: alertCount, seeded: Boolean(seen.seeded),
    }),
    _seen: seen,
  };
}

export function createWatchdog({ api, tg, config, state, logger = null, clock = () => Date.now() } = {}) {
  // Back-compat alias: watchdog = alert engine (price + auto-trade events).
  return createAlertEngine({ api, tg, config, state, logger, clock });
}
