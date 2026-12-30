// ============================================================
// src/components/tabs/NseFnoTab.tsx — v21.54 ANGEL ONE NSE F&O TAB
// ------------------------------------------------------------
// Upgraded Weekly Expiry (NIFTY Tue / NFO & SENSEX Thu / BFO)
// Institutional Trend-Following & Option Signals Desk:
//   • Real-Time Bullish / Bearish Indicator Matrix (SuperTrend
//     5m & 15m, ADX/+DI/-DI, EMA 9/21/50 Ribbon, VWAP/TWAP,
//     RSI & MACD Slope, ORB15, 5m/15m SMC BOS/CHoCH/Sweeps,
//     25-Strategy Ensemble, Chain OI/PCR/GEX)
//   • Live Angel One WebSocket 2.0 100ms Tick Stream
//   • Strong Trade Board with multi-gate verification + 1-click
//     Auto Live (Angel One NFO/BFO) and Paper Trades execution
// ============================================================

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw, Zap, FlaskConical, ShieldCheck, AlertTriangle,
  TrendingUp, TrendingDown, Activity, ChevronDown, ChevronUp, Wifi, Gauge, Bell, BellOff,
} from 'lucide-react';
import { apiFetch, getProxyBase, getSessionToken } from '../../utils/api';
import {
  getFnoSoundEnabled,
  setFnoSoundEnabled,
  playStrongSignalChime,
  unlockAudioContext,
} from '../../utils/soundAlert';
import { CandleChart } from '../aitrading/CandleChart';
import { AngelOnePanel } from '../aitrading/AngelOnePanel';
import { PaperTradePanel } from '../intraday/PaperTradePanel';
import type { LiveQuote } from '../intraday/types';
import { LuxAlgoQuantPanel } from '../aitrading/LuxAlgoQuantPanel';
import type {
  AngelLiveTick,
  AngelOneStatus,
  NseFnoAutoConfig,
  NseFnoAutoStatus,
  NseFnoBoardCandidate,
  NseFnoBoardPayload,
  NseFnoIndexSummary,
  OptionsDesk,
} from '../aitrading/types';

function fmtInr(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const abs = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${n < 0 ? '-' : ''}₹${abs}`;
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return Number(v).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtAge(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  return `${Math.round(ms / 60_000)}m ago`;
}

function timeAgo(ts: number | null | undefined): string {
  if (!ts) return 'never';
  return fmtAge(Math.max(0, Date.now() - ts));
}

type LiveTickEntry = AngelLiveTick & { clientReceivedAt?: number };

function lookupContractTick(
  ticks: Record<string, LiveTickEntry>,
  c: { symbol?: string; underlying?: string; expiry?: string; strike?: number; type?: string; optType?: string; tradingSymbol?: string | null },
): LiveTickEntry | null {
  if (c.tradingSymbol) {
    const symUp = c.tradingSymbol.toUpperCase();
    const bySym = ticks[`OPT:${symUp}`] || ticks[symUp];
    if (bySym) return bySym;
  }
  const u = (c.underlying || c.symbol || '').toUpperCase();
  const ot = (c.optType || c.type || '').toUpperCase();
  const str = Math.round(Number(c.strike) || 0);
  if (u && c.expiry && str > 0 && ot) {
    const tup = `${u}|${c.expiry}|${str}|${ot}`;
    if (ticks[tup]) return ticks[tup];
  }
  if (u && str > 0 && (ot === 'CE' || ot === 'PE')) {
    let best: LiveTickEntry | null = null;
    for (const v of Object.values(ticks)) {
      if (!v || !(v.ltp > 0)) continue;
      if (String(v.underlying || '').toUpperCase() !== u) continue;
      if (String(v.optType || '').toUpperCase() !== ot) continue;
      if (Math.round(Number(v.strike) || 0) !== str) continue;
      if (c.expiry && v.expiry && v.expiry !== c.expiry) continue;
      const vAt = v.clientReceivedAt || Number(v.receivedAt) || 0;
      const bAt = best ? (best.clientReceivedAt || Number(best.receivedAt) || 0) : -1;
      if (!best || vAt > bAt) best = v;
    }
    if (best) return best;
  }
  return null;
}

function GatePill({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <span
      title={detail}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
        ok
          ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
          : 'bg-red-500/10 text-red-300 border-red-500/25'
      }`}
    >
      <span>{ok ? '✓' : '✕'}</span>
      <span>{label}</span>
    </span>
  );
}

