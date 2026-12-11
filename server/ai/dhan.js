// ============================================================
// server/ai/dhan.js — DHAN HQ v2 BROKER CONNECTOR (India, NSE equity)
// ------------------------------------------------------------
// v6.5 — India desk LIVE execution venue (the India twin of
// ../mcp/coindcx.js for credentials + transport). Dhan is chosen
// over Zerodha Kite deliberately: Kite's request-token session
// expires DAILY and needs an interactive OAuth re-login, while
// Dhan's access-token is long-lived — the only sane choice for an
// automated, signal-gated execution flow.
//
//   • creds: mcp-dhan.json { clientId, accessToken } (store.js +
//     encrypted durable backup — same pipeline as CoinDCX keys)
//   • instrument master: Dhan's public scrip CSV → NSE-equity
//     tradingSymbol → securityId map, cached to dhan-scrips.json
//     (24h refresh, in-flight dedupe, honest null on failure)
//   • transport: dhanPrivate() POST/GET with access-token +
//     client-id headers; NEVER trusts a client-supplied price
//
// Nothing here decides WHEN to trade — indiaOrders.js owns the
// gauntlet. This file only knows HOW to talk to Dhan.
// ============================================================
import { loadJSON, saveJSON } from '../lib/store.js';
import { durablePut } from '../mcp/durable.js';

const CREDS_FILE = 'mcp-dhan.json';
const SCRIPS_FILE = 'dhan-scrips.json';
const SCRIP_URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
const BASE = 'https://api.dhan.co/v2';
const SCRIP_TTL_MS = 24 * 3600_000;

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

// ---------------- credentials ----------------
export function dhanCreds() {
  return loadJSON(CREDS_FILE, null);
}
export function dhanConnected() {
  const c = dhanCreds();
  return !!(c && c.clientId && c.accessToken);
}
export function dhanConnect(clientId, accessToken) {
  const id = String(clientId || '').trim();
  const tok = String(accessToken || '').trim();
  if (!/^\d{4,12}$/.test(id)) {
    throw Object.assign(new Error('Dhan Client ID must be 4-12 digits (find it in the Dhan app → Profile)'), { status: 400 });
  }
  if (!tok || tok.length < 20 || /\s/.test(tok)) {
    throw Object.assign(new Error('Dhan Access Token looks invalid (expected a long token from Dhan HQ web → Access Token generator)'), { status: 400 });
  }
  const creds = { clientId: id, accessToken: tok, connectedAt: Date.now() };
  saveJSON(CREDS_FILE, creds);
  try { durablePut(CREDS_FILE, creds); } catch { /* best-effort */ }
  return creds;
}
export function dhanDisconnect() {
  saveJSON(CREDS_FILE, null);
  try { durablePut(CREDS_FILE, null); } catch { /* best-effort */ }
}

// ---------------- transport ----------------
/**
 * Signed-ish request: Dhan auth = static headers (access-token +
 * client-id). method/body optional. Returns parsed JSON or throws
 * with the Dhan error message surfaced (apiKey NEVER in the text).
 */
export async function dhanPrivate(path, { method = 'POST', body } = {}) {
  const c = dhanCreds();
  if (!c?.clientId || !c?.accessToken) throw new Error('Dhan not connected');
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'client-id': c.clientId,
      'access-token': c.accessToken,
    },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(12_000),
  });
  let j = null;
  try { j = await r.json(); } catch { /* non-JSON error body */ }
  if (!r.ok) {
    const msg = j?.errorMessage || j?.message || j?.error || `Dhan API ${r.status}`;
    throw Object.assign(new Error(String(msg).slice(0, 200)), { status: r.status });
  }
  return j;
}

