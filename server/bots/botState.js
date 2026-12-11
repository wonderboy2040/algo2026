// ============================================================
// server/bots/botState.js — Bot State Management v21.45.0
// ------------------------------------------------------------
// Shared utilities for loading, saving, and managing bot state files
// Used by the multi-bot coordination system
// ============================================================

import fs from 'fs';
import path from 'path';

/**
 * Load bot state from JSON file
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @returns {Object|null} Parsed state or null if not found
 */
export function loadBotState(stateDir, botId) {
  try {
    const statePath = getStatePath(stateDir, botId);
    if (!fs.existsSync(statePath)) return null;
    const content = fs.readFileSync(statePath, 'utf8');
    return JSON.parse(content);
  } catch (e) {
    console.warn(`[botState] Failed to load state for ${botId}:`, e?.message || e);
    return null;
  }
}

/**
 * Save bot state to JSON file
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {Object} state - State object to save
 */
export function saveBotState(stateDir, botId, state) {
  try {
    const statePath = getStatePath(stateDir, botId);
    const dir = path.dirname(statePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    console.error(`[botState] Failed to save state for ${botId}:`, e?.message || e);
  }
}

/**
 * Get the full path for a bot's state file
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @returns {string} Full path to state file
 */
export function getStatePath(stateDir, botId) {
  return path.join(stateDir, `${botId}.json`);
}

/**
 * Get the full path for a bot's events file
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @returns {string} Full path to events file
 */
export function getEventsPath(stateDir, botId) {
  return path.join(stateDir, `${botId}.events.jsonl`);
}

/**
 * Append an event to a bot's events log
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {Object} event - Event object to append
 */
export function appendEvent(stateDir, botId, event) {
  try {
    const eventsPath = getEventsPath(stateDir, botId);
    const eventsLine = JSON.stringify(event) + '\n';
    fs.appendFileSync(eventsPath, eventsLine, 'utf8');
  } catch (e) {
    console.error(`[botState] Failed to append event for ${botId}:`, e?.message || e);
  }
}

/**
 * Read a bot's events log
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {number} limit - Maximum number of events to read (0 = all)
 * @returns {Array} Array of event objects
 */
export function readEvents(stateDir, botId, limit = 0) {
  try {
    const eventsPath = getEventsPath(stateDir, botId);
    if (!fs.existsSync(eventsPath)) return [];
    const content = fs.readFileSync(eventsPath, 'utf8');
    const events = content
      .trim()
      .split('\n')
      .filter(line => line.trim())
      .map(line => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
    return limit > 0 ? events.slice(-limit) : events;
  } catch (e) {
    console.warn(`[botState] Failed to read events for ${botId}:`, e?.message || e);
    return [];
  }
}

/**
 * Update a bot's state with new fields (merge)
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {Object} updates - Fields to update
 */
export function updateBotState(stateDir, botId, updates) {
  const currentState = loadBotState(stateDir, botId) || {};
  const newState = { ...currentState, ...updates, updatedAt: new Date().toISOString() };
  saveBotState(stateDir, botId, newState);
  return newState;
}

/**
 * Initialize a new bot state
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {string} bot - Bot type/strategy name
 * @returns {Object} Initial state
 */
export function initBotState(stateDir, botId, bot) {
  const initialState = {
    bot: bot || botId,
    status: 'active',
    attempts: {},
    config: {},
    updated: Date.now(),
    updatedAt: new Date().toISOString(),
  };
  saveBotState(stateDir, botId, initialState);
  return initialState;
}

/**
 * Record a trade attempt
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {string} pair - Trading pair (e.g., "BTC|20774")
 * @param {number} timestamp - Attempt timestamp
 */
export function recordAttempt(stateDir, botId, pair, timestamp) {
  const state = loadBotState(stateDir, botId) || { attempts: {} };
  state.attempts = state.attempts || {};
  state.attempts[pair] = timestamp;
  state.updatedAt = new Date().toISOString();
  saveBotState(stateDir, botId, state);
}

/**
 * Clear old attempts (older than specified minutes)
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {number} maxAgeMinutes - Maximum age in minutes
 */
export function clearOldAttempts(stateDir, botId, maxAgeMinutes = 1440) {
  const state = loadBotState(stateDir, botId);
  if (!state?.attempts) return;
  
  const cutoff = Date.now() - (maxAgeMinutes * 60 * 1000);
  const newAttempts = {};
  
  for (const [pair, ts] of Object.entries(state.attempts)) {
    if (ts > cutoff) {
      newAttempts[pair] = ts;
    }
  }
  
  state.attempts = newAttempts;
  saveBotState(stateDir, botId, state);
}

export function killSwitchActive(stateDir, botId) {
  try {
    const state = loadBotState(stateDir, botId) || {};
    return state.killSwitch === true;
  } catch {
    return false;
  }
}

/**
 * Check if global pause is active
 * @param {string} stateDir - Base state directory
 * @returns {boolean} True if global pause is active
 */
export function globalPauseActive(stateDir) {
  try {
    const state = loadBotState(stateDir, 'global_pause') || {};
    return state.globalPause === true;
  } catch {
    return false;
  }
}

/**
 * Set kill switch state for a bot
 * @param {string} stateDir - Base state directory
 * @param {string} botId - Bot identifier
 * @param {boolean} state - True to activate kill switch
 * @param {string} [note] - Optional note
 */
export function setKillSwitch(stateDir, botId, state, note) {
  try {
    const statePath = path.join(stateDir, `${botId}.json`);
    let stateData = {};
    try {
      const content = fs.readFileSync(statePath, 'utf8');
      stateData = JSON.parse(content);
    } catch { /* start with clean state object when file missing or invalid */ }
    stateData.killSwitch = state;
    if (note) stateData.killSwitchNote = note;
    fs.writeFileSync(statePath, JSON.stringify(stateData, null, 2), 'utf8');
  } catch {
    // best-effort only
  }
}

export default {
  loadBotState,
  saveBotState,
  updateBotState,
  initBotState,
  recordAttempt,
  clearOldAttempts,
  readEvents,
  appendEvent,
  killSwitchActive,
  globalPauseActive,
  setKillSwitch
};