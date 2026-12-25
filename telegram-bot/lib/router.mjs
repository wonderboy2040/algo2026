// Update router: owner gate -> confirmation gate -> per-chat queue -> command
// handler -> Telegram delivery. Dangerous actions never execute from a plain
// command; they require an inline callback tap.

import { randomBytes } from 'node:crypto';
import { createCommandHandlers, parseCommand, resolveCommand } from './commands.mjs';
import {
  autoActionResult,
  autoKeyboard,
  confirmationText,
  errorResult,
  formatAgentStatus,
  formatAutoStatus,
  formatExecStatus,
  formatFnoStatus,
  formatProTrader,
  fnoKeyboard,
  menuResult,
} from './format.mjs';
import { esc, maskId, num } from './util.mjs';

const SLOW_LABEL = {
  scan: '🔎 Fresh scan chal raha hai… (20–90s)',
  weekly: '📊 Weekly review compute ho raha hai… (up to 90s)',
  pnl: '📊 Weekly review compute ho raha hai… (up to 90s)',
  agent: '🧠 Desk agent soch raha hai…',
  crypto: '🧠 Crypto desk soch raha hai…',
  india: '🧠 India desk soch raha hai…',
  fnoboard: '🇮🇳 F&O board load ho raha hai…',
  trade: '⚡ Trade execute ho raha hai…',
  chain: '📋 Chain load ho raha hai…',
};

export function isSlowCommand(name, args = '') {
  if (name === 'scan' || name === 'weekly' || name === 'fnoboard' || name === 'chain') return true;
  if (name === 'pnl' && /^(week|weekly|hafta|hafte)\b/i.test(String(args))) return true;
  if (name === 'agent' && String(args).trim()) return true;
  if ((name === 'crypto' || name === 'india') && String(args).trim()) return true;
  if (name === 'trade') return true;
  if ((name === 'fno' || name === 'protrader') && /^(on|start|paper|live)$/i.test(String(args).trim())) return false;
  return false;
}

function normaliseResult(result) {
  if (!result) return { text: '—' };
  if (typeof result === 'string') return { text: result };
  return { ...result, text: String(result.text ?? '—') };
}