// ---------------- instrument master ----------------
/** CSV → securityId map. Exported for tests (pure). */
export function parseScripCsv(text) {
  const map = {};
  if (!text || typeof text !== 'string') return map;
  const lines = text.split('\n');
  if (lines.length < 2) return map;
  const header = lines[0].split(',').map(h => h.trim().toUpperCase());
  const col = (name) => header.indexOf(name);
  const iSym = col('SEM_TRADING_SYMBOL');
  const iId = col('SEM_SCRIP_ID');
  const iExch = col('SEM_EXM_EXCH_ID');
  const iSeg = col('SEM_SEGMENT');
  const iInstr = col('SEM_INSTRUMENT_NAME');
  const iLot = col('SEM_LOT_UNITS');
  const iTick = col('SEM_TICK_SIZE');
  if (iSym < 0 || iId < 0) return map;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line) continue;
    const f = line.split(',');
    const symbol = (f[iSym] || '').trim().toUpperCase();
    const id = (f[iId] || '').trim();
    if (!symbol || !id || map[symbol]) continue;
    // NSE cash segment equity only: exchange NSE, segment E (equity),
    // instrument EQUITY (case-tolerant — Dhan has used both cases).
    const exch = (f[iExch] || '').trim().toUpperCase();
    const seg = (f[iSeg] || '').trim().toUpperCase();
    const instr = (f[iInstr] || '').trim().toUpperCase();
    if (exch !== 'NSE') continue;
    if (seg !== 'E' && seg !== 'EQ') continue;
    if (instr && instr !== 'EQUITY') continue;
    const lot = Number(f[iLot]);
    const tick = Number(f[iTick]);
    map[symbol] = {
      securityId: id,
      lotUnits: Number.isFinite(lot) && lot > 0 ? lot : 1,
      tickSize: Number.isFinite(tick) && tick > 0 ? tick : 0.05,
    };
  }
  return map;
}

let _scripInflight = null;
async function loadScripMap(force = false) {
  const cached = loadJSON(SCRIPS_FILE, null);
  const fresh = cached && Number.isFinite(cached.updatedAt) && Date.now() - cached.updatedAt < SCRIP_TTL_MS
    && cached.map && Object.keys(cached.map).length > 1000;
  if (!force && fresh) return cached.map;
  if (_scripInflight) return _scripInflight;
  _scripInflight = (async () => {
    try {
      const r = await fetch(SCRIP_URL, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`scrip master HTTP ${r.status}`);
      const text = await r.text();
      const map = parseScripCsv(text);
      if (Object.keys(map).length > 1000) {
        const store = { updatedAt: Date.now(), map };
        saveJSON(SCRIPS_FILE, store);
        return map;
      }
      throw new Error('scrip master parsed too small');
    } catch (e) {
      // stale cache beats no cache (symbols rarely change ids)
      if (cached?.map && Object.keys(cached.map).length > 1000) return cached.map;
      throw e;
    } finally {
      _scripInflight = null;
    }
  })();
  return _scripInflight;
}

/** tradingSymbol → { securityId, lotUnits, tickSize } | null */
export async function resolveDhanSymbol(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym) return null;
  try {
    const map = await loadScripMap();
    return map[sym] || null;
  } catch {
    return null;
  }
}
export async function scripMasterStatus() {
  const cached = loadJSON(SCRIPS_FILE, null);
  return {
    cached: !!(cached?.map && Object.keys(cached.map).length > 1000),
    symbols: cached?.map ? Object.keys(cached.map).length : 0,
    updatedAt: cached?.updatedAt || null,
  };
}

// ---------------- order placement ----------------
/**
 * v21.23.2: PURE order-body builder (dhanPlaceOrder se extract) — side-vocabulary
 * matrix ab DIRECTLY testable hai. Pehle ye logic dhanPlaceOrder ke andar thi aur
 * internal dhanPrivate call ke peeche chhupi thi — isliye SHORT→BUY inversion
 * kabhi test se pakda nahi gaya.
 *
 * SIGNAL-DIRECTION INVERSION FIX: ye body DO vocabularies se build hoti hai —
 * India execution paths (executeIndiaSignal entry + broker SL, watcher
 * trailing-SL, agent SL-update) 'LONG'/'SHORT' bhejte hain, watcher exits
 * 'BUY'/'SELL'. Purana `String(side) !== 'SELL'` check 'SHORT' ko bhi BUY
 * treat karta tha:
 *   • India LIVE SHORT entry → exchange par BUY order (journal SHORT, real
 *     position LONG — P&L ulti dikhti thi) — "short signal ka long" bug.
 *   • SHORT position ka protective SL → SELL order (cover karne ke bajaye
 *     double-short — position unprotected + risk doubled).
 * Dono vocabularies explicitly map karo; koi bhi unknown value BUY default
 * nahi karti (fail-honest: SELL bhi nahi — call-site fix maangti hai).
 */
