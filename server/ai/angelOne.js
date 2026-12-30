// ============================================================
// server/ai/angelOne.js — v21.53 ANGEL ONE SMARTAPI + WS 2.0
// ------------------------------------------------------------
// Full Angel One integration modelled directly on
// `market-lab-main/lab/angel.py` and extended with SmartAPI v1
// NFO / BFO (NIFTY & SENSEX Weekly Options) + NSE Equity order
// placement, fill verification, and live tick streaming (100ms SSE batches):
//   • Auth: API Key + Client Code + MPIN + TOTP (RFC 6238 SHA1)
//   • Scrip Master: OpenAPIScripMaster.json (OPTIDX NFO/BFO + NSE EQ)
//   • Stream: wss://smartapisocket.angelone.in/smart-stream (WS 2.0 binary)
//   • Live 1m OHLC candle builder + 5m/15m stitcher + liveFeed pub/sub
//   • Execution: placeOrder / cancelOrder / getOrderBook / getPosition
// ============================================================

import crypto from 'node:crypto';
import WebSocket from 'ws';
import { loadJSON, saveJSON } from '../lib/store.js';
import { setTick } from '../liveFeed.js';
import { istDayKey, istMinutes, isNseMarketOpen } from '../intraday/time.js';

const CREDS_FILE = 'mcp-angelone.json';
const SCRIP_CACHE_FILE = 'angel-scrips-cache.json';
const SCRIP_URL = 'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json';
const LOGIN_URL = 'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword';
const API_BASE = 'https://apiconnect.angelone.in';
const WS_URL = 'wss://smartapisocket.angelone.in/smart-stream';

export const ANGEL_INDEX_TOKENS = {
  NIFTY: { exch: 'NSE', exchangeType: 1, token: '99926000' },
  BANKNIFTY: { exch: 'NSE', exchangeType: 1, token: '99926009' },
  FINNIFTY: { exch: 'NSE', exchangeType: 1, token: '99926037' },
  MIDCPNIFTY: { exch: 'NSE', exchangeType: 1, token: '99926074' },
  SENSEX: { exch: 'BSE', exchangeType: 3, token: '99919000' },
};

const EXCH_TYPE = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
};

const FNO_UNDERLYINGS = new Set(['NIFTY', 'SENSEX', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50']);
const MONTHS_3 = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const roundTick05 = (px) => {
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) return 0.05;
  return Math.max(0.05, Math.round(n * 20) / 20);
};

// ---------------- Credentials & Settings ----------------
// Honors SMARTAI_DATA_DIR via store.js (tests stay hermetic). Env vars act
// as fallback in non-test environments when no saved creds file overrides.
let _envDisabledForTests = false;

function readSavedCreds() {
  const saved = loadJSON(CREDS_FILE, null, { readOnly: true });
  if (saved && typeof saved === 'object' && saved.apiKey && saved.clientCode && saved.mpin && saved.totpSecret) {
    return {
      apiKey: String(saved.apiKey).trim(),
      clientCode: String(saved.clientCode).trim(),
      mpin: String(saved.mpin).trim(),
      totpSecret: String(saved.totpSecret).trim(),
      mode: saved.mode === 'free' ? 'free' : 'angel',
      connectedAt: saved.connectedAt || null,
    };
  }
  return null;
}

export function angelCreds() {
  const saved = readSavedCreds();
  if (saved) return saved;
  if (_envDisabledForTests || process.env.VITEST === 'true') return null;
  const apiKey = String(process.env.ANGELONE_API_KEY || '').trim();
  const clientCode = String(process.env.ANGELONE_CLIENT_CODE || '').trim();
  const mpin = String(process.env.ANGELONE_MPIN || '').trim();
  const totpSecret = String(process.env.ANGELONE_TOTP_SECRET || '').trim();
  if (apiKey && clientCode && mpin && totpSecret) {
    return {
      apiKey,
      clientCode,
      mpin,
      totpSecret,
      mode: process.env.ANGELONE_MODE === 'free' ? 'free' : 'angel',
      connectedAt: null,
    };
  }
  return null;
}

export function angelConnected() {
  return !!angelCreds();
}

export function angelFeedMode() {
  const c = angelCreds();
  if (!c) return 'free';
  return c.mode === 'free' ? 'free' : 'angel';
}

export function angelFeedEnabled() {
  return angelConnected() && angelFeedMode() === 'angel';
}

// ---------------- RFC 6238 TOTP (Base32 -> HMAC-SHA1) ----------------
function base32Decode(secretRaw) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(secretRaw || '').replace(/[\s=]+/g, '').toUpperCase();
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) {
    throw Object.assign(
      new Error('The TOTP secret is not valid Base32. Copy the text key shown under the QR code on smartapi.angelone.in/enable-totp.'),
      { status: 400 },
    );
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateAngelTotp(secret, nowSec = Math.floor(Date.now() / 1000)) {
  const key = base32Decode(secret);
  const counter = Math.floor(nowSec / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const digest = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000);
  return String(code).padStart(6, '0');
}

function validateCredFields({ apiKey, clientCode, mpin, totpSecret }) {
  const k = {
    apiKey: String(apiKey || '').trim(),
    clientCode: String(clientCode || '').trim().toUpperCase(),
    mpin: String(mpin || '').trim(),
    totpSecret: String(totpSecret || '').trim().replace(/\s+/g, '').toUpperCase(),
  };
  if (!k.apiKey || k.apiKey.length < 4) {
    throw Object.assign(new Error('Angel One API Key required (from smartapi.angelone.in → My Apps)'), { status: 400 });
  }
  if (!k.clientCode || !/^[A-Z0-9]{3,20}$/.test(k.clientCode)) {
    throw Object.assign(new Error('Angel One Client Code must be 3-20 alphanumeric characters'), { status: 400 });
  }
  if (!k.mpin || k.mpin.length < 4) {
    throw Object.assign(new Error('Angel One MPIN required (4-digit PIN)'), { status: 400 });
  }
  // Validates Base32 immediately before hitting Angel API
  generateAngelTotp(k.totpSecret);
  return k;
}

// ---------------- Session & SmartAPI Transport ----------------
let _session = null; // { jwtToken, refreshToken, feedToken, apiKey, clientCode, dayIST, loggedInAt }

// Angel One WAF rejects rms/limits & order endpoints when the
// X-Client*IP headers are 127.0.0.1 (works for login/getProfile only).
// Detect the real outbound IPv4 once (cached 10 min, fallback
// 127.0.0.1) and send it on every SmartAPI request.
let _outboundIp = null;
let _outboundIpAt = 0;
let _outboundIpFailAt = 0;
let _outboundIpInFlight = null;
async function _detectOutboundIp() {
  if (process.env.VITEST === 'true') return null;
  const now = Date.now();
  if (_outboundIp && now - _outboundIpAt < 10 * 60_000) return _outboundIp;
  if (_outboundIpFailAt && now - _outboundIpFailAt < 60_000) return _outboundIp;
  if (_outboundIpInFlight) return _outboundIpInFlight;
  _outboundIpInFlight = (async () => {
    try {
      const r = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5_000) });
      const j = await r.json().catch(() => null);
      if (j?.ip && /^\d+\.\d+\.\d+\.\d+$/.test(String(j.ip))) {
        _outboundIp = String(j.ip);
        _outboundIpAt = Date.now();
        _outboundIpFailAt = 0;
      } else {
        _outboundIpFailAt = Date.now();
      }
    } catch {
      _outboundIpFailAt = Date.now();
    }
    _outboundIpInFlight = null;
    return _outboundIp;
  })();
  return _outboundIpInFlight;
}

async function angelHeaders(apiKey, jwtToken = null) {
  const ip = (await _detectOutboundIp()) || '127.0.0.1';
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-UserType': 'USER',
    'X-SourceID': 'WEB',
    'X-ClientLocalIP': ip,
    'X-ClientPublicIP': ip,
    'X-MACAddress': '00:00:00:00:00:00',
    'X-PrivateKey': String(apiKey || ''),
  };
  if (jwtToken) h.Authorization = `Bearer ${jwtToken}`;
  return h;
}

