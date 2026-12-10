// ============================================================
// server/bots/multiRoutes.js — Multi-Bot Coordination Routes
// ------------------------------------------------------------
// API routes for the ultrafast multi-bot coordination system
// ============================================================

import { MultiBotCoordinator, createUltrafastCoordinator } from './coordinator.js';
import { loadBotState, appendEvent } from './botState.js';

// Singleton coordinator instance
let coordinator = null;

/**
 * Get or create the coordinator
 */
function getCoordinator() {
  if (!coordinator) {
    coordinator = createUltrafastCoordinator();
  }
  return coordinator;
}

/**
 * Create signal handler (used by GET and POST endpoints)
 */
async function handleSignals(req, res, botRunnerInstance, coord) {
  const { symbol } = req.params || {};
  const { desk = 'crypto' } = req.query || {};
  
  if (!symbol) {
    return res.status(400).json({ error: 'symbol required' });
  }
  
  try {
    const startTime = performance.now();
    
    const candleProvider = botRunnerInstance.candleProvider;
    const deskStr = desk === 'india' ? 'india' : 'crypto';
    
    let bars = null;
    try {
      bars = await candleProvider(symbol, deskStr);
    } catch (e) {
      console.error(`[multi-bots] Failed to fetch bars for ${symbol}, ${desk}:`, e?.message || e);
    }
    
    if (!bars || bars.length < 100) {
      return res.json({
        symbol,
        signals: [],
        combined: { action: 'wait', reason: 'insufficient_data', latencyMs: performance.now() - startTime }
      });
    }
    
    // Get strategy IDs from custom strategies if available, otherwise all strategies
    const strategyIds = Object.keys(botRunnerInstance._customStrategies || {});
    const botEnableList = botRunnerInstance.env?.BOTS_ENABLED?.split(',') || [];
    
    const promises = strategyIds.map(async (botId) => {
      if (botEnableList.length > 0 && !botEnableList.includes(botId)) return null;
      
      const strategy = botRunnerInstance.strategyFor(botId);
      if (!strategy) return null;
      
      const signalStart = performance.now();
      
      try {
        const rows = strategy.prepare([...bars]);
        const lastIdx = rows.length - 1;
        const candidate = strategy.detect(rows, lastIdx, { symbol });
        
        return {
          botId,
          candidate,
          latencyMs: performance.now() - signalStart
        };
      } catch (e) {
        return { botId, error: e.message, latencyMs: performance.now() - signalStart };
      }
    });
    
    const signalResults = await Promise.allSettled(promises);
    const validResults = signalResults
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value);
    
    const combined = await coord.combineSignals(symbol, validResults);
    
    appendEvent(botRunnerInstance.stateDir, 'multi_bot_coordinator', {
      kind: 'multi_signal_generated',
      symbol: symbol,
      action: combined.action,
      confidence: combined.confidence,
      latencyMs: combined.latencyMs,
      timestamp: new Date().toISOString()
    });
    
    res.json({
      symbol,
      signals: validResults,
      combined,
      generatedAt: new Date().toISOString()
    });
    
  } catch (e) {
    console.error('Multi-bot signal error:', e);
    res.status(500).json({ 
      error: e.message, 
      symbol,
      combined: { action: 'wait', reason: 'error' }
    });
  }
}

/**
 * Register routes on an Express app
 */
export function registerMultiBotRoutes(app, botRunnerInstance, STRATEGIES = null) {
  const coord = getCoordinator();
  
  // Use provided STRATEGIES or fall back to reading from botRunnerInstance
  const strategies = STRATEGIES || {};
  
  // Get multi-bot status
  app.get('/api/bots/multi/status', (req, res) => {
    const state = loadBotState(botRunnerInstance.stateDir, 'multi_bot_coordinator') || {};
    res.json({
      status: 'active',
      coordinator: {
        strategy: 'ultrafast_consensus',
        config: coord.config,
        stats: coord.getStats()
      },
      bots: state.botStatus || {},
      enabled: true
    });
  });
  
  // Get signals from all bots for a symbol
  app.get('/api/bots/multi/signals/:symbol', async (req, res) => {
    req.params = req.params || {};
    req.query = req.query || {};
    await handleSignals(req, res, botRunnerInstance, coord);
  });
  
  // Get consensus dashboard
  app.get('/api/bots/multi/dashboard', async (req, res) => {
    const state = loadBotState(botRunnerInstance.stateDir, 'multi_bot_coordinator') || {};
    res.json({
      coordinator: {
        config: coord.config,
        stats: coord.getStats()
      },
      botStatus: state.botStatus || {},
      recentDecisions: state.recentDecisions || []
    });
  });
  
  // Force consensus check (manual trigger)
  app.post('/api/bots/multi/consensus', async (req, res) => {
    const { symbol, desk = 'crypto' } = req.body || {};
    
    if (!symbol) {
      return res.status(400).json({ error: 'symbol required' });
    }
    
    req.params = { symbol };
    req.query = { desk };
    
    await handleSignals(req, res, botRunnerInstance, coord);
  });
}

export default registerMultiBotRoutes;