export function dhanOrderBody({ symbol, securityId, side, quantity, kind = 'ENTRY', triggerPrice = null }) {
  const s = String(side || '').toUpperCase();
  // v21.23.12 [DOCTRINE HONESTY]: comment "unknown value BUY default nahi
  // karti (fail-honest: SELL bhi nahi)" bolta tha par code `buy = s ===
  // 'BUY' || s === 'LONG'` unknown ko SILENT-SELL kar deta tha — v21.23.9
  // ka futuresOrderBody doctrine yahan apply: unknown side = LOUD THROW
  // (call-site fix maangti hai), kabhi silent order nahi.
  if (s !== 'BUY' && s !== 'SELL' && s !== 'LONG' && s !== 'SHORT') {
    throw Object.assign(new Error(`dhanOrderBody: unknown side "${side}" — BUY/SELL/LONG/SHORT hi allowed (fail-honest)`), { status: 400 });
  }
  const buy = s === 'BUY' || s === 'LONG';
  const body = {
    transactionType: kind === 'SL' ? (buy ? 'SELL' : 'BUY') : buy ? 'BUY' : 'SELL', // SL order is the protective EXIT side
    exchangeSegment: 'NSE_EQ',
    productType: 'INTRADAY',
    orderType: kind === 'SL' ? 'STOP_LOSS_MARKET' : 'MARKET',
    tradingSymbol: String(symbol).toUpperCase(),
    securityId: String(securityId),
    quantity: Math.floor(Number(quantity)),
    validity: 'DAY',
  };
  if (kind === 'SL') {
    const tp = Number(triggerPrice);
    if (!(tp > 0)) throw Object.assign(new Error('SL order needs a positive triggerPrice'), { status: 400 });
    body.triggerPrice = r2(tp);
  }
  return body;
}

/**
 * Place an intraday NSE equity order.
 * kind: 'ENTRY' (MARKET) | 'SL' (STOP_LOSS_MARKET with triggerPrice)
 */
export async function dhanPlaceOrder({ symbol, side, quantity, kind = 'ENTRY', triggerPrice = null }) {
  const meta = await resolveDhanSymbol(symbol);
  if (!meta) {
    throw Object.assign(new Error(`Dhan securityId not found for ${symbol} (scrip master unavailable or symbol not NSE-equity)`), { status: 400 });
  }
  const qty = Math.floor(Number(quantity));
  if (!(qty >= 1)) throw Object.assign(new Error('quantity must be ≥ 1 share'), { status: 400 });
  const body = dhanOrderBody({ symbol, securityId: meta.securityId, side, quantity: qty, kind, triggerPrice });
  const resp = await dhanPrivate('/orders', { method: 'POST', body });
  const orderId = resp?.orderId || null;
  const orderStatus = resp?.orderStatus || (orderId ? 'TRANSIT' : 'UNKNOWN');
  return { orderId, orderStatus, securityId: meta.securityId, lotUnits: meta.lotUnits, tickSize: meta.tickSize };
}

/** Day positions (for reconciliation). */
export async function dhanPositions() {
  return dhanPrivate('/positions', { method: 'POST', body: {} });
}

/** Order book entry for one id. */
export async function dhanOrderStatus(orderId) {
  return dhanPrivate(`/orders/${encodeURIComponent(String(orderId))}`, { method: 'GET' });
}

/** Cancel one open order (best-effort — used when the site closes a
 *  position at TP2/time and the protective broker SL must not linger). */
export async function dhanCancelOrder(orderId) {
  try {
    await dhanPrivate(`/orders/${encodeURIComponent(String(orderId))}`, { method: 'DELETE' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 150) };
  }
}

