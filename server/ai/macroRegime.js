// Macro Regime Detector — classifies market as BULL/BEAR/SIDEWAYS/VOLATILE.

export function detectRegime(candles, prevRegime) {
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const last = closes[closes.length - 1];

  const e9 = ema(closes, 9);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);
  const priceAboveE200 = e200 != null && last > e200;
  const bullStack = e9 != null && e20 != null && e50 != null && e9 > e20 && e20 > e50;
  const bearStack = e9 != null && e20 != null && e50 != null && e9 < e20 && e20 < e50;

  const adxVal = computeADX(highs, lows, closes, 14);
  const strongTrend = adxVal > 25;
  const weakTrend = adxVal < 20;

  const atrVals = computeATR(highs, lows, closes, 14);
  const atr = atrVals[atrVals.length - 1] || 0;
  const atrPct = atr / last;
  const highVol = atrPct > 0.03;

  const mom20 = closes.length >= 21 ? (last - closes[closes.length - 21]) / closes[closes.length - 21] : 0;
  const positiveMom = mom20 > 0.02;
  const negativeMom = mom20 < -0.02;

  let flips = 0;
  for (let i = Math.max(50, closes.length - 20); i < closes.length - 1; i++) {
    const e9p = ema(closes.slice(0, i + 1), 9);
    const e20p = ema(closes.slice(0, i + 1), 20);
    const e50p = ema(closes.slice(0, i + 1), 50);
    if (e9p && e20p && e50p) {
      const prevBull = e9p[i - 1] > e20p[i - 1] && e20p[i - 1] > e50p[i - 1];
      const prevBear = e9p[i - 1] < e20p[i - 1] && e20p[i - 1] < e50p[i - 1];
      const currBull = e9p[i] > e20p[i] && e20p[i] > e50p[i];
      const currBear = e9p[i] < e20p[i] && e20p[i] < e50p[i];
      if ((prevBull && currBear) || (prevBear && currBull)) flips++;
    }
  }
  const choppy = flips >= 3;

  let bullScore = 0, bearScore = 0, sideScore = 0, volScore = 0;
  if (priceAboveE200) bullScore += 2; else bearScore += 2;
  if (bullStack) bullScore += 3;
  if (bearStack) bearScore += 3;
  if (positiveMom) bullScore += 2;
  if (negativeMom) bearScore += 2;
  if (strongTrend && bullStack) bullScore += 1;
  if (strongTrend && bearStack) bearScore += 1;
  if (weakTrend) sideScore += 2;
  if (weakTrend && atrPct < 0.01) sideScore += 2;
  if (highVol) volScore += 3;
  if (choppy) volScore += 2;

  let regime, confidence;
  const total = bullScore + bearScore + sideScore + volScore;

  if (total === 0) { regime = 'SIDEWAYS'; confidence = 30; }
  else if (volScore >= 3 && (bullScore > 0 || bearScore > 0)) { regime = 'VOLATILE'; confidence = Math.min(95, 50 + volScore * 10); }
  else if (bullScore >= 4 && bullScore > bearScore + 1) { regime = 'BULL'; confidence = Math.min(95, 40 + bullScore * 8); }
  else if (bearScore >= 4 && bearScore > bullScore + 1) { regime = 'BEAR'; confidence = Math.min(95, 40 + bearScore * 8); }
  else if (sideScore >= 3) { regime = 'SIDEWAYS'; confidence = Math.min(90, 30 + sideScore * 10); }
  else if (bullScore > bearScore) { regime = 'BULL'; confidence = 35 + bullScore * 5; }
  else if (bearScore > bullScore) { regime = 'BEAR'; confidence = 35 + bearScore * 5; }
  else { regime = 'SIDEWAYS'; confidence = 30; }

  confidence = Math.min(95, Math.max(20, confidence));

  const warnings = [];
  if (choppy) warnings.push('choppy-regime: frequent EMA stack flips');
  if (highVol) warnings.push('high-volatility: reduce position sizes');
  if (confidence < 40) warnings.push('low-confidence: regime unclear');
  if (prevRegime && prevRegime.regime !== regime) warnings.push(`regime-transition: ${prevRegime.regime} -> ${regime}`);

  return {
    regime,
    confidence,
    prevRegime: prevRegime ? prevRegime.regime : null,
    regimeAge: prevRegime && prevRegime.regime === regime ? prevRegime.regimeAge + 1 : 1,
    strategyWeights: strategyWeightsFor(regime),
    warnings,
  };
}

function strategyWeightsFor(regime) {
  if (regime === 'BULL') return { 'ema-crossover': 1.5, 'macd-hist': 1.5, 'ichimoku-trend': 1.5, 'adx-trend': 1.3, 'supertrend-flip': 1.3, 'rsi-meanrev': 0.7, 'bollinger-squeeze': 0.8, 'williams-r': 0.7, 'cci-extreme': 0.7 };
  if (regime === 'BEAR') return { 'rsi-meanrev': 1.5, 'bollinger-squeeze': 1.5, 'williams-r': 1.3, 'cci-extreme': 1.3, 'zscore-revert': 1.3, 'ema-crossover': 0.7, 'macd-hist': 0.7, 'atr-breakout': 0.8 };
  if (regime === 'VOLATILE') return { 'atr-breakout': 1.3, 'volume-spike': 1.3, 'bollinger-squeeze': 1.2 };
  return { 'williams-r': 2.0, 'cci-extreme': 2.0, 'zscore-revert': 1.8, 'bollinger-squeeze': 1.5, 'rsi-meanrev': 1.5 };
}

function ema(data, period) {
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) continue;
    prev = i === period - 1 ? mean(data, i - period + 1, i + 1) : data[i] * k + prev * (1 - k);
    if (i === data.length - 1) return prev;
  }
  return null;
}

function mean(data, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s += data[i];
  return s / (to - from);
}

function computeATR(highs, lows, closes, period) {
  const trues = [];
  for (let i = 0; i < highs.length; i++) {
    if (i === 0) { trues.push(highs[i] - lows[i]); continue; }
    trues.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  const out = [];
  let atrVal = 0;
  for (let i = 0; i < trues.length; i++) {
    atrVal = i < period - 1 ? 0 : i === period - 1 ? mean(trues, i - period + 1, i + 1) : (atrVal * (period - 1) + trues[i]) / period;
    out.push(atrVal);
  }
  return out;
}

function computeADX(highs, lows, closes, period) {
  if (closes.length < period + 1) return 0;
  let sumDMP = 0, sumDMM = 0, sumTR = 0;
  for (let i = 1; i <= period; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    sumDMP += upMove > downMove && upMove > 0 ? upMove : 0;
    sumDMM += downMove > upMove && downMove > 0 ? downMove : 0;
    sumTR += tr;
  }
  return sumTR > 0 ? 100 * Math.abs(sumDMP - sumDMM) / (sumDMP + sumDMM) : 0;
}
