// Drawdown Circuit Breaker — tracks daily/weekly P&L, enforces pause limits.
// Respects MTF_AUTO_DATA_DIR / SMARTAI_DATA_DIR (same contract as mtfAutoLink.js).

import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = (() => {
  const d = process.env.MTF_AUTO_DATA_DIR || process.env.SMARTAI_DATA_DIR;
  return d ? path.resolve(d) : path.join(process.cwd(), 'server', 'data');
})();
const STATE_FILE = () => path.join(DATA_DIR, 'drawdown-state.json');

let _state = loadState();

export function recordTrade(pnl) {
  const today = dayKey();
  if (_state.lastResetDay !== today) {
    _state.todayPnl = 0;
    _state.lastResetDay = today;
  }

  _state.todayPnl += pnl;
  _state.weekPnl += pnl;
  _state.monthPnl += pnl;

  if (pnl > 0) {
    _state.consecutiveLosses = 0;
    _state.lastTradeWasWin = true;
    if (_state.recoveryMode) { _state.recoveryMode = false; _state.currentSizeMultiplier = 1.0; }
  } else {
    _state.consecutiveLosses++;
    _state.lastTradeWasWin = false;
  }

  const check = evaluateLimits();
  if (check.paused && !_state.overrideByOperator) {
    _state.pauseUntil = check.pauseUntil;
  }
  saveState();
  return check;
}

export function evaluateLimits() {
  const capital = _state._capital || 100000;
  const dailyLossPct = _state.todayPnl / capital * 100;
  const weeklyLossPct = _state.weekPnl / capital * 100;
  const monthlyLossPct = _state.monthPnl / capital * 100;

  if (_state.pauseUntil && Date.now() < _state.pauseUntil && !_state.overrideByOperator) {
    return { canTrade: false, reason: `Paused until ${new Date(_state.pauseUntil).toISOString()}`, pauseUntil: _state.pauseUntil, sizeMultiplier: 0 };
  }
  if (monthlyLossPct >= 15) return { canTrade: false, reason: `Monthly loss ${monthlyLossPct.toFixed(1)}% >= 15% limit`, pauseUntil: Date.now() + 7 * 86400000, sizeMultiplier: 0 };
  if (weeklyLossPct >= 8) return { canTrade: false, reason: `Weekly loss ${weeklyLossPct.toFixed(1)}% >= 8% limit`, pauseUntil: startOfTomorrow(), sizeMultiplier: 0 };
  if (dailyLossPct >= 5) return { canTrade: false, reason: `Daily loss ${dailyLossPct.toFixed(1)}% >= 5% limit`, pauseUntil: startOfTomorrow(), sizeMultiplier: 0 };
  if (dailyLossPct >= 3) return { canTrade: true, reason: `Intraday loss ${dailyLossPct.toFixed(1)}% -- 2hr cooldown`, pauseUntil: Date.now() + 2 * 3600000, sizeMultiplier: 0.25 };
  if (_state.consecutiveLosses >= 5) return { canTrade: false, reason: '5 consecutive losses -- manual restart required', pauseUntil: Date.now() + 86400000, sizeMultiplier: 0 };
  if (_state.consecutiveLosses >= 3) return { canTrade: true, reason: '3 consecutive losses -- size reduced 50%', sizeMultiplier: 0.5 };

  return { canTrade: true, reason: 'All limits healthy', sizeMultiplier: _state.recoveryMode ? 0.25 : 1.0 };
}

export function getSizeMultiplier() {
  const check = evaluateLimits();
  const lossMult = check.sizeMultiplier;
  const streakMult = _state.consecutiveLosses >= 3 ? 0.5 : _state.consecutiveLosses >= 1 ? 0.7 : 1.0;
  return Math.min(lossMult, streakMult);
}

export function operatorOverride() {
  _state.overrideByOperator = true;
  _state.pauseUntil = null;
  saveState();
}

export function resetForTesting() {
  _state = freshState();
  saveState();
}

export function getState() { return _state; }

export function setCapital(v) { _state._capital = v; saveState(); }

function startOfTomorrow() {
  const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime();
}

function freshState() {
  const now = new Date();
  return { todayPnl: 0, weekPnl: 0, monthPnl: 0, consecutiveLosses: 0, lastTradeWasWin: null, pauseUntil: null, recoveryMode: false, overrideByOperator: false, lastResetDay: `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`, currentSizeMultiplier: 1.0 };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE())) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
      return { ...freshState(), ...raw };
    }
  } catch { /* fallback to fresh state if persisted file unreadable */ }
  return freshState();
}

function saveState() {
  try { fs.writeFileSync(STATE_FILE(), JSON.stringify(_state, null, 2)); } catch { /* best-effort disk persist */ }
}

function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
