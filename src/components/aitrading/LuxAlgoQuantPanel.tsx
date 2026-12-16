// ============================================================
// src/components/aitrading/LuxAlgoQuantPanel.tsx — v21.55
// ------------------------------------------------------------
// Compact, zero-polling LuxAlgo Quant & MCP Hub for India F&O and
// Crypto desks:
//   1. MFE / MAE Capture Ratio & Expectancy Leakage Breakdown
//   2. Prop-Firm Monte Carlo Risk-of-Ruin & Recommended Risk Scale
//   3. Conditional Edge Stats (Wilson 95% CI by Market Regime)
//   4. Live Pine-Formula Evaluator (ta.ema / ta.sma / ta.rsi / ta.crossover)
//   5. LuxAlgo MCP Status & Library Concept Search (/api/mcp/luxalgo/*)
// ============================================================
import { memo, useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../utils/api';

interface LeakageBucket {
  n: number;
  pnl: number;
  sumR: number;
  sumPeakR: number;
}
interface LeakageSummary {
  n: number;
  wins?: number;
  losses?: number;
  winRatePct?: number | null;
  netPnl?: number | null;
  avgMfeR?: number | null;
  avgRealizedR?: number | null;
  captureRatio?: number | null;
  neverGreenPct?: number | null;
  wentGreenThenLostPct?: number | null;
  byReason?: Record<string, LeakageBucket>;
  leaks?: Array<{ code: string; severity: string; detail: string }>;
}
interface McSim {
  ok: boolean;
  sampleSize: number;
  winRatePct?: number | null;
  expectancyR?: number | null;
  profitFactor?: number | null;
  quarterKellyPct?: number | null;
  pPositivePct?: number | null;
  pRuinPct?: number | null;
  medianReturnPct?: number | null;
  p5WorstReturnPct?: number | null;
  recommendedRiskScale?: number;
  verdict?: string;
}
interface EdgeBucket {
  n: number;
  wins: number;
  winRatePct: number | null;
  wilsonLowPct: number | null;
  wilsonHighPct: number | null;
  expectancyR: number | null;
  verdict: string;
}
interface AnalyticsResp {
  ok: boolean;
  cryptoLeakage?: LeakageSummary;
  indiaLeakage?: LeakageSummary;
  monteCarloCrypto?: McSim;
  monteCarloIndia?: McSim;
  edgeByRegime?: Record<string, EdgeBucket>;
  edgeByMode?: Record<string, EdgeBucket>;
  mcp?: {
    endpoint?: string;
    remoteConnected?: boolean;
    remoteToolCount?: number;
    remoteError?: string | null;
    localEngine?: string;
    localConcepts?: Array<{ id: string; family: string; name: string; edgeNote: string }>;
  };
}
interface PineEvalResp {
  ok: boolean;
  symbol?: string;
  formula?: string;
  latestValue?: number | null;
  triggered?: boolean;
  recentTrueBars?: number;
  error?: string;
}

const r2 = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? v.toFixed(2) : '—');

