// ============================================================
// src/components/tabs/BotsTab.tsx — BOT LAB: NIFTY / SENSEX F&O
// SUPER-INTELLIGENCE BACKTEST DESK (v3 rewrite).
// ------------------------------------------------------------
// Daily market-closed auto-run (16:30 & 20:30 IST) on last 5y
// daily + last ~90d 15m history. Hamare LIVE logics — Monetery
// pack (14) + core seats (8) — F&O translation (long=BUY CE,
// short=BUY PE) me backtest hoti hain, walk-forward folds +
// plateau rule se overfit-filtered.
// Ye tab batata hai: KIS strategy, KIS symbol, KIS TIME par
// OOS win rate zyada hai. No orders here.
// ============================================================
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlaskConical, RefreshCw, Trophy, Clock, CalendarDays, AlertTriangle,
  TrendingUp, TrendingDown, CheckCircle2, ShieldCheck, Target, Timer, Plug, Activity,
} from 'lucide-react';
import { apiFetch, getProxyBase } from '../../utils/api';

type TradeStats = { n: number; wins: number; winPct: number; avgR: number; totalR: number; pf: number | null; maxDD: number; expectancyR: number };
type StrategyParams = { adxMin: number; requireSt: boolean; requireMacd: boolean; confluenceMin: number; exitMode: 'fixed' | 'trail' | 'partial'; rr: number; htfMode: string; timeWindow: string; entryMode?: string; nr7Only?: boolean; rvolMin?: number };
type StrategyResult = {
  symbol: string; timeframe: string; strategy: string; name: string; family: string; source: 'core' | 'monetery'; desc: string;
  params: StrategyParams;
  stats: TradeStats | null;
  is: TradeStats | null;
  oos: TradeStats | null;
  folds: Array<{ n: number; winPct: number; avgR: number }>;
  plateauPct: number; dataQuality: 'OK' | 'LOW';
  timeOfDay: Array<{ label: string; n: number; winPct: number; avgR: number }> | null;
  weekday: Array<{ day: string; n: number; winPct: number; avgR: number }> | null;
  legs: Array<{ leg: 'BUY CE' | 'BUY PE'; n: number; winPct: number | null; avgR: number | null }>;
  tradesSample: Array<{ day: string; leg: string; entry: number; exit: number; r: number; win: boolean; exitWhy: string }>;
  n: number; winPct: number; avgR: number; pf: number | null; maxDD: number;
};

  type FnoBacktestRun = {
  ok: boolean; symbol: string; generatedAt: string; reason?: string;
  coverage?: {
    daily: { from: string; to: string; bars: number; years: number; source?: string } | null;
    intraday: { from: string; to: string; bars: number; days: number; source: string } | null;
    frames?: Partial<Record<'1m' | '5m' | '15m' | '4h' | '1d', { from: string; to: string; bars: number; days: number } | null>>;
    fiveYearTarget: string; fiveYearMet: boolean;
  } | null;
  strategies: StrategyResult[]; best: StrategyResult | null;
  bestTime: { label: string; winPct: number | null; avgR: number; totalN: number } | null;
  liveReady: StrategyResult[];
  watchlist?: StrategyResult[];
};

type FnoBacktestState = {
  ok: boolean; generatedAt: string | null; reason?: string;
  runs: FnoBacktestRun[];
  history: Array<{ generatedAt: string; symbols: Array<{ symbol: string; ok: boolean; best: { strategy: string; timeframe: string; winPct: number; oosAvgR: number | null } | null }> }>;
};

const fmtNum = (v: number | null | undefined, d = 2) =>
  v == null || !Number.isFinite(v) ? '—' : v.toFixed(d);

