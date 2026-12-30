// ============================================================
// src/components/tabs/PremiumCandleTab.tsx — PREMIUM CANDLE DESK
// ------------------------------------------------------------
// NIFTY / SENSEX ATM option premium candles (Angel One SmartAPI
// historical 5m) scored for bullish / bearish strong signals.
// Plan is on the premium, not spot.
//
// Monetery-terminal port (server/ai/premiumFlow.js):
//   • Options Order Flow — per-strike OI Δ + premium move
//     buildup labels (CE/PE ladder, PCR, Max Pain, OI walls)
//   • OI Spurts — relative OI movers
//   • F&O Heatmap — day-% tiles
//   • Scalper V3 — 5m VWAP/EMA/RSI + PCR gate
//   • Strong Signals — wired to the NSE F&O engine board
//     (/api/ai/nse-fno/board) with paper/live execution.
// ============================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RefreshCw, Zap, ShieldCheck, AlertTriangle, TrendingUp, TrendingDown,
  Activity, CheckCircle2, XCircle, Wifi, WifiOff, Gauge, Flame, Map,
  ArrowUpCircle, ArrowDownCircle, CandlestickChart,
} from 'lucide-react';
import { apiFetch, getProxyBase } from '../../utils/api';
import type {
  NseFnoBoardCandidate, PremiumFlowPayload, OiSpurtsPayload,
  PremiumCandlesPayload, PremiumCandleSignal, HeatmapPayload, ScalperV3Payload,
} from '../aitrading/types';

type Layer = { id: string; ok: boolean; pts?: number; maxPts?: number; label: string };
type Leg = {
  optType: 'CE' | 'PE';
  available?: boolean;
  reason?: string;
  score?: number;
  grade?: string;
  direction?: string;
  strike?: number;
  expiry?: string;
  tfMin?: number;
  entry?: number | null;
  sl?: number | null;
  t1?: number | null;
  t2?: number | null;
  lastBar?: { time: number; open: number; high: number; low: number; close: number; volume: number; live?: boolean } | null;
  layers?: Layer[];
  indicators?: Record<string, number | string | null>;
  bars?: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number; live?: boolean }>;
  missing?: Array<{ id: string; label: string; lostPts: number; maxPts: number }>;
  ptsToStrong?: number;
  signalState?: 'STRONG' | 'NEAR' | 'NO';
  blockedBy?: string[];
  live?: boolean;
  liveAt?: number | null;
};

type Signal = {
  direction: 'BULLISH' | 'BEARISH';
  leg: 'BUY CE' | 'BUY PE';
  strike: number;
  expiry: string;
  score: number;
  grade: string;
  pakka: boolean;
  spotBias: string;
  spot: number;
  entry: number | null;
  sl: number | null;
  t1: number | null;
  t2: number | null;
  rr: number;
  reasons: string[];
  regimeBlocked?: boolean;
  regime?: string;
  indicators?: Record<string, number | string | null>;
  atr?: number | null;
  lastBar?: { time: number; open: number; high: number; low: number; close: number; volume: number } | null;
};

type DeskRow = {
  symbol: string;
  available: boolean;
  reason?: string;
  spot?: number;
  expiry?: string | null;
  strike?: number;
  spotBias?: { bias: number; detail: string; spot?: number | null };
  legs: Leg[];
  signal: Signal | null;
};

type PremiumBoard = {
  ok: boolean;
  source: string;
  angelFeed: boolean;
  marketOpen: boolean;
  historicalThrottled?: boolean;
  historicalCooldownSecs?: number;
  generatedAt: string;
  desks: DeskRow[];
  signals: Signal[];
  strongCount: number;
  regime?: { ok: boolean; regime: string; er10: number | null; vix: number | null; vixChg5: number | null; allowStrong: boolean; checks: string[] } | null;
};

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return Number(v).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtInr(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n < 0 ? '-' : ''}₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
function fmtL(v: number | null | undefined): string {
  const a = Math.abs(Number(v) || 0);
  return `${a >= 1e7 ? (a / 1e7).toFixed(2) + 'Cr' : a >= 1e5 ? (a / 1e5).toFixed(1) + 'L' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : String(Math.round(a))}`;
}
const sgnPct = (p: number | null | undefined): string =>
  (p == null || !Number.isFinite(p)) ? '—' : `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
const pctCls = (p: number | null | undefined) => (p == null || !Number.isFinite(p)) ? 'text-slate-400' : p > 0 ? 'text-emerald-400' : p < 0 ? 'text-red-400' : 'text-slate-400';
function heatColor(p: number): string {
  const t = Math.min(Math.abs(p) / 6, 1);
  return p >= 0 ? `rgba(${30 - 20 * t},${185 - 30 * t},${95 - 20 * t},${0.35 + 0.55 * t})`
    : `rgba(215,55,80,${0.35 + 0.55 * t})`;
}
async function fetchJson<T>(path: string, timeoutMs = 20000): Promise<T> {
  const r = await apiFetch(`${getProxyBase()}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({} as T));
  if (!r.ok) {
    // Server errors are { error: { message, correlationId } } — unwrap it so
    // the UI shows the real reason (e.g. rate-limit) instead of "[object Object]".
    const e = (j as { error?: { message?: string } | string })?.error;
    throw new Error(typeof e === 'string' ? e : e?.message || `HTTP ${r.status}`);
  }
  return j as T;
}

/** Time until the next bar close for a given TF (epoch-aligned, IST close for 1d). */
function barCountdown(tf: string): string {
  const nowMs = Date.now();
  if (tf === '1d') {
    const ist = new Date(nowMs + 19_800_000);
    const curSec = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
    const closeSec = 15 * 3600 + 30 * 60;
    const diff = curSec < closeSec ? closeSec - curSec : 0;
    if (diff === 0) return 'next session 09:15 IST';
    const hh = Math.floor(diff / 3600);
    const mm = Math.floor((diff % 3600) / 60);
    return `session close: ${hh}h ${String(mm).padStart(2, '0')}m`;
  }
  const mins = tf === '1' ? 1 : tf === '5' ? 5 : tf === '15' ? 15 : tf === '60' ? 60 : 5;
  const periodSec = mins * 60;
  const secLeft = periodSec - (Math.floor(nowMs / 1000) % periodSec);
  const mm = Math.floor(secLeft / 60);
  const ss = secLeft % 60;
  return `next bar: ${mm}m ${String(ss).padStart(2, '0')}s`;
}

function LiveBadge({ live, liveAt }: { live?: boolean; liveAt?: number | null }) {
  if (!live) return <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-500/15 text-slate-400 border border-slate-500/30">LAST CLOSED BAR</span>;
  return (
    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 flex items-center gap-1">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" /> LIVE {liveAt ? fmtTime(liveAt) : ''}
    </span>
  );
}

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' });
  } catch { return '—'; }
}

type CandleBar = { time: number; open: number; high: number; low: number; close: number; volume: number; live?: boolean };

