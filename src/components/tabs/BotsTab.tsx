// ============================================================
// src/components/tabs/BotsTab.tsx — BOT LAB: NIFTY / SENSEX F&O
// BACKTEST DESK (rewrite).
// ------------------------------------------------------------
// Old crypto ORB/LVL bot cards removed completely. This desk shows
// ONLY what backtested on real NIFTY / SENSEX history:
//   • DAILY 5y (Yahoo ^NSEI / ^BSESN) + 15m intraday (Angel / Yahoo)
//   • 7 spot strategies scored as BUY CE / BUY PE (F&O translation)
//   • Win rate, avg R, PF, max DD, IS vs OOS — OOS is the truth
//   • Best time-of-day + weekday buckets, live-ready (OOS-validated)
//     strategies highlighted, recent runs history.
// Runs automatically market-closed only (16:30 / 20:30 IST).
// Manual "Run now" replays one symbol on demand. No orders here.
// ============================================================
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlaskConical, RefreshCw, Trophy, Clock, CalendarDays, AlertTriangle,
  TrendingUp, TrendingDown, CheckCircle2, Zap, ShieldCheck,
} from 'lucide-react';
import { apiFetch, getProxyBase } from '../../utils/api';

type TradeStats = { n: number; wins: number; winPct: number; avgR: number; totalR: number; pf: number | null; maxDD: number; expectancyR: number };
type StrategyParams = { adxMin: number; requireSt: boolean; requireMacd: boolean; confluenceMin: number; exitMode: 'fixed' | 'trail'; timeWindow: 'all' | 'morning' | 'noMidday' };
type StrategyResult = {
  symbol: string; timeframe: string; strategy: string; name: string; family: string; desc: string;
  params: StrategyParams;
  stats: TradeStats | null;
  is: TradeStats | null;
  oos: TradeStats | null;
  robustPct: number; dataQuality: 'OK' | 'LOW';
  timeOfDay: Array<{ label: string; n: number; winPct: number; avgR: number }> | null;
  weekday: Array<{ day: string; n: number; winPct: number; avgR: number }> | null;
  tradesSample: Array<{ day: string; leg: string; entry: number; exit: number; r: number; win: boolean; exitWhy: string }>;
  n: number; winPct: number; avgR: number; pf: number | null; maxDD: number;
};

