// Command metadata + handlers. Handlers return a render result; the router
// owns authorization, confirmations, queues and Telegram delivery.

import {
  agentResult,
  alertsResult,
  autoActionResult,
  autoKeyboard,
  baseKeyboard,
  confirmationResult,
  formatAgentStatus,
  formatAutoStatus,
  formatBoard,
  formatCryptoPrices,
  execKeyboard,
  formatExecStatus,
  formatFnoBoard,
  formatFnoStatus,
  formatFuturesMarkets,
  formatHealth,
  formatProTrader,
  formatWallet,
  fnoBoardKeyboard,
  fnoKeyboard,
  formatPositions,
  formatPnlToday,
  formatStatus,
  formatVersion,
  helpResult,
  idResult,
  menuResult,
  pingResult,
  signalKeyboard,
  startResult,
  weeklyResult,
} from './format.mjs';

export const COMMANDS = [
  { command: 'status', description: 'All desks dashboard (F&O + CoinDCX + auto)' },
  { command: 'fno', description: 'NSE F&O auto status (Angel One)' },
  { command: 'fnoboard', description: 'NSE F&O Strong Trade Board' },
  { command: 'chain', description: 'NIFTY/SENSEX option chain snapshot' },
  { command: 'prices', description: 'CoinDCX spot prices (INR)' },
  { command: 'futures', description: 'CoinDCX USDT perp markets' },
  { command: 'wallet', description: 'CoinDCX wallet balances' },
  { command: 'trade', description: 'Manual CoinDCX futures paper/live trade' },
  { command: 'exec', description: 'Execution console + kill switch' },
  { command: 'agent', description: 'Superintelligence agent status / start / stop' },
  { command: 'protrader', description: 'SAPTA Pro Trader Auto status / start / stop' },
  { command: 'signals', description: 'MTF dual-timeframe signals board' },
  { command: 'scan', description: 'Fresh full market scan (20-90s)' },
  { command: 'positions', description: 'Open journal and paper positions' },
  { command: 'pnl', description: 'Measured P&L: today or week' },
  { command: 'auto', description: 'Auto-trade state / arm / disarm' },
  { command: 'health', description: 'Deep server health' },
  { command: 'alerts', description: 'Instant-push delivery health' },
  { command: 'weekly', description: 'Weekly performance review' },
  { command: 'crypto', description: 'Ask the crypto desk agent' },
  { command: 'india', description: 'Ask the India desk agent' },
  { command: 'ping', description: 'Server latency' },
  { command: 'menu', description: 'Quick actions menu' },
  { command: 'id', description: 'Owner access check (ids masked)' },
  { command: 'version', description: 'Bot and server versions' },
  { command: 'reset', description: 'Clear this chat AI context' },
  { command: 'help', description: 'Command help' },
  { command: 'start', description: 'Start the bot' },
];

const ALIASES = {
  fnoauto: 'fno',
  fnoboard: 'fnoboard',
  nse: 'fnoboard',
  option: 'fnoboard',
  options: 'fnoboard',
  chain: 'chain',
  prices: 'prices',
  price: 'prices',
  quote: 'prices',
  futures: 'futures',
  perps: 'futures',
  perp: 'futures',
  wallet: 'wallet',
  trade: 'trade',
  exec: 'exec',
  kill: 'exec',
  agent: 'agent',
  protrader: 'protrader',
  s: 'status',
  mtf: 'signals',
  portfolio: 'positions',
  autotrade: 'auto',
  deepmonitor: 'auto',
  push: 'alerts',
  ask: 'agent',
  aaj: 'pnl',
};

const MARKET_ALIASES = {
  crypto: 'CRYPTO',
  btc: 'CRYPTO',
  india: 'INDIA',
  nse: 'INDIA', // NSE equity desk (fno/fnoboard stay separate commands)
  stocks: 'INDIA',
  metals: 'METALS',
  metal: 'METALS',
  gold: 'METALS',
  silver: 'METALS',
  xau: 'METALS',
  xag: 'METALS',
  futures: 'FUTURES',
  fut: 'FUTURES',
  global: 'GLOBALFUTURES',
  globalfutures: 'GLOBALFUTURES',
  equity: 'GLOBALFUTURES',
  equitysim: 'GLOBALFUTURES',
  us: 'GLOBALFUTURES',
};

