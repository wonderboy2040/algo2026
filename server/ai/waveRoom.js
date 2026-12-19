// ============================================================
// server/ai/waveRoom.js — v21.53.0 LATE-INTO-SUPPLY / ROOM-TO-EXTREME READ
// ------------------------------------------------------------
// Pure, dependency-free candle-structure helper shared by the context read
// (tradePlanner.readContext), the action-TF trigger read (readTrigger) and
// the real-time trend-follow timing engine (cryptoTrendEngine).
//
// WHY IT EXISTS (OP #455 post-mortem, 2026-12-18):
//   A LONG was entered at 0.065306 while price sat just under the prior
//   36-bar high (~0.0655) AFTER already travelling ~6 ATR up from the range
//   low. Distance-from-EMA20 / VWAP was small (EMA had caught up), RSI was
//   ~61, and the consecutive-closes-above-EMA20 counter reset on a shallow
//   pullback — so every existing "early / not extended" check passed and the
//   board printed score 99 ELITE with the "ultra-fast early trend ignition"
//   bonus. Price then rolled over from the very resistance it was bought into.
//
//   The missing read was STRUCTURE ROOM, not indicator distance:
//     • how far has price already run from the range low/high (in ATR)?
//     • how much room is left before the prior range high/low (in ATR)?
//     • has price actually BROKEN OUT of that extreme, or is it stalling
//       just beneath/above it?
//   When price has run >= minRunAtr and sits in the last ~18% of the range
//   without a confirmed break of the extreme, the entry is "late into
//   supply" (for LONG: buying into resistance). That is a WATCH/WAIT
//   condition, never an "early ignition".
//
// The helper only reads closed/prior bars for the range extreme so a live
// forming bar's wick cannot move the goalpost. Missing/short data fails
// open (available:false, lateIntoSupply:false).
// ============================================================

export const WAVE_ROOM_DEFAULTS = Object.freeze({
  lookback: 36,          // prior bars used for the range extreme
  minRunAtr: 1.25,       // minimum run from the opposite extreme (ATR units)
  maxRoomAtr: 0.9,       // maximum room left to the extreme (ATR units)
  minProgressPct: 82,    // price must be in the last 18% of the prior range
  breakoutBufferAtr: 0.05, // close beyond extreme + buffer = real breakout
});

const _num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const _sideKey = (side) => {
  const s = String(side ?? '').trim().toUpperCase();
  return s === 'LONG' || s === 'BUY' || s === 'BULLISH' ? 1
    : s === 'SHORT' || s === 'SELL' || s === 'BEARISH' ? -1
      : 0;
};

/**
 * Evaluate remaining room to the prior range extreme.
 *
 * @param {object} i
 *   bars    oldest→newest candles; the LAST element is treated as the live /
 *           current bar and excluded from the prior-range extreme.
 *   side    'LONG' | 'SHORT'
 *   atr     current ATR in price units (optional — fraction checks still work)
 *   spot    live/current price (optional — defaults to last bar close)
 * @returns pure telemetry; `lateIntoSupply` is true only when price has run
 *          into the prior extreme without breaking it.
 */
export function evaluateWaveRoom({
  bars = [], side = null, atr = null, spot = null,
  lookback = WAVE_ROOM_DEFAULTS.lookback,
  minRunAtr = WAVE_ROOM_DEFAULTS.minRunAtr,
  maxRoomAtr = WAVE_ROOM_DEFAULTS.maxRoomAtr,
  minProgressPct = WAVE_ROOM_DEFAULTS.minProgressPct,
  breakoutBufferAtr = WAVE_ROOM_DEFAULTS.breakoutBufferAtr,
} = {}) {
  const dir = _sideKey(side);
  const base = {
    available: false, side: dir === 1 ? 'LONG' : dir === -1 ? 'SHORT' : null,
    lookback: Number(lookback) || WAVE_ROOM_DEFAULTS.lookback,
    px: null, prevHigh: null, prevLow: null, range: null,
    progressPct: null, runAtr: null, roomAtr: null, roomPct: null,
    rangeAtr: null, brokeOut: false, waveReal: false, lateIntoSupply: false,
  };
  if (dir === 0) return base;

  const arr = (Array.isArray(bars) ? bars : [])
    .filter(c => _num(c?.high) > 0 && _num(c?.low) > 0);
  if (arr.length < 12) return base;

  const lb = Math.max(8, Math.min(120, Math.round(Number(lookback) || WAVE_ROOM_DEFAULTS.lookback)));
  // Prior bars only: the last bar may be a live forming candle.
  const prior = arr.slice(0, -1).slice(-lb);
  if (prior.length < 8) return base;

  const px = _num(spot) > 0 ? _num(spot) : _num(arr[arr.length - 1]?.close);
  if (!(px > 0)) return base;

  const prevHigh = Math.max(...prior.map(c => Number(c.high)));
  const prevLow = Math.min(...prior.map(c => Number(c.low)));
  const range = prevHigh - prevLow;
  if (!(range > 0)) return { ...base, available: true, px, prevHigh, prevLow, range: 0 };

  const a = _num(atr) > 0 ? _num(atr) : null;
  const buf = a != null ? a * Number(breakoutBufferAtr || 0) : 0;
  const isLong = dir === 1;

  const runDist = isLong ? px - prevLow : prevHigh - px;
  const roomDist = isLong ? prevHigh - px : px - prevLow;
  const brokeOut = isLong ? px > prevHigh + buf : px < prevLow - buf;
  const rawProgress = isLong ? (px - prevLow) / range : (prevHigh - px) / range;
  const progressPct = Math.round(Math.max(0, Math.min(1000, rawProgress * 100)) * 10) / 10;
  const runAtr = a != null ? runDist / a : null;
  const roomAtr = a != null ? roomDist / a : null;
  const roomPct = (roomDist / px) * 100;
  const rangeAtr = a != null ? range / a : null;
  const waveReal = rangeAtr == null ? true : rangeAtr >= 0.9;

  const runOk = runAtr != null ? runAtr >= Number(minRunAtr) : rawProgress >= 0.5;
  const roomOk = roomAtr != null
    ? roomAtr <= Number(maxRoomAtr)
    : roomDist <= range * (1 - Number(minProgressPct) / 100);
  const lateIntoSupply = Boolean(
    waveReal && !brokeOut
    && progressPct >= Number(minProgressPct)
    && roomOk && runOk,
  );

  return {
    ...base,
    available: true,
    px,
    prevHigh,
    prevLow,
    range,
    progressPct,
    runAtr: runAtr != null ? Math.round(runAtr * 100) / 100 : null,
    roomAtr: roomAtr != null ? Math.round(roomAtr * 100) / 100 : null,
    roomPct: Math.round(roomPct * 1000) / 1000,
    rangeAtr: rangeAtr != null ? Math.round(rangeAtr * 100) / 100 : null,
    brokeOut,
    waveReal,
    lateIntoSupply,
  };
}

/** One-line human reason for logs / gate messages. */
export function describeWaveRoom(w = {}) {
  if (!w?.lateIntoSupply) return null;
  const side = w.side === 'SHORT' ? 'low' : 'high';
  const run = w.runAtr != null ? `${w.runAtr}A-ATR run` : `${w.progressPct}% run`;
  const room = w.roomAtr != null ? `${w.roomAtr}A-ATR room` : `${w.roomPct}% room`;
  return `late into prior ${w.lookback}-bar ${side}: ${w.progressPct}% of range consumed (${run}), only ${room} left — wait breakout or pullback`;
}

export const __waveRoomTest = { _sideKey };