function pctCls(p: number | null | undefined) {
  return p == null ? 'text-slate-400' : p >= 50 ? 'text-emerald-400' : p >= 40 ? 'text-amber-300' : 'text-rose-400';
}
function rCls(r: number | null | undefined) {
  return r == null ? 'text-slate-400' : r > 0 ? 'text-emerald-400' : r < 0 ? 'text-rose-400' : 'text-slate-300';
}
function legCls(leg: string) {
  return leg === 'BUY CE' ? 'text-emerald-300' : 'text-rose-300';
}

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

function FoldChips({ folds }: { folds: StrategyResult['folds'] }) {
  if (!folds?.length) return null;
  return (
    <div className="flex gap-1.5 flex-wrap">
      {folds.map((f, i) => (
        <span key={i} className={`px-2 py-0.5 rounded-md text-[10px] font-mono border ${i === folds.length - 1 ? 'bg-cyan-500/10 text-cyan-200 border-cyan-500/30' : 'bg-white/5 text-slate-400 border-white/10'}`}>
          {i === folds.length - 1 ? 'OOS' : `VAL${i + 1}`} n={f.n} · win {fmtNum(f.winPct, 0)}% · avgR <span className={rCls(f.avgR)}>{fmtNum(f.avgR)}</span>
        </span>
      ))}
    </div>
  );
}

