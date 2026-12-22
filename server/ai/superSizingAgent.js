// ============================================================
// server/ai/superSizingAgent.js — SUPERINTELLIGENCE SIZING,
// RISK, REWARD & LEVERAGE AGENT (CoinDCX Auto Live & Paper)
// ------------------------------------------------------------
// Single-responsibility intelligence module: given a Signal
// Board candidate + live or virtual paper wallet state +
// operator caps, it autonomously computes:
//   1. Wallet Deploy % & Margin INR (strictly <= user cap & free wallet)
//   2. Per-Trade Risk % & Max Risk INR (scaled by signal & streak)
//   3. Adaptive Reward Targets (T1 / T2) & Risk:Reward ratio
//   4. Liquidation-Safe Leverage (asset cap ∩ 2.2x-SL cushion ∩ user cap)
//
// Zero network I/O, deterministic, pure functions — unit-tested
// directly and shared identically across Paper, Live, and UI preview.
// ============================================================

export const SUPER_SIZING_DEFAULTS = Object.freeze({
  enabled: true,
  minDeployPctFloor: 15,
  minRiskPctFloor: 0.40,
  maxRiskPctCeiling: 2.00,
  minLiqSlBufferMult: 2.2,
});

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const nOr = (v, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
};

function normSym(symbol) {
  return String(symbol || '')
    .toUpperCase()
    .trim()
    .replace(/^B-/, '')
    .replace(/(USDT|USDC|USD|INR)$/i, '');
}

function decimalsFor(px, entry) {
  const ref = Number(entry) > 0 ? Number(entry) : Number(px);
  if (!(ref > 0)) return 4;
  if (ref >= 1000) return 2;
  if (ref >= 10) return 3;
  if (ref >= 1) return 4;
  if (ref >= 0.05) return 5;
  return 6;
}

function assetMaxLeverageFor(sym, totalWalletINR, cfg = {}) {
  const b = normSym(sym);
  if (b === 'BTC') return clamp(nOr(cfg?.symbolLeverage?.BTC, 20), 1, 50);
  if (b === 'ETH') return clamp(nOr(cfg?.symbolLeverage?.ETH, 20), 1, 50);
  if (b === 'XAU') return clamp(nOr(cfg?.metalsLeverage?.XAU, 50), 1, 125);
  if (b === 'XAG') return clamp(nOr(cfg?.metalsLeverage?.XAG, 25), 1, 75);
  const tierLev = totalWalletINR < 10000
    ? clamp(nOr(cfg?.belowTenKLeverage, 10), 1, 50)
    : clamp(nOr(cfg?.aboveTenKLeverage, 5), 1, 50);
  const userMax = Number(cfg?.maxLeverage) > 0 ? Number(cfg.maxLeverage) : 0;
  return userMax > 0 ? Math.min(tierLev, userMax) : tierLev;
}

function computeConviction(signal, { consecutiveLosses = 0 } = {}) {
  const score = nOr(signal?.superScore, 75);
  const tier = String(signal?.tier || '').toUpperCase();
  const volClass = String(signal?.context?.volClass || 'NORMAL').toUpperCase();
  const w8 = Number(signal?.worldAligned8Count ?? signal?.worldIndicators?.aligned8Count ?? 0) || 0;
  const lq = signal?.luxQuant || signal?.trendFollow?.luxQuant || null;
  const tf = signal?.trendFollow || null;
  const timingAction = String(signal?.entryTiming?.action || tf?.entryTiming?.action || '').toUpperCase();

  let conv = tier === 'ELITE' || score >= 85
    ? 0.90
    : tier === 'STRONG' || score >= 80
      ? 0.74
      : score >= 75
        ? 0.56
        : 0.36;

  const reasons = [];
  reasons.push(`${tier || 'SIGNAL'} ${Math.round(score)}`);

  if (w8 >= 7) {
    conv += 0.06;
    reasons.push(`${w8}/8 inst`);
  } else if (w8 >= 6) {
    conv += 0.03;
  }

  if (lq?.structure?.mtfAligned && (lq?.channel?.r2Trend ?? 0) >= 0.35) {
    conv += 0.05;
    reasons.push(`LuxAlgo R²=${lq.channel.r2Trend}`);
  }
  if (lq?.edge?.verdict === 'POSITIVE_EDGE') {
    conv += 0.05;
    reasons.push(`Edge ${lq.edge.winRatePct}%W`);
  } else if (lq?.edge?.verdict === 'NEGATIVE_EDGE') {
    conv -= 0.14;
    reasons.push('NegEdge throttle');
  }

  if (timingAction === 'PULLBACK_READY') {
    conv += 0.05;
    reasons.push('Dip-Reclaim');
  } else if (timingAction === 'BREAKOUT_READY' || tf?.isSqueezeBreakout) {
    conv += 0.04;
    reasons.push('Breakout');
  } else if (timingAction === 'LATE_EXHAUSTED') {
    conv -= 0.16;
    reasons.push('Late dampen');
  }

  if (volClass === 'EXTREME') {
    conv *= 0.65;
    reasons.push('Extreme-vol 0.65×');
  } else if (volClass === 'HIGH') {
    conv *= 0.82;
    reasons.push('High-vol 0.82×');
  } else if (volClass === 'LOW') {
    conv *= 1.04;
  }

  const lossN = Math.max(0, Math.floor(Number(consecutiveLosses) || 0));
  if (lossN >= 3) {
    conv *= 0.45;
    reasons.push(`Streak-${lossN} shield 0.45×`);
  } else if (lossN === 2) {
    conv *= 0.62;
    reasons.push('2-loss shield 0.62×');
  } else if (lossN === 1) {
    conv *= 0.80;
    reasons.push('1-loss shield 0.80×');
  }

  return {
    conviction01: +clamp(conv, 0.22, 1.0).toFixed(3),
    volClass,
    reasons,
  };
}

