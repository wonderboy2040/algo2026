// ============================================================
// src/components/aitrading/CandleChart.tsx — v20.2
// ------------------------------------------------------------
// THE PRICE CHART the desk never had: lightweight SVG candlesticks
// from /api/ai/candles (the SAME fetch chain MTF-6 uses — CoinDCX →
// Binance/Bybit → Yahoo, LTP-scale converted). Entry/SL/T1/T2 from
// the signal's plan draw as dashed overlay lines so the setup is
// VISUAL, not just numbers.
//
// Honest degrade: source down / thin symbol → a text note, never a
// fake chart. While mounted and visible the 96-bar anchor re-fetches
// every 60s, and the FORMING bar rides the live `ltp` prop (SSE ticks
// on the desks) — see mergeLiveTick (v21.37.2).
// Fully self-contained (own fetch + state) — SignalCard embeds it
// lazily behind an "open chart" toggle; the deep modal renders it
// directly.
// ============================================================
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../../utils/api';

export interface ChartPlan {
  entry?: number | null;
  stopLoss?: number | null;
  target1?: number | null;
  target2?: number | null;
}

interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }
interface CandlesResp { ok: boolean; candles?: Candle[]; error?: string; bars?: number; scaled?: { note?: string } | null }

// v21.0 VISION SEAT verdict shape (/api/ai/vision-check)
interface VisionVerdict {
  ok: boolean; cached?: boolean; model?: string;
  visualTrend?: 'UP' | 'DOWN' | 'SIDEWAYS';
  agreesWithSignal?: boolean;
  confidence?: number;
  patterns?: string[];
  risk?: string | null;
  notes?: string | null;
  error?: string;
}

// v21.55.3 [1M CHART]: 1m added — the SCALP leg (5m→1m trigger) and
// ultrafast trade-feed bars need a visible 1m series. Server now
// serves it (chartCandles 1m, 8s anchor TTL); refresh is 8s so the
// anchor re-rolls inside one bar (the WS overlay still patches the
// forming bar live between fetches).
const TFS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Tf = typeof TFS[number];
const FAST_1M_REFRESH_MS = 8_000;                // ultra-fast 1m candle anchor (forming bar still ticks live in 0ms)
const FAST_5M_REFRESH_MS = 15_000;               // ultra-fast 5m candle anchor (forming bar still ticks live in 0ms)
const MID_15M_REFRESH_MS = 25_000;
const SLOW_TF_REFRESH_MS = 45_000;
const SLOW_4H_REFRESH_MS = 60_000;               // 4h bar rolls slowly; forming bar still ticks live via overlay
const METALS_REFRESH_MS = 5_000;                 // v21.36.9: METALS tracks 3s REST floor + 1s WS
const TF_MS: Record<Tf, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };
const LIVE_SANITY_PCT = 0.05;

// v21.37.2 [LIVE FORMING BAR]: /api/ai/candles is cached 15s server-side
// and the component re-fetches the 96-bar anchor every 60s. Without this
// merge the LAST candle stayed frozen between fetches — the chart looked
// up to a minute behind the tape even though the server overlay was live.
// We mirror the server's relative-bar rule on the DISPLAY series only:
//   in-window tick  → patch close/high/low
//   next window     → append ONE live bar (volume 0, self-heals on fetch)
// Sanity (5%) blocks a cross-domain print; a series two windows stale is
// left alone so a hidden-tab wake-up can never fabricate a distant bar.
export function mergeLiveTick(candles: Candle[] | null, ltp: number | null | undefined, tf: Tf, now = Date.now()): Candle[] | null {
  if (!Array.isArray(candles) || candles.length === 0) return candles;
  const price = Number(ltp);
  if (!(price > 0) || !Number.isFinite(price)) return candles;
  const tfMs = TF_MS[tf];
  const last = candles[candles.length - 1];
  const lastClose = Number(last?.close);
  const barTime = Number(last?.time);
  if (!(lastClose > 0) || !Number.isFinite(barTime)) return candles;
  if (Math.abs(price - lastClose) / lastClose > LIVE_SANITY_PCT) return candles;
  if (now < barTime) return candles;
  if (now - barTime < tfMs) {
    return [...candles.slice(0, -1), {
      ...last,
      close: price,
      high: Math.max(Number(last.high) || price, price),
      low: Math.min(Number(last.low) || price, price),
    }];
  }
  if (now - barTime >= tfMs * 2) return candles; // stale series — let the fetch roll it honestly
  return [...candles, { time: barTime + tfMs, open: price, high: price, low: price, close: price, volume: 0 }];
}