function PremiumChart({ bars, plan }: { bars: CandleBar[]; plan: Leg }) {
  const ref = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<string>('');
  useEffect(() => {
    if (!bars || bars.length < 2) return;
    const W = 720, H = 220, PAD = 8;
    const highs = bars.map((b) => b.high), lows = bars.map((b) => b.low);
    const min = Math.min(...lows, plan.sl ?? Infinity);
    const max = Math.max(...highs, plan.t2 ?? -Infinity);
    const span = Math.max(max - min, 1e-9) * 1.06;
    const y = (v: number) => H - PAD - ((v - min) / span) * (H - 2 * PAD);
    const step = (W - 2 * PAD) / Math.max(1, bars.length - 1);
    const w = Math.max(2, step * 0.62);
    let parts = '';
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const x = PAD + i * step;
      const up = b.close >= b.open;
      const col = up ? '#22c55e' : '#ef4444';
      const isLive = b.live === true;
      parts += `<line x1="${x}" y1="${y(b.high)}" x2="${x}" y2="${y(b.low)}" stroke="${col}" stroke-width="1"/>`;
      parts += isLive
        ? `<rect x="${x - w / 2}" y="${y(Math.max(b.open, b.close))}" width="${w}" height="${Math.max(1, Math.abs(y(b.open) - y(b.close)))}" fill="none" stroke="${col}" stroke-width="1.5" stroke-dasharray="2 2"/>`
        : `<rect x="${x - w / 2}" y="${y(Math.max(b.open, b.close))}" width="${w}" height="${Math.max(1, Math.abs(y(b.open) - y(b.close)))}" fill="${col}"/>`;
    }
    const hline = (v: number | null | undefined, col: string, label: string) => {
      if (v == null || !Number.isFinite(v)) return '';
      return `<line x1="${PAD}" y1="${y(v)}" x2="${W - PAD}" y2="${y(v)}" stroke="${col}" stroke-width="1" stroke-dasharray="4 3"/><text x="${W - PAD - 2}" y="${y(v) - 3}" fill="${col}" font-size="10" text-anchor="end">${label} ${fmtNum(v)}</text>`;
    };
    const liveTag = bars.length > 0 && bars[bars.length - 1].live === true
      ? `<text x="${W - PAD - 2}" y="${PAD + 10}" fill="#22c55e" font-size="10" text-anchor="end">● LIVE FORMING</text>` : '';
    setSvg(`<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Premium candles">${parts}${hline(plan.t2, '#f59e0b', 'T2')}${hline(plan.t1, '#22c55e', 'T1')}${hline(plan.sl, '#ef4444', 'SL')}${liveTag}</svg>`);
  }, [bars, plan]);
  return <div ref={ref} dangerouslySetInnerHTML={{ __html: svg }} />;
}

