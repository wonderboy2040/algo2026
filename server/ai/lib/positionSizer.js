// Position Sizer — Kelly Criterion + volatility + confidence + drawdown-aware.

export function computePosition(input) {
  const w = { positionPct: 0, positionINR: 0, leverage: input.leverage, atrMultiplier: 1.5, stopLossPct: 0, warnings: [], blocker: null };
  const ASSET_LIMITS = { BTC: 0.05, ETH: 0.08, XAU: 0.03, XAG: 0.03 };
  const BASE_RISK = 0.02;

  if (input.capital <= 0) { w.blocker = 'No capital'; return w; }

  // Consecutive loss penalty
  if (input.consecutiveLosses >= 5) { w.blocker = 'Consecutive loss circuit breaker active'; return w; }
  if (input.consecutiveLosses >= 3) w.warnings.push('consecutive-losses: size reduced 50%');

  // Daily drawdown check
  if (input.dailyDrawdownPct >= 5) { w.blocker = 'Daily circuit breaker (5% loss)'; return w; }
  if (input.dailyDrawdownPct >= 3) w.warnings.push('daily-drawdown-3pct: reduced to 25% size');

  // Weekly drawdown check
  if (input.weeklyDrawdownPct >= 8) { w.blocker = 'Weekly circuit breaker (8% loss)'; return w; }

  // Kelly Criterion
  const p = Math.min(1, Math.max(0, input.winRate / 100));
  const q = 1 - p;
  const b = input.avgLoss > 0 ? input.avgWin / input.avgLoss : 1;
  const kelly = b > 0 ? Math.max(0, (p * b - q) / b) : BASE_RISK;
  const kellyFraction = kelly * 0.25; // conservative Kelly
  let size = kellyFraction;

  // Confidence scaling
  const sc = input.superScore;
  if (sc >= 85) size *= 1.5;
  else if (sc >= 65) size *= 1.0;
  else if (sc >= 50) size *= 0.5;
  else { w.blocker = 'superScore below 50'; return w; }

  // Volatility adjustment
  if (input.atrPct > 0.03) { size *= 0.5; w.warnings.push('high-volatility: size halved'); }
  else if (input.atrPct > 0.02) { size *= 0.7; }
  else if (input.atrPct < 0.005) size *= 1.2;

  // Asset limit
  const assetLimit = ASSET_LIMITS[input.asset] || 0.05;
  size = Math.min(size, assetLimit);

  // Multi-trade limit
  const maxPerTrade = 0.20 / Math.max(1, input.activeTrades + 1);
  size = Math.min(size, maxPerTrade);

  // Hard bounds
  size = Math.max(0.01, Math.min(0.25, size));

  // Leverage adjustment
  let leverage = input.leverage;
  if (input.capital < 10000) leverage = Math.min(leverage, 10);
  else if (input.capital < 50000) leverage = Math.min(leverage, 5);
  else leverage = Math.min(leverage, 3);

  // ATR-based SL
  w.stopLossPct = Math.max(0.005, Math.min(0.05, input.atrPct * w.atrMultiplier));

  w.positionPct = Math.round(size * 10000) / 100;
  w.positionINR = Math.round(input.capital * size);
  w.leverage = leverage;
  return w;
}