const px = (v: number) => {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 10000) return v.toLocaleString('en-IN', { maximumFractionDigits: 0 });
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  return v.toFixed(4);
};

export const CandleChart = memo(function CandleChart({
  symbol, market, ltp, tickAt, scalePrice, indexSpot = false, plan, compact = false, defaultTf = '15m', side = null,
}: {
  symbol: string; market: string; ltp?: number | null; plan?: ChartPlan | null;
  tickAt?: number; scalePrice?: number | null; indexSpot?: boolean;
  compact?: boolean; defaultTf?: Tf; side?: string | null;
}) {
  // v21.0: normalize side — deep-signal types me side: string hai; vision
  // check ko sirf LONG/SHORT chahiye (warna undefined pass hota).
  const sideNorm = side === 'LONG' || side === 'SHORT' ? side : null;
  const [tf, setTf] = useState<Tf>((TFS as readonly string[]).includes(defaultTf) ? defaultTf : '15m');
  const [candles, setCandles] = useState<Candle[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // VISION SEAT — FreeLLMAPI pinned multimodal model (qwen2.5-vl-72b)
  // chart screenshot analysis state. svgWrapRef se SVG ko PNG me
  // render karke /api/ai/vision-check ko bhejte hain, verdict yahin
  // dikhta hai.
  const svgWrapRef = useRef<SVGSVGElement | null>(null);
  const [vision, setVision] = useState<VisionVerdict | null>(null);
  const [visionBusy, setVisionBusy] = useState(false);
  const [showLux, setShowLux] = useState(true);
  const [loading, setLoading] = useState(true);
  const aliveRef = useRef(true);
  // v20.3 RACE + TICK-LOOP FIX:
  // (1) `ltp` LEFT the load deps — it fed from the live SSE tick (800ms
  //     batches on the crypto desk, ~5s on India), so every price change
  //     rebuilt `load`, tore down the 60s interval and refetched the
  //     candles IMMEDIATELY (a 96-bar request per ~1-2s on liquid names,
  //     loading flicker, interval that never survived 60s). It is only a
  //     scale-conversion anchor — read through a ref at call time.
  // (2) `reqSeq` — a per-request token: a slow 5m response can no longer
  //     land AFTER a 15m switch and paint the wrong chart under the 15m
  //     label (aliveRef alone re-arms on every effect re-run, so it only
  //     ever guarded unmount).
  const ltpRef = useRef<number | null | undefined>(ltp ?? scalePrice);
  useEffect(() => { ltpRef.current = ltp ?? scalePrice; }, [ltp, scalePrice]);
  const reqSeq = useRef(0);
  const visionId = useRef(0);
  // Component-local, bounded cache. Never reuse another instrument or price scale.
  const history = useRef(new Map<string, {at:number; rows:Candle[]}>());
  const scope = JSON.stringify([market,symbol,compact,indexSpot]);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (tfArg: Tf) => {
    if (request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), 14000);
    const seq = ++reqSeq.current;
    try {
      const q = new URLSearchParams({ symbol, market, tf: tfArg, bars: compact ? '72' : '96' });
      if (indexSpot) q.set('indexSpot','1');
      const lp = ltpRef.current;
      if (lp != null && Number.isFinite(lp) && lp > 0) q.set('ltp', String(lp));
      const r = await apiFetch(`/api/ai/candles?${q.toString()}`, { signal: ctrl.signal });
      const j: CandlesResp = await r.json().catch(() => ({ ok: false, error: 'bad response' }));
      if (!aliveRef.current || seq !== reqSeq.current) return;
      if (j?.ok && Array.isArray(j.candles)) {
        // v20.3: validate every OHLC field — the endpoint has a 3-source
        // fallback chain and one malformed row (null high) used to poison
        // min/max → NaN → every SVG coordinate (whole chart blank).
        const valid = j.candles.filter(c => c && [c.time,c.open,c.high,c.low,c.close].every(v => Number.isFinite(v) && v > 0)
          && c.high >= Math.max(c.open,c.close) && c.low <= Math.min(c.open,c.close));
        const clean = [...new Map(valid.map(c => [c.time,c])).values()].sort((a,b) => a.time-b.time);
        if (clean.length >= 20) {
          const cache = history.current;
          cache.set(scope+tfArg,{at:Date.now(),rows:clean});
          if (cache.size > 8) cache.delete([...cache.keys()][0]);
          setCandles(clean); setErr(null);
        }
        else { setErr(j?.error || 'history refresh unavailable'); }
      } else {
        setErr(j?.error || 'history refresh unavailable');
      }
    } catch {
      if (aliveRef.current && seq === reqSeq.current) { setErr('chart feed unreachable'); }
    } finally {
      clearTimeout(timeout);
      if (request.current === ctrl) request.current = null;
      if (aliveRef.current && seq === reqSeq.current) setLoading(false);
    }
  }, [symbol, market, compact, indexSpot, scope]);

  const refreshMs = market === 'METALS'
    ? METALS_REFRESH_MS
    : tf === '1m'
      ? FAST_1M_REFRESH_MS
      : tf === '5m'
        ? FAST_5M_REFRESH_MS
        : tf === '15m'
          ? MID_15M_REFRESH_MS
          : tf === '4h'
            ? SLOW_4H_REFRESH_MS
            : SLOW_TF_REFRESH_MS;

  useEffect(() => {
    aliveRef.current = true;
    visionId.current++;
    setVisionBusy(false);
    setLoading(true);
    const cached = history.current.get(scope+tf);
    setCandles(cached && Date.now()-cached.at < refreshMs ? cached.rows : null);
    setVision(null);
    setErr(null);
    const resume = () => { if (!document.hidden) void load(tf); };
    document.addEventListener('visibilitychange',resume);
    void load(tf);
    const t = setInterval(() => {
      if (document.hidden) return; // D16: hidden tab → skip (battery/API budget)
      void load(tf);
    }, refreshMs);
    // v21.1.0: ref OBJECT ko local const me capture karke cleanup me use
    // karte hain — cleanup-time .current read pe exhaustive-deps warning
    // aati thi (ref identity stable hai, semantics same).
    const seqRef = reqSeq;
    return () => { document.removeEventListener('visibilitychange',resume); aliveRef.current = false; seqRef.current++; request.current?.abort(); request.current = null; clearInterval(t); };
  }, [tf, load, refreshMs, scope]);

  const H = compact ? 150 : 210;
  const W = 100; // viewBox width % — scales with container

  const [overlay,setOverlay] = useState<{anchor:Candle[]; bars:Candle[]; applied:boolean} | null>(null);
  useEffect(() => {
    if (!candles) { setOverlay(null); return; }
    const now = Date.now();
    const stamp = tickAt ?? now;
    const eligible = now >= stamp && now-stamp < 30000;
    setOverlay(prev => {
      const bars = prev?.anchor === candles ? prev.bars : candles;
      const merged = eligible ? mergeLiveTick(bars,ltp,tf,stamp) : bars;
      return {anchor:candles, bars:merged ?? bars, applied:merged !== bars};
    });
  },[candles,ltp,tf,tickAt]);
  const liveCandles = overlay && overlay.anchor === candles ? overlay.bars : candles;
  const applied = !!overlay?.applied && overlay.anchor === candles;

  const view = useMemo(() => {
    if (!liveCandles || liveCandles.length < 2) return null;
    const levels: Array<[string, number]> = [];
    if (plan?.entry != null && Number.isFinite(plan.entry)) levels.push(['ENTRY', plan.entry]);
    if (plan?.stopLoss != null && Number.isFinite(plan.stopLoss)) levels.push(['SL', plan.stopLoss]);
    if (plan?.target1 != null && Number.isFinite(plan.target1)) levels.push(['T1', plan.target1]);
    if (plan?.target2 != null && Number.isFinite(plan.target2)) levels.push(['T2', plan.target2]);
    if (applied && ltp != null && Number.isFinite(ltp)) levels.push(['LTP', ltp]);
    let min = Infinity, max = -Infinity;
    for (const c of liveCandles) { min = Math.min(min, c.low); max = Math.max(max, c.high); }
    for (const [, v] of levels) { min = Math.min(min, v); max = Math.max(max, v); }
    if (!(max > min)) { max = min + Math.max(Math.abs(min) * 0.001, 0.0001); } // v20.3: negative-safe flat guard
    const pad = (max - min) * 0.06;
    min -= pad; max += pad;
    return { candles: liveCandles, levels, min, max };
  }, [liveCandles, plan, ltp, applied]);

  // LuxAlgo lightweight visual overlay: 25-bar Linear Regression Channel + FVG 50% + Volumetric OB + Swing H/L + PDH/PDL
  const luxOverlay = useMemo(() => {
    if (!showLux || !view || view.candles.length < 25) return null;
    const cs = view.candles;
    const n = cs.length;
    const winN = Math.min(25, n);
    const start = n - winN;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < winN; i++) {
      const c = cs[start + i].close;
      sx += i; sy += c; sxx += i * i; sxy += i * c;
    }
    const den = winN * sxx - sx * sx;
    const slope = den !== 0 ? (winN * sxy - sx * sy) / den : 0;
    const intercept = (sy - slope * sx) / winN;
    let ssRes = 0;
    for (let i = 0; i < winN; i++) {
      const pred = intercept + slope * i;
      ssRes += (cs[start + i].close - pred) ** 2;
    }
    const sd = Math.sqrt(ssRes / Math.max(1, winN - 2));
    const yStartMid = intercept;
    const yEndMid = intercept + slope * (winN - 1);

    // Average bar range for lightweight OB displacement check
    let avgRange = 0;
    for (let i = Math.max(0, n - 20); i < n - 1; i++) avgRange += Math.max(0, cs[i].high - cs[i].low);
    avgRange = avgRange / Math.max(1, Math.min(19, n - 1));

    // Latest unmitigated FVG inside visible bars
    let fvg: { dir: 1 | -1; startIdx: number; top: number; bottom: number } | null = null;
    for (let i = Math.max(0, n - 40); i <= n - 3; i++) {
      const a = cs[i], c = cs[i + 2];
      if (c.low > a.high) {
        let mit = false;
        for (let k = i + 3; k < n; k++) if (cs[k].low <= a.high) { mit = true; break; }
        if (!mit) fvg = { dir: 1, startIdx: i, top: c.low, bottom: a.high };
      } else if (c.high < a.low) {
        let mit = false;
        for (let k = i + 3; k < n; k++) if (cs[k].high >= a.low) { mit = true; break; }
        if (!mit) fvg = { dir: -1, startIdx: i, top: a.low, bottom: c.high };
      }
    }

    // Latest unmitigated Order Block (opposing candle before >=1.15x displacement)
    let ob: { dir: 1 | -1; startIdx: number; top: number; bottom: number } | null = null;
    for (let i = Math.max(0, n - 45); i <= n - 3; i++) {
      const b = cs[i], imp = cs[i + 1];
      const impRange = imp.high - imp.low;
      if (avgRange > 0 && impRange < avgRange * 1.15) continue;
      if (b.close < b.open && imp.close > b.high) {
        let mit = false;
        for (let k = i + 2; k < n; k++) if (cs[k].low < b.low) { mit = true; break; }
        if (!mit) ob = { dir: 1, startIdx: i, top: Math.max(b.open, b.close), bottom: b.low };
      } else if (b.close > b.open && imp.close < b.low) {
        let mit = false;
        for (let k = i + 2; k < n; k++) if (cs[k].high > b.high) { mit = true; break; }
        if (!mit) ob = { dir: -1, startIdx: i, top: b.high, bottom: Math.min(b.open, b.close) };
      }
    }

    // Latest confirmed Swing High & Swing Low pivots (3-bar fractal on closed bars)
    let swHigh: { idx: number; price: number } | null = null;
    let swLow: { idx: number; price: number } | null = null;
    for (let i = Math.max(1, n - 50); i <= n - 3; i++) {
      if (cs[i].high > cs[i - 1].high && cs[i].high >= cs[i + 1].high) swHigh = { idx: i, price: cs[i].high };
      if (cs[i].low < cs[i - 1].low && cs[i].low <= cs[i + 1].low) swLow = { idx: i, price: cs[i].low };
    }

    // Prior Day High / Low from visible bars of immediately preceding calendar session
    let pdh: number | null = null;
    let pdl: number | null = null;
    const tzOffsetMs = market === 'INDIA' ? 19_800_000 : 0; // IST vs UTC
    const dayKey = (t: number) => {
      const ms = t > 1e11 ? t : t * 1000;
      return Math.floor((ms + tzOffsetMs) / 86_400_000);
    };
    const lastDay = dayKey(cs[n - 1].time);
    let prevDay: number | null = null;
    for (let i = n - 2; i >= 0; i--) {
      const dk = dayKey(cs[i].time);
      if (dk < lastDay) { prevDay = dk; break; }
    }
    if (prevDay != null) {
      let hi = -Infinity, lo = Infinity;
      for (let i = 0; i < n; i++) {
        if (dayKey(cs[i].time) === prevDay) {
          if (cs[i].high > hi) hi = cs[i].high;
          if (cs[i].low < lo) lo = cs[i].low;
        }
      }
      if (Number.isFinite(hi) && Number.isFinite(lo)) { pdh = hi; pdl = lo; }
    }

    return { start, end: n - 1, yStartMid, yEndMid, sd, fvg, ob, swHigh, swLow, pdh, pdl };
  }, [showLux, view, market]);

  const lvlColor = (name: string) => name === 'SL' ? '#f87171' : name === 'ENTRY' ? '#e2e8f0'
    : name === 'LTP' ? '#fbbf24' : '#34d399';

  // VISION AI — SVG ko PNG me raster karke FreeLLMAPI ke pinned vision
  // model ko bhejo. serializeSvg → blob URL → canvas →
  // toDataURL('image/png') → POST /api/ai/vision-check. 120s timeout —
  // remote vision routing can take a few seconds.
  const runVisionCheck = useCallback(async () => {
    const svgEl = svgWrapRef.current;
    if (!svgEl || visionBusy) return;
    const id = ++visionId.current;
    setVisionBusy(true);
    setVision(null);
    try {
      const clone = svgEl.cloneNode(true) as SVGSVGElement;
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      // dark background warna transparent PNG vision model confuse karti
      const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      bg.setAttribute('x', '0'); bg.setAttribute('y', '0');
      bg.setAttribute('width', '100%'); bg.setAttribute('height', '100%');
      bg.setAttribute('fill', '#0f172a');
      clone.insertBefore(bg, clone.firstChild);
      const xml = new XMLSerializer().serializeToString(clone);
      const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('svg raster fail'));
        img.src = svgUrl;
      });
      const scale = 4; // viewBox chhota hai (100×~210) — canvas 8x effective (scale × min-floor ×2)
      const cv = document.createElement('canvas');
      cv.width = Math.max(600, Math.round((svgEl.viewBox.baseVal.width || 100) * scale * 2));
      cv.height = Math.max(400, Math.round((svgEl.viewBox.baseVal.height || 210) * scale * 2));
      const ctx = cv.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      const dataUrl = cv.toDataURL('image/png');
      // v21.0.6 [audit E1]: active tf POST body me — server cache key
      // tf-aware hai, warna 15m verdict 1d chart pe serve ho sakta tha.
      const r = await apiFetch('/api/ai/vision-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, market, side: sideNorm || undefined, tf, image: dataUrl }),
        signal: AbortSignal.timeout(120_000),
      });
      const j: VisionVerdict = await r.json().catch(() => ({ ok: false, error: 'bad response' }));
      if (visionId.current === id) setVision(j?.ok ? j : { ok: false, error: j?.error || `vision check failed (HTTP ${r.status})` });
    } catch (e) {
      if (visionId.current === id) setVision({ ok: false, error: String((e as Error)?.message || e).slice(0, 160) });
    } finally {
      if (visionId.current === id) setVisionBusy(false);
    }
  }, [symbol, market, sideNorm, tf, visionBusy]);

  // X labels: 4 sparse time marks along the series.
  // v20.7.3 FIX: pin the label timezone to IST — 'en-IN' only sets the
  // FORMAT locale, so non-IST users saw candle stamps in their local tz
  // next to the IST-canonical session clock (09:15 open showed as 04:45).
  const timeLabel = (t: number) => {
    const d = new Date(t);
    return tf === '1d' ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' })
      : tf === '4h' ? d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
      : d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
  };

  return (
    <div className="bg-slate-950/40 border border-slate-700/40 rounded-xl p-2" aria-label={`price chart ${symbol}`}>
      <div className="flex items-center gap-1.5 flex-wrap mb-1.5">
        <span className="text-[10px] font-black text-cyan-300 tracking-wider">📈 {symbol} · CANDLES</span>
        {TFS.map(f => (
          <button key={f} onClick={() => setTf(f)}
            className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${tf === f ? 'bg-cyan-500/20 text-cyan-200 border-cyan-400/40' : 'bg-slate-800/40 text-slate-400 border-slate-700/40 hover:text-slate-200'}`}>
            {f}
          </button>
        ))}
        {loading && <span className="text-[9px] text-slate-500">loading…</span>}
        {!loading && err && <span className="text-[9px] text-amber-500/80" title={err}>⚠ {err}{candles ? ' · retained history' : ''}</span>}
        {candles && (
          <span className="ml-auto text-[9px] text-slate-600 font-mono">
            {liveCandles?.length ?? candles.length} bars · {tf} · {applied ? 'tick overlay' : `history · refresh ${Math.round(refreshMs / 1000)}s`} · {timeLabel((liveCandles ?? candles)[(liveCandles ?? candles).length-1].time)} IST
          </span>
        )}
        <button onClick={() => setShowLux(s => !s)}
          title="LuxAlgo On-Chart Overlays (Regression ±2σ, FVG 50%, Order Block, Swing H/L, PDH/PDL)"
          className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${showLux ? 'bg-indigo-500/20 text-indigo-200 border-indigo-400/40' : 'bg-slate-800/40 text-slate-400 border-slate-700/40'}`}>
          📐 Lux
        </button>
        <button onClick={runVisionCheck} disabled={visionBusy || !view}
          title="👁 Vision AI — chart screenshot ko FreeLLMAPI ke pinned multimodal model (qwen2.5-vl-72b) se analyze karo"
          className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${visionBusy ? 'bg-slate-800/40 text-slate-500 border-slate-700/40' : 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-400/40 hover:bg-fuchsia-500/25'}`}>
          {visionBusy ? '👁 analyzing…' : '👁 Vision AI'}
        </button>
      </div>
      {view ? (
        <svg ref={svgWrapRef} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full block" style={{ height: H }} role="img" aria-label={`${symbol} ${tf} candlestick chart`}>
          {(() => {
            const { candles: cs, min, max, levels } = view;
            const n = cs.length;
            const y = (v: number) => H - 8 - ((v - min) / (max - min)) * (H - 22);
            const cw = (W - 2) / n;
            const bodyW = Math.max(cw * 0.6, 0.45);
            const out = [];
            if (luxOverlay) {
              const x1 = 1 + luxOverlay.start * cw + cw / 2;
              const x2 = 1 + luxOverlay.end * cw + cw / 2;
              const yM1 = y(luxOverlay.yStartMid), yM2 = y(luxOverlay.yEndMid);
              const off = 2 * luxOverlay.sd;
              const yU1 = y(luxOverlay.yStartMid + off), yU2 = y(luxOverlay.yEndMid + off);
              const yL1 = y(luxOverlay.yStartMid - off), yL2 = y(luxOverlay.yEndMid - off);
              out.push(<line key="lux-mid" x1={x1} y1={yM1} x2={x2} y2={yM2} stroke="#818cf8" strokeWidth={0.28} strokeDasharray="1.2 1" opacity={0.65} />);
              out.push(<line key="lux-up" x1={x1} y1={yU1} x2={x2} y2={yU2} stroke="#818cf8" strokeWidth={0.22} opacity={0.4} />);
              out.push(<line key="lux-lo" x1={x1} y1={yL1} x2={x2} y2={yL2} stroke="#818cf8" strokeWidth={0.22} opacity={0.4} />);
              if (luxOverlay.fvg) {
                const fx = 1 + luxOverlay.fvg.startIdx * cw;
                const yTop = y(luxOverlay.fvg.top);
                const yBot = y(luxOverlay.fvg.bottom);
                const fCol = luxOverlay.fvg.dir === 1 ? '#34d399' : '#f87171';
                out.push(<rect key="lux-fvg" x={fx} y={Math.min(yTop, yBot)} width={Math.max(1, W - 1 - fx)} height={Math.max(0.8, Math.abs(yBot - yTop))} fill={fCol} opacity={0.12} />);
                out.push(<line key="lux-fvg-mid" x1={fx} y1={(yTop + yBot) / 2} x2={W - 1} y2={(yTop + yBot) / 2} stroke={fCol} strokeWidth={0.2} strokeDasharray="0.8 0.8" opacity={0.55} />);
              }
              if (luxOverlay.ob) {
                const ox = 1 + luxOverlay.ob.startIdx * cw;
                const yTop = y(luxOverlay.ob.top);
                const yBot = y(luxOverlay.ob.bottom);
                const oCol = luxOverlay.ob.dir === 1 ? '#38bdf8' : '#fb7185';
                out.push(<rect key="lux-ob" x={ox} y={Math.min(yTop, yBot)} width={Math.max(1, W - 1 - ox)} height={Math.max(0.9, Math.abs(yBot - yTop))} fill={oCol} opacity={0.1} stroke={oCol} strokeWidth={0.18} strokeDasharray="0.9 0.7" />);
                out.push(<text key="lux-ob-lbl" x={ox + 0.6} y={Math.min(yTop, yBot) + 3.2} fill={oCol} fontSize="2.6" fontWeight="700" opacity={0.85}>{luxOverlay.ob.dir === 1 ? 'OB+' : 'OB-'}</text>);
              }
              if (luxOverlay.swHigh) {
                const sx = 1 + luxOverlay.swHigh.idx * cw + cw / 2;
                const sy = y(luxOverlay.swHigh.price);
                out.push(<line key="lux-swh" x1={sx} y1={sy} x2={W - 1} y2={sy} stroke="#fda4af" strokeWidth={0.2} strokeDasharray="1.1 0.9" opacity={0.65} />);
                out.push(<text key="lux-swh-t" x={W - 9} y={sy - 0.8} fill="#fda4af" fontSize="2.5" fontWeight="700" opacity={0.85}>SwH</text>);
              }
              if (luxOverlay.swLow) {
                const sx = 1 + luxOverlay.swLow.idx * cw + cw / 2;
                const sy = y(luxOverlay.swLow.price);
                out.push(<line key="lux-swl" x1={sx} y1={sy} x2={W - 1} y2={sy} stroke="#67e8f9" strokeWidth={0.2} strokeDasharray="1.1 0.9" opacity={0.65} />);
                out.push(<text key="lux-swl-t" x={W - 9} y={sy + 3} fill="#67e8f9" fontSize="2.5" fontWeight="700" opacity={0.85}>SwL</text>);
              }
              if (luxOverlay.pdh != null && luxOverlay.pdh >= min && luxOverlay.pdh <= max) {
                const py = y(luxOverlay.pdh);
                out.push(<line key="lux-pdh" x1={1} y1={py} x2={W - 1} y2={py} stroke="#f59e0b" strokeWidth={0.22} strokeDasharray="0.6 0.9" opacity={0.7} />);
                out.push(<text key="lux-pdh-t" x={1.6} y={py - 0.8} fill="#fbbf24" fontSize="2.6" fontWeight="700" opacity={0.9}>PDH</text>);
              }
              if (luxOverlay.pdl != null && luxOverlay.pdl >= min && luxOverlay.pdl <= max) {
                const py = y(luxOverlay.pdl);
                out.push(<line key="lux-pdl" x1={1} y1={py} x2={W - 1} y2={py} stroke="#f59e0b" strokeWidth={0.22} strokeDasharray="0.6 0.9" opacity={0.7} />);
                out.push(<text key="lux-pdl-t" x={1.6} y={py + 3} fill="#fbbf24" fontSize="2.6" fontWeight="700" opacity={0.9}>PDL</text>);
              }
            }
            for (let i = 0; i < n; i++) {
              const c = cs[i];
              const x = 1 + i * cw + cw / 2;
              const up = c.close >= c.open;
              const col = up ? '#34d399' : '#f87171';
              const yO = y(c.open), yC = y(c.close), yH = y(c.high), yL = y(c.low);
              out.push(<line key={`w${i}`} x1={x} y1={yH} x2={x} y2={yL} stroke={col} strokeWidth={0.28} opacity={0.85} />);
              const top = Math.min(yO, yC);
              const hgt = Math.max(Math.abs(yC - yO), 0.5);
              out.push(<rect key={`b${i}`} x={x - bodyW / 2} y={top} width={bodyW} height={hgt} fill={col} opacity={up ? 0.9 : 0.85} stroke={col} strokeWidth={0.15} />);
            }
            // plan overlays — dashed horizontal lines + right-edge labels
            for (const [name, v] of levels) {
              const yy = y(v);
              if (yy < 0 || yy > H) continue;
              out.push(<line key={`l${name}`} x1={1} y1={yy} x2={W - 1} y2={yy} stroke={lvlColor(name)} strokeWidth={0.3} strokeDasharray={name === 'LTP' ? '1.4 1' : '2 1.2'} opacity={0.9} />);
              out.push(<text key={`t${name}`} x={W - 1} y={Math.max(yy - 1.2, 5)} textAnchor="end" fontSize={3.4} fill={lvlColor(name)} fontFamily="monospace" fontWeight="bold">
                {`${name} ${px(v)}`}
              </text>);
            }
            // sparse time marks
            for (let k = 1; k <= 3; k++) {
              const idx = Math.floor((n * k) / 4);
              const c = cs[Math.min(idx, n - 1)];
              if (!c) continue;
              out.push(<text key={`x${k}`} x={1 + idx * cw} y={H - 1} textAnchor="middle" fontSize={3.2} fill="#64748b" fontFamily="monospace">
                {timeLabel(c.time)}
              </text>);
            }
            return out;
          })()}
        </svg>
      ) : !loading ? (
        <div className="text-[10px] text-slate-500 py-3 text-center">candles unavailable — koi fake chart nahi dikhta (source down ya thin symbol)</div>
      ) : (
        <div className="text-[10px] text-slate-500 py-3 text-center">loading candles…</div>
      )}
      {vision && (
        <div className={`mt-1.5 rounded-lg border p-2 text-[10px] ${vision.ok
          ? (vision.agreesWithSignal === false ? 'bg-amber-500/10 border-amber-500/30' : 'bg-emerald-500/10 border-emerald-500/30')
          : 'bg-rose-500/10 border-rose-500/30'}`}>
          {vision.ok ? (
            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-black text-fuchsia-300">👁 VISION VERDICT</span>
                <span className="text-slate-300 font-mono">{vision.visualTrend}</span>
                {vision.confidence != null && <span className="text-slate-400">conf {vision.confidence}%</span>}
                {sideNorm && (
                  <span className={`font-black ${vision.agreesWithSignal ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {vision.agreesWithSignal ? `✓ agrees with ${sideNorm}` : `✗ disagrees with ${sideNorm}`}
                  </span>
                )}
                <span className="ml-auto text-slate-600 font-mono">{vision.model}{vision.cached ? ' · cached' : ''}</span>
              </div>
              {vision.patterns && vision.patterns.length > 0 && (
                <div className="text-slate-400">patterns: {vision.patterns.join(' · ')}</div>
              )}
              {vision.risk && <div className="text-amber-400/80">risk: {vision.risk}</div>}
              {vision.notes && <div className="text-slate-400 italic">{vision.notes}</div>}
            </div>
          ) : (
            <span className="text-rose-300">👁 {vision.error || 'vision check failed'}</span>
          )}
        </div>
      )}
    </div>
  );
});