function StrategyCard({ r, liveReady }: { r: StrategyResult; liveReady: boolean }) {
  const bestTod = (r.timeOfDay ?? []).filter((b) => b.n >= 5).sort((a, b) => b.winPct - a.winPct)[0];
  const bestLeg = (r.legs ?? []).filter((l) => l.n >= 10 && l.winPct != null).sort((a, b) => (b.winPct ?? 0) - (a.winPct ?? 0))[0];
  return (
    <article className={`rounded-2xl border p-3 space-y-2.5 ${liveReady ? 'bg-emerald-950/20 border-emerald-500/40' : 'bg-slate-900/30 border-slate-800/70'}`}>
      <div className="flex items-start gap-2 flex-wrap">
        <div className="min-w-0">
          <h4 className="text-sm font-black text-slate-100 leading-tight">{r.name}</h4>
          <p className="text-[10px] text-slate-500 leading-snug mt-0.5">{r.desc}</p>
        </div>
        <span className="ml-auto flex gap-1 shrink-0">
          <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-white/5 text-slate-400 border border-white/10">{r.symbol} · {r.timeframe}</span>
          <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border ${r.source === 'monetery' ? 'bg-violet-500/10 text-violet-300 border-violet-500/30' : 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30'}`}>{r.source === 'monetery' ? 'MONETERY' : 'CORE'}</span>
          <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border ${r.dataQuality === 'OK' ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-amber-500/10 text-amber-300 border-amber-500/30'}`}>{r.dataQuality === 'OK' ? 'OOS n≥20' : 'LOW n'}</span>
          {liveReady && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-emerald-500 text-emerald-950">★ LIVE-READY</span>}
        </span>
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        <Stat label="OOS win" value={`${fmtNum(r.oos?.winPct, 1)}%`} className={pctCls(r.oos?.winPct)} sub={`n=${r.oos?.n ?? '—'}`} />
        <Stat label="OOS avg R" value={fmtNum(r.oos?.avgR)} className={rCls(r.oos?.avgR)} sub={`PF ${fmtNum(r.oos?.pf)}`} />
        <Stat label="IS win" value={`${fmtNum(r.is?.winPct, 1)}%`} className={pctCls(r.is?.winPct)} sub={`n=${r.is?.n ?? '—'}`} />
        <Stat label="Plateau" value={`${fmtNum(r.plateauPct, 0)}%`} className={rCls(r.plateauPct)} sub="neighbours ≥50% OK" />
      </div>
      <FoldChips folds={r.folds} />
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] font-mono">
        <span className="text-slate-500">ALL: n={r.n} · win <span className={pctCls(r.winPct)}>{fmtNum(r.winPct, 1)}%</span> · avgR <span className={rCls(r.avgR)}>{fmtNum(r.avgR)}</span> · maxDD <span className="text-slate-300">{fmtNum(r.maxDD)}R</span></span>
        {bestTod && <span className="text-slate-400 flex items-center gap-1"><Timer size={11} className="text-cyan-400" /> Best time: <b className="text-cyan-200">{bestTod.label}</b> · win <span className={pctCls(bestTod.winPct)}>{fmtNum(bestTod.winPct, 1)}%</span> (n={bestTod.n})</span>}
        {bestLeg && <span className="text-slate-400 flex items-center gap-1"><Target size={11} className="text-emerald-400" /> Best leg: <b className={legCls(bestLeg.leg)}>{bestLeg.leg}</b> · win <span className={pctCls(bestLeg.winPct)}>{fmtNum(bestLeg.winPct, 1)}%</span> (n={bestLeg.n})</span>}
      </div>
      <div className="text-[10px] font-mono text-slate-500">
        params: {r.params.exitMode} · RR {r.params.rr} · entry {r.params.entryMode ?? 'next-open'} · conf≥{r.params.confluenceMin} · ADX≥{r.params.adxMin} · ST {r.params.requireSt ? '✓' : '—'} · MACD {r.params.requireMacd ? '✓' : '—'} · HTF {r.params.htfMode} · {r.params.timeWindow}{r.params.nr7Only ? ' · NR7-only' : ''}{r.params.rvolMin ? ` · RVOL≥${r.params.rvolMin}` : ''}
      </div>
      {r.tradesSample?.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-[10px] font-mono">
            <thead><tr className="text-slate-500 text-left"><th className="py-0.5 pr-2">Day</th><th className="py-0.5 pr-2">Leg</th><th className="py-0.5 pr-2">Entry</th><th className="py-0.5 pr-2">Exit</th><th className="py-0.5 pr-2">R</th><th className="py-0.5">Why</th></tr></thead>
            <tbody>
              {r.tradesSample.map((t, i) => (
                <tr key={i} className="border-t border-white/5">
                  <td className="py-0.5 pr-2 text-slate-400">{t.day}</td>
                  <td className={`py-0.5 pr-2 font-bold ${legCls(t.leg)}`}>{t.leg}</td>
                  <td className="py-0.5 pr-2 text-slate-300">{fmtNum(t.entry)}</td>
                  <td className="py-0.5 pr-2 text-slate-300">{fmtNum(t.exit)}</td>
                  <td className={`py-0.5 pr-2 ${rCls(t.r)}`}>{fmtNum(t.r)}</td>
                  <td className="py-0.5 text-slate-500">{t.exitWhy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </article>
  );
}

export default function BotsTab() {
  const [state, setState] = useState<FnoBacktestState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<FnoBacktestRun | null>(null);
  const [tfFilter, setTfFilter] = useState<'all' | '1m' | '5m' | '15m' | '4h' | '1d'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'core' | 'monetery'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const j = await fetchJson<FnoBacktestState>('/api/ai/fno-backtest', 15000);
      setState(j);
      setRunResult(null);
      setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : 'Backtest state load failed'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Hourly lab loop status (F&O desk only — CoinDCX shows in Crypto Lab).
  const [hourly, setHourly] = useState<{
    enabled: boolean;
    fno?: { lastRunAt: number; ingested: number; ok: number; total: number } | null;
    feedback?: { entries: number; summary: Array<{ desk: string; n: number; wins: number; losses: number; winPct: number | null; pnl: number | null; attributed: number }> } | null;
  } | null>(null);
  const loadHourly = useCallback(async () => {
    try { setHourly(await fetchJson('/api/ai/lab-hourly/status', 8000)); } catch { /* non-fatal */ }
  }, []);
  useEffect(() => { loadHourly(); const t = setInterval(loadHourly, 60_000); return () => clearInterval(t); }, [loadHourly]);

  // NSE official MCP (keyless) — health + live index + daily coverage.
  const [mcpHealth, setMcpHealth] = useState<{ bhavcopy: boolean; cmmkt: boolean; ms: number; at: string } | null>(null);
  const [mcpLive, setMcpLive] = useState<{ index: { indexName: string; last: number; change: number; percChange: number; open: number; high: number; low: number } } | null>(null);
  const [mcpDaily, setMcpDaily] = useState<{ bars: number; from: string; to: string; years: number } | null>(null);
  // SENSEX daily coverage comes from the persisted backtest run (Yahoo
  // ^BSESN) — the NSE MCP daily-coverage probe legitimately 404s for
  // BSE indices (no Bhavcopy), which previously made the UI imply
  // Sensex had no data. Show the real Yahoo coverage instead.
  const sensexCoverage = useMemo(() => {
    const r = state?.runs?.find((x) => x.symbol === 'SENSEX');
    return r?.coverage?.daily ?? null;
  }, [state?.runs]);
  const loadMcp = useCallback(async () => {
    try {
      const [h, live, cov] = await Promise.all([
        fetchJson<{ bhavcopy: boolean; cmmkt: boolean; ms: number; at: string }>('/api/ai/nse-mcp/health', 15000),
        fetchJson<{ index: { indexName: string; last: number; change: number; percChange: number; open: number; high: number; low: number } }>('/api/ai/nse-mcp/live-index', 15000),
        // NIFTY-only probe: Bhavcopy has no BSE coverage, so asking
        // for SENSEX here always 404s — never probe it.
        fetchJson<{ bars: number; from: string; to: string; years: number }>('/api/ai/nse-mcp/daily-coverage?symbol=NIFTY', 20000),
      ]);
      setMcpHealth(h); setMcpLive(live); setMcpDaily(cov);
    } catch { /* MCP is an enhancement — the tab works without it */ }
  }, []);

  useEffect(() => {
    loadMcp();
    const id = setInterval(loadMcp, 60_000);
    return () => clearInterval(id);
  }, [loadMcp]);

  const runNow = useCallback(async (symbol: 'NIFTY' | 'SENSEX') => {
    setRunning(symbol);
    try {
      const j = await fetchJson<FnoBacktestRun>(`/api/ai/fno-backtest/run?symbol=${symbol}`, 300000);
      setRunResult(j);
      if (!j.ok) setError(j.reason || 'Backtest run failed');
      else { setError(null); void load(); }
    } catch (e) { setError(e instanceof Error ? e.message : 'Run failed'); }
    finally { setRunning(null); }
  }, [load]);

  const runDaily = useCallback(async () => {
    setRunning('DAILY');
    try {
      await fetchJson<{ generatedAt: string; runs: FnoBacktestRun[] }>('/api/ai/fno-backtest/run-daily', 600000, 'POST');
      setRunResult(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'Daily run failed'); }
    finally { setRunning(null); }
  }, [load]);

  const runs = useMemo(() => {
    if (runResult) return [runResult];
    return state?.runs ?? [];
  }, [runResult, state]);

  const allStrategies = useMemo(
    () => runs.flatMap((r) => r.strategies ?? [])
      .filter((s) => (tfFilter === 'all' || s.timeframe === tfFilter) && (sourceFilter === 'all' || s.source === sourceFilter)),
    [runs, tfFilter, sourceFilter],
  );
  const liveReadySet = useMemo(
    () => new Set(runs.flatMap((r) => r.liveReady ?? []).map((s) => `${s.symbol}|${s.timeframe}|${s.strategy}`)),
    [runs],
  );
  // Cross-symbol: which symbol + timeframe wins on OOS avgR.
  const symbolLeader = useMemo(() => {
    const bySym = new Map<string, StrategyResult>();
    for (const r of runs) {
      const best = (r.strategies ?? []).filter((s) => s.oos && s.oos.n >= 20).sort((a, b) => (b.oos?.avgR ?? -9) - (a.oos?.avgR ?? -9))[0];
      if (best) bySym.set(r.symbol, best);
    }
    return [...bySym.values()].sort((a, b) => (b.oos?.avgR ?? -9) - (a.oos?.avgR ?? -9));
  }, [runs]);

  return (
    <section className="p-3 sm:p-4 space-y-4 max-w-7xl mx-auto">
      <div className="quantum-panel rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3">
        <h2 className="text-base font-black text-slate-100 flex items-center gap-2">
          <FlaskConical size={16} className="text-emerald-400" /> Bot Lab — NIFTY / SENSEX F&O Super-Intelligence Backtest
        </h2>
        <span className="px-2 py-0.5 rounded-lg text-[10px] font-black bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
          {state?.generatedAt ? `LAST RUN ${new Date(state.generatedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : 'NO AUTO-RUN YET'}
        </span>
        <span className="text-[10px] font-mono text-slate-500">Auto: hourly IST :02 + daily market-closed 16:30 &amp; 20:30 IST · Daily 5y + 15m ~90d</span>
        <div className="ml-auto flex gap-2 flex-wrap">
          <button onClick={() => runNow('NIFTY')} disabled={!!running} className="px-3 py-1.5 rounded-xl text-[11px] font-black bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 disabled:opacity-50">
            {running === 'NIFTY' ? 'RUNNING…' : '▶ NIFTY'}
          </button>
          <button onClick={() => runNow('SENSEX')} disabled={!!running} className="px-3 py-1.5 rounded-xl text-[11px] font-black bg-rose-500/10 text-rose-300 border border-rose-500/30 disabled:opacity-50">
            {running === 'SENSEX' ? 'RUNNING…' : '▶ SENSEX'}
          </button>
          <button onClick={runDaily} disabled={!!running} className="px-3 py-1.5 rounded-xl text-[11px] font-black bg-cyan-500/10 text-cyan-300 border border-cyan-500/30 disabled:opacity-50">
            {running === 'DAILY' ? 'RUNNING…' : '▶ RUN BOTH'}
          </button>
          <button onClick={load} disabled={loading} className="px-3 py-1.5 rounded-xl text-[11px] font-black bg-white/5 text-slate-300 border border-white/10 disabled:opacity-50">
            <RefreshCw size={12} className={`inline ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      <p className="text-[11px] text-slate-500 leading-relaxed">
        Long = <b className="text-emerald-300">BUY CE</b>, short = <b className="text-rose-300">BUY PE</b> (ATM weekly). Hamare live logics — Monetery pack + core seats —
        5 saal daily + 90 din 15m pe walk-forward folds (IS→VAL→OOS) se judge hote hain, plateau rule (±config neighbours)
        se lucky-peak filter hota hai. <b className="text-white">OOS is the truth</b>. LIVE-READY: IS <b className="text-slate-200">aur</b> OOS dono positive, har fold positive,
        OOS n≥10, OOS win≥45%, PF≥1.15, plateau≥50%, max DD≥−20R. Spot-index proxy hai (option theta/expiry nahi model) — no orders placed.
      </p>

      {error && (
        <div className="quantum-panel rounded-2xl px-4 py-2 text-[11px] font-mono text-amber-300 border border-amber-500/30 flex gap-2 items-center">
          <AlertTriangle size={14} /> {error}
        </div>
      )}

      {hourly && (
        <div className="quantum-panel rounded-2xl px-4 py-2 text-[11px] font-mono text-slate-400 flex gap-2 items-center flex-wrap">
          <Timer size={13} className={hourly.enabled ? 'text-cyan-400' : 'text-slate-500'} />
          Hourly loop (IST :00): {hourly.enabled ? 'ON' : 'OFF'}
          {hourly.fno?.lastRunAt ? ` · last F&O run ${new Date(hourly.fno.lastRunAt).toLocaleString()} (${hourly.fno.ok}/${hourly.fno.total} ok · ${hourly.fno.ingested} real trades ingested)` : ' · waiting for first hourly run'}
          {hourly.feedback?.summary?.length ? ` · real-trade feedback: ${hourly.feedback.summary.map(s => `${s.desk} ${s.n} trades (${s.winPct != null ? fmtNum(s.winPct, 1) + '% win' : '—'})`).join(' · ')}` : ''}
        </div>
      )}

      {runs.length === 0 && !loading && (
        <div className="quantum-panel rounded-2xl p-6 text-center text-slate-400 text-sm">
          <FlaskConical size={20} className="mx-auto mb-2 text-emerald-400" />
          Abhi koi backtest run nahi hai. Hourly loop (IST :00) automatically run karega,
          ya upar se <b>▶ NIFTY / ▶ SENSEX</b> dabao.
        </div>
      )}

      {(mcpHealth || mcpLive || mcpDaily || sensexCoverage) && (
        <div className="quantum-panel rounded-2xl p-4 space-y-2">
          <h3 className="text-sm font-black text-white flex items-center gap-2"><Plug size={14} className="text-cyan-400" /> NSE Official MCP — keyless live data</h3>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono text-slate-300">
            <span>Bhavcopy (history): <b className={mcpHealth?.bhavcopy ? 'text-emerald-400' : 'text-rose-400'}>{mcpHealth?.bhavcopy ? 'CONNECTED' : 'DOWN'}</b></span>
            <span>Live market (cmmkt): <b className={mcpHealth?.cmmkt ? 'text-emerald-400' : 'text-rose-400'}>{mcpHealth?.cmmkt ? 'CONNECTED' : 'DOWN'}</b></span>
            {mcpHealth && <span>ping {mcpHealth.ms}ms</span>}
            {mcpDaily && <span>NIFTY 50 daily (NSE MCP Bhavcopy): {mcpDaily.bars} bars · {mcpDaily.from} → {mcpDaily.to} · {fmtNum(mcpDaily.years, 2)}y</span>}
            {sensexCoverage && <span>SENSEX daily (Yahoo ^BSESN): {sensexCoverage.bars} bars · {sensexCoverage.from} → {sensexCoverage.to} · {fmtNum(sensexCoverage.years, 2)}y</span>}
            {mcpLive?.index && (
              <span>
                <b className="text-slate-100">{mcpLive.index.indexName}</b> {fmtNum(mcpLive.index.last, 1)}
                <span className={mcpLive.index.change >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {' '}{mcpLive.index.change >= 0 ? '+' : ''}{fmtNum(mcpLive.index.change, 1)} ({fmtNum(mcpLive.index.percChange, 2)}%)
                </span>
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500">NIFTY daily: NSE Bhavcopy MCP (official, Yahoo fallback). SENSEX BSE index hai — Bhavcopy me nahi, isliye daily Yahoo ^BSESN (5y) se aata hai. Intraday 1m/5m/15m/4h Angel One + Yahoo se.</p>
        </div>
      )}

      {hourly?.feedback?.summary?.some((s) => s.desk === 'fno') && (
        <div className="quantum-panel rounded-2xl p-4 space-y-2">
          <h3 className="text-sm font-black text-white flex items-center gap-2"><Activity size={14} className="text-cyan-400" /> Real-trade feedback — F&O desk only</h3>
          <p className="text-[11px] text-slate-400 font-mono">
            {hourly.feedback.summary.filter((s) => s.desk === 'fno').map((s) => `${s.desk}: ${s.n} closed real trades · ${s.winPct != null ? fmtNum(s.winPct, 1) + '% win' : '—'} · PnL ${s.pnl != null ? fmtNum(s.pnl, 0) : '—'} · strategy-attributed ${s.attributed}`).join(' · ')}
          </p>
          <p className="text-[11px] text-slate-500">Har IST hour pe closed NSE F&O (live + paper) trades lab-feedback ledger me ingest hote hain — sirf F&O desk ke. F&O position records me strategy attribution nahi hai, isliye feedback symbol-level hai (strategy attribution kabhi fabricate nahi hoti).</p>
        </div>
      )}

      {symbolLeader.length > 0 && (
        <div className="quantum-panel rounded-2xl p-4 space-y-2">
          <h3 className="text-sm font-black text-white flex items-center gap-2"><Trophy size={14} className="text-amber-400" /> WINNER BOARD — OOS avg R (n≥20)</h3>
          <div className="grid gap-2 md:grid-cols-2">
            {symbolLeader.map((s) => (
              <div key={s.symbol} className="rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-2 flex flex-wrap gap-x-3 gap-y-1 items-center">
                <span className={`text-sm font-black ${s.symbol === 'NIFTY' ? 'text-emerald-300' : 'text-rose-300'}`}>{s.symbol}</span>
                <span className="text-[11px] text-slate-200 font-bold">{s.name} <span className="text-slate-500">({s.timeframe} · {s.source})</span></span>
                <span className="ml-auto text-[11px] font-mono">OOS win <span className={pctCls(s.oos?.winPct)}>{fmtNum(s.oos?.winPct, 1)}%</span> · avgR <span className={rCls(s.oos?.avgR)}>{fmtNum(s.oos?.avgR)}</span> · n={s.oos?.n}</span>
              </div>
            ))}
          </div>
          {runs.some((r) => r.bestTime) && (
            <div className="text-[11px] font-mono text-slate-400 flex items-center gap-2">
              <Clock size={12} className="text-cyan-400" />
              {runs.map((r) => r.bestTime && (
                <span key={r.symbol}>{r.symbol} best time: <b className="text-cyan-200">{r.bestTime.label}</b> · avgR <span className={rCls(r.bestTime.avgR)}>{fmtNum(r.bestTime.avgR)}</span> (n={r.bestTime.totalN})</span>
              ))}
            </div>
          )}
        </div>
      )}

      {runs.map((run) => (
        <div key={`${run.symbol}-${run.generatedAt}`} className="space-y-3">
          <div className="quantum-panel rounded-2xl p-4 flex flex-wrap items-center gap-3">
            <h3 className="text-sm font-black text-white flex items-center gap-2">
              {run.symbol === 'NIFTY' ? <TrendingUp size={15} className="text-emerald-400" /> : <TrendingDown size={15} className="text-rose-400" />}
              {run.symbol} F&O
            </h3>
            {run.coverage?.daily && (
              <span className="text-[11px] font-mono text-slate-400">
                Daily: {run.coverage.daily.from} → {run.coverage.daily.to} · {run.coverage.daily.bars} bars · {fmtNum(run.coverage.daily.years, 2)}y
                {run.coverage.fiveYearMet ? ' ✓ 5y' : ` · target ${run.coverage.fiveYearTarget}`}
              </span>
            )}
            {run.coverage?.frames && Object.entries(run.coverage.frames).filter(([, v]) => v).map(([tf, v]) => (
              <span key={tf} className="text-[11px] font-mono text-slate-400">
                {tf}: {v!.from} → {v!.to} · {v!.bars} bars
              </span>
            ))}
            {!run.coverage?.frames && !run.coverage?.intraday && <span className="text-[11px] font-mono text-amber-300">intraday data unavailable — daily only</span>}
            {run.best && (
              <span className="ml-auto text-[11px] font-mono text-emerald-300">
                Best (OOS-ranked): {run.best.name} · {run.best.timeframe} · win {fmtNum(run.best.winPct, 1)}% · avgR {fmtNum(run.best.avgR)}
              </span>
            )}
          </div>
          {run.liveReady?.length > 0 && (
            <div className="flex gap-2 flex-wrap">
              {run.liveReady.map((s) => (
                <span key={`${s.timeframe}-${s.strategy}`} className="px-2 py-1 rounded-lg text-[11px] font-mono bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                  <CheckCircle2 size={12} className="inline mr-1" />{s.name} ({s.timeframe}) — OOS win {fmtNum(s.oos?.winPct, 1)}% · avgR {fmtNum(s.oos?.avgR)}
                </span>
              ))}
            </div>
          )}
          {run.liveReady?.length === 0 && run.ok && (
            <div className="text-[11px] font-mono text-amber-300 flex items-center gap-1.5">
              <ShieldCheck size={13} /> Koi strategy OOS-validated nahi — IS-only winners pe trade mat lo.
            </div>
          )}
          {(run.watchlist?.length ?? 0) > 0 && (
            <div className="flex gap-2 flex-wrap items-center">
              <span className="text-[11px] font-black text-slate-400">👀 WATCHLIST (OOS-positive, not yet proven):</span>
              {(run.watchlist ?? []).map((s) => (
                <span key={`${s.timeframe}-${s.strategy}`} className="px-2 py-1 rounded-lg text-[11px] font-mono bg-cyan-500/10 border border-cyan-500/30 text-cyan-300">
                  {s.name} ({s.timeframe}) — OOS win {fmtNum(s.oos?.winPct, 1)}% · avgR {fmtNum(s.oos?.avgR)} · n={s.oos?.n}
                </span>
              ))}
            </div>
          )}
        </div>
      ))}

      {runs.length > 0 && (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-black text-slate-300">TF:</span>
            {([['all', 'All'], ['1m', '1m (5d)'], ['5m', '5m (1mo)'], ['15m', '15m (1mo)'], ['4h', '4h (2y)'], ['1d', 'Daily (5y)']] as const).map(([v, label]) => (
              <button key={v} onClick={() => setTfFilter(v)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${tfFilter === v ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>
                {label}
              </button>
            ))}
            <span className="text-xs font-black text-slate-300 ml-2">SOURCE:</span>
            {([['all', 'All'], ['core', 'Core'], ['monetery', 'Monetery']] as const).map(([v, label]) => (
              <button key={v} onClick={() => setSourceFilter(v)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${sourceFilter === v ? 'bg-violet-500/20 text-violet-200 border-violet-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>
                {label}
              </button>
            ))}
            <span className="text-[11px] font-mono text-slate-500 ml-auto">{allStrategies.length} strategies · sorted by OOS expectancy</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {allStrategies.map((r) => (
              <StrategyCard key={`${r.symbol}|${r.timeframe}|${r.strategy}`} r={r} liveReady={liveReadySet.has(`${r.symbol}|${r.timeframe}|${r.strategy}`)} />
            ))}
            {allStrategies.length === 0 && <div className="text-sm text-slate-500">Is filter ke liye koi result nahi.</div>}
          </div>
        </>
      )}

      {state?.history && state.history.length > 0 && (
        <div className="quantum-panel rounded-2xl p-4">
          <h3 className="text-sm font-black text-white flex items-center gap-2"><CalendarDays size={14} className="text-cyan-400" /> RUN HISTORY (auto, market-closed)</h3>
          <div className="mt-2 space-y-1">
            {[...state.history].reverse().slice(0, 10).map((h, i) => (
              <div key={i} className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-mono border-b border-white/5 py-1.5">
                <span className="text-slate-500">{new Date(h.generatedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                {h.symbols.map((s) => (
                  <span key={s.symbol} className="text-slate-300">
                    {s.symbol}: {s.ok && s.best ? `${s.best.strategy} ${s.best.timeframe} win ${fmtNum(s.best.winPct, 1)}%` : 'failed'}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="text-[11px] text-slate-600 text-center leading-relaxed">
        Educational backtest — not investment advice. Spot-index backtest = F&O direction proxy; real option premium
        theta/cost is worse than the 0.1R haircut. Live execution hamesha NSE F&O desk ke multi-gate board se.
      </p>
    </section>
  );
}