export function createRouter({
  api,
  tg,
  config,
  logger = null,
  clock = () => Date.now(),
  botUsername = null,
} = {}) {
  const { handlers, clearHistory } = createCommandHandlers({ api, tg, config, clock, logger });
  const pending = new Map(); // `${chatId}:${token}` -> { id, chatId, action, createdAt, messageId }
  const queues = new Map();
  const unauthorizedAt = new Map();

  const owner = (fromId, chatId) => {
    const from = String(fromId ?? '');
    const chat = String(chatId ?? '');
    return config.ownerIds.some((id) => id === from || id === chat);
  };

  const chatKey = (chatId) => String(chatId ?? 'unknown');

  const enqueue = (key, fn) => {
    const prev = queues.get(key) || Promise.resolve();
    const task = prev.catch(() => {}).then(fn);
    const guarded = task.catch((error) => reportFatal(key, error));
    const chained = guarded.finally(() => {
      if (queues.get(key) === chained) queues.delete(key);
    });
    queues.set(key, chained);
    return guarded;
  };

  const reportFatal = async (key, error) => {
    logger?.error('update handler failed', { chatId: maskId(key), error });
    try {
      await tg.send(key, '⚠️ <b>Internal error</b>\nDobara try karo. Agar repeat ho to server logs dekho.', {
        keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]],
      });
    } catch {
      /* never let error reporting loop */
    }
  };

  const sendUnauthorized = async (chatId) => {
    const key = chatKey(chatId);
    const now = clock();
    const last = unauthorizedAt.get(key);
    if (last && now - last < 10 * 60 * 1000) return;
    unauthorizedAt.set(key, now);
    logger?.warn('unauthorized message ignored', { chatId: maskId(key) });
    try {
      await tg.send(chatId, '⛔ <b>Private bot</b>\nYe bot owner-only hai.', { keyboard: null });
    } catch {
      /* best effort */
    }
  };

  const deliver = async (chatId, result, { editMessageId = null } = {}) => {
    const payload = normaliseResult(result);
    const options = {
      keyboard: payload.keyboard || null,
      plain: payload.plain === true,
      disablePreview: payload.disablePreview !== false,
    };
    if (editMessageId) {
      try {
        return await tg.edit(chatId, editMessageId, payload.text, options);
      } catch (error) {
        if (error?.unchanged) return null;
        if (!error?.notEditable) logger?.warn('edit failed - sending a new message', { code: error?.code || 0 });
      }
    }
    return tg.send(chatId, payload.text, options);
  };

  const placeholderFor = (name, args) => SLOW_LABEL[name] || (isSlowCommand(name, args) ? '⏳ Working…' : null);

  const presentConfirmation = async (ctx, result, targetMessageId) => {
    const action = result.pendingAction?.action;
    if (!action) return deliver(ctx.chatId, result, { editMessageId: targetMessageId });
    const isAuto = ['on', 'off', 'live', 'paper'].includes(action);
    for (const key of pending.keys()) {
      if (key.startsWith(`${ctx.chatId}:`)) pending.delete(key);
    }
    const token = randomBytes(4).toString('hex');
    const key = `${ctx.chatId}:${token}`;
    const createdAt = clock();
    const label = action === 'live' || action === 'fno-live' || action === 'fno-trade-live' || action === 'agent-live' || action === 'pt-live' || action === 'trade-live'
      ? '✅ CONFIRM LIVE' : '✅ Confirm';
    const keyboard = [[
      { text: label, callback_data: `c:auto:confirm:${token}` },
      { text: '✖️ Cancel', callback_data: `c:auto:cancel:${token}` },
    ]];
    const delivered = await deliver(ctx.chatId, { text: result.text, keyboard }, { editMessageId: targetMessageId });
    pending.set(key, {
      id: token,
      chatId: String(ctx.chatId),
      action,
      payload: result.pendingAction.payload || null,
      createdAt,
      messageId: delivered?.message_id ?? targetMessageId ?? null,
    });
    return delivered;
  };

  const runHandler = async ({
    name,
    args,
    message,
    chatId,
    callbackMessageId = null,
    refresh = false,
  }) => {
    const handler = handlers[name];
    if (!handler) {
      await deliver(chatId, {
        text: '❓ Unknown command. /help dekho.',
        keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]],
      }, { editMessageId: callbackMessageId });
      return;
    }

    const slow = isSlowCommand(name, args);
    let targetMessageId = callbackMessageId;
    if (slow) {
      const label = placeholderFor(name, args);
      if (callbackMessageId) {
        try {
          const edited = await tg.edit(chatId, callbackMessageId, label, {});
          targetMessageId = edited?.message_id ?? callbackMessageId;
        } catch {
          const sent = await tg.send(chatId, label).catch(() => null);
          targetMessageId = sent?.message_id ?? null;
        }
      } else {
        const sent = await tg.send(chatId, label).catch(() => null);
        targetMessageId = sent?.message_id ?? null;
      }
    }

    const ctx = {
      message,
      chatId,
      userId: message?.from?.id ?? null,
      chatType: message?.chat?.type || 'unknown',
      args,
      command: name,
      callbackMessageId,
      refresh,
    };
    Promise.resolve(tg.typing?.(chatId)).catch(() => {});
    let result;
    try {
      result = normaliseResult(await handler(ctx));
    } catch (error) {
      logger?.warn('command failed', { command: name, error });
      await deliver(chatId, errorResult(error), { editMessageId: targetMessageId }).catch(() => {});
      return;
    }
    if (result.pendingAction) {
      await presentConfirmation(ctx, result, targetMessageId);
    } else {
      await deliver(chatId, result, { editMessageId: targetMessageId });
    }
  };

  const cancelPending = (chatId) => {
    let removed = 0;
    const prefix = `${chatId}:`;
    for (const key of pending.keys()) {
      if (key.startsWith(prefix)) { pending.delete(key); removed += 1; }
    }
    return removed;
  };

  const executeConfirmation = async (entry, chatId, messageId, callbackId) => {
    const action = entry.action;
    const payload = entry.payload || {};
    await tg.answerCallback(callbackId, 'Confirmed');
    try {
      let result;
      switch (action) {
        case 'on': {
          const next = await api.toggleAuto(true);
          result = autoActionResult('on', next);
          break;
        }
        case 'off': {
          const next = await api.toggleAuto(false);
          result = autoActionResult('off', next);
          break;
        }
        case 'live': {
          await api.setAutoConfig({ executionMode: 'live' });
          api.invalidateAuto?.();
          result = autoActionResult('live', await api.mtfAutoStatus());
          break;
        }
        case 'paper': {
          await api.setAutoConfig({ executionMode: 'paper' });
          api.invalidateAuto?.();
          result = autoActionResult('paper', await api.mtfAutoStatus());
          break;
        }
        case 'fno-on': {
          const next = await api.toggleFnoAuto(true);
          result = { text: `🟢 <b>NSE F&amp;O AUTO ON</b>\n\n${formatFnoStatus(next, clock())}`, keyboard: fnoKeyboard(next) };
          break;
        }
        case 'fno-live': {
          const next = await api.setFnoConfig({ mode: 'live', liveConfirmPhrase: 'LIVE' });
          if (!next?.ok) throw new Error(next?.error || 'F&O live arm failed');
          const st = await api.fnoAutoStatus();
          result = { text: `🔴 <b>NSE F&amp;O: LIVE MODE</b>\n\n${formatFnoStatus(st, clock())}`, keyboard: fnoKeyboard(st) };
          break;
        }
        case 'fno-trade-live': {
          const res = await api.executeFno({ mode: 'live', candidateName: payload?.name, lots: payload?.lots || 1, confirmPhrase: 'LIVE' });
          if (!res?.ok) throw new Error(res?.error || 'F&O live trade rejected');
          result = { text: `🔴 <b>F&amp;O LIVE TRADE OPEN</b>\n<b>${esc(payload?.name || '?')}</b> · Entry ₹${num(res.position?.entryPrice ?? res.levels?.entry, 2)}`, keyboard: null };
          break;
        }
        case 'kill-1': {
          const next = await api.setKill(1, { reason: 'Telegram bot' });
          result = { text: `🚨 <b>KILL L1 SET</b>\nNew entries blocked.\n\n${formatExecStatus(next, clock())}`, keyboard: null };
          break;
        }
        case 'kill-3': {
          const next = await api.setKill(3, { reason: 'Telegram bot' });
          result = { text: `🚨 <b>KILL L3 SET</b>\n\n${formatExecStatus(next, clock())}`, keyboard: null };
          break;
        }
        case 'kill-clear': {
          const next = await api.setKill(0, { confirm: 'CLEAR-KILL', reason: 'Telegram bot' });
          result = { text: `✅ <b>KILL CLEARED</b>\n\n${formatExecStatus(next, clock())}`, keyboard: null };
          break;
        }
        case 'trade-live': {
          const res = await api.executeFutures({ ...payload, mode: 'live' });
          if (!res?.ok) throw new Error(res?.error || res?.reason || 'live trade rejected');
          const f = res.filled || {};
          result = { text: `🔴 <b>LIVE TRADE OPEN</b>\n<b>${esc(payload.symbol)}</b> ${payload.side} · ${num(f.qty, 6)} @ ${num(f.price, 4)}`, keyboard: null };
          break;
        }
        case 'agent-on': {
          const next = await api.startAgent(payload.desk || 'crypto', { mode: 'paper' });
          result = { text: `🧪 <b>${(payload.desk || 'crypto').toUpperCase()} AGENT STARTED (PAPER)</b>\n\n${formatAgentStatus(next, payload.desk || 'crypto', clock())}`, keyboard: null };
          break;
        }
        case 'agent-live': {
          const next = await api.startAgent(payload.desk || 'crypto', { mode: 'live', liveConfirmPhrase: 'LIVE' });
          if (!next?.ok && next?.error) throw new Error(next.error);
          result = { text: `🔴 <b>${(payload.desk || 'crypto').toUpperCase()} AGENT LIVE</b>\n\n${formatAgentStatus(next, payload.desk || 'crypto', clock())}`, keyboard: null };
          break;
        }
        case 'pt-on': {
          const next = await api.startProTrader({ mode: 'paper' });
          if (!next?.ok) throw new Error(next?.error || 'Pro Trader start failed');
          result = { text: `🧪 <b>PRO TRADER AUTO STARTED (PAPER)</b>\n\n${formatProTrader(next, clock())}`, keyboard: null };
          break;
        }
        case 'pt-live': {
          const next = await api.startProTrader({ mode: 'live', liveConfirmPhrase: 'LIVE' });
          if (!next?.ok) throw new Error(next?.error || 'Pro Trader live start failed');
          result = { text: `🔴 <b>PRO TRADER AUTO LIVE</b>\n\n${formatProTrader(next, clock())}`, keyboard: null };
          break;
        }
        default:
          throw new Error(`Unknown confirmation action: ${action}`);
      }
      await deliver(chatId, result, { editMessageId: messageId });
      logger?.info('confirmation action applied', { action });
    } catch (error) {
      logger?.warn('confirmation action failed', { action, error });
      await deliver(chatId, errorResult(error), { editMessageId: messageId }).catch(() => {});
    }
  };

  const handleAutoCallback = async (cb, parts) => {
    const chatId = cb.message?.chat?.id;
    const messageId = cb.message?.message_id;
    const sub = parts[2];
    if (sub === 'confirm' || sub === 'cancel') {
      const token = parts[3];
      const key = `${chatId}:${token}`;
      const entry = pending.get(key);
      if (!entry) {
        await tg.answerCallback(cb.id, 'Expired', { showAlert: true });
        await deliver(chatId, {
          text: '⌛ Ye confirmation expire ho gaya. /auto se dobara try karo.',
          keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]],
        }, { editMessageId: messageId }).catch(() => {});
        return;
      }
      if (clock() - entry.createdAt > config.confirmTtlMs) {
        pending.delete(key);
        await tg.answerCallback(cb.id, 'Expired', { showAlert: true });
        await deliver(chatId, {
          text: '⌛ Confirmation expire ho gaya. Kuch execute nahi hua.',
          keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]],
        }, { editMessageId: messageId }).catch(() => {});
        return;
      }
      pending.delete(key);
      if (sub === 'cancel') {
        await tg.answerCallback(cb.id, 'Cancelled');
        const status = await api.mtfAutoStatus().catch(() => null);
        await deliver(chatId, status
          ? { text: `✖️ Cancelled.\n\n${formatAutoStatus(status)}`, keyboard: autoKeyboard(status) }
          : { text: '✖️ Cancelled.', keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]] }, {
          editMessageId: messageId,
        }).catch(() => {});
        return;
      }
      await executeConfirmation(entry, chatId, messageId, cb.id);
      return;
    }

    if (sub === 'on') {
      await tg.answerCallback(cb.id, '');
      await runHandler({ name: 'auto', args: 'on', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    if (sub === 'off') {
      await tg.answerCallback(cb.id, 'Disarming…');
      await executeConfirmation({ action: 'off' }, chatId, messageId, cb.id);
      return;
    }
    if (sub === 'mode') {
      const mode = parts[3] === 'live' ? 'live' : 'paper';
      await tg.answerCallback(cb.id, mode === 'live' ? 'Live mode…' : 'Paper mode…');
      await runHandler({ name: 'auto', args: mode, message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    if (sub === 'fno') {
      await tg.answerCallback(cb.id, '');
      const act = parts[3];
      if (act === 'on') await runHandler({ name: 'fno', args: 'on', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      else if (act === 'off') {
        const next = await api.toggleFnoAuto(false);
        await deliver(chatId, { text: `🛑 <b>NSE F&amp;O AUTO OFF</b>\n\n${formatFnoStatus(next, clock())}`, keyboard: fnoKeyboard(next) }, { editMessageId: messageId });
      } else if (act === 'mode') {
        const mode = parts[4] === 'live' ? 'live' : 'paper';
        await runHandler({ name: 'fno', args: mode, message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      } else if (act === 'board') {
        await runHandler({ name: 'fnoboard', args: parts[4] === 'fresh' ? 'fresh' : '', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      } else if (act === 'paper' || act === 'live') {
        const name = decodeURIComponent(parts.slice(4).join(':') || '');
        if (!name) {
          await deliver(chatId, { text: '⚠️ Trade name missing — board se dobara kholo.', keyboard: [[{ text: '📡 Board', callback_data: 'c:fno:board' }]] }, { editMessageId: messageId });
          return;
        }
        const lots = 1;
        if (act === 'paper') {
          try {
            const res = await api.executeFno({ mode: 'paper', candidateName: name, lots });
            if (!res?.ok) throw new Error(res?.error || 'F&O paper trade rejected');
            await deliver(chatId, {
              text: `🧪 <b>F&amp;O PAPER TRADE OPEN</b>\n<b>${esc(name)}</b> · ${lots} lot\nEntry ₹${num(res.levels?.entry, 2)} · SL ₹${num(res.levels?.stopLoss, 2)} · T1 ₹${num(res.levels?.target1, 2)} · T2 ₹${num(res.levels?.target2, 2)}`,
              keyboard: fnoKeyboard(await api.fnoAutoStatus()),
            }, { editMessageId: messageId });
          } catch (error) {
            await deliver(chatId, errorResult(error), { editMessageId: messageId }).catch(() => {});
          }
          return;
        }
        // Live: confirm gate — handler renders the confirmation prompt.
        await runHandler({ name: 'fnoboard', args: `live ${name}`, message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
        return;
      } else await runHandler({ name: 'fno', args: '', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    await tg.answerCallback(cb.id, '');
    await runHandler({ name: 'auto', args: '', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
  };

  const handleCallback = async (cb) => {
    const chatId = cb.message?.chat?.id;
    if (!owner(cb.from?.id, chatId)) {
      await tg.answerCallback(cb.id, 'Not authorized', { showAlert: true });
      logger?.warn('unauthorized callback ignored', { chatId: maskId(chatId) });
      return;
    }
    const data = String(cb.data || '');
    const parts = data.split(':');
    if (parts[0] !== 'c' || !parts[1]) {
      await tg.answerCallback(cb.id, 'Expired');
      return;
    }

    if (parts[1] === 'auto') {
      await handleAutoCallback(cb, parts);
      return;
    }

    await tg.answerCallback(cb.id, '');
    const messageId = cb.message?.message_id;
    if (parts[1] === 'menu') {
      await deliver(chatId, menuResult(), { editMessageId: messageId });
      return;
    }

    const map = {
      status: ['status', ''],
      health: ['health', ''],
      positions: ['positions', ''],
      alerts: ['alerts', ''],
      weekly: ['weekly', ''],
      ping: ['ping', ''],
      version: ['version', ''],
      help: ['help', ''],
      signals: ['signals', ''],
      pnl: ['pnl', ''],
      fno: ['fno', ''],
      fnoboard: ['fnoboard', ''],
      chain: ['chain', ''],
      prices: ['prices', ''],
      futures: ['futures', ''],
      wallet: ['wallet', ''],
      exec: ['exec', ''],
      agent: ['agent', ''],
      protrader: ['protrader', ''],
    };
    if (parts[1] === 'sig') {
      const market = String(parts[2] || 'crypto').toLowerCase();
      await runHandler({ name: 'signals', args: market, message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    if (parts[1] === 'scan') {
      const market = String(parts[2] || 'crypto').toLowerCase();
      await runHandler({ name: 'scan', args: market, message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    if (parts[1] === 'pnl' && parts[2]) {
      await runHandler({ name: 'pnl', args: parts[2], message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    if (parts[1] === 'exec' && parts[2]) {
      await tg.answerCallback(cb.id, 'Kill…');
      const level = Number(parts[2]);
      if (level === 0) {
        // Clear needs a confirm phrase — go through the confirmation gate.
        await runHandler({ name: 'exec', args: 'clear', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      } else if ([1, 3].includes(level)) {
        await executeConfirmation({ action: `kill-${level}` }, chatId, messageId, cb.id);
      } else {
        await deliver(chatId, menuResult(), { editMessageId: messageId });
      }
      return;
    }
    if (parts[1] === 'agent' && parts[2]) {
      const desk = parts[3] === 'india' ? 'india' : 'crypto';
      if (parts[2] === 'start') {
        await tg.answerCallback(cb.id, '');
        await runHandler({ name: 'agent', args: desk === 'india' ? 'india paper' : 'paper', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      } else if (parts[2] === 'stop') {
        await tg.answerCallback(cb.id, '');
        await runHandler({ name: 'agent', args: desk === 'india' ? 'india stop' : 'stop', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      }
      return;
    }
    if (parts[1] === 'pt' && parts[2]) {
      await tg.answerCallback(cb.id, '');
      await runHandler({ name: 'protrader', args: parts[2] === 'start' ? 'paper' : parts[2] === 'stop' ? 'stop' : '', message: cb.message, chatId, callbackMessageId: messageId, refresh: true });
      return;
    }
    const target = map[parts[1]];
    if (!target) {
      await deliver(chatId, menuResult(), { editMessageId: messageId });
      return;
    }
    await runHandler({
      name: target[0],
      args: target[1],
      message: cb.message,
      chatId,
      callbackMessageId: messageId,
      refresh: true,
    });
  };

  const handleMessage = async (msg) => {
    const text = String(msg?.text || '').trim();
    if (!text) return;
    if (msg.from?.is_bot) return;
    const chatId = msg.chat?.id;
    if (!owner(msg.from?.id, chatId)) {
      await sendUnauthorized(chatId);
      return;
    }

    if (!text.startsWith('/')) {
      const privateChat = msg.chat?.type === 'private';
      const mention = botUsername ? `@${String(botUsername).toLowerCase()}` : null;
      if (!privateChat && !(mention && text.toLowerCase().includes(mention))) return;
      const question = mention
        ? text.replace(new RegExp(mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), '').trim()
        : text;
      if (!question) return;
      await runHandler({ name: 'agent', args: question, message: msg, chatId });
      return;
    }

    const parsed = parseCommand(text, botUsername);
    if (!parsed) return;
    const resolved = resolveCommand(parsed.name, parsed.args);

    if (resolved.name === 'cancel') {
      const removed = cancelPending(chatId);
      await tg.send(chatId, removed
        ? `✖️ ${removed} pending confirmation cancel ho gayi.`
        : 'Koi pending confirmation nahi hai.', { keyboard: null }).catch(() => {});
      return;
    }

    await runHandler({ name: resolved.name, args: resolved.args, message: msg, chatId });
  };

  const dispatchUpdate = (update) => {
    if (update?.message) {
      return enqueue(String(update.message.chat?.id ?? 'unknown'), () => handleMessage(update.message));
    }
    if (update?.callback_query) {
      return enqueue(String(update.callback_query.message?.chat?.id ?? 'unknown'), () => handleCallback(update.callback_query));
    }
    return Promise.resolve();
  };

  const drain = () => Promise.allSettled([...queues.values()]);

  return {
    handleMessage,
    handleCallback,
    dispatchUpdate,
    drain,
    cancelPending,
    pendingCount: () => pending.size,
    clearHistory,
    // test hooks
    _pending: pending,
    _owner: owner,
    _isSlow: isSlowCommand,
  };
}