/**
 * Computes the complete autonomous allocation, risk, reward & leverage plan.
 */
export function computeSuperSizingPlan({
  signal = {},
  wallet = {},
  caps = {},
  cfg = {},
} = {}) {
  const mode = String(wallet?.mode || cfg?.executionMode || 'paper').toLowerCase() === 'live' ? 'live' : 'paper';
  const totalWalletINR = Math.max(0, nOr(wallet?.totalWalletINR, nOr(cfg?.walletAmountINR, 10000)));
  const availableWalletINR = Math.max(0, nOr(wallet?.availableWalletINR, totalWalletINR));
  const fxRate = clamp(nOr(wallet?.fxRate, nOr(cfg?.inrPerUsdt, 106)), 40, 150);
  const userMaxDeployPct = clamp(nOr(caps?.userMaxDeployPct, nOr(cfg?.walletDeployPct, 100)), 5, 100);
  const riskCeilingPct = clamp(nOr(caps?.maxRiskPerTradePct, nOr(cfg?.maxRiskPerTradePct, 2.0)), 0.25, SUPER_SIZING_DEFAULTS.maxRiskPctCeiling);

  const sym = normSym(signal?.symbol || '');
  const side = String(signal?.side || 'LONG').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
  const entry = nOr(signal?.entry ?? signal?.plan?.entry, 0);
  const rawSl = nOr(signal?.stopLoss ?? signal?.plan?.stopLoss, 0);
  const rawT1 = nOr(signal?.t1 ?? signal?.plan?.t1, 0);
  const rawT2 = nOr(signal?.t2 ?? signal?.plan?.t2, 0);

  const { conviction01, volClass, reasons } = computeConviction(signal, {
    consecutiveLosses: wallet?.consecutiveLosses ?? 0,
  });

  // 1. Wallet deploy % & Margin allocation (respecting user manual ceiling + free balance)
  const deployFloor = Math.min(userMaxDeployPct, SUPER_SIZING_DEFAULTS.minDeployPctFloor);
  const recommendedDeployPct = clamp(Math.round(userMaxDeployPct * conviction01), deployFloor, userMaxDeployPct);
  const targetMarginFromTotal = totalWalletINR * (recommendedDeployPct / 100);
  const cappedMarginByUserMax = totalWalletINR * (userMaxDeployPct / 100);
  const marginINR = +Math.min(availableWalletINR, targetMarginFromTotal, cappedMarginByUserMax).toFixed(2);
  const marginUSDT = +(marginINR / fxRate).toFixed(4);
  const effectiveDeployOfTotalPct = totalWalletINR > 0 ? +((marginINR / totalWalletINR) * 100).toFixed(1) : 0;

  // 2. Per-trade risk % & Max loss budget (INR)
  const lossN = Math.max(0, Math.floor(Number(wallet?.consecutiveLosses) || 0));
  const riskStreakMult = lossN >= 3 ? 0.50 : lossN === 2 ? 0.65 : lossN === 1 ? 0.80 : 1.0;
  const rawRiskPct = (SUPER_SIZING_DEFAULTS.minRiskPctFloor + (riskCeilingPct - SUPER_SIZING_DEFAULTS.minRiskPctFloor) * conviction01) * riskStreakMult;
  const riskPct = +clamp(rawRiskPct, 0.35, riskCeilingPct).toFixed(2);
  const riskINR = +Math.min(availableWalletINR, totalWalletINR * (riskPct / 100)).toFixed(2);

  // 3. Validate SL distance & build liquidation-safe leverage
  const riskDist = (entry > 0 && rawSl > 0) ? Math.abs(entry - rawSl) : (entry > 0 ? entry * 0.012 : 0);
  const slDistPct = entry > 0 && riskDist > 0 ? +((riskDist / entry) * 100).toFixed(3) : 1.2;
  const assetCapLev = assetMaxLeverageFor(sym, totalWalletINR, cfg);
  const userLevCap = Number(caps?.maxLeverageCap) > 0 ? Number(caps.maxLeverageCap) : 0;
  const hardLevCap = userLevCap > 0 && !['BTC', 'ETH', 'XAU', 'XAG'].includes(sym)
    ? Math.min(assetCapLev, userLevCap)
    : assetCapLev;

  const maxSafeLevByLiq = Math.max(1, Math.floor(100 / Math.max(0.55, slDistPct * SUPER_SIZING_DEFAULTS.minLiqSlBufferMult + 0.25)));
  const convScaledLev = Math.max(1, Math.round(hardLevCap * (0.45 + 0.55 * conviction01)));
  const leverage = clamp(Math.min(hardLevCap, maxSafeLevByLiq, convScaledLev), 1, hardLevCap);
  const liqBufferMult = slDistPct > 0 ? +((100 / leverage) / slDistPct).toFixed(2) : 99;

  // 4. Reconcile Notionals & Qty so neither margin nor risk budget is ever exceeded
  const marginBuyingPowerINR = +(marginINR * leverage).toFixed(2);
  const riskBoundedNotionalINR = slDistPct > 0 ? +(riskINR / (slDistPct / 100)).toFixed(2) : marginBuyingPowerINR;
  // Blend: stay within marginBuyingPowerINR, and cap overly wide stops to protect riskINR
  const targetNotionalINR = +Math.min(marginBuyingPowerINR, Math.max(riskBoundedNotionalINR, marginINR * 1.0)).toFixed(2);
  const targetNotionalUSDT = +(targetNotionalINR / fxRate).toFixed(4);
  const requiredMarginINR = +(targetNotionalINR / leverage).toFixed(2);
  const qty = entry > 0
    ? +(Math.floor(((targetNotionalUSDT) / entry) * 10000) / 10000)
    : 0;
  const actualRiskAtSlINR = +(targetNotionalINR * (slDistPct / 100)).toFixed(2);

  // 5. Reward Targets (T1 / T2) — planner owns price geometry.
  // Root-cause fix (CoinDCX/MTF audit): sizing must NOT overwrite a valid
  // planner T1/T2 with a wider house multiple. Planner PRIMARY_5M targets
  // ~1.05R; forcing 1.50R here suppressed TP1 hits even when the setup
  // delivered its full planned move. Only fill/fallback when missing or
  // on the wrong side of entry. The LuxAlgo magnet may still pull T1
  // closer (never wider) when a valid opposing level sits >=1.15R.
  const dp = decimalsFor(entry, entry);
  const regime = String(signal?.trendFollow?.regimeLabel || '').toUpperCase();
  const isStrongTrend = regime.includes('STRONG TRENDING') || regime.includes('SQUEEZE') || String(signal?.tier || '').toUpperCase() === 'ELITE';
  const r1Mult = volClass === 'EXTREME' ? 1.25 : isStrongTrend ? 1.50 : 1.35;
  const r2Mult = volClass === 'EXTREME' ? 1.90 : isStrongTrend ? 2.55 : 2.15;
  const isLong = side === 'LONG';
  // Polarity guard (v21.55.1): a stopLoss on the WRONG side of entry
  // (LONG stop above entry / SHORT stop below) must never pass through
  // verbatim — it would arm a stop that fires instantly in the wrong
  // direction and mask the inversion via |entry - rawSl| in risk math.
  // Rebuild from the side-correct fallback distance instead.
  const slOnCorrectSide = entry > 0 && rawSl > 0
    && (isLong ? rawSl < entry : rawSl > entry);
  const stopLoss = slOnCorrectSide
    ? +rawSl.toFixed(dp)
    : (entry > 0 ? +(isLong ? entry - riskDist : entry + riskDist).toFixed(dp) : 0);

  let target1 = rawT1;
  let target2 = rawT2;
  if (entry > 0 && riskDist > 0) {
    const validT1 = rawT1 > 0 && (isLong ? rawT1 > entry : rawT1 < entry);
    const validT2 = rawT2 > 0 && (isLong ? rawT2 > entry : rawT2 < entry);
    const rawR1 = validT1 ? Math.abs(rawT1 - entry) / riskDist : 0;
    const rawR2 = validT2 ? Math.abs(rawT2 - entry) / riskDist : 0;
    let finalR1 = rawR1 > 0 ? rawR1 : r1Mult;
    // LuxAlgo Opposing Order Block / Dealing-Range Liquidity Magnet: pull T1 slightly inside OB supply/demand ceiling if >= 1.15R
    const luxLs = signal?.luxQuant?.levelsSummary || signal?.luxQuant?.structure?.levelsSummary || signal?.luxSummary?.levelsSummary || null;
    const obMagnet = isLong ? Number(luxLs?.tp1MagnetBull) : Number(luxLs?.tp1MagnetBear);
    if (Number.isFinite(obMagnet) && ((isLong && obMagnet > entry) || (!isLong && obMagnet < entry))) {
      const magR = Math.abs(obMagnet - entry) / riskDist;
      if (magR >= 1.15 && magR < finalR1) {
        finalR1 = magR;
      }
    }
    const finalR2 = rawR2 > finalR1 ? rawR2 : Math.max(finalR1 + 0.5, r2Mult);
    target1 = +(isLong ? entry + riskDist * finalR1 : entry - riskDist * finalR1).toFixed(dp);
    target2 = +(isLong ? entry + riskDist * finalR2 : entry - riskDist * finalR2).toFixed(dp);
  }
  const rrT1 = entry > 0 && riskDist > 0 && target1 > 0 ? +(Math.abs(target1 - entry) / riskDist).toFixed(2) : r1Mult;
  const rrT2 = entry > 0 && riskDist > 0 && target2 > 0 ? +(Math.abs(target2 - entry) / riskDist).toFixed(2) : r2Mult;

  const canAllocate = marginINR >= 50 && availableWalletINR >= 50;
  const leverageReason = maxSafeLevByLiq < hardLevCap
    ? `Liq-cushion capped ${leverage}x (${liqBufferMult}× SL)`
    : `${sym || 'ASSET'} ${conviction01 >= 0.8 ? 'high-conv' : 'risk-scaled'} ${leverage}x (cap ${hardLevCap}x)`;

  return {
    agentName: 'SuperSizingAgent',
    enabled: cfg?.superSizingEnabled !== false,
    mode,
    symbol: sym,
    side,
    canAllocate,
    blockReason: !canAllocate ? 'Available wallet balance exhausted by open positions or < ₹50' : null,
    convictionPct: Math.round(conviction01 * 100),
    volClass,
    // Wallet allocation
    userMaxDeployPct,
    walletDeployPct: recommendedDeployPct,
    effectiveDeployOfTotalPct,
    totalWalletINR: +totalWalletINR.toFixed(2),
    availableWalletINR: +availableWalletINR.toFixed(2),
    marginINR,
    marginUSDT,
    requiredMarginINR,
    // Risk
    riskPct,
    riskINR,
    actualRiskAtSlINR,
    slDistPct,
    stopLoss,
    // Reward
    target1,
    target2,
    rrT1,
    rrT2,
    closeAtTp1Recommended: cfg?.closeAtTp1 !== false || volClass === 'HIGH' || volClass === 'EXTREME',
    // Leverage & Sizing
    leverage,
    assetCapLev,
    maxSafeLevByLiq,
    liqBufferMult,
    leverageReason,
    targetNotionalINR,
    targetNotionalUSDT,
    qty,
    fxRate,
    rationale: reasons,
    summary: `Alloc ${recommendedDeployPct}% (₹${Math.round(marginINR)}) · Risk ${riskPct}% (₹${Math.round(actualRiskAtSlINR || riskINR)}) · R:R 1:${rrT2} · ${leverage}x`,
  };
}