const IndexStructureCard = memo(function IndexStructureCard({
  idx,
  liveSpotTick,
}: {
  idx: NseFnoIndexSummary;
  liveSpotTick: LiveTickEntry | null;
}) {
  const ml = idx.marketLab;
  const tf = ml?.trendFollow;
  const spot = liveSpotTick?.ltp && liveSpotTick.ltp > 0 ? liveSpotTick.ltp : idx.spot;
  const pct = liveSpotTick && Number.isFinite(liveSpotTick.change) && liveSpotTick.change !== 0
    ? liveSpotTick.change
    : idx.spotChangePct;
  const isUp = (pct ?? 0) >= 0;
  const isWsTick = !!(liveSpotTick && liveSpotTick.ltp > 0) || idx.spotSource === 'angel-ws';

  // Live spot delta evaluation against SuperTrend / VWAP / ORB15 between full board scans
  const st5Line = ml?.indicators?.superTrend5m?.line ?? null;
  const liveVsVwap = spot != null && ml?.vwap != null ? (spot >= ml.vwap ? 'BULL' : 'BEAR') : null;
  const liveVsSt5 = spot != null && st5Line != null ? (spot >= st5Line ? 'BULL' : 'BEAR') : null;
  const liveVsOrb = spot != null && ml?.orb15?.hi != null && ml?.orb15?.lo != null
    ? (spot > ml.orb15.hi ? 'BULL' : spot < ml.orb15.lo ? 'BEAR' : 'INSIDE')
    : null;

  const chainBadgeCls = idx.liveChain && idx.chainFresh
    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
    : idx.liveChain
      ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
      : 'bg-slate-700/40 text-amber-300 border-amber-500/25';

  const tfDir = tf?.dir ?? ml?.dir ?? 0;
  const verdictCls = tfDir > 0
    ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50'
    : tfDir < 0
      ? 'bg-red-500/20 text-red-200 border-red-400/50'
      : 'bg-amber-500/15 text-amber-200 border-amber-400/35';

  const bullPct = tf?.bullishPct ?? 50;
  const bearPct = tf?.bearishPct ?? 50;

  return (
    <div className="quantum-panel rounded-2xl p-4 space-y-3 border border-white/10">
      {/* Header Row */}
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-black tracking-wide text-white">{idx.symbol}</span>
            <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              {idx.exchange || (idx.symbol === 'SENSEX' ? 'BFO' : 'NFO')} · Lot {idx.lotSize}
            </span>
            <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
              idx.isExpiryDay
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 animate-pulse'
                : 'bg-white/5 text-slate-300 border-white/10'
            }`}>
              {idx.expiryWeekdayLabel} · {idx.expiryLabel || idx.expiry || '—'} ({idx.dte === 0 ? 'EXPIRY DAY ⚠️' : `${idx.dte ?? '—'} DTE`})
            </span>
          </div>
          <div className="mt-1 flex items-baseline gap-3 flex-wrap">
            <span className="text-xl font-black font-mono text-white">{fmtNum(spot, 2)}</span>
            {pct != null && (
              <span className={`text-xs font-mono font-bold ${isUp ? 'text-emerald-400' : 'text-red-400'}`}>
                {isUp ? '+' : ''}{pct.toFixed(2)}%
              </span>
            )}
            {isWsTick && (
              <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-black bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                ⚡ ANGEL WS
              </span>
            )}
            {ml?.displacement != null && (
              <span className="text-[11px] font-mono text-slate-400" title="Session move from open ÷ 20-day avg range">
                Disp <b className={ml.displacement >= 0 ? 'text-emerald-300' : 'text-red-300'}>{ml.displacement >= 0 ? '+' : ''}{ml.displacement}R</b>
              </span>
            )}
          </div>
        </div>
        <span className={`px-2 py-1 rounded-lg text-[10px] font-mono font-bold border ${chainBadgeCls}`}>
          {idx.liveChain ? `${idx.venue} LIVE CHAIN · ${fmtAge(idx.chainAgeMs)}` : `BS MODEL (${idx.source || 'offline'})`}
        </span>
      </div>

      {/* Real-Time Trend-Follow Verdict + Bull vs Bear Meter */}
      <div className="bg-black/35 rounded-xl p-3 border border-white/10 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Gauge className="w-4 h-4 text-cyan-400" />
            <span className="text-[11px] font-black tracking-wide text-slate-200 uppercase">REALTIME TREND FOLLOW</span>
            {ml?.htf?.available && (
              <span
                title={ml.htf.reason || 'Higher-timeframe 4h/1d trend filter'}
                className={`px-2 py-0.5 rounded text-[9px] font-mono font-black border ${
                  ml.htf.dir > 0
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : ml.htf.dir < 0
                      ? 'bg-red-500/15 text-red-300 border-red-500/30'
                      : 'bg-slate-700/40 text-slate-300 border-white/10'
                }`}
              >
                HTF 4h {ml.htf.parts?.['4h']?.label || 'n/a'} / 1d {ml.htf.parts?.['1d']?.label || 'n/a'} -&gt; {ml.htf.label}
              </span>
            )}
            {tf?.regimeLabel && (
              <span className={`px-2 py-0.5 rounded text-[9px] font-mono font-black border ${
                tf.isChop
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  : 'bg-cyan-500/10 text-cyan-300 border-cyan-500/25'
              }`}>
                {tf.regimeLabel}
              </span>
            )}
          </div>
          <span className={`px-2.5 py-0.5 rounded-lg text-[11px] font-mono font-black border ${verdictCls}`}>
            {tfDir > 0 ? '▲ ' : tfDir < 0 ? '▼ ' : '◆ '}
            {tf?.verdict || (ml?.dir > 0 ? 'BULLISH' : ml?.dir < 0 ? 'BEARISH' : 'NEUTRAL')}
            {tf?.tradeBias ? ` · ${tf.tradeBias}` : ''}
          </span>
        </div>

        {/* Bullish vs Bearish Tug-of-War Bar */}
        <div className="space-y-1">
          <div className="flex justify-between text-[10px] font-mono font-bold">
            <span className="text-emerald-300">BULLISH {bullPct}%</span>
            <span className="text-slate-400">Net {tf?.netScore != null ? (tf.netScore >= 0 ? `+${tf.netScore}` : tf.netScore) : '0'}</span>
            <span className="text-red-300">BEARISH {bearPct}%</span>
          </div>
          <div className="flex h-2 rounded-full overflow-hidden bg-slate-800/80 border border-white/10">
            <div className="bg-emerald-500/85 transition-all duration-300" style={{ width: `${bullPct}%` }} />
            <div className="bg-slate-600/40 flex-1" />
            <div className="bg-red-500/85 transition-all duration-300" style={{ width: `${bearPct}%` }} />
          </div>
        </div>

        {/* Live Spot Alignment Strip (instant check per tick) */}
        <div className="flex items-center gap-2 flex-wrap text-[10px] font-mono pt-0.5">
          <span className="text-slate-500">Live Tick vs:</span>
          {liveVsSt5 && (
            <span className={`px-1.5 py-0.5 rounded border ${liveVsSt5 === 'BULL' ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-red-500/10 text-red-300 border-red-500/25'}`}>
              ST(5m) {liveVsSt5} ({fmtNum(st5Line, 0)})
            </span>
          )}
          {liveVsVwap && (
            <span className={`px-1.5 py-0.5 rounded border ${liveVsVwap === 'BULL' ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-red-500/10 text-red-300 border-red-500/25'}`}>
              {ml?.vwapMode || 'VWAP'} {liveVsVwap} ({fmtNum(ml?.vwap, 0)})
            </span>
          )}
          {liveVsOrb && (
            <span className={`px-1.5 py-0.5 rounded border ${liveVsOrb === 'BULL' ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : liveVsOrb === 'BEAR' ? 'bg-red-500/10 text-red-300 border-red-500/25' : 'bg-slate-700/40 text-slate-300 border-white/10'}`}>
              ORB15 {liveVsOrb}
            </span>
          )}
          {ml?.indicators?.efficiencyRatio5m != null && (
            <span className="text-slate-400">ER {ml.indicators.efficiencyRatio5m}</span>
          )}
        </div>

        {/* Tape Order Flow (Tredye port — display only, tick-rule approximation) */}
        {(ml?.tapeFlow || ml?.volumeProfile) && (
          <div className="flex items-center gap-2 flex-wrap text-[10px] font-mono pt-0.5 border-t border-white/5">
            <span className="text-slate-500">Tape Flow:</span>
            {ml.tapeFlow && (
              <>
                <span title="Volume-at-price POC (tape, 5m session bars)" className={`px-1.5 py-0.5 rounded border ${spot != null && spot >= ml.tapeFlow.poc ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-red-500/10 text-red-300 border-red-500/25'}`}>
                  POC {fmtNum(ml.tapeFlow.poc, 0)} {spot != null && (spot >= ml.tapeFlow.poc ? '▲' : '▼')}
                </span>
                <span title="Tick-rule CVD (close vs open; OHLCV approximation, not aggressor CVD)" className={`px-1.5 py-0.5 rounded border ${ml.tapeFlow.cvd >= 0 ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-red-500/10 text-red-300 border-red-500/25'}`}>
                  CVD {ml.tapeFlow.cvd >= 0 ? '+' : ''}{ml.tapeFlow.cvd.toLocaleString('en-IN')} {ml.tapeFlow.cvd >= 0 ? '▲' : '▼'}
                </span>
                {ml.tapeFlow.buyPct != null && (
                  <span className="px-1.5 py-0.5 rounded border border-white/10 bg-black/30 text-slate-300">
                    Buy% {ml.tapeFlow.buyPct.toFixed(1)}%
                  </span>
                )}
              </>
            )}
            {ml.volumeProfile && (
              <span title="Session volume profile value area (70%)" className="px-1.5 py-0.5 rounded border border-white/10 bg-black/30 text-slate-300">
                VA {fmtNum(ml.volumeProfile.val, 0)}–{fmtNum(ml.volumeProfile.vah, 0)}
              </span>
            )}
            <span className="text-slate-600" title="Tape flow is an OHLCV approximation (tick rule); Angel mode-2 ticks carry no aggressor side.">
              TAPE ≈
            </span>
          </div>
        )}
      </div>

      {/* Live 10-Check Institutional Indicator Checklist Grid */}
      {(tf?.indicatorChecklist?.length || 0) > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 text-[10px] font-mono">
          {tf!.indicatorChecklist.map(ind => {
            const cls = ind.state === 'BULL'
              ? 'border-emerald-500/30 bg-emerald-500/[0.06] text-emerald-200'
              : ind.state === 'BEAR'
                ? 'border-red-500/30 bg-red-500/[0.06] text-red-200'
                : 'border-white/10 bg-black/30 text-slate-300';
            const badgeCls = ind.state === 'BULL'
              ? 'text-emerald-400'
              : ind.state === 'BEAR'
                ? 'text-red-400'
                : 'text-slate-400';
            return (
              <div key={ind.id} title={ind.detail} className={`rounded-xl px-2 py-1.5 border ${cls}`}>
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[9px] text-slate-400 truncate">{ind.name}</span>
                  <span className={`text-[8px] font-black shrink-0 ${badgeCls}`}>{ind.tf}</span>
                </div>
                <div className="font-black text-[10px] truncate mt-0.5">{ind.value}</div>
              </div>
            );
          })}
        </div>
      )}

      {/* Active 25-Strategy Drivers + Option Chain Levels */}
      <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-[11px] font-mono pt-1 border-t border-white/5">
        <div>
          <span className="text-[9px] text-slate-500 block">PCR / OI</span>
          <span className={`font-bold ${(idx.pcr ?? 1) >= 1.1 ? 'text-emerald-300' : (idx.pcr ?? 1) <= 0.8 ? 'text-red-300' : 'text-slate-200'}`}>
            {idx.pcr != null ? idx.pcr.toFixed(2) : '—'}
          </span>
        </div>
        <div>
          <span className="text-[9px] text-slate-500 block">MAX PAIN</span>
          <span className="font-bold text-slate-200">{idx.maxPain != null ? fmtNum(idx.maxPain, 0) : '—'}</span>
        </div>
        <div>
          <span className="text-[9px] text-slate-500 block">PUT WALL</span>
          <span className="font-bold text-emerald-300">{idx.putWall != null ? fmtNum(idx.putWall, 0) : '—'}</span>
        </div>
        <div>
          <span className="text-[9px] text-slate-500 block">CALL WALL</span>
          <span className="font-bold text-red-300">{idx.callWall != null ? fmtNum(idx.callWall, 0) : '—'}</span>
        </div>
        <div>
          <span className="text-[9px] text-slate-500 block">PDH / PDL</span>
          <span className="font-bold text-slate-200">{ml?.pdh != null ? fmtNum(ml.pdh, 0) : '—'}/{ml?.pdl != null ? fmtNum(ml.pdl, 0) : '—'}</span>
        </div>
        <div>
          <span className="text-[9px] text-slate-500 block">GAMMA FLIP</span>
          <span className="font-bold text-cyan-300">{idx.gammaFlip != null ? fmtNum(idx.gammaFlip, 0) : '—'}</span>
        </div>
      </div>

      {/* Strategy Playbook Summary Footer */}
      {(tf?.strategies5m?.topDrivers?.length || ml?.triggerName) && (
        <div className="text-[10px] font-mono bg-white/[0.03] rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 flex-wrap">
          <span className="text-slate-400">
            <b className="text-slate-200">{ml?.triggerName || 'Setup'}</b>
            {tf?.strategies5m?.topDrivers?.length ? (
              <> · 5m Playbook: <span className="text-cyan-300">{tf.strategies5m.topDrivers.slice(0, 3).map(d => d.name).join(', ')}</span></>
            ) : null}
          </span>
          {tf?.strategies5m && (
            <span className="text-[9px] text-slate-400">
              {tf.strategies5m.votesFor}✓ / {tf.strategies5m.votesAgainst}✕ ({Math.round((tf.strategies5m.agreement ?? 0) * 100)}% fit)
            </span>
          )}
        </div>
      )}
    </div>
  );
});