/** Profile ping — validates the creds without placing anything. */
export async function dhanProfile() {
  const p = await dhanPrivate('/profile', { method: 'GET' });
  return { name: p?.name || null, clientId: p?.clientId || p?.dhanClientId || null, raw: 'ok' };
}

// ---------------- test hooks ----------------
export function __resetDhanForTests() {
  saveJSON(CREDS_FILE, null);
}
export function __setDhanForTests(clientId, accessToken) {
  saveJSON(CREDS_FILE, { clientId, accessToken, connectedAt: Date.now() });
}
export function __setScripsForTests(map, updatedAt = Date.now()) {
  saveJSON(SCRIPS_FILE, { updatedAt, map: map || {} });
}


// ============================================================
// v21.52: NSE_FNO + BSE_FNO WEEKLY INDEX OPTIONS (NIFTY / SENSEX)
// ------------------------------------------------------------
// Parses OPTIDX rows from Dhan's scrip master CSV so LIVE orders can
// trade real NIFTY (NSE_FNO) & SENSEX (BSE_FNO) weekly option contracts
// without altering NSE equity cash parsing in parseScripCsv().
// ============================================================

const FNO_UNDERLYINGS = ['BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'NIFTY', 'SENSEX'];
const MONTHS_3 = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

function roundTick05(px) {
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) return 0.05;
  return Math.max(0.05, Math.round(n * 20) / 20);
}

function normFnoExpiry(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.toUpperCase().match(/^(\d{1,2})[-\s]?([A-Z]{3})[-\s]?(\d{4})/);
  if (m && MONTHS_3[m[2]]) return `${m[3]}-${MONTHS_3[m[2]]}-${m[1].padStart(2, '0')}`;
  return null;
}

function extractFnoUnderlying(tradingSymbol, customSymbol) {
  const candidates = [tradingSymbol, customSymbol]
    .map(v => String(v || '').trim().toUpperCase())
    .filter(Boolean);
  for (const txt of candidates) {
    for (const u of FNO_UNDERLYINGS) {
      if (txt === u || txt.startsWith(`${u}-`) || txt.startsWith(`${u} `) || new RegExp(`^${u}\\d`).test(txt)) {
        return u;
      }
    }
  }
  return null;
}

function makeFnoKey(underlying, expiry, strike, optType) {
  return `${String(underlying || '').toUpperCase()}|${String(expiry || '').trim()}|${Math.round(Number(strike))}|${String(optType || '').toUpperCase()}`;
}