type FnoBacktestRun = {
  ok: boolean; symbol: string; generatedAt: string; coverage?: {
    daily: { from: string; to: string; bars: number; years: number } | null;
    intraday: { from: string; to: string; bars: number; days: number; source: string } | null;
    fiveYearTarget: string; fiveYearMet: boolean;
  } | null;
  strategies: StrategyResult[]; best: StrategyResult | null;
  liveReady: StrategyResult[]; reason?: string;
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

function StrategyCard({ r, liveReady }: { r: StrategyResult; liveReady: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`quantum-panel rounded-2xl p-4 ${liveReady ? 'ring-1 ring-emerald-500/50' : ''}`}>
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          {liveReady ? <Trophy size={16} className="text-emerald-400" /> : <Zap size={16} className="text-cyan-400" />}
          <div>
            <div className="text-sm font-black text-slate-100">{r.name}</div>
            <div className="text-[10px] text-slate-500 font-mono">{r.symbol} · {r.timeframe} · {r.family} · {r.strategy}</div>
          </div>
        </div>
        {liveReady && <span className="px-2 py-0.5 rounded-lg text-[10px] font-black bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">LIVE-READY (OOS ✓)</span>}
      </div>
      <p className="text-[11px] text-slate-500 mt-2">{r.desc} Entry → next bar open · SL 0.5×ATR · Target 1.8R · 0.1R cost haircut. Params IS (first 70%) pe chosen, OOS (last 30%) pe judged.</p>
      <div className="flex flex-wrap gap-1.5 mt-2 text-[10px] font-mono">
        <span className="px-2 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300">
          {r.params.exitMode === 'trail' ? 'Breakeven trail' : 'Fixed exit'} · {r.params.timeWindow} · ADX≥{r.params.adxMin}
          {r.params.requireSt ? ' · ST✓' : ''}{r.params.requireMacd ? ' · MACD✓' : ''}{r.params.confluenceMin > 0 ? ` · conf≥${r.params.confluenceMin}` : ''}
        </span>
        <span className="px-2 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300" title="IS configs me se kitne OOS me positive avgR the — low % = overfit risk">
          Robust {fmtNum(r.robustPct, 0)}% of IS configs OOS-positive
        </span>
        {r.dataQuality === 'LOW' && <span className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300">OOS n &lt; 10 — LOW DATA</span>}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3">
        <Stat label="Win rate" value={`${fmtNum(r.winPct, 1)}%`} className={pctCls(r.winPct)} sub={`${r.n} trades`} />
        <Stat label="Avg R" value={fmtNum(r.avgR)} className={rCls(r.avgR)} />
        <Stat label="Profit factor" value={r.pf == null ? '—' : fmtNum(r.pf)} className={r.pf != null && r.pf >= 1.2 ? 'text-emerald-300' : 'text-amber-300'} />
        <Stat label="Max DD" value={`${fmtNum(r.maxDD)}R`} className="text-rose-300" />
        <Stat label="IS avg R" value={r.is ? fmtNum(r.is.avgR) : '—'} sub={r.is ? `${r.is.n} trades · win ${fmtNum(r.is.winPct, 1)}% · PF ${r.is.pf ?? '—'}` : ''} />
        <Stat label="OOS avg R" value={r.oos ? fmtNum(r.oos.avgR) : '—'} className={rCls(r.oos?.avgR)} sub={r.oos ? `${r.oos.n} trades · win ${fmtNum(r.oos.winPct, 1)}% · PF ${r.oos.pf ?? '—'}` : 'OOS = last 30%'} />
        <Stat label="IS win" value={r.is ? `${fmtNum(r.is.winPct, 1)}%` : '—'} className={pctCls(r.is?.winPct)} />
        <Stat label="OOS win" value={r.oos ? `${fmtNum(r.oos.winPct, 1)}%` : '—'} className={pctCls(r.oos?.winPct)} />
      </div>
      {r.timeOfDay && r.timeOfDay.length > 0 && (
        <div className="mt-3">
          <div className="text-[10px] font-black text-slate-400 flex items-center gap-1"><Clock size={12} /> BEST TIME OF DAY (IST)</div>
          <div className="flex gap-1.5 flex-wrap mt-1">
            {r.timeOfDay.map((t) => (
              <span key={t.label} className={`px-2 py-1 rounded text-[11px] font-mono border ${t.winPct >= 55 ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : t.winPct >= 45 ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-rose-500/10 border-rose-500/30 text-rose-300'}`}>
                {t.label} · {fmtNum(t.winPct, 1)}% · {t.n}t
              </span>
            ))}
          </div>
        </div>
      )}
      {r.weekday && r.weekday.length > 0 && (
        <div className="flex gap-1.5 flex-wrap mt-2">
          {r.weekday.map((w) => (
            <span key={w.day} className="px-2 py-1 rounded text-[11px] font-mono bg-white/5 border border-white/10 text-slate-300">
              {w.day} {fmtNum(w.winPct, 1)}% · {w.n}t
            </span>
          ))}
        </div>
      )}
      <button onClick={() => setOpen(!open)} className="mt-3 text-[11px] font-bold text-cyan-300 hover:text-cyan-200">
        {open ? 'Hide recent trades ▲' : 'Show recent trades ▼'}
      </button>
      {open && r.tradesSample.length > 0 && (
        <div className="mt-2 space-y-1">
          {r.tradesSample.map((t, i) => (
            <div key={i} className="flex justify-between gap-2 text-[11px] font-mono border-b border-white/5 py-1">
              <span className="text-slate-400">{t.day}</span>
              <span className={t.leg === 'BUY CE' ? 'text-emerald-300' : 'text-rose-300'}>{t.leg}</span>
              <span className="text-slate-300">{fmtNum(t.entry)} → {fmtNum(t.exit)}</span>
              <span className={rCls(t.r)}>{t.win ? '✓' : '✗'} {t.r > 0 ? '+' : ''}{fmtNum(t.r)}R · {t.exitWhy}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function BotsTab() {
  const [state, setState] = useState<FnoBacktestState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<FnoBacktestRun | null>(null);
  const [tfFilter, setTfFilter] = useState<'all' | '1d' | '15m'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const j = await fetchJson<FnoBacktestState>('/api/ai/fno-backtest', 15000);
      setState(j);
      setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : 'Backtest state load failed'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  const runNow = useCallback(async (symbol: 'NIFTY' | 'SENSEX') => {
    setRunning(symbol);
    try {
      const j = await fetchJson<FnoBacktestRun>(`/api/ai/fno-backtest/run?symbol=${symbol}`, 120000);
      setRunResult(j);
      if (!j.ok) setError(j.reason || 'Backtest run failed');
      else { setError(null); void load(); }
    } catch (e) { setError(e instanceof Error ? e.message : 'Run failed'); }
    finally { setRunning(null); }
  }, [load]);

  const runDaily = useCallback(async () => {
    setRunning('DAILY');
    try {
      const r = await fetchJson<{ generatedAt: string; runs: FnoBacktestRun[] }>('/api/ai/fno-backtest/run-daily', 180000, 'POST');
      setRunResult(r.runs?.[0] ?? null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'Daily run failed'); }
    finally { setRunning(null); }
  }, [load]);

  const runs = useMemo(() => {
    if (runResult) return [runResult];
    return state?.runs ?? [];
  }, [runResult, state]);

  const allStrategies = useMemo(
    () => runs.flatMap((r) => r.strategies ?? []).filter((s) => tfFilter === 'all' || s.timeframe === tfFilter),
    [runs, tfFilter],
  );
  const liveReadySet = useMemo(
    () => new Set(runs.flatMap((r) => r.liveReady ?? []).map((s) => `${s.symbol}|${s.timeframe}|${s.strategy}`)),
    [runs],
  );

  return (
    <section className="p-3 sm:p-4 space-y-4 max-w-7xl mx-auto">
      <div className="quantum-panel rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3">
        <h2 className="text-base font-black text-slate-100 flex items-center gap-2">
          <FlaskConical size={16} className="text-emerald-400" /> Bot Lab — NIFTY / SENSEX F&O Backtest
        </h2>
        <span className="px-2 py-0.5 rounded-lg text-[10px] font-black bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
          {state?.generatedAt ? `LAST RUN ${new Date(state.generatedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : 'NO AUTO-RUN YET'}
        </span>
        <span className="text-[10px] font-mono text-slate-500">Auto: market-closed only · 16:30 &amp; 20:30 IST</span>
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
        Long signal = <b className="text-emerald-300">BUY CE</b>, short = <b className="text-rose-300">BUY PE</b> on the ATM weekly. Backtest is on the
        spot index (option premium history is not available 5y deep) with the same 0.5×ATR stop / 1.8R target geometry the live desks use,
        plus 0.05% slippage and a 0.1R cost haircut per trade. Params pehle 70% (IS) pe tune hote hain, phir sirf aakhri 30% (OOS) pe
        judge hote hain — <b className="text-white">OOS is the truth</b>. LIVE-READY: OOS n≥20, OOS avg R&gt;0, OOS win≥50%, OOS PF≥1.2,
        max DD≥−15R, IS avg R&gt;0. No orders are placed from this desk.
      </p>

      {error && (
        <div className="quantum-panel rounded-2xl px-4 py-2 text-[11px] font-mono text-amber-300 border border-amber-500/30 flex gap-2 items-center">
          <AlertTriangle size={14} /> {error}
        </div>
      )}

      {runs.length === 0 && !loading && (
        <div className="quantum-panel rounded-2xl p-6 text-center text-slate-400 text-sm">
          <FlaskConical size={20} className="mx-auto mb-2 text-emerald-400" />
          Abhi koi backtest run nahi hai. Scheduler market close ke baad (16:30 / 20:30 IST) automatically run karega,
          ya upar se <b>▶ NIFTY / ▶ SENSEX</b> dabao.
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
            {run.coverage?.intraday && (
              <span className="text-[11px] font-mono text-slate-400">
                15m: {run.coverage.intraday.from} → {run.coverage.intraday.to} · {run.coverage.intraday.bars} bars ({run.coverage.intraday.source})
              </span>
            )}
            {!run.coverage?.intraday && <span className="text-[11px] font-mono text-amber-300">15m data unavailable — daily only</span>}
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
        </div>
      ))}

      {runs.length > 0 && (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-black text-slate-300">TIMEFRAME:</span>
            {([['all', 'All'], ['1d', 'Daily (5y)'], ['15m', '15m intraday']] as const).map(([v, label]) => (
              <button key={v} onClick={() => setTfFilter(v)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-black border ${tfFilter === v ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-white/5 text-slate-400 border-white/10'}`}>
                {label}
              </button>
            ))}
            <span className="text-[11px] font-mono text-slate-500 ml-auto">{allStrategies.length} strategies · sorted by OOS expectancy</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {allStrategies.map((r) => (
              <StrategyCard key={`${r.symbol}|${r.timeframe}|${r.strategy}`} r={r} liveReady={liveReadySet.has(`${r.symbol}|${r.timeframe}|${r.strategy}`)} />
            ))}
            {allStrategies.length === 0 && <div className="text-sm text-slate-500">Is timeframe ke liye koi result nahi.</div>}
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