export function parseCommand(text, botUsername = null) {
  const m = String(text ?? '').trim().match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] && botUsername && m[2].toLowerCase() !== String(botUsername).toLowerCase()) return null;
  return {
    name: m[1].toLowerCase(),
    args: String(m[3] || '').trim(),
    mentioned: Boolean(m[2]),
  };
}

export function resolveCommand(name, args = '') {
  const raw = String(name || '').toLowerCase();
  if (raw === 'gold' || raw === 'silver') return { name: 'signals', args: 'metals' };
  if (raw === 'nse' || raw === 'fnoboard' || raw === 'fno-board') return { name: 'fnoboard', args: String(args || '').trim() };
  if (raw === 'fnoauto' || raw === 'fno-auto' || raw === 'fnoauto-status') return { name: 'fno', args: String(args || '').trim() };
  const mapped = ALIASES[raw] || raw;
  return { name: mapped, args: String(args || '').trim() };
}

export function marketFromArgs(value, fallback = 'CRYPTO') {
  const key = String(value || '').trim().toLowerCase();
  return MARKET_ALIASES[key] || fallback;
}

export function isMarketArg(value) {
  const key = String(value || '').trim().toLowerCase();
  // 'fno'/'nse' are separate F&O commands, never MTF markets.
  return !key || Boolean(MARKET_ALIASES[key]);
}

export function inferDesk(text) {
  const s = String(text || '');
  if (/\.(?:ns|bo)\b/i.test(s)) return 'india';
  if (/\b(nifty|banknifty|bank nifty|sensex|nse|bse|india|indian|stock|equity|groww|dhan|reliance|tcs|hdfc|icici|infy|sbin|axis|itc|airtel|bharti|maruti|sunpharma|drreddy|cipla|wipro|hcl|techm|tata|adani|mahindra|bajaj|kotak|ongc|ntpc|powergrid|coalindia|vedanta|jsw|hindalco|ultracemco|asianpaint|nestle|britannia|dabur|godrej|pidilite|titan|zomato|paytm|nykaa|dmart)\b/i.test(s)) {
    return 'india';
  }
  if (/\b(btc|eth|sol|bnb|xrp|doge|ada|avax|dot|matic|link|uni|shib|trx|ltc|bch|near|atom|apt|arb|op|sui|pepe|wif|fil|etc|xlm|hbar|inj|tia|sei|rndr|fet|gala|sand|mana|axs|aave|mkr|crv|ldo|dydx|jup|pyth|ena|ton|bonk|floki|crypto|coin|coindcx|futures|perp|usdt|gold|silver|xau|xag)\b/i.test(s)) {
    return 'crypto';
  }
  return null;
}

const settled = (result, label) => {
  if (result.status === 'fulfilled') return { value: result.value, error: null };
  const reason = result.reason;
  return { value: null, error: `${label}: ${reason?.userMessage || reason?.message || 'failed'}` };
};

const timed = async (fn, clock) => {
  const started = clock();
  const data = await fn();
  return { ...data, latencyMs: Math.max(0, clock() - started) };
};

const positionsKeyboard = () => [
  [{ text: '🔄 Refresh', callback_data: 'c:positions' }, { text: '💰 P&L', callback_data: 'c:pnl' }],
  [{ text: '📊 Status', callback_data: 'c:status' }, { text: '☰ Menu', callback_data: 'c:menu' }],
];

const pnlKeyboard = () => [
  [{ text: '📅 Today', callback_data: 'c:pnl' }, { text: '📆 Week', callback_data: 'c:pnl:week' }],
  [{ text: '🔄 Refresh', callback_data: 'c:pnl' }, { text: '☰ Menu', callback_data: 'c:menu' }],
];

const healthKeyboard = () => [
  [{ text: '🔄 Refresh', callback_data: 'c:health' }, { text: '📊 Status', callback_data: 'c:status' }],
  [{ text: '☰ Menu', callback_data: 'c:menu' }],
];

const weeklyKeyboard = () => [
  [{ text: '🔄 Refresh', callback_data: 'c:weekly' }, { text: '💰 P&L', callback_data: 'c:pnl' }],
  [{ text: '☰ Menu', callback_data: 'c:menu' }],
];

const MARKET_LABELS = {
  CRYPTO: 'CRYPTO',
  INDIA: 'INDIA',
  FUTURES: 'FUTURES',
  GLOBALFUTURES: 'GLOBAL FUTURES',
  METALS: 'GOLD / SILVER',
};