export function parseFnoScripCsv(text) {
  const byKey = Object.create(null);
  const bySymbol = Object.create(null);
  const contracts = [];
  if (!text) return { byKey, bySymbol, contracts };
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return { byKey, bySymbol, contracts };
  const hdr = lines[0].split(',').map(h => h.trim().toUpperCase());
  const col = (...names) => {
    for (const n of names) {
      const i = hdr.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iSym = col('SEM_TRADING_SYMBOL', 'TRADING_SYMBOL');
  const iCustom = col('SEM_CUSTOM_SYMBOL', 'CUSTOM_SYMBOL');
  const iId = col('SEM_SMST_SECURITY_ID', 'SEM_SCRIP_ID', 'SECURITY_ID');
  const iExch = col('SEM_EXM_EXCH_ID', 'EXCH_ID');
  const iSeg = col('SEM_SEGMENT', 'SEGMENT');
  const iInstr = col('SEM_INSTRUMENT_NAME', 'INSTRUMENT');
  const iExp = col('SEM_EXPIRY_DATE', 'EXPIRY_DATE');
  const iStrike = col('SEM_STRIKE_PRICE', 'STRIKE_PRICE');
  const iOpt = col('SEM_OPTION_TYPE', 'OPTION_TYPE');
  const iLot = col('SEM_LOT_UNITS', 'LOT_SIZE');
  const iTick = col('SEM_TICK_SIZE', 'TICK_SIZE');
  if (iSym < 0 || iId < 0) return { byKey, bySymbol, contracts };

  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln) continue;
    const f = ln.split(',');
    const exch = (f[iExch] || '').trim().toUpperCase();
    const seg = (f[iSeg] || '').trim().toUpperCase();
    const instr = (f[iInstr] || '').trim().toUpperCase();
    if (exch !== 'NSE' && exch !== 'BSE') continue;
    if (seg && seg !== 'D') continue;
    if (instr !== 'OPTIDX') continue;

    const tradingSymbol = (f[iSym] || '').trim().toUpperCase();
    const customSymbol = iCustom >= 0 ? (f[iCustom] || '').trim().toUpperCase() : '';
    const securityId = (f[iId] || '').trim();
    if (!tradingSymbol || !securityId) continue;

    const underlying = extractFnoUnderlying(tradingSymbol, customSymbol);
    if (!underlying) continue;

    const rawOpt = iOpt >= 0 ? (f[iOpt] || '').trim().toUpperCase() : '';
    let optType = rawOpt === 'CE' || rawOpt === 'CALL' ? 'CE' : rawOpt === 'PE' || rawOpt === 'PUT' ? 'PE' : null;
    if (!optType) {
      const mOpt = tradingSymbol.match(/(CE|PE)$/);
      if (mOpt) optType = mOpt[1];
    }
    if (!optType) continue;

    let strike = iStrike >= 0 ? Number(f[iStrike]) : NaN;
    if (!Number.isFinite(strike) || strike <= 0) {
      const mStr = tradingSymbol.match(/(\d+(?:\.\d+)?)(?:CE|PE)$/);
      if (mStr) strike = Number(mStr[1]);
    }
    if (!Number.isFinite(strike) || strike <= 0) continue;

    const expiry = iExp >= 0 ? normFnoExpiry(f[iExp]) : null;
    const exchangeSegment = exch === 'BSE' ? 'BSE_FNO' : 'NSE_FNO';
    const lotSize = Math.max(1, Math.round(Number(f[iLot]) || 1));
    const tickSize = Math.max(0.05, Number(f[iTick]) || 0.05);

    const row = {
      underlying,
      tradingSymbol,
      customSymbol: customSymbol || tradingSymbol,
      securityId,
      exchangeSegment,
      exch,
      expiry,
      strike: Math.round(strike * 100) / 100,
      optType,
      lotSize,
      tickSize,
    };
    bySymbol[tradingSymbol] = row;
    if (expiry) {
      const key = makeFnoKey(underlying, expiry, row.strike, optType);
      if (!byKey[key]) byKey[key] = row;
    }
    contracts.push(row);
  }
  return { byKey, bySymbol, contracts };
}

let _fnoScrips = { data: null, updatedAt: 0, loading: null };