export async function angelLogin(credsOverride = null) {
  const c = credsOverride ? validateCredFields(credsOverride) : angelCreds();
  if (!c) {
    throw Object.assign(new Error('Angel One not connected — save API Key, Client Code, MPIN & TOTP Secret first'), { status: 401 });
  }
  const totp = generateAngelTotp(c.totpSecret);
  let r;
  try {
    r = await fetch(LOGIN_URL, {
      method: 'POST',
      headers: await angelHeaders(c.apiKey),
      body: JSON.stringify({
        clientcode: c.clientCode,
        password: c.mpin,
        totp,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw Object.assign(new Error(`Could not reach Angel One SmartAPI (${String(e?.message || e).slice(0, 100)})`), { status: 502 });
  }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.status || !j?.data?.jwtToken || !j?.data?.feedToken) {
    const msg = j?.message || j?.errorcode || `HTTP ${r.status}`;
    throw Object.assign(new Error(`Angel One refused login: ${msg}`), { status: r.status || 401 });
  }
  _session = {
    jwtToken: j.data.jwtToken,
    refreshToken: j.data.refreshToken || null,
    feedToken: j.data.feedToken,
    apiKey: c.apiKey,
    clientCode: c.clientCode,
    dayIST: istDayKey(),
    loggedInAt: Date.now(),
  };
  _status.lastLoginAt = Date.now();
  return _session;
}

let _loginInFlight = null;

// --- Historical-API rate-limit guard (403 "exceeding access rate") ---
// SmartAPI historical (getCandleData / getOIData / optionGreek) quota is
// small and shared by every desk (premium board, premium candles, warmup).
// Serialise historical calls through one queue and trip a cooldown on
// 403/429 so concurrent callers fail fast instead of hammering the API
// and digging the throttle deeper. Callers that already catch return
// null/honest-unavailable — they never need to know the guard exists.
let _histQueue = Promise.resolve();
let _histCooldownUntil = 0;
const _HIST_COOLDOWN_MS = 60_000;
export function __clearAngelHistoricalGuardForTests() {
  _histQueue = Promise.resolve();
  _histCooldownUntil = 0;
}
/** True while a historical 403/429 cooldown is active. */
export function angelHistoricalThrottled() {
  return Date.now() < _histCooldownUntil;
}
/** Seconds left on the historical cooldown (0 when not throttled). */
export function angelHistoricalCooldownSecs() {
  return Math.max(0, Math.ceil((_histCooldownUntil - Date.now()) / 1000));
}
function _isHistoricalRateLimit(err) {
  return err?.status === 403 || err?.status === 429
    || /exceeding access rate|rate.?limit|too many requests|throttl/i.test(String(err?.message || ''));
}
function _tripHistoricalCooldown() {
  _histCooldownUntil = Date.now() + _HIST_COOLDOWN_MS;
}
function _enqueueHistorical(fn) {
  const run = _histQueue.then(() => {
    if (Date.now() < _histCooldownUntil) {
      throw Object.assign(new Error(`Angel One historical API throttled — retry in ${angelHistoricalCooldownSecs()}s`), { status: 429 });
    }
    return fn();
  });
  _histQueue = run.catch(() => null);
  return run;
}
/**
 * Serialised, cooldown-aware historical fetch. MUST be used for every
 * getCandleData / getOIData / optionGreek call instead of angelPrivate
 * directly — the guard is shared across all callers in this process.
 */
export async function angelHistorical(apiPath, { method = 'POST', body } = {}) {
  return _enqueueHistorical(async () => {
    try {
      return await angelPrivate(apiPath, { method, body });
    } catch (err) {
      if (_isHistoricalRateLimit(err)) _tripHistoricalCooldown();
      throw err;
    }
  });
}
// Dedupe identical in-flight historical requests (same path+body) so a
// parallel board build + a user click on the same contract = ONE call.
// Non-async on purpose: returning an async wrapper would break promise
// identity and every caller would re-enter the queue.
const _histSingleFlight = new Map();
export function angelHistoricalSingleFlight(apiPath, opts = {}) {
  const key = `${apiPath}|${JSON.stringify(opts.body ?? null)}|${opts.method || 'POST'}`;
  const existing = _histSingleFlight.get(key);
  if (existing) return existing;
  const p = angelHistorical(apiPath, opts).finally(() => {
    if (_histSingleFlight.get(key) === p) _histSingleFlight.delete(key);
  });
  _histSingleFlight.set(key, p);
  return p;
}

async function ensureAngelSession(forceRefresh = false) {
  const today = istDayKey();
  if (!forceRefresh && _session?.jwtToken && _session?.feedToken && _session.dayIST === today) {
    return _session;
  }
  if (_loginInFlight && !forceRefresh) {
    return _loginInFlight;
  }
  if (_loginInFlight && forceRefresh) {
    await _loginInFlight.catch(() => null);
    const curToday = istDayKey();
    if (_session?.jwtToken && _session?.feedToken && _session.dayIST === curToday && Date.now() - (_session.loggedInAt || 0) < 3_000) {
      return _session;
    }
  }
  _loginInFlight = angelLogin().finally(() => {
    _loginInFlight = null;
  });
  return _loginInFlight;
}

export async function angelPrivate(apiPath, { method = 'POST', body, retryOn401 = true } = {}) {
  const s = await ensureAngelSession(false);
  const url = `${API_BASE}${apiPath}`;
  const r = await fetch(url, {
    method,
    headers: await angelHeaders(s.apiKey, s.jwtToken),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const txt = await r.text().catch(() => '');
  let json = null;
  try { json = txt ? JSON.parse(txt) : null; } catch { json = null; }

  if ((r.status === 401 || json?.errorcode === 'AG8001' || json?.errorcode === 'AG8002') && retryOn401) {
    await ensureAngelSession(true);
    // Reconnect WS if active so streaming picks up the rotated feedToken too
    if (_ws && !_feedStop && angelFeedEnabled()) {
      try { if (typeof _ws.terminate === 'function') _ws.terminate(); else _ws.close(); } catch { /* ignore */ }
    }
    return angelPrivate(apiPath, { method, body, retryOn401: false });
  }

  // SmartAPI returns HTTP 200 even for business failures, with
  // success:false + errorCode (e.g. AG7002 unregistered IP, AG1031
  // insufficient margin) — and some endpoints use status:false instead.
  // Treating those envelopes as success used to return data:'' which
  // downstream read as "no order id" instead of the broker's real error.
  if (!r.ok || (json && (json.status === false || json.success === false))) {
    const msg = json?.message || json?.errorcode || json?.errorCode || txt || `Angel HTTP ${r.status}`;
    throw Object.assign(new Error(String(msg).slice(0, 200)), { status: r.status || 400 });
  }
  return json?.data !== undefined ? json.data : json;
}

export async function angelProfile() {
  const p = await angelPrivate('/rest/secure/angelbroking/user/v1/getProfile', { method: 'GET' });
  return {
    name: p?.name || null,
    clientCode: p?.clientcode || _session?.clientCode || angelCreds()?.clientCode || null,
    exchanges: p?.exchanges || [],
  };
}

/**
 * Broker wallet snapshot (Angel One rms/limits).
 * Returns { ok, available, used, net, source, fetchedAt } or null when
 * disconnected / blocked. Numbers are INR. `available` is the free
 * margin the F&O auto engine may size against; `used` is blocked
 * margin for open positions. Cached 30s — rms/limits is rate-sensitive.
 */
const _fundsCache = { at: 0, data: null };
export async function angelFunds({ force = false } = {}) {
  if (!angelConnected()) return null;
  if (!force && _fundsCache.data && Date.now() - _fundsCache.at < 30_000) return _fundsCache.data;
  try {
    const d = await angelPrivate('/rest/secure/angelbroking/rms/limits', { method: 'GET' });
    if (!d || typeof d !== 'object') return null;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const available = num(d.availablemargin ?? d.availableMargin ?? d.available);
    const used = num(d.usedmargin ?? d.usedMargin ?? d.used);
    const net = num(d.net ?? d.netBalance);
    const out = {
      ok: available != null || used != null || net != null,
      available, used, net,
      source: 'angel-rms-limits',
      fetchedAt: Date.now(),
    };
    if (!out.ok) return null;
    _fundsCache.at = Date.now();
    _fundsCache.data = out;
    return out;
  } catch {
    return null;
  }
}

// ---------------- Connect / Import / Disconnect ----------------
export async function angelConnect({ apiKey, clientCode, mpin, totpSecret, mode = 'angel' }) {
  const k = validateCredFields({ apiKey, clientCode, mpin, totpSecret });
  // Real login check first — never saves invalid keys (matches market-lab-main)
  await angelLogin(k);
  const payload = {
    ...k,
    mode: mode === 'free' ? 'free' : 'angel',
    connectedAt: Date.now(),
  };
  saveJSON(CREDS_FILE, payload);
  _envDisabledForTests = false;
  if (payload.mode === 'angel') {
    restartAngelFeed();
  }
  return {
    ok: true,
    mode: payload.mode,
    clientCode: k.clientCode,
  };
}

/**
 * Supports importing `market-lab-main/data/settings.json` shape:
 *   { mode: "angel", angel: { api_key, client_code, mpin, totp_secret } }
 */
export async function angelImportSettings(input) {
  const obj = typeof input === 'string' ? JSON.parse(input) : input;
  const a = obj?.angel || obj || {};
  return angelConnect({
    apiKey: a.api_key ?? a.apiKey,
    clientCode: a.client_code ?? a.clientCode,
    mpin: a.mpin,
    totpSecret: a.totp_secret ?? a.totpSecret,
    mode: obj?.mode === 'free' ? 'free' : 'angel',
  });
}

export function angelSetFeedMode(mode) {
  const m = mode === 'free' ? 'free' : mode === 'angel' ? 'angel' : null;
  if (!m) throw Object.assign(new Error('mode must be "free" or "angel"'), { status: 400 });
  const c = angelCreds();
  if (m === 'angel' && !c) {
    throw Object.assign(new Error('Save & verify your Angel One SmartAPI credentials first'), { status: 400 });
  }
  if (c) {
    saveJSON(CREDS_FILE, { ...c, mode: m, connectedAt: c.connectedAt || Date.now() });
  }
  restartAngelFeed();
  return angelPublicStatus();
}

export function angelDisconnect() {
  saveJSON(CREDS_FILE, null);
  _session = null;
  _envDisabledForTests = true;
  stopAngelFeed();
  clearAngelTickCache();
  return { ok: true };
}

// ---------------- OpenAPI Scrip Master (NFO / BFO OPTIDX + NSE EQ) ----------------
function normAngelExpiry(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{1,2})[-\s]?([A-Z]{3})[-\s]?(\d{4})$/);
  if (m && MONTHS_3[m[2]]) return `${m[3]}-${MONTHS_3[m[2]]}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-\s]?([A-Z]{3})[-\s]?(\d{2})$/);
  if (m && MONTHS_3[m[2]]) return `20${m[3]}-${MONTHS_3[m[2]]}-${m[1].padStart(2, '0')}`;
  return null;
}

function normAngelStrike(rawStrike) {
  const n = Number(rawStrike);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Angel OpenAPIScripMaster stores strike in paise (* 100), e.g. 2480000 -> 24800
  const scaled = n >= 200_000 ? n / 100 : n;
  return Math.round(scaled * 100) / 100;
}

function makeFnoKey(underlying, expiry, strike, optType) {
  return `${String(underlying || '').toUpperCase()}|${String(expiry || '').trim()}|${Math.round(Number(strike))}|${String(optType || '').toUpperCase()}`;
}

export function parseAngelScripMaster(records) {
  const fnoByKey = Object.create(null);
  const fnoBySymbol = Object.create(null);
  const fnoByToken = Object.create(null);
  const fnoContracts = [];
  const equityBySymbol = Object.create(null);
  const equityByToken = Object.create(null);

  if (!Array.isArray(records)) {
    return { fnoByKey, fnoBySymbol, fnoByToken, fnoContracts, equityBySymbol, equityByToken };
  }

  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row || typeof row !== 'object') continue;
    const exch = String(row.exch_seg || '').trim().toUpperCase();
    const sym = String(row.symbol || '').trim().toUpperCase();
    const token = String(row.token || '').trim();
    if (!exch || !sym || !token) continue;

    if (exch === 'NSE' && sym.endsWith('-EQ')) {
      const base = sym.slice(0, -3);
      if (!equityBySymbol[base]) {
        const tickRaw = Number(row.tick_size);
        const tickSize = Number.isFinite(tickRaw) && tickRaw > 0 ? (tickRaw >= 1 ? tickRaw / 100 : tickRaw) : 0.05;
        const eq = {
          symbol: base,
          tradingSymbol: sym,
          token,
          exchange: 'NSE',
          exchangeType: EXCH_TYPE.NSE,
          lotSize: Math.max(1, Math.round(Number(row.lotsize) || 1)),
          tickSize: Math.max(0.05, Math.round(tickSize * 100) / 100),
        };
        equityBySymbol[base] = eq;
        equityByToken[token] = eq;
      }
      continue;
    }

    if ((exch === 'NFO' || exch === 'BFO') && String(row.instrumenttype || '').trim().toUpperCase() === 'OPTIDX') {
      const nameRaw = String(row.name || '').trim().toUpperCase();
      const underlying = FNO_UNDERLYINGS.has(nameRaw) ? nameRaw : null;
      if (!underlying) continue;
      if (underlying === 'SENSEX' && exch !== 'BFO') continue;
      if (underlying === 'NIFTY' && exch !== 'NFO') continue;

      const optMatch = sym.match(/(CE|PE)$/);
      if (!optMatch) continue;
      const optType = optMatch[1];

      const strike = normAngelStrike(row.strike);
      const expiry = normAngelExpiry(row.expiry);
      if (!strike || !expiry) continue;

      const tickRaw = Number(row.tick_size);
      const tickSize = Number.isFinite(tickRaw) && tickRaw > 0 ? (tickRaw >= 1 ? tickRaw / 100 : tickRaw) : 0.05;
      const lotSize = Math.max(1, Math.round(Number(row.lotsize) || (underlying === 'SENSEX' ? 20 : 75)));
      const contract = {
        underlying,
        tradingSymbol: sym,
        token,
        exchange: exch, // 'NFO' | 'BFO'
        exchangeType: exch === 'BFO' ? EXCH_TYPE.BFO : EXCH_TYPE.NFO,
        expiry,
        strike,
        optType,
        lotSize,
        tickSize: Math.max(0.05, Math.round(tickSize * 100) / 100),
      };
      const k = makeFnoKey(underlying, expiry, strike, optType);
      if (!fnoByKey[k]) fnoByKey[k] = contract;
      fnoBySymbol[sym] = contract;
      fnoByToken[`${contract.exchangeType}:${token}`] = contract;
      fnoContracts.push(contract);
    }
  }

  return { fnoByKey, fnoBySymbol, fnoByToken, fnoContracts, equityBySymbol, equityByToken };
}

function buildScripIndexes(fnoContracts = [], equityList = []) {
  const fnoByKey = Object.create(null);
  const fnoBySymbol = Object.create(null);
  const fnoByToken = Object.create(null);
  for (const contract of fnoContracts) {
    if (!contract?.tradingSymbol) continue;
    const k = makeFnoKey(contract.underlying, contract.expiry, contract.strike, contract.optType);
    if (!fnoByKey[k]) fnoByKey[k] = contract;
    fnoBySymbol[contract.tradingSymbol] = contract;
    fnoByToken[`${contract.exchangeType}:${contract.token}`] = contract;
  }
  const equityBySymbol = Object.create(null);
  const equityByToken = Object.create(null);
  for (const eq of equityList) {
    if (!eq?.symbol) continue;
    if (!equityBySymbol[eq.symbol]) equityBySymbol[eq.symbol] = eq;
    if (eq.token) equityByToken[eq.token] = eq;
  }
  return { fnoByKey, fnoBySymbol, fnoByToken, fnoContracts, equityBySymbol, equityByToken };
}

let _scrips = { data: null, updatedAt: 0, loading: null };

export async function loadAngelScripMaster(force = false) {
  const now = Date.now();
  if (!force && _scrips.data && now - _scrips.updatedAt < 20 * 3600_000) return _scrips.data;
  if (!force && !_scrips.data && process.env.VITEST !== 'true') {
    const disk = loadJSON(SCRIP_CACHE_FILE, null, { readOnly: true });
    if (disk && Array.isArray(disk.fnoContracts) && disk.fnoContracts.length > 0 && now - Number(disk.updatedAt || 0) < 20 * 3600_000) {
      const rebuilt = buildScripIndexes(disk.fnoContracts, disk.equityList || []);
      _scrips = { data: rebuilt, updatedAt: Number(disk.updatedAt) || now, loading: null };
      return _scrips.data;
    }
  }
  if (_scrips.loading) return _scrips.loading;
  _scrips.loading = (async () => {
    try {
      const r = await fetch(SCRIP_URL, {
        headers: { 'Accept-Encoding': 'gzip, deflate' },
        signal: AbortSignal.timeout(90_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const json = await r.json();
      const parsed = parseAngelScripMaster(json);
      if (parsed.fnoContracts.length > 0 || Object.keys(parsed.equityBySymbol).length > 0) {
        const ts = Date.now();
        _scrips = { data: parsed, updatedAt: ts, loading: null };
        if (process.env.VITEST !== 'true') {
          try {
            saveJSON(SCRIP_CACHE_FILE, {
              updatedAt: ts,
              fnoContracts: parsed.fnoContracts,
              equityList: Object.values(parsed.equityBySymbol || {}),
            });
          } catch { /* non-fatal cache save */ }
        }
      }
    } catch { /* retain cached scrip master if download blips */ }
    _scrips.loading = null;
    return _scrips.data || parseAngelScripMaster([]);
  })();
  return _scrips.loading;
}

export async function resolveAngelOptionContract({ underlying, expiry, strike, optType, tradingSymbol = null }) {
  const m = await loadAngelScripMaster();
  if (tradingSymbol) {
    const sym = String(tradingSymbol).trim().toUpperCase();
    if (m.fnoBySymbol?.[sym]) return m.fnoBySymbol[sym];
  }
  const u = String(underlying || '').trim().toUpperCase();
  const exp = normAngelExpiry(expiry) || String(expiry || '').trim();
  const str = Math.round(Number(strike));
  const ot = String(optType || '').trim().toUpperCase();
  if (!u || !Number.isFinite(str) || str <= 0 || (ot !== 'CE' && ot !== 'PE')) return null;

  if (exp) {
    const exact = m.fnoByKey?.[makeFnoKey(u, exp, str, ot)];
    if (exact) return exact;
  }

  // Holiday shift fallback (+/- 3 days)
  const targetMs = exp ? Date.parse(`${exp}T00:00:00Z`) : NaN;
  const sameStrike = (m.fnoContracts || []).filter(c => c.underlying === u && Math.round(c.strike) === str && c.optType === ot);
  if (sameStrike.length === 0) return null;
  if (Number.isFinite(targetMs)) {
    let best = null;
    let bestDiff = Infinity;
    for (const c of sameStrike) {
      const diff = Math.abs(Date.parse(`${c.expiry}T00:00:00Z`) - targetMs) / 86_400_000;
      if (diff <= 3 && diff < bestDiff) {
        best = c;
        bestDiff = diff;
      }
    }
    if (best) return best;
  }
  return null;
}

export async function resolveAngelEquitySymbol(symbol) {
  const m = await loadAngelScripMaster();
  const key = String(symbol || '').trim().toUpperCase().replace(/-EQ$/, '');
  return m.equityBySymbol?.[key] || null;
}

export async function getAngelWeeklyOptionContracts(underlying, expiry, spot, strikesEachSide = 6) {
  const m = await loadAngelScripMaster();
  const u = String(underlying || '').toUpperCase();
  const exp = normAngelExpiry(expiry) || String(expiry || '').trim();
  if (!u || !(spot > 0)) return [];
  const step = u === 'SENSEX' ? 100 : 50;
  const atm = Math.round(spot / step) * step;
  const lo = atm - strikesEachSide * step;
  const hi = atm + strikesEachSide * step;
  const allForUnderlying = (m.fnoContracts || []).filter(c => c.underlying === u && c.strike >= lo && c.strike <= hi);
  if (exp) {
    const exact = allForUnderlying.filter(c => c.expiry === exp);
    if (exact.length > 0) return exact;
  }
  const today = istDayKey();
  const futureExpiries = [...new Set(allForUnderlying.map(c => c.expiry).filter(e => e && e >= today))].sort();
  if (futureExpiries.length === 0) return [];
  let chosenExp = futureExpiries[0];
  if (exp) {
    const targetMs = Date.parse(`${exp}T00:00:00Z`);
    if (Number.isFinite(targetMs)) {
      let bestDiff = Infinity;
      for (const cand of futureExpiries) {
        const diff = Math.abs(Date.parse(`${cand}T00:00:00Z`) - targetMs) / 86_400_000;
        if (diff <= 5 && diff < bestDiff) {
          bestDiff = diff;
          chosenExp = cand;
        }
      }
    }
  }
  return allForUnderlying.filter(c => c.expiry === chosenExp);
}

export function angelScripMasterStatus() {
  const d = _scrips.data;
  return {
    cached: !!d,
    fnoContracts: d?.fnoContracts?.length || 0,
    equities: d ? Object.keys(d.equityBySymbol || {}).length : 0,
    updatedAt: _scrips.updatedAt || null,
  };
}

// ---------------- SmartAPI Orders (NFO / BFO F&O + NSE Equity) ----------------
export function angelFnoOrderBody({
  tradingSymbol,
  token,
  exchange = 'NFO',
  side = 'BUY',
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
    throw Object.assign(new Error(`angelFnoOrderBody: invalid side "${side}" — BUY/SELL/LONG/SHORT required`), { status: 400 });
  }
  const exch = String(exchange || '').toUpperCase();
  if (exch !== 'NFO' && exch !== 'BFO') {
    throw Object.assign(new Error(`angelFnoOrderBody: exchange must be NFO or BFO, got "${exchange}"`), { status: 400 });
  }
  const qty = Math.floor(Number(quantity));
  if (!(qty >= 1)) {
    throw Object.assign(new Error('angelFnoOrderBody: quantity must be >= 1'), { status: 400 });
  }
  const sym = String(tradingSymbol || '').trim().toUpperCase();
  const tok = String(token || '').trim();
  if (!sym || !tok) {
    throw Object.assign(new Error('angelFnoOrderBody: tradingSymbol and token are required'), { status: 400 });
  }
  const prodRaw = String(productType || 'INTRADAY').toUpperCase();
  const producttype = prodRaw === 'MARGIN' || prodRaw === 'CARRYFORWARD' ? 'CARRYFORWARD' : 'INTRADAY';
  const transactiontype = kind === 'SL' ? (buy ? 'SELL' : 'BUY') : (buy ? 'BUY' : 'SELL');
  const chosenType = orderType
    ? String(orderType).toUpperCase()
    : (kind === 'SL' ? 'STOPLOSS_LIMIT' : (Number(price) > 0 ? 'LIMIT' : 'MARKET'));
  const variety = chosenType.startsWith('STOPLOSS') ? 'STOPLOSS' : 'NORMAL';

  const body = {
    variety,
    tradingsymbol: sym,
    symboltoken: tok,
    transactiontype,
    exchange: exch,
    ordertype: chosenType,
    producttype,
    duration: 'DAY',
    price: '0',
    triggerprice: '0',
    squareoff: '0',
    stoploss: '0',
    quantity: String(qty),
  };

  if (kind === 'SL' || chosenType === 'STOPLOSS_LIMIT') {
    const tp = roundTick05(triggerPrice);
    if (!(Number(triggerPrice) > 0)) {
      throw Object.assign(new Error('Angel F&O SL order requires positive triggerPrice'), { status: 400 });
    }
    const lim = transactiontype === 'SELL' ? tp * 0.94 : tp * 1.06;
    body.triggerprice = String(tp);
    body.price = String(roundTick05(price != null && Number(price) > 0 ? price : lim));
  } else if (chosenType === 'LIMIT') {
    if (!(Number(price) > 0)) {
      throw Object.assign(new Error('Angel LIMIT order requires positive price'), { status: 400 });
    }
    body.price = String(roundTick05(price));
  }
  return body;
}

export async function angelPlaceFnoOrder({
  underlying,
  expiry,
  strike,
  optType,
  tradingSymbol = null,
  token = null,
  exchange = null,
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
  if (!token || !exchange || !tradingSymbol) {
    meta = await resolveAngelOptionContract({ underlying, expiry, strike, optType, tradingSymbol });
    if (!meta) {
      throw Object.assign(
        new Error(`Angel One F&O contract not found in OpenAPIScripMaster for ${underlying || tradingSymbol} ${expiry || ''} ${strike || ''} ${optType || ''}`.trim()),
        { status: 400 },
      );
    }
  } else {
    meta = {
      tradingSymbol: String(tradingSymbol).trim().toUpperCase(),
      token: String(token).trim(),
      exchange: String(exchange).trim().toUpperCase(),
      lotSize: Math.max(1, Math.round(Number(lotSize) || 1)),
      tickSize: 0.05,
      expiry: expiry || null,
    };
  }
  const resolvedLot = Math.max(1, Math.round(Number(lotSize) || Number(meta.lotSize) || 1));
  const qty = quantity != null ? Math.floor(Number(quantity)) : Math.floor(Number(lots) || 0) * resolvedLot;
  if (!(qty >= resolvedLot) || (resolvedLot > 1 && qty % resolvedLot !== 0)) {
    throw Object.assign(
      new Error(`Angel F&O quantity ${qty} must be a positive multiple of lotSize ${resolvedLot}`),
      { status: 400 },
    );
  }
  const body = angelFnoOrderBody({
    tradingSymbol: meta.tradingSymbol,
    token: meta.token,
    exchange: meta.exchange,
    side,
    quantity: qty,
    kind,
    orderType,
    price,
    triggerPrice,
    productType,
  });
  const resp = await angelPrivate('/rest/secure/angelbroking/order/v1/placeOrder', { method: 'POST', body });
  // SmartAPI placeOrder replies with snake_case ids in `data`; accept
  // camelCase variants too so a future API reshape never silently
  // nulls orderId (which downstream turns into a phantom UNKNOWN row
  // that blocks every later live entry).
  const ids = normalizeAngelOrderIds(resp);
  return {
    ok: true,
    orderId: ids.orderId,
    uniqueOrderId: ids.uniqueOrderId,
    orderStatus: 'SUBMITTED',
    token: meta.token,
    tradingSymbol: meta.tradingSymbol,
    exchange: meta.exchange,
    lotSize: resolvedLot,
    qty,
    tickSize: meta.tickSize || 0.05,
    expiry: meta.expiry || expiry || null,
  };
}

export async function angelPlaceOrder({ symbol, side, quantity, kind = 'ENTRY', triggerPrice = null, price = null }) {
  const meta = await resolveAngelEquitySymbol(symbol);
  if (!meta) {
    throw Object.assign(new Error(`Angel One NSE token not found for ${symbol}`), { status: 400 });
  }
  const qty = Math.floor(Number(quantity));
  if (!(qty >= 1)) throw Object.assign(new Error('quantity must be >= 1'), { status: 400 });

  const rawSide = String(side || '').toUpperCase();
  const buy = rawSide === 'BUY' || rawSide === 'LONG';
  const sell = rawSide === 'SELL' || rawSide === 'SHORT';
  if (!buy && !sell) throw Object.assign(new Error(`angelPlaceOrder: invalid side "${side}"`), { status: 400 });

  const transactiontype = kind === 'SL' ? (buy ? 'SELL' : 'BUY') : (buy ? 'BUY' : 'SELL');
  const isSl = kind === 'SL';
  const body = {
    variety: isSl ? 'STOPLOSS' : 'NORMAL',
    tradingsymbol: meta.tradingSymbol,
    symboltoken: meta.token,
    transactiontype,
    exchange: 'NSE',
    ordertype: isSl ? 'STOPLOSS_LIMIT' : (Number(price) > 0 ? 'LIMIT' : 'MARKET'),
    producttype: 'INTRADAY',
    duration: 'DAY',
    price: isSl ? String(roundTick05(transactiontype === 'SELL' ? Number(triggerPrice) * 0.96 : Number(triggerPrice) * 1.04)) : (Number(price) > 0 ? String(roundTick05(price)) : '0'),
    triggerprice: isSl ? String(roundTick05(triggerPrice)) : '0',
    squareoff: '0',
    stoploss: '0',
    quantity: String(qty),
  };
  const resp = await angelPrivate('/rest/secure/angelbroking/order/v1/placeOrder', { method: 'POST', body });
  const ids = normalizeAngelOrderIds(resp);
  return {
    ok: true,
    orderId: ids.orderId,
    uniqueOrderId: ids.uniqueOrderId,
    orderStatus: 'SUBMITTED',
    securityId: meta.token,
    tradingSymbol: meta.tradingSymbol,
    lotUnits: meta.lotSize,
    tickSize: meta.tickSize,
  };
}

export function normalizeAngelOrderIds(resp) {
  if (!resp || typeof resp !== 'object') return { orderId: null, uniqueOrderId: null };
  const pick = (...vals) => {
    for (const v of vals) if (v != null && String(v).trim() !== '') return String(v);
    return null;
  };
  return {
    orderId: pick(resp.orderid, resp.orderId, resp.order_id, resp.id),
    uniqueOrderId: pick(resp.uniqueorderid, resp.uniqueOrderId, resp.unique_order_id, resp.uniqueId),
  };
}

export async function angelOrderStatus(orderId) {
  if (!orderId) return null;
  const book = await angelPrivate('/rest/secure/angelbroking/order/v1/getOrderBook', { method: 'GET' });
  const arr = Array.isArray(book) ? book : [];
  const idStr = String(orderId);
  const row = arr.find(o => {
    const ids = normalizeAngelOrderIds(o);
    return ids.orderId === idStr || ids.uniqueOrderId === idStr;
  });
  if (!row) return { orderStatus: 'PENDING', averageTradedPrice: null };
  const rawSt = String(row.orderstatus || row.status || '').toLowerCase();
  let normStatus = rawSt.toUpperCase();
  if (rawSt === 'complete' || rawSt === 'completed' || rawSt === 'filled') normStatus = 'TRADED';
  else if (rawSt === 'partially filled' || rawSt === 'part traded') normStatus = 'PART_TRADED';
  else if (rawSt === 'rejected') normStatus = 'REJECTED';
  else if (rawSt === 'cancelled' || rawSt === 'canceled') normStatus = 'CANCELLED';
  const avg = Number(row.averageprice ?? row.price);
  return {
    orderStatus: normStatus,
    averageTradedPrice: Number.isFinite(avg) && avg > 0 ? avg : null,
    filledQty: Number(row.filledshares) || null,
    omsErrorDescription: row.text || null,
    variety: row.variety || 'NORMAL',
    raw: row,
  };
}

export async function angelCancelOrder(orderId, variety = 'STOPLOSS') {
  if (!orderId) return false;
  try {
    await angelPrivate('/rest/secure/angelbroking/order/v1/cancelOrder', {
      method: 'POST',
      body: { variety, orderid: String(orderId) },
    });
    return true;
  } catch {
    return false;
  }
}

export async function angelPositions() {
  const res = await angelPrivate('/rest/secure/angelbroking/order/v1/getPosition', { method: 'GET' });
  return Array.isArray(res) ? res : [];
}

// ---------------- Real-Time WebSocket 2.0 Stream + Binary Parser ----------------
/**
 * Parses Angel One SmartAPI WS 2.0 binary packet (little-endian, paise -> INR).
 * Matches `market-lab-main/lab/angel.py:_parse(b)`.
 */
export function parseAngelBinaryPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 51) return null;
  const mode = buf.readUInt8(0);
  const exchangeType = buf.readUInt8(1);
  const token = buf.subarray(2, 27).toString('utf8').replace(/\0.*$/, '').trim();
  const tMs = Number(buf.readBigInt64LE(35));
  const ltpPaise = Number(buf.readBigInt64LE(43));
  const tick = {
    mode,
    exchangeType,
    token,
    ltp: ltpPaise / 100,
    t: tMs > 0 ? Math.floor(tMs / 1000) : Math.floor(Date.now() / 1000),
    tMs: tMs > 0 ? tMs : Date.now(),
  };
  if (mode >= 2 && buf.length >= 123) {
    tick.vol = Number(buf.readBigInt64LE(67));
    tick.open = Number(buf.readBigInt64LE(91)) / 100;
    tick.high = Number(buf.readBigInt64LE(99)) / 100;
    tick.low = Number(buf.readBigInt64LE(107)) / 100;
    tick.prev = Number(buf.readBigInt64LE(115)) / 100;
  }
  return tick;
}

const _hub = new Map();        // key (e.g. 'NIFTY', 'SENSEX', 'NFO:NIFTY15DEC24800CE') -> latest tick obj
const _tokenRegistry = new Map(); // `${exchangeType}:${token}` -> Set<metaKey>
const _tokenMeta = new Map();     // `${exchangeType}:${token}` -> { exchangeType, token, key, liveFeedKey, underlying, tradingSymbol, strike, optType, expiry }
const _minBars = new Map();       // 'NIFTY' | 'SENSEX' | ... -> Map<minEpochSec, { time, open, high, low, close, volume }>
let _minDay = null;
const _tickListeners = new Set(); // fn(key, tickObj)

const _status = {
  state: 'free', // 'free' | 'connecting' | 'live' | 'reconnecting' | 'error'
  since: null,
  ticks: 0,
  spotTicks: 0,
  optionTicks: 0,
  seq: 0,
  subscribed: 0,
  error: null,
  lastTickAt: null,
  lastOptionTickAt: null,
  lastLoginAt: null,
};

let _ws = null;
let _wsPingTimer = null;
let _wsHandshakeTimer = null;
let _wsReconnectTimer = null;
let _feedStop = false;
let _reconnectDelayMs = 2000;

export function clearAngelTickCache() {
  _hub.clear();
  _minBars.clear();
  _minDay = null;
  _status.ticks = 0;
  _status.spotTicks = 0;
  _status.optionTicks = 0;
  _status.seq = 0;
  _status.since = null;
  _status.subscribed = 0;
  _status.lastTickAt = null;
  _status.lastOptionTickAt = null;
}

export function subscribeAngelTicks(fn) {
  if (typeof fn !== 'function') return () => {};
  _tickListeners.add(fn);
  return () => _tickListeners.delete(fn);
}

function registerSubscriptionMeta(meta) {
  const tk = `${meta.exchangeType}:${meta.token}`;
  _tokenMeta.set(tk, meta);
  let set = _tokenRegistry.get(tk);
  if (!set) {
    set = new Set();
    _tokenRegistry.set(tk, set);
  }
  set.add(meta.key);
}

function seedDefaultTokens() {
  for (const [sym, info] of Object.entries(ANGEL_INDEX_TOKENS)) {
    registerSubscriptionMeta({
      exchangeType: info.exchangeType,
      token: info.token,
      key: sym,
      liveFeedKey: `IN_${sym}`,
      kind: 'INDEX',
      symbol: sym,
    });
  }
}

export function watchAngelOptionContracts(contracts = []) {
  if (!Array.isArray(contracts) || contracts.length === 0) return 0;
  const newlyAdded = [];
  for (const c of contracts) {
    if (!c?.token || !(c?.exchangeType || c?.exchange)) continue;
    const exchangeType = Number(c.exchangeType) || (c.exchange === 'BFO' ? EXCH_TYPE.BFO : EXCH_TYPE.NFO);
    const tok = String(c.token).trim();
    const tk = `${exchangeType}:${tok}`;
    const had = _tokenMeta.has(tk);
    const symKey = c.tradingSymbol ? `OPT:${c.tradingSymbol}` : `OPT:${c.underlying}|${c.expiry}|${Math.round(c.strike)}|${c.optType}`;
    registerSubscriptionMeta({
      exchangeType,
      token: tok,
      key: symKey,
      liveFeedKey: `FNO_${c.tradingSymbol || `${c.underlying}${Math.round(c.strike)}${c.optType}`}`,
      kind: 'OPTIDX',
      underlying: c.underlying,
      strike: c.strike,
      optType: c.optType,
      expiry: c.expiry,
      tradingSymbol: c.tradingSymbol || symKey,
    });
    if (c.underlying && c.expiry && c.strike && c.optType) {
      // Secondary key alias so lookup by contract tuples is O(1)
      const aliasSet = _tokenRegistry.get(tk);
      aliasSet.add(makeFnoKey(c.underlying, c.expiry, c.strike, c.optType));
    }
    if (!had) newlyAdded.push({ exchangeType, token: tok });
  }
  if (newlyAdded.length > 0 && _ws && _ws.readyState === WebSocket.OPEN) {
    sendWsSubscribe(newlyAdded);
  }
  return newlyAdded.length;
}

function sendWsSubscribe(items) {
  if (!_ws || _ws.readyState !== WebSocket.OPEN || !items.length) return;
  const groups = new Map();
  for (const it of items) {
    let arr = groups.get(it.exchangeType);
    if (!arr) {
      arr = [];
      groups.set(it.exchangeType, arr);
    }
    if (!arr.includes(it.token)) arr.push(it.token);
  }
  // Batch in safe <=45-token chunks per exchange so Angel SmartAPI WS 2.0
  // never drops oversized multi-exchange subscribe frames.
  const MAX_TOKENS_PER_FRAME = 45;
  const chunks = [];
  for (const [exchangeType, tokens] of groups.entries()) {
    for (let i = 0; i < tokens.length; i += MAX_TOKENS_PER_FRAME) {
      chunks.push([{ exchangeType, tokens: tokens.slice(i, i + MAX_TOKENS_PER_FRAME) }]);
    }
  }
  try {
    chunks.forEach((tokenList, idx) => {
      _ws.send(JSON.stringify({
        correlationID: `algo_fno_${idx + 1}`,
        action: 1,
        params: { mode: 2, tokenList },
      }));
    });
    _status.subscribed = _tokenMeta.size;
  } catch { /* wait for reconnect */ }
}

let _chainWarmInFlight = null;
const _lastChainWarmAtBySym = { NIFTY: 0, SENSEX: 0 };
const _warmedSpot = { NIFTY: 0, SENSEX: 0 };
const _pendingChainWarmSpots = {};

function _parseAngelEntrySource(parsed) {
  return parsed?.source === 'angel-ltp' ? 'angel-ltp' : 'angel-ws';
}

export async function ensureAngelWeeklyChainSubscribed(spotOverrides = {}, force = false) {
  if (!angelFeedEnabled()) return 0;
  if (spotOverrides && typeof spotOverrides === 'object') {
    for (const [k, v] of Object.entries(spotOverrides)) {
      if (Number(v) > 0) _pendingChainWarmSpots[String(k).toUpperCase()] = Number(v);
    }
  }
  if (_chainWarmInFlight) return _chainWarmInFlight;
  _chainWarmInFlight = (async () => {
    let totalAdded = 0;
    try {
      const m = await loadAngelScripMaster().catch(() => null);
      if (!m || !Array.isArray(m.fnoContracts) || m.fnoContracts.length === 0) return 0;
      for (let pass = 0; pass < 2; pass++) {
        const now = Date.now();
        let anyPassWork = false;
        for (const u of ['NIFTY', 'SENSEX']) {
          const overrideSpot = Number(_pendingChainWarmSpots[u]) || 0;
          delete _pendingChainWarmSpots[u];
          const spot = overrideSpot || Number(_hub.get(u)?.ltp) || 0;
          if (!(spot > 0)) continue;
          if (
            !force
            && _warmedSpot[u] > 0
            && Math.abs(spot - _warmedSpot[u]) < (u === 'SENSEX' ? 300 : 150)
            && (now - _lastChainWarmAtBySym[u]) < 20_000
          ) {
            continue;
          }
          anyPassWork = true;
          const contracts = await getAngelWeeklyOptionContracts(u, '', spot, 10);
          if (contracts.length > 0) {
            totalAdded += watchAngelOptionContracts(contracts);
            _warmedSpot[u] = spot;
            _lastChainWarmAtBySym[u] = now;
          }
        }
        if (!anyPassWork || Object.keys(_pendingChainWarmSpots).length === 0) break;
      }
      return totalAdded;
    } catch {
      return totalAdded;
    } finally {
      _chainWarmInFlight = null;
    }
  })();
  return _chainWarmInFlight;
}

function recordMinuteOhlc(symKey, ltp, tsSec, vol) {
  const today = istDayKey();
  if (_minDay !== today) {
    _minBars.clear();
    _minDay = today;
  }
  const mins = istMinutes(new Date(tsSec * 1000));
  if (mins < 9 * 60 + 15 || mins > 15 * 60 + 30) return;

  const bucketSec = Math.floor(tsSec / 60) * 60;
  let symMap = _minBars.get(symKey);
  if (!symMap) {
    symMap = new Map();
    _minBars.set(symKey, symMap);
  }
  const cur = symMap.get(bucketSec);
  if (!cur) {
    symMap.set(bucketSec, {
      time: bucketSec * 1000,
      open: ltp,
      high: ltp,
      low: ltp,
      close: ltp,
      volume: Number(vol) || 0,
    });
  } else {
    cur.high = Math.max(cur.high, ltp);
    cur.low = Math.min(cur.low, ltp);
    cur.close = ltp;
    if (Number(vol) > cur.volume) cur.volume = Number(vol);
  }
}

export function ingestAngelParsedTick(parsed) {
  if (!parsed || !Number.isFinite(parsed.ltp) || !(parsed.ltp > 0)) return false;
  const tk = `${parsed.exchangeType}:${parsed.token}`;
  const meta = _tokenMeta.get(tk);
  const aliases = _tokenRegistry.get(tk);
  if (!meta && !aliases) return false;

  // v21.54.0 [INDEX TICK ORDERING]: the index stream interleaves live ticks
  // with derived packets that carry an OLD exchange timestamp while still
  // changing the LTP. Once a newer exchange stamp is in the hub, an older
  // one is out-of-order and must not overwrite the live price (it made
  // NIFTY/SENSEX flip between two levels every second). Options are exempt:
  // their exchange timestamp is the last trade time, which can legitimately
  // be old for an illiquid contract.
  if (meta?.kind === 'INDEX' && Number(parsed.tMs) > 0) {
    const prev = _hub.get(meta.key);
    const curEx = Number(prev?.exchangeTime) || 0;
    if (curEx > 0 && Number(parsed.tMs) < curEx) return false;
  }

  _status.ticks += 1;
  _status.seq += 1;
  _status.lastTickAt = Date.now();
  if (meta?.kind === 'OPTIDX') {
    _status.optionTicks += 1;
    _status.lastOptionTickAt = _status.lastTickAt;
  } else if (meta?.kind === 'INDEX') {
    _status.spotTicks += 1;
  }

  const change = parsed.prev && parsed.prev > 0 ? r2(((parsed.ltp - parsed.prev) / parsed.prev) * 100) : null;
  const entry = {
    ltp: r2(parsed.ltp),
    price: r2(parsed.ltp),
    open: parsed.open > 0 ? r2(parsed.open) : undefined,
    high: parsed.high > 0 ? r2(parsed.high) : undefined,
    low: parsed.low > 0 ? r2(parsed.low) : undefined,
    prevClose: parsed.prev > 0 ? r2(parsed.prev) : undefined,
    change: change ?? 0,
    volume: parsed.vol ?? 0,
    exchangeTime: parsed.tMs || parsed.t * 1000,
    receivedAt: Date.now(),
    seq: _status.seq,
    token: parsed.token,
    exchangeType: parsed.exchangeType,
    kind: meta?.kind || 'UNKNOWN',
    tradingSymbol: meta?.tradingSymbol || meta?.key || parsed.token,
    underlying: meta?.underlying || meta?.symbol || null,
    strike: meta?.strike || null,
    optType: meta?.optType || null,
    expiry: meta?.expiry || null,
    source: _parseAngelEntrySource(parsed),
  };

  for (const alias of aliases || [meta.key]) {
    _hub.set(alias, entry);
  }
  if (meta?.liveFeedKey) {
    setTick(meta.liveFeedKey, {
      price: entry.ltp,
      change: entry.change,
      high: entry.high || entry.ltp,
      low: entry.low || entry.ltp,
      volume: entry.volume,
      prevClose: entry.prevClose,
      exchangeTime: entry.exchangeTime,
    }, entry.source);
  }
  if (meta?.kind === 'INDEX' || meta?.symbol) {
    recordMinuteOhlc(meta.key, entry.ltp, parsed.t || Math.floor(Date.now() / 1000), entry.volume);
    if (
      (meta.key === 'NIFTY' || meta.key === 'SENSEX')
      && process.env.VITEST !== 'true'
      && _ws && _ws.readyState === WebSocket.OPEN
      && (
        !(_warmedSpot[meta.key] > 0)
        || Math.abs(entry.ltp - _warmedSpot[meta.key]) >= (meta.key === 'SENSEX' ? 300 : 150)
      )
      && Date.now() - (_lastChainWarmAtBySym[meta.key] || 0) > 15_000
    ) {
      ensureAngelWeeklyChainSubscribed({ [meta.key]: entry.ltp }).catch(() => {});
    }
  }

  for (const fn of _tickListeners) {
    try { fn(meta?.key || parsed.token, entry); } catch { /* ignore */ }
  }
  return true;
}

export function getAngelTick(key, maxAgeMs = 15_000) {
  const hit = _hub.get(key);
  if (!hit) return null;
  if (maxAgeMs > 0 && Date.now() - hit.receivedAt > maxAgeMs) return null;
  return hit;
}

export function getAngelContractTick({ underlying, expiry, strike, optType, tradingSymbol = null }, maxAgeMs = 15_000) {
  if (tradingSymbol) {
    const bySym = getAngelTick(`OPT:${String(tradingSymbol).toUpperCase()}`, maxAgeMs);
    if (bySym) return bySym;
  }
  if (underlying && expiry && strike && optType) {
    const exact = getAngelTick(makeFnoKey(underlying, expiry, strike, optType), maxAgeMs);
    if (exact) return exact;
  }
  const u = String(underlying || '').trim().toUpperCase();
  const ot = String(optType || '').trim().toUpperCase();
  const str = Math.round(Number(strike));
  if (u && (ot === 'CE' || ot === 'PE') && Number.isFinite(str) && str > 0) {
    const targetMs = expiry ? Date.parse(`${normAngelExpiry(expiry) || expiry}T00:00:00Z`) : NaN;
    const now = Date.now();
    let best = null;
    let bestDiff = Infinity;
    for (const v of _hub.values()) {
      if (!v || v.kind !== 'OPTIDX') continue;
      if (String(v.underlying || '').toUpperCase() !== u) continue;
      if (String(v.optType || '').toUpperCase() !== ot) continue;
      if (Math.round(Number(v.strike)) !== str) continue;
      if (maxAgeMs > 0 && now - v.receivedAt > maxAgeMs) continue;
      if (Number.isFinite(targetMs) && v.expiry) {
        const diff = Math.abs(Date.parse(`${v.expiry}T00:00:00Z`) - targetMs) / 86_400_000;
        if (diff <= 5 && diff < bestDiff) {
          bestDiff = diff;
          best = v;
        }
      } else if (!best || v.receivedAt > best.receivedAt) {
        best = v;
      }
    }
    if (best) return best;
  }
  return null;
}

export function getAngelHubSnapshot(sinceSeq = -1) {
  const out = {};
  for (const [k, v] of _hub.entries()) {
    if (sinceSeq < 0 || v.seq > sinceSeq) {
      out[k] = v;
    }
  }
  return { seq: _status.seq, ticks: out };
}

/**
 * Stitches live Angel One 1-minute OHLC bars resampled to `tfMin` (5 or 15)
 * onto historical Yahoo/REST bars so Market-Lab SMC & ORB15 stay real-time!
 */
export function getAngelStitchedBars(symbol, tfMin = 5, historicalBars = []) {
  const symMap = _minBars.get(String(symbol || '').toUpperCase());
  const hist = Array.isArray(historicalBars) ? historicalBars.filter(b => Number.isFinite(b?.close)) : [];
  if (!symMap || symMap.size === 0) return hist;

  const bucketMs = Math.max(1, tfMin) * 60_000;
  const grouped = new Map();
  const sorted1m = [...symMap.values()].sort((a, b) => a.time - b.time);
  for (const bar of sorted1m) {
    const k = Math.floor(bar.time / bucketMs) * bucketMs;
    const prev = grouped.get(k);
    if (!prev) {
      grouped.set(k, { ...bar, time: k });
    } else {
      prev.high = Math.max(prev.high, bar.high);
      prev.low = Math.min(prev.low, bar.low);
      prev.close = bar.close;
      prev.volume = Math.max(prev.volume || 0, bar.volume || 0);
    }
  }

  const byTime = new Map();
  for (const h of hist) {
    const k = Math.floor(h.time / bucketMs) * bucketMs;
    byTime.set(k, { ...h, time: k });
  }
  for (const [k, liveBar] of grouped.entries()) {
    const existing = byTime.get(k);
    if (!existing) {
      byTime.set(k, liveBar);
    } else {
      byTime.set(k, {
        ...existing,
        high: Math.max(existing.high, liveBar.high),
        low: Math.min(existing.low, liveBar.low),
        close: liveBar.close,
        volume: Math.max(existing.volume || 0, liveBar.volume || 0),
      });
    }
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

// ---------------- WebSocket Runner ----------------
async function connectWsOnce() {
  if (_feedStop || !angelFeedEnabled()) {
    _status.state = 'free';
    return;
  }
  _status.state = 'connecting';
  _status.error = null;
  let sess;
  try {
    sess = await ensureAngelSession(false);
  } catch (e) {
    _status.state = 'error';
    _status.error = String(e?.message || e).slice(0, 160);
    scheduleReconnect();
    return;
  }

  seedDefaultTokens();

  try {
    const ws = new WebSocket(WS_URL, {
      headers: {
        Authorization: `Bearer ${sess.jwtToken}`,
        'x-api-key': sess.apiKey,
        'x-client-code': sess.clientCode,
        'x-feed-token': sess.feedToken,
      },
    });
    _ws = ws;
    if (_wsHandshakeTimer) clearTimeout(_wsHandshakeTimer);
    _wsHandshakeTimer = setTimeout(() => {
      _wsHandshakeTimer = null;
      if (_ws === ws && ws.readyState === WebSocket.CONNECTING) {
        _status.error = 'Angel WS handshake timeout (12s) — retrying';
        try { if (typeof ws.terminate === 'function') ws.terminate(); else ws.close(); } catch { /* ignore */ }
      }
    }, 12_000);
    if (_wsHandshakeTimer.unref) _wsHandshakeTimer.unref();

    let lastAnyMsgAt = Date.now();
    let lastBinaryTickAt = Date.now();
    let lastOptionBinaryAt = Date.now();
    let lastOptSoftRearmAt = 0;
    ws.on('open', () => {
      if (_ws !== ws) return;
      if (_wsHandshakeTimer) { clearTimeout(_wsHandshakeTimer); _wsHandshakeTimer = null; }
      lastAnyMsgAt = Date.now();
      lastBinaryTickAt = Date.now();
      lastOptionBinaryAt = Date.now();
      _status.state = 'live';
      _status.since = Date.now();
      _status.error = null;
      _reconnectDelayMs = 2000;
      const items = [..._tokenMeta.values()].map(m => ({ exchangeType: m.exchangeType, token: m.token }));
      sendWsSubscribe(items);
      ensureAngelWeeklyChainSubscribed({}, true).then(() => {
        if (_ws === ws && ws.readyState === WebSocket.OPEN) {
          refreshAngelOptionTicksIfIdle(null, 3_000).catch(() => {});
        }
      }).catch(() => {});
      if (_wsPingTimer) clearInterval(_wsPingTimer);
      _wsPingTimer = setInterval(() => {
        if (_ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        const hasOptSubs = [..._tokenMeta.values()].some(m => m?.kind === 'OPTIDX');
        const noFrames = now - lastAnyMsgAt > 65_000;
        const noBinaryInSession = _tokenMeta.size > 0 && isNseMarketOpen() && (now - lastBinaryTickAt > 30_000);
        const optSilentMs = now - lastOptionBinaryAt;
        const noOptionBinaryLong = hasOptSubs && isNseMarketOpen() && optSilentMs > 35_000;
        if (noFrames || noBinaryInSession || noOptionBinaryLong) {
          _status.error = noOptionBinaryLong
            ? 'Angel WS option binary starvation (>35s) — reconnecting'
            : noBinaryInSession
              ? 'Angel WS binary tick starvation (>30s) — reconnecting'
              : 'Angel WS silence timeout (>65s) — reconnecting';
          _session = null; // ensure fresh feedToken on reconnect
          try { if (typeof ws.terminate === 'function') ws.terminate(); else ws.close(); } catch { /* ignore */ }
          return;
        }
        // Soft option re-arm at >=15s option silence: re-send NFO/BFO subscribe + batch quote fallback
        if (hasOptSubs && isNseMarketOpen() && optSilentMs > 15_000 && (now - lastOptSoftRearmAt) > 14_000) {
          lastOptSoftRearmAt = now;
          const optItems = [..._tokenMeta.values()]
            .filter(m => m?.kind === 'OPTIDX')
            .map(m => ({ exchangeType: m.exchangeType, token: m.token }));
          if (optItems.length > 0) sendWsSubscribe(optItems);
          refreshAngelOptionTicksIfIdle(null, 4_000).catch(() => {});
        }
        try { ws.send('ping'); } catch { /* ignore */ }
      }, 15_000);
      if (_wsPingTimer.unref) _wsPingTimer.unref();
    });

    ws.on('message', (data, isBinary) => {
      if (_feedStop) return;
      lastAnyMsgAt = Date.now();
      if (!isBinary) {
        const txt = String(data || '').trim();
        if (txt && txt.toLowerCase() !== 'pong') {
          try {
            const j = JSON.parse(txt);
            if (j?.errorCode || j?.message || j?.ak === 'nk') {
              _status.error = String(j.message || j.errorCode || txt).slice(0, 160);
            }
          } catch { /* ignore non-JSON text frame */ }
        }
        return;
      }
      lastBinaryTickAt = Date.now();
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const parsed = parseAngelBinaryPacket(buf);
      if (parsed) {
        if (parsed.exchangeType === EXCH_TYPE.NFO || parsed.exchangeType === EXCH_TYPE.BFO) {
          lastOptionBinaryAt = lastBinaryTickAt;
        }
        ingestAngelParsedTick(parsed);
      }
    });

    ws.on('error', (err) => {
      if (_wsHandshakeTimer) { clearTimeout(_wsHandshakeTimer); _wsHandshakeTimer = null; }
      _status.error = String(err?.message || err).slice(0, 160);
    });

    ws.on('close', () => {
      if (_wsHandshakeTimer) { clearTimeout(_wsHandshakeTimer); _wsHandshakeTimer = null; }
      if (_wsPingTimer) { clearInterval(_wsPingTimer); _wsPingTimer = null; }
      if (_ws === ws) _ws = null;
      if (!_feedStop && angelFeedEnabled()) {
        _status.state = 'reconnecting';
        scheduleReconnect();
      } else {
        _status.state = 'free';
      }
    });
  } catch (e) {
    _status.state = 'error';
    _status.error = String(e?.message || e).slice(0, 160);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (_wsReconnectTimer || _feedStop || !angelFeedEnabled()) return;
  const delay = _reconnectDelayMs;
  _reconnectDelayMs = Math.min(_reconnectDelayMs * 2, 60_000);
  _wsReconnectTimer = setTimeout(() => {
    _wsReconnectTimer = null;
    connectWsOnce();
  }, delay);
  if (_wsReconnectTimer.unref) _wsReconnectTimer.unref();
}

export function startAngelFeed() {
  _feedStop = false;
  seedDefaultTokens();
  // Hydrate disk-cached ScripMaster immediately (<30ms); defer 40MB CDN refresh
  // 15s on cold boot so initial NSE F&O and Crypto board scans get clean bandwidth.
  if (process.env.VITEST !== 'true' && !_scrips.data) {
    const disk = loadJSON(SCRIP_CACHE_FILE, null, { readOnly: true });
    if (disk && Array.isArray(disk.fnoContracts) && disk.fnoContracts.length > 0 && Date.now() - Number(disk.updatedAt || 0) < 20 * 3600_000) {
      _scrips = { data: buildScripIndexes(disk.fnoContracts, disk.equityList || []), updatedAt: Number(disk.updatedAt), loading: null };
    } else {
      const t = setTimeout(() => { loadAngelScripMaster().catch(() => {}); }, 15_000);
      if (typeof t.unref === 'function') t.unref();
    }
  }
  if (!angelFeedEnabled()) {
    _status.state = 'free';
    return;
  }
  if (_ws && (_ws.readyState === WebSocket.OPEN || _ws.readyState === WebSocket.CONNECTING)) return;
  connectWsOnce();
}

export function stopAngelFeed() {
  _feedStop = true;
  if (_wsHandshakeTimer) { clearTimeout(_wsHandshakeTimer); _wsHandshakeTimer = null; }
  if (_wsReconnectTimer) { clearTimeout(_wsReconnectTimer); _wsReconnectTimer = null; }
  if (_wsPingTimer) { clearInterval(_wsPingTimer); _wsPingTimer = null; }
  if (_ws) {
    try { _ws.close(); } catch { /* ignore */ }
    _ws = null;
  }
  _status.state = 'free';
}

let _spotRefreshInFlight = null;
let _lastSpotRefreshAt = 0;
// v21.54.0 [SPOT-FRESHNESS]: WS index pushes are sparse (~0.5-0.7 Hz), so the
// REST LTP fallback is what keeps NIFTY/SENSEX sub-second. Its outcome was
// invisible (silent catch) — count it so /api/ai/angel/status shows whether
// the fallback actually lands or is being rate-limited/rejected.
const _spotStats = { attempts: 0, ok: 0, fail: 0, lastOkAt: null, bySymbol: {} };

/**
 * Ultrafast SmartAPI LTP fallback for NIFTY & SENSEX spots whenever WS ticks
 * pause/idle (> maxAgeMs), ensuring real-time index display stays sub-second.
 */
export async function refreshAngelSpotTicksIfIdle(maxAgeMs = 900) {
  if (!angelFeedEnabled() || !angelConnected()) return false;
  if (!_session?.jwtToken || _session.dayIST !== istDayKey()) return false;
  const now = Date.now();
  if (now - _lastSpotRefreshAt < 1000) return false;
  const targets = ['NIFTY', 'SENSEX'].filter(sym => {
    const cur = _hub.get(sym);
    return !cur || (now - cur.receivedAt) > maxAgeMs;
  });
  if (targets.length === 0) return true;
  if (_spotRefreshInFlight) return _spotRefreshInFlight;
  _lastSpotRefreshAt = now;
  _spotRefreshInFlight = (async () => {
    let anyOk = false;
    await Promise.allSettled(targets.map(async (sym) => {
      const info = ANGEL_INDEX_TOKENS[sym];
      if (!info) return;
      const st = _spotStats.bySymbol[sym] || (_spotStats.bySymbol[sym] = { attempts: 0, ok: 0, fail: 0, lastErr: null });
      st.attempts += 1;
      _spotStats.attempts += 1;
      try {
        const res = await angelPrivate('/rest/secure/angelbroking/order/v1/getLtpData', {
          method: 'POST',
          body: {
            exchange: info.exch,
            tradingsymbol: sym === 'NIFTY' ? 'Nifty 50' : 'SENSEX',
            symboltoken: info.token,
          },
        });
        const ltp = Number(res?.ltp);
        if (ltp > 0) {
          const prevClose = Number(res?.close) || Number(_hub.get(sym)?.prevClose) || 0;
          ingestAngelParsedTick({
            mode: 2,
            exchangeType: info.exchangeType,
            token: info.token,
            ltp,
            open: Number(res?.open) || ltp,
            high: Number(res?.high) || ltp,
            low: Number(res?.low) || ltp,
            prev: prevClose > 0 ? prevClose : ltp,
            vol: 0,
            t: Math.floor(Date.now() / 1000),
            tMs: Date.now(),
            source: 'angel-ltp',
          });
          anyOk = true;
          st.ok += 1;
          _spotStats.ok += 1;
          _spotStats.lastOkAt = Date.now();
        } else {
          st.fail += 1;
          _spotStats.fail += 1;
        }
      } catch (e) {
        st.fail += 1;
        _spotStats.fail += 1;
        st.lastErr = String(e?.message || e).slice(0, 120);
      }
    }));
    return anyOk;
  })().finally(() => { _spotRefreshInFlight = null; });
  return _spotRefreshInFlight;
}

let _optRefreshInFlight = null;
let _lastOptRefreshAt = 0;
const _optStats = { attempts: 0, ok: 0, fail: 0, lastOkAt: null, lastErr: null };

/**
 * Batch SmartAPI `/market/v1/quote/` (`mode: LTP`) backstop for subscribed or
 * target option contracts whose WS tick is absent or older than `maxAgeMs`.
 * Prioritizes explicit targets & ATM strikes across BOTH NFO + BFO, and chunks
 * <=50 tokens per Angel API frame (never starving SENSEX beyond NIFTY!).
 */
export async function refreshAngelOptionTicksIfIdle(contractsOrNull = null, maxAgeMs = 10_000, priorityContracts = null) {
  if (!angelFeedEnabled() || !angelConnected()) return 0;
  try { await ensureAngelSession(false); } catch { return 0; }
  const now = Date.now();

  const seenTk = new Set();
  const candidates = [];
  let hasNeverTickedExplicit = false;

  const pushContract = (c, isPriority = false) => {
    if (!c?.token) return;
    const exchType = Number(c.exchangeType) || (c.exchange === 'BFO' ? EXCH_TYPE.BFO : EXCH_TYPE.NFO);
    const exchName = exchType === EXCH_TYPE.BFO ? 'BFO' : 'NFO';
    const tok = String(c.token).trim();
    const tk = `${exchType}:${tok}`;
    if (seenTk.has(tk)) return;
    if (!_tokenMeta.has(tk)) watchAngelOptionContracts([{ ...c, token: tok, exchangeType: exchType, exchange: exchName }]);
    const meta = _tokenMeta.get(tk);
    const hubTick = meta?.key ? _hub.get(meta.key) : null;
    if (!hubTick && isPriority) hasNeverTickedExplicit = true;
    if (!hubTick || (now - hubTick.receivedAt) > maxAgeMs) {
      seenTk.add(tk);
      candidates.push({
        exchangeType: exchType,
        exchange: exchName,
        token: tok,
        prevClose: hubTick?.prevClose || 0,
        priority: isPriority ? 0 : 1,
        underlying: meta?.underlying || c.underlying || (exchType === EXCH_TYPE.BFO ? 'SENSEX' : 'NIFTY'),
        strike: Number(meta?.strike || c.strike) || 0,
      });
    }
  };

  if (Array.isArray(priorityContracts) && priorityContracts.length > 0) {
    for (const c of priorityContracts) pushContract(c, true);
  }
  if (Array.isArray(contractsOrNull) && contractsOrNull.length > 0) {
    for (const c of contractsOrNull) pushContract(c, true);
  } else {
    const spotN = Number(_hub.get('NIFTY')?.ltp) || 0;
    const spotS = Number(_hub.get('SENSEX')?.ltp) || 0;
    const nfoList = [];
    const bfoList = [];
    for (const meta of _tokenMeta.values()) {
      if (!meta || meta.kind !== 'OPTIDX' || !meta.token) continue;
      const hubTick = _hub.get(meta.key);
      if (!hubTick || (now - hubTick.receivedAt) > maxAgeMs) {
        const sp = meta.exchangeType === EXCH_TYPE.BFO ? spotS : spotN;
        const dist = (sp > 0 && meta.strike > 0) ? Math.abs(meta.strike - sp) / (meta.exchangeType === EXCH_TYPE.BFO ? 100 : 50) : 50;
        const row = {
          exchangeType: meta.exchangeType,
          exchange: meta.exchangeType === EXCH_TYPE.BFO ? 'BFO' : 'NFO',
          token: meta.token,
          prevClose: hubTick?.prevClose || 0,
          dist,
        };
        if (meta.exchangeType === EXCH_TYPE.BFO) bfoList.push(row);
        else nfoList.push(row);
      }
    }
    nfoList.sort((a, b) => a.dist - b.dist);
    bfoList.sort((a, b) => a.dist - b.dist);
    // Interleave nearest-to-ATM NIFTY & SENSEX pairs so both venues always get equal priority
    const maxLen = Math.max(nfoList.length, bfoList.length);
    for (let i = 0; i < maxLen; i++) {
      for (const sideRow of [nfoList[i], bfoList[i]]) {
        if (!sideRow) continue;
        const tk = `${sideRow.exchangeType}:${sideRow.token}`;
        if (seenTk.has(tk)) continue;
        seenTk.add(tk);
        candidates.push({ ...sideRow, priority: 2 });
      }
    }
  }
  if (candidates.length === 0) return 0;
  if (!hasNeverTickedExplicit && now - _lastOptRefreshAt < 1_500) return 0;
  if (_optRefreshInFlight) return _optRefreshInFlight;
  _lastOptRefreshAt = now;

  _optRefreshInFlight = (async () => {
    let updated = 0;
    const chunks = [];
    for (let i = 0; i < Math.min(candidates.length, 100); i += 50) {
      chunks.push(candidates.slice(i, i + 50));
    }
    for (const chunk of chunks) {
      const byExch = {};
      const prevByToken = new Map();
      for (const it of chunk) {
        if (!byExch[it.exchange]) byExch[it.exchange] = [];
        if (!byExch[it.exchange].includes(it.token)) byExch[it.exchange].push(it.token);
        prevByToken.set(`${it.exchangeType}:${it.token}`, it.prevClose || 0);
      }
      _optStats.attempts += 1;
      try {
        const resp = await angelPrivate('/rest/secure/angelbroking/market/v1/quote/', {
          method: 'POST',
          body: { mode: 'LTP', exchangeTokens: byExch },
        });
        const fetched = Array.isArray(resp?.fetched) ? resp.fetched : [];
        const tsNow = Date.now();
        let batchOk = 0;
        for (const row of fetched) {
          const ltp = Number(row?.ltp);
          const token = String(row?.symbolToken || '').trim();
          const exch = String(row?.exchange || '').toUpperCase();
          const exchangeType = exch === 'BFO' ? EXCH_TYPE.BFO : EXCH_TYPE.NFO;
          if (!(ltp > 0) || !token) continue;
          const prev = prevByToken.get(`${exchangeType}:${token}`) || Number(row?.close) || ltp;
          if (ingestAngelParsedTick({
            mode: 2,
            exchangeType,
            token,
            ltp,
            open: Number(row?.open) || ltp,
            high: Number(row?.high) || ltp,
            low: Number(row?.low) || ltp,
            prev,
            vol: Number(row?.tradeVolume) || 0,
            t: Math.floor(tsNow / 1000),
            tMs: tsNow,
            source: 'angel-ltp',
          })) {
            updated += 1;
            batchOk += 1;
          }
        }
        if (batchOk > 0) {
          _optStats.ok += 1;
          _optStats.lastOkAt = tsNow;
          _optStats.lastErr = null;
        }
      } catch (e) {
        _optStats.fail += 1;
        _optStats.lastErr = String(e?.message || e).slice(0, 120);
      }
    }
    return updated;
  })().finally(() => { _optRefreshInFlight = null; });
  return _optRefreshInFlight;
}

export async function resyncAngelFeed(priorityContracts = null) {
  if (!angelFeedEnabled() || !angelConnected()) return { ok: false, reason: 'Angel One not in real-time mode' };
  await ensureAngelSession(false).catch(() => null);
  if (!_ws || _ws.readyState !== WebSocket.OPEN) {
    startAngelFeed();
  }
  await refreshAngelSpotTicksIfIdle(0).catch(() => false);
  await ensureAngelWeeklyChainSubscribed({}, true).catch(() => 0);
  if (_ws && _ws.readyState === WebSocket.OPEN) {
    const optItems = [..._tokenMeta.values()]
      .filter(m => m?.kind === 'OPTIDX')
      .map(m => ({ exchangeType: m.exchangeType, token: m.token }));
    if (optItems.length > 0) sendWsSubscribe(optItems);
  }
  const updated = await refreshAngelOptionTicksIfIdle(null, 0, priorityContracts).catch(() => 0);
  return { ok: true, updated, ...angelPublicStatus() };
}

let _histWarmupInFlight = null;
const _histWarmupAt = new Map();

function formatIstForAngelHist(ms) {
  const d = new Date(ms + (330 + new Date(ms).getTimezoneOffset()) * 60_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

/**
 * Seeds Angel One SmartAPI 1-minute historical bars into `_minBars` so
 * NSE F&O 5m/15m candles stay exchange-grade immediately after server boot,
 * avoiding Yahoo delays while live WS ticks keep stitching bar-0 in 0ms.
 */
export async function warmupAngelIndexCandles(symbols = ['NIFTY', 'SENSEX']) {
  if (process.env.VITEST === 'true' || !angelFeedEnabled() || !angelConnected()) return false;
  if (!_session?.jwtToken || _session.dayIST !== istDayKey()) return false;
  const now = Date.now();
  const need = (symbols || []).filter(sym => {
    const s = String(sym || '').toUpperCase();
    if (!ANGEL_INDEX_TOKENS[s]) return false;
    const curCount = _minBars.get(s)?.size || 0;
    const lastTry = _histWarmupAt.get(s) || 0;
    const cooldown = curCount >= 120 ? 120_000 : 30_000;
    return curCount < 180 && (now - lastTry) > cooldown;
  });
  if (need.length === 0) return true;
  if (_histWarmupInFlight) return _histWarmupInFlight;

  _histWarmupInFlight = (async () => {
    const today = istDayKey();
    if (_minDay !== today) {
      _minBars.clear();
      _minDay = today;
    }
    const fromMs = now - 3 * 24 * 3600_000;
    const fromdate = formatIstForAngelHist(fromMs);
    const todate = formatIstForAngelHist(now);
    let seededAny = false;
    await Promise.allSettled(need.map(async (sym) => {
      const s = String(sym).toUpperCase();
      const info = ANGEL_INDEX_TOKENS[s];
      _histWarmupAt.set(s, Date.now());
      try {
        const res = await angelHistorical('/rest/secure/angelbroking/historical/v1/getCandleData', {
          method: 'POST',
          body: {
            exchange: info.exch,
            symboltoken: info.token,
            interval: 'ONE_MINUTE',
            fromdate,
            todate,
          },
        });
        if (!Array.isArray(res) || res.length === 0) return;
        let symMap = _minBars.get(s);
        if (!symMap) {
          symMap = new Map();
          _minBars.set(s, symMap);
        }
        for (const row of res.slice(-450)) {
          if (!Array.isArray(row) || row.length < 5) continue;
          const tMs = Date.parse(String(row[0]));
          const o = Number(row[1]), h = Number(row[2]), l = Number(row[3]), c = Number(row[4]), v = Number(row[5]) || 0;
          if (!Number.isFinite(tMs) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
          const bucketSec = Math.floor(tMs / 60_000) * 60;
          // Preserve live WS ticks if already captured for the current forming minute
          if (!symMap.has(bucketSec)) {
            symMap.set(bucketSec, { time: bucketSec * 1000, open: o, high: h, low: l, close: c, volume: v });
          }
        }
        seededAny = true;
      } catch { /* non-fatal — WS + fallback handles */ }
    }));
    return seededAny;
  })().finally(() => { _histWarmupInFlight = null; });
  return _histWarmupInFlight;
}

export function restartAngelFeed() {
  stopAngelFeed();
  clearAngelTickCache();
  if (angelFeedEnabled()) {
    startAngelFeed();
  }
}

export function angelPublicStatus() {
  const c = angelCreds();
  return {
    ok: true,
    connected: !!c,
    mode: angelFeedMode(),
    state: _status.state,
    error: _status.error,
    subscribed: _status.subscribed || _tokenMeta.size,
    ticks: _status.ticks,
    spotTicks: _status.spotTicks,
    optionTicks: _status.optionTicks,
    seq: _status.seq,
    since: _status.since,
    lastTickAt: _status.lastTickAt,
    lastOptionTickAt: _status.lastOptionTickAt,
    clientCode: c?.clientCode || null,
    scrips: angelScripMasterStatus(),
    spotRefresh: _spotStats,
    optionRefresh: _optStats,
  };
}

// ---------------- Test Hooks ----------------
export function __setAngelForTests({ apiKey = 'test-key', clientCode = 'A12345', mpin = '1234', totpSecret = 'JBSWY3DPEHPK3PXP', mode = 'angel' } = {}) {
  _envDisabledForTests = false;
  saveJSON(CREDS_FILE, { apiKey, clientCode, mpin, totpSecret, mode, connectedAt: Date.now() });
  _session = { jwtToken: 'test-jwt', feedToken: 'test-feed', apiKey, clientCode, dayIST: istDayKey(), loggedInAt: Date.now() };
}

export function __setAngelScripsForTests(contractsOrParsed, updatedAt = Date.now()) {
  if (Array.isArray(contractsOrParsed)) {
    const fnoByKey = Object.create(null);
    const fnoBySymbol = Object.create(null);
    const fnoByToken = Object.create(null);
    for (const c of contractsOrParsed) {
      if (!c?.tradingSymbol) continue;
      const exchType = c.exchangeType || (c.exchange === 'BFO' ? EXCH_TYPE.BFO : EXCH_TYPE.NFO);
      const row = { ...c, exchangeType: exchType };
      fnoBySymbol[row.tradingSymbol.toUpperCase()] = row;
      fnoByToken[`${exchType}:${row.token}`] = row;
      if (row.expiry) fnoByKey[makeFnoKey(row.underlying, row.expiry, row.strike, row.optType)] = row;
    }
    _scrips = {
      data: { fnoByKey, fnoBySymbol, fnoByToken, fnoContracts: contractsOrParsed, equityBySymbol: {}, equityByToken: {} },
      updatedAt,
      loading: null,
    };
  } else {
    _scrips = { data: contractsOrParsed || parseAngelScripMaster([]), updatedAt, loading: null };
  }
}

export function __injectAngelTickForTests({ key, exchangeType = 1, token = '99926000', ltp, open, high, low, prev, vol = 0, tSec = Math.floor(Date.now() / 1000), kind = 'INDEX', tradingSymbol = null, underlying = null, strike = null, optType = null, expiry = null }) {
  registerSubscriptionMeta({
    exchangeType,
    token: String(token),
    key,
    liveFeedKey: kind === 'OPTIDX' ? `FNO_${tradingSymbol || key}` : `IN_${key}`,
    kind,
    symbol: key,
    tradingSymbol: tradingSymbol || key,
    underlying,
    strike,
    optType,
    expiry,
  });
  if (underlying && expiry && strike && optType) {
    const tk = `${exchangeType}:${token}`;
    _tokenRegistry.get(tk).add(makeFnoKey(underlying, expiry, strike, optType));
  }
  return ingestAngelParsedTick({
    mode: 2,
    exchangeType,
    token: String(token),
    ltp,
    open: open ?? ltp,
    high: high ?? ltp,
    low: low ?? ltp,
    prev: prev ?? ltp,
    vol,
    t: tSec,
    tMs: tSec * 1000,
  });
}

export function __resetAngelForTests() {
  stopAngelFeed();
  _envDisabledForTests = true;
  _session = null;
  _loginInFlight = null;
  _warmedSpot.NIFTY = 0;
  _warmedSpot.SENSEX = 0;
  _lastChainWarmAtBySym.NIFTY = 0;
  _lastChainWarmAtBySym.SENSEX = 0;
  for (const k of Object.keys(_pendingChainWarmSpots)) delete _pendingChainWarmSpots[k];
  _lastOptRefreshAt = 0;
  _scrips = { data: null, updatedAt: 0, loading: null };
  _tokenMeta.clear();
  _tokenRegistry.clear();
  _tickListeners.clear();
  clearAngelTickCache();
  try { saveJSON(CREDS_FILE, null); } catch { /* ignore */ }
}
