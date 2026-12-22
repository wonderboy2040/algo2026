// ============================================================
// src/utils/superSizingPreview.ts — Client Preview for
// SuperSizingAgent (mirrors server/ai/superSizingAgent.js math)
// ============================================================
import type { MtfDualRow } from '../components/aitrading/useAITrading';

export interface SuperSizingPreview {
  walletDeployPct: number;
  marginINR: number;
  riskPct: number;
  riskINR: number;
  rrT1: number;
  rrT2: number;
  leverage: number;
  liqBufferMult: number;
  buyingPowerINR: number;
  volClass: string;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function normSym(symbol?: string | null): string {
  return String(symbol || '')
    .toUpperCase()
    .trim()
    .replace(/^B-/, '')
    .replace(/(USDT|USDC|USD|INR)$/i, '');
}

function assetCapFor(sym: string, walletINR: number): number {
  if (sym === 'BTC' || sym === 'ETH') return 20;
  if (sym === 'XAU') return 50;
  if (sym === 'XAG') return 25;
  return walletINR < 10_000 ? 10 : 5;
}

export function computeSuperSizingPreview(
  row: MtfDualRow,
  opts: {
    totalWalletINR: number;
    availableWalletINR?: number;
    userMaxDeployPct: number;
    maxRiskPerTradePct?: number;
  },
): SuperSizingPreview {
  const totalWalletINR = Math.max(0, Number(opts.totalWalletINR) || 10_000);
  const availableWalletINR = opts.availableWalletINR != null
    ? Math.max(0, Number(opts.availableWalletINR))
    : totalWalletINR;
  const maxDeploy = clamp(Number(opts.userMaxDeployPct) || 100, 5, 100);
  const riskCeiling = clamp(Number(opts.maxRiskPerTradePct) || 2.0, 0.25, 2.0);
  const sym = normSym(row.symbol);
  const score = Number(row.superScore ?? 75);
  const tier = String(row.tier || '').toUpperCase();
  const volClass = String(row.context?.volClass || 'NORMAL').toUpperCase();
  const w8 = Number(row.worldIndicators?.aligned8Count ?? row.worldIndicators?.alignedCount ?? 0) || 0;
  const lq = row.luxQuant || row.trendFollow?.luxQuant;
  const timingAction = String(row.trendFollow?.entryTiming?.action || '').toUpperCase();

  let conv = tier === 'ELITE' || score >= 85
    ? 0.90
    : tier === 'STRONG' || score >= 80
      ? 0.74
      : score >= 75
        ? 0.56
        : 0.36;

  if (w8 >= 7) conv += 0.06;
  else if (w8 >= 6) conv += 0.03;
  if (lq?.structure?.mtfAligned && (lq?.channel?.r2Trend ?? 0) >= 0.35) conv += 0.05;
  if (lq?.edge?.verdict === 'POSITIVE_EDGE') conv += 0.05;
  else if (lq?.edge?.verdict === 'NEGATIVE_EDGE') conv -= 0.14;
  if (timingAction === 'PULLBACK_READY') conv += 0.05;
  else if (timingAction === 'BREAKOUT_READY' || row.trendFollow?.isSqueezeBreakout) conv += 0.04;
  else if (timingAction === 'LATE_EXHAUSTED') conv -= 0.16;

  if (volClass === 'EXTREME') conv *= 0.65;
  else if (volClass === 'HIGH') conv *= 0.82;
  else if (volClass === 'LOW') conv *= 1.04;

  conv = clamp(conv, 0.22, 1.0);

  const floorDeploy = Math.min(maxDeploy, 15);
  const walletDeployPct = clamp(Math.round(maxDeploy * conv), floorDeploy, maxDeploy);
  const marginINR = Math.round(Math.min(availableWalletINR, totalWalletINR * (walletDeployPct / 100)));

  const riskPct = +clamp(0.40 + (riskCeiling - 0.40) * conv, 0.35, riskCeiling).toFixed(2);
  const riskINR = Math.round(Math.min(availableWalletINR, totalWalletINR * (riskPct / 100)));

  const entry = Number(row.plan?.entry ?? row.ltp ?? 0);
  const sl = Number(row.plan?.stopLoss ?? 0);
  const t1 = Number(row.plan?.t1 ?? 0);
  const t2 = Number(row.plan?.t2 ?? 0);
  const riskDist = entry > 0 && sl > 0 ? Math.abs(entry - sl) : (entry * 0.012);
  const slDistPct = entry > 0 && riskDist > 0 ? (riskDist / entry) * 100 : 1.2;

  const hardCap = assetCapFor(sym, totalWalletINR);
  const safeLiq = Math.max(1, Math.floor(100 / Math.max(0.55, slDistPct * 2.2 + 0.25)));
  const convLev = Math.max(1, Math.round(hardCap * (0.45 + 0.55 * conv)));
  const leverage = clamp(Math.min(hardCap, safeLiq, convLev), 1, hardCap);
  const liqBufferMult = slDistPct > 0 ? +((100 / leverage) / slDistPct).toFixed(2) : 99;
  const buyingPowerINR = Math.round(marginINR * leverage);

  const regime = String(row.trendFollow?.regimeLabel || '').toUpperCase();
  const isStrongTrend = regime.includes('STRONG TRENDING') || regime.includes('SQUEEZE') || tier === 'ELITE';
  const r1Default = volClass === 'EXTREME' ? 1.25 : isStrongTrend ? 1.50 : 1.35;
  const r2Default = volClass === 'EXTREME' ? 1.90 : isStrongTrend ? 2.55 : 2.15;
  const sideStr = String(row.side || '').toUpperCase();
  const isLong = sideStr === 'LONG' || (!sideStr && Number(row.dir) > 0);
  const validT1 = t1 > 0 && (isLong ? t1 > entry : t1 < entry);
  const validT2 = t2 > 0 && (isLong ? t2 > entry : t2 < entry);
  const rawR1 = entry > 0 && riskDist > 0 && validT1 ? Math.abs(t1 - entry) / riskDist : 0;
  const rawR2 = entry > 0 && riskDist > 0 && validT2 ? Math.abs(t2 - entry) / riskDist : 0;
  const rrT1 = rawR1 > 0 ? +rawR1.toFixed(2) : r1Default;
  const rrT2 = rawR2 > rrT1 ? +rawR2.toFixed(2) : +Math.max(rrT1 + 0.5, r2Default).toFixed(2);

  return {
    walletDeployPct,
    marginINR,
    riskPct,
    riskINR,
    rrT1,
    rrT2,
    leverage,
    liqBufferMult,
    buyingPowerINR,
    volClass,
  };
}