const StrongTradeCard = memo(function StrongTradeCard({
  card,
  liveTick,
  liveSpotTick,
  lots,
  angelConnected,
  armedLive,
  busyKey,
  onExecute,
}: {
  card: NseFnoBoardCandidate;
  liveTick: LiveTickEntry | null;
  liveSpotTick?: LiveTickEntry | null;
  lots: number;
  angelConnected: boolean;
  armedLive: boolean;
  busyKey: string | null;
  onExecute: (card: NseFnoBoardCandidate, mode: 'paper' | 'live') => void;
}) {
  const isCe = card.type === 'CE';
  const liveSpot = liveSpotTick?.ltp && liveSpotTick.ltp > 0 ? liveSpotTick.ltp : null;
  const spotSl = Number(card.indexLevels?.stopLoss || 0);
  const liveSpotSlBroken = Boolean(
    liveSpot != null && spotSl > 0 && ((isCe && liveSpot <= spotSl) || (!isCe && liveSpot >= spotSl)),
  );
  const spotInvalidated = Boolean(card.spotInvalidated || liveSpotSlBroken);
  const tierColor = card.tier === 'ELITE'
    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50'
    : card.tier === 'STRONG'
      ? 'bg-cyan-500/20 text-cyan-300 border-cyan-400/40'
      : card.tier === 'ACTION'
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
        : 'bg-slate-700/40 text-slate-300 border-white/10';

  // Judge WS tick freshness using browser ingest timestamp first (immune to host/clock skew),
  // retaining WS prices up to 60s on quiet strikes rather than downgrading to older REST snapshots.
  const tickAgeMs = liveTick?.clientReceivedAt
    ? Math.max(0, Date.now() - liveTick.clientReceivedAt)
    : liveTick?.receivedAt
      ? Math.max(0, Date.now() - Number(liveTick.receivedAt))
      : null;
  const tickFresh = !!(liveTick && liveTick.ltp > 0 && tickAgeMs != null && tickAgeMs <= 60_000);
  const liveLtp = tickFresh ? liveTick!.ltp : (card.ltp ?? card.entry);
  const isWsLive = tickFresh;
  const staleTickSec = tickAgeMs != null && tickAgeMs > 20_000 ? Math.round(tickAgeMs / 1000) : null;
  const qty = lots * (card.lotSize || 1);
  const baseEntry = Number(card.entry) || liveLtp;
  const useLiveLv = isWsLive && baseEntry > 0 && Math.abs(liveLtp - baseEntry) >= 0.05;
  const r05 = (n: number) => Math.max(0.05, Math.round(n * 20) / 20);
  const scale = useLiveLv ? (liveLtp / baseEntry) : 1;
  const dispEntry = useLiveLv ? r05(liveLtp) : card.entry;
  const dispSl = useLiveLv && card.stopLoss > 0
    ? r05(Math.min(dispEntry - 0.5, card.stopLoss * scale))
    : card.stopLoss;
  const baseT1 = card.exitPlan?.t1 ?? Math.round((card.entry + (card.target - card.entry) * 0.5) * 100) / 100;
  const dispT1 = useLiveLv && baseT1 > baseEntry
    ? r05(dispEntry + (baseT1 - baseEntry) * scale)
    : baseT1;
  const dispT2 = useLiveLv && card.target > baseEntry
    ? r05(dispEntry + (card.target - baseEntry) * scale)
    : card.target;
  const totalCost = Math.round(dispEntry * qty);
  const totalReward = Math.round((dispT2 - dispEntry) * qty);
  const totalRisk = Math.round((dispEntry - dispSl) * qty);
  const liveRr = (dispEntry - dispSl) > 0 ? Math.round(((dispT2 - dispEntry) / (dispEntry - dispSl)) * 100) / 100 : card.rr;
  const paperBusy = busyKey === `paper:${card.name}`;
  const liveBusy = busyKey === `live:${card.name}`;

  return (
    <div className={`quantum-panel rounded-2xl p-4 space-y-3 border transition-colors ${
      card.strongBoardQualified
        ? 'border-emerald-500/45 shadow-[0_0_24px_rgba(16,185,129,0.08)]'
        : card.marketLabAligned
          ? 'border-cyan-500/30'
          : 'border-white/10'
    }`}>
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`px-2 py-0.5 rounded-md text-[10px] font-black border ${
              isCe ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : 'bg-red-500/15 text-red-300 border-red-500/30'
            }`}>
              {isCe ? <TrendingUp className="w-3 h-3 inline mr-1" /> : <TrendingDown className="w-3 h-3 inline mr-1" />}
              {card.symbol} {card.type} ({isCe ? 'BULLISH' : 'BEARISH'})
            </span>
            <span className="text-sm font-black text-white font-mono">{card.name}</span>
            <span className={`px-2 py-0.5 rounded-md text-[10px] font-black font-mono border ${tierColor}`}>
              {card.tier} · {card.fusedScore}
            </span>
            {card.strongBoardQualified && !spotInvalidated && (
              <span className="px-2 py-0.5 rounded-md text-[10px] font-black bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                STRONG TRADE
              </span>
            )}
            {spotInvalidated && (
              <span
                className="px-2 py-0.5 rounded-md text-[10px] font-black bg-red-500/20 text-red-300 border border-red-500/40"
                title={card.spotInvalidationReason || `Live ${card.symbol} spot breached SL ${spotSl}`}
              >
                ⚠ LIVE SPOT REVERSED
              </span>
            )}
            {card.origin === 'trend-follow' && (
              <span className="px-2 py-0.5 rounded-md text-[9px] font-mono font-black bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                5m/15m TREND FOLLOW
              </span>
            )}
          </div>
          <div className="text-[11px] font-mono text-slate-400 mt-1 flex items-center gap-3 flex-wrap">
            <span>{card.angelExchange || (card.symbol === 'SENSEX' ? 'BFO' : 'NFO')}{card.tradingSymbol || liveTick?.tradingSymbol ? ` (${card.tradingSymbol || liveTick?.tradingSymbol})` : ''}</span>
            <span>StrikeBias: <b className="text-slate-200">{card.strikeBias || 'ATM'}</b></span>
            <span>Expiry: <b className={card.dte === 0 ? 'text-amber-300' : 'text-slate-200'}>{card.expiryLabel || card.expiry} ({card.dte === 0 ? 'EXPIRY DAY' : `${card.dte} DTE`})</b></span>
            {card.pop != null && <span>POP <b className="text-cyan-300">{card.pop}%</b></span>}
            {card.delta != null && <span>Δ {card.delta}</span>}
            {card.indexLevels?.stopLoss != null && <span>Spot SL <b className="text-slate-300">{fmtNum(card.indexLevels.stopLoss, 0)}</b></span>}
          </div>
        </div>
        <div className="text-right font-mono">
          <div className="text-[10px] text-slate-500 flex items-center justify-end gap-1">
            {isWsLive && (
              <span className="text-emerald-400 font-black">
                {liveTick?.source === 'angel-ltp' ? '⚡ ANGEL LTP' : '⚡ ANGEL TICK'}
              </span>
            )}
            {staleTickSec != null && <span className="text-amber-400/80">quiet {staleTickSec}s</span>}
            <span>LIVE LTP</span>
          </div>
          <div className={`text-base font-black ${isWsLive ? 'text-emerald-300' : 'text-white'}`}>{fmtInr(liveLtp)}</div>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs font-mono">
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">ENTRY (BUY)</div>
          <div className="font-black text-cyan-300">{fmtInr(dispEntry)}</div>
        </div>
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">STOP LOSS</div>
          <div className="font-black text-red-400">{fmtInr(dispSl)}</div>
        </div>
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">T1 (50% + BE)</div>
          <div className="font-black text-emerald-300">{fmtInr(dispT1)}</div>
        </div>
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">TARGET 2</div>
          <div className="font-black text-emerald-400">{fmtInr(dispT2)}</div>
        </div>
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">CAPITAL ({lots}×{card.lotSize})</div>
          <div className="font-black text-white">{fmtInr(totalCost, 0)}</div>
        </div>
        <div className="bg-black/30 rounded-xl px-2.5 py-2">
          <div className="text-[9px] text-slate-500">R:R / RISK</div>
          <div className="font-black text-amber-300">1:{liveRr ?? '—'} · -{fmtInr(totalRisk, 0)} / +{fmtInr(totalReward, 0)}</div>
        </div>
      </div>

      {/* Institutional Gate Checklist */}
      <div className="flex flex-wrap gap-1.5">
        <GatePill ok={card.gates.chainFresh || isWsLive} label={(isWsLive || card.tickSource === 'angel-ws' || card.tickSource === 'angel-ltp') ? 'Angel WS Live' : card.gates.chainFresh ? 'Live Chain Fresh' : `Model/Stale (${card.source})`} />
        <GatePill ok={card.gates.dualTrendAligned !== false && card.gates.smcNotOpposed} label={card.trendVerdict || card.marketLabTrigger || '5m/15m Trend'} detail={(card.marketLabReasons || []).join(' · ')} />
        <GatePill ok={card.gates.nonChopRegime !== false} label={card.gates.nonChopRegime !== false ? 'Trending Regime' : 'Choppy Filter'} />
        <GatePill
          ok={card.gates.htfNotOpposed !== false}
          label={card.gates.htfNotOpposed === false
            ? `HTF Contra (${card.htfTrend?.label || 'Against'})`
            : card.htfTrend?.available
              ? `HTF ${card.htfTrend.label}`
              : 'HTF N/A'}
          detail={card.htfTrend?.reason || (card.marketLabReasons || []).find(x => String(x).startsWith('HTF ')) || 'Higher-timeframe 4h/1d trend filter'}
        />
        <GatePill ok={card.gates.strategyAligned !== false} label={card.gates.strategyAligned !== false ? '25-Strat Fit' : 'Strat Diverge'} />
        <GatePill ok={card.gates.chainFlowOk} label={`Chain OI (${card.chainConfluence?.direction || 'FLAT'})`} />
        <GatePill
          ok={card.gates.aiConfirmOk}
          label={`AI: ${card.aiConfirm?.verdict || 'PENDING'}`}
          detail={card.aiConfirm?.reason || card.aiConfirm?.note || undefined}
        />
        <GatePill
          ok={card.gates.costOk}
          label={`Cost ${card.costEstimate?.costR ?? '—'}R`}
        />
        <GatePill ok={card.gates.entryWindowOpen} label={card.gates.entryWindowOpen ? 'Session Active' : 'Session Closed'} />
      </div>

      {card.aiConfirm?.reason && (
        <div className="text-[11px] text-slate-300 bg-white/[0.03] rounded-lg px-3 py-1.5 font-mono">
          <span className="text-cyan-400 font-bold">FreeLLMAPI:</span> {card.aiConfirm.reason}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-white/5">
        <div className="text-[10px] font-mono text-slate-400">
          {card.marketLabReasons?.slice(0, 3).join(' · ') || card.note}
        </div>
        <div className="flex items-center gap-2 ml-auto">
          <button
            onClick={() => onExecute(card, 'paper')}
            disabled={paperBusy || liveBusy}
            className="px-3 py-1.5 rounded-xl text-xs font-black bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-400/35 disabled:opacity-40 cursor-pointer flex items-center gap-1.5"
          >
            <FlaskConical className="w-3.5 h-3.5" />
            {paperBusy ? 'Opening Paper...' : `Paper Buy (${lots} lot)`}
          </button>
          <button
            onClick={() => onExecute(card, 'live')}
            disabled={paperBusy || liveBusy || !card.strongBoardQualified || spotInvalidated || !angelConnected || !armedLive}
            title={
              spotInvalidated ? (card.spotInvalidationReason || `Live ${card.symbol} spot reversed past SL`) :
              !angelConnected ? 'Connect Angel One SmartAPI first' :
              !armedLive ? 'Switch & arm LIVE mode in Auto Control Bar first' :
              !card.strongBoardQualified ? 'Only STRONG TRADE qualified contracts can execute LIVE' :
              'Place REAL Angel One NFO/BFO order with automatic SL-L'
            }
            className="px-3 py-1.5 rounded-xl text-xs font-black bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/45 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1.5"
          >
            <Zap className="w-3.5 h-3.5" />
            {liveBusy ? 'Placing Angel Order...' : `Live Angel Order (${lots} lot)`}
          </button>
        </div>
      </div>
    </div>
  );
});

export function NseFnoTab() {
  const [board, setBoard] = useState<NseFnoBoardPayload | null>(null);
  const [status, setStatus] = useState<NseFnoAutoStatus | null>(null);
  const [angelStatus, setAngelStatus] = useState<AngelOneStatus | null>(null);
  const [chartIndex, setChartIndex] = useState('NIFTY');
  const [liveTicks, setLiveTicks] = useState<Record<string, LiveTickEntry>>({});
  const [sseConnected, setSseConnected] = useState(false);
  const sseConnectedRef = useRef(false);
  const lastSeqRef = useRef(-1);
  const lastOptTickAtRef = useRef(0);
  const sessionOpenRef = useRef(false);
  sessionOpenRef.current = !!board?.sessionOpen;
  sseConnectedRef.current = sseConnected;

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const [filterMode, setFilterMode] = useState<'ALL' | 'STRONG' | 'CE' | 'PE' | 'NIFTY' | 'SENSEX'>('ALL');
  const [livePhrase, setLivePhrase] = useState('');
  const [showLiveModal, setShowLiveModal] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [chainOpen, setChainOpen] = useState(false);
  const [chainSym, setChainSym] = useState<'NIFTY' | 'SENSEX'>('NIFTY');
  const [chainData, setChainData] = useState<OptionsDesk | null>(null);
  const [paperRefreshKey, setPaperRefreshKey] = useState(0);
  const [draft, setDraft] = useState<Partial<NseFnoAutoConfig>>({});
  const [profitBookInput, setProfitBookInput] = useState<string>('600');
  const profitEditingRef = useRef(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => getFnoSoundEnabled());
  const [lastSignalAlert, setLastSignalAlert] = useState<string | null>(null);
  const alertedStrongKeysRef = useRef<Set<string>>(new Set());

  const flash = useCallback((ok: boolean, text: string) => {
    setToast({ ok, text });
    setTimeout(() => setToast(prev => (prev?.text === text ? null : prev)), 6000);
  }, []);

  const loadAll = useCallback(async (forceBoard = false) => {
    if (forceBoard) setRefreshing(true);
    try {
      const [bRes, sRes, aRes] = await Promise.all([
        apiFetch(`${getProxyBase()}/api/ai/nse-fno/board${forceBoard ? '?fresh=1' : ''}`, { signal: AbortSignal.timeout(45000) }),
        apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/status`, { signal: AbortSignal.timeout(15000) }),
        apiFetch(`${getProxyBase()}/api/ai/angel/status`, { signal: AbortSignal.timeout(10000) }),
      ]);
      let boardOk = false;
      if (bRes.ok) {
        const bJson = await bRes.json() as NseFnoBoardPayload;
        if (bJson?.ok) { setBoard(bJson); boardOk = true; }
      }
      if (sRes.ok) {
        const sJson = await sRes.json() as NseFnoAutoStatus;
        if (sJson?.ok) {
          setStatus(sJson);
          setDraft(prev => (Object.keys(prev).length === 0 ? sJson.config : prev));
          if (!profitEditingRef.current && sJson.config?.profitBookPerLotINR != null) {
            setProfitBookInput(String(sJson.config.profitBookPerLotINR));
          }
        }
      }
      if (aRes.ok) {
        const aJson = await aRes.json() as AngelOneStatus;
        if (aJson?.ok) setAngelStatus(aJson);
      }
      if (!boardOk) {
        // Board is the tab's core feed — a silent "keep stale data" masked
        // outages (401/500/timeout) as a live board. Keep last good data,
        // but tell the user it is stale instead of pretending freshness.
        flash(false, `NSE F&O board load fail (HTTP ${bRes.status}) — dikh raha data purana hai, Refresh dabao`);
      }
    } catch (e) {
      flash(false, `NSE F&O board load fail: ${e instanceof Error ? e.message : 'network error'} — dikh raha data purana hai`);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [flash]);

  const loadChain = useCallback(async (sym: 'NIFTY' | 'SENSEX') => {
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/chain?symbol=${sym}`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) setChainData(await r.json() as OptionsDesk);
    } catch { /* non-fatal */ }
  }, []);

  const refreshIntervalMs = ((status?.liveOpen?.length ?? 0) > 0 || (status?.paperOpen?.length ?? 0) > 0) ? 4_000 : 10_000;

  useEffect(() => {
    loadAll(false);
    const id = setInterval(() => loadAll(false), refreshIntervalMs);
    return () => clearInterval(id);
  }, [loadAll, refreshIntervalMs]);

  // Unlock browser WebAudio on first user gesture so auto signal beeps always sound crisp
  useEffect(() => {
    const unlock = () => unlockAudioContext();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // Automatic Beep Alert whenever a new STRONG or ELITE signal fires on NSE F&O Strong Board
  useEffect(() => {
    const trades = board?.trades || [];
    const activeKeys = new Set<string>();
    const newlyFired: NseFnoBoardCandidate[] = [];
    for (const c of trades) {
      const isStrongOrElite = Boolean(c.strongBoardQualified || c.tier === 'STRONG' || c.tier === 'ELITE');
      if (!isStrongOrElite || c.spotInvalidated) continue;
      const key = `${c.symbol}|${c.expiry}|${c.strike}|${c.type}|${c.tier}`;
      activeKeys.add(key);
      if (!alertedStrongKeysRef.current.has(key)) {
        newlyFired.push(c);
      }
    }
    alertedStrongKeysRef.current = activeKeys;
    if (newlyFired.length > 0) {
      const hasElite = newlyFired.some(c => c.tier === 'ELITE');
      const top = newlyFired[0];
      setLastSignalAlert(`${hasElite ? '🔥 ELITE' : '⚡ STRONG'} ${top.name} (${top.fusedScore ?? top.aiScore ?? ''})`);
      if (soundEnabled) {
        playStrongSignalChime(hasElite ? 'ELITE' : 'STRONG');
      }
    }
  }, [board?.trades, soundEnabled]);

  // 100ms Ultra-Fast Real-Time Angel One SSE Stream (`/api/ai/nse-fno/stream`)
  // Resilient reconnect backoff + 35s silence watchdog + visibility resume + immediate render of server batches
  useEffect(() => {
    let es: EventSource | null = null;
    let closed = false;
    let retryMs = 1_000;
    let lastEventAt = Date.now();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;
    type Frame = { labs?: Record<string, NseFnoIndexSummary['marketLab']>; ticks?: Record<string, AngelLiveTick>; angel?: AngelOneStatus; seq?: number; asOf?: number };
    // Server already coalesces for 100ms. Merge REST and SSE through the same
    // ordered path, preserving the original age across clock skew/reconnects.
    const queuePayload = (d: Frame, source: 'snapshot' | 'tick' | 'poll' | 'heartbeat') => {
      if (closed) return;
      const now = Date.now();
      if (source !== 'poll') {
        lastEventAt = now;
        setSseConnected(true);
        sseConnectedRef.current = true;
      }
      const labs = d.labs;
      if (labs && Object.keys(labs).length) {
        setBoard(prev => {
          if (!prev || (d.asOf ?? 0) < prev.asOf) return prev;
          const indices = { ...prev.indices };
          for (const [sym, marketLab] of Object.entries(labs)) {
            if (indices[sym]) indices[sym] = { ...indices[sym], marketLab };
          }
          return { ...prev, indices };
        });
      }
      const snapshot = source === 'snapshot';
      if (snapshot) { generation++; lastSeqRef.current = -1; }
      const seq = d.seq ?? d.angel?.seq ?? -1;
      if (d.angel && seq >= lastSeqRef.current) setAngelStatus(d.angel);
      if (source !== 'heartbeat') lastSeqRef.current = Math.max(lastSeqRef.current, seq);
      const batch: [string, LiveTickEntry][] = [];
      for (const [k, v] of Object.entries(d.ticks ?? {})) {
        const age = Math.max(0, (d.asOf ?? now) - v.receivedAt);
        if (!Number.isFinite(age) || age > 60_000 || !(v.ltp > 0)) continue;
        const tick = { ...v, clientReceivedAt: now - age };
        batch.push([k, tick]);
        if (v.kind === 'OPTIDX' || k.startsWith('OPT:')) {
          lastOptTickAtRef.current = Math.max(lastOptTickAtRef.current, now - age);
          if (v.tradingSymbol) batch.push([`OPT:${v.tradingSymbol.toUpperCase()}`, tick]);
          if (v.underlying && v.expiry && v.strike && v.optType) {
            batch.push([`${v.underlying.toUpperCase()}|${v.expiry}|${Math.round(v.strike)}|${v.optType.toUpperCase()}`, tick]);
          }
        }
      }
      setLiveTicks(prev => {
        const next: Record<string, LiveTickEntry> = snapshot ? {} : { ...prev };
        if (source === 'heartbeat' || source === 'poll') {
          for (const [key, v] of Object.entries(next)) {
            if (now - (v.clientReceivedAt ?? v.receivedAt) > 60_000) delete next[key];
          }
        }
        for (const [key, tick] of batch) {
          const prior = next[key];
          if (prior && (tick.receivedAt < prior.receivedAt ||
            (tick.receivedAt === prior.receivedAt && (tick.seq ?? 0) <= (prior.seq ?? 0)))) continue;
          next[key] = tick;
        }
        return next;
      });
    };

    const closeEs = () => {
      if (es) {
        try { es.close(); } catch { /* ignore */ }
        es = null;
      }
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer != null) return;
      const wait = retryMs;
      retryMs = Math.min(retryMs * 2, 5_000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed && document.visibilityState !== 'hidden') openEs();
      }, wait);
    };

    const openEs = () => {
      if (closed || es) return;
      const sess = getSessionToken();
      const url = sess
        ? `${getProxyBase()}/api/ai/nse-fno/stream?session=${encodeURIComponent(sess)}`
        : `${getProxyBase()}/api/ai/nse-fno/stream`;
      try {
        es = new EventSource(url, { withCredentials: true });
      } catch {
        setSseConnected(false);
        sseConnectedRef.current = false;
        scheduleReconnect();
        return;
      }
      lastEventAt = Date.now();

      es.onopen = () => {
        retryMs = 1_000;
        lastEventAt = Date.now();
        setSseConnected(true);
        sseConnectedRef.current = true;
      };
      es.onerror = () => {
        setSseConnected(false);
        sseConnectedRef.current = false;
        closeEs();
        scheduleReconnect();
      };
      es.addEventListener('snapshot', (ev: MessageEvent) => {
        try {
          retryMs = 1_000;
          const d = JSON.parse(ev.data) as { ticks?: Record<string, AngelLiveTick>; angel?: AngelOneStatus; seq?: number };
          queuePayload(d, 'snapshot');
        } catch { /* ignore */ }
      });
      es.addEventListener('tick', (ev: MessageEvent) => {
        try {
          const d = JSON.parse(ev.data) as { ticks?: Record<string, AngelLiveTick>; angel?: AngelOneStatus; seq?: number };
          queuePayload(d, 'tick');
        } catch { /* ignore */ }
      });
      es.addEventListener('heartbeat', (ev: MessageEvent) => {
        try {
          const d = JSON.parse(ev.data) as { angel?: AngelOneStatus; seq?: number };
          queuePayload(d, 'heartbeat');
        } catch { /* ignore */ }
      });
    };

    const watchdog = setInterval(() => {
      if (closed || document.visibilityState === 'hidden') return;
      if (!es || es.readyState === EventSource.CLOSED || Date.now() - lastEventAt > 35_000) {
        setSseConnected(false);
        sseConnectedRef.current = false;
        closeEs();
        openEs();
      }
    }, 10_000);

    // Self-healing fallback poll: stays completely idle while SSE delivers live option ticks,
    // and activates within 1.2s if SSE disconnects or option WS goes quiet during active hours.
    let fallbackBusy = false;
    const fallbackPoll = setInterval(async () => {
      if (closed || fallbackBusy || document.visibilityState === 'hidden') return;
      const nowMs = Date.now();
      const optQuietInSession = sessionOpenRef.current && (nowMs - lastOptTickAtRef.current > 3_500);
      if (sseConnectedRef.current && !optQuietInSession) return;
      fallbackBusy = true;
      const pollGeneration = generation;
      try {
        const qs = lastSeqRef.current >= 0 ? `?sinceSeq=${lastSeqRef.current}` : '';
        const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/live-ticks${qs}`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) {
          const d = await r.json() as { ok?: boolean; seq?: number; angel?: AngelOneStatus; ticks?: Record<string, AngelLiveTick> };
          if (d?.ok && generation === pollGeneration) queuePayload(d, 'poll');
        }
      } catch { /* non-fatal */ } finally {
        fallbackBusy = false;
      }
    }, 1_200);

    const onVisibility = () => {
      if (closed) return;
      if (document.visibilityState === 'hidden') {
        if (hideTimer != null) clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!closed && document.visibilityState === 'hidden') {
            closeEs();
            setSseConnected(false);
          }
        }, 30_000);
      } else {
        if (hideTimer != null) { clearTimeout(hideTimer); hideTimer = null; }
        if (!es || Date.now() - lastEventAt > 15_000) {
          closeEs();
          openEs();
        }
      }
    };

    openEs();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(watchdog);
      clearInterval(fallbackPoll);
      if (reconnectTimer != null) clearTimeout(reconnectTimer);
      if (hideTimer != null) clearTimeout(hideTimer);
      closeEs();
      setSseConnected(false);
      sseConnectedRef.current = false;
    };
  }, []);

  // v21.54.0 [CHAIN FRESHNESS]: the chain was loaded only once when the panel
  // opened, so its age grew to minutes while open (SENSEX showed "2m ago").
  // Poll it while open, matching the server's in-session chain TTL.
  useEffect(() => {
    if (!chainOpen) return;
    loadChain(chainSym);
    const iv = setInterval(() => loadChain(chainSym), 15_000);
    return () => clearInterval(iv);
  }, [chainOpen, chainSym, loadChain]);

  const cfg = status?.config;
  const activeMode = cfg?.mode || 'paper';
  const armedLive = activeMode === 'live' && !!cfg?.liveArmedAt;
  const lots = Number(draft.lotsPerTrade ?? cfg?.lotsPerTrade ?? 1);
  const angelLiveFeed = angelStatus?.connected && angelStatus?.mode === 'angel' && angelStatus?.state === 'live';

  const handlePatchConfig = useCallback(async (patch: Partial<NseFnoAutoConfig>, okMsg: string) => {
    setBusyKey('patch');
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        flash(false, j.error || 'Config update failed');
      } else {
        setStatus(prev => (prev ? { ...prev, config: j.config } : prev));
        setDraft(j.config);
        if (j.config?.profitBookPerLotINR != null) {
          setProfitBookInput(String(j.config.profitBookPerLotINR));
        }
        flash(true, okMsg);
        void loadAll(false);
      }
    } catch (e) {
      flash(false, e instanceof Error ? e.message : 'Config update failed');
    } finally {
      setBusyKey(null);
    }
  }, [flash, loadAll]);

  const handleSaveProfitBook = useCallback(async (valOverride?: number) => {
    const rawNum = valOverride !== undefined ? valOverride : Number(profitBookInput);
    const cleaned = !Number.isFinite(rawNum) || rawNum <= 0 ? 0 : Math.max(50, Math.min(100_000, Math.round(rawNum)));
    profitEditingRef.current = false;
    setProfitBookInput(String(cleaned));
    await handlePatchConfig(
      { profitBookPerLotINR: cleaned },
      cleaned > 0
        ? `💰 Profit Book target set: ₹${cleaned.toLocaleString('en-IN')}/lot (Auto Live + Paper close)`
        : '💰 Manual Profit Book OFF — trades exit via SL/T1/T2 & Guards',
    );
  }, [profitBookInput, handlePatchConfig]);

  const handleToggleAuto = async () => {
    if (!cfg) return;
    setBusyKey('toggle');
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !cfg.enabled }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) flash(false, j.error || 'Toggle failed');
      else {
        flash(true, j.config.enabled ? `NSE F&O Auto (${j.config.mode.toUpperCase()}) ON` : 'NSE F&O Auto paused');
        await loadAll(false);
      }
    } catch (e) {
      flash(false, e instanceof Error ? e.message : 'Toggle failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleModeSwitch = async (target: 'paper' | 'live') => {
    if (target === 'paper') {
      setBusyKey('mode');
      try {
        const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'paper' }),
        });
        const j = await r.json();
        if (r.ok && j.ok) {
          flash(true, 'Switched to PAPER TRADES mode (safe simulation)');
          setShowLiveModal(false);
          await loadAll(false);
        } else flash(false, j.error || 'Failed to switch to paper');
      } finally { setBusyKey(null); }
      return;
    }
    setShowLiveModal(true);
  };

  const handleConfirmLiveArm = async () => {
    setBusyKey('arm');
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live', liveConfirmPhrase: livePhrase.trim().toUpperCase() }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) flash(false, j.error || 'Could not arm LIVE mode');
      else {
        flash(true, '🔴 LIVE MODE ARMED — Auto Live & Manual Angel One F&O orders active');
        setLivePhrase('');
        setShowLiveModal(false);
        await loadAll(false);
      }
    } catch (e) {
      flash(false, e instanceof Error ? e.message : 'Arm failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveConfig = async () => {
    setBusyKey('savecfg');
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) flash(false, j.error || 'Save failed');
      else {
        flash(true, 'NSE F&O settings saved');
        setDraft(j.config);
        await loadAll(false);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunAutoTickNow = async () => {
    setBusyKey('runtick');
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/auto/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const j = await r.json();
      if (j.entered) {
        flash(true, `Auto ${j.mode?.toUpperCase()} opened: ${j.entered}`);
        setPaperRefreshKey(k => k + 1);
      } else {
        flash(j.ok !== false, j.error || `Scan result: ${j.idle || 'checked'}`);
      }
      await loadAll(false);
    } finally {
      setBusyKey(null);
    }
  };

  const handleExecuteCard = useCallback(async (card: NseFnoBoardCandidate, mode: 'paper' | 'live') => {
    setBusyKey(`${mode}:${card.name}`);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          candidateName: card.name,
          symbol: card.symbol,
          optType: card.type,
          strike: card.strike,
          lots,
          confirmPhrase: mode === 'live' ? 'LIVE' : undefined,
        }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        flash(false, j.error || `${mode.toUpperCase()} execution failed`);
      } else {
        flash(true, `${mode === 'live' ? '⚡ ANGEL ONE LIVE ORDER FILLED' : '🧪 PAPER TRADE OPENED'}: ${card.name} (${lots} lot)`);
        setPaperRefreshKey(k => k + 1);
        await loadAll(false);
      }
    } catch (e) {
      flash(false, e instanceof Error ? e.message : 'Execution error');
    } finally {
      setBusyKey(null);
    }
  }, [flash, loadAll, lots]);

  const handleCloseLive = async (id: string) => {
    setBusyKey(`close-live:${id}`);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) flash(false, j.error || 'Close failed');
      else {
        flash(true, `Angel One Live F&O closed — net P&L ${fmtInr(j.position?.netPnlINR)}`);
        await loadAll(false);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleClosePaper = async (id: number) => {
    setBusyKey(`close-paper:${id}`);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/intraday-paper/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) flash(false, j.error || 'Paper close failed');
      else {
        flash(true, 'Paper F&O closed');
        setPaperRefreshKey(k => k + 1);
        await loadAll(false);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const visibleTrades = useMemo(() => {
    const list = board?.trades || [];
    if (filterMode === 'STRONG') return list.filter(t => t.strongBoardQualified);
    if (filterMode === 'CE') return list.filter(t => t.type === 'CE');
    if (filterMode === 'PE') return list.filter(t => t.type === 'PE');
    if (filterMode === 'NIFTY') return list.filter(t => t.symbol === 'NIFTY');
    if (filterMode === 'SENSEX') return list.filter(t => t.symbol === 'SENSEX');
    return list;
  }, [board, filterMode]);

  const bothChop = useMemo(() => {
    const nTf = board?.indices?.NIFTY?.marketLab?.trendFollow;
    const sTf = board?.indices?.SENSEX?.marketLab?.trendFollow;
    return Boolean(nTf?.available && sTf?.available && nTf.dir === 0 && sTf.dir === 0);
  }, [board]);

  const liveOpen = status?.liveOpen || [];
  const paperOpen = useMemo(() => status?.paperOpen || [], [status?.paperOpen]);

  const sniperOn = cfg?.sniperMode !== false;
  const slTrailOn = cfg?.preTp1Trail !== 'off' && cfg?.trailEnabled !== false;
  const apxOn = cfg?.adverseProtectiveExit === 'enforce';
  const ucFlipOn = cfg?.ucFlipReverse !== false;
  const profitBookAmt = Number(cfg?.profitBookPerLotINR ?? 600);

  const paperLivePrices = useMemo(() => {
    const m: Record<string, LiveQuote> = {};
    for (const t of paperOpen) {
      const sym = String(t.symbol || '').toUpperCase();
      if (!sym) continue;
      const tSym = String(t.tradingSymbol || (t.sourceMeta as { tradingSymbol?: string } | undefined)?.tradingSymbol || sym);
      const ws = lookupContractTick(liveTicks, {
        tradingSymbol: tSym,
        underlying: String(t.underlying || ''),
        expiry: String(t.expiry || ''),
        strike: Number(t.strike || 0),
        optType: String(t.optType || ''),
      });
      const px = ws?.ltp ?? Number(t.lastPrice || 0);
      if (px > 0) {
        const q: LiveQuote = {
          price: px,
          change: ws?.change ?? 0,
          ts: (ws?.clientReceivedAt ?? ws?.receivedAt) ?? undefined,
          src: ws?.ltp ? (ws.source || 'angel-ws') : 'chain',
        };
        m[sym] = q;
        m[`INDIA|${sym}`] = q;
      }
    }
    return m;
  }, [paperOpen, liveTicks]);

  return (
    <div className="space-y-4 pb-8" aria-label="NSE F&O Weekly Expiry Strong Trade Board">
      {/* Top Status & Mode Banner */}
      <div className="quantum-panel rounded-2xl p-4 border border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-base font-black text-white tracking-tight">🇮🇳 NSE &amp; BSE F&amp;O — WEEKLY TREND-FOLLOW &amp; STRONG BOARD</span>
              <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-black border ${
                board?.sessionOpen ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35' : 'bg-slate-700/40 text-slate-300 border-white/10'
              }`}>
                {board?.marketStatusLabel || (loading ? 'LOADING...' : 'OFFLINE')}
              </span>
              {board?.vix != null && (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-black/30 text-slate-300">
                  VIX <b className={board.vix > 18 ? 'text-amber-300' : 'text-emerald-300'}>{board.vix.toFixed(1)}</b>
                </span>
              )}
              <span className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border flex items-center gap-1 ${
                angelLiveFeed
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                  : status?.angelConnected
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : 'bg-slate-700/40 text-slate-300 border-white/10'
              }`}>
                <Wifi className={`w-3 h-3 ${angelLiveFeed && sseConnected ? 'animate-pulse text-emerald-400' : ''}`} />
                {angelLiveFeed
                  ? `ANGEL WS LIVE · ${(angelStatus?.ticks || 0).toLocaleString('en-IN')} ticks · ${(angelStatus?.optionTicks || 0).toLocaleString('en-IN')} Opt`
                  : status?.angelConnected
                    ? `Angel One Connected (${angelStatus?.state?.toUpperCase() || 'IDLE'})`
                    : 'Angel One: Not Connected'}
              </span>
              {status?.brokerWallet?.ok ? (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border bg-emerald-500/15 text-emerald-300 border-emerald-500/35" title={`Broker wallet · used ₹${status.brokerWallet.used?.toLocaleString('en-IN') ?? '—'} · net ₹${status.brokerWallet.net?.toLocaleString('en-IN') ?? '—'} · ${status.brokerWallet.fetchedAt ? new Date(status.brokerWallet.fetchedAt).toLocaleTimeString('en-IN') : 'n/a'}`}>
                  WALLET ₹{(status.brokerWallet.available ?? 0).toLocaleString('en-IN')}{status.brokerWallet.source === 'manual' ? ' (manual)' : ''}
                </span>
              ) : status?.brokerWallet?.source === 'seed' ? (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border bg-amber-500/15 text-amber-300 border-amber-500/30" title="Wallet unverified — Angel rms/limits blocked and no manual wallet set. Live orders fail closed. Set Manual Wallet in Config.">
                  WALLET UNVERIFIED (cap ₹{status.brokerWallet.available?.toLocaleString('en-IN') ?? '—'})
                </span>
              ) : status?.angelConnected ? (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border bg-amber-500/15 text-amber-300 border-amber-500/30" title="Angel rms/limits unavailable — live orders blocked until funds verify">
                  WALLET — UNAVAILABLE
                </span>
              ) : null}
            </div>
            <p className="text-[11px] text-slate-400 mt-1 font-mono">
              NIFTY Tue (NFO) · SENSEX Thu (BFO) · SuperTrend 5m/15m + ADX/DI + EMA 9/21/50 + VWAP + ORB15 + SMC + 25-Strategy Engine + Chain OI
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => {
                const next = !soundEnabled;
                setSoundEnabled(next);
                setFnoSoundEnabled(next);
                unlockAudioContext();
                if (next) playStrongSignalChime('STRONG');
              }}
              title="Toggle beep alert when STRONG or ELITE F&O signal appears"
              className={`px-2.5 py-1.5 rounded-xl text-xs font-black border cursor-pointer flex items-center gap-1.5 ${
                soundEnabled
                  ? 'bg-amber-500/15 text-amber-200 border-amber-400/35 hover:bg-amber-500/25'
                  : 'bg-slate-800/60 text-slate-400 border-white/10 hover:text-slate-200'
              }`}
            >
              {soundEnabled ? <Bell className="w-3.5 h-3.5 text-amber-300" /> : <BellOff className="w-3.5 h-3.5" />}
              {soundEnabled ? 'Signal Beep ON' : 'Muted'}
            </button>
            <button
              onClick={() => loadAll(true)}
              disabled={refreshing}
              className="quantum-btn-ghost px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Rescan Board
            </button>
            <button
              onClick={handleRunAutoTickNow}
              disabled={busyKey === 'runtick'}
              className="px-3 py-1.5 rounded-xl text-xs font-black bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-400/30 cursor-pointer flex items-center gap-1.5"
            >
              <Activity className="w-3.5 h-3.5" />
              {busyKey === 'runtick' ? 'Running Scan...' : 'Run Auto-Scan Now'}
            </button>
          </div>
        </div>

        {/* Ultrafast Real-Time NIFTY & SENSEX Live Ticker Ribbon */}
        {(() => {
          const nTick = liveTicks.NIFTY || status?.spotTicks?.NIFTY || null;
          const sTick = liveTicks.SENSEX || status?.spotTicks?.SENSEX || null;
          const nPx = nTick?.ltp ?? board?.indices?.NIFTY?.spot ?? null;
          const sPx = sTick?.ltp ?? board?.indices?.SENSEX?.spot ?? null;
          const nChg = nTick?.change ?? board?.indices?.NIFTY?.spotChangePct ?? null;
          const sChg = sTick?.change ?? board?.indices?.SENSEX?.spotChangePct ?? null;
          const nAge = nTick?.receivedAt ? fmtAge(Math.max(0, Date.now() - nTick.receivedAt)) : null;
          const sAge = sTick?.receivedAt ? fmtAge(Math.max(0, Date.now() - sTick.receivedAt)) : null;
          return (
            <div className="flex items-center justify-between gap-2 flex-wrap px-3 py-2 rounded-xl bg-black/40 border border-cyan-500/25 text-xs font-mono">
              <div className="flex items-center gap-4 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-black text-cyan-300">NIFTY 50</span>
                  <span className="text-sm font-black text-white">{nPx != null ? fmtNum(nPx, 2) : '—'}</span>
                  {nChg != null && (
                    <span className={`text-[10px] font-bold ${nChg >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                      {nChg >= 0 ? '+' : ''}{nChg.toFixed(2)}%
                    </span>
                  )}
                  {nAge && <span className="text-[9px] text-emerald-300/90">WS {nAge}</span>}
                </div>
                <span className="text-slate-700">|</span>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-black text-amber-300">SENSEX</span>
                  <span className="text-sm font-black text-white">{sPx != null ? fmtNum(sPx, 2) : '—'}</span>
                  {sChg != null && (
                    <span className={`text-[10px] font-bold ${sChg >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                      {sChg >= 0 ? '+' : ''}{sChg.toFixed(2)}%
                    </span>
                  )}
                  {sAge && <span className="text-[9px] text-emerald-300/90">WS {sAge}</span>}
                </div>
              </div>
              <div className="flex items-center gap-2 text-[10px]">
                {lastSignalAlert && (
                  <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-400/40 font-black animate-pulse">
                    {lastSignalAlert}
                  </span>
                )}
                <span className={`px-2 py-0.5 rounded border font-black ${sseConnected ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35' : 'bg-slate-700/40 text-slate-400 border-white/10'}`}>
                  {sseConnected ? '⚡ 100ms LIVE STREAM' : 'CONNECTING STREAM...'}
                </span>
              </div>
            </div>
          );
        })()}

        {/* Mode Switcher: Auto Live vs Paper Trades */}
        <div className="flex items-center justify-between gap-3 flex-wrap pt-3 border-t border-white/10">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[10px] font-black text-slate-400 tracking-wider uppercase">Execution Mode:</span>
            <div className="inline-flex rounded-xl bg-black/40 p-1 border border-white/10">
              <button
                onClick={() => handleModeSwitch('paper')}
                disabled={busyKey === 'mode'}
                className={`px-3 py-1 rounded-lg text-xs font-black flex items-center gap-1.5 cursor-pointer transition-colors ${
                  activeMode === 'paper'
                    ? 'bg-purple-500/30 text-purple-200 border border-purple-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FlaskConical className="w-3.5 h-3.5" />
                PAPER TRADES
              </button>
              <button
                onClick={() => handleModeSwitch('live')}
                disabled={busyKey === 'mode'}
                className={`px-3 py-1 rounded-lg text-xs font-black flex items-center gap-1.5 cursor-pointer transition-colors ${
                  armedLive
                    ? 'bg-emerald-500/30 text-emerald-200 border border-emerald-400/50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                AUTO LIVE (ANGEL ONE)
              </button>
            </div>

            <button
              onClick={handleToggleAuto}
              disabled={busyKey === 'toggle'}
              className={`px-3 py-1.5 rounded-xl text-xs font-black border cursor-pointer transition-colors ${
                cfg?.enabled
                  ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400/50'
                  : 'bg-white/5 text-slate-300 border-white/15 hover:bg-white/10'
              }`}
            >
              {cfg?.enabled ? `● AUTO-TRADE ON (${activeMode.toUpperCase()})` : '○ AUTO-TRADE OFF'}
            </button>

            <button
              onClick={() => setConfigOpen(v => !v)}
              className="quantum-btn-ghost px-2.5 py-1.5 rounded-xl text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              Risk &amp; Lots ({lots}L · {cfg?.minAiScore ?? 80}+)
              {configOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {/* CoinDCX-style Auto Live & Paper Smart Execution Guard Toggles */}
            <button
              type="button"
              data-testid="fno-sniper-toggle"
              disabled={busyKey === 'patch'}
              onClick={() => void handlePatchConfig(
                { sniperMode: !sniperOn },
                !sniperOn ? '🎯 SNIPER ON — Angel WS live tick par instant entry + profit book active' : '🎯 SNIPER OFF — 20s/3s cycle active',
              )}
              className={`px-3 py-1.5 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1.5 shadow-md cursor-pointer ${
                sniperOn
                  ? 'border-fuchsia-400 bg-fuchsia-500/25 text-fuchsia-100 hover:bg-fuchsia-500/35 shadow-fuchsia-500/20'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="SNIPER — ON: Angel One WS live ticks par entry/exit turant fire hota hai"
            >
              🎯 {sniperOn ? 'SNIPER ON' : 'SNIPER OFF'}
            </button>
            <button
              type="button"
              data-testid="fno-sltrail-toggle"
              disabled={busyKey === 'patch'}
              onClick={() => void handlePatchConfig(
                { preTp1Trail: slTrailOn ? 'off' : 'enforce' },
                !slTrailOn ? '🔒 SL-TRAIL ON — Fee-breakeven & progressive profit lock active' : '🔓 SL-TRAIL OFF — trades initial SL par chalenge',
              )}
              className={`px-3 py-1.5 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md cursor-pointer ${
                slTrailOn
                  ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="SL-TRAIL — ON: green F&O trades fee-breakeven + profit-lock pe trail hote hain"
            >
              {slTrailOn ? '🔒 SL-TRAIL ON' : '🔓 SL-TRAIL OFF'}
            </button>
            <button
              type="button"
              data-testid="fno-apx-toggle"
              disabled={busyKey === 'patch'}
              onClick={() => void handlePatchConfig(
                { adverseProtectiveExit: apxOn ? 'shadow' : 'enforce' },
                !apxOn ? '🛡 APX ON — Adverse trend flip hone par red trade bounded loss me early cut hoga' : '⚪ APX OFF — observe only; trade SL tak ride karega',
              )}
              className={`px-3 py-1.5 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md cursor-pointer ${
                apxOn
                  ? 'border-rose-400 bg-rose-500/25 text-rose-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="APX (Adverse Protective Exit) — ON: opposite trend reversal par early bounded loss cut"
            >
              {apxOn ? '🛡 APX ON' : '⚪ APX OFF'}
            </button>
            <button
              type="button"
              data-testid="fno-ucflip-toggle"
              disabled={busyKey === 'patch'}
              onClick={() => void handlePatchConfig(
                { ucFlipReverse: !ucFlipOn },
                !ucFlipOn ? '🔁 UC-FLIP ON — Opposite STRONG index flip par close + reverse entry active' : '⚪ UC-FLIP OFF — close-only, automatic reverse band',
              )}
              className={`px-3 py-1.5 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md cursor-pointer ${
                ucFlipOn
                  ? 'border-violet-400 bg-violet-500/25 text-violet-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="UC-FLIP — ON: strong opposite CE/PE flip confirm hone par exit + auto reverse"
            >
              {ucFlipOn ? '🔁 UC-FLIP ON' : '⚪ UC-FLIP OFF'}
            </button>
          </div>

          <div className="flex items-center gap-3 text-[11px] font-mono text-slate-400">
            <span>Today: <b className="text-slate-200">{activeMode === 'live' ? (status?.liveEntriesToday ?? 0) : (status?.paperEntriesToday ?? 0)}/{cfg?.dailyMaxTrades ?? 6}</b></span>
            <span>Live P&amp;L: <b className={(status?.liveDayRealizedPnlINR ?? 0) >= 0 ? 'text-emerald-300' : 'text-red-300'}>{fmtInr(status?.liveDayRealizedPnlINR ?? 0)}</b></span>
            <span>Last Scan: <b className="text-slate-300">{timeAgo(status?.lastRunAt)}</b></span>
          </div>
        </div>

        {/* NSE F&O ONLY — Manual Per-Lot Profit Book Auto-Close Bar */}
        <div className="flex items-center justify-between gap-3 flex-wrap px-3 py-2.5 rounded-xl bg-emerald-950/25 border border-emerald-500/25 text-xs font-mono">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-black text-emerald-300 tracking-wide uppercase">
              💰 Manual Profit Book / Lot (Auto Live &amp; Paper):
            </span>
            <div className="flex items-center gap-1">
              <span className="text-slate-400 font-bold">₹</span>
              <input
                type="number"
                data-testid="fno-profit-book-input"
                min={0}
                max={100000}
                step={50}
                value={profitBookInput}
                onFocus={() => { profitEditingRef.current = true; }}
                onChange={e => setProfitBookInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleSaveProfitBook(); }}
                className="quantum-input w-24 px-2 py-1 rounded-lg text-xs font-black text-emerald-200"
              />
              <button
                type="button"
                data-testid="fno-profit-book-apply"
                disabled={busyKey === 'patch'}
                onClick={() => void handleSaveProfitBook()}
                className="px-2.5 py-1 rounded-lg text-[11px] font-black bg-emerald-500/25 hover:bg-emerald-500/35 text-emerald-100 border border-emerald-400/40 cursor-pointer"
              >
                Set Target
              </button>
            </div>
            <div className="flex items-center gap-1 flex-wrap">
              {[500, 600, 700, 1000, 0].map(preset => (
                <button
                  key={preset}
                  type="button"
                  disabled={busyKey === 'patch'}
                  onClick={() => void handleSaveProfitBook(preset)}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-black border cursor-pointer ${
                    profitBookAmt === preset
                      ? 'bg-emerald-500/30 text-emerald-100 border-emerald-400/60'
                      : 'bg-black/30 text-slate-400 border-white/10 hover:text-slate-200'
                  }`}
                >
                  {preset === 0 ? 'OFF' : `₹${preset}`}
                </button>
              ))}
            </div>
          </div>
          <span className="text-[10px] text-slate-300">
            {profitBookAmt > 0
              ? `Auto-close at +₹${profitBookAmt.toLocaleString('en-IN')}/lot · NIFTY (75): +${(profitBookAmt / 75).toFixed(2)} pts · SENSEX (20): +${(profitBookAmt / 20).toFixed(2)} pts`
              : 'Manual ₹/lot Profit Book OFF — trades exit via SL / T1 / T2 & Guards'}
          </span>
        </div>

        {status?.lastDecision?.reason && (
          <div className="text-[11px] font-mono bg-black/30 rounded-xl px-3 py-1.5 text-slate-300 flex items-center justify-between gap-2">
            <span>
              <b className="text-cyan-400">Engine Decision ({status.lastDecision.action}):</b> {status.lastDecision.reason}
              {status.lastDecision.contract ? ` · ${status.lastDecision.contract}` : ''}
            </span>
            <span className="text-[10px] text-slate-500">{timeAgo(status.lastDecision.at)}</span>
          </div>
        )}

        {showLiveModal && (
          <div className="bg-red-950/30 border border-red-500/40 rounded-xl p-3 space-y-2">
            <div className="flex items-center gap-2 text-xs font-black text-red-200">
              <AlertTriangle className="w-4 h-4 text-red-400" />
              ARM AUTO LIVE NSE/BSE F&amp;O EXECUTION (REAL CAPITAL VIA ANGEL ONE SMARTAPI)
            </div>
            <p className="text-[11px] text-slate-300 font-mono">
              Live mode sirf STRONG TRADE qualified (score ≥ 80 + fresh live NSE/BSE chain + Cost OK + non-conflicting Trend &amp; AI) setups par NFO/BFO real orders dalta hai. Type <b className="text-white">LIVE</b> below:
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                value={livePhrase}
                onChange={e => setLivePhrase(e.target.value)}
                placeholder="Type LIVE"
                className="quantum-input px-3 py-1.5 rounded-lg text-xs font-mono uppercase w-36"
              />
              <button
                onClick={handleConfirmLiveArm}
                disabled={busyKey === 'arm'}
                className="px-3 py-1.5 rounded-lg text-xs font-black bg-red-500/30 hover:bg-red-500/40 text-red-100 border border-red-400/50 cursor-pointer"
              >
                {busyKey === 'arm' ? 'Arming...' : 'Confirm & Arm LIVE'}
              </button>
              <button
                onClick={() => { setShowLiveModal(false); setLivePhrase(''); }}
                className="quantum-btn-ghost px-3 py-1.5 rounded-lg text-xs cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {configOpen && (
          <div className="bg-black/30 border border-white/10 rounded-xl p-3 space-y-3 text-xs font-mono">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Lots / Trade</span>
                <input type="number" min={1} max={25} value={draft.lotsPerTrade ?? 1}
                  onChange={e => setDraft(d => ({ ...d, lotsPerTrade: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Min AI Score</span>
                <input type="number" min={60} max={95} value={draft.minAiScore ?? 80}
                  onChange={e => setDraft(d => ({ ...d, minAiScore: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Max Notional ₹</span>
                <input type="number" min={1000} max={1000000} step={1000} value={draft.maxOrderNotionalINR ?? 25000}
                  onChange={e => setDraft(d => ({ ...d, maxOrderNotionalINR: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Manual Wallet ₹ (free margin)</span>
                <input type="number" min={0} max={10000000} step={500} value={draft.manualWalletINR ?? 0}
                  onChange={e => setDraft(d => ({ ...d, manualWalletINR: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Daily Max Loss ₹</span>
                <input type="number" min={500} max={500000} step={500} value={draft.dailyMaxLossINR ?? 5000}
                  onChange={e => setDraft(d => ({ ...d, dailyMaxLossINR: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Daily Max Trades</span>
                <input type="number" min={1} max={30} value={draft.dailyMaxTrades ?? 6}
                  onChange={e => setDraft(d => ({ ...d, dailyMaxTrades: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-slate-400 block">Cooldown (min)</span>
                <input type="number" min={1} max={120} value={draft.cooldownMin ?? 15}
                  onChange={e => setDraft(d => ({ ...d, cooldownMin: Number(e.target.value) }))}
                  className="quantum-input w-full px-2 py-1 rounded-lg" />
              </label>
            </div>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-4 flex-wrap text-[11px]">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={draft.underlyings?.NIFTY ?? true}
                    onChange={e => setDraft(d => ({ ...d, underlyings: { NIFTY: e.target.checked, SENSEX: d.underlyings?.SENSEX ?? true } }))} />
                  NIFTY Weekly (Tue)
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={draft.underlyings?.SENSEX ?? true}
                    onChange={e => setDraft(d => ({ ...d, underlyings: { NIFTY: d.underlyings?.NIFTY ?? true, SENSEX: e.target.checked } }))} />
                  SENSEX Weekly (Thu)
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={draft.requireStrongBoard ?? true}
                    onChange={e => setDraft(d => ({ ...d, requireStrongBoard: e.target.checked }))} />
                  Require Strong Board (auto)
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer" title="Paper testing only — LIVE always requires fresh live chain">
                  <input type="checkbox" checked={draft.allowPaperOnModelChain ?? false}
                    onChange={e => setDraft(d => ({ ...d, allowPaperOnModelChain: e.target.checked }))} />
                  Allow Paper on Model Chain
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer" title="OFF = SENSEX paper entries use normal minAiScore (no Bot Lab live-ready proof required)">
                  <input type="checkbox" checked={draft.sensexLiveReadyGate ?? true}
                    onChange={e => setDraft(d => ({ ...d, sensexLiveReadyGate: e.target.checked }))} />
                  SENSEX Live-Ready Gate
                </label>
              </div>
              <button
                onClick={handleSaveConfig}
                disabled={busyKey === 'savecfg'}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-400/35 font-black cursor-pointer"
              >
                {busyKey === 'savecfg' ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </div>
        )}

        {toast && (
          <div className={`px-3 py-2 rounded-xl text-xs font-mono font-bold border ${
            toast.ok ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35' : 'bg-red-500/15 text-red-200 border-red-500/35'
          }`}>
            {toast.text}
          </div>
        )}
      </div>

      {/* Angel One SmartAPI + Live WebSocket 2.0 Panel */}
      <AngelOnePanel
        status={angelStatus}
        compact
        onRefresh={() => loadAll(true)}
      />

      {/* NIFTY & SENSEX Real-Time Trend-Follow & Indicator Cards */}
      <div className="grid lg:grid-cols-2 gap-4">
        {board?.indices?.NIFTY && <IndexStructureCard idx={board.indices.NIFTY} liveSpotTick={liveTicks.NIFTY || null} />}
        {board?.indices?.SENSEX && <IndexStructureCard idx={board.indices.SENSEX} liveSpotTick={liveTicks.SENSEX || null} />}
      </div>

      <section className="space-y-2">
        <div className="flex items-center gap-2 text-xs font-bold">
          <span className="text-slate-300 mr-2">Index spot · not option premium</span>
          {['NIFTY','SENSEX'].map(sym => <button key={sym} aria-pressed={chartIndex === sym}
            className={`rounded-lg px-3 py-1.5 ${chartIndex === sym ? 'bg-cyan-400/15 text-cyan-300' : 'bg-slate-800 text-slate-400'}`}
            onClick={() => setChartIndex(sym)}>{sym}</button>)}
        </div>
        <CandleChart key={chartIndex} symbol={chartIndex} market="INDIA" indexSpot defaultTf="5m"
          ltp={board?.sessionOpen ? liveTicks[chartIndex]?.ltp : null}
          tickAt={liveTicks[chartIndex]?.clientReceivedAt} />
      </section>

      {/* STRONG TRADE BOARD */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-black text-white uppercase tracking-wide">
              STRONG TRADE BOARD ({board?.strongCount ?? 0} Strong / {board?.trades?.length ?? 0} Total)
            </h2>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] font-mono flex-wrap">
            {(['ALL', 'STRONG', 'CE', 'PE', 'NIFTY', 'SENSEX'] as const).map(f => (
              <button
                key={f}
                onClick={() => setFilterMode(f)}
                className={`px-2.5 py-1 rounded-lg font-bold border cursor-pointer ${
                  filterMode === f
                    ? 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40'
                    : 'bg-black/25 text-slate-400 border-white/10 hover:text-slate-200'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        {bothChop && (
          <div className="quantum-panel rounded-2xl px-4 py-3 border border-amber-500/35 bg-amber-500/[0.06] text-xs font-mono text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>Market abhi SIDEWAYS / CHOP regime me hai — jab tak SuperTrend 5m/15m + ADX directional breakout nahi deta, Option Buying se bachein (theta decay risk high).</span>
          </div>
        )}

        {loading && !board && (
          <div className="quantum-panel rounded-2xl p-8 text-center text-xs font-mono text-slate-400">
            Scanning NIFTY &amp; SENSEX 5m/15m SuperTrend, ADX, EMA, SMC + 25-Strategy Playbook + Option Chains...
          </div>
        )}

        {!loading && visibleTrades.length === 0 && (
          <div className="quantum-panel rounded-2xl p-6 text-center text-xs font-mono text-slate-400">
            No {filterMode !== 'ALL' ? `${filterMode} ` : ''}weekly NIFTY / SENSEX setups right now (Market {bothChop ? 'in Sideways Chop — protect capital' : 'waiting clear trend break'}). Click Rescan or switch filter to ALL.
          </div>
        )}

        <div className="grid gap-3">
          {visibleTrades.map(card => (
            <StrongTradeCard
              key={card.name}
              card={card}
              liveTick={lookupContractTick(liveTicks, card)}
              liveSpotTick={liveTicks[card.symbol] || null}
              lots={lots}
              angelConnected={!!status?.angelConnected}
              armedLive={armedLive}
              busyKey={busyKey}
              onExecute={handleExecuteCard}
            />
          ))}
        </div>
      </div>

      {/* Live & Paper F&O Active Trades Book */}
      <div className="grid lg:grid-cols-2 gap-4">
        <div className="quantum-panel rounded-2xl p-4 space-y-2 border border-emerald-500/20">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black text-emerald-300 uppercase tracking-wider">⚡ Live Angel One F&amp;O Open ({liveOpen.length})</span>
            <span className="text-[10px] font-mono text-slate-400">Day Realized: {fmtInr(status?.liveDayRealizedPnlINR ?? 0)}</span>
          </div>
          {liveOpen.length === 0 ? (
            <div className="py-4 text-center text-[11px] font-mono text-slate-500">No open LIVE F&amp;O positions</div>
          ) : (
            <div className="space-y-2">
              {liveOpen.map(p => {
                const ws = lookupContractTick(liveTicks, p);
                const ltp = ws?.ltp ?? p.lastLtp ?? p.entryPrice;
                const isWs = Boolean(ws?.ltp) || p.tickSource === 'angel-ws' || p.tickSource === 'angel-ltp';
                const tickAt = ws?.clientReceivedAt ?? ws?.receivedAt;
                const tickAge = tickAt ? fmtAge(Math.max(0, Date.now() - tickAt)) : (p.tickAgeMs != null ? fmtAge(p.tickAgeMs) : null);
                const unreal = (ltp - p.entryPrice) * p.qty;
                const srcLabel = (ws?.source === 'angel-ltp' || (!ws?.ltp && p.tickSource === 'angel-ltp')) ? 'ANGEL LTP' : 'ANGEL WS';
                return (
                  <div key={p.id} className="bg-black/30 rounded-xl p-2.5 text-[11px] font-mono flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <div className="font-black text-white flex items-center gap-1.5 flex-wrap">
                        <span>{p.tradingSymbol}</span>
                        <span className="text-slate-400">({p.lots}L · {p.qty})</span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${
                          isWs
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                            : 'bg-slate-700/40 text-slate-300 border-white/10'
                        }`}>
                          {isWs ? `⚡ ${srcLabel}${tickAge ? ` · ${tickAge}` : ''}` : 'LAST/REST'}
                        </span>
                      </div>
                      <div className="text-slate-400">
                        Entry {fmtInr(p.entryPrice)} · LTP <b className="text-cyan-300">{fmtInr(ltp)}</b> · SL <b className="text-red-300">{fmtInr(p.sl)}</b> · T2 <b className="text-emerald-300">{fmtInr(p.target2)}</b>
                        {profitBookAmt > 0 && (
                          <span className="ml-2 text-emerald-300/90">
                            · Book {fmtInr((ltp - p.entryPrice) * (p.lotSize || 1))}/{fmtInr(profitBookAmt)} per lot
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-500">{p.slNote || (p.slOrderId ? `SL Order #${p.slOrderId}` : 'Watcher active')}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`font-black ${unreal >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>{fmtInr(unreal)}</span>
                      <button
                        onClick={() => handleCloseLive(p.id)}
                        disabled={busyKey === `close-live:${p.id}`}
                        className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/35 text-red-200 border border-red-400/35 font-bold cursor-pointer"
                      >
                        Square Off
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="quantum-panel rounded-2xl p-4 space-y-2 border border-purple-500/20">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black text-purple-300 uppercase tracking-wider">🧪 Paper Weekly F&amp;O Open ({paperOpen.length})</span>
            <span className="text-[10px] font-mono text-slate-400">Closed today: {status?.paperClosedToday?.length ?? 0}</span>
          </div>
          {paperOpen.length === 0 ? (
            <div className="py-4 text-center text-[11px] font-mono text-slate-500">No open PAPER F&amp;O trades</div>
          ) : (
            <div className="space-y-2">
              {paperOpen.map((t) => {
                const id = Number(t.id);
                const label = String(t.label || t.symbol || '');
                const tradingSymbol = String(t.tradingSymbol || (t.sourceMeta as { tradingSymbol?: string } | undefined)?.tradingSymbol || '');
                const entry = Number(t.entry || 0);
                const ws = lookupContractTick(liveTicks, {
                  symbol: String(t.symbol || ''),
                  tradingSymbol: tradingSymbol || null,
                  underlying: String(t.underlying || ''),
                  expiry: String(t.expiry || ''),
                  strike: Number(t.strike || 0),
                  optType: String(t.optType || ''),
                });
                const ltp = ws?.ltp ?? Number(t.lastPrice ?? entry);
                const isWs = Boolean(ws?.ltp) || t.tickSource === 'angel-ws' || t.tickSource === 'angel-ltp';
                const srcLabel = (ws?.source === 'angel-ltp' || (!ws?.ltp && t.tickSource === 'angel-ltp')) ? 'ANGEL LTP' : 'ANGEL WS';
                const tickAt = ws?.clientReceivedAt ?? ws?.receivedAt;
                const tickAge = tickAt
                  ? fmtAge(Math.max(0, Date.now() - tickAt))
                  : (t.tickAgeMs != null ? fmtAge(Number(t.tickAgeMs)) : null);
                const qty = Number(t.qty || 1);
                const lotSize = Number(t.lotSize || 1);
                const unreal = (ltp - entry) * qty * lotSize;
                return (
                  <div key={id} className="bg-black/30 rounded-xl p-2.5 text-[11px] font-mono flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <div className="font-black text-white flex items-center gap-1.5 flex-wrap">
                        <span>{label}</span>
                        <span className="text-slate-400">({qty}×{lotSize})</span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${
                          isWs
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                            : 'bg-slate-700/40 text-slate-300 border-white/10'
                        }`}>
                          {isWs ? `⚡ ${srcLabel}${tickAge ? ` · ${tickAge}` : ''}` : 'CHAIN/MODEL'}
                        </span>
                      </div>
                      <div className="text-slate-400">
                        Entry {fmtInr(entry)} · LTP <b className="text-cyan-300">{fmtInr(ltp)}</b> · SL <b className="text-red-300">{fmtInr(Number(t.stopLoss))}</b> · T2 <b className="text-emerald-300">{fmtInr(Number(t.target2))}</b>
                        {profitBookAmt > 0 && (
                          <span className="ml-2 text-emerald-300/90">
                            · Book {fmtInr((ltp - entry) * lotSize)}/{fmtInr(profitBookAmt)} per lot
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`font-black ${unreal >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>{fmtInr(unreal)}</span>
                      <button
                        onClick={() => handleClosePaper(id)}
                        disabled={busyKey === `close-paper:${id}`}
                        className="px-2.5 py-1 rounded-lg bg-purple-500/20 hover:bg-purple-500/35 text-purple-200 border border-purple-400/35 font-bold cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Live Option Chain Quick Inspector */}
      <div className="quantum-panel rounded-2xl border border-white/10 overflow-hidden">
        <button
          onClick={() => setChainOpen(o => !o)}
          className="w-full px-4 py-3 flex items-center justify-between text-xs font-black text-slate-200 hover:bg-white/[0.02] cursor-pointer"
        >
          <span>📊 NIFTY &amp; SENSEX Weekly Option Chain Snapshot (ATM ± 6 Strikes)</span>
          <span className="text-slate-400">{chainOpen ? '▾' : '▸'}</span>
        </button>
        {chainOpen && (
          <div className="px-4 pb-4 space-y-3 border-t border-white/5 pt-3">
            <div className="flex items-center gap-2">
              {(['NIFTY', 'SENSEX'] as const).map(sym => (
                <button
                  key={sym}
                  onClick={() => setChainSym(sym)}
                  className={`px-3 py-1 rounded-lg text-xs font-black border cursor-pointer ${
                    chainSym === sym ? 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40' : 'bg-black/30 text-slate-400 border-white/10'
                  }`}
                >
                  {sym}
                </button>
              ))}
              {(() => {
                const spotTick = liveTicks[chainSym];
                const spotAt = spotTick?.clientReceivedAt ?? spotTick?.receivedAt ?? 0;
                const spotLive = spotTick?.ltp && Date.now() - spotAt <= 60_000;
                const dispSpot = spotLive ? spotTick.ltp : chainData?.spot;
                return chainData?.expiry ? (
                  <span className="text-[11px] font-mono text-slate-400 ml-2">
                    Expiry: {chainData.expiry} · Spot {fmtNum(dispSpot)}{' '}
                    {spotLive && <span className="text-emerald-400 font-bold">⚡ WS</span>}
                  </span>
                ) : null;
              })()}
            </div>
            {chainData?.rows && chainData.rows.length > 0 && (() => {
              const spotTick = liveTicks[chainSym];
              const spotAt = spotTick?.clientReceivedAt ?? spotTick?.receivedAt ?? 0;
              const liveSpot = (spotTick?.ltp && Date.now() - spotAt <= 60_000)
                ? spotTick.ltp
                : (chainData.spot || 0);
              const nowMs = Date.now();
              return (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono">
                  <thead>
                    <tr className="border-b border-white/10 text-[10px] text-slate-500">
                      <th className="py-1 px-2 text-right">Call OI</th>
                      <th className="py-1 px-2 text-right">Call IV</th>
                      <th className="py-1 px-2 text-right text-emerald-300">CE LTP</th>
                      <th className="py-1 px-2 text-center">STRIKE</th>
                      <th className="py-1 px-2 text-left text-red-300">PE LTP</th>
                      <th className="py-1 px-2 text-left">Put IV</th>
                      <th className="py-1 px-2 text-left">Put OI</th>
                    </tr>
                  </thead>
                  <tbody>
                    {chainData.rows.map(r => {
                      const ceTick = lookupContractTick(liveTicks, { underlying: chainSym, expiry: chainData.expiry, strike: r.strike, optType: 'CE' });
                      const peTick = lookupContractTick(liveTicks, { underlying: chainSym, expiry: chainData.expiry, strike: r.strike, optType: 'PE' });
                      const ceWs = ceTick?.ltp && (nowMs - (ceTick.clientReceivedAt ?? ceTick.receivedAt ?? 0)) <= 60_000;
                      const peWs = peTick?.ltp && (nowMs - (peTick.clientReceivedAt ?? peTick.receivedAt ?? 0)) <= 60_000;
                      const cePx = ceWs ? ceTick.ltp : r.callLTP;
                      const pePx = peWs ? peTick.ltp : r.putLTP;
                      return (
                      <tr key={r.strike} className={`border-b border-white/5 ${Math.abs(r.strike - liveSpot) < (chainSym === 'SENSEX' ? 100 : 50) ? 'bg-cyan-500/10' : ''}`}>
                        <td className="py-1 px-2 text-right text-slate-400">{r.callOI ? `${(r.callOI / 1000).toFixed(0)}k` : '—'}</td>
                        <td className="py-1 px-2 text-right text-slate-500">{r.callIV != null ? `${r.callIV.toFixed(1)}%` : '—'}</td>
                        <td className="py-1 px-2 text-right font-bold text-emerald-300">
                          {cePx != null ? fmtInr(cePx) : '—'}
                          {ceWs && <span className="ml-1 text-[9px] text-emerald-400" title="Angel One WS live">⚡</span>}
                        </td>
                        <td className="py-1 px-2 text-center font-black text-white">{r.strike}</td>
                        <td className="py-1 px-2 text-left font-bold text-red-300">
                          {pePx != null ? fmtInr(pePx) : '—'}
                          {peWs && <span className="ml-1 text-[9px] text-emerald-400" title="Angel One WS live">⚡</span>}
                        </td>
                        <td className="py-1 px-2 text-left text-slate-500">{r.putIV != null ? `${r.putIV.toFixed(1)}%` : '—'}</td>
                        <td className="py-1 px-2 text-left text-slate-400">{r.putOI ? `${(r.putOI / 1000).toFixed(0)}k` : '—'}</td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              );
            })()}
          </div>
        )}
      </div>

      {(status?.events?.length || 0) > 0 && (
        <div className="quantum-panel rounded-2xl p-4 space-y-2 border border-white/10">
          <div className="text-xs font-black text-slate-300 uppercase tracking-wider">📝 NSE F&amp;O Execution &amp; Watcher Event Log</div>
          <div className="max-h-48 overflow-y-auto space-y-1 text-[11px] font-mono">
            {(status?.events || []).slice(0, 15).map((ev, i) => (
              <div key={`${ev.at}-${i}`} className="flex items-center justify-between gap-2 bg-black/25 rounded-lg px-2.5 py-1">
                <span className="text-slate-300">
                  <span className="text-cyan-400 font-bold">[{ev.kind}]</span> {ev.contract || ev.symbol} — {ev.reason}
                  {ev.pnlINR != null ? ` (${fmtInr(ev.pnlINR)})` : ''}
                </span>
                <span className="text-[10px] text-slate-500 shrink-0">{timeAgo(ev.at)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <LuxAlgoQuantPanel desk="INDIA" />

      <PaperTradePanel desk="INDIA" livePrices={paperLivePrices} refreshKey={paperRefreshKey} />
    </div>
  );
}

export default NseFnoTab;