export const LuxAlgoQuantPanel = memo(function LuxAlgoQuantPanel({
  desk = 'CRYPTO',
}: {
  desk?: 'CRYPTO' | 'INDIA';
}) {
  const [data, setData] = useState<AnalyticsResp | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [formula, setFormula] = useState('ta.ema(close, 9) > ta.ema(close, 21) and ta.rsi(close, 14) > 55');
  const [pineSym, setPineSym] = useState(desk === 'INDIA' ? 'NIFTY' : 'BTC');
  const [pineOut, setPineOut] = useState<PineEvalResp | null>(null);
  const [pineBusy, setPineBusy] = useState(false);
  const [mcpConnecting, setMcpConnecting] = useState(false);

  const loadAnalytics = useCallback(async () => {
    setBusy(true);
    try {
      const r = await apiFetch('/api/mcp/luxalgo/analytics', { signal: AbortSignal.timeout(15_000) });
      const j: AnalyticsResp = await r.json().catch(() => ({ ok: false }));
      if (j?.ok) setData(j);
    } catch {
      /* retain previous state */
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  const probeMcp = useCallback(async () => {
    setMcpConnecting(true);
    try {
      await apiFetch('/api/mcp/luxalgo/tools?force=1', { signal: AbortSignal.timeout(12_000) });
      await loadAnalytics();
    } catch {
      /* offline handled cleanly */
    } finally {
      setMcpConnecting(false);
    }
  }, [loadAnalytics]);

  const runPine = useCallback(async () => {
    if (!formula.trim() || pineBusy) return;
    setPineBusy(true);
    setPineOut(null);
    try {
      const r = await apiFetch('/api/mcp/luxalgo/pine-eval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          formula: formula.trim(),
          symbol: pineSym.trim().toUpperCase() || (desk === 'INDIA' ? 'NIFTY' : 'BTC'),
          market: desk === 'INDIA' ? 'INDIA' : 'CRYPTO',
          tf: '5m',
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const j: PineEvalResp = await r.json().catch(() => ({ ok: false, error: 'Bad response' }));
      setPineOut(j);
    } catch (e) {
      setPineOut({ ok: false, error: (e as Error)?.message || 'Eval failed' });
    } finally {
      setPineBusy(false);
    }
  }, [formula, pineBusy, pineSym, desk]);

  const leak = desk === 'INDIA' ? data?.indiaLeakage : data?.cryptoLeakage;
  const mc = desk === 'INDIA' ? data?.monteCarloIndia : data?.monteCarloCrypto;
  const regimes = data?.edgeByRegime ? Object.entries(data.edgeByRegime).filter(([, v]) => v.n > 0) : [];

  return (
    <div className="quantum-panel rounded-2xl border border-indigo-500/25 p-3.5 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-black tracking-wider text-indigo-300">
            📐 LUXALGO QUANT &amp; MCP LAB ({desk})
          </span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-black border ${
            data?.mcp?.remoteConnected
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
              : 'bg-cyan-500/15 text-cyan-300 border-cyan-400/30'
          }`}>
            {data?.mcp?.remoteConnected
              ? `MCP LIVE · ${data.mcp.remoteToolCount ?? 0} tools`
              : 'LOCAL QUANT + MCP BRIDGE READY'}
          </span>
          {mc?.ok && (
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border ${
              mc.verdict === 'THROTTLE_DRAWDOWN'
                ? 'bg-rose-500/15 text-rose-300 border-rose-400/35'
                : mc.verdict === 'SCALE_UP_EDGE'
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                  : 'bg-slate-800/70 text-slate-300 border-white/10'
            }`}>
              MC Risk Scale {mc.recommendedRiskScale}× · EV {r2(mc.expectancyR)}R
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={probeMcp}
            disabled={mcpConnecting}
            className="px-2.5 py-1 rounded-lg text-[10px] font-black bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-200 border border-indigo-400/35 disabled:opacity-40 cursor-pointer"
          >
            {mcpConnecting ? 'Syncing MCP…' : 'Sync LuxAlgo MCP'}
          </button>
          <button
            onClick={loadAnalytics}
            disabled={busy}
            className="px-2.5 py-1 rounded-lg text-[10px] font-black bg-slate-800 hover:bg-slate-700 text-slate-200 border border-white/10 disabled:opacity-40 cursor-pointer"
          >
            {busy ? 'Refreshing…' : 'Refresh Stats'}
          </button>
          <button
            onClick={() => setExpanded(v => !v)}
            className="px-2.5 py-1 rounded-lg text-[10px] font-black bg-white/5 hover:bg-white/10 text-slate-300 border border-white/10 cursor-pointer"
          >
            {expanded ? 'Hide Lab' : 'Pine & Concepts'}
          </button>
        </div>
      </div>

      {/* Core Quant Metrics Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
        <div className="rounded-xl bg-slate-900/60 border border-white/5 p-2.5">
          <div className="text-[10px] text-slate-400 font-bold">MFE / MAE CAPTURE</div>
          <div className="text-sm font-black text-slate-100 mt-0.5">
            {leak?.n ? `${leak.captureRatio ?? '—'}× ratio` : 'No closed trades'}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            {leak?.n ? `Avg MFE +${leak.avgMfeR}R · Realized ${leak.avgRealizedR}R · n=${leak.n}` : 'Runs automatically on closes'}
          </div>
        </div>

        <div className="rounded-xl bg-slate-900/60 border border-white/5 p-2.5">
          <div className="text-[10px] text-slate-400 font-bold">PROP-FIRM MONTE CARLO</div>
          <div className="text-sm font-black text-amber-300 mt-0.5">
            {mc?.ok ? `PF ${mc.profitFactor ?? '—'} · P(>0)=${mc.pPositivePct}%` : `Need ≥5 trades (${mc?.sampleSize ?? 0})`}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            {mc?.ok ? `DD15 Ruin ${mc.pRuinPct}% · Med ${mc.medianReturnPct}% · Kelly ${mc.quarterKellyPct}%` : 'R-series sizing active'}
          </div>
        </div>

        <div className="rounded-xl bg-slate-900/60 border border-white/5 p-2.5">
          <div className="text-[10px] text-slate-400 font-bold">WHIPSAW LEAKAGE</div>
          <div className="text-sm font-black text-rose-300 mt-0.5">
            {leak?.n ? `${leak.wentGreenThenLostPct ?? 0}% green→loss` : '—'}
          </div>
          <div className="text-[10px] text-slate-400 font-mono mt-0.5">
            {leak?.n ? `Never green: ${leak.neverGreenPct ?? 0}% · Win ${leak.winRatePct ?? 0}%` : 'Monitoring pre-TP1 choke'}
          </div>
        </div>

        <div className="rounded-xl bg-slate-900/60 border border-white/5 p-2.5">
          <div className="text-[10px] text-slate-400 font-bold">EDGE STATS REGIMES</div>
          <div className="text-[10px] text-slate-200 font-mono mt-1 space-y-0.5">
            {regimes.slice(0, 3).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-2">
                <span className="truncate">{k}</span>
                <span className={Number(v.expectancyR) >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                  {v.winRatePct}% ({v.expectancyR != null ? `${v.expectancyR >= 0 ? '+' : ''}${v.expectancyR}R` : '—'})
                </span>
              </div>
            ))}
            {regimes.length === 0 && <div className="text-slate-500">Accumulating resolved rows…</div>}
          </div>
        </div>
      </div>

      {/* Leak Diagnostics Banner if any */}
      {leak?.leaks && leak.leaks.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {leak.leaks.map(lk => (
            <span key={lk.code} className="px-2 py-0.5 rounded-lg text-[10px] font-mono bg-amber-500/10 text-amber-200 border border-amber-400/25">
              ⚠ {lk.code}: {lk.detail}
            </span>
          ))}
        </div>
      )}

      {/* Expandable Pine Evaluator & Concept Catalog */}
      {expanded && (
        <div className="pt-2 border-t border-white/10 space-y-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <input
              value={pineSym}
              onChange={(e) => setPineSym(e.target.value)}
              placeholder={desk === 'INDIA' ? 'NIFTY / RELIANCE' : 'BTC / ETH / XAU'}
              className="w-28 bg-slate-900 border border-white/15 rounded-lg px-2 py-1 text-[11px] font-mono text-slate-100"
            />
            <input
              value={formula}
              onChange={(e) => setFormula(e.target.value)}
              placeholder="ta.ema(close, 9) > ta.ema(close, 21) and ta.rsi(close, 14) > 55"
              className="flex-1 min-w-[220px] bg-slate-900 border border-white/15 rounded-lg px-2.5 py-1 text-[11px] font-mono text-slate-100"
            />
            <button
              onClick={runPine}
              disabled={pineBusy}
              className="px-3 py-1 rounded-lg text-[11px] font-black bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-400/35 disabled:opacity-40 cursor-pointer"
            >
              {pineBusy ? 'Running…' : 'Eval Pine (5m)'}
            </button>
          </div>
          {pineOut && (
            <div className={`rounded-lg px-2.5 py-1.5 text-[11px] font-mono border ${
              pineOut.ok
                ? (pineOut.triggered ? 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200' : 'bg-slate-900/70 border-white/10 text-slate-300')
                : 'bg-rose-500/10 border-rose-400/30 text-rose-300'
            }`}>
              {pineOut.ok
                ? `${pineOut.symbol}: latest=${pineOut.latestValue} · triggered=${String(pineOut.triggered)} · true in last ${pineOut.recentTrueBars}/20 bars`
                : `Error: ${pineOut.error}`}
            </div>
          )}
          {data?.mcp?.localConcepts && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
              {data.mcp.localConcepts.map(c => (
                <div key={c.id} className="rounded-lg bg-white/[0.03] border border-white/5 px-2.5 py-1.5 text-[10px]">
                  <span className="text-indigo-300 font-black">{c.name}</span>{' '}
                  <span className="text-slate-500">[{c.family}]</span>
                  <div className="text-slate-400">{c.edgeNote}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
