// ============================================================
// src/components/tabs/CryptoLabTab.tsx — CRYPTO LAB
// ------------------------------------------------------------
// BTC / ETH / XAU / XAG multi-timeframe backtest (1m, 5m, 15m,
// 1h, 4h) — 5y Binance (crypto) / Yahoo futures (metals), same
// live indicator stack as the CoinDCX tab (EMA ribbon, SuperTrend,
// MACD histogram, RSI pullback, Donchian 20, Bollinger squeeze,
// VWAP reclaim, UTC-day break), walk-forward + plateau-filtered.
// Shows: KIS strategy, KIS symbol, KIS TIME (UTC hour) par OOS
// win rate sabse zyada hai. No orders here.
// ============================================================
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlaskConical, RefreshCw, Trophy, Clock, AlertTriangle,
  ShieldCheck, Timer, Radio, Activity,
} from 'lucide-react';
import { apiFetch, getProxyBase } from '../../utils/api';

type TradeStats = { n: number; wins: number; winPct: number; avgR: number; totalR: number; pf: number | null; maxDD: number; expectancyR: number };
type CryptoParams = { adxMin: number; requireSt: boolean; requireMacd: boolean; confluenceMin: number; exitMode: 'fixed' | 'trail' | 'partial'; rr: number; htfMode: string; hourWindow: string; entryMode?: string };
type CryptoResult = {
  symbol: string; timeframe: string; strategy: string; name: string; family: string;
  params: CryptoParams; stats: TradeStats | null; is: TradeStats | null; oos: TradeStats | null;
  folds: Array<{ n: number; winPct: number; avgR: number }>; plateauPct: number; dataQuality: 'OK' | 'LOW';
  hourProfile: Array<{ hour: number; label: string; n: number; winPct: number; avgR: number }>;
  legs: Array<{ leg: 'LONG' | 'SHORT'; n: number; winPct: number | null; avgR: number | null }>;
  tradesSample: Array<{ day: string; utcHour: number; leg: string; entry: number; exit: number; r: number; win: boolean; exitWhy: string }>;
  n: number; winPct: number; avgR: number; pf: number | null; maxDD: number;
};
type CryptoRun = {
  ok: boolean; symbol: string; generatedAt: string; reason?: string;
  coverage?: Record<'1m' | '5m' | '15m' | '1h' | '4h' | '1d', { from: string; to: string; bars: number; days: number } | null> | null;
  strategies: CryptoResult[]; best: CryptoResult | null; liveReady: CryptoResult[];
  bestTime: { hour: number; label: string; winPct: number; avgR: number; n: number } | null;
  hourBuckets?: Array<{ hour: number; label: string; n: number; winPct: number; avgR: number }>;
};
type CryptoLabState = { ok: boolean; generatedAt: string | null; reason?: string; runs: CryptoRun[] };
type HourlyStatus = {
  enabled: boolean;
  fno?: { lastRunAt: number; ingested: number; ok: number; total: number } | null;
  coindcx?: { lastRunAt: number; ingested: number; ok: number; total: number } | null;
  feedback?: {
    updatedAt: string | null; entries: number;
    summary: Array<{ desk: string; n: number; wins: number; losses: number; winPct: number | null; pnl: number | null; attributed: number }>;
    strategies: Array<{ desk: string; symbol: string; tf: string | null; strategy: string; n: number; winPct: number | null; avgR: number | null; pnlSum: number | null }>;
  } | null;
};
type LiveFrame = {
  ok: boolean; symbol: string; tf: string; live: boolean; source: string;
  tick: { price: number; atMs: number | null; source: string; basis: string } | null;
  last: { time: number; open: number; high: number; low: number; close: number; volume: number };
  prev: { time: number; close: number } | null;
  changePct: number | null; bars: number; overlaidApplied: boolean;
  coverage: { from: string; to: string; bars: number; days: number } | null; asOf: number;
};
type LiveStatus = {
  subscribed: string[]; refcount: number; subscribedAt: number | null; metalsRestOnly: boolean;
  ws: { connected: boolean | null; futSubscribed: number | null } | null;
  overlay: { enabled: boolean; spotFresh: boolean; futFresh: boolean; liveBar: { applied: number; updated: number; rolled: number; skippedStale: number; skippedSanity: number; skippedNoTick: number; skippedDisabled: number } } | null;
  promotion?: { enabled: boolean; winners: number; maxAgeH: number; builtAt: string | null } | null;
  asOf: number;
};