function LegCard({ leg, symbol }: { leg: Leg; symbol: string }) {
  const isBull = leg.direction === 'BULLISH';
  const gradeColor = leg.grade === 'STRONG' ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
    : leg.grade === 'WATCH' ? 'text-amber-400 border-amber-500/40 bg-amber-500/10'
    : 'text-slate-400 border-slate-500/30 bg-slate-500/10';
  const stateBadge = leg.signalState === 'STRONG' ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">STRONG ✓</span>
    : leg.signalState === 'NEAR' ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">NEAR — {leg.ptsToStrong} PTS</span>
    : <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-slate-500/15 text-slate-400 border border-slate-500/30">NO SIGNAL</span>;
  return (
    <div className="quantum-panel p-4 flex flex-col gap-3 min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`text-sm font-bold ${isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
            {isBull ? <TrendingUp size={16} className="inline" /> : <TrendingDown size={16} className="inline" />}
            {isBull ? 'BULLISH' : 'BEARISH'} — BUY {leg.optType}
          </span>
          <span className={`text-[11px] font-bold px-2 py-0.5 rounded border ${gradeColor}`}>
            {leg.grade ?? '—'} {leg.score ?? ''} / 110
          </span>
          {stateBadge}
        </div>
        <span className="flex items-center gap-2 text-xs text-slate-500">
          <LiveBadge live={leg.live} liveAt={leg.liveAt} />
          {symbol} {leg.strike ?? '—'} {leg.expiry ?? ''} · {leg.tfMin ?? 5}m premium · {barCountdown(String(leg.tfMin ?? 5))}
        </span>
      </div>
      {leg.available ? (
        <>
          <div className="grid grid-cols-4 gap-2 text-center">
            <div><div className="text-[10px] text-slate-500">ENTRY {leg.live ? '(LIVE LTP)' : ''}</div><div className="font-mono font-bold">{fmtNum(leg.entry)}</div></div>
            <div><div className="text-[10px] text-rose-400">SL</div><div className="font-mono font-bold text-rose-400">{fmtNum(leg.sl)}</div></div>
            <div><div className="text-[10px] text-emerald-400">T1</div><div className="font-mono font-bold text-emerald-400">{fmtNum(leg.t1)}</div></div>
            <div><div className="text-[10px] text-amber-400">T2</div><div className="font-mono font-bold text-amber-400">{fmtNum(leg.t2)}</div></div>
          </div>
          <div className="text-[11px] text-slate-500">
            Last premium bar {fmtTime(leg.lastBar?.time)} · close {fmtNum(leg.lastBar?.close)}
            {typeof leg.indicators?.rsi === 'number' ? ` · RSI ${fmtNum(leg.indicators.rsi, 0)}` : ''}
            {typeof leg.indicators?.adx === 'number' ? ` · ADX ${fmtNum(leg.indicators.adx, 0)}` : ''}
            {typeof leg.indicators?.supertrend === 'number' ? ` · ST ${leg.indicators.supertrend > 0 ? '↑' : '↓'}` : ''}
            {typeof leg.indicators?.atr === 'number' ? ` · ATR ${fmtNum(leg.indicators.atr)}` : ''}
            {typeof leg.indicators?.vwap === 'number' ? ` · VWAP ${fmtNum(leg.indicators.vwap)}` : ''}
          </div>
          {(leg.blockedBy?.length ?? 0) > 0 && leg.signalState !== 'STRONG' && (
            <div className="text-[11px] font-mono px-2 py-1.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-200">
              ⛔ BLOCKED: {leg.blockedBy!.join(' · ')}
            </div>
          )}
          <div className="space-y-1">
            {(leg.layers ?? []).map((l) => (
              <div key={l.id} className={`flex items-start gap-2 text-xs ${l.ok ? 'text-emerald-300/90' : 'text-slate-500'}`}>
                {l.ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0 text-slate-600" />}
                <span className="flex-1">{l.label}</span>
                {l.maxPts != null && <span className="font-mono text-[10px] shrink-0">{l.pts ?? 0}/{l.maxPts}</span>}
              </div>
            ))}
          </div>
          {Array.isArray(leg.bars) && leg.bars.length >= 2 && (
            <div className="rounded border border-slate-700/40 p-1"><PremiumChart bars={leg.bars} plan={leg} /></div>
          )}
        </>
      ) : (
        <div className="flex items-center gap-2 text-amber-300 text-sm">
          <AlertTriangle size={16} /> {leg.reason ?? 'Premium data unavailable'}
        </div>
      )}
    </div>
  );
}

export default function PremiumCandleTab() {
  const [board, setBoard] = useState<PremiumBoard | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Monetery-port sections (premiumFlow.js) — symbol follows the
  // first desk in the board (NIFTY by default), user can switch.
  const [symbol, setSymbol] = useState<string>('NIFTY');
  const [flow, setFlow] = useState<PremiumFlowPayload | null>(null);
  const [spurts, setSpurts] = useState<OiSpurtsPayload | null>(null);
  const [heat, setHeat] = useState<HeatmapPayload | null>(null);
  const [scalper, setScalper] = useState<ScalperV3Payload | null>(null);
  const [fnoBoard, setFnoBoard] = useState<NseFnoBoardCandidate[] | null>(null);
  const [selStrike, setSelStrike] = useState<number | null>(null);
  const [selSide, setSelSide] = useState<'CE' | 'PE'>('CE');
  const [pcTf, setPcTf] = useState<string>('5');
  const [prem, setPrem] = useState<PremiumCandlesPayload | null>(null);
  const [premErr, setPremErr] = useState<string | null>(null);
  const [premLoading, setPremLoading] = useState(false);
  const [execBusy, setExecBusy] = useState<string | null>(null);
  const [execToast, setExecToast] = useState<{ ok: boolean; msg: string } | null>(null);
  const aliveRef = useRef(true);
  const selStrikeRef = useRef<number | null>(null);
  const premLoadingRef = useRef(false);
  selStrikeRef.current = selStrike;
  premLoadingRef.current = premLoading;
  const strike = selStrike ?? flow?.atm ?? null;

  const loadExtras = useCallback(async () => {
    const [f, s, h, sc, b] = await Promise.allSettled([
      fetchJson<PremiumFlowPayload>(`/api/ai/premium/flow?symbol=${symbol}`),
      fetchJson<OiSpurtsPayload>(`/api/ai/premium/oi-spurts?symbol=${symbol}`),
      fetchJson<HeatmapPayload>('/api/ai/premium/heatmap'),
      fetchJson<ScalperV3Payload>(`/api/ai/premium/scalper?symbol=${symbol}`),
      fetchJson<{ strongTrades: NseFnoBoardCandidate[]; trades: NseFnoBoardCandidate[] }>('/api/ai/nse-fno/board', 45000),
    ]);
    if (!aliveRef.current) return;
    if (f.status === 'fulfilled') { setFlow(f.value); if (selStrikeRef.current == null && f.value.atm) setSelStrike(f.value.atm); }
    if (s.status === 'fulfilled') setSpurts(s.value);
    if (h.status === 'fulfilled') setHeat(h.value);
    if (sc.status === 'fulfilled') setScalper(sc.value);
    if (b.status === 'fulfilled') setFnoBoard(b.value.strongTrades?.length ? b.value.strongTrades : (b.value.trades ?? []));
  }, [symbol]);

  useEffect(() => {
    aliveRef.current = true;
    if (!flow || strike == null) { setPrem(null); setPremErr(null); return; }
    setPremLoading(true); setPremErr(null);
    fetchJson<PremiumCandlesPayload>(`/api/ai/premium/candles?symbol=${symbol}&expiry=${encodeURIComponent(flow.expiry)}&strike=${strike}&side=${selSide}&interval=${pcTf}`, 30000)
      .then((p) => { if (aliveRef.current) setPrem(p); })
      .catch((e: Error) => { if (aliveRef.current) { setPrem(null); setPremErr(e.message); } })
      .finally(() => { if (aliveRef.current) setPremLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, flow?.expiry, strike, selSide, pcTf]);

  const executeCard = useCallback(async (card: NseFnoBoardCandidate, mode: 'paper' | 'live') => {
    if (mode === 'live' && typeof window !== 'undefined') {
      const ok = window.confirm(`Place REAL Angel One LIVE order (1 lot) for ${card.name}?`);
      if (!ok) return;
    }
    setExecBusy(`${mode}:${card.name}`);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/nse-fno/execute`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, candidateName: card.name, symbol: card.symbol, optType: card.type, strike: card.strike, lots: 1, confirmPhrase: mode === 'live' ? 'LIVE' : undefined }),
      });
      const j = await r.json().catch(() => ({} as { ok?: boolean; error?: string }));
      if (!r.ok || !j.ok) {
        setExecToast({ ok: false, msg: j.error || `${mode.toUpperCase()} execution failed` });
      } else {
        setExecToast({ ok: true, msg: `${mode === 'live' ? '⚡ LIVE ORDER FILLED' : '🧪 PAPER TRADE OPENED'}: ${card.name}` });
        setTimeout(() => setExecToast(null), 6000);
      }
    } catch (e) { setExecToast({ ok: false, msg: e instanceof Error ? e.message : 'Execution error' }); }
    finally { setExecBusy(null); }
  }, []);

  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(Date.now());
  const load = useCallback(async (fresh = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/premium/board${fresh ? '?fresh=1' : ''}`, { signal: ctrl.signal });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) {
        // Error envelope ({ error: { message } }) — never render it as a board.
        throw new Error(j?.error?.message || j?.message || `Premium board HTTP ${r.status}`);
      }
      if (ctrl.signal.aborted) return;
      setBoard(j);
      setError(null);
      setLastUpdated(Date.now());
    } catch (e: unknown) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      setError(e instanceof Error ? e.message : 'Premium board load failed');
    } finally {
      setLoading(false);
    }
    void loadExtras();
  }, [loadExtras]);

  // Ultra-fast polling: 8s while the market is open (server board TTL is
  // 15s open / 60s closed, and the WS live overlay moves the forming bar
  // underneath), 45s when closed. The any-contract premium refetches
  // every 5s so its live LTP / forming candle stays current.
  useEffect(() => {
    aliveRef.current = true;
    load(false);
    const clock = setInterval(() => setNowTick(Date.now()), 1000);
    let t: number | undefined;
    const restart = () => {
      clearInterval(t);
      t = setInterval(() => { if (!document.hidden) load(false); }, board?.marketOpen ? 8_000 : 45_000) as unknown as number;
    };
    restart();
    return () => { aliveRef.current = false; clearInterval(clock); clearInterval(t); abortRef.current?.abort(); };
  }, [load, board?.marketOpen]);

  const flowExpiry = flow?.expiry ?? null;
  useEffect(() => {
    if (!flowExpiry || strike == null || pcTf === '1d') return;
    const id = setInterval(() => {
      if (document.hidden || premLoadingRef.current) return;
      fetchJson<PremiumCandlesPayload>(`/api/ai/premium/candles?symbol=${symbol}&expiry=${encodeURIComponent(flowExpiry)}&strike=${strike}&side=${selSide}&interval=${pcTf}`, 20000)
        .then((p) => { if (aliveRef.current) setPrem(p); })
        .catch(() => { /* keep last good candles on a transient blip */ });
    }, 5_000);
    return () => clearInterval(id);
  }, [symbol, flowExpiry, strike, selSide, pcTf]);

  return (
    <div className="space-y-4">
      <div className="quantum-panel p-4 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-bold flex items-center gap-2">
            <Gauge size={18} className="text-emerald-400" /> Premium Candle Desk
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Angel One premium candles (ATM CE / PE, weekly expiry) — 5m candle quality + EMA ribbon + SuperTrend + RSI/ADX/VWAP + displacement. Plan is on the premium.
            Neeche: Monetery port — option order flow, OI spurts, F&O heatmap, Scalper V3 + NSE F&O engine strong signals.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {board && (
            <span className={`text-xs flex items-center gap-1.5 ${board.angelFeed ? 'text-emerald-400' : 'text-amber-400'}`}>
              {board.angelFeed ? <Wifi size={14} /> : <WifiOff size={14} />}
              {board.angelFeed ? 'Angel One live' : 'Angel One OFF'} · {board.marketOpen ? 'Market open' : 'Market closed'}
            </span>
          )}
          {lastUpdated && (
            <span className="text-[11px] font-mono text-slate-500">
              Updated {Math.max(0, Math.round((nowTick - lastUpdated) / 1000))}s ago · next in {board?.marketOpen ? '8s' : '45s'}
            </span>
          )}
          <button onClick={() => load(true)} disabled={loading} className="flex items-center gap-2 px-3 py-1.5 rounded bg-emerald-600/20 border border-emerald-500/40 text-emerald-300 text-sm disabled:opacity-50">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          {execToast && (
            <span className={`text-xs font-bold px-3 py-1.5 rounded border ${execToast.ok ? 'border-emerald-500/40 text-emerald-300' : 'border-red-500/40 text-red-300'}`}>
              {execToast.msg}
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="quantum-panel p-3 flex items-center gap-2 text-amber-300 text-sm border-amber-500/40">
          <AlertTriangle size={16} /> {error}
        </div>
      )}

      {board?.regime && (
        <div className={`quantum-panel p-3 flex items-center gap-3 flex-wrap text-xs font-mono border ${board.regime.allowStrong ? 'border-emerald-500/30' : 'border-amber-500/40'}`}>
          <span className={`px-2 py-0.5 rounded font-black border ${board.regime.allowStrong ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : 'bg-amber-500/15 text-amber-300 border-amber-500/40'}`}>
            REGIME {board.regime.regime}
          </span>
          <span className="text-slate-400">ER10 {board.regime.er10 ?? '—'} · VIX {board.regime.vix ?? '—'}{board.regime.vixChg5 != null ? ` (${board.regime.vixChg5}% / 5d)` : ''} · yesterday-close only</span>
          <span className={board.regime.allowStrong ? 'text-emerald-300' : 'text-amber-300'}>{board.regime.allowStrong ? 'STRONG allowed' : 'STRONG blocked — chop + VIX stress'}</span>
        </div>
      )}

      {board && board.signals.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-bold flex items-center gap-2 text-emerald-400"><Zap size={15} /> STRONG PAKKA SIGNALS ({board.strongCount})</h3>
          {board.signals.map((s) => (
            <div key={`${s.leg}-${s.strike}`} className={`quantum-panel p-4 border ${s.direction === 'BULLISH' ? 'border-emerald-500/50' : 'border-rose-500/50'}`}>
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-bold text-base">
                  {s.direction === 'BULLISH' ? '🟢' : '🔴'} {s.leg} — {s.strike} {s.expiry} · Score {s.score}
                </span>
                <span className="text-xs text-slate-400">Spot bias: {s.spotBias} · Spot {fmtNum(s.spot)}</span>
            {s.regimeBlocked && <span className="text-[11px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/40">REGIME BLOCKED ({s.regime})</span>}
          </div>
          <div className="grid grid-cols-4 gap-2 mt-3 text-center">
            <div><div className="text-[10px] text-slate-500">ENTRY</div><div className="font-mono font-bold">{fmtNum(s.entry)}</div></div>
            <div><div className="text-[10px] text-rose-400">SL</div><div className="font-mono font-bold text-rose-400">{fmtNum(s.sl)}</div></div>
            <div><div className="text-[10px] text-emerald-400">T1</div><div className="font-mono font-bold text-emerald-400">{fmtNum(s.t1)}</div></div>
            <div><div className="text-[10px] text-amber-400">T2</div><div className="font-mono font-bold text-amber-400">{fmtNum(s.t2)}</div></div>
          </div>
          <div className="flex flex-wrap gap-2 mt-3">
            {s.reasons.map((r) => <span key={r} className="text-[11px] px-2 py-1 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">{r}</span>)}
          </div>
          {s.lastBar && (
            <div className="text-[11px] text-slate-500 mt-2">
              Premium bar {fmtTime(s.lastBar.time)} · close {fmtNum(s.lastBar.close)} · {barCountdown('5')}
              {typeof s.indicators?.rsi === 'number' ? ` · RSI ${fmtNum(s.indicators.rsi, 0)}` : ''}
              {typeof s.indicators?.adx === 'number' ? ` · ADX ${fmtNum(s.indicators.adx, 0)}` : ''}
              {typeof s.indicators?.atr === 'number' ? ` · ATR ${fmtNum(s.indicators.atr)}` : ''}
              {s.atr != null ? ` · SL = 0.5×ATR · T1 = 1×ATR · T2 = 1.8×ATR` : ''}
            </div>
          )}
        </div>
      ))}
    </div>
  )}

      {board && board.signals.length === 0 && !loading && (
        <div className="quantum-panel p-3 text-sm text-slate-400 flex items-center gap-2">
          <ShieldCheck size={16} className="text-amber-400" />
          Abhi koi STRONG + PAKKA premium signal nahi hai — premium candle quality / spot alignment pass nahi ho rahi.
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-4">
        {board?.desks.map((d) => (
          <div key={d.symbol} className="space-y-4">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Activity size={15} className="text-emerald-400" /> {d.symbol}
              <span className="text-xs text-slate-500 font-normal">
                {d.available ? `Spot ${fmtNum(d.spot)} · ATM ${d.strike} · ${d.expiry}` : (d.reason ?? 'unavailable')}
              </span>
              {d.spotBias && <span className="text-xs text-slate-500">· {d.spotBias.detail}</span>}
            </h3>
            {d.legs.map((leg) => <LegCard key={leg.optType} leg={leg} symbol={d.symbol} />)}
            {!d.available && d.legs.length === 0 && (
              <div className="quantum-panel p-4 text-sm text-amber-300 flex items-center gap-2">
                <AlertTriangle size={16} /> {d.reason ?? 'Desk unavailable'}
              </div>
            )}
          </div>
        ))}
      </div>

      {board?.historicalThrottled && (
        <div className="quantum-panel p-3 flex items-center gap-2 text-amber-300 text-sm border-amber-500/40">
          <AlertTriangle size={16} /> Angel One historical API rate-limited hai — premium candles {board.historicalCooldownSecs ? `${board.historicalCooldownSecs}s` : 'thodi der'} ke baad retry honge. Live WS ticks aur chain data chal rahe hain.
        </div>
      )}
      {board && (
        <p className="text-[11px] text-slate-600">
          Source: {board.source} · Generated {fmtTime(Date.parse(board.generatedAt))} IST · 5m premium candles. Market closed hone par last available session data dikhega.
        </p>
      )}

      {/* ===== Monetery port: Flow / Spurts / Heatmap / Scalper / Strong signals ===== */}
      <div className="quantum-panel p-4 flex items-center gap-3 flex-wrap">
        <CandlestickChart size={16} className="text-cyan-400" />
        <span className="text-sm font-bold text-white">MONETERY FLOW DESK</span>
        <select value={symbol} onChange={(e) => { setSymbol(e.target.value); setSelStrike(null); setPrem(null); }}
          className="bg-slate-900 border border-white/10 rounded-lg px-2 py-1.5 text-sm font-mono text-white">
          {['NIFTY', 'SENSEX', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'].map((u) => <option key={u} value={u}>{u}</option>)}
        </select>
          <span className="text-[11px] font-mono text-slate-400">
          Source: <b className="text-slate-200">{flow?.chainSource ?? '—'}</b>{flow?.liveChain ? ' · LIVE CHAIN' : ' · model/fallback chain'} · Expiry {flow?.expiry ?? '—'} · OI: <b className="text-slate-200">{flow?.oiSource ?? 'daily-changeinOpenInterest'}</b>{flow?.greeksLive ? ' · Greeks LIVE (optionGreek)' : ''} · Flow = OI Δ + live WS premium move
        </span>
        <div className="ml-auto flex gap-2 text-xs font-mono flex-wrap">
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">SPOT <b className="text-white">{fmtNum(flow?.spot)}</b></span>
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">ATM <b className="text-white">{flow?.atm ?? '—'}</b></span>
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">PCR <b className="text-white">{flow?.pcr ?? '—'}</b></span>
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">MAX PAIN <b className="text-white">{flow?.max_pain ?? '—'}</b></span>
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">CE OI <b className="text-white">{fmtL(flow?.tot_ce)}</b></span>
          <span className="px-2 py-1 rounded bg-white/5 border border-white/10">PE OI <b className="text-white">{fmtL(flow?.tot_pe)}</b></span>
        </div>
      </div>

      {flow && (
        <div className="quantum-panel p-3">
          <div className="text-[11px] font-mono text-slate-400 mb-1">OI change (positive side) — CE {fmtL(flow.pos_ce_chg)} vs PE {fmtL(flow.pos_pe_chg)} · net CE {fmtL(flow.net_ce_chg)} · net PE {fmtL(flow.net_pe_chg)}</div>
          <div className="flex h-5 rounded-lg overflow-hidden text-[11px] font-bold">
            <div style={{ width: `${(flow.pos_ce_chg / Math.max(1, flow.pos_ce_chg + flow.pos_pe_chg)) * 100}%` }} className="bg-red-700 text-white grid place-items-center">CE {fmtL(flow.pos_ce_chg)}</div>
            <div style={{ width: `${100 - (flow.pos_ce_chg / Math.max(1, flow.pos_ce_chg + flow.pos_pe_chg)) * 100}%` }} className="bg-teal-700 text-white grid place-items-center">PE {fmtL(flow.pos_pe_chg)}</div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <section className="quantum-panel p-4">
          <h2 className="text-sm font-bold text-white flex items-center gap-2"><Activity size={15} className="text-cyan-400" /> 🌊 OPTIONS ORDER FLOW</h2>
          <p className="text-[11px] text-slate-400 mt-1 mb-2">Row click = strike select (premium candles). Buildup = OI Δ × premium Δ.</p>
          <div className="overflow-auto max-h-[560px]">
            <table className="w-full text-xs font-mono">
              <thead><tr className="text-left text-[10px] uppercase text-slate-500 border-b border-white/10">
                <th className="py-1">CE</th><th className="py-1 text-right">CE LTP</th><th className="py-1 text-right">CE OI Δ</th>
                <th className="py-1 text-center">STRIKE</th><th className="py-1 text-right">PE OI Δ</th><th className="py-1 text-right">PE LTP</th><th className="py-1 text-right">PE</th>
              </tr></thead>
              <tbody>
                {(flow?.rows ?? []).map((r) => (
                  <tr key={r.strike} onClick={() => setSelStrike(r.strike)}
                    className={`cursor-pointer border-b border-white/5 ${r.strike === strike ? 'bg-cyan-500/10' : flow && r.strike === flow.atm ? 'bg-amber-500/10' : 'hover:bg-white/5'}`}>
                    <td className={`py-1.5 pr-1 ${r.ce_dir > 0 ? 'text-emerald-400' : r.ce_dir < 0 ? 'text-red-400' : 'text-slate-500'}`}>{r.ce_label || ''}</td>
                    <td className={`py-1.5 text-right ${pctCls(r.ce_ltp_chg_pct)}`}>{fmtInr(r.ce_ltp)}<div className="text-[10px]">{sgnPct(r.ce_ltp_chg_pct)}</div></td>
                    <td className="py-1.5 text-right">{fmtL(r.ce_oi)}<div className="text-[10px] text-red-300">{r.ce_oi_chg >= 0 ? '+' : ''}{fmtL(r.ce_oi_chg)}</div></td>
                    <td className="py-1.5 text-center font-black text-amber-300">{r.strike}</td>
                    <td className="py-1.5 text-right">{fmtL(r.pe_oi)}<div className="text-[10px] text-teal-300">{r.pe_oi_chg >= 0 ? '+' : ''}{fmtL(r.pe_oi_chg)}</div></td>
                    <td className={`py-1.5 text-right ${pctCls(r.pe_ltp_chg_pct)}`}>{fmtInr(r.pe_ltp)}<div className="text-[10px]">{sgnPct(r.pe_ltp_chg_pct)}</div></td>
                    <td className={`py-1.5 pl-1 text-right ${r.pe_dir > 0 ? 'text-emerald-400' : r.pe_dir < 0 ? 'text-red-400' : 'text-slate-500'}`}>{r.pe_label || ''}</td>
                  </tr>
                ))}
                {!flow?.rows.length && <tr><td colSpan={7} className="py-6 text-center text-slate-500">flow load ho raha hai…</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="mt-2 text-[11px] font-mono text-slate-400">
            Resistance (top CE OI): <b className="text-red-300">{flow?.res.join(' · ') || '—'}</b> · Support (top PE OI): <b className="text-teal-300">{flow?.sup.join(' · ') || '—'}</b>
          </div>
          <div className="mt-3">
            <div className="text-[11px] font-bold text-slate-200 mb-1">📜 FLOW TAPE</div>
            {flow && flow.tape.length ? flow.tape.map((t, i) => (
              <div key={i} className="flex justify-between gap-2 text-[11px] font-mono border-b border-white/5 py-1">
                <span className="text-slate-500">{new Date(t.at).toLocaleTimeString('en-IN', { hour12: false })}</span>
                <span className="flex-1">{t.text}</span><span className={t.up ? 'text-emerald-400' : 'text-red-400'}>{t.up ? '▲' : '▼'}</span>
              </div>
            )) : <div className="text-[11px] text-slate-500">tape khaali hai… (premium 0.8%+ move pe entry)</div>}
          </div>
        </section>

        <section className="quantum-panel p-4">
          <h2 className="text-sm font-bold text-white flex items-center gap-2"><CandlestickChart size={15} className="text-amber-400" /> 🎯 PREMIUM CANDLES (any contract)</h2>
          <div className="flex items-center gap-2 flex-wrap mt-2">
            <select value={strike ?? ''} onChange={(e) => setSelStrike(Number(e.target.value))}
              className="bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-sm font-mono text-white">
              {(flow?.rows ?? []).map((r) => <option key={r.strike} value={r.strike}>{r.strike}{r.strike === flow?.atm ? ' (ATM)' : ''}</option>)}
            </select>
            <div className="flex gap-1">
              {(['CE', 'PE'] as const).map((s) => (
                <button key={s} onClick={() => setSelSide(s)}
                  className={`px-3 py-1 rounded-lg text-xs font-black border ${selSide === s ? (s === 'CE' ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40') : 'bg-white/5 text-slate-400 border-white/10'}`}>{s}</button>
              ))}
            </div>
            <div className="flex gap-1 ml-auto">
              {[{ v: '1', label: '1m' }, { v: '5', label: '5m' }, { v: '15', label: '15m' }, { v: '60', label: '1h' }, { v: '1d', label: '1D' }].map((t) => (
                <button key={t.v} onClick={() => setPcTf(t.v)}
                  className={`px-2 py-1 rounded-lg text-xs font-mono border ${pcTf === t.v ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>{t.label}</button>
              ))}
            </div>
          </div>
          <div className="mt-3">
            {premLoading && <div className="text-sm text-slate-400 py-8 text-center">premium candles load ho rahi hain…</div>}
            {!premLoading && premErr && (
              <div className="border border-amber-500/30 bg-amber-500/10 rounded-xl p-3 text-sm text-amber-200 flex gap-2">
                <WifiOff size={16} className="shrink-0" />
                <span>{premErr}{/rate-limit|throttl/i.test(premErr) ? ' — Angel One historical quota thodi der ke liye block hai; 1 minute baad auto retry hoga. WS live ticks chal rahe hain.' : ' — Angel One panel se connect karo, phir premium candles live honge.'} Flow/heatmap upar public data se chal rahe hain.</span>
              </div>
            )}
            {!premLoading && prem && (
              <div className="rounded border border-slate-700/40 p-1">
                <PremiumChart bars={prem.candles} plan={prem.signal ? { optType: prem.side, entry: prem.signal.entry, sl: prem.signal.sl, t1: prem.signal.t1, t2: prem.signal.t2 } : { optType: prem.side, entry: null, sl: null, t1: null, t2: null }} />
              </div>
            )}
            {prem && prem.live && (
              <div className="flex items-center gap-2 mt-2 text-[11px] font-mono text-slate-400 flex-wrap">
                <span className="flex items-center gap-1.5 text-emerald-300"><span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" /> LIVE LTP <b>{fmtNum(prem.live.ltp)}</b></span>
                <span>tick {Math.round(prem.live.tickAgeMs / 1000)}s ago</span>
                <span>{prem.source}</span>
                <span className="text-slate-500">{barCountdown(prem.interval)}</span>
              </div>
            )}
            {prem && !prem.live && (
              <div className="text-[11px] font-mono text-slate-500 mt-2">Last closed bars · {prem.source} · {barCountdown(prem.interval)}</div>
            )}
            {!premLoading && !prem && !premErr && <div className="text-sm text-slate-500 py-8 text-center">strike select karo</div>}
            {prem?.signal && <PremiumSignalPanel signal={prem.signal} />}
            {prem && <PremiumBacktestPanel key={`${prem.symbol}|${prem.expiry}|${prem.strike}|${prem.side}|${prem.interval}`} pc={prem} />}
          </div>

          <h3 className="text-sm font-bold text-white flex items-center gap-2 mt-5"><Flame size={15} className="text-orange-400" /> 🔥 OI SPURTS</h3>
          <p className="text-[11px] text-slate-400 mt-1 mb-2">OI Δ ≥3% (relative) ya top-3 absolute mover.</p>
          {spurts && spurts.spurts.length ? (
            <div className="space-y-1.5">
              {spurts.spurts.map((s, i) => (
                <button key={i} onClick={() => { setSelStrike(s.strike); setSelSide(s.side); }}
                  className="w-full flex items-center gap-3 text-left border border-white/5 rounded-lg px-3 py-2 hover:bg-white/5 font-mono text-xs">
                  <span className={`font-black ${s.side === 'CE' ? 'text-red-300' : 'text-emerald-300'}`}>{s.strike} {s.side}</span>
                  <span className={s.oiChg >= 0 ? 'text-emerald-300' : 'text-red-300'}>{s.oiChg >= 0 ? '+' : ''}{fmtL(s.oiChg)} OI ({sgnPct(s.oiChgPct)})</span>
                  <span className="text-slate-400">LTP {fmtInr(s.ltp)}</span>
                  <span className={`ml-auto px-2 py-0.5 rounded ${s.kind === 'OI-INCREASE' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'}`}>{s.kind}</span>
                </button>
              ))}
            </div>
          ) : <div className="text-sm text-slate-500 py-3">abhi koi spurt nahi — session ke start par OI Δ cumulative hota hai.</div>}
          {spurts?.note && <div className="text-[10px] text-slate-500 mt-2 font-mono">{spurts.note}</div>}
        </section>

        <section className="space-y-4">
          <div className="quantum-panel p-4">
            <h2 className="text-sm font-bold text-white flex items-center gap-2"><Map size={15} className="text-cyan-400" /> 🗺️ F&O HEATMAP</h2>
            <p className="text-[11px] text-slate-400 mt-1 mb-2">F&O stocks — rang = din ka % (Yahoo delayed). {heat?.marketOpen ? 'Market OPEN' : 'Market closed / delayed feed'}</p>
            <div className="flex gap-2 flex-wrap mb-2">
              {Object.entries(heat?.indices ?? {}).map(([k, v]) => (
                <span key={k} className="px-2 py-1 rounded-lg border border-white/10 text-xs font-mono">
                  <b className="text-white">{k}</b> <span className={pctCls(v.pct)}>{sgnPct(v.pct)}</span>
                </span>
              ))}
            </div>
            <div className="grid grid-cols-4 sm:grid-cols-5 gap-1.5 max-h-[300px] overflow-auto">
              {(heat?.stocks ?? []).map((s) => (
                <div key={s.sym} className="rounded-lg px-2 py-1.5" style={{ background: heatColor(s.pct ?? 0) }} title={s.sym}>
                  <div className="text-[11px] font-black text-white leading-tight">{s.sym}</div>
                  <div className="text-[11px] font-mono text-white">{sgnPct(s.pct)}</div>
                </div>
              ))}
            </div>
            {!heat?.stocks.length && <div className="text-sm text-slate-500 py-3">heatmap load ho raha hai…</div>}
          </div>

          <div className="quantum-panel p-4">
            <h2 className="text-sm font-bold text-white flex items-center gap-2"><Zap size={15} className="text-amber-400" /> ⚡ SCALPER V3</h2>
            {scalper ? (
              <>
                <div className="flex items-center gap-2 flex-wrap mt-2">
                  <span className={`px-3 py-1 rounded-lg text-sm font-black border ${scalper.direction === 'BULLISH' ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50' : scalper.direction === 'BEARISH' ? 'bg-red-500/20 text-red-200 border-red-500/50' : 'bg-amber-500/15 text-amber-200 border-amber-500/40'}`}>
                    {scalper.direction === 'BULLISH' ? '▲ BULLISH' : scalper.direction === 'BEARISH' ? '▼ BEARISH' : '◆ NEUTRAL'} · {scalper.tier} · score {scalper.score}/6
                  </span>
                  <span className="text-xs font-mono text-slate-400">{scalper.symbol} {scalper.timeframe} · {scalper.source}</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3">
                  <div className="rounded-lg border border-white/10 px-2 py-1.5"><div className="text-[10px] text-slate-500">SPOT</div><div className="font-mono font-bold">{fmtNum(scalper.spot)}</div></div>
                  <div className="rounded-lg border border-white/10 px-2 py-1.5"><div className="text-[10px] text-slate-500">VWAP</div><div className="font-mono font-bold">{fmtNum(scalper.vwap)}</div></div>
                  <div className="rounded-lg border border-white/10 px-2 py-1.5"><div className="text-[10px] text-slate-500">RSI 14</div><div className="font-mono font-bold">{scalper.rsi != null ? String(scalper.rsi) : '—'}</div></div>
                  <div className="rounded-lg border border-white/10 px-2 py-1.5"><div className="text-[10px] text-slate-500">ATR 14</div><div className="font-mono font-bold">{fmtNum(scalper.atr)}</div></div>
                </div>
                <div className="mt-3 space-y-1">
                  {scalper.signals.map((s, i) => (
                    <div key={i} className="flex justify-between text-xs font-mono border-b border-white/5 py-1">
                      <span className="text-slate-300">{s.label}</span>
                      <span className="text-slate-500">{s.detail}</span>
                      <span className="text-cyan-300">+{s.pts}</span>
                    </div>
                  ))}
                  {!scalper.signals.length && <div className="text-xs text-slate-500">koi confluence signal nahi — NO-TRADE</div>}
                </div>
                {scalper.entry != null && scalper.stopLoss != null && scalper.target != null && (
                  <div className="flex gap-2 mt-3 text-xs font-mono flex-wrap">
                    <span className="px-2 py-1 rounded bg-white/5 border border-white/10">Entry <b className="text-white">{fmtInr(scalper.entry)}</b></span>
                    <span className="px-2 py-1 rounded bg-red-500/10 border border-red-500/30">SL <b className="text-red-300">{fmtInr(scalper.stopLoss)}</b></span>
                    <span className="px-2 py-1 rounded bg-emerald-500/10 border border-emerald-500/30">Target <b className="text-emerald-300">{fmtInr(scalper.target)}</b></span>
                  </div>
                )}
                {scalper.chain && <div className="text-[11px] font-mono text-slate-400 mt-2">Chain: PCR {scalper.chain.pcr ?? '—'} · Max Pain {scalper.chain.maxPain ?? '—'} · {scalper.chain.expiry} · {scalper.chain.source}</div>}
                <div className="text-[10px] text-slate-500 mt-2">{scalper.note}</div>
              </>
            ) : <div className="text-sm text-slate-500 py-4">Scalper V3 load ho raha hai…</div>}
          </div>
        </section>
      </div>

      <section className="quantum-panel p-4">
        <h2 className="text-sm font-bold text-white flex items-center gap-2"><Gauge size={15} className="text-emerald-400" /> 🎯 STRONG SIGNALS — BULLISH / BEARISH <span className="text-[10px] font-mono text-slate-500 font-normal">NSE F&O engine · multi-gate · premium pe entry/SL/target</span></h2>
        {!fnoBoard && <div className="text-sm text-slate-500 py-4">NSE F&O board load ho raha hai…</div>}
        {fnoBoard && !fnoBoard.length && (
          <div className="text-sm text-amber-200 border border-amber-500/30 bg-amber-500/10 rounded-xl p-3 mt-3">
            Abhi koi STRONG/ELITE signal nahi — board ke gates me se koi strong nahi hua. Forced trade mat lo.
          </div>
        )}
        {fnoBoard && fnoBoard.length > 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-3">
            <div>
              <h3 className="text-xs font-black text-emerald-300 flex items-center gap-1 mb-2"><TrendingUp size={14} /> BULLISH (BUY CE) — {fnoBoard.filter((c) => c.type === 'CE').length}</h3>
              <div className="space-y-2">
                {fnoBoard.filter((c) => c.type === 'CE').map((c) => (
                  <TradeRow key={`${c.name}-${c.symbol}`} card={c} busy={execBusy} onExecute={executeCard} />
                ))}
                {!fnoBoard.some((c) => c.type === 'CE') && <div className="text-xs text-slate-500">Bullish strong signal nahi.</div>}
              </div>
            </div>
            <div>
              <h3 className="text-xs font-black text-red-300 flex items-center gap-1 mb-2"><TrendingDown size={14} /> BEARISH (BUY PE) — {fnoBoard.filter((c) => c.type === 'PE').length}</h3>
              <div className="space-y-2">
                {fnoBoard.filter((c) => c.type === 'PE').map((c) => (
                  <TradeRow key={`${c.name}-${c.symbol}`} card={c} busy={execBusy} onExecute={executeCard} />
                ))}
                {!fnoBoard.some((c) => c.type === 'PE') && <div className="text-xs text-slate-500">Bearish strong signal nahi.</div>}
              </div>
            </div>
          </div>
        )}
      </section>

      <p className="text-[11px] text-slate-500 text-center leading-relaxed">
        Educational tool, not investment advice. Buildup labels = OI Δ (NSE daily change) × premium move. Premium candles = Angel One historical (live broker feed). Signals = NSE F&O engine multi-gate board — model chain pe STRONG nahi milta. Execution NSE F&O desk ke same gates se hota hai.
      </p>
    </div>
  );
}

function TradeRow({ card, busy, onExecute }: {
  card: NseFnoBoardCandidate; busy: string | null;
  onExecute: (c: NseFnoBoardCandidate, mode: 'paper' | 'live') => void;
}) {
  const up = card.type === 'CE';
  const Icon = up ? ArrowUpCircle : ArrowDownCircle;
  const gateOk = Object.values(card.gates).filter(Boolean).length;
  return (
    <div className="border border-white/10 rounded-xl p-3 bg-black/25">
      <div className="flex items-start gap-2 flex-wrap">
        <Icon size={16} className={up ? 'text-emerald-400' : 'text-red-400'} />
        <div className="min-w-0">
          <div className="text-sm font-black text-white">{card.name}</div>
          <div className="text-[11px] font-mono text-slate-400">
            {card.symbol} · {card.expiryLabel ?? card.expiry} · {card.strongBoardQualified ? 'STRONG BOARD ✓' : `tier ${card.tier ?? '—'}`} · score {card.fusedScore ?? card.aiScore ?? '—'} · gates {gateOk}/{Object.keys(card.gates).length}
          </div>
        </div>
        <span className={`ml-auto px-2 py-0.5 rounded text-[10px] font-black border ${up ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : 'bg-red-500/15 text-red-300 border-red-500/30'}`}>
          {up ? 'BUY CE' : 'BUY PE'} {card.rr != null ? `· RR ${card.rr}` : ''}
        </span>
      </div>
      <div className="flex gap-2 mt-2 text-xs font-mono flex-wrap">
        <span className="px-2 py-1 rounded bg-white/5 border border-white/10">Entry <b className="text-white">{fmtInr(card.entry)}</b></span>
        <span className="px-2 py-1 rounded bg-red-500/10 border border-red-500/30">SL <b className="text-red-300">{fmtInr(card.stopLoss)}</b></span>
        <span className="px-2 py-1 rounded bg-emerald-500/10 border border-emerald-500/30">T1 <b className="text-emerald-300">{fmtInr(card.target)}</b></span>
        {card.ltp != null && <span className="px-2 py-1 rounded bg-white/5 border border-white/10 text-slate-400">LTP {fmtInr(card.ltp)}</span>}
        {card.tickSource && <span className="px-2 py-1 rounded bg-white/5 border border-white/10 text-slate-400">{card.tickSource}</span>}
      </div>
      {card.marketLabReasons && card.marketLabReasons.length > 0 && (
        <div className="text-[11px] text-slate-400 mt-2">{card.marketLabReasons.slice(0, 3).join(' · ')}</div>
      )}
      <div className="flex gap-2 mt-2">
        <button disabled={!!busy} onClick={() => onExecute(card, 'paper')}
          className="px-3 py-1.5 rounded-lg text-xs font-bold border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50">
          {busy === `paper:${card.name}` ? 'Opening…' : '🧪 Paper Trade'}
        </button>
        <button disabled={!!busy || !card.liveEligibleNow} onClick={() => onExecute(card, 'live')}
          title={card.liveEligibleNow ? 'Angel One live order' : 'Live eligibility gates fail — paper only'}
          className="px-3 py-1.5 rounded-lg text-xs font-bold border border-red-500/40 text-red-300 hover:bg-red-500/10 disabled:opacity-40">
          ⚡ Live (Angel One)
        </button>
      </div>
    </div>
  );
}

function PremiumSignalPanel({ signal }: { signal: PremiumCandleSignal }) {
  const isBull = signal.direction === 'BULLISH';
  const stateCls = signal.signalState === 'STRONG' ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50'
    : signal.signalState === 'NEAR' ? 'bg-amber-500/20 text-amber-200 border-amber-500/50'
    : 'bg-slate-500/15 text-slate-400 border-slate-500/30';
  return (
    <div className={`mt-3 rounded-xl border p-3 ${isBull ? 'border-emerald-500/40' : 'border-rose-500/40'}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm font-black">{isBull ? '🟢' : '🔴'} {signal.leg}</span>
        <span className={`px-2 py-0.5 rounded text-[11px] font-black border ${stateCls}`}>
          {signal.signalState === 'STRONG' ? 'STRONG SIGNAL' : signal.signalState === 'NEAR' ? `NEAR — ${signal.ptsToStrong} PTS TO STRONG` : 'NO SIGNAL'}
        </span>
        <span className="text-xs font-mono text-slate-400">Score {signal.score}/110 · {signal.grade}</span>
        {signal.liveLtp != null && <span className="text-xs font-mono text-emerald-300 ml-auto">LTP {fmtNum(signal.liveLtp)}</span>}
      </div>
      {signal.signalState !== 'STRONG' && signal.missing.length > 0 && (
        <div className="text-[11px] font-mono text-amber-200 mt-2">
          Missing ({signal.ptsToStrong} pts): {signal.missing.slice(0, 4).map((m) => `${m.label.split(' — ')[0]} (−${m.lostPts})`).join(' · ')}
        </div>
      )}
      <div className="grid grid-cols-4 gap-2 mt-2 text-center">
        <div><div className="text-[10px] text-slate-500">ENTRY</div><div className="font-mono font-bold">{fmtNum(signal.entry)}</div></div>
        <div><div className="text-[10px] text-rose-400">SL</div><div className="font-mono font-bold text-rose-400">{fmtNum(signal.sl)}</div></div>
        <div><div className="text-[10px] text-emerald-400">T1</div><div className="font-mono font-bold text-emerald-400">{fmtNum(signal.t1)}</div></div>
        <div><div className="text-[10px] text-amber-400">T2</div><div className="font-mono font-bold text-amber-400">{fmtNum(signal.t2)}</div></div>
      </div>
      <div className="text-[11px] text-slate-500 mt-2">
        {signal.atr != null ? `ATR ${fmtNum(signal.atr)} · ` : ''}SL = 0.5×ATR · T1 = 1×ATR · T2 = 1.8×ATR · {barCountdown(signal.interval)}
        {typeof signal.indicators?.rsi === 'number' ? ` · RSI ${fmtNum(signal.indicators.rsi, 0)}` : ''}
        {typeof signal.indicators?.adx === 'number' ? ` · ADX ${fmtNum(signal.indicators.adx, 0)}` : ''}
      </div>
      <div className="space-y-1 mt-2">
        {signal.layers.map((l) => (
          <div key={l.id} className={`flex items-start gap-2 text-xs ${l.ok ? 'text-emerald-300/90' : 'text-slate-500'}`}>
            {l.ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0 text-slate-600" />}
            <span className="flex-1">{l.label}</span>
            <span className="font-mono text-[10px] shrink-0">{l.pts}/{l.maxPts}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

type PremiumBacktestPayload = {
  backtest?: { ok: boolean; trades: Array<{ day: string; exits: Record<string, number>; costR: number }>; count: number; maxCostR: number; reason?: string };
  summary?: { ok: boolean; n?: number; days?: number; reason?: string; all?: { n: number; avgR: number; winPct: number; PF: number | null }; is?: { n: number; avgR?: number; insufficient?: boolean }; oos?: { n: number; avgR?: number; insufficient?: boolean } };
};

/** Monetery-style premium backtest: next-open entry, stop before entry,
 *  8 exits simultaneously, cost<0.2R gate, 15:15 square-off, IS/OOS. */
function PremiumBacktestPanel({ pc }: { pc: { symbol: string; expiry: string; strike: number; side: 'CE' | 'PE'; interval: string; tradingSymbol?: string } }) {
  const [data, setData] = useState<PremiumBacktestPayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetchJson<PremiumBacktestPayload>(`/api/ai/premium/backtest?symbol=${pc.symbol}&expiry=${encodeURIComponent(pc.expiry)}&strike=${pc.strike}&side=${pc.side}&interval=${pc.interval}`, 60000)
      .then((d) => { if (alive) setData(d); })
      .catch((e: Error) => { if (alive) setErr(e.message); });
    return () => { alive = false; };
  }, [pc]);
  if (err) return <div className="mt-3 text-[11px] text-amber-300 font-mono">Backtest: {err}</div>;
  if (!data) return <div className="mt-3 text-[11px] text-slate-500 font-mono">Backtest load ho raha hai…</div>;
  const bt = data.backtest, sm = data.summary;
  if (!bt?.ok || !sm?.ok) return <div className="mt-3 text-[11px] text-slate-500 font-mono">Backtest: {bt?.reason ?? sm?.reason ?? 'no trades (Angel history / signals needed)'}</div>;
  const exitSummary = (['rr1', 'rr15', 'rr2', 'rr3', 'be2', 'scale', 'trail', 'eod'] as const)
    .map((m) => {
      const net = bt.trades.map((t) => (t.exits[m] ?? 0) - t.costR);
      const avg = net.reduce((a, b) => a + b, 0) / Math.max(1, net.length);
      return { m, avg: avg.toFixed(3), win: Math.round(net.filter((v) => v > 0).length / Math.max(1, net.length) * 100) };
    }).sort((a, b) => Number(b.avg) - Number(a.avg));
  return (
    <div className="mt-3 border border-white/10 rounded-xl p-3">
      <div className="text-xs font-black text-white flex items-center gap-2">🧪 PREMIUM BACKTEST <span className="text-slate-500 font-normal font-mono">{pc.tradingSymbol ?? `${pc.symbol} ${pc.strike} ${pc.side}`} · {pc.interval} · {sm.n} trades · {sm.days} days · cost&lt;{bt.maxCostR}R</span></div>
      <div className="grid grid-cols-3 gap-2 mt-2 text-xs font-mono">
        <span className="px-2 py-1 rounded bg-white/5 border border-white/10">ALL avgR <b className={sm.all && sm.all.avgR >= 0 ? 'text-emerald-300' : 'text-red-300'}>{sm.all?.avgR ?? '—'}</b> · win {sm.all?.winPct ?? '—'}% · PF {sm.all?.PF ?? '—'}</span>
        <span className="px-2 py-1 rounded bg-white/5 border border-white/10">IS avgR <b className="text-white">{sm.is?.insufficient ? `n=${sm.is?.n ?? 0} (thin)` : sm.is?.avgR ?? '—'}</b></span>
        <span className="px-2 py-1 rounded bg-white/5 border border-white/10">OOS avgR <b className="text-white">{sm.oos?.insufficient ? `n=${sm.oos?.n ?? 0} (thin)` : sm.oos?.avgR ?? '—'}</b></span>
      </div>
      <div className="flex gap-1.5 flex-wrap mt-2">
        {exitSummary.map((x) => (
          <span key={x.m} className={`px-2 py-1 rounded text-[11px] font-mono border ${Number(x.avg) >= 0 ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : 'bg-red-500/10 border-red-500/30 text-red-300'}`}>
            {x.m} {x.avg}R · {x.win}%
          </span>
        ))}
      </div>
      <div className="text-[10px] text-slate-500 mt-2">Next-open entry · stop before entry · 09:20–14:30 entries · 15:15 square-off · OOS = last 33% of days. Backtest is evidence, not a promise.</div>
    </div>
  );
}