function marketTitle(market, prefix = 'MTF') {
  return `${MARKET_LABELS[market] || market} ${prefix}`;
}

function boardOptions(market, { fresh = false, now } = {}) {
  const metalsOnly = market === 'METALS';
  const fetchMarket = metalsOnly ? 'CRYPTO' : market;
  return {
    fetchMarket,
    metalsOnly,
    options: {
      title: marketTitle(market, fresh ? 'FRESH SCAN' : 'MTF SIGNALS'),
      market,
      metalsOnly,
      showMetals: fetchMarket === 'CRYPTO' && !metalsOnly,
      showEquity: fetchMarket === 'CRYPTO' && !metalsOnly,
      maxRows: fresh ? 6 : 6,
      maxMetals: 4,
      maxEquity: 4,
      fresh,
      now,
    },
  };
}


const FNO_UNDERLYINGS = ['NIFTY', 'SENSEX', 'BANKNIFTY'];

export function parseFnoArgs(args = '') {
  const raw = String(args || '').trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  const lower = parts.map((s) => s.toLowerCase());
  const out = {
    fresh: false, on: false, off: false, mode: null, underlying: null,
    paper: false, live: false, name: null, lots: null, watch: null,
  };
  if (lower.includes('fresh') || lower.includes('reload')) out.fresh = true;
  if (lower.includes('on') || lower.includes('start')) out.on = true;
  if (lower.includes('off') || lower.includes('stop') || lower.includes('disable')) out.off = true;
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'paper') out.paper = true;
    if (low === 'live') out.live = true;
    if (low === 'paper' || low === 'live') out.mode = low;
    if (FNO_UNDERLYINGS.includes(part.toUpperCase())) out.underlying = part.toUpperCase();
    const lots = part.match(/^(\d+)(?:l|lot|lots)?$/i);
    if (lots && Number(lots[1]) >= 1 && Number(lots[1]) <= 25) out.lots = Number(lots[1]);
  }
  const nameIdx = parts.findIndex((s) => /^(nifty|sensex|banknifty)\d/i.test(s) || /^\d+(ce|pe)$/i.test(s));
  if (nameIdx >= 0) out.name = parts.slice(nameIdx).join(' ');
  if (parts.length && !out.underlying && !out.name && !out.mode && !out.fresh && !out.on && !out.off && !out.lots) {
    out.name = raw;
  }
  if (!out.mode) out.mode = out.paper ? 'paper' : out.live ? 'live' : null;
  return out;
}

export function parseTradeArgs(args = '') {
  const raw = String(args || '').trim();
  const tokens = raw.split(/\s+/).filter(Boolean);
  const out = { symbol: null, side: null, mode: 'paper', marginUSDT: null, leverage: null, qtyINR: null };
  for (const token of tokens) {
    const low = token.toLowerCase();
    if (low === 'paper') { out.mode = 'paper'; continue; }
    if (low === 'live') { out.mode = 'live'; continue; }
    if (low === 'long' || low === 'buy') { out.side = 'LONG'; continue; }
    if (low === 'short' || low === 'sell') { out.side = 'SHORT'; continue; }
    const lev = token.match(/^(\d+(?:\.\d+)?)x$/i);
    if (lev) { out.leverage = Number(lev[1]); continue; }
    const usdt = token.match(/^(\d+(?:\.\d+)?)\s*(usdt|u)$/i);
    if (usdt) { out.marginUSDT = Number(usdt[1]); continue; }
    // Bare number = margin in USDT (documented shorthand: /trade BTC long paper 50 5x).
    if (/^\d+(?:\.\d+)?$/.test(token)) { out.marginUSDT = Number(token); continue; }
    const inr = token.match(/^₹?(\d+(?:\.\d+)?)\s*(inr|rs)?$/i);
    if (inr && /₹|inr|rs/i.test(token)) { out.qtyINR = Number(inr[1]); continue; }
    if (/^[A-Za-z]{2,12}$/.test(token) && !/^(long|short|buy|sell|paper|live)$/.test(low)) {
      out.symbol = token.toUpperCase();
    }
  }
  return out;
}