const fmtNum = (v: number | null | undefined, d = 2) => v == null || !Number.isFinite(v) ? '—' : v.toFixed(d);
// UTC hour → IST (UTC+5:30) 12-hour AM/PM — best-time displays are IST-first.
const utcToIstLabel = (utcHour: number) => {
  const total = utcHour * 60 + 330;
  const h24 = Math.floor(total / 60) % 24;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${total % 60 === 0 ? '00' : '30'} ${h24 < 12 ? 'AM' : 'PM'}`;
};
// hourWindow → IST range (engine windows are UTC buckets).
const WINDOW_IST: Record<string, string> = {
  night: '05:30–11:30 IST', morning: '11:30–17:30 IST',
  afternoon: '17:30–23:30 IST', evening: '23:30–05:30 IST', all: '24h',
};
const pctCls = (p: number | null | undefined) => p == null ? 'text-slate-400' : p >= 50 ? 'text-emerald-400' : p >= 40 ? 'text-amber-300' : 'text-rose-400';
const rCls = (r: number | null | undefined) => r == null ? 'text-slate-400' : r > 0 ? 'text-emerald-400' : r < 0 ? 'text-rose-400' : 'text-slate-300';

async function fetchJson<T>(path: string, timeoutMs = 30000, method: 'GET' | 'POST' = 'GET'): Promise<T> {
  const r = await apiFetch(`${getProxyBase()}${path}`, { method, signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({} as T));
  if (!r.ok) {
    const e = (j as { error?: { message?: string } | string })?.error;
    throw new Error(typeof e === 'string' ? e : e?.message || `HTTP ${r.status}`);
  }
  return j as T;
}

function Stat({ label, value, className = '', sub }: { label: string; value: string; className?: string; sub?: string }) {
  return (
    <div className="bg-slate-900/40 rounded-xl px-2.5 py-2 border border-slate-800/60">
      <div className="text-[9px] uppercase tracking-wider text-slate-500 font-bold">{label}</div>
      <div className={`text-sm font-black ${className || 'text-slate-200'}`}>{value}</div>
      {sub && <div className="text-[8px] text-slate-600 mt-0.5">{sub}</div>}
    </div>
  );
}

export const CryptoLabTab = () => {
  const [state, setState] = useState<CryptoLabState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [manualRuns, setManualRuns] = useState<CryptoRun[] | null>(null);
  const [tfFilter, setTfFilter] = useState<'all' | '1m' | '5m' | '15m' | '1h' | '4h'>('all');
  const [symbolFilter, setSymbolFilter] = useState<'all' | 'BTC' | 'ETH' | 'XAU' | 'XAG'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const j = await fetchJson<CryptoLabState>('/api/ai/crypto-lab', 15000);
      setState(j);
      setManualRuns(null);
      setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : 'Crypto Lab state load failed'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Hourly loop status (CoinDCX desk only — F&O shows in BotsTab).
  const [hourly, setHourly] = useState<HourlyStatus | null>(null);
  const loadHourly = useCallback(async () => {
    try { setHourly(await fetchJson<HourlyStatus>('/api/ai/lab-hourly/status', 8000)); } catch { /* non-fatal: hourly panel just stays stale */ }
  }, []);
  useEffect(() => { loadHourly(); const t = setInterval(loadHourly, 60_000); return () => clearInterval(t); }, [loadHourly]);

  const runNow = useCallback(async (symbol: 'BTC' | 'ETH' | 'XAU' | 'XAG') => {
    setRunning(symbol);
    try {
      const j = await fetchJson<CryptoRun>(`/api/ai/crypto-lab/run?symbol=${symbol}`, 900000);
      setManualRuns([j]);
      if (!j.ok) setError(j.reason || 'Run failed');
      else { setError(null); void load(); }
    } catch (e) { setError(e instanceof Error ? e.message : 'Run failed'); }
    finally { setRunning(null); }
  }, [load]);

  const runAll = useCallback(async () => {
    setRunning('ALL');
    try {
      const j = await fetchJson<{ generatedAt: string; runs: CryptoRun[] }>('/api/ai/crypto-lab/run-all', 1200000, 'POST');
      setManualRuns(Array.isArray(j.runs) && j.runs.length ? j.runs : null);
      void load();
    } catch (e) { setError(e instanceof Error ? e.message : 'All run failed'); }
    finally { setRunning(null); }
  }, [load]);

  // ---- LIVE (CoinDCX futures WS, demand-driven) ----
  const [liveSym, setLiveSym] = useState<'BTC' | 'ETH' | 'XAU' | 'XAG'>('BTC');
  const [liveTf, setLiveTf] = useState<'1m' | '5m' | '15m' | '1h' | '4h'>('15m');
  const [liveFrame, setLiveFrame] = useState<LiveFrame | null>(null);
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
  const [liveErr, setLiveErr] = useState<string | null>(null);
  useEffect(() => {
    fetchJson<{ subscribed: string[]; restOnly: string[] }>('/api/ai/crypto-lab/live/subscribe', 10000, 'POST').catch(() => {});
    return () => { fetchJson('/api/ai/crypto-lab/live/unsubscribe', 5000, 'POST').catch(() => {}); };
  }, []);
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const [frame, status] = await Promise.all([
          fetchJson<LiveFrame>(`/api/ai/crypto-lab/live?symbol=${liveSym}&tf=${liveTf}`, 20000),
          fetchJson<LiveStatus>('/api/ai/crypto-lab/live/status', 10000),
        ]);
        if (!alive) return;
        setLiveFrame(frame); setLiveStatus(status); setLiveErr(null);
      } catch (e) { if (alive) setLiveErr(e instanceof Error ? e.message : 'Live feed failed'); }
    };
    poll();
    const id = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(id); };
  }, [liveSym, liveTf]);

  const runs = useMemo(() => manualRuns ?? state?.runs ?? [], [manualRuns, state]);
  const allStrategies = useMemo(
    () => runs.flatMap((r) => r.strategies ?? [])
      .filter((s) => (tfFilter === 'all' || s.timeframe === tfFilter) && (symbolFilter === 'all' || s.symbol === symbolFilter)),
    [runs, tfFilter, symbolFilter],
  );
  const liveReadySet = useMemo(
    () => new Set(runs.flatMap((r) => r.liveReady ?? []).map((s) => `${s.symbol}|${s.timeframe}|${s.strategy}`)),
    [runs],
  );
  const bestOverall = useMemo(
    () => allStrategies.filter((s) => s.oos && s.oos.n >= 10).sort((a, b) => (b.oos?.avgR ?? -9) - (a.oos?.avgR ?? -9))[0] ?? null,
    [allStrategies],
  );
  const bestTimes = useMemo(
    () => runs.filter((r) => r.bestTime).map((r) => ({ symbol: r.symbol, best: r.bestTime!, generatedAt: r.generatedAt })),
    [runs],
  );

  return (
    <div className="space-y-4">
      <div className="quantum-panel p-4 space-y-3">
        <div className="flex items-start gap-3 flex-wrap">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-black text-slate-100"><FlaskConical size={18} className="text-cyan-400" /> Crypto Lab — BTC · ETH · XAU · XAG</h2>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              Multi-timeframe backtest (1m / 5m / 15m / 1h / 4h) on last 5y Binance + Yahoo futures data — same live indicator stack as CoinDCX tab.
              Walk-forward + plateau-filtered. <span className="text-amber-300">Spot proxy — no funding/fee model; no orders here.</span>
            </p>
          </div>
          <div className="ml-auto flex gap-2 flex-wrap">
            {(['BTC', 'ETH', 'XAU', 'XAG'] as const).map((s) => (
              <button key={s} onClick={() => runNow(s)} disabled={!!running}
                className="px-3 py-1.5 rounded-lg text-xs font-black border bg-cyan-500/10 text-cyan-200 border-cyan-500/40 hover:bg-cyan-500/20 disabled:opacity-50 flex items-center gap-1.5">
                {running === s && <RefreshCw size={12} className="animate-spin" />} Run {s}
              </button>
            ))}
            <button onClick={runAll} disabled={!!running}
              className="px-3 py-1.5 rounded-lg text-xs font-black border bg-emerald-500/10 text-emerald-200 border-emerald-500/40 hover:bg-emerald-500/20 disabled:opacity-50 flex items-center gap-1.5">
              {running === 'ALL' && <RefreshCw size={12} className="animate-spin" />} Run All (~3–4 min)
            </button>
            <button onClick={load} disabled={loading}
              className="px-3 py-1.5 rounded-lg text-xs font-black border bg-white/5 text-slate-300 border-white/10 hover:bg-white/10 disabled:opacity-50 flex items-center gap-1.5">
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Reload
            </button>
          </div>
        </div>
        {error && (
          <div className="flex gap-2 items-center text-sm text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2">
            <AlertTriangle size={14} /> {error}
          </div>
        )}
        {state?.generatedAt != null && (
          <p className="text-[11px] font-mono text-slate-500">Last run: {new Date(state.generatedAt).toLocaleString()}</p>
        )}
        {hourly && (
          <p className="text-[11px] font-mono text-slate-500 flex items-center gap-1.5 flex-wrap">
            <Timer size={11} className={hourly.enabled ? 'text-cyan-400' : 'text-slate-500'} />
            Hourly loop (IST :00): {hourly.enabled ? 'ON' : 'OFF'}
            {hourly.coindcx?.lastRunAt ? ` · last CoinDCX run ${new Date(hourly.coindcx.lastRunAt).toLocaleString()} (${hourly.coindcx.ok}/${hourly.coindcx.total} ok · ${hourly.coindcx.ingested} real trades ingested)` : ' · waiting for first hourly run'}
            {hourly.feedback?.summary?.length ? ` · real-trade feedback: ${hourly.feedback.summary.map(s => `${s.desk} ${s.n} trades (${s.winPct != null ? fmtNum(s.winPct, 1) + '% win' : '—'})`).join(' · ')}` : ''}
          </p>
        )}
      </div>

      {/* ---- LIVE: CoinDCX futures WS (ultrafast ~1s) ---- */}
      <div className="quantum-panel p-4 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <h3 className="flex items-center gap-2 text-sm font-black text-slate-200"><Radio size={15} className={liveStatus?.ws?.connected ? 'text-emerald-400' : 'text-amber-400'} /> LIVE — CoinDCX Futures WS</h3>
          {(['BTC', 'ETH', 'XAU', 'XAG'] as const).map((s) => (
            <button key={s} onClick={() => setLiveSym(s)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${liveSym === s ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>{s}</button>
          ))}
          {(['1m', '5m', '15m', '1h', '4h'] as const).map((t) => (
            <button key={t} onClick={() => setLiveTf(t)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${liveTf === t ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>{t}</button>
          ))}
          <span className="ml-auto flex gap-2 items-center text-[11px] font-mono">
            <span className={`px-2 py-0.5 rounded-md border ${liveStatus?.ws?.connected ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-amber-500/10 text-amber-300 border-amber-500/30'}`}>
              WS {liveStatus?.ws?.connected ? 'CONNECTED' : 'REST/COOLING'}
            </span>
            <span className={`px-2 py-0.5 rounded-md border ${liveStatus?.promotion?.enabled ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-white/5 text-slate-400 border-white/10'}`}>
              LAB PROMOTION {liveStatus?.promotion?.enabled ? `ON · ${liveStatus.promotion.winners} winners` : 'OFF'}
            </span>
            <span className="text-slate-400">{liveFrame ? `${liveFrame.source} · ${liveFrame.bars} bars` : '—'}</span>
          </span>
        </div>
        {liveErr && <p className="text-xs text-amber-300">{liveErr}</p>}
        {liveFrame && (
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <Stat label={`${liveSym} ${liveTf} last`} value={fmtNum(liveFrame.last?.close, liveFrame.last?.close >= 1000 ? 1 : 4)} className={liveFrame.changePct != null ? (liveFrame.changePct >= 0 ? 'text-emerald-400' : 'text-rose-400') : ''} sub={liveFrame.changePct != null ? `${liveFrame.changePct >= 0 ? '+' : ''}${fmtNum(liveFrame.changePct)}% vs prev bar` : ''} />
            <Stat label="Forming bar" value={liveFrame.overlaidApplied ? 'WS LIVE' : 'REST anchor'} className={liveFrame.overlaidApplied ? 'text-emerald-400' : 'text-slate-400'} sub={liveFrame.overlaidApplied ? 'overlay applied (~1s tick)' : 'no fresh WS tick — REST tail'} />
            <Stat label="Tick" value={liveFrame.tick ? fmtNum(liveFrame.tick.price, liveFrame.tick.price >= 1000 ? 1 : 4) : '—'} className={liveFrame.tick ? 'text-cyan-300' : 'text-slate-500'} sub={liveFrame.tick ? liveFrame.source : 'no fresh futures-book tick'} />
            <Stat label="Overlay stats" value={`${liveStatus?.overlay?.liveBar?.updated ?? 0} upd · ${liveStatus?.overlay?.liveBar?.rolled ?? 0} roll`} className="text-slate-300" sub={`skipped stale ${liveStatus?.overlay?.liveBar?.skippedStale ?? 0} · sanity ${liveStatus?.overlay?.liveBar?.skippedSanity ?? 0}`} />
          </div>
        )}
        <p className="text-[11px] text-slate-500 flex items-center gap-1.5"><Activity size={11} /> XAU/XAG: CoinDCX futures WS me metals nahi hain — sirf REST anchor (Yahoo futures). BTC/ETH: futures book (~1s) forming bar pe overlay hota hai.</p>
      </div>

      {/* ---- REALIZED FEEDBACK: real CoinDCX trades vs backtest (desk-isolated) ---- */}
      {(hourly?.feedback?.strategies?.length ?? 0) > 0 && (
        <div className="quantum-panel p-4 space-y-2">
          <h3 className="flex items-center gap-2 text-sm font-black text-slate-200"><Activity size={15} className="text-cyan-400" /> Real-trade feedback — CoinDCX desk only</h3>
          <div className="grid gap-2 md:grid-cols-2">
            {hourly!.feedback!.strategies.filter((s) => s.desk === 'coindcx').slice(0, 8).map((s) => (
              <div key={`${s.symbol}|${s.tf}|${s.strategy}`} className="rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-2">
                <div className="text-sm font-black text-slate-100">{s.symbol} · {s.strategy} <span className="text-slate-500 font-bold">({s.tf ?? 'any'})</span></div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  real n={s.n} · win <span className={pctCls(s.winPct)}>{s.winPct != null ? fmtNum(s.winPct, 1) + '%' : '—'}</span> · avgR <span className={rCls(s.avgR)}>{fmtNum(s.avgR)}</span>
                </div>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-slate-500">Har IST hour pe closed CoinDCX trades lab-feedback ledger me ingest hote hain. Strategy ≥8 real trades aur avgR &lt; 0 ho to promotion se demote hoti hai — backtest winner jo live me lose karta hai, score tilt nahi karega.</p>
        </div>
      )}

      {bestTimes.length > 0 && (
        <div className="quantum-panel p-4 space-y-2">
          <h3 className="flex items-center gap-2 text-sm font-black text-slate-200"><Clock size={15} className="text-amber-400" /> Best time to trade (India time)</h3>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
            {bestTimes.map(({ symbol, best }) => (
              <div key={symbol} className="bg-slate-900/40 rounded-xl px-3 py-2 border border-slate-800/60">
                <div className="text-[9px] uppercase tracking-wider text-slate-500 font-bold">{symbol} · Best hour</div>
                <div className="text-sm font-black text-slate-100 flex items-center gap-1.5"><Timer size={13} className="text-amber-400" /> {utcToIstLabel(best.hour)} IST <span className={pctCls(best.winPct)}>({best.winPct}%)</span></div>
                <div className="text-[11px] text-slate-400 mt-0.5">avgR <span className={rCls(best.avgR)}>{fmtNum(best.avgR)}</span> · n={best.n} · ({best.label} UTC)</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {bestOverall && (
        <div className="quantum-panel p-4">
          <h3 className="flex items-center gap-2 text-sm font-black text-slate-200"><Trophy size={15} className="text-amber-400" /> Best OOS strategy</h3>
          <p className="text-sm text-slate-200 mt-1">
            <span className="font-black">{bestOverall.symbol} · {bestOverall.timeframe} · {bestOverall.name}</span>
            <span className="text-slate-400"> — OOS win {bestOverall.oos?.winPct}% · avgR <span className={rCls(bestOverall.oos?.avgR)}>{fmtNum(bestOverall.oos?.avgR)}</span> · n={bestOverall.oos?.n} · PF {fmtNum(bestOverall.oos?.pf)}</span>
          </p>
        </div>
      )}

      <div className="quantum-panel p-4 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-black text-slate-300">TF:</span>
          {([['all', 'All'], ['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1h'], ['4h', '4h']] as const).map(([v, label]) => (
            <button key={v} onClick={() => setTfFilter(v)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${tfFilter === v ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>{label}</button>
          ))}
          <span className="text-xs font-black text-slate-300 ml-3">Symbol:</span>
          {([['all', 'All'], ['BTC', 'BTC'], ['ETH', 'ETH'], ['XAU', 'XAU'], ['XAG', 'XAG']] as const).map(([v, label]) => (
            <button key={v} onClick={() => setSymbolFilter(v)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${symbolFilter === v ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>{label}</button>
          ))}
          <span className="ml-auto text-[11px] font-mono text-slate-500">
            {allStrategies.length > 40 ? `showing 40 of ${allStrategies.length} strategies` : `${allStrategies.length} strategies`}
          </span>
        </div>
        {runs.length === 0 && !loading && (
          <p className="text-sm text-slate-500 py-6 text-center">Abhi koi run nahi hai — upar se kisi symbol pe <span className="text-cyan-300 font-bold">Run</span> dabao (BTC/ETH ~75s, XAU/XAG ~45s).</p>
        )}
        {allStrategies.length > 0 && (
          <div className="grid lg:grid-cols-2 gap-3">
            {allStrategies.slice(0, 40).map((r) => {
              const live = liveReadySet.has(`${r.symbol}|${r.timeframe}|${r.strategy}`);
              const bestHour = (r.hourProfile ?? []).filter((h) => h.n >= 10).sort((a, b) => b.avgR - a.avgR)[0];
              return (
                <article key={`${r.symbol}|${r.timeframe}|${r.strategy}`} className={`rounded-2xl border p-3 space-y-2.5 ${live ? 'bg-emerald-950/20 border-emerald-500/40' : 'bg-slate-900/30 border-slate-800/70'}`}>
                  <div className="flex items-start gap-2 flex-wrap">
                    <div className="min-w-0">
                      <h4 className="text-sm font-black text-slate-100 leading-tight">{r.name}</h4>
                      <p className="text-[10px] text-slate-500">{r.family} · window {WINDOW_IST[r.params.hourWindow] ?? r.params.hourWindow} · exit={r.params.exitMode} RR{r.params.rr} · adx≥{r.params.adxMin}</p>
                    </div>
                    <span className="ml-auto flex gap-1 shrink-0">
                      <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-white/5 text-slate-400 border border-white/10">{r.symbol} · {r.timeframe}</span>
                      <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border ${r.dataQuality === 'OK' ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-amber-500/10 text-amber-300 border-amber-500/30'}`}>{r.dataQuality === 'OK' ? 'OOS n≥20' : 'LOW n'}</span>
                      {live && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-emerald-500 text-emerald-950 flex items-center gap-1"><ShieldCheck size={10} /> LIVE-READY</span>}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    <Stat label="ALL win" value={`${fmtNum(r.winPct, 0)}%`} className={pctCls(r.winPct)} sub={`n=${r.n}`} />
                    <Stat label="ALL avgR" value={fmtNum(r.avgR)} className={rCls(r.avgR)} sub={`PF ${fmtNum(r.pf)}`} />
                    <Stat label="IS avgR" value={fmtNum(r.is?.avgR)} className={rCls(r.is?.avgR)} sub={`n=${r.is?.n ?? '—'}`} />
                    <Stat label="OOS avgR" value={fmtNum(r.oos?.avgR)} className={rCls(r.oos?.avgR)} sub={`win ${fmtNum(r.oos?.winPct, 0)}% · n=${r.oos?.n ?? '—'}`} />
                  </div>
                  <div className="flex gap-1.5 flex-wrap items-center text-[10px] font-mono text-slate-400">
                    <span>plateau {fmtNum(r.plateauPct, 0)}%</span>
                    {bestHour && <span className="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-200 border border-amber-500/30 flex items-center gap-1"><Clock size={10} /> best {utcToIstLabel(bestHour.hour)} IST · win {bestHour.winPct}% · avgR {fmtNum(bestHour.avgR)} · n={bestHour.n}</span>}
                    {r.legs?.filter((l) => l.n >= 10).map((l) => (
                      <span key={l.leg} className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10">{l.leg} win {fmtNum(l.winPct, 0)}% · avgR {fmtNum(l.avgR)}</span>
                    ))}
                  </div>
                  <div className="flex gap-1.5 flex-wrap">
                    {(r.folds ?? []).map((f, i) => (
                      <span key={i} className={`px-2 py-0.5 rounded-md text-[10px] font-mono border ${i === (r.folds?.length ?? 0) - 1 ? 'bg-cyan-500/10 text-cyan-200 border-cyan-500/30' : 'bg-white/5 text-slate-400 border-white/10'}`}>
                        {i === (r.folds?.length ?? 0) - 1 ? 'OOS' : `VAL${i + 1}`} n={f.n} · win {fmtNum(f.winPct, 0)}% · avgR <span className={rCls(f.avgR)}>{fmtNum(f.avgR)}</span>
                      </span>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default CryptoLabTab;
