// Signal Patterns — industry-standard entry patterns injected into the
// 25-strategy consensus engine. Each returns { dir, confidence, detail }.
// Pure, oldest-first, null-safe.

export function emaCross(closes) {
  if (closes.length < 30) return null;
  const e9 = emaVal(closes, 9);
  const e20 = emaVal(closes, 20);
  const prevE9 = emaVal(closes.slice(0, -1), 9);
  const prevE20 = emaVal(closes.slice(0, -1), 20);
  if (!e9 || !e20 || !prevE9 || !prevE20) return null;
  if (prevE9 <= prevE20 && e9 > e20) return { dir: 1, confidence: 70, detail: 'EMA 9/20 bullish cross' };
  if (prevE9 >= prevE20 && e9 < e20) return { dir: -1, confidence: 70, detail: 'EMA 9/20 bearish cross' };
  return null;
}

export function rsiDivergence(closes, highs, lows) {
  if (closes.length < 30) return null;
  const rsiVals = rsiArr(closes, 14);
  if (rsiVals.length < 5) return null;
  const last = rsiVals[rsiVals.length - 1];
  const prev = rsiVals[rsiVals.length - 5];
  const lastPrice = closes[closes.length - 1];
  const prevPrice = closes[closes.length - 5];
  if (last > 60 && prev > 60 && lastPrice < prevPrice && last > prev)
    return { dir: -1, confidence: 65, detail: 'RSI bearish divergence (overbought)' };
  if (last < 40 && prev < 40 && lastPrice > prevPrice && last < prev)
    return { dir: 1, confidence: 65, detail: 'RSI bullish divergence (oversold)' };
  return null;
}

export function bollingerSqueeze(closes, highs, lows) {
  if (closes.length < 25) return null;
  const { upper, middle, lower } = bollinger(closes, 20, 2);
  if (!upper || !middle || !lower) return null;
  const width = (upper - lower) / middle;
  const avgWidth = avg(closes.slice(-30).map((_, i) => {
    if (i < 20) return width;
    const { upper: u, lower: l, middle: m } = bollinger(closes.slice(0, closes.length - 30 + i + 1), 20, 2);
    return u && l && m ? (u - l) / m : width;
  }).filter(v => v != null));
  if (!avgWidth || avgWidth === 0) return null;
  if (width < avgWidth * 0.6 && closes[closes.length - 1] > middle)
    return { dir: 1, confidence: 60, detail: 'Bollinger squeeze release (upward)' };
  if (width < avgWidth * 0.6 && closes[closes.length - 1] < middle)
    return { dir: -1, confidence: 60, detail: 'Bollinger squeeze release (downward)' };
  return null;
}

export function volumeSpikeBreakout(candles) {
  if (candles.length < 25) return null;
  const vols = candles.map(c => c.volume);
  const avgVol = avg(vols.slice(-20));
  if (!avgVol || avgVol === 0) return null;
  const lastVol = vols[vols.length - 1];
  const prevClose = candles[candles.length - 2].close;
  const lastClose = candles[candles.length - 1].close;
  if (lastVol > avgVol * 2 && lastClose > prevClose)
    return { dir: 1, confidence: 65, detail: 'Volume spike breakout (bullish)' };
  if (lastVol > avgVol * 2 && lastClose < prevClose)
    return { dir: -1, confidence: 65, detail: 'Volume spike breakdown (bearish)' };
  return null;
}

export function atrBreakout(candles) {
  if (candles.length < 25) return null;
  const atrVals = atrArr(candles, 14);
  const lastAtr = atrVals[atrVals.length - 1];
  const avgAtr = avg(atrVals.slice(-10).filter(v => v != null));
  if (!lastAtr || !avgAtr || avgAtr === 0) return null;
  const lastClose = candles[candles.length - 1].close;
  const prevClose = candles[candles.length - 2].close;
  if (lastAtr > avgAtr * 1.5 && lastClose > prevClose)
    return { dir: 1, confidence: 60, detail: 'ATR expansion breakout' };
  if (lastAtr > avgAtr * 1.5 && lastClose < prevClose)
    return { dir: -1, confidence: 60, detail: 'ATR expansion breakdown' };
  return null;
}

export function vwapBands(candles) {
  if (candles.length < 20) return null;
  const closes = candles.map(c => c.close);
  const vwap = avg(closes.slice(-20));
  if (!vwap) return null;
  const lastClose = closes[closes.length - 1];
  const stdDev = Math.sqrt(closes.slice(-20).reduce((s, c) => s + (c - vwap) ** 2, 0) / 20);
  if (lastClose > vwap + stdDev) return { dir: 1, confidence: 55, detail: 'Price above VWAP +1σ' };
  if (lastClose < vwap - stdDev) return { dir: -1, confidence: 55, detail: 'Price below VWAP -1σ' };
  return null;
}

export function williamsR(candles) {
  if (candles.length < 15) return null;
  const window = candles.slice(-14);
  const highs = window.map(c => c.high);
  const lows = window.map(c => c.low);
  const highest = Math.max(...highs);
  const lowest = Math.min(...lows);
  const lastClose = candles[candles.length - 1].close;
  if (highest === lowest) return null;
  const wr = -100 * (highest - lastClose) / (highest - lowest);
  if (wr < -80) return { dir: 1, confidence: 60, detail: 'Williams %R oversold' };
  if (wr > -20) return { dir: -1, confidence: 60, detail: 'Williams %R overbought' };
  return null;
}

// ---- helpers ----
function emaVal(data, period) {
  if (data.length < period) return null;
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    prev = i < period - 1 ? data[i] : i === period - 1 ? meanVal(data, i - period + 1, i + 1) : data[i] * k + prev * (1 - k);
    if (i === data.length - 1) return prev;
  }
  return null;
}

function rsiArr(data, period) {
  const out = [];
  let avgGain = 0, avgLoss = 0;
  for (let i = 0; i < data.length; i++) {
    if (i < period) { out.push(null); continue; }
    if (i === period) {
      let g = 0, l = 0;
      for (let j = i - period + 1; j <= i; j++) { const d = data[j] - data[j - 1]; g += d > 0 ? d : 0; l += d < 0 ? -d : 0; }
      avgGain = g / period; avgLoss = l / period;
    } else {
      const d = data[i] - data[i - 1];
      avgGain = (avgGain * (period - 1) + Math.max(0, d)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.max(0, -d)) / period;
    }
    const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    out.push(100 - 100 / (1 + rs));
  }
  return out;
}

function bollinger(data, period, mult) {
  if (data.length < period) return {};
  const slice = data.slice(-period);
  const m = meanVal(slice, 0, period);
  const std = Math.sqrt(slice.reduce((s, v) => s + (v - m) ** 2, 0) / period);
  return { upper: m + mult * std, middle: m, lower: m - mult * std };
}

function atrArr(candles, period) {
  const trues = [];
  for (let i = 0; i < candles.length; i++) {
    if (i === 0) { trues.push(candles[i].high - candles[i].low); continue; }
    trues.push(Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - candles[i - 1].close), Math.abs(candles[i].low - candles[i - 1].close)));
  }
  const out = [];
  let val = 0;
  for (let i = 0; i < trues.length; i++) {
    if (i < period - 1) { out.push(null); continue; }
    val = i === period - 1 ? meanVal(trues, i - period + 1, i + 1) : (val * (period - 1) + trues[i]) / period;
    out.push(val);
  }
  return out;
}

function avg(arr) {
  const valid = arr.filter(v => v != null);
  return valid.length > 0 ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}

function meanVal(data, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s += data[i];
  return s / (to - from);
}