export function createCommandHandlers({ api, tg, config, clock = () => Date.now(), logger = null } = {}) {
  const histories = new Map(); // `${chatId}:${desk}` -> { messages, at }
  const lastDesk = new Map();
  const lastAgentAt = new Map();
  const lastScanAt = new Map();

  const clearHistory = (chatId) => {
    const prefix = `${chatId}:`;
    for (const key of histories.keys()) if (key.startsWith(prefix)) histories.delete(key);
  };

  const askAgent = async (ctx, forcedDesk = null) => {
    const question = String(ctx.args || '').trim();
    if (!question) {
      return {
        text: 'Usage: question bhejo, ya /crypto &lt;question&gt; / /india &lt;question&gt;.\n\nExample: <i>BTC ab long ya short?</i>',
        keyboard: baseKeyboard('c:menu'),
      };
    }
    if (question.length > config.maxAgentChars) {
      return {
        text: `⚠️ Question bahut lambi hai (${question.length} chars). Max ${config.maxAgentChars}.`,
        keyboard: baseKeyboard('c:menu'),
      };
    }
    const now = clock();
    const last = lastAgentAt.get(ctx.chatId);
    if (last && now - last < 1500) {
      return { text: '⏳ Thoda ruko — pichla AI request abhi chal raha hai.', keyboard: baseKeyboard('c:menu') };
    }
    lastAgentAt.set(ctx.chatId, now);

    const inferred = forcedDesk || inferDesk(question) || lastDesk.get(ctx.chatId) || 'crypto';
    const desk = inferred === 'india' ? 'india' : 'crypto';
    lastDesk.set(ctx.chatId, desk);

    const key = `${ctx.chatId}:${desk}`;
    const entry = histories.get(key) || { messages: [], at: 0 };
    if (now - entry.at > 2 * 60 * 60 * 1000) entry.messages = [];
    const messages = [...entry.messages, { role: 'user', content: question }].slice(-10);

    Promise.resolve(tg.typing?.(ctx.chatId)).catch(() => {});
    const data = await api.agent(desk, messages, { timeoutMs: config.agentTimeoutMs });
    const text = String(data?.text || '').trim();
    if (!text) throw new Error('Agent ne khali jawab diya');
    entry.messages = [...messages, { role: 'assistant', content: text }].slice(-10);
    entry.at = now;
    histories.set(key, entry);
    logger?.debug('agent answered', { desk, tools: Array.isArray(data?.toolsUsed) ? data.toolsUsed.length : 0 });
    return agentResult(text, {
      desk,
      engine: data?.engine,
      toolsUsed: data?.toolsUsed,
      session: data?.session,
    });
  };

  const handlers = {
    async start(ctx) {
      return startResult(config);
    },

    async menu() {
      return menuResult();
    },

    async help() {
      return helpResult();
    },

    async id(ctx) {
      return idResult(ctx.message, config);
    },

    async reset(ctx) {
      clearHistory(ctx.chatId);
      return { text: '🧹 Is chat ka AI context clear ho gaya.', keyboard: baseKeyboard('c:menu') };
    },

    async status(ctx) {
      if (ctx.refresh) api.invalidateAuto?.();
      const [healthR, autoR, posR, paperR, pushR, pingR] = await Promise.allSettled([
        api.health(),
        api.mtfAutoStatus(),
        api.positions(),
        api.paper(),
        api.pushStatus(),
        timed(() => api.ping(), clock),
      ]);
      const health = settled(healthR, 'health');
      const auto = settled(autoR, 'auto');
      const pos = settled(posR, 'positions');
      const paper = settled(paperR, 'paper');
      const push = settled(pushR, 'push');
      const ping = settled(pingR, 'ping');
      const errors = [health, auto, pos, paper, push, ping].map((x) => x.error).filter(Boolean);
      return {
        text: formatStatus({
          health: health.value,
          auto: auto.value,
          positions: pos.value,
          paper: paper.value,
          push: push.value,
          ping: ping.value,
          errors,
        }, clock()),
        keyboard: baseKeyboard('c:status'),
      };
    },

    async health(ctx) {
      const [healthR, opR, pingR] = await Promise.allSettled([
        api.health(),
        api.operationalHealth(),
        timed(() => api.ping(), clock),
      ]);
      const health = settled(healthR, 'health');
      const op = settled(opR, 'operational health');
      const ping = settled(pingR, 'ping');
      const errors = [health, op, ping].map((x) => x.error).filter(Boolean);
      return {
        text: formatHealth({
          health: health.value,
          opHealth: op.value,
          ping: ping.value,
          errors,
        }, clock()),
        keyboard: healthKeyboard(),
      };
    },

    async positions() {
      const [posR, paperR] = await Promise.allSettled([api.positions(), api.paper()]);
      const pos = settled(posR, 'positions');
      const paper = settled(paperR, 'paper');
      return {
        text: formatPositions({
          positions: pos.value,
          paper: paper.value,
          errors: [pos.error, paper.error].filter(Boolean),
        }, clock()),
        keyboard: positionsKeyboard(),
      };
    },

    async pnl(ctx) {
      const arg = String(ctx.args || '').trim().toLowerCase();
      if (['week', 'weekly', 'hafta', 'hafte'].includes(arg)) {
        const data = await api.weekly({ timeoutMs: config.weeklyTimeoutMs });
        return { ...weeklyResult(data, { title: 'P&L — WEEK', now: clock() }), keyboard: weeklyKeyboard() };
      }
      if (arg && !['today', 'aaj', 'day'].includes(arg)) {
        return { text: 'Usage: /pnl [today|week]', keyboard: pnlKeyboard() };
      }
      const [posR, paperR] = await Promise.allSettled([api.positions(), api.paper()]);
      const pos = settled(posR, 'positions');
      const paper = settled(paperR, 'paper');
      return {
        text: formatPnlToday({
          positions: pos.value,
          paper: paper.value,
          errors: [pos.error, paper.error].filter(Boolean),
        }, clock()),
        keyboard: pnlKeyboard(),
      };
    },

    async auto(ctx) {
      if (ctx.refresh) api.invalidateAuto?.();
      const status = await api.mtfAutoStatus();
      const arg = String(ctx.args || '').trim().toLowerCase();

      if (!arg || arg === 'status') {
        return { text: autoStatusText(status, clock()), keyboard: autoKeyboard(status) };
      }
      if (arg === 'off') {
        if (!status.enabled) return { text: autoStatusText(status, clock()), keyboard: autoKeyboard(status) };
        const next = await api.toggleAuto(false);
        return { ...autoActionResult('off', next), keyboard: autoKeyboard(next) };
      }
      if (arg === 'on') {
        if (status.enabled) return { text: autoStatusText(status, clock()), keyboard: autoKeyboard(status) };
        return confirmationResult('on', status, { ttlMs: config.confirmTtlMs });
      }
      if (arg === 'paper' || arg === 'live') {
        const current = String(status.executionMode || 'paper').toLowerCase();
        if (current === arg) return { text: autoStatusText(status, clock()), keyboard: autoKeyboard(status) };
        if (arg === 'paper') {
          await api.setAutoConfig({ executionMode: 'paper' });
          const next = await api.mtfAutoStatus();
          return autoActionResult('paper', next);
        }
        if (!status.coindcxConnected) {
          return {
            text: '⛔ Live mode blocked: CoinDCX credentials connected nahi hain. Pehle site par connection check karo.',
            keyboard: autoKeyboard(status),
          };
        }
        if (status.killSwitch) {
          return {
            text: '⛔ Live mode blocked: kill switch ON hai. Pehle kill switch clear karo.',
            keyboard: autoKeyboard(status),
          };
        }
        return confirmationResult('live', status, { ttlMs: config.confirmTtlMs });
      }
      return {
        text: 'Usage: /auto [status|on|off|paper|live]',
        keyboard: autoKeyboard(status),
      };
    },

    async alerts(ctx) {
      const push = await api.pushStatus();
      return alertsResult(push, clock());
    },

    async weekly() {
      const data = await api.weekly({ timeoutMs: config.weeklyTimeoutMs });
      return { ...weeklyResult(data, { title: 'WEEKLY REVIEW', now: clock() }), keyboard: weeklyKeyboard() };
    },

    async ping() {
      const data = await timed(() => api.ping(), clock);
      return pingResult({ ping: data, latencyMs: data.latencyMs, uptimeSec: process.uptime() }, clock());
    },

    async version() {
      let ping = null;
      try { ping = await timed(() => api.ping(), clock); } catch { ping = null; }
      return {
        text: formatVersion({ ping, config, uptimeSec: process.uptime(), now: clock() }),
        keyboard: baseKeyboard('c:version'),
      };
    },

    async signals(ctx) {
      const raw = String(ctx.args || '').trim();
      if (!isMarketArg(raw)) {
        return { text: 'Usage: /signals [crypto|india|metals|futures|global]', keyboard: signalKeyboard() };
      }
      const market = marketFromArgs(raw, 'CRYPTO');
      const { fetchMarket, options } = boardOptions(market, { now: clock() });
      const board = await api.mtfBoard(fetchMarket, {
        fresh: false,
        limit: 8,
        timeoutMs: config.boardTimeoutMs,
      });
      return {
        text: formatBoard(board, options),
        keyboard: signalKeyboard(),
      };
    },

    async scan(ctx) {
      const now = clock();
      const raw = String(ctx.args || '').trim();
      if (!isMarketArg(raw)) {
        return { text: 'Usage: /scan [crypto|india|metals|futures|global]', keyboard: signalKeyboard() };
      }
      const last = lastScanAt.get(ctx.chatId);
      if (last && now - last < 20000) {
        return {
          text: `⏳ Fresh scan cooldown: ${Math.ceil((20000 - (now - last)) / 1000)}s baad try karo.`,
          keyboard: signalKeyboard(),
        };
      }
      lastScanAt.set(ctx.chatId, now);
      const market = marketFromArgs(raw, 'CRYPTO');
      const { fetchMarket, options } = boardOptions(market, { fresh: true, now });
      const board = await api.mtfBoard(fetchMarket, {
        fresh: true,
        limit: 8,
        timeoutMs: config.boardTimeoutMs,
      });
      return {
        text: formatBoard(board, { ...options, title: marketTitle(market, 'FRESH SCAN') }),
        keyboard: signalKeyboard(),
      };
    },


    async fno(ctx) {
      if (ctx.refresh) api.invalidateFno?.();
      const arg = String(ctx.args || '').trim().toLowerCase();
      const status = await api.fnoAutoStatus();
      if (arg === 'on' || arg === 'start') {
        if (status.config?.enabled) return { text: formatFnoStatus(status, clock()), keyboard: fnoKeyboard(status) };
        return confirmationResult('fno-on', status, { ttlMs: config.confirmTtlMs });
      }
      if (arg === 'off' || arg === 'stop' || arg === 'disable') {
        if (!status.config?.enabled) return { text: formatFnoStatus(status, clock()), keyboard: fnoKeyboard(status) };
        const next = await api.toggleFnoAuto(false);
        return { text: `🛑 <b>NSE F&amp;O AUTO OFF</b>\n\n${formatFnoStatus(next, clock())}`, keyboard: fnoKeyboard(next) };
      }
      if (arg === 'paper' || arg === 'live') {
        const cur = String(status.config?.mode || 'paper').toLowerCase();
        if (cur === arg) return { text: formatFnoStatus(status, clock()), keyboard: fnoKeyboard(status) };
        if (arg === 'paper') {
          await api.setFnoConfig({ mode: 'paper' });
          const next = await api.fnoAutoStatus();
          return { text: `🧪 <b>NSE F&amp;O: PAPER MODE</b>\n\n${formatFnoStatus(next, clock())}`, keyboard: fnoKeyboard(next) };
        }
        if (!status.angelConnected) {
          return { text: '⛔ F&O LIVE blocked: Angel One connected nahi hai. Pehle site par Angel connect karo.', keyboard: fnoKeyboard(status) };
        }
        if (status.globalKillSwitch) {
          return { text: '⛔ F&O LIVE blocked: global kill switch ON hai.', keyboard: fnoKeyboard(status) };
        }
        return confirmationResult('fno-live', status, { ttlMs: config.confirmTtlMs });
      }
      return { text: formatFnoStatus(status, clock()), keyboard: fnoKeyboard(status) };
    },

    async fnoboard(ctx) {
      const parsed = parseFnoArgs(ctx.args);
      // "live <contract name>" comes from the F&O Live button — a real order
      // must never fire without an inline Confirm tap.
      if (parsed.mode === 'live' && parsed.name) {
        return confirmationResult('fno-trade-live', parsed, { ttlMs: config.confirmTtlMs });
      }
      const board = await api.fnoBoard({ fresh: parsed.fresh, timeoutMs: config.boardTimeoutMs });
      const trades = Array.isArray(board?.trades) ? board.trades : [];
      const first = trades.find((t) => t.strongBoardQualified || t.strongSignal) || null;
      return {
        text: formatFnoBoard(board, { fresh: parsed.fresh, now: clock(), limit: 6 }),
        keyboard: first ? [
          [{ text: '🧪 Paper 1st trade', callback_data: `c:fno:paper:${encodeURIComponent(first.name)}` }],
          [{ text: '🔄 Fresh', callback_data: 'c:fno:board:fresh' }, { text: '🤖 F&O auto', callback_data: 'c:fno' }],
          [{ text: '☰ Menu', callback_data: 'c:menu' }],
        ] : fnoBoardKeyboard(),
      };
    },

    async chain(ctx) {
      const raw = String(ctx.args || '').trim().toUpperCase();
      const symbol = FNO_UNDERLYINGS.includes(raw) ? raw : 'NIFTY';
      const data = await api.fnoChain(symbol);
      const spot = data?.spot ?? data?.underlying?.spot ?? null;
      const rows = Array.isArray(data?.rows) ? data.rows : Array.isArray(data?.chain) ? data.chain : [];
      const lines = [`📋 <b>${esc(symbol)} OPTION CHAIN</b>`, spot != null ? `Spot: <b>${num(spot, 2)}</b>` : null, `Rows: ${num(rows.length, 0)}`, ''];
      if (!rows.length) lines.push('⚪ Chain rows nahi aaye (market closed ya fetch fail).');
      else rows.slice(0, 8).forEach((r) => {
        const ce = r.CE || r.ce || {};
        const pe = r.PE || r.pe || {};
        lines.push(`<b>${num(r.strike, 0)}</b> · CE ₹${num(ce.ltp ?? ce.price, 2)} OI ${num(ce.oi, 0)} · PE ₹${num(pe.ltp ?? pe.price, 2)} OI ${num(pe.oi, 0)}`);
      });
      lines.push('', `<i>Updated ${istTime(clock())}</i>`);
      return { text: lines.filter(Boolean).join('\n'), keyboard: [[{ text: '📡 F&O board', callback_data: 'c:fno:board' }, { text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async prices(ctx) {
      const raw = String(ctx.args || '').trim();
      const symbols = raw ? raw.split(/[,\s]+/).filter(Boolean) : ['BTC', 'ETH', 'SOL', 'BNB', 'XRP'];
      const rows = await api.cryptoPrices(symbols);
      return { text: formatCryptoPrices(rows, { now: clock() }), keyboard: [[{ text: '🔄 Refresh', callback_data: 'c:prices' }, { text: '💼 Wallet', callback_data: 'c:wallet' }], [{ text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async futures(ctx) {
      const data = await api.futuresMarkets();
      return { text: formatFuturesMarkets(data, { filter: String(ctx.args || '').trim(), limit: 8, now: clock() }), keyboard: [[{ text: '🔄 Refresh', callback_data: 'c:futures' }, { text: '₿ Prices', callback_data: 'c:prices' }], [{ text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async wallet(ctx) {
      const data = await api.wallet();
      return { text: formatWallet(data, clock()), keyboard: [[{ text: '🔄 Refresh', callback_data: 'c:wallet' }, { text: '₿ Prices', callback_data: 'c:prices' }], [{ text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async trade(ctx) {
      const t = parseTradeArgs(ctx.args);
      if (!t.symbol || !t.side) {
        return {
          text: 'Usage: /trade &lt;SYMBOL&gt; &lt;long|short&gt; [paper|live] [margin USDT] [leverage]\n\nExample: <code>/trade BTC long paper 50 5x</code>\nLive trades always need an inline Confirm tap.',
          keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]],
        };
      }
      if (t.mode === 'live') return confirmationResult('trade-live', t, { ttlMs: config.confirmTtlMs });
      let res;
      try {
        res = await api.executeFutures(t);
      } catch (error) {
        // The server rejects gate-blocked trades with a 400 — surface the
        // gauntlet reason instead of a generic transport error.
        return { text: `⛔ Trade rejected: ${esc(String(error?.userMessage || error?.message || 'unknown'))}`, keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]] };
      }
      if (!res?.ok) return { text: `⛔ Trade rejected: ${esc(String(res?.error || res?.reason || 'unknown'))}`, keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]] };
      const f = res.filled || {};
      return {
        text: `🧪 <b>PAPER TRADE OPEN</b>\n<b>${esc(t.symbol)}</b> ${t.side} · ${num(f.qty, 6)} @ ₹${num(f.price, 4)} · ${t.marginUSDT ? `${num(t.marginUSDT, 0)} USDT margin` : ''}${t.leverage ? ` · ${num(t.leverage, 0)}x` : ''}`,
        keyboard: [[{ text: '💼 Positions', callback_data: 'c:positions' }, { text: '☰ Menu', callback_data: 'c:menu' }]],
      };
    },

    async exec(ctx) {
      const arg = String(ctx.args || '').trim().toLowerCase();
      const st = await api.execStatus();
      if (arg === 'kill' || arg === 'kill1' || arg === 'halt') {
        return confirmationResult('kill-1', st, { ttlMs: config.confirmTtlMs });
      }
      if (arg === 'clear' || arg === 'clear-kill') {
        return confirmationResult('kill-clear', st, { ttlMs: config.confirmTtlMs });
      }
      return { text: formatExecStatus(st, clock()), keyboard: execKeyboard(st) };
    },

    async agent(ctx) {
      const arg = String(ctx.args || '').trim().toLowerCase();
      const desk = arg.includes('india') || arg.includes('nse') ? 'india' : 'crypto';
      const actionWord = arg.replace(/\b(crypto|india|nse)\b/g, '').trim();
      const st = await api.agentStatus(desk);
      if (actionWord === 'on' || actionWord === 'start' || actionWord === 'paper') {
        if (st.state?.running && String(st.config?.mode || '') === 'paper') return { text: formatAgentStatus(st, desk, clock()), keyboard: [[{ text: '🔴 Stop', callback_data: `c:agent:stop:${desk}` }, { text: '☰ Menu', callback_data: 'c:menu' }]] };
        return confirmationResult('agent-on', { desk, mode: 'paper' }, { ttlMs: config.confirmTtlMs });
      }
      if (actionWord === 'live') {
        return confirmationResult('agent-live', { desk, mode: 'live' }, { ttlMs: config.confirmTtlMs });
      }
      if (actionWord === 'off' || actionWord === 'stop') {
        const next = await api.stopAgent(desk);
        return { text: `🛑 <b>${desk === 'india' ? 'INDIA' : 'CRYPTO'} AGENT STOPPED</b>\n\n${formatAgentStatus(next || st, desk, clock())}`, keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]] };
      }
      if (actionWord && actionWord !== 'status') {
        const question = ctx.args.replace(/\b(crypto|india|nse)\b/i, '').trim();
        if (question) return askAgent({ ...ctx, args: question }, desk);
      }
      return { text: formatAgentStatus(st, desk, clock()), keyboard: [[{ text: '🟢 Start paper', callback_data: `c:agent:start:${desk}` }, { text: '🛑 Stop', callback_data: `c:agent:stop:${desk}` }], [{ text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async protrader(ctx) {
      const arg = String(ctx.args || '').trim().toLowerCase();
      const st = await api.proTraderStatus();
      if (arg === 'on' || arg === 'start' || arg === 'paper') {
        if (st.running && String(st.mode || '') === 'paper') return { text: formatProTrader(st, clock()), keyboard: [[{ text: '🛑 Stop', callback_data: 'c:pt:stop' }, { text: '☰ Menu', callback_data: 'c:menu' }]] };
        return confirmationResult('pt-on', st, { ttlMs: config.confirmTtlMs });
      }
      if (arg === 'live') return confirmationResult('pt-live', st, { ttlMs: config.confirmTtlMs });
      if (arg === 'off' || arg === 'stop') {
        const next = await api.stopProTrader();
        return { text: `🛑 <b>PRO TRADER AUTO STOPPED</b>\n\n${formatProTrader(next || st, clock())}`, keyboard: [[{ text: '☰ Menu', callback_data: 'c:menu' }]] };
      }
      return { text: formatProTrader(st, clock()), keyboard: [[{ text: '🟢 Start paper', callback_data: 'c:pt:start' }, { text: '🛑 Stop', callback_data: 'c:pt:stop' }], [{ text: '☰ Menu', callback_data: 'c:menu' }]] };
    },

    async crypto(ctx) {
      if (!String(ctx.args || '').trim()) return handlers.signals({ ...ctx, args: 'crypto' });
      return askAgent(ctx, 'crypto');
    },

    async india(ctx) {
      if (!String(ctx.args || '').trim()) return handlers.signals({ ...ctx, args: 'india' });
      return askAgent(ctx, 'india');
    },

    async ask(ctx) {
      return askAgent(ctx);
    },
  };

  return { handlers, clearHistory, inferDesk };
}

function autoStatusText(status, now) {
  return formatAutoStatus(status, now);
}