export async function loadFnoScripMap(force = false) {
  const now = Date.now();
  if (!force && _fnoScrips.data && now - _fnoScrips.updatedAt < 12 * 3600_000) return _fnoScrips.data;
  if (_fnoScrips.loading) return _fnoScrips.loading;
  _fnoScrips.loading = (async () => {
    try {
      const r = await fetch(SCRIP_URL, { signal: AbortSignal.timeout(40_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      const parsed = parseFnoScripCsv(text);
      if (parsed.contracts.length > 0) {
        _fnoScrips = { data: parsed, updatedAt: Date.now(), loading: null };
      }
    } catch { /* fall back to cached if present */ }
    _fnoScrips.loading = null;
    return _fnoScrips.data || { byKey: {}, bySymbol: {}, contracts: [] };
  })();
  return _fnoScrips.loading;
}

export async function resolveDhanOptionContract({ underlying, expiry, strike, optType, tradingSymbol = null }) {
  const fno = await loadFnoScripMap();
  if (tradingSymbol) {
    const bySym = fno.bySymbol?.[String(tradingSymbol).trim().toUpperCase()];
    if (bySym) return bySym;
  }
  const u = String(underlying || '').trim().toUpperCase();
  const exp = normFnoExpiry(expiry) || String(expiry || '').trim();
  const str = Math.round(Number(strike));
  const ot = String(optType || '').trim().toUpperCase();
  if (!u || !Number.isFinite(str) || str <= 0 || (ot !== 'CE' && ot !== 'PE')) return null;

  if (exp) {
    const exact = fno.byKey?.[makeFnoKey(u, exp, str, ot)];
    if (exact) return exact;
  }

  // Holiday fallback: weekly expiry can shift +/-1..3 calendar days around exchange holidays
  const targetMs = exp ? Date.parse(`${exp}T00:00:00Z`) : NaN;
  const sameStrike = (fno.contracts || []).filter(c =>
    c.underlying === u && Math.round(c.strike) === str && c.optType === ot);
  if (sameStrike.length === 0) return null;
  if (Number.isFinite(targetMs)) {
    let best = null;
    let bestDiff = Infinity;
    for (const c of sameStrike) {
      if (!c.expiry) continue;
      const diffDays = Math.abs(Date.parse(`${c.expiry}T00:00:00Z`) - targetMs) / 86_400_000;
      if (diffDays <= 3 && diffDays < bestDiff) {
        best = c;
        bestDiff = diffDays;
      }
    }
    if (best) return best;
  }
  return null;
}

export function dhanFnoOrderBody({
  tradingSymbol,
  securityId,
  exchangeSegment = 'NSE_FNO',
  side,
  quantity,
  kind = 'ENTRY',
  orderType = null,
  price = null,
  triggerPrice = null,
  productType = 'INTRADAY',
}) {
  const rawSide = String(side || '').toUpperCase();
  const buy = rawSide === 'BUY' || rawSide === 'LONG';
  const sell = rawSide === 'SELL' || rawSide === 'SHORT';
  if (!buy && !sell) {
    throw Object.assign(new Error(`dhanFnoOrderBody: unknown side "${side}" — BUY/SELL/LONG/SHORT required`), { status: 400 });
  }
  const seg = String(exchangeSegment || '').toUpperCase();
  if (seg !== 'NSE_FNO' && seg !== 'BSE_FNO') {
    throw Object.assign(new Error(`dhanFnoOrderBody: invalid F&O segment "${exchangeSegment}"`), { status: 400 });
  }
  const prod = String(productType || 'INTRADAY').toUpperCase();
  if (prod !== 'INTRADAY' && prod !== 'MARGIN') {
    throw Object.assign(new Error(`dhanFnoOrderBody: invalid productType "${productType}"`), { status: 400 });
  }
  const qty = Math.floor(Number(quantity));
  if (!(qty >= 1)) {
    throw Object.assign(new Error('dhanFnoOrderBody: quantity must be >= 1'), { status: 400 });
  }
  const sym = String(tradingSymbol || '').trim().toUpperCase();
  const sid = String(securityId || '').trim();
  if (!sym || !sid) {
    throw Object.assign(new Error('dhanFnoOrderBody: tradingSymbol and securityId are required'), { status: 400 });
  }

  const transactionType = kind === 'SL' ? (buy ? 'SELL' : 'BUY') : buy ? 'BUY' : 'SELL';
  // Index options across NSE_FNO and BSE_FNO accept STOP_LOSS (SL-L with slippage buffer) reliably;
  // BSE_FNO rejects bare STOP_LOSS_MARKET on option contracts.
  const chosenOrderType = orderType
    ? String(orderType).toUpperCase()
    : (kind === 'SL' ? 'STOP_LOSS' : (Number(price) > 0 ? 'LIMIT' : 'MARKET'));

  const body = {
    transactionType,
    exchangeSegment: seg,
    productType: prod,
    orderType: chosenOrderType,
    tradingSymbol: sym,
    securityId: sid,
    quantity: qty,
    validity: 'DAY',
  };

  if (kind === 'SL') {
    const tp = roundTick05(triggerPrice);
    if (!(Number(triggerPrice) > 0)) {
      throw Object.assign(new Error('F&O SL order requires a positive triggerPrice'), { status: 400 });
    }
    body.triggerPrice = tp;
    if (chosenOrderType === 'STOP_LOSS') {
      const lim = transactionType === 'SELL' ? tp * 0.94 : tp * 1.06;
      body.price = roundTick05(price != null && Number(price) > 0 ? price : lim);
    }
  } else if (chosenOrderType === 'LIMIT') {
    if (!(Number(price) > 0)) {
      throw Object.assign(new Error('F&O LIMIT order requires a positive price'), { status: 400 });
    }
    body.price = roundTick05(price);
  }
  return body;
}

export async function dhanPlaceFnoOrder({
  underlying,
  expiry,
  strike,
  optType,
  tradingSymbol = null,
  securityId = null,
  exchangeSegment = null,
  lotSize = null,
  side = 'BUY',
  lots = 1,
  quantity = null,
  kind = 'ENTRY',
  orderType = null,
  price = null,
  triggerPrice = null,
  productType = 'INTRADAY',
}) {
  let meta = null;
  if (!securityId || !exchangeSegment || !tradingSymbol) {
    meta = await resolveDhanOptionContract({ underlying, expiry, strike, optType, tradingSymbol });
    if (!meta) {
      throw Object.assign(
        new Error(`Dhan F&O contract not found for ${underlying || tradingSymbol} ${expiry || ''} ${strike || ''} ${optType || ''}`.trim()),
        { status: 400 },
      );
    }
  } else {
    meta = {
      tradingSymbol: String(tradingSymbol).trim().toUpperCase(),
      securityId: String(securityId).trim(),
      exchangeSegment: String(exchangeSegment).trim().toUpperCase(),
      lotSize: Math.max(1, Math.round(Number(lotSize) || 1)),
      tickSize: 0.05,
      expiry: expiry || null,
    };
  }
  const resolvedLot = Math.max(1, Math.round(Number(lotSize) || Number(meta.lotSize) || 1));
  const qty = quantity != null ? Math.floor(Number(quantity)) : Math.floor(Number(lots) || 0) * resolvedLot;
  if (!(qty >= resolvedLot) || (resolvedLot > 1 && qty % resolvedLot !== 0)) {
    throw Object.assign(
      new Error(`F&O quantity ${qty} must be a positive multiple of lotSize ${resolvedLot}`),
      { status: 400 },
    );
  }
  const body = dhanFnoOrderBody({
    tradingSymbol: meta.tradingSymbol,
    securityId: meta.securityId,
    exchangeSegment: meta.exchangeSegment,
    side,
    quantity: qty,
    kind,
    orderType,
    price,
    triggerPrice,
    productType,
  });
  const resp = await dhanPrivate('/orders', { method: 'POST', body });
  return {
    ok: true,
    orderId: resp?.orderId || null,
    orderStatus: resp?.orderStatus || null,
    securityId: meta.securityId,
    tradingSymbol: meta.tradingSymbol,
    exchangeSegment: meta.exchangeSegment,
    lotSize: resolvedLot,
    qty,
    tickSize: meta.tickSize || 0.05,
    expiry: meta.expiry || expiry || null,
  };
}

export async function fnoScripMasterStatus() {
  const s = _fnoScrips.data;
  return {
    cached: !!s,
    contracts: s?.contracts?.length || 0,
    updatedAt: _fnoScrips.updatedAt || null,
  };
}

export function __setFnoScripsForTests(parsedOrList, updatedAt = Date.now()) {
  if (Array.isArray(parsedOrList)) {
    const byKey = Object.create(null);
    const bySymbol = Object.create(null);
    for (const c of parsedOrList) {
      if (!c?.tradingSymbol) continue;
      bySymbol[c.tradingSymbol.toUpperCase()] = c;
      if (c.expiry) byKey[makeFnoKey(c.underlying, c.expiry, c.strike, c.optType)] = c;
    }
    _fnoScrips = { data: { byKey, bySymbol, contracts: parsedOrList }, updatedAt, loading: null };
  } else {
    _fnoScrips = { data: parsedOrList || { byKey: {}, bySymbol: {}, contracts: [] }, updatedAt, loading: null };
  }
}

export function __resetFnoDhanForTests() {
  _fnoScrips = { data: null, updatedAt: 0, loading: null };
}
