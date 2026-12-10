// ============================================================
// server/bots/strategies/momentum.js — Ultrafast Momentum Strategy
// ------------------------------------------------------------
// MOMENTUM — ultrafast momentum-based signals for quick entries:
//   • Fast EMA (8) crossing above/below Slow EMA (21)
//   • Volume confirmation (above 20-period average)
//   • Strength filter (price momentum threshold)
//   • Optimized for ultrafast decisions (< 50ms)
// ============================================================
import { nn, prepareShared, finishShared } from '../core/features.js';
import { r4, missingFeatures, makeSnapshot } from './contract.js';

export const MOMENTUM_DEFAULTS = {
  desk: 'crypto',
  fastEma: 8,
  slowEma: 21,
  volumeLookback: 20,
  momentumThreshold: 1.5,
  minVolumeRatio: 1.2,
  atrPeriodBars: 1008, // 7 days for crypto
  lotSize: 1,
  maxHoldBars: 144, // 12 hours
};

const FEATURES_REQUIRED = ['fast_ema', 'slow_ema', 'vol_ratio', 'momentum', 'atr'];

export function createMomentumStrategy(overrides = {}) {
  const cfg = { ...MOMENTUM_DEFAULTS, ...overrides };
  
  return {
    id: 'momentum',
    desk: cfg.desk,
    instrumentType: cfg.desk === 'india' ? 'equity-intraday' : 'crypto',
    lotSize: cfg.lotSize,
    
    prepare(bars, _opts = {}) {
      const rows = prepareShared(bars, { 
        atrPeriod: cfg.atrPeriodBars, 
        emaFast: cfg.fastEma, 
        emaSlow: cfg.slowEma 
      });
      finishShared(rows, bars, { intervalMin: 5 });
      
      // Calculate volume ratios
      const volSum = bars.reduce((s, b) => s + (b.vol || 0), 0);
      const volAvg = volSum / bars.length || 1;
      
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        row.volRatio = (row.bar?.vol || 0) / volAvg;
      }
      
      return rows;
    },

    detect(rows, i, ctx = {}) {
      const row = rows[i];
      if (!row?.bar) return null;
      
      const fastEma = nn(row.emaFast);
      const slowEma = nn(row.emaSlow);
      const volRatio = nn(row.volRatio);
      const atr = nn(row.atr);
      
      if (fastEma == null || slowEma == null || atr == null || !(atr > 0)) {
        return null;
      }
      
      const prev = rows[i - 1];
      const prevFast = prev ? nn(prev.emaFast) : null;
      
      if (prevFast == null) return null;
      
      const bar = row.bar;
      const c = nn(bar.close);
      const h = nn(bar.high);
      const l = nn(bar.low);
      
      if (c == null || h == null || l == null) return null;
      
      // Fast EMA crossover detection
      const crossUp = prevFast <= prev?.emaSlow && fastEma > slowEma;
      const crossDown = prevFast >= prev?.emaSlow && fastEma < slowEma;
      
      if (!crossUp && !crossDown) return null;
      
      // Volume confirmation
      if (volRatio < cfg.minVolumeRatio) return null;
      
      // Momentum strength check
      const momentum = crossUp 
        ? (c - nn(row.priorL)) / atr 
        : (nn(row.priorH) - c) / atr;
      
      if (momentum < cfg.momentumThreshold) return null;
      
      const side = crossUp ? 'LONG' : 'SHORT';
      const stop = crossUp ? l : h;
      const target = crossUp ? c + 2.0 * (c - stop) : c - 2.0 * (stop - c);
      
      const features = {
        fast_ema: r4(fastEma),
        slow_ema: r4(slowEma),
        vol_ratio: r4(volRatio),
        momentum: r4(momentum),
        atr_pct: r4(atr / c * 100),
        trend_alignment: crossUp && fastEma > slowEma ? 1 : crossUp && fastEma < slowEma ? -1 : 0,
      };
      
      const miss = missingFeatures(features, FEATURES_REQUIRED);
      if (miss) { ctx.state?.droppedByNaN?.push?.({ i, miss }); return null; }
      
      return {
        symbol: ctx.symbol || '?',
        side,
        stop: r4(stop),
        target: r4(target),
        entry: r4(c),
        features,
        maxHoldBars: cfg.maxHoldBars,
        audit: { crossType: crossUp ? 'bullish' : 'bearish', momentum: r4(momentum) },
      };
    },

    snapshot(sym, ts, row, cand) {
      const f = cand?.features || {};
      const lines = [
        `Instrument: ${sym}, 5-minute bars. Momentum strategy.`,
        `Fast EMA ${f.fast_ema}, Slow EMA ${f.slow_ema}, Volume ${f.vol_ratio}x avg.`,
        `Momentum strength: ${f.momentum} ATR. Trend alignment: ${f.trend_alignment === 1 ? 'bullish' : f.trend_alignment === -1 ? 'bearish' : 'neutral'}.`,
        `Proposed trade: ${cand?.side} entry ~${cand?.entry}, stop ${cand?.stop}, target ${cand?.target} (2R).`,
      ];
      return makeSnapshot({ symbol: sym, ts, proposed: cand?.side === 'LONG' ? 'enter_long' : 'enter_short', features: f, contextLines: lines });
    },

    gates() {
      return [
        function momentumGate(row, ctx = {}) {
          const f = ctx.features || {};
          const mom = nn(f.momentum);
          if (mom == null) return 'momentum:insufficient_data';
          return mom >= cfg.momentumThreshold ? null : 'momentum:weak';
        },
        function volumeGate(row, ctx = {}) {
          const f = ctx.features || {};
          const vol = nn(f.vol_ratio);
          if (vol == null) return 'volume:insufficient_data';
          return vol >= cfg.minVolumeRatio ? null : 'volume:low';
        },
      ];
    },

    jevPrompt() {
      return {
        instructions: `A momentum strategy proposes this trade based on fast/slow EMA crossover with volume confirmation. Decide whether to take it.`,
        criteria: {
          enter_long: 'Take the long momentum breakout',
          enter_short: 'Take the short momentum breakdown',
          wait: 'Stand aside, momentum is weak or likely to fail',
        },
        extra: {
          momentumStrength: {
            type: 'score',
            instructions: 'How confident is the momentum signal?',
            criteria: ['very weak', 'weak', 'moderate', 'strong', 'very strong'],
          },
        },
      };
    },
  };
}

export default createMomentumStrategy();