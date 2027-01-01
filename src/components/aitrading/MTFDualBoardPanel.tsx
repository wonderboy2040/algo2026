// ============================================================
// src/components/aitrading/MTFDualBoardPanel.tsx — v21.17.0
// ------------------------------------------------------------
// 🧠 MTF SIGNALS BOARD (DUAL-TIMEFRAME) — SUPERINTELLIGENCE-EDITION UI
//
// v21.17.0 CHANGES (user spec):
//   • UI ab Superintelligence Signal Board ke card-style language me —
//     quantum-panel cards grid (SignalCard jaisa 4-box trade-plan grid:
//     ENTRY · STOP · TARGETS · EXIT-BY), tier badge + score bar, P(win)
//     chip, drivers, TF-fit + cost chips.
//   • CRYPTO rows ab **USDT** pricing me (Binance chain) — header pe
//     "$ · USDT" chip, chhote mono me ₹ equivalent (fx cross-view).
//     India rows ₹ hi rehte hain.
//   • Naya 🧪 PAPER button har usable card pe — us row ke exact levels
//     par paper trade (server hi levels/qty decide karta hai, client
//     sirf symbol bhejta hai). Auto-link ke saath manual rail bhi.
//
// Fuse (server: mtfDualBoard.js): 30% context trend + 25% trigger action
// + 20% plan confidence + 15% 1d+4h bias + 10% board base, dual/triple
// alignment bonus, MISMATCH cap 70, counter-trend cap 74.
// ============================================================
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Power } from 'lucide-react';
import {
  fetchMtfDualBoard, fetchStrongBoard, fetchMtfAutoStatus, runMtfAutoTick,
  setMtfAutoEnabledApi, updateMtfAutoConfigApi, openMtfBoardLive, openMtfBoardPaper,
  fetchSniperStatus, fetchCryptoUniversalBoard,
  type MtfDualBoardView, type StrongBoardView, type MtfDualRow, type MtfScanRow, type MtfAutoStatus, type TradePlanModeId, type SniperStatus,
  type CryptoUniversalView,
} from './useAITrading';
import { useWalletPoll } from './useWalletPoll';
// v21.33.0 [PHASE K1/K3]: accuracy & health strip + flag matrix (read-only view).
import { AccuracyFlagsPanel } from './AccuracyFlagsPanel';
import type { MarketKind } from './types';
// P4 (ultra-fast prices): the same /api/stream SSE wire the live-price hooks
// use — a fresh tick triggers a debounced board re-scan instead of waiting
// for the next blind 2s poll.
import { getProxyBase, getSessionToken } from '../../utils/api';
import { computeSuperSizingPreview } from '../../utils/superSizingPreview';
import { classifyMtfDomain, computeLiveTradeR, normWatchSymbol, resolveMtfLivePrice } from '../../utils/mtfLivePrices';

interface Props {
  market: MarketKind;
  /** Optional: deep analysis kholne ke liye (row ke 🔬 button).
   *  v21.26.3: the full row is passed too, so the DEEP modal can PIN the
   *  row's MAIN AI snapshot (same aiScore + tier as this card's headline)
   *  instead of opening a pin-less fresh run with a different number. */
  onDeep?: (symbol: string, market: MarketKind, row?: MtfDualRow) => void;
  /** Optional: paper trade khulne ke baad parent ko batao (toast/refresh). */
  onPaperOpened?: (symbol: string, market: MarketKind) => void;
  /** v21.18.0: Live Mode auto/manual execution + Wallet amount for <₹10k=10x / ≥₹10k=5x */
  canLive?: boolean;
  walletINR?: number | null;
  onExecuteLive?: (row: MtfDualRow, leverage: number) => void;
  /** Optional: auto book changed (open/close/TP1/trail) → refresh Paper Desk immediately. */
  onAutoBookChange?: () => void;
  /** Optional real-time WS LTP map synced from CoinDcxTab `useCxLivePrices`. */
  livePrices?: Record<string, { price: number; src?: string; ts?: number }>;
  /** Optional symbol watchlist reporter so CoinDcxTab shares ONE SSE WS connection instead of opening a second. */
  onWatchSymbols?: (req: { fut: string[]; glob: string[]; spot: string[]; india: string[] }) => void;
}

// v21.18.0 USER SPEC: dual-timeframe modes — 5m/1m ultra-fast scalp + 15m/5m intraday + 1h/15m swing
const MODES: Array<{ id: TradePlanModeId; label: string; tf: string; hold: number }> = [
  { id: 'SCALP', label: '⚡ 5m Deep + 1m Action', tf: '5m deep · 1m action', hold: 20 },
  { id: 'PRIMARY_5M', label: '5m Deep + 5m Action', tf: '5m deep · 5m action', hold: 90 },
  { id: 'INTRADAY', label: '15m Deep + 5m Action', tf: '15m deep · 5m action', hold: 45 },
  { id: 'SWING', label: '1h Deep + 15m Action', tf: '1h deep · 15m action', hold: 120 },
];

// v21.26.0 [AUTO-MODE PARITY]: the board MUST open on the mode the AUTO
// engine actually trades. Pehle default INTRADAY tha aur SWING auto engine
// ke saath first board fetch INTRADAY rows dikha deta tha (user-visible
// "LONG signal" vs executed SWING "SHORT" mismatch, WLD 2026-10-29).
// Last server-confirmed auto mode localStorage me persist hota hai, taaki
// first paint se hi wahi mode render ho (server hydration baad me confirm
// karta hai). Storage read failure = honest INTRADAY fallback.
const AUTO_MODE_STORE_KEY = 'mtf-auto-view-v1';
const readStoredAutoView = (): { mode: TradePlanModeId; holdMin: number; minScore: number } => {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(AUTO_MODE_STORE_KEY) : null;
    const j = raw ? JSON.parse(raw) : null;
    const mode = MODES.some(x => x.id === j?.mode) ? (j.mode as TradePlanModeId) : 'INTRADAY';
    const hold = Number(j?.holdMin);
    const ms = Number(j?.minScore);
    return {
      mode,
      holdMin: hold > 0 ? hold : (MODES.find(x => x.id === mode)?.hold ?? 45),
      minScore: ms >= 65 && ms <= 95 ? ms : 80,
    };
  } catch {
    return { mode: 'INTRADAY', holdMin: 45, minScore: 80 };
  }
};
const STORED_AUTO_VIEW = readStoredAutoView();
const persistAutoView = (v: { mode?: TradePlanModeId; holdMin?: number | null; minScore?: number | null }) => {
  try {
    if (typeof window === 'undefined') return;
    const prev = readStoredAutoView();
    const mode = MODES.some(x => x.id === v.mode) ? (v.mode as TradePlanModeId) : prev.mode;
    window.localStorage.setItem(AUTO_MODE_STORE_KEY, JSON.stringify({
      mode,
      holdMin: Number(v.holdMin) > 0 ? Number(v.holdMin) : prev.holdMin,
      minScore: Number(v.minScore) >= 65 && Number(v.minScore) <= 95 ? Number(v.minScore) : prev.minScore,
    }));
  } catch { /* storage unavailable - mode still hydrates from /status */ }
};

const tierCls = (tier?: string) =>
  tier === 'ELITE' ? 'bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/40'
    : tier === 'STRONG' ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
      : tier === 'ACTION' ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/40'
        : tier === 'WATCH' ? 'bg-amber-500/15 text-amber-300 border border-amber-500/40'
          : 'bg-slate-500/15 text-slate-400 border border-slate-500/40';

// v21.26.3: the MAIN ensemble tier badge — identical vocabulary to the DEEP
// ENSEMBLE ring (85+ ELITE / 80+ STRONG / 65+ ACTION / else WATCH). A missing
// board signal renders neutral, never a fabricated tier.
const mainAiTierCls = (tier?: string | null) =>
  tier ? tierCls(tier) : 'bg-slate-600/20 text-slate-400 border border-slate-600/40';

const fitCls = (v?: string | null) =>
  v === 'GOOD' ? 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10'
    : v === 'OK' ? 'text-cyan-300 border-cyan-500/40 bg-cyan-500/10'
      : v === 'STRETCH' ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
        : 'text-red-300 border-red-500/40 bg-red-500/10';

// v21.36.0: the independent 25-strategy consensus is a cross-check, so its
// chip must read differently from the TF-FIT one — CONFIRM green, CONFLICT
// red, DIVERGENT (row side vs strategy side) amber, NEUTRAL grey.
const stratFitCls = (v?: string | null) =>
  v === 'CONFIRM' ? 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10'
    : v === 'CONFLICT' ? 'text-red-300 border-red-500/40 bg-red-500/10'
      : v === 'DIVERGENT' ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
        : 'text-slate-400 border-slate-500/30';

// v21.36.6 MTF BOARD + DEEP ENSEMBLE → COMBINED FINAL VERDICT chip.
// ENTER = both engines aligned + PAKKA (green, the strongest lock);
// ARMED = aligned but MTF PAKKA certificate pending (cyan, armed not fired);
// HOLD = deep SVA veto / council SUPPRESSED (amber);
// STAND_ASIDE = MTF vs DEEP engine conflict (red — an honest auto-blocker);
// WATCH = one lane absent (grey, partial — never a fabricated verdict).
const finalVerdictChip = (d?: string | null) =>
  d === 'ENTER' ? 'text-emerald-300 border-emerald-500/50 bg-emerald-500/15'
    : d === 'ARMED' ? 'text-cyan-300 border-cyan-500/45 bg-cyan-500/12'
      : d === 'HOLD' ? 'text-amber-300 border-amber-500/45 bg-amber-500/12'
        : d === 'STAND_ASIDE' ? 'text-red-300 border-red-500/50 bg-red-500/15'
          : 'text-slate-300 border-slate-500/35 bg-slate-500/10';

// v21.17.0 DEEP AUDIT: jab `d` omit ho (price levels: entry/SL/T1/T2/ltp),
// server ke `pRoundLadder` ki adaptive precision (2..8dp) preserve karo —
// warna DOT ($1.09, SL 1.0949, T1 1.0851) ya WLD ($0.47, SL 0.4716) UI me
// `.toFixed(2)` se `1.09 · 1.09 · 1.09` me collapse ho jaate the!
const fmt = (v: unknown, d?: number) => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n)) return '—';
  if (typeof d === 'number') return n.toFixed(d);
  const clean = Number(n.toFixed(8));
  const s = String(clean);
  const dot = s.indexOf('.');
  const actualDp = dot >= 0 ? s.length - dot - 1 : 0;
  const a = Math.abs(clean);
  const minDp = a === 0 ? 2 : a >= 1 ? 2 : a >= 0.01 ? 4 : a >= 0.0001 ? 6 : 8;
  return clean.toFixed(Math.min(8, Math.max(minDp, actualDp)));
};
const fmtAge = (ms?: number | null) => {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};
const dirArrow = (d?: number | null) => (d == null ? '·' : d > 0 ? '▲' : d < 0 ? '▼' : '·');

// v21.28.0 F9: same honest protection/ladder chips as the recheck panel.
const PROTECTION_STYLE: Record<string, string> = {
  PROTECTED: 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50',
  PAPER: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  BROKER: 'bg-sky-500/15 text-sky-200 border-sky-500/35',
  SYNC_PENDING: 'bg-amber-500/20 text-amber-200 border-amber-500/50',
  UNVERIFIED: 'bg-rose-500/20 text-rose-200 border-rose-500/50',
  DIVERGED: 'bg-rose-500/25 text-rose-100 border-rose-400/60',
};
const LADDER_STYLE: Record<string, string> = {
  DONE: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  ACTIVE: 'bg-amber-500/20 text-amber-200 border-amber-500/50 font-black',
  WAITING: 'bg-amber-500/10 text-amber-300 border-amber-500/30 animate-pulse',
  PENDING: 'bg-slate-800/60 text-slate-500 border-slate-700/50',
};
const LADDER_ICON: Record<string, string> = { DONE: '✓', ACTIVE: '▶', WAITING: '⏳', PENDING: '·' };

export const MTFDualBoardPanel = memo(function MTFDualBoardPanel({ market, onDeep, onPaperOpened, onAutoBookChange, canLive = false, walletINR = null, onExecuteLive, livePrices, onWatchSymbols }: Props) {
  const [mode, setMode] = useState<TradePlanModeId>(STORED_AUTO_VIEW.mode);
  const [holdMin, setHoldMin] = useState<number>(STORED_AUTO_VIEW.holdMin);
  const [minScore, setMinScore] = useState<number>(STORED_AUTO_VIEW.minScore);
  const [deskFilter, setDeskFilter] = useState<'ALL' | 'MAIN' | 'METALS' | 'EQUITY_SIM' | 'UNIVERSAL'>('ALL');
  const [sideFilter, setSideFilter] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [ssePrices, setSsePrices] = useState<Record<string, number>>({});
  const [board, setBoard] = useState<MtfDualBoardView | StrongBoardView | null>(null);
  // Type guard for the StrongBoard payload — dual-only fields (metals,
  // equitySim, earlyRadar, cryptoPulse, directionIntegrity, luxalgo) are
  // absent there; everything else below reads rows/counts only.
  const dualBoard: MtfDualBoardView | null =
    board && 'counts' in board && ('metalsRows' in board || 'equitySimRows' in board || 'earlyRadar' in board || 'cryptoPulse' in board || 'directionIntegrity' in board || 'luxalgo' in board)
      ? (board as MtfDualBoardView)
      : null;
  const strongBoard: StrongBoardView | null = board && !dualBoard ? (board as StrongBoardView) : null;
  const [universalBoard, setUniversalBoard] = useState<CryptoUniversalView | null>(null);
  const [boardBusy, setBoardBusy] = useState(false);
  const [auto, setAuto] = useState<MtfAutoStatus | null>(null);
  const [autoFresh, setAutoFresh] = useState(false);
  const [sniper, setSniper] = useState<SniperStatus | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [showBook, setShowBook] = useState(false);
  const [showScorecard, setShowScorecard] = useState(false);
  const [liveOrdering, setLiveOrdering] = useState<string | null>(null);
  const [paperOrdering, setPaperOrdering] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [paperWalletInput, setPaperWalletInput] = useState<number>(10000);
  const [deployPctInput, setDeployPctInput] = useState<number>(100);
  // v21.55.0 [FIXED ₹ DAILY CAPS] — paper (virtual wallet) + live alag-alag.
  // 0 = off. Lane-specific set ho to shared value override karta hai.
  const [paperProfitBookInput, setPaperProfitBookInput] = useState<number>(0);
  const [paperLossCapInput, setPaperLossCapInput] = useState<number>(0);
  const [liveProfitBookInput, setLiveProfitBookInput] = useState<number>(0);
  const [liveLossCapInput, setLiveLossCapInput] = useState<number>(0);
  const [universeMode, setUniverseMode] = useState<'CORE_4' | 'ALL_CRYPTO'>('ALL_CRYPTO');
  const [superSizingOn, setSuperSizingOn] = useState<boolean>(true);
  const walletEditorDirtyRef = useRef(false);
  const reqRef = useRef(0);
  const boardInflightRef = useRef(false);
  const hydratedRef = useRef(false);
  const userTouchedRef = useRef(false);
  // v21.23.18 [STABLE LIVE]: status-poll ordering + single-flight. Pehle ek
  // slow/stale /status response naye toggle state ko overwrite kar sakta tha,
  // aur ek timeout turant button OFF kar deta tha.
  const autoReqRef = useRef(0);
  const autoInflightRef = useRef<Promise<MtfAutoStatus | null> | null>(null);
  const autoFailStreakRef = useRef(0);

  // debounced fetch inputs (typing/slider storm se bachne ke liye)
  const [debounced, setDebounced] = useState({ mode, holdMin, minScore, limit: 6 });
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced({ mode, holdMin, minScore, limit: 6 }), 350);
    return () => window.clearTimeout(t);
  }, [mode, holdMin, minScore]);

  const loadBoard = useCallback(async (forceFresh = false) => {
    if (boardInflightRef.current) return;
    boardInflightRef.current = true;
    const id = ++reqRef.current;
    setBoardBusy(true);
    try {
      // v22.0: CRYPTO desk ab sirf STRONG board (15m+5m, score >= 80) fetch karta hai.
      // Manual refresh passes fresh=true so the server bypasses its 12s cache.
      const b = market === 'CRYPTO'
        ? await fetchStrongBoard(debounced.limit, forceFresh)
        : await fetchMtfDualBoard(market, debounced);
      if (reqRef.current === id && b && b.ok !== false) setBoard(b);
    } finally {
      boardInflightRef.current = false;
      if (reqRef.current === id) setBoardBusy(false);
    }
  }, [market, debounced]);

  const loadUniversal = useCallback(async () => {
    if (boardInflightRef.current) return;
    boardInflightRef.current = true;
    const id = ++reqRef.current;
    setBoardBusy(true);
    try {
      const u = await fetchCryptoUniversalBoard({ mode, holdMin, minScore, fresh: true });
      if (reqRef.current === id && u && u.ok !== false) setUniversalBoard(u);
    } finally {
      boardInflightRef.current = false;
      if (reqRef.current === id) setBoardBusy(false);
    }
  }, [mode, holdMin, minScore]);

  const loadAuto = useCallback(async () => {
    // Single-flight: poll + button-click overlap me request pile-up nahi.
    // Sab awaiters ko wahi fresh response milta hai.
    if (autoInflightRef.current) return autoInflightRef.current;
    const run = (async (): Promise<MtfAutoStatus | null> => {
      const id = ++autoReqRef.current;
      const a = await fetchMtfAutoStatus();
      // A newer toggle/config mutation ne is response ko stale kar diya —
      // purana ON/OFF state naye authoritative state ko overwrite nahi karega.
      if (id !== autoReqRef.current) return a;
      if (a) {
        autoFailStreakRef.current = 0;
        setAuto(a);
        setAutoFresh(true);
        // Hydrate the editor from the server ONCE. Before this the panel always
        // showed INTRADAY/45/75 even when the saved config was SWING/30/80 —
        // pressing LIVE would then silently overwrite the saved values.
        if (!hydratedRef.current) {
          hydratedRef.current = true;
          if (!userTouchedRef.current) {
            if (a.mode && MODES.some(x => x.id === a.mode)) setMode(a.mode);
            if (Number(a.holdMin) > 0) setHoldMin(Number(a.holdMin));
            if (Number(a.minScore) >= 65 && Number(a.minScore) <= 95) setMinScore(Number(a.minScore));
          }
          if (!walletEditorDirtyRef.current) {
            const pw = Number(a.paperWalletAmountINR ?? a.paperWallet?.configuredINR ?? a.walletAmountINR ?? 10000);
            if (pw >= 500) setPaperWalletInput(Math.round(pw));
            const dp = Number(a.walletDeployPct ?? a.riskCaps?.effectiveWalletDeployPct ?? 100);
            if (dp >= 5 && dp <= 100) setDeployPctInput(Math.round(dp));
            if (a.cryptoUniverseMode === 'CORE_4' || a.liquidUniverseRestrict === true) setUniverseMode('CORE_4');
            else setUniverseMode('ALL_CRYPTO');
            if (typeof a.superSizingEnabled === 'boolean') setSuperSizingOn(a.superSizingEnabled);
            // v21.55.0: daily caps hydrate — lane-specific else shared.
            const pickCap = (laneVal: number | undefined, shared: number | undefined) => {
              const v = Number(laneVal) > 0 ? Number(laneVal) : Number(shared);
              return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
            };
            setPaperProfitBookInput(pickCap(a.paperDailyProfitBookINR, a.dailyProfitBookINR));
            setPaperLossCapInput(pickCap(a.paperDailyLossCapINR, a.dailyLossCapINR));
            setLiveProfitBookInput(pickCap(a.liveDailyProfitBookINR, a.dailyProfitBookINR));
            setLiveLossCapInput(pickCap(a.liveDailyLossCapINR, a.dailyLossCapINR));
          }
        }
        // v21.26.0 [AUTO-MODE PARITY]: server auto mode ko viewer mode ke
        // saath pinned rakho (user mid-click nahi hai to). Persist bhi karo
        // taaki next mount first paint se hi AUTO mode render kare.
        if (!userTouchedRef.current && a.mode && MODES.some(x => x.id === a.mode)) {
          setMode(a.mode);
          persistAutoView({ mode: a.mode, holdMin: a.holdMin, minScore: a.minScore });
        }
      } else {
        // v21.23.18 [LIVE STABILITY]: ek failed/timeout poll button ko OFF
        // nahi karta. 3 consecutive failures (~30s+) ke baad hi status stale
        // mark hota hai — aur stale hone par bhi LIVE armed state ON rehta hai
        // (sirf amber warning dikhti hai), kyunki server config authoritative
        // hai aur network wapas aate hi fresh status aa jaata hai.
        autoFailStreakRef.current += 1;
        if (autoFailStreakRef.current >= 3) setAutoFresh(false);
      }
      return a;
    })();
    autoInflightRef.current = run;
    try { return await run; } finally { autoInflightRef.current = null; }
  }, []);

  /** Mutation response ko authoritative maano — koi bhi older in-flight poll
   *  ise overwrite nahi kar sakta. Partial response (config fallback) ko last
   *  known status ke saath merge karte hain taaki LIVE badge/active panel
   *  momentarily empty na ho. */
  const applyAutoStatus = useCallback((s: MtfAutoStatus | null | undefined) => {
    if (!s) return;
    autoReqRef.current += 1;
    autoFailStreakRef.current = 0;
    setAuto(prev => {
      if (typeof (s as Partial<MtfAutoStatus>).enabled !== 'boolean' && prev) {
        return { ...prev, ...s, enabled: prev.enabled };
      }
      return s;
    });
    setAutoFresh(true);
    // v21.26.0: persist the server-confirmed auto mode for the next mount's
    // first paint (partial responses fall back to the previous stored view).
    persistAutoView({ mode: s.mode, holdMin: s.holdMin, minScore: s.minScore });
  }, []);

  const prevAutoBookSigRef = useRef<string | null>(null);
  const autoBookSig = useMemo(() => {
    if (!auto) return null;
    const dm = (auto.deepMonitor?.trades || []).map(x => `${x.symbol}:${x.executionMode || ''}:${x.tp1Hit ? 1 : 0}`).join(',');
    return `${auto.openCount ?? 0}|${auto.book?.length ?? 0}|${dm}`;
  }, [auto]);
  useEffect(() => {
    if (autoBookSig == null) return;
    if (prevAutoBookSigRef.current != null && prevAutoBookSigRef.current !== autoBookSig) {
      onAutoBookChange?.();
    }
    prevAutoBookSigRef.current = autoBookSig;
  }, [autoBookSig, onAutoBookChange]);

  useEffect(() => { void loadBoard(); }, [loadBoard]);
  useEffect(() => {
    void loadAuto();
    // v21.23.13 ULTRA-FAST REALTIME SL TRAIL & DIRECTION FOLLOW-THROUGH POLL:
    // Poll every 2 seconds when any trade is active so SL trailing & direction verification update in real time!
    // A7: idle poll 10s (was 5s) — status math (deep monitor + quotes) is
    // heavy and nothing changes between auto ticks; active trades stay 2s.
    const cadenceMs = (auto?.openCount ?? 0) > 0 || (auto?.deepMonitor?.activeCount ?? 0) > 0 ? 2_000 : 10_000;
    const t = window.setInterval(() => { if (!document.hidden) void loadAuto(); }, cadenceMs);
    return () => window.clearInterval(t);
  }, [loadAuto, auto?.openCount, auto?.deepMonitor?.activeCount]);
  // v21.47.x [CRYPTO UNIVERSAL]: auto-load universal board when filter is UNIVERSAL
  useEffect(() => {
    if (deskFilter === 'UNIVERSAL' && market === 'CRYPTO') { void loadUniversal(); }
  }, [deskFilter, market, loadUniversal]);
  useEffect(() => {
    // v21.23.13 ULTRA-FAST 24x7 DIRECT PRICE FETCHING: poll board every 2s
    // (server-side 12s cache makes most polls ~0ms; forming bars ride the
    // SSE overlay between scans).
    const t = window.setInterval(() => { if (!document.hidden) void loadBoard(); }, 2_000);
    return () => window.clearInterval(t);
  }, [loadBoard]);
  // v21.37.0 [ENTRY SNIPER HYDRATION]: sniper ON/OFF is server-authoritative
  // (sniperEntryEngine running/pending). Without this first-paint fetch the
  // `sniper` state is null and the button ALWAYS renders "SNIPER OFF" even
  // when the engine is already armed — so the toggle looked dead on open.
  // A null result (network failure) must not clobber any state we already
  // have; only a real engine status updates it.
  useEffect(() => {
    let alive = true;
    void fetchSniperStatus().then(s => { if (alive && s) setSniper(s); });
    return () => { alive = false; };
  }, []);

  const notify = useCallback((ok: boolean, msg: string) => {
    setNote(`${ok ? '✅' : '⛔'} ${msg}`);
    window.setTimeout(() => setNote(null), 7000);
  }, []);

  const pickMode = useCallback(async (m: TradePlanModeId) => {
    const h = MODES.find(x => x.id === m)?.hold ?? 45;
    const prevMode = mode;
    const prevHold = holdMin;
    userTouchedRef.current = true;
    setMode(m);
    setHoldMin(h);
    // v21.23.17 [HONEST CONFIG]: a failed save used to leave the UI showing a
    // mode the engine never accepted. Revert + show the real server reason.
    const res = await updateMtfAutoConfigApi({ mode: m, holdMin: h });
    if (res.ok) applyAutoStatus(res.status);
    else {
      setMode(prevMode);
      setHoldMin(prevHold);
      notify(false, `mode save fail — ${res.error}`);
    }
  }, [mode, holdMin, notify, applyAutoStatus]);

  const onToggle = useCallback(async (enabled: boolean) => {
    setBusy(true);
    const res = await setMtfAutoEnabledApi(enabled);
    setBusy(false);
    if (res.ok) {
      applyAutoStatus(res.status);
      notify(true, enabled ? 'MTF AUTO-LINK ARMED — STRONG (80+) / ELITE confirmed Deep-Trend rows auto-execute honge (auto policy: STRONG/ELITE only)' : 'MTF AUTO-LINK DISARMED — naye entries band');
    } else {
      notify(false, `toggle fail — ${res.error}`);
    }
  }, [notify, applyAutoStatus]);

  // v21.37.0 [ENTRY SNIPER]: toggle sniper via mtf-auto config field
  const onToggleSniper = useCallback(async (enabled: boolean) => {
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({ sniperMode: enabled });
      setBusy(false);
      if (res.ok) {
        // The POST is authoritative: the server saved sniperMode AND
        // started/stopped the WS listener. Reflect that intent in the button
        // NOW so the ON/OFF label flips immediately — previously the label
        // waited on a separate GET (/mtf-auto/sniper) the user never watched,
        // so a click felt like "nothing happened" even when it had worked.
        setSniper(prev => ({
          enabled,
          running: enabled,
          pending: enabled ? 0 : (prev?.pending ?? 0),
          pendingKeys: enabled ? [] : (prev?.pendingKeys ?? []),
        }));
        // Best-effort refresh to pick up the real pending count on the next
        // paint; a failed/slow GET must not clobber the just-set label.
        void fetchSniperStatus().then(s => { if (s) setSniper(s); });
        notify(true, enabled ? '🎯 SNIPER ON — live tick par entry-zone hit hone par turant trade fire hoga' : '🎯 SNIPER OFF — entry 60s cycle se hoga');
      } else {
        notify(false, `sniper toggle fail — ${res.error}`);
      }
    } catch (e) {
      setBusy(false);
      notify(false, `sniper toggle error — ${(e as Error)?.message || e}`);
    }
  }, [notify]);

  // v21.47.3 [MANUAL EXIT LEVERS] — one-shot config flips for the three
  // manual-decision levers the operator wants ON/OFF control over in LIVE
  // trading: the SL-trail guard (preTp1Trail), the adverse-protective loss
  // exit, and the UC flip-reverse minimal-loss exit. Each reads its live
  // state off the status object and flips via the config API (server-side
  // sanitizer owns the normalization — no restart needed).
  const toggleGuard = useCallback(async (key: 'preTp1Trail' | 'adverseProtectiveExit', next: string) => {
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({ [key]: next } as Record<string, string>);
      setBusy(false);
      if (res.ok) {
        applyAutoStatus(res.status);
        void loadAuto();
        notify(true, `${key === 'preTp1Trail' ? 'SL-TRAIL' : 'ADVERSE-PROTECTIVE EXIT'} ${next.toUpperCase()}`);
      } else {
        notify(false, `${key} toggle fail — ${res.error}`);
      }
    } catch (e) {
      setBusy(false);
      notify(false, `${key} toggle error — ${(e as Error)?.message || e}`);
    }
  }, [notify, applyAutoStatus, loadAuto]);

  const toggleUcFlip = useCallback(async (next: boolean) => {
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({ ucFlipReverse: next });
      setBusy(false);
      if (res.ok) {
        applyAutoStatus(res.status);
        void loadAuto();
        notify(true, `UC-FLIP MINIMAL-LOSS EXIT ${next ? 'ON' : 'OFF'}`);
      } else {
        notify(false, `ucFlipReverse toggle fail — ${res.error}`);
      }
    } catch (e) {
      setBusy(false);
      notify(false, `ucFlipReverse toggle error — ${(e as Error)?.message || e}`);
    }
  }, [notify, applyAutoStatus, loadAuto]);

  const { wallet: liveWallet } = useWalletPoll();
  const counts = dualBoard?.counts ?? strongBoard?.counts;
  const rows = useMemo(() => board?.rows || [], [board?.rows]);
  const autoPoolRows = useMemo(() => dualBoard?.autoPoolRows || [], [dualBoard?.autoPoolRows]);
  const metalsRows = useMemo(() => dualBoard?.metalsRows || [], [dualBoard?.metalsRows]);
  const equitySimRows = useMemo(() => dualBoard?.equitySimRows || [], [dualBoard?.equitySimRows]);
  const scanRows = useMemo(() => (board?.scanRows || []) as MtfScanRow[], [board?.scanRows]);
  const displayedRows = useMemo(() => {
    let base: MtfDualRow[];
    if (deskFilter === 'METALS') base = metalsRows;
    else if (deskFilter === 'EQUITY_SIM') base = equitySimRows;
    else if (deskFilter === 'MAIN') base = rows;
    else if (deskFilter === 'UNIVERSAL') {
      const u = universalBoard;
      base = u
        ? [
            ...(u.longs || []).map(r => ({ ...r, _univGroup: 'LONG' as const })),
            ...(u.shorts || []).map(r => ({ ...r, _univGroup: 'SHORT' as const })),
          ]
        : [];
    } else {
      // 'ALL': combine Top 6 + extended ELITE/STRONG pool + Gold/Silver (XAU/XAG) + Equity Sim (deduped by symbol)
      const seen = new Set<string>();
      const combined: MtfDualRow[] = [];
      for (const r of [...rows, ...autoPoolRows, ...metalsRows, ...equitySimRows]) {
        if (!r?.symbol || seen.has(r.symbol)) continue;
        seen.add(r.symbol);
        combined.push(r);
      }
      base = combined;
    }
    if (sideFilter !== 'ALL') return base.filter(r => r.side === sideFilter);
    return base;
  }, [deskFilter, sideFilter, rows, autoPoolRows, metalsRows, equitySimRows, universalBoard]);

  // P4 (ultra-fast prices): live WS/SSE subscription built cleanly across EVERY
  // MTF section (active monitor, board rows, auto pool, metals, equity sim,
  // universal, early radar, pulse anchors, full market scan) — shared with
  // CoinDcxTab via `onWatchSymbols` when present (single SSE socket) or
  // resilient standalone SSE fallback with 45s silence watchdog + visibility resume.
  const watchSets = useMemo(() => {
    const fut = new Set<string>();
    const glob = new Set<string>();
    const spot = new Set<string>();
    const india = new Set<string>();
    const add = (item: { symbol?: unknown; market?: unknown; execMarket?: unknown; quoteCcy?: unknown; ccy?: unknown } | null | undefined) => {
      const sym = normWatchSymbol(item?.symbol);
      if (!sym) return;
      const dom = classifyMtfDomain(market, item);
      if (dom === 'glob') glob.add(sym);
      else if (dom === 'india') india.add(sym);
      else if (dom === 'spot') spot.add(sym);
      else fut.add(sym);
    };
    if (market === 'CRYPTO') {
      for (const s of ['BTC', 'ETH', 'XAU', 'XAG']) fut.add(s);
    }
    for (const t of (auto?.deepMonitor?.trades || [])) {
      if (t?.traded !== false) add(t);
    }
    for (const r of rows) add(r);
    for (const r of autoPoolRows) add(r);
    for (const r of metalsRows) add({ ...r, market: 'FUTURES', quoteCcy: 'USDT' });
    for (const r of equitySimRows) add({ ...r, market: 'GLOBALFUTURES', quoteCcy: 'USD' });
    for (const r of (universalBoard?.longs || [])) add(r);
    for (const r of (universalBoard?.shorts || [])) add(r);
    for (const e of (dualBoard?.earlyRadar || [])) add(e);
    for (const a of (dualBoard?.cryptoPulse?.anchors || [])) add(a);
    for (const s of scanRows) add(s);
    return {
      fut: [...fut].slice(0, 75),
      glob: [...glob].slice(0, 75),
      spot: [...spot].slice(0, 75),
      india: [...india].slice(0, 75),
    };
  }, [market, auto?.deepMonitor?.trades, rows, autoPoolRows, metalsRows, equitySimRows, universalBoard, dualBoard?.earlyRadar, dualBoard?.cryptoPulse?.anchors, scanRows]);

  const watchKey = useMemo(() => (
    `f:${watchSets.fut.join(',')}|g:${watchSets.glob.join(',')}|s:${watchSets.spot.join(',')}|i:${watchSets.india.join(',')}`
  ), [watchSets]);

  useEffect(() => {
    if (!onWatchSymbols) return;
    onWatchSymbols(watchSets);
  }, [onWatchSymbols, watchKey, watchSets]);

  useEffect(() => {
    if (onWatchSymbols) return; // CoinDcxTab owns the multiplexed /api/stream SSE
    const hasSyms = watchSets.fut.length || watchSets.glob.length || watchSets.spot.length || watchSets.india.length;
    if (!hasSyms && market !== 'INDIA') return;

    const buildUrl = () => {
      const params = new URLSearchParams();
      if (watchSets.fut.length) params.set('fut', watchSets.fut.join(','));
      if (watchSets.glob.length) params.set('glob', watchSets.glob.join(','));
      if (watchSets.spot.length) params.set('crypto', watchSets.spot.join(','));
      const inList = market === 'INDIA'
        ? (watchSets.india.length ? watchSets.india.join(',') : 'RELIANCE,NIFTYBANK')
        : watchSets.india.join(',');
      if (inList) params.set('in', inList);
      const session = getSessionToken();
      if (session) params.set('session', session);
      return `${getProxyBase()}/api/stream?${params.toString()}`;
    };

    let es: EventSource | null = null;
    let disposed = false;
    let backoffMs = 1_000;
    let backoffTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let lastFrameAt = Date.now();
    const tickBuf: Record<string, number> = {};
    let tickFlushTimer: ReturnType<typeof setTimeout> | undefined;

    const flushSseTicks = () => {
      tickFlushTimer = undefined;
      if (disposed || document.hidden) return;
      const entries = Object.entries(tickBuf);
      if (entries.length === 0) return;
      for (const k of Object.keys(tickBuf)) delete tickBuf[k];
      setSsePrices(prev => {
        let changed = false;
        const next = { ...prev };
        for (const [k, px] of entries) {
          if (next[k] !== px) { next[k] = px; changed = true; }
        }
        return changed ? next : prev;
      });
    };

    const ingestEventData = (raw: string) => {
      lastFrameAt = Date.now();
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const applyItem = (keyRaw: string, item: unknown) => {
          if (!item || typeof item !== 'object') return;
          const px = Number((item as Record<string, unknown>).price ?? (item as Record<string, unknown>).ltp);
          if (!(px > 0)) return;
          const full = keyRaw.toUpperCase();
          tickBuf[full] = px;
          const base = normWatchSymbol(full);
          if (base) tickBuf[base] = px;
        };
        if (parsed?.ticks && typeof parsed.ticks === 'object') {
          for (const [k, v] of Object.entries(parsed.ticks as Record<string, unknown>)) applyItem(k, v);
        } else if (typeof parsed?.symbol === 'string') {
          applyItem(parsed.symbol, parsed);
        } else if (typeof parsed?.key === 'string') {
          applyItem(parsed.key, parsed);
        } else if (parsed && typeof parsed === 'object') {
          // /api/stream snapshot sends a flat { FUT_BTC: {...}, IN_... } map
          for (const [k, v] of Object.entries(parsed)) {
            if (k.includes('_') && v && typeof v === 'object') applyItem(k, v);
          }
        }
        if (Object.keys(tickBuf).length > 0 && !tickFlushTimer) {
          tickFlushTimer = setTimeout(flushSseTicks, 100);
        }
      } catch { /* ignore non-JSON frames */ }
    };

    const closeEs = () => {
      try { es?.close(); } catch { /* already gone */ }
      es = null;
    };

    const connect = () => {
      if (disposed || es || document.visibilityState === 'hidden') return;
      try {
        lastFrameAt = Date.now();
        es = new EventSource(buildUrl(), { withCredentials: true });
        const onFrame = (ev?: MessageEvent) => {
          if (ev && typeof ev.data === 'string') ingestEventData(ev.data);
        };
        es.addEventListener('tick', onFrame as EventListener);
        es.addEventListener('snapshot', onFrame as EventListener);
        es.addEventListener('status', onFrame as EventListener);
        es.onerror = () => {
          closeEs();
          if (disposed || backoffTimer) return;
          const wait = backoffMs + Math.floor(Math.random() * 200);
          backoffMs = Math.min(5_000, backoffMs * 2);
          backoffTimer = setTimeout(() => { backoffTimer = undefined; connect(); }, wait);
        };
        es.onopen = () => { backoffMs = 1_000; lastFrameAt = Date.now(); };
      } catch {
        es = null;
      }
    };

    const watchdog = setInterval(() => {
      if (disposed || document.visibilityState === 'hidden') return;
      if (!es || Date.now() - lastFrameAt > 45_000) {
        closeEs();
        if (backoffTimer) { clearTimeout(backoffTimer); backoffTimer = undefined; }
        connect();
      }
    }, 10_000);

    const onVisibility = () => {
      if (disposed) return;
      if (document.visibilityState === 'hidden') {
        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          hideTimer = undefined;
          if (!disposed && document.visibilityState === 'hidden') closeEs();
        }, 30_000);
      } else {
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = undefined; }
        if (!es || Date.now() - lastFrameAt > 20_000) {
          closeEs();
          connect();
        }
      }
    };

    connect();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(watchdog);
      if (backoffTimer) clearTimeout(backoffTimer);
      if (hideTimer) clearTimeout(hideTimer);
      if (tickFlushTimer) clearTimeout(tickFlushTimer);
      closeEs();
    };
  }, [onWatchSymbols, watchKey, watchSets, market]);

  const armed = !!auto?.enabled;
  const paperArmed = Boolean(armed && auto?.executionMode === 'paper');
  const isUsdBoard = dualBoard?.quoteCcy === 'USDT' || dualBoard?.quoteCcy === 'USD' || market === 'CRYPTO';
  const ccyTag = dualBoard?.quoteCcy === 'USD' ? '$ · USD' : isUsdBoard ? '$ · USDT' : '₹ · INR';
  const liveFx = Number((liveWallet as unknown as { coindcxInrPerUsdt?: number })?.coindcxInrPerUsdt) > 40
    ? Number((liveWallet as unknown as { coindcxInrPerUsdt?: number })?.coindcxInrPerUsdt)
    : (Number(dualBoard?.fx) > 40 ? Number(dualBoard?.fx) : 106);
  const liveFutUsdt = Number(liveWallet?.deployableFuturesUSDT ?? (liveWallet?.futures?.usdt as { free?: number } | undefined)?.free ?? 0) || 0;
  const liveFutInr = Number(liveWallet?.deployableFuturesINR ?? (liveWallet?.futures?.inr as { free?: number } | undefined)?.free ?? 0) || 0;
  const liveFutWalletINR = Math.round(liveFutUsdt * liveFx + liveFutInr);
  const liveFutMarginCcy: 'INR' | 'USDT' = liveFutInr > 0 && liveFutInr >= liveFutUsdt * liveFx ? 'INR' : 'USDT';
  const isLiveModeConfig = auto?.executionMode === 'live' && liveFutWalletINR > 0;
  const virtualPaperTotalINR = Math.max(
    500,
    Number(paperWalletInput) || Number(auto?.paperWalletAmountINR ?? auto?.paperWallet?.configuredINR ?? auto?.walletAmountINR) || 10000,
  );
  const virtualPaperAvailINR = auto?.paperWallet
    ? Math.max(0, Number(paperWalletInput > 0 ? paperWalletInput - (auto.paperWallet.lockedMarginINR || 0) : auto.paperWallet.availableINR))
    : virtualPaperTotalINR;
  const effectiveWalletINR = (market !== 'INDIA' && !isLiveModeConfig)
    ? virtualPaperTotalINR
    : (liveFutWalletINR > 0
      ? liveFutWalletINR
      : (Number(walletINR) > 0
        ? Number(walletINR)
        : (Number(auto?.effectiveWalletINR) > 0
          ? Number(auto?.effectiveWalletINR)
          : Number(auto?.walletAmountINR) || 10000)));
  const activeLeverage = auto?.riskCaps?.effectiveLeverage ?? auto?.activeLeverage
    ?? (effectiveWalletINR < 10000 ? (auto?.belowTenKLeverage ?? 10) : (auto?.aboveTenKLeverage ?? 5));
  const walletDeployPct = Math.max(5, Math.min(100, Number(deployPctInput) || (auto?.riskCaps?.effectiveWalletDeployPct ?? auto?.effectiveWalletDeployPct ?? auto?.walletDeployPct ?? 100)));
  const deployed95WalletINR = Math.round(effectiveWalletINR * (walletDeployPct / 100));
  const buyingPower95INR = Math.round(deployed95WalletINR * activeLeverage);
  const liveEntriesPaused = auto?.liveEntryPaused === true;
  // v21.23.13 [HONEST LIVE BADGE]: pehle primary branch (executionMode ===
  // 'live') canLive ko BYPASS karta tha — CoinDCX creds missing hone par bhi
  // button 🟢 LIVE ON dikhta tha, engine har live attempt reject +
  // escalating backoff (5m→4h) khata rehta, user ko kabhi reason nahi
  // dikhta tha. Ab DONO branches canLive demand karti hain — button green
  // = LIVE truly armed AND executable (creds + site live dono confirm).
  // A3 [DESK-READY HONESTY]: green LIVE badge sirf tab jab server is DESK ke
  // liye ready:true bole (creds + live arming + executionMode). Pehle
  // executionMode='live' alone green kar deta tha jabki India arming alag
  // hoti hai — button ON par order reject hota rehta tha, reason invisible.
  const deskKey: 'india' | 'crypto' = market === 'INDIA' ? 'india' : 'crypto';
  const deskReadiness = auto?.deskReady?.[deskKey] || null;
  const deskArmable = auto?.deskArmable?.[deskKey] || null;
  // v21.30.0 [LIVE-ARM UX]: the LIVE click patches the money caps itself.
  // Gate the click on the PREREQUISITES (desk on + kill switch off + creds,
  // India typed-LIVE) so a caps-only block no longer aborts before the
  // patch that fixes it. Older servers lack the field -> strict fallback.
  const deskPrereq = auto?.prereqArmable?.[deskKey] || deskArmable;
  // v21.26.2 [LIVE-READY RECONCILE]: the legacy CoinDCX desk state
  // (`/api/ai/trading/state.blocked.notConnected`) only looks at the saved
  // mcp-coindcx.json file, while this engine resolves the SAME keys from .env
  // (`loadCredsForOrder`) and persists them on the first live order. A missing
  // file therefore showed "LIVE execution is not enabled" even though the
  // server's own deskReady said ready:true. Server deskReady is the
  // execute-right-now authority for this desk; GLOBALFUTURES stays PAPER-only.
  const engineLiveReady = market !== 'GLOBALFUTURES'
    && auto?.executionMode === 'live'
    && deskReadiness?.ready === true;
  const liveExecEnabled = canLive || engineLiveReady;
  // v21.27.2 [LIVE BUTTON CAN ARM]: `deskArmable.crypto` is the server's
  // honest "arming prerequisites met" signal (desk on + kill switch off +
  // CoinDCX creds). The old guard demanded liveExecEnabled BEFORE arming, so
  // an unarmed crypto desk could never use this button — it always said
  // "arm it in the desk console first". The button now arms crypto LIVE
  // itself (server still enforces typed-LIVE + creds); India stays
  // typed-LIVE-only and GLOBALFUTURES stays PAPER-only.
  const cryptoClickArmable = deskKey === 'crypto'
    && market !== 'GLOBALFUTURES'
    && deskPrereq?.armable === true;
  const canArmLive = (!auto?.deskArmable || deskPrereq?.armable === true)
    && (liveExecEnabled || cryptoClickArmable);
  // v21.23.18 [STABLE LIVE + HONEST READINESS]:
  // Pehle isLiveAuto volatile `autoFresh` + `deskReadiness.ready` par depend
  // karta tha — ek slow /status poll ya India typed-LIVE arming missing hone
  // par button apne aap OFF dikhne lagta tha, jabki server engine still
  // enabled:true + executionMode:'live' tha. Ab server ka ARMED state
  // authoritative hai: button ON rahega, aur readiness/stale reason alag
  // amber warning ke roop me dikhega. User kabhi bhi click karke OFF kar
  // sakta hai (armed state me button disable nahi hota).
  const liveArmed = Boolean(armed && auto?.executionMode === 'live');
  const isLiveAuto = liveArmed;
  const liveStatusStale = Boolean(liveArmed && !autoFresh);
  const liveWarnWhy = isLiveAuto
    ? (liveStatusStale
        ? 'Status poll stale — LIVE engine last known ON; server/network wapas aate hi fresh status aa jayega'
        : !liveExecEnabled
          ? 'LIVE execution is not enabled for this desk/tab — engine live entries reject karega'
          : deskReadiness && deskReadiness.ready === false
            ? (deskReadiness.why || 'Desk not ready (server) — engine live entries reject karega')
            : null)
    : null;
  const liveBlockWhy = liveWarnWhy;
  const armBlockWhy = !isLiveAuto && deskPrereq?.armable === false
    ? (deskPrereq.why || 'LIVE prerequisites are not met')
    : null;
  // v21.26.0 AI SUPER AGENT: this desk's live tick agents (WS hot path) and
  // their states. Purely display — the server agent remains the single owner.
  const superAgentTrades = (auto?.superAgent?.trades || []).filter(t => (
    deskKey === 'india'
      ? String(t.market || '').toUpperCase() === 'INDIA'
      : String(t.market || '').toUpperCase() !== 'INDIA'
  ));
  const superAgentStates = [...new Set(superAgentTrades.map(t => t.state).filter(Boolean))];
  // v21.31.0 PRE-TP1 NO-LOSS SMART TRAIL — server is the single owner; this is
  // display only. `off` hides the badge entirely.
  const preTp1Mode = String(auto?.preTp1Trail || auto?.deepMonitor?.guards?.modes?.preTp1Trail || 'off').toLowerCase();
  const preTp1Armed = Number(auto?.deepMonitor?.preTp1TrailArmedCount) || 0;
  const preTp1Title = [
    `Mode: ${preTp1Mode} · arm after a volatility-scaled favourable move · SL floor = fee-breakeven + vol buffer`,
    'Ratchet-only: SL sirf profit direction me move hota hai; kabhi loose nahi hota aur LTP ko cross nahi karta.',
    'Trend: live WebSocket tick window (no 1ms fabricated feed). Adverse trend sirf tighten karta hai.',
  ].join('\n');
  const superAgentTitle = auto?.superAgent
    ? [
        `Primary: ${auto.superAgent.primarySource || 'WebSocket tick'} · polling ${auto.superAgent.pollingMs ?? 0}ms · fallback watchdog ${auto.superAgent.fallbackMs ?? 1000}ms`,
        'TP2 hit → agent IDLE · confirmed reversal → minimal-loss close + immediate reverse entry',
        `Pre-TP1 no-loss trail: ${preTp1Mode.toUpperCase()}${preTp1Armed > 0 ? ` · ${preTp1Armed} armed` : ''} · ratchet-only`,
        ...superAgentTrades.map(t => `${t.symbol} ${t.side || ''} ${t.state} · ${t.tickCount ?? 0} ticks · ${t.lastSource || 'waiting'} · handler ${t.lastHandlerMs ?? '—'}ms · trend ${t.trendPct ?? 0}%${t.trendAdverse ? ' (adverse)' : ''}`),
      ].join('\n')
    : 'AI super agent status unavailable';
  const activeTradedRows = useMemo(
    () => (auto?.deepMonitor?.trades || []).filter(t => t.traded !== false),
    [auto?.deepMonitor?.trades],
  );
  // LIVE-only lock set: PAPER test rows deep monitor me dikhte rehte hain,
  // par 1-session-1-trade live lock / pre-flight count unhe count nahi karta.
  const activeLiveRows = useMemo(
    () => activeTradedRows.filter(t => String(t.executionMode || '').toUpperCase() === 'LIVE' || Boolean(t.livePositionId)),
    [activeTradedRows],
  );
  const liveDeskLabel = market === 'INDIA' ? 'DHAN' : 'COINDCX';
  // v21.28.0 F9 heartbeat (null = never stamped/unknown, true = stale >10s).
  const dmHb = auto?.deepMonitor?.heartbeat || null;
  const dmHbAgeS = dmHb?.ageMs != null ? Math.max(0, Math.round(dmHb.ageMs / 1000)) : null;
  const dmHbStale = dmHb?.stale === true;
  const dmHbNever = !dmHb || dmHb.lastDecisionAt == null;

  // A7 [WHY NO TRADE]: aggregate the most frequent auto-pick blockers across
  // rows that cleared the score bar — the UI now shows WHY the engine is
  // idle instead of leaving the user to inspect each expanded card.
  const topNearMissBlockers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of [...rows, ...metalsRows, ...equitySimRows]) {
      if (Number(r.superScore) < minScore || !Array.isArray(r.autoBlockers)) continue;
      for (const b of r.autoBlockers) {
        if (!b) continue;
        counts.set(b, (counts.get(b) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([text, n]) => `${text} ×${n}`)
      .join(' · ');
  }, [rows, metalsRows, equitySimRows, minScore]);

  /** 🧪 PAPER TEST ORDER — opens a Paper Trade directly for this MTF Dual Board card and registers it in the Deep Monitor so the user can test and verify whether price genuinely follows the LONG/SHORT signal direction + 3s Auto SL Trail! */
  const onPaperOrder = useCallback(async (row: MtfDualRow) => {
    if (row.side !== 'LONG' && row.side !== 'SHORT') {
      notify(false, `${row.symbol}: directional signal (LONG/SHORT) required`);
      return;
    }
    if (row.trendFollowConflict || (row.trendFollow?.available && row.trendFollow.dir !== 0 && ((row.side === 'LONG' && row.trendFollow.dir === -1) || (row.side === 'SHORT' && row.trendFollow.dir === 1)))) {
      notify(false, `⛔ ${row.symbol}: Signal ${row.side} vs Real-Time Trend ${row.trendFollow?.verdict || 'Opposite'} — Trend conflict blocked!`);
      return;
    }
    if (row.trendFollow?.isChop) {
      notify(false, `⚠ ${row.symbol}: Sideways CHOP regime — wait for breakout before Paper entry!`);
      return;
    }
    if (row.trendFollow?.counterAnchor || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
      notify(false, `⏳ ${row.symbol}: 15m Anchor SuperTrend abhi opposite hai — 5m+15m trend align hone ka wait!`);
      return;
    }
    if (row.trendFollow?.entryTiming?.isLateOrExhausted || row.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') {
      notify(false, `🛑 ${row.symbol}: ${row.trendFollow.entryTiming.headline || 'Late / extended move'} — chase mat karo, pullback ka wait!`);
      return;
    }
    // v21.25.0 DIRECTION CERTIFICATE: hard-block when signal→order is not clean.
    const cert = row.directionCertificate || null;
    if (cert && cert.ok !== true) {
      notify(false, `⛔ ${row.symbol}: direction certificate ${cert.verdict} — ${cert.reasons[0] || 'signal/order direction invalid'}`);
      return;
    }
    setPaperOrdering(row.symbol);
    const targetMkt = (row.assetClass === 'METALS' ? 'METALS' : row.assetClass === 'EQUITY_SIM' ? 'GLOBALFUTURES' : row.market === 'INDIA' ? 'INDIA' : market) as MarketKind;
    const r = await openMtfBoardPaper(row.symbol, targetMkt, mode, row.holdMin ?? holdMin);
    setPaperOrdering(null);
    if (r?.ok && r.trade) {
      notify(
        true,
        `🧪 PAPER DIRECTION TEST OPENED — ${row.symbol} ${row.side} · qty ${r.trade.qty} @ ${targetMkt === 'INDIA' ? '₹' : '$'}${fmt(r.trade.entry)} · SL ${fmt(r.trade.stopLoss)} · T1 ${fmt(r.trade.target1)} · T2 ${fmt(r.trade.target2)} (3s Realtime Direction Follow-Through & Auto SL Trail Active)`,
      );
      onPaperOpened?.(row.symbol, targetMkt);
      void loadAuto();
    } else {
      notify(false, `${row.symbol} PAPER test failed: ${r?.error || 'quote/plan unavailable'}`);
    }
  }, [market, mode, holdMin, notify, onPaperOpened, loadAuto]);

  const saveDailyCapsConfig = useCallback(async (overrides?: {
    paperProfitBook?: number;
    paperLossCap?: number;
    liveProfitBook?: number;
    liveLossCap?: number;
  }) => {
    // v21.55.0: fixed ₹ profit-book + today-loss-cap — PAPER (virtual wallet)
    // aur LIVE alag-alag save hote hain; 0 = off (shared daily* reset).
    const clean = (v: number) => Math.max(0, Math.round(Number(v) || 0));
    const pp = clean(overrides?.paperProfitBook ?? paperProfitBookInput);
    const pl = clean(overrides?.paperLossCap ?? paperLossCapInput);
    const lp = clean(overrides?.liveProfitBook ?? liveProfitBookInput);
    const ll = clean(overrides?.liveLossCap ?? liveLossCapInput);
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({
        paperDailyProfitBookINR: pp,
        paperDailyLossCapINR: pl,
        liveDailyProfitBookINR: lp,
        liveDailyLossCapINR: ll,
        dailyProfitBookINR: 0,
        dailyLossCapINR: 0,
      });
      if (res.ok) {
        applyAutoStatus(res.status);
        await loadAuto();
        notify(true, `✓ Daily caps saved — 🧪 PAPER profit-book ₹${pp.toLocaleString('en-IN')} · loss ₹${pl.toLocaleString('en-IN')} · ⚡ LIVE profit-book ₹${lp.toLocaleString('en-IN')} · loss ₹${ll.toLocaleString('en-IN')} (0 = OFF · target/loss hit pe nayi entries auto-stop)`);
      } else {
        notify(false, `Daily caps save failed — ${res.error}`);
      }
    } finally {
      setBusy(false);
    }
  }, [paperProfitBookInput, paperLossCapInput, liveProfitBookInput, liveLossCapInput, applyAutoStatus, loadAuto, notify]);

  const saveWalletAndUniverseConfig = useCallback(async (overrides?: {
    paperWalletINR?: number;
    deployPct?: number;
    universe?: 'CORE_4' | 'ALL_CRYPTO';
    aiSizing?: boolean;
  }) => {
    const pw = Math.max(500, Math.round(Number(overrides?.paperWalletINR ?? paperWalletInput) || 10000));
    const dp = Math.max(5, Math.min(100, Math.round(Number(overrides?.deployPct ?? deployPctInput) || 100)));
    const uMode = overrides?.universe ?? universeMode;
    const aiOn = overrides?.aiSizing ?? superSizingOn;
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({
        paperWalletAmountINR: pw,
        walletAmountINR: auto?.executionMode === 'live' && liveFutWalletINR > 0 ? liveFutWalletINR : pw,
        walletDeployPct: dp,
        cryptoUniverseMode: uMode,
        liquidUniverseRestrict: uMode === 'CORE_4',
        liquidUniverse: uMode === 'CORE_4' ? ['BTC', 'ETH', 'XAU', 'XAG'] : ['BTC', 'ETH', 'XAU', 'XAG', 'SOL', 'XRP'],
        superSizingEnabled: aiOn,
      });
      if (res.ok) {
        walletEditorDirtyRef.current = false;
        applyAutoStatus(res.status);
        await loadAuto();
        notify(true, `✓ Saved: Virtual Wallet ₹${pw.toLocaleString('en-IN')} · Max Deploy ${dp}% · Universe ${uMode === 'CORE_4' ? 'ONLY BTC/ETH/XAU/XAG' : 'ALL CRYPTO + CORE 4'} · AI Sizing ${aiOn ? 'ON' : 'OFF'}`);
      } else {
        notify(false, `Config save failed — ${res.error}`);
      }
    } finally {
      setBusy(false);
    }
  }, [paperWalletInput, deployPctInput, universeMode, superSizingOn, auto?.executionMode, liveFutWalletINR, applyAutoStatus, loadAuto, notify]);

  /** 🧪 PAPER AUTO-TEST — runs AUTO Trade Intelligence in Paper Mode to test auto-picked signals & verify direction follow-through + 3s Auto SL Trail risk-free! */
  const onAutoPaperExecute = useCallback(async () => {
    setBusy(true);
    try {
      const pw = Math.max(500, Math.round(Number(paperWalletInput) || 10000));
      const dp = Math.max(5, Math.min(100, Math.round(Number(deployPctInput) || 100)));
      const cfgPatch: Record<string, unknown> = {
        executionMode: 'paper',
        // v21.23.14: PAPER TEST must be paper-only even when another desk is
        // live. Without this, autoSyncSiteLive:true (default) turned the
        // paper-test tick into REAL CoinDCX/India orders on a live site.
        autoSyncSiteLive: false,
        mode,
        holdMin,
        minScore,
        paperWalletAmountINR: pw,
        walletAmountINR: pw,
        walletDeployPct: dp,
        cryptoUniverseMode: universeMode,
        liquidUniverseRestrict: universeMode === 'CORE_4',
        liquidUniverse: universeMode === 'CORE_4' ? ['BTC', 'ETH', 'XAU', 'XAG'] : ['BTC', 'ETH', 'XAU', 'XAG', 'SOL', 'XRP'],
        superSizingEnabled: superSizingOn,
        maxOpenPositions: 1,
        deepMonitorEnabled: true,
        ucFlipReverse: true,
        adverseProtectiveExit: 'enforce',
        fastExitLane: 'enforce',
        adverseProtectiveThresholdR: -0.25,
        adverseProtectiveNeverGreenR: -0.20,
        superAgentMinLossR: -0.22,
      };
      const resCfg = await updateMtfAutoConfigApi(cfgPatch);
      if (!resCfg.ok) {
        // v21.23.17 [HONEST PAPER ARM]: the old path armed the engine even
        // when the config POST failed, so the paper test could silently run
        // with stale mode/desk settings. Abort + show the REAL server reason.
        notify(false, `⛔ PAPER AUTO-TEST config save fail — ${resCfg.error}. Engine arm nahi hua; retry karo.`);
        return;
      }
      walletEditorDirtyRef.current = false;
      applyAutoStatus(resCfg.status);
      const resArm = await setMtfAutoEnabledApi(true);
      if (!resArm.ok) {
        notify(false, `⛔ PAPER AUTO-TEST arm fail — ${resArm.error}. Retry karo.`);
        return;
      }
      applyAutoStatus(resArm.status);
      const r = await runMtfAutoTick();
      const openedCount = r?.tick?.opened?.length ?? 0;
      if (openedCount > 0) {
        notify(true, `🧪 PAPER AUTO-TEST ON — opened 1 Verified ${r?.tick?.opened?.[0]?.side || ''} Paper Trade (${r?.tick?.opened?.[0]?.symbol || ''}) · Virtual Wallet ₹${pw.toLocaleString('en-IN')} (${dp}% cap)`);
      } else {
        notify(true, `🧪 PAPER AUTO-TEST ARMED — Virtual Wallet ₹${pw.toLocaleString('en-IN')} · Max ${dp}% · ${universeMode === 'CORE_4' ? 'Core 4 Only' : 'All Top Crypto + Core 4'}`);
      }
      await loadAuto();
    } finally {
      setBusy(false);
    }
  }, [mode, holdMin, minScore, paperWalletInput, deployPctInput, universeMode, superSizingOn, notify, loadAuto, applyAutoStatus]);

  /** ⚡ LIVE ORDER — places real CoinDCX Futures order directly for this MTF Dual Board card using .env keys (100% wallet + wallet-tier leverage). */
  const onLiveOrder = useCallback(async (row: MtfDualRow) => {
    if (liveEntriesPaused) {
      notify(false, '⏸ LIVE entries Phase 0 me PAUSED hain — pehle "RESUME ENTRIES" dabao. Existing positions ka SL management chalu hai.');
      return;
    }
    if (row.side !== 'LONG' && row.side !== 'SHORT') {
      notify(false, `${row.symbol}: directional signal (LONG/SHORT) required`);
      return;
    }
    if (row.trendFollowConflict || (row.trendFollow?.available && row.trendFollow.dir !== 0 && ((row.side === 'LONG' && row.trendFollow.dir === -1) || (row.side === 'SHORT' && row.trendFollow.dir === 1)))) {
      notify(false, `⛔ ${row.symbol}: Signal ${row.side} vs Real-Time Trend ${row.trendFollow?.verdict || 'Opposite'} — Trend conflict blocked!`);
      return;
    }
    if (row.trendFollow?.isChop) {
      notify(false, `⚠ ${row.symbol}: Sideways CHOP regime — wait for breakout before Paper entry!`);
      return;
    }
    if (row.trendFollow?.counterAnchor || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
      notify(false, `⏳ ${row.symbol}: 15m Anchor SuperTrend abhi opposite hai — 5m+15m trend align hone ka wait!`);
      return;
    }
    if (row.trendFollow?.entryTiming?.isLateOrExhausted || row.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK') {
      notify(false, `🛑 ${row.symbol}: ${row.trendFollow.entryTiming.headline || 'Late / extended move'} — chase mat karo, pullback ka wait!`);
      return;
    }
    // v21.25.0 DIRECTION CERTIFICATE: LIVE never fires on an invalid/ambiguous side.
    const cert = row.directionCertificate || null;
    if (cert && cert.ok !== true) {
      notify(false, `⛔ ${row.symbol}: LIVE blocked — direction certificate ${cert.verdict} (${cert.reasons[0] || 'signal/order direction invalid'})`);
      return;
    }
    if (row.trapVeto || row.zoneWallVeto || row.reversalRisk || row.trigger?.opposingFlow || row.trigger?.postPeakTrap || row.trendFollowConflict || row.trendFollow?.isChop || row.trendFollow?.counterAnchor || row.trendFollow?.entryTiming?.isLateOrExhausted || row.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK' || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR') {
      notify(false, `🛑 ${row.symbol}: ${row.trendFollowConflict ? 'Trend Conflict' : row.trendFollow?.counterAnchor || row.trendFollow?.entryTiming?.action === 'WAIT_ANCHOR' ? '15m Anchor Opposite — Wait Alignment' : row.trendFollow?.entryTiming?.isLateOrExhausted ? 'Late / Exhausted Move (Reversal Risk)' : row.trendFollow?.entryTiming?.action === 'WAIT_PULLBACK' ? 'Extended — Wait Pullback' : 'Post-Peak / Reversal / Liquidity Trap Risk'} — entry blocked to prevent SL hit!`);
      return;
    }
    if (activeLiveRows.length >= 1) {
      notify(
        false,
        `🔒 1 Session = 1 Trade Lock: ${activeLiveRows[0]?.symbol} (${activeLiveRows[0]?.side}) abhi LIVE active hai — ye trade complete hone ke baad hi next trade lagega! (PAPER test rows live lock nahi khaate)`,
      );
      return;
    }
    setLiveOrdering(row.symbol);
    const targetMkt = (row.assetClass === 'METALS' ? 'METALS' : row.assetClass === 'EQUITY_SIM' ? 'GLOBALFUTURES' : row.market === 'INDIA' ? 'INDIA' : market) as MarketKind;
    const r = await openMtfBoardLive(row.symbol, targetMkt, row.side, mode, row.holdMin ?? holdMin, activeLeverage);
    setLiveOrdering(null);
    if (r?.ok) {
      const f = r.filled;
      notify(
        true,
        `⚡ LIVE ORDER PLACED — ${row.symbol} ${row.side} · ${f?.leverage ?? activeLeverage}x · ${walletDeployPct}% Wallet (₹${deployed95WalletINR.toLocaleString('en-IN')}) · qty ${f?.qty ?? '—'} @ ${targetMkt === 'INDIA' ? '₹' : '$'}${fmt(f?.price ?? row.plan?.entry)} · SL ${fmt(f?.stopLoss ?? row.plan?.stopLoss)} · T1 ${fmt(f?.t1 ?? row.plan?.t1)} · T2 ${fmt(f?.t2 ?? row.plan?.t2)} (Full Position Control Armed)`,
      );
      onExecuteLive?.(row, activeLeverage);
      onPaperOpened?.(row.symbol, targetMkt);
      void loadAuto();
    } else {
      notify(false, `${row.symbol} LIVE order failed: ${r?.error || r?.reason || 'check CoinDCX/Dhan wallet/margin'}`);
    }
  }, [market, mode, holdMin, activeLeverage, walletDeployPct, deployed95WalletINR, activeLiveRows, liveEntriesPaused, notify, onExecuteLive, onPaperOpened, loadAuto]);

  /** ⚡ SINGLE LIVE BUTTON — turns ON Auto-Trade Intelligence, fetches CoinDCX Wallet, deploys 100% of it on strictly 1 Verified Strong Trade per session, and takes Full Control! */
  const onAutoLiveExecute = useCallback(async () => {
    // v21.27.2: when the site is not live yet, refresh readiness before any
    // arm attempt — stale status must never arm against old prerequisites.
    const status = (!liveExecEnabled || !auto) ? ((await loadAuto()) ?? auto) : auto;
    if (status?.liveEntryPaused) {
      notify(false, `⏸ LIVE entries Phase 0 me PAUSED hain — pehle "RESUME ENTRIES" dabao. Existing positions ka SL management chalu hai.`);
      return;
    }
    const arm = status?.prereqArmable?.[deskKey] || status?.deskArmable?.[deskKey];
    const capsOnlyBlock = status?.capsOnlyBlock?.[deskKey] === true;
    if (!liveExecEnabled) {
      if (market === 'GLOBALFUTURES') {
        notify(false, '⛔ GLOBALFUTURES SIM desk PAPER-only hai — LIVE execution available nahi. (LIVE button crypto/India desks ke liye hai.)');
        return;
      }
      if (deskKey !== 'crypto') {
        notify(false, `⛔ LIVE execution is not enabled for this desk/tab — ${arm?.why || 'India console me typed LIVE se arm karo (crypto se alag).'}`);
        return;
      }
      if (arm?.armable !== true) {
        notify(false, `⛔ LIVE arm blocked — ${arm?.why || 'server desk readiness unavailable — refresh karo ya desk console me prerequisites check karo'}`);
        return;
      }
      // The click is the user's LIVE intent, but it arms REAL orders — keep
      // an explicit confirm (same safety class as RESUME ENTRIES).
      const ok = typeof window === 'undefined' || window.confirm(
        `⚡ CRYPTO LIVE arm karein? REAL CoinDCX orders possible honge — ${walletDeployPct}% wallet (₹${deployed95WalletINR.toLocaleString('en-IN')}) @ ${activeLeverage}x, 1% risk/trade, 1 session = 1 trade.${capsOnlyBlock ? ' Missing risk caps is click se apply honge.' : ''} Server typed-LIVE + creds verify karega.`,
      );
      if (!ok) return;
    }
    if (arm && arm.armable === false) {
      notify(false, `⛔ LIVE arm blocked — ${arm.why || 'LIVE prerequisites are not met'}`);
      return;
    }
    // The MTF config route below syncs the crypto site LIVE with the typed
    // phrase once creds exist; remember whether THIS click had to arm it so
    // the response can be verified honestly.
    const clickArmedCrypto = !liveExecEnabled && deskKey === 'crypto';
    setBusy(true);
    try {
      const dp = Math.max(5, Math.min(100, Math.round(Number(deployPctInput) || 100)));
      const cfgPatch: Record<string, unknown> = {
        executionMode: 'live',
        mode,
        holdMin,
        minScore,
        walletDeployPct: dp,
        cryptoUniverseMode: universeMode,
        liquidUniverseRestrict: universeMode === 'CORE_4',
        liquidUniverse: universeMode === 'CORE_4' ? ['BTC', 'ETH', 'XAU', 'XAG'] : ['BTC', 'ETH', 'XAU', 'XAG', 'SOL', 'XRP'],
        superSizingEnabled: superSizingOn,
        maxOpenPositions: 2,
        maxTradesPerDay: 0,
        // v21.26.1 USER SPEC: daily trade quota UNLIMITED (0 sentinel) -
        // the 1-session / 1-open-trade lock still applies; only the daily
        // count cap is removed.
        // User spec v21.25: CoinDCX wallet deployment + wallet-tier / SuperSizing leverage.
        riskPerTradePct: 1,
        maxRiskPerTradePct: 2,
        maxLeverage: 10,
        maxWalletDeployPct: 100,
        dailyLossPct: 1.5,
        deepMonitorEnabled: true,
      };
      if (liveFutWalletINR > 0) cfgPatch.walletAmountINR = liveFutWalletINR;
      else if (effectiveWalletINR > 0) cfgPatch.walletAmountINR = effectiveWalletINR;
      const resCfg = await updateMtfAutoConfigApi(cfgPatch);
      // v21.23.13 [HONEST ARM — LIVE]: /config ya /toggle fail par bhi code
      // aage badh ke engine PURANE mode (paper) me arm ho sakta tha — user
      // LIVE samajh baithta tha. Ab har step fail par HONEST abort + reason.
      if (!resCfg.ok) {
        notify(false, `⛔ AUTO-LIVE config save fail — ${resCfg.error}. LIVE mode arm nahi hua. Retry karo.`);
        setBusy(false); return;
      }
      applyAutoStatus(resCfg.status);
      const resArm = await setMtfAutoEnabledApi(true);
      if (!resArm.ok) {
        notify(false, `⛔ AUTO-LINK arm fail — ${resArm.error}. LIVE ON nahi hua. Retry karo.`);
        setBusy(false); return;
      }
      const stArm = resArm.status;
      applyAutoStatus(stArm);
      // v21.23.13 [CREDS PRE-FLIGHT]: creds missing = engine har live attempt
      // instantly reject + per-symbol escalating backoff (5m→4h) khayega —
      // din bhar ka silent no-op ('button ON par trade nahi lagta' ka seedha
      // vector). Button green dikhana jhootha hota — honest abort + clear
      // next-step (keys Execution Console / Settings me connect karo).
      // v21.23.16: only the crypto desk depends on CoinDCX creds. India LIVE
      // uses Dhan and is gated by the separate typed-LIVE arming; the old
      // unconditional check blocked a correctly armed India panel whenever
      // CoinDCX keys were absent.
      if (deskKey === 'crypto' && stArm?.coindcxConnected === false) {
        notify(false, '⛔ CoinDCX API keys CONNECTED NAHI hain — LIVE auto-trade order execute nahi hoga. Pehle CoinDCX API keys connect karo, phir ⚡ LIVE dabao. (Engine armed hai par live entry creds ke bina reject hogi.)');
        await loadAuto();
        setBusy(false); return;
      }
      // v21.27.2: if THIS click had to arm crypto, verify the server really
      // flipped the site LIVE — never claim success on an unconfirmed arm.
      if (clickArmedCrypto) {
        const rd = stArm?.deskReady?.[deskKey];
        if (rd && rd.ready !== true) {
          notify(false, `⛔ CRYPTO LIVE arm server ne confirm nahi kiya — ${rd.why || 'site LIVE still off'}. LIVE ON nahi hua. Retry karo.`);
          await loadAuto();
          setBusy(false); return;
        }
      }

      // Strictly 1 trade per session: if an active LIVE position is already
      // open, do NOT place a 2nd trade! PAPER test rows live lock nahi khaate.
      const preActiveCount = (stArm?.deepMonitor?.trades || activeLiveRows || [])
        .filter(t => t.traded !== false)
        .filter(t => String(t.executionMode || '').toUpperCase() === 'LIVE' || Boolean(t.livePositionId))
        .length;
      if (preActiveCount > 0) {
        notify(
          true,
          `🟢 LIVE AUTO-TRADE INTELLIGENCE ON — 1 Active Session Trade under Full Deep Monitor Control (${walletDeployPct}% Wallet ₹${deployed95WalletINR.toLocaleString('en-IN')} @ ${activeLeverage}x · Next trade after current trade finishes)`,
        );
        await loadAuto();
        return;
      }

      const r = await runMtfAutoTick();
      const openedCount = r?.tick?.opened?.length ?? 0;
      const tickInFlight = Boolean((r?.tick as { inFlight?: boolean } | undefined)?.inFlight);
      if (openedCount > 0) {
        notify(true, `🟢 LIVE AUTO-TRADE INTELLIGENCE ON — opened 1 Verified Strong live trade (${walletDeployPct}% Wallet ₹${deployed95WalletINR.toLocaleString('en-IN')} · ${activeLeverage}x leverage · ${liveFutMarginCcy} margin · 1 Session = 1 Trade Lock Active)`);
        await loadAuto();
        setBusy(false);
        return;
      }
      // Re-check status after tick: if 1 LIVE trade is active (or tick was already in-flight), never stack a 2nd order!
      const freshStatus = await loadAuto();
      const alreadyActiveCount = (freshStatus?.deepMonitor?.trades || stArm?.deepMonitor?.trades || [])
        .filter(t => t.traded !== false)
        .filter(t => String(t.executionMode || '').toUpperCase() === 'LIVE' || Boolean(t.livePositionId))
        .length;
      if (alreadyActiveCount > 0 || tickInFlight) {
        notify(true, `🟢 LIVE AUTO-TRADE INTELLIGENCE ON — ${alreadyActiveCount || 1} Active Position under Full Deep Monitor Control (${walletDeployPct}% Wallet ₹${deployed95WalletINR.toLocaleString('en-IN')} @ ${activeLeverage}x · Dynamic SL Trail + Reversal Profit Book)`);
        return;
      }
      // A5 [NO CLIENT-SIDE FALLBACK ENTRY]: pehle yahan UI board rows se apna
      // verified pool banata tha aur seedha live order bhej deta tha
      // — auto engine ke gates (cooldown / day quota / backoff / desk scope /
      // fresh quote) bypass ho jaate the. Ab sirf engine hi order karta hai;
      // UI arm karke honest "watching" state dikhata hai.
      notify(
        true,
        `🟢 LIVE AUTO-TRADE INTELLIGENCE ON — Watching 24×7 for engine-verified STRONG (PAKKA LONG/SHORT) Signal · 1 Session = 1 Full-Wallet Trade (₹${deployed95WalletINR.toLocaleString('en-IN')} @ ${activeLeverage}x) · client-side fallback entry disabled`,
      );
      await loadAuto();
    } finally {
      setBusy(false);
    }
  }, [mode, holdMin, minScore, activeLeverage, walletDeployPct, deployPctInput, effectiveWalletINR, liveFutWalletINR, deployed95WalletINR, liveFutMarginCcy, activeLiveRows, auto, liveExecEnabled, superSizingOn, universeMode, deskKey, market, notify, loadAuto, applyAutoStatus]);

  /** v21.24.0 PHASE 0 — live entries pause/resume. Pause is instant; resume
   *  needs explicit confirmation because it re-arms real-money entries. */
  const onToggleLivePause = useCallback(async () => {
    const nextPaused = !liveEntriesPaused;
    if (!nextPaused) {
      const ok = typeof window === 'undefined' || window.confirm(
        'LIVE auto entries RESUME karein? Existing positions alag se managed rehte hain; naye ELITE/STRONG signals real orders lenge (100% wallet deploy; leverage wallet-tier: below ₹10,000 → 10x, ₹10,000+ → 5x; 1% risk/trade).',
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      const res = await updateMtfAutoConfigApi({ liveEntryPaused: nextPaused });
      if (res.ok) {
        applyAutoStatus(res.status);
        notify(true, nextPaused
          ? '⏸ LIVE ENTRIES PAUSED — naye live/UC-flip orders band; existing position ka deep monitor + SL sync chalu.'
          : '▶ LIVE ENTRIES RESUMED — Phase 0 risk caps active hain.');
      } else {
        notify(false, `pause toggle fail — ${res.error}`);
      }
    } finally {
      setBusy(false);
    }
  }, [liveEntriesPaused, notify, applyAutoStatus]);

  const statusLine = useMemo(() => {
    if (!auto) return 'status loading…';
    // v21.23.13 [IDLE-REASON TRANSPARENCY]: 'auto trade lag nahi raha'
    // complaint ka aadha root-cause tha INVISIBILITY — engine ticks ke skip
    // reasons (1-session lock / quota / backoff / no eligible row) sirf
    // AUTO EVENTS drawer me the. Ab last tick ke top skip reasons status
    // line me hi dikhte hain — user ko turant dikhe engine KYA idle hai.
    const skipWhy = Array.isArray(auto.lastTick?.skipped) && auto.lastTick.skipped.length > 0
      ? ` · ⏳ last-tick skip: ${auto.lastTick.skipped.slice(0, 2).join(' | ')}`
      : '';
    // v21.23.18: readiness/stale ab ⚠ warning hai — button ko OFF nahi karti.
    const warnWhy = liveWarnWhy ? ` · ⚠ ${liveWarnWhy}` : '';
    const credsWarn = auto.executionMode === 'live' && auto.coindcxConnected === false
      ? ' · ⚠ CoinDCX keys NOT connected — live order reject hoga'
      : '';
    const nearMiss = activeLiveRows.length === 0 && topNearMissBlockers
      ? ` · 🚧 top blockers: ${topNearMissBlockers}`
      : '';
    const paperCount = Math.max(0, activeTradedRows.length - activeLiveRows.length);
    const paperTag = paperCount > 0 ? ` · 🧪 Paper: ${paperCount} (live lock nahi)` : '';
    const staleTag = liveStatusStale ? ' · STATUS STALE' : '';
    const tierDiag = ` · 🎯 ELITE/STRONG ${counts?.strong ?? 0} · trigger-fired ${counts?.fired ?? 0}`;
    const quotaUsed = Number.isFinite(Number(auto.dayQuotaCount)) ? Number(auto.dayQuotaCount) : auto.dayCount;
    const quotaLimitLabel = (auto.quotaUnlimited === true || Number(auto.maxTradesPerDay) === 0)
      ? 'unlimited'
      : String(auto.maxTradesPerDay);
    const runTag = liveEntriesPaused
      ? '⏸ LIVE ENTRIES PAUSED (existing positions managed)'
      : isLiveAuto
        ? `🟢 LIVE AUTO-TRADE INTELLIGENCE ON${staleTag}`
        : paperArmed
          ? '🧪 AUTO-TRADE PAPER ON — REAL ORDERS OFF'
          : '⏸ AUTO-TRADE STANDBY';
    return `${runTag} · ${walletDeployPct}% Wallet ₹${deployed95WalletINR.toLocaleString('en-IN')} / ₹${Math.round(effectiveWalletINR).toLocaleString('en-IN')} @ ${activeLeverage}x (Buying Power ₹${buyingPower95INR.toLocaleString('en-IN')}) · Active LIVE: ${activeLiveRows.length}${paperTag} · day ${auto.day ?? '—'} · trades ${quotaUsed}/${quotaLimitLabel}${tierDiag}${warnWhy}${credsWarn}${nearMiss}${skipWhy}`;
  }, [auto, isLiveAuto, paperArmed, liveEntriesPaused, liveStatusStale, liveWarnWhy, topNearMissBlockers, activeLeverage, walletDeployPct, effectiveWalletINR, deployed95WalletINR, buyingPower95INR, activeTradedRows.length, activeLiveRows.length, counts]);

  return (
    <div className="mt-3" aria-label="mtf dual timeframe signals board">
      {/* ================= header strip (desk-board parity) ================= */}
      <div className="quantum-panel p-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[12px] font-semibold text-slate-100">MTF Signals Board <span className="text-slate-500">(dual-timeframe · 8 institutional indicators · pakka long/short lock · 3-seat AI guard)</span></span>
            <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${isUsdBoard ? 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10' : 'text-amber-300 border-amber-500/40 bg-amber-500/10'}`}
              title="24×7 Direct Ultra-Fast Market Price Fetching">
              {ccyTag}{isUsdBoard && dualBoard?.fx ? ` · ₹${fmt(dualBoard.fx, 1)}/USDT` : ''} · 24×7 direct live
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-emerald-500/40 bg-emerald-500/10 text-emerald-300" title="8 Institutional Top Indicators Integrated: 1. SMC (BOS/CHoCH/OB) · 2. Liquidity Sweep/Trap · 3. Volume Profile (POC/VAH/VAL) · 4. Fair Value Gap (FVG) · 5. ICT (OTE/MSS) · 6. EMA Ribbon · 7. Supply & Demand Zones · 8. Price Action — P(win) ledger-calibrated hota hai (n ≥ 20), warna heuristic estimate">
              8 institutional confluence{dualBoard?.worldIndicatorsInfo?.avgWinRatePct != null ? ` · ${dualBoard.worldIndicatorsInfo.avgWinRatePct}% avg P(win)` : ' · P(win) calibrating'}
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-teal-500/40 bg-teal-500/10 text-teal-300" title="1. SMC · 2. Liquidity Sweep/Trap · 3. Volume Profile · 4. Fair Value Gap · 5. ICT · 6. EMA · 7. Supply & Demand · 8. Price Action">
              SMC · liq-sweep · vol-profile · FVG · ICT · EMA · supply/demand · price-action
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-cyan-500/40 bg-cyan-500/10 text-cyan-300" title="Super Score Tiers: ELITE 85+ · STRONG 80+ · ACTION 65+">
              Super score: elite 85+ · strong 80+ · action 65+
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-amber-500/40 bg-amber-500/10 text-amber-300" title="Top 6 Deep-Trend (LONG ya SHORT) + Gold/Silver (XAU/XAG Perps) + Equity Sim">
              TOP 6 DEEP-TREND + XAU/XAG + EQUITY SIM
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-violet-500/40 bg-violet-500/10 text-violet-300" title="FreeLLMAPI 3-seat AI guard (auto:fast momentum + auto:smart structure + auto:balanced risk/sentinel)">
              3-seat AI guard: {(dualBoard?.aiGuard?.models || ['auto:fast', 'auto:smart', 'auto:balanced']).join(' + ')}
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono border border-cyan-500/40 bg-cyan-500/10 text-cyan-300" title="Full 100% CoinDCX Wallet Auto-Deployment + wallet-tier leverage (below ₹10,000 → 10x, ₹10,000+ → 5x)">
              {walletDeployPct}% wallet ₹{deployed95WalletINR.toLocaleString('en-IN')} / ₹{Math.round(effectiveWalletINR).toLocaleString('en-IN')}{liveFutWalletINR > 0 ? ` (${liveFutMarginCcy})` : ''} → {activeLeverage}x lev
            </span>
            {counts && (
              <span className="text-[9px] font-mono text-slate-400" title={`rows · board score bar ≥${minScore} · auto policy: STRONG/ELITE (80+) only + gate-pass · trigger fired`}>
                {counts.rows} rows · <span className="text-emerald-300">{counts.overBar}≥{minScore}</span> · <span className="text-cyan-300">{counts.eligible} auto-policy ready</span> · <span className="text-amber-300">{counts.strong} elite/strong</span> · <span className="text-rose-300">{counts.fired} fired</span>{market !== 'INDIA' && <> · <span className="text-amber-300">{metalsRows.length} XAU/XAG</span> · <span className="text-sky-300">{equitySimRows.length} equity sim</span></>}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button onClick={() => void loadBoard(true)} className="p-1 rounded border border-slate-500/30 hover:border-cyan-500/40" title="Refresh board (bypass cache)">
              <RefreshCw size={11} className={boardBusy ? 'animate-spin text-cyan-300' : 'text-slate-400'} />
            </button>
          </div>
        </div>

        {/* mode + asset desk filter + thresholds */}
        <div className="mt-2 flex items-center gap-1.5 flex-wrap">
          {market === 'CRYPTO' ? (
            <span data-testid="mtf-strong-lane" className="px-2 py-0.5 rounded text-[10px] font-black border border-violet-400/60 text-violet-200 bg-violet-500/10" title="Single STRONG board: 15m context + 5m trigger, score ≥ 80 only">
              ⚡ STRONG BOARD · 15m Deep + 5m Action · score ≥ 80
            </span>
          ) : (
            MODES.map(m => (
              <button key={m.id} onClick={() => pickMode(m.id)} title={`${m.tf} · default hold ${m.hold}m`}
                className={`px-2 py-0.5 rounded text-[10px] font-black border ${mode === m.id ? 'border-violet-400/60 text-violet-200 bg-violet-500/10' : 'border-slate-500/30 text-slate-400 hover:border-slate-400/50'}`}>
                {m.label}
              </button>
            ))
          )}
          {/* v21.26.0 [AUTO-MODE PARITY]: jo mode AUTO engine trade karega,
              wahi explicitly dikhta hai; viewed-mode mismatch par loud warning
              (WLD 2026-10-29: user INTRADAY LONG card dekh raha tha jabki
              auto SWING SHORT le raha tha). */}
          <span
            data-testid="mtf-auto-mode-badge"
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${auto?.mode && auto.mode !== mode ? 'border-rose-500/60 text-rose-200 bg-rose-500/15' : 'border-emerald-500/50 text-emerald-200 bg-emerald-500/10'}`}
            title="AUTO TRADE engine isi mode ke rows pick karta hai (server config authoritative)">
            🤖 AUTO MODE: {auto?.mode ?? mode}
          </span>
          {auto?.mode && auto.mode !== mode && (
            <span data-testid="mtf-auto-mode-mismatch" className="px-2 py-0.5 rounded text-[10px] font-black border border-rose-500/70 text-rose-100 bg-rose-500/25">
              ⚠ Board {mode} dikha raha hai par AUTO engine {auto.mode} pe chal raha hai — auto entry {auto.mode} rows se hogi
            </span>
          )}
          <span className="text-slate-600 mx-0.5">|</span>
          <button
            type="button"
            onClick={() => setDeskFilter('ALL')}
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${deskFilter === 'ALL' ? 'border-emerald-400/60 text-emerald-200 bg-emerald-500/15' : 'border-slate-600/40 text-slate-400 hover:border-slate-400/50'}`}>
            🔥 ALL ({rows.length + autoPoolRows.length + metalsRows.length + equitySimRows.length})
          </button>
          <button
            type="button"
            onClick={() => setDeskFilter('MAIN')}
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${deskFilter === 'MAIN' ? 'border-cyan-400/60 text-cyan-200 bg-cyan-500/15' : 'border-slate-600/40 text-slate-400 hover:border-slate-400/50'}`}>
            ⚡ TOP 6 {market === 'INDIA' ? 'NSE' : 'CRYPTO'} ({rows.length})
          </button>
          {/* v21.44.2 MARKET SEPARATION: METALS (XAU/XAG perps) + EQUITY SIM
              (US global stocks) filters belong to the CoinDCX/crypto desks
              only. The India Intraday tab is NSE-only — on INDIA the server
              returns empty metalsRows/equitySimRows, so these buttons are
              hidden there (the bug: they were mixed into the NSE board). */}
          {market !== 'INDIA' && (
          <button
            type="button"
            onClick={() => setDeskFilter('METALS')}
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${deskFilter === 'METALS' ? 'border-amber-400/70 text-amber-200 bg-amber-500/20' : 'border-amber-500/30 text-amber-300/80 hover:border-amber-400/60'}`}>
            🪙 GOLD & SILVER · XAU/XAG PERPS ({metalsRows.length})
          </button>)}
          {market !== 'INDIA' && (
          <button
            type="button"
            onClick={() => setDeskFilter('EQUITY_SIM')}
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${deskFilter === 'EQUITY_SIM' ? 'border-sky-400/70 text-sky-200 bg-sky-500/20' : 'border-sky-500/30 text-sky-300/80 hover:border-sky-400/60'}`}>
            🌎 EQUITY SIM ({equitySimRows.length})
          </button>)}
          {/* v21.47.x [CRYPTO UNIVERSAL]: top 4 LONG + top 4 SHORT trending, BTC/ETH/XAU/XAG excluded */}
          {market === 'CRYPTO' && (
          <button
            type="button"
            onClick={() => { setDeskFilter('UNIVERSAL'); loadUniversal(); }}
            className={`px-2 py-0.5 rounded text-[10px] font-black border ${deskFilter === 'UNIVERSAL' ? 'border-fuchsia-400/70 text-fuchsia-200 bg-fuchsia-500/20' : 'border-fuchsia-500/30 text-fuchsia-300/80 hover:border-fuchsia-400/60'}`}>
            🌐 UNIVERSAL {universalBoard ? `(${universalBoard.totalScanned})` : ''}
          </button>)}
          <span className="text-[9px] text-slate-500 ml-1">HOLD</span>
          <input type="number" min={5} max={600} value={holdMin} onChange={e => setHoldMin(Math.max(5, Math.min(600, Number(e.target.value) || 45)))}
            className="w-14 bg-slate-900/60 border border-slate-500/30 rounded px-1.5 py-0.5 text-[10px] font-mono text-slate-200" title="Hold window (minutes) — TF-fit verdict isi par banta hai" />
          <span className="text-[9px] text-slate-500">SCORE BAR</span>
          <input type="range" min={65} max={90} step={5} value={minScore} onChange={e => setMinScore(Number(e.target.value))}
            className="w-24 accent-violet-400" title="Board score bar (display filter) — auto entry policy: STRONG/ELITE 80+ only" />
          <span className={`text-[10px] font-black font-mono ${minScore >= 75 ? 'text-emerald-300' : 'text-amber-300'}`}>{minScore}+</span>
          <span className="text-slate-600 mx-0.5">|</span>
          {(['ALL', 'LONG', 'SHORT'] as const).map(sf => (
            <button
              key={sf}
              type="button"
              onClick={() => setSideFilter(sf)}
              className={`px-2 py-0.5 rounded text-[10px] font-black border ${
                sideFilter === sf
                  ? (sf === 'LONG' ? 'border-emerald-400/70 text-emerald-200 bg-emerald-500/20'
                    : sf === 'SHORT' ? 'border-rose-400/70 text-rose-200 bg-rose-500/20'
                      : 'border-cyan-400/70 text-cyan-200 bg-cyan-500/15')
                  : 'border-slate-600/40 text-slate-400 hover:border-slate-400/50'
              }`}>
              {sf === 'LONG' ? '▲ BULLISH' : sf === 'SHORT' ? '▼ BEARISH' : 'ALL SIDES'}
            </button>
          ))}
        </div>

        {note && <div className="mt-1.5 text-[10px] font-bold text-slate-300">{note}</div>}
      </div>

      {/* ================= v21.25.0 DIRECTION CERTIFICATE INTEGRITY STRIP ================= */}
      {dualBoard?.directionIntegrity && (
        <div
          data-testid="mtf-direction-integrity"
          className={`mt-2 rounded-xl border px-3 py-1.5 flex items-center justify-between gap-2 flex-wrap text-[9px] font-mono ${
            dualBoard.directionIntegrity.ok
              ? 'border-emerald-500/40 bg-emerald-500/10'
              : 'border-red-500/50 bg-red-500/10'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`font-black tracking-wider ${dualBoard.directionIntegrity.ok ? 'text-emerald-300' : 'text-red-300'}`}>
              🧭 DIRECTION CERTIFICATE
            </span>
            <span className="text-slate-200">{dualBoard.directionIntegrity.label}</span>
            <span className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-200 font-black">
              LONG → BUY
            </span>
            <span className="px-1.5 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-200 font-black">
              SHORT → SELL
            </span>
            {dualBoard.directionIntegrity.pakka > 0 && (
              <span className="px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/10 text-cyan-200 font-black">
                🔒 PAKKA {dualBoard.directionIntegrity.pakka}
              </span>
            )}
            {(dualBoard.directionIntegrity.mismatches > 0 || (dualBoard.counts?.directionBlocked ?? 0) > 0) && (
              <span className="px-1.5 py-0.5 rounded border border-red-500/50 bg-red-500/15 text-red-200 font-black">
                ⛔ {dualBoard.directionIntegrity.mismatches} mismatch · {dualBoard.counts?.directionBlocked ?? dualBoard.directionIntegrity.blocked} blocked
              </span>
            )}
          </div>
          <span className="text-[8px] text-slate-400">
            Har row ka signal side ↔ exchange order side certificate server se verified · invalid side = entry BLOCKED
          </span>
        </div>
      )}

      {/* ================= LUXALGO QUANT & MCP LAB STRIP ================= */}
      {dualBoard?.luxalgo?.active && (
        <div
          data-testid="mtf-luxalgo-strip"
          className="mt-1.5 rounded-xl border border-indigo-500/35 bg-indigo-950/25 px-3 py-1.5 flex items-center justify-between gap-2 flex-wrap text-[9px] font-mono"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-black tracking-wider text-indigo-300">📐 LUXALGO QUANT &amp; MCP LAB</span>
            <span className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-200 font-black">
              +{dualBoard.luxalgo.boostedRows} BOOSTED ({dualBoard.luxalgo.alignedRows} MTF-ALIGN)
            </span>
            {dualBoard.luxalgo.squeezeBreakouts > 0 && (
              <span className="px-1.5 py-0.5 rounded border border-fuchsia-500/40 bg-fuchsia-500/10 text-fuchsia-200 font-black">
                🚀 {dualBoard.luxalgo.squeezeBreakouts} SQUEEZE
              </span>
            )}
            {dualBoard.luxalgo.trapGuardedRows > 0 && (
              <span className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200 font-black">
                🛡 {dualBoard.luxalgo.trapGuardedRows} TRAP-GUARDED
              </span>
            )}
            {dualBoard.luxalgo.modeEdge?.winRatePct != null && dualBoard.luxalgo.modeEdge.n > 0 && (
              <span className="px-1.5 py-0.5 rounded border border-cyan-500/35 bg-cyan-500/10 text-cyan-200">
                📊 EDGE {dualBoard.luxalgo.modeEdge.winRatePct}%W (n={dualBoard.luxalgo.modeEdge.n})
              </span>
            )}
          </div>
          <span className="text-[8px] text-indigo-200/80">
            {dualBoard.luxalgo.remoteConnected
              ? `MCP Live · ${dualBoard.luxalgo.remoteToolCount} tools`
              : `In-Process Quant (${dualBoard.luxalgo.conceptsCount || 8} concepts)`}
            {' · '}TP1 Full Close {auto?.closeAtTp1 !== false ? 'ON' : 'OFF'}
          </span>
        </div>
      )}

      {/* ================= SINGLE ONE-CLICK LIVE AUTO-TRADE INTELLIGENCE BAR (User Spec #1, #2, #3, #5) ================= */}
      <div className={`mt-2 border rounded-xl px-3 py-2.5 transition-all ${isLiveAuto ? 'border-emerald-500/50 bg-gradient-to-r from-emerald-950/40 via-emerald-900/20 to-cyan-950/30 shadow-lg shadow-emerald-950/30' : 'border-slate-500/30 bg-slate-900/40'}`}>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap text-[11px] font-black tracking-wide">
              <span className={liveEntriesPaused ? 'text-amber-300' : isLiveAuto ? 'text-emerald-300' : 'text-slate-200'}>
                {liveEntriesPaused
                  ? '⏸ AUTO-TRADE INTELLIGENCE — LIVE ENTRIES PAUSED (SL MANAGEMENT ON)'
                  : isLiveAuto ? '🟢 AUTO-TRADE INTELLIGENCE — LIVE ON (24×7 REALTIME)' : paperArmed ? '🧪 AUTO-TRADE INTELLIGENCE — PAPER ON (LIVE OFF)' : '⚡ AUTO-TRADE SUPER INTELLIGENCE (ONE-CLICK LIVE)'}
              </span>
              <span className="px-2 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-500/40 text-[9px] font-mono text-cyan-200">
                💰 {walletDeployPct}% CoinDCX Wallet: ₹{deployed95WalletINR.toLocaleString('en-IN')} × {activeLeverage}x = ₹{buyingPower95INR.toLocaleString('en-IN')} Buying Power
              </span>
              <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-[9px] font-mono text-emerald-200">
                🔒 Full CoinDCX Active Position Control · Sirf Active Traded Positions · TP1/TP2 + SL Trail + Reversal Profit-Book
              </span>
              {auto?.superAgent?.running && (
                <span
                  data-testid="mtf-super-agent-badge"
                  className={`px-2 py-0.5 rounded-md border text-[9px] font-mono ${
                    superAgentTrades.length > 0
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                      : 'bg-slate-500/10 border-slate-500/30 text-slate-300'
                  }`}
                  title={superAgentTitle}
                >
                  🤖 AI SUPER AGENT · {superAgentTrades.length > 0
                    ? `${superAgentTrades.length} × ${superAgentStates.join(' / ')}`
                    : 'READY · WS TICK 0ms'}
                </span>
              )}
              {preTp1Mode !== 'off' && (
                <span
                  data-testid="mtf-pre-tp1-trail-badge"
                  className={`px-2 py-0.5 rounded-md border text-[9px] font-mono ${
                    preTp1Mode === 'enforce'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                      : 'bg-amber-500/10 border-amber-500/35 text-amber-200'
                  }`}
                  title={preTp1Title}
                >
                  🛡️ PRE-TP1 NO-LOSS TRAIL · {preTp1Mode.toUpperCase()}
                  {/* v21.45.1: enforce me armed count hamesha honest dikhta hai
                      (0 ARMED = trail live hai par abhi kisi trade pe arm nahi
                      hua) — shadow me 0 par count chhupata rakho, wahi shadow
                      telemetry hai. */}
                  {(preTp1Mode === 'enforce' || preTp1Armed > 0)
                    ? ` · ${preTp1Armed} ARMED` : ''}
                </span>
              )}
            </div>
            <div className="mt-1 text-[9px] font-mono text-slate-400">
              {statusLine}
            </div>
            {auto?.directionIntegrity && (
              <div
                data-testid="mtf-auto-direction-integrity"
                className={`mt-1 inline-flex items-center gap-2 flex-wrap text-[9px] font-mono px-1.5 py-0.5 rounded border ${
                  auto.directionIntegrity.ok
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                    : 'border-red-500/45 bg-red-500/10 text-red-200'
                }`}
                title={auto.directionIntegrity.issues.map(i => `${i.symbol || '?'}: ${i.verdict} ${i.reasons[0] || ''}`).join(' · ') || 'Auto book + deep monitor direction certificate clean'}
              >
                <span className="font-black">🧭 AUTO BOOK + DEEP MONITOR</span>
                <span>{auto.directionIntegrity.label}</span>
                {(auto.directionBlockedCount ?? auto.directionIntegrity.blocked) > 0 && (
                  <span className="font-black text-red-200">⛔ {auto.directionBlockedCount ?? auto.directionIntegrity.blocked} blocked</span>
                )}
              </div>
            )}
            {(liveWarnWhy || (!isLiveAuto && armBlockWhy)) && (
              <div className="mt-1 text-[9px] font-bold text-amber-300" data-testid="mtf-live-warning">
                ⚠ {liveWarnWhy || armBlockWhy}
              </div>
            )}
            {paperArmed && (
              <div className="mt-1 text-[9px] font-bold text-cyan-300" data-testid="mtf-paper-mode-warning">
                🧪 PAPER MODE ARMED — engine sirf paper trades karega, real CoinDCX orders OFF hain. Real auto-trade ke liye ⚡ LIVE dabao (wallet + CoinDCX keys ready).
              </div>
            )}
            {auto?.riskCaps && (
              <div
                data-testid="mtf-phase0-strip"
                className="mt-1.5 flex items-center gap-2 flex-wrap text-[9px] font-mono text-slate-300"
              >
                <span className="px-1.5 py-0.5 rounded border border-violet-500/40 bg-violet-500/10 text-violet-200 font-black">
                  🛡 LIVE RISK · {auto.riskCaps.activeRiskPct || '—'}% risk/trade (hard {auto.riskCaps.maxRiskPerTradePct}%) · {auto.riskCaps.effectiveWalletDeployPct}% deploy · {auto.riskCaps.effectiveLeverage}x wallet-tier · daily loss stop {auto.riskCaps.dailyLossPct || '—'}% · max {auto.maxOpenPositions ?? '-'} open / {(auto.quotaUnlimited || Number(auto.maxTradesPerDay) === 0) ? 'unlimited' : `${auto.maxTradesPerDay}/day`}
                </span>
                {auto.phase0 && (
                  <span className={`px-1.5 py-0.5 rounded border font-black ${auto.phase0.verdict === 'OK' ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200' : 'border-amber-500/40 bg-amber-500/10 text-amber-200'}`}>
                    AUDIT {auto.phase0.verdict} · open {auto.phase0.unresolved.operationalOpen} · excess stop {auto.phase0.stopIntegrity.excessStopR}R · dup {auto.phase0.duplicates.groups} · manual {auto.phase0.manualExits.total} · qty mismatch {auto.phase0.reconciliation.qtyMismatches}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* USER SPEC #5 + PAPER TESTING: "LIVE" Button + "🧪 PAPER TEST" Button for Direction Follow-Through Verification */}
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <button
              type="button"
              data-testid="mtf-paper-test-auto-btn"
              disabled={busy}
              onClick={() => void onAutoPaperExecute()}
              className={`px-3 py-2 rounded-xl text-xs font-black tracking-wider border transition-all flex items-center gap-1.5 shadow-md ${
                armed && auto?.executionMode === 'paper'
                  ? 'border-cyan-400 bg-cyan-500/25 text-cyan-100 hover:bg-cyan-500/35 shadow-cyan-500/20'
                  : 'border-cyan-500/50 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25'
              } disabled:opacity-50`}
              title="Paper Auto-Test Mode: Auto-Trade Intelligence ko Paper Mode me test karo — check karo ki jo LONG/SHORT signal mila hai vo pakka direction follow kar raha hai + 3s Ultra-Fast Auto SL Trail kaam kar raha hai">
              🧪 {armed && auto?.executionMode === 'paper' ? 'PAPER AUTO ON' : 'PAPER TEST'}
            </button>
            {/* v21.37.0 [ENTRY SNIPER]: tick-triggered entry toggle */}
            <button
              type="button"
              data-testid="mtf-sniper-btn"
              disabled={busy}
              onClick={() => void onToggleSniper(!sniper?.running)}
              className={`px-3 py-2 rounded-xl text-xs font-black tracking-wider border transition-all flex items-center gap-1.5 shadow-md ${
                sniper?.running
                  ? 'border-fuchsia-400 bg-fuchsia-500/25 text-fuchsia-100 hover:bg-fuchsia-500/35 shadow-fuchsia-500/20'
                  : 'border-fuchsia-500/50 bg-fuchsia-500/15 text-fuchsia-200 hover:bg-fuchsia-500/25'
              } disabled:opacity-50`}
              title={sniper?.running
                ? 'Sniper entry ON — live tick par entry-zone hit hone par turant trade fire hoga (sub-second)'
                : 'Sniper entry OFF — entry 60s mtf-auto tick cycle se hi hoga'}>
              🎯 {sniper?.running ? 'SNIPER ON' : 'SNIPER OFF'}
              {sniper?.pending ? <span className="ml-1 text-[9px] opacity-80">({sniper.pending} pending)</span> : null}
            </button>
            {/* v21.47.3 [MANUAL EXIT LEVERS] — 3 ON/OFF toggles so the operator
                can take manual decisions on the loss-side exits in LIVE: SL-trail
                (no-loss pre-TP1 guard), ADVERSE-PROTECTIVE loss cut, and UC-FLIP
                minimal-loss exit. Each flips its config key; OFF lets the trade
                ride to its SL instead of the guarded early-exit. */}
            <button
              type="button"
              data-testid="mtf-sltrail-toggle"
              disabled={busy}
              onClick={() => void toggleGuard('preTp1Trail', preTp1Mode === 'enforce' ? 'off' : 'enforce')}
              className={`px-3 py-2 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md ${
                preTp1Mode === 'enforce'
                  ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="SL-TRAIL (pre-TP1 no-loss guard) — ON: green trades lock to fee-breakeven. OFF: trade rides to its initial SL.">
              {preTp1Mode === 'enforce' ? '🔒 SL-TRAIL ON' : '🔓 SL-TRAIL OFF'}
            </button>
            <button
              type="button"
              data-testid="mtf-apx-toggle"
              disabled={busy}
              onClick={() => void toggleGuard('adverseProtectiveExit', String(auto?.adverseProtectiveExit || 'shadow') === 'enforce' ? 'shadow' : 'enforce')}
              className={`px-3 py-2 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md ${
                String(auto?.adverseProtectiveExit || 'shadow') === 'enforce'
                  ? 'border-rose-400 bg-rose-500/25 text-rose-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="ADVERSE-PROTECTIVE LOSS EXIT — ON (enforce): red+reversing trade cuts at a bounded loss. OFF (shadow): observes only, rides to SL.">
              {String(auto?.adverseProtectiveExit || 'shadow') === 'enforce' ? '🛡 APX ON' : '⚪ APX OFF'}
            </button>
            <button
              type="button"
              data-testid="mtf-ucflip-toggle"
              disabled={busy}
              onClick={() => void toggleUcFlip(!(auto?.ucFlipReverse !== false))}
              className={`px-3 py-2 rounded-xl text-[11px] font-black tracking-wider border transition-all flex items-center gap-1 shadow-md ${
                auto?.ucFlipReverse !== false
                  ? 'border-violet-400 bg-violet-500/25 text-violet-100'
                  : 'border-slate-500/50 bg-slate-700/40 text-slate-300'
              } disabled:opacity-50`}
              title="UC-FLIP MINIMAL-LOSS EXIT — ON: a confirmed flip closes at minimal loss + reverses. OFF: no flip-reverse (close-only).">
              {auto?.ucFlipReverse !== false ? '🔁 UC-FLIP ON' : '⚪ UC-FLIP OFF'}
            </button>
            {armed && (
              <button
                type="button"
                data-testid="mtf-live-pause-btn"
                disabled={busy}
                onClick={() => void onToggleLivePause()}
                className={`px-3 py-2 rounded-xl text-xs font-black tracking-wider border transition-all flex items-center gap-1.5 shadow-md ${
                  liveEntriesPaused
                    ? 'border-amber-400 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                    : 'border-slate-400/60 bg-slate-700/40 text-slate-200 hover:bg-slate-700/60'
                } disabled:opacity-50`}
                title={liveEntriesPaused
                  ? 'Resume LIVE entries (100% wallet + wallet-tier leverage active). Existing position management is unaffected.'
                  : 'Pause NEW live entries only. Existing positions continue deep monitor + SL sync.'}
              >
                {liveEntriesPaused ? '▶ RESUME ENTRIES' : '⏸ PAUSE ENTRIES'}
              </button>
            )}
            <button
              type="button"
              data-testid="mtf-single-live-auto-btn"
              disabled={busy || (!armed && auto != null && autoFresh && !canArmLive)}
              onClick={() => {
                if (isLiveAuto) {
                  void onToggle(false);
                } else {
                  void onAutoLiveExecute();
                }
              }}
              className={`px-4 py-2 rounded-xl text-xs font-black tracking-wider border transition-all flex items-center gap-2 shadow-md ${
                isLiveAuto
                  ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100 hover:bg-emerald-500/35 shadow-emerald-500/20'
                  : 'border-amber-400/80 bg-gradient-to-r from-amber-500/30 to-rose-500/30 text-amber-100 hover:from-amber-500/45 hover:to-rose-500/45 shadow-amber-500/15'
              } disabled:opacity-50`}
              title={isLiveAuto
                ? `LIVE auto-trade armed${liveEntriesPaused ? ' — entries PAUSED (existing positions still managed)' : ''} — engine-verified STRONG signal par ${walletDeployPct}% wallet + ${activeLeverage}x leverage order, TP1/TP2 Deep Monitor + Trailing SL active${liveStatusStale ? ' · ⚠ status poll stale hai, engine last known ON' : ''}${deskReadiness && deskReadiness.ready === false ? ` · ⚠ ${deskReadiness.why || 'desk not ready'}` : ''}`
                : armBlockWhy
                  ? `LIVE arm blocked: ${armBlockWhy}`
                  : liveBlockWhy
                    ? `LIVE blocked: ${liveBlockWhy}`
                    : `Click karne par Auto Trade Intelligence ON hoga — CoinDCX Wallet fetch karke ${walletDeployPct}% wallet + ${activeLeverage}x wallet-tier leverage ke saath trade lagega, Active Positions ko Full Control pe lega aur TP1/TP2 tak Deep Monitor + Trailing SL + Reversal Profit Book chalega`}>
              <Power size={13} className={isLiveAuto ? 'text-emerald-300 animate-pulse' : 'text-amber-300'} />
              {busy
                ? '⏳ ACTIVATING LIVE AI…'
                : liveEntriesPaused
                  ? '⏸ ENTRIES PAUSED'
                  : isLiveAuto
                    ? `🟢 LIVE ON (${activeLeverage}x · ${walletDeployPct}% WALLET)`
                    : `⚡ LIVE`}
            </button>
          </div>
        </div>

        {/* ================= COINDCX VIRTUAL PAPER WALLET + DEPLOY % + UNIVERSE + SUPERINTELLIGENCE SIZING BAR ================= */}
        {market !== 'INDIA' && (
          <div data-testid="mtf-coindcx-wallet-universe-bar" className="mt-2.5 pt-2.5 border-t border-cyan-500/20 grid grid-cols-1 lg:grid-cols-12 gap-2.5 items-center text-[10px] font-mono">
            {/* 1. Virtual Paper Wallet INR & Deploy % Slider */}
            <div className="lg:col-span-5 rounded-xl border border-cyan-500/30 bg-black/35 px-2.5 py-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-black text-cyan-300">💼 VIRTUAL PAPER WALLET</span>
                <span className="text-[9px] text-slate-300">
                  Avail <b className="text-emerald-300">₹{Math.round(virtualPaperAvailINR).toLocaleString('en-IN')}</b>
                  {(auto?.paperWallet?.lockedMarginINR ?? 0) > 0 && (
                    <span className="text-amber-300"> · Locked ₹{Math.round(auto!.paperWallet!.lockedMarginINR).toLocaleString('en-IN')}</span>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-slate-400">₹</span>
                <input
                  type="number"
                  min={500}
                  max={100000000}
                  step={500}
                  aria-label="Virtual Paper Wallet INR"
                  value={paperWalletInput}
                  onChange={e => {
                    walletEditorDirtyRef.current = true;
                    setPaperWalletInput(Math.max(500, Number(e.target.value) || 500));
                  }}
                  className="w-24 bg-slate-900/80 border border-cyan-500/35 rounded px-1.5 py-0.5 text-[11px] font-bold text-white"
                />
                {[2000, 5000, 10000, 25000, 50000].map(preset => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      walletEditorDirtyRef.current = true;
                      setPaperWalletInput(preset);
                    }}
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                      paperWalletInput === preset
                        ? 'border-cyan-400 bg-cyan-500/20 text-cyan-100'
                        : 'border-slate-600/40 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {preset >= 1000 ? `${preset / 1000}k` : preset}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[9px] text-slate-400 shrink-0">Use %</span>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  aria-label="Wallet Deploy Percent"
                  value={deployPctInput}
                  onChange={e => {
                    walletEditorDirtyRef.current = true;
                    setDeployPctInput(Math.max(5, Math.min(100, Number(e.target.value) || 100)));
                  }}
                  className="flex-1 accent-cyan-400"
                />
                <input
                  type="number"
                  min={5}
                  max={100}
                  value={deployPctInput}
                  onChange={e => {
                    walletEditorDirtyRef.current = true;
                    setDeployPctInput(Math.max(5, Math.min(100, Number(e.target.value) || 5)));
                  }}
                  className="w-12 bg-slate-900/80 border border-cyan-500/35 rounded px-1 py-0.5 text-[10px] font-bold text-cyan-200 text-center"
                />
                <span className="text-slate-400">%</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveWalletAndUniverseConfig()}
                  className="px-2 py-0.5 rounded bg-cyan-500/25 hover:bg-cyan-500/35 text-cyan-100 border border-cyan-400/50 font-black cursor-pointer"
                >
                  Apply
                </button>
              </div>
            </div>

            {/* 2. Universe Selection Button: Core 4 ONLY vs All Top Crypto + Core 4 */}
            <div className="lg:col-span-4 rounded-xl border border-violet-500/30 bg-black/35 px-2.5 py-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-black text-violet-300">🪙 AUTO TRADE UNIVERSE (LIVE &amp; PAPER)</span>
                <span className="text-[8px] text-slate-400">{universeMode === 'CORE_4' ? '4 Assets' : 'All Top + Core 4'}</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-testid="mtf-universe-core4-btn"
                  disabled={busy}
                  onClick={() => {
                    setUniverseMode('CORE_4');
                    void saveWalletAndUniverseConfig({ universe: 'CORE_4' });
                  }}
                  className={`px-2 py-1 rounded-lg text-[9px] font-black border text-center cursor-pointer transition-all ${
                    universeMode === 'CORE_4'
                      ? 'border-amber-400 bg-amber-500/25 text-amber-100 shadow shadow-amber-500/15'
                      : 'border-slate-600/40 bg-slate-900/50 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  🪙 ONLY BTC·ETH·XAU·XAG
                </button>
                <button
                  type="button"
                  data-testid="mtf-universe-all-btn"
                  disabled={busy}
                  onClick={() => {
                    setUniverseMode('ALL_CRYPTO');
                    void saveWalletAndUniverseConfig({ universe: 'ALL_CRYPTO' });
                  }}
                  className={`px-2 py-1 rounded-lg text-[9px] font-black border text-center cursor-pointer transition-all ${
                    universeMode === 'ALL_CRYPTO'
                      ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100 shadow shadow-emerald-500/15'
                      : 'border-slate-600/40 bg-slate-900/50 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  🌐 ALL CRYPTO + CORE 4
                </button>
              </div>
              <div className="text-[8px] text-slate-400 truncate">
                {universeMode === 'CORE_4'
                  ? 'Strict lock: sirf BTC, ETH, XAU aur XAG ke verified signals pe Live & Paper trades'
                  : 'BTC, ETH, XAU, XAG + CoinDCX Top Universe coins sab par Live & Paper trades'}
              </div>
            </div>

            {/* 3. Dedicated Superintelligence Allocation / Risk / Reward / Leverage Agent */}
            <div className="lg:col-span-3 rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-2.5 py-2 space-y-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-black text-emerald-300">🧠 AI SIZING AGENT</span>
                <button
                  type="button"
                  data-testid="mtf-super-sizing-toggle"
                  disabled={busy}
                  onClick={() => {
                    const next = !superSizingOn;
                    setSuperSizingOn(next);
                    void saveWalletAndUniverseConfig({ aiSizing: next });
                  }}
                  className={`px-2 py-0.5 rounded text-[9px] font-black border cursor-pointer ${
                    superSizingOn
                      ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100'
                      : 'border-slate-600/50 bg-slate-800/60 text-slate-400'
                  }`}
                >
                  {superSizingOn ? 'ACTIVE ON' : 'OFF (MANUAL)'}
                </button>
              </div>
              <div className="text-[8px] text-slate-300 leading-snug">
                {auto?.lastSuperSizing?.summary
                  ? `Last (${auto.lastSuperSizing.symbol}): ${auto.lastSuperSizing.summary}`
                  : `Auto Alloc ≤${deployPctInput}% · Risk 0.4–2% · Liq-Safe Lev · Adaptive T1/T2 R:R`}
              </div>
            </div>
          </div>
        )}

        {/* ================= v21.55.0 DAILY PROFIT-BOOK + TODAY LOSS CAP (PAPER + LIVE alag) ================= */}
        <div data-testid="mtf-daily-caps-bar" className="mt-2.5 pt-2.5 border-t border-amber-500/20 grid grid-cols-1 lg:grid-cols-2 gap-2.5 text-[10px] font-mono">
          {([
            {
              key: 'paper' as const,
              title: '🧪 PAPER DAILY CAPS · Virtual Wallet',
              profit: paperProfitBookInput, setProfit: setPaperProfitBookInput,
              loss: paperLossCapInput, setLoss: setPaperLossCapInput,
              cap: auto?.dailyCapsPaper ?? auto?.dailyCaps?.paper ?? null,
              accent: 'cyan',
            },
            {
              key: 'live' as const,
              title: '⚡ LIVE DAILY CAPS · CoinDCX Wallet',
              profit: liveProfitBookInput, setProfit: setLiveProfitBookInput,
              loss: liveLossCapInput, setLoss: setLiveLossCapInput,
              cap: auto?.dailyCapsLive ?? auto?.dailyCaps?.live ?? null,
              accent: 'amber',
            },
          ] as const).map((lane) => {
            const stopped = lane.cap?.stopped === true;
            const inr = (v: number) => `₹${Math.round(v).toLocaleString('en-IN')}`;
            return (
              <div key={lane.key} data-testid={`mtf-daily-caps-${lane.key}`} className={`rounded-xl border px-2.5 py-2 space-y-1.5 ${stopped ? 'border-rose-500/50 bg-rose-500/10' : lane.accent === 'cyan' ? 'border-cyan-500/30 bg-black/35' : 'border-amber-500/30 bg-black/35'}`}>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`font-black ${lane.accent === 'cyan' ? 'text-cyan-300' : 'text-amber-300'}`}>{lane.title}</span>
                  {lane.cap ? (
                    <span className={`text-[9px] font-bold ${lane.cap.realizedINR >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                      Today: {inr(lane.cap.realizedINR)}
                      {lane.cap.profitTargetINR != null && ` / target ${inr(lane.cap.profitTargetINR)}`}
                      {lane.cap.fixedLossCapINR != null && ` · loss ≤ ${inr(lane.cap.fixedLossCapINR)}`}
                      {lane.cap.pctLossCapINR != null && ` · %cap ${inr(lane.cap.pctLossCapINR)}`}
                    </span>
                  ) : (
                    <span className="text-[9px] text-slate-400">no caps set (0 = OFF)</span>
                  )}
                  {stopped && <span className="ml-auto px-1.5 py-0.5 rounded bg-rose-500/25 border border-rose-400/60 text-[9px] font-black text-rose-100">🛑 STOPPED — {lane.cap?.reason}</span>}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-slate-400">Profit-book ₹</span>
                  <input type="number" min={0} step={100} aria-label={`${lane.key} daily profit book INR`}
                    value={lane.profit} onChange={e => lane.setProfit(Math.max(0, Number(e.target.value) || 0))}
                    className="w-24 bg-slate-900/80 border border-slate-500/40 rounded px-1.5 py-0.5 text-[11px] font-bold text-white" />
                  <span className="text-slate-400">Today loss cap ₹</span>
                  <input type="number" min={0} step={100} aria-label={`${lane.key} daily loss cap INR`}
                    value={lane.loss} onChange={e => lane.setLoss(Math.max(0, Number(e.target.value) || 0))}
                    className="w-24 bg-slate-900/80 border border-slate-500/40 rounded px-1.5 py-0.5 text-[11px] font-bold text-white" />
                  <button type="button" disabled={busy}
                    onClick={() => void saveDailyCapsConfig(lane.key === 'paper'
                      ? { paperProfitBook: lane.profit, paperLossCap: lane.loss }
                      : { liveProfitBook: lane.profit, liveLossCap: lane.loss })}
                    className="px-2 py-0.5 rounded bg-amber-500/25 hover:bg-amber-500/35 text-amber-100 border border-amber-400/50 font-black cursor-pointer">
                    Apply
                  </button>
                </div>
                <div className="text-[8px] text-slate-400">
                  Target ya loss cap hit hote hi nayi entries (auto + manual) band — khule trades deep-monitor me chalenge. Reset: agle desk-day (UTC midnight) par auto.
                </div>
              </div>
            );
          })}
        </div>

        {/* ================= DEDICATED ACTIVE-TRADE DEEP MONITOR PANEL (Sirf Active Traded Positions) ================= */}
        {activeTradedRows.length > 0 && (
          <div className="mt-2.5 pt-2.5 border-t border-emerald-500/30">
            <div className="flex items-center justify-between gap-2 flex-wrap mb-1.5">
              <div className="flex items-center gap-2 flex-wrap text-[10px] font-black text-emerald-300">
                <span>🔬 ACTIVE AUTO-TRADE DEEP MONITOR — REALTIME TP1 / TP2 & REVERSAL PROFIT GUARD · FULL {liveDeskLabel} POSITION CONTROL (SIRF ACTIVE TRADES)</span>
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-[9px]">
                  {activeTradedRows.length} Active Traded · {auto?.deepMonitor?.trailingActiveCount ?? 0} SL Trailed · {auto?.deepMonitor?.tp1LockedCount ?? 0} TP1 Hit
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded border text-[9px] font-mono ${
                    dmHbStale
                      ? 'bg-rose-500/20 border-rose-500/50 text-rose-200'
                      : dmHbNever
                        ? 'bg-slate-700/30 border-slate-600/40 text-slate-300'
                        : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                  }`}
                  title={dmHb?.sources?.map(s => `${s.source}: ${s.count}× · last ${s.ageMs != null ? `${Math.round(s.ageMs / 1000)}s ago` : '—'}`).join('\n') || 'No genuine monitor lane has stamped a decision yet'}
                >
                  {dmHbStale
                    ? `⚠ MONITOR STALE ${dmHbAgeS ?? '?'}s`
                    : dmHbNever
                      ? '⏳ monitor heartbeat starting…'
                      : `💓 monitor ${dmHbAgeS ?? 0}s · ${dmHb?.lastSource || 'lane'} · ${dmHb?.decisions ?? 0} decisions`}
                </span>
                {auto?.deepMonitor?.directionIntegrity && (
                  <span
                    data-testid="mtf-deep-direction-integrity"
                    className={`px-1.5 py-0.5 rounded border text-[9px] font-mono ${
                      auto.deepMonitor.directionIntegrity.ok
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                        : 'bg-red-500/20 border-red-500/50 text-red-200'
                    }`}
                    title={auto.deepMonitor.directionIntegrity.issues.map(i => `${i.symbol || '?'}: ${i.verdict} ${i.reasons[0] || ''}`).join(' · ') || 'All active trades certified'}
                  >
                    🧭 {auto.deepMonitor.directionIntegrity.valid}/{auto.deepMonitor.directionIntegrity.total} certified
                    {(auto.deepMonitor.directionBlockedCount ?? auto.deepMonitor.directionIntegrity.blocked) > 0
                      ? ` · ⛔ ${auto.deepMonitor.directionBlockedCount ?? auto.deepMonitor.directionIntegrity.blocked} blocked`
                      : ' · LONG→BUY / SHORT→SELL ✓'}
                  </span>
                )}
              </div>
              <span className="text-[9px] font-mono text-slate-400" title="SL-trail = 3s fast loop (exchange SL re-sync ~4.5s). Reversal / adverse-protective / flip exit DECISIONS run on the 30s board-recheck lane.">
                ⚡ 3s Auto SL Trail · 30s board exit-decision lane (reversal / APX / flip)
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {activeTradedRows.map((t, i) => {
                const isLong = t.side === 'LONG'; // v21.23.12: `!== 'SHORT'` unknown/undefined side ko green LONG styling de deta tha — honest strict check
                const ccySym = t.ccy === 'INR' ? '₹' : '$';
                const isPaperRow = String(t.executionMode || '').toUpperCase() === 'PAPER';
                const isIndiaRow = String(t.market || t.execMarket || '').toUpperCase() === 'INDIA';
                const liveTradeQuote = resolveMtfLivePrice(livePrices, ssePrices, market, t);
                const liveTradeLtp = liveTradeQuote?.price ?? t.ltp;
                const liveCurrentR = computeLiveTradeR(t.side, t.entry, t.initialStopLoss, liveTradeLtp, t.currentR);
                return (
                  <div key={`${t.symbol}-${i}`} className="rounded-xl bg-black/45 border border-emerald-500/35 p-2.5 text-[10px] font-mono">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-black text-white">{t.symbol}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black ${isPaperRow ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/50' : 'bg-amber-500/25 text-amber-200 border border-amber-400/50'}`}>
                          {isPaperRow ? '🧪 PAPER TEST' : isIndiaRow ? '⚡ LIVE DHAN' : '⚡ LIVE COINDCX'}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black ${isLong ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'}`}>
                          {t.side} · {t.leverage || activeLeverage}x · {t.walletDeployPct || walletDeployPct}% Wallet
                        </span>
                        {t.orderSide && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-black font-mono bg-cyan-500/15 text-cyan-200 border border-cyan-500/40"
                            title="Direction certificate: signal side → actual exchange order side">
                            🧭 {t.side} → {t.orderSide.toUpperCase()}
                          </span>
                        )}
                        {t.directionBlocked && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-red-500/30 text-red-100 border border-red-400/70"
                            title={t.directionCertificate?.reasons.join(' · ') || 'direction certificate blocked this trade — no SL trail / no profit-book action'}>
                            ⛔ DIRECTION BLOCKED{t.directionCertificate?.verdict ? ` · ${t.directionCertificate.verdict}` : ''}
                          </span>
                        )}
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                          🔒 FULL CONTROL
                        </span>
                        {t.protection && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${PROTECTION_STYLE[t.protection.state] || 'bg-slate-700/30 text-slate-300 border-slate-600/40'}`}
                            title={`${t.protection.reason}${t.protection.lastError ? ` · ${t.protection.lastError}` : ''}${t.protection.diffPct != null ? ` · diff ${t.protection.diffPct}%` : ''}`}
                          >
                            {t.protection.label}
                            {t.protection.exchangeSl != null ? ` @ ${ccySym}${fmt(t.protection.exchangeSl)}` : ''}
                          </span>
                        )}
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-cyan-500/15 text-cyan-300 border border-cyan-500/35">
                          {t.stageLabel}
                        </span>
                      </div>
                      <span className={`font-black ${liveCurrentR >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {liveCurrentR >= 0 ? '+' : ''}{liveCurrentR}R (Peak +{Math.max(Number(t.peakR) || 0, liveCurrentR)}R)
                      </span>
                    </div>
                    <div className="mt-1.5 grid grid-cols-2 sm:grid-cols-5 gap-1.5 text-[9px]">
                      <div className="bg-slate-900/70 rounded px-1.5 py-1">
                        <div className="text-slate-500">ENTRY</div>
                        <div className="font-bold text-slate-200">{ccySym}{fmt(t.entry)}</div>
                      </div>
                      <div className="bg-slate-900/70 rounded px-1.5 py-1">
                        <div className="text-slate-500 flex items-center gap-1">
                          <span>LIVE LTP</span>
                          {liveTradeQuote && <span className="text-[8px] text-emerald-400 font-black">⚡WS</span>}
                        </div>
                        <div className="font-bold text-white">{ccySym}{fmt(liveTradeLtp)}</div>
                      </div>
                      <div className="bg-slate-900/70 rounded px-1.5 py-1">
                        <div className="text-amber-400/80">AUTO-TRAIL SL</div>
                        <div className="font-bold text-amber-300">{ccySym}{fmt(t.trailedStopLoss)}</div>
                      </div>
                      <div className="bg-slate-900/70 rounded px-1.5 py-1">
                        <div className="text-emerald-400/80">TP1 {t.tp1Hit ? '✅' : ''}</div>
                        <div className="font-bold text-emerald-300">{ccySym}{fmt(t.t1)}</div>
                      </div>
                      <div className="bg-slate-900/70 rounded px-1.5 py-1">
                        <div className="text-cyan-400/80">TP2 {t.tp2Hit ? '🏆' : ''}</div>
                        <div className="font-bold text-cyan-300">{ccySym}{fmt(t.t2)}</div>
                      </div>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap text-[9px] text-emerald-300/90">
                      <span className={t.directionFollowing !== false ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
                        {t.followThroughVerdict || t.trendStatus}
                      </span>
                      <span>
                        Initial SL: {ccySym}{fmt(t.initialStopLoss)} → Auto-SL: <b className="text-amber-300">{ccySym}{fmt(t.trailedStopLoss)}</b> · Fee-BE: {ccySym}{fmt(t.feeBreakevenPrice)} {t.feeCovered ? '✅ Profit Safe' : '⏳ Guarded'}
                      </span>
                    </div>
                    {t.ladder && (
                      <div className="mt-1 flex items-center gap-1 flex-wrap text-[8px] font-mono">
                        {t.ladder.steps.map(step => (
                          <span
                            key={step.key}
                            className={`px-1 py-0.5 rounded border ${LADDER_STYLE[step.state] || LADDER_STYLE.PENDING}`}
                            title={step.stop != null ? `active stop ${ccySym}${fmt(step.stop)}` : step.price != null ? `level ${ccySym}${fmt(step.price)}` : ''}
                          >
                            {LADDER_ICON[step.state] || '·'} {step.label}
                            {step.stop != null ? ` @ ${ccySym}${fmt(step.stop)}` : ''}
                          </span>
                        ))}
                        <span className="ml-auto text-slate-500">ladder {t.ladder.progressPct}% → TP2</span>
                      </div>
                    )}
                    {t.nextAction && (
                      <div
                        className={`mt-1 text-[9px] font-mono ${
                          t.nextAction.urgency === 'critical'
                            ? 'text-rose-300 font-black'
                            : t.nextAction.urgency === 'warn'
                              ? 'text-amber-300'
                              : t.nextAction.urgency === 'ok'
                                ? 'text-emerald-300'
                                : 'text-slate-400'
                        }`}
                      >
                        NEXT ▸ {t.nextAction.label}
                        <span className="text-slate-500 font-normal"> · {t.nextAction.detail}</span>
                        {t.decisionAt != null && t.decisionAt > 0 && (
                          <span className="text-slate-600"> · ⟳ {Math.max(0, Math.round((Date.now() - t.decisionAt) / 1000))}s ago</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* ================= PHASE 3.3: 30-DAY MTF DIRECTION SCORECARD STRIP ================= */}
      {dualBoard?.directionScorecard && (
        <div data-testid="mtf-direction-scorecard" className="mt-2 rounded-xl border border-cyan-500/30 bg-slate-950/80 px-3 py-1.5 flex items-center justify-between flex-wrap gap-2 text-[9px] font-mono">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-black text-cyan-300 uppercase">📊 MTF Direction Scorecard ({dualBoard.directionScorecard.windowDays}d):</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/70 text-slate-200">
              Scans: <b>{dualBoard.directionScorecard.totalScans}</b> ({dualBoard.directionScorecard.resolvedCount} resolved · {dualBoard.directionScorecard.pendingCount} live)
            </span>
            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 font-black">
              Direction Hit: {dualBoard.directionScorecard.directionHitRate != null ? `${dualBoard.directionScorecard.directionHitRate}%` : 'calibrating…'}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 font-black">
              T1 Hit: {dualBoard.directionScorecard.t1HitPct != null ? `${dualBoard.directionScorecard.t1HitPct}%` : '—'}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/40 text-violet-200">
              Avg R: {dualBoard.directionScorecard.avgR != null ? `${dualBoard.directionScorecard.avgR >= 0 ? '+' : ''}${dualBoard.directionScorecard.avgR}R` : '—'}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-200">
              Wrong-Way: {dualBoard!.directionScorecard.wrongWayRate != null ? `${dualBoard!.directionScorecard.wrongWayRate}%` : '0%'}
            </span>
          </div>
          <span className="text-[8px] text-slate-400">
            {dualBoard!.directionScorecard.calibrated ? '✓ Ledger-Calibrated (n ≥ 20)' : '⏳ Uncalibrated (<20 resolved scans)'}
          </span>
        </div>
      )}

      {/* ================= v21.33.0 [PHASE K]: ACCURACY & HEALTH / FLAG MATRIX ================= */}
      <AccuracyFlagsPanel />

      {/* ================= v21.23.13 EARLY RADAR — leading setups BEFORE PAKKA verification ================= */}
      {dualBoard?.earlyRadar && dualBoard.earlyRadar.length > 0 && (
        <div data-testid="mtf-early-radar" className="mt-2 rounded-xl border border-amber-500/35 bg-amber-500/5 px-3 py-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[10px] font-black text-amber-300 tracking-wider">
              ⚡ EARLY RADAR — trend PAKKA confirm se PEHLE ke leading setups
            </span>
            <span className="text-[8px] text-slate-400">
              Sirf detection alert · auto/live locked · PAKKA verify hone par wahi setup main card me promote hota hai
            </span>
          </div>
          <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-3 gap-1.5">
            {dualBoard!.earlyRadar.map(e => {
              const isLong = e.side === 'LONG';
              const eIsUsd = e.quoteCcy === 'USDT' || e.quoteCcy === 'USD';
              const eCcy = eIsUsd ? '$' : '₹';
              const eLive = resolveMtfLivePrice(livePrices, ssePrices, market, e);
              return (
                <div key={`early-${e.symbol}`} data-testid={`mtf-early-${e.symbol}`}
                  className="rounded-lg border border-amber-500/25 bg-black/30 px-2 py-1.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-black text-slate-100">{e.symbol}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-black border ${isLong ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50' : 'bg-rose-500/20 text-rose-200 border-rose-400/50'}`}>
                      {e.side}
                    </span>
                    <span className="px-1 py-0.5 rounded text-[8px] font-black bg-amber-500/20 text-amber-200 border border-amber-400/40">
                      {e.earlyIgnition ? '⚡ EARLY IGNITION' : '⚡ TRIGGER FIRED'}
                    </span>
                    <span className="ml-auto text-[9px] font-mono text-slate-400">{e.superScore ?? '—'} {e.tier ?? ''}</span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 flex-wrap text-[9px] font-mono">
                    {eLive != null && <span className="text-white font-bold">LTP {eCcy}{fmt(eLive.price)} <span className="text-emerald-400">⚡</span></span>}
                    {e.entry != null && <span className="text-slate-300">E {eCcy}{fmt(e.entry)}</span>}
                    {e.triggerLevel != null && <span className="text-cyan-300">trigger {eCcy}{fmt(e.triggerLevel)}</span>}
                    {e.t1 != null && <span className="text-emerald-300">T1 {eCcy}{fmt(e.t1)}</span>}
                    {e.tfFit && <span className={e.tfFit === 'GOOD' || e.tfFit === 'OK' ? 'text-emerald-300' : 'text-amber-300'}>{e.tfFit}</span>}
                  </div>
                  <div className="mt-0.5 text-[8px] text-slate-500 truncate" title={e.reason || ''}>{e.reason || 'Leading setup'}</div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ================= REAL-TIME CRYPTO TREND FOLLOW PULSE (BULLISH / BEARISH REGIME) ================= */}
      {market !== 'INDIA' && market !== 'GLOBALFUTURES' && deskFilter !== 'EQUITY_SIM' && dualBoard?.cryptoPulse && dualBoard.cryptoPulse.totalScanned > 0 && (
        <div data-testid="mtf-crypto-pulse" className="mt-2 rounded-xl border border-cyan-500/30 bg-slate-950/70 p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] font-black tracking-wider text-cyan-300 uppercase">
                📈 REALTIME CRYPTO TREND FOLLOW PULSE
              </span>
              <span className="px-1.5 py-0.5 rounded text-[8px] font-mono border border-cyan-500/30 bg-cyan-500/10 text-cyan-200">
                CRYPTO &amp; XAU/XAG ONLY
              </span>
               <span className={`px-2 py-0.5 rounded text-[9px] font-mono font-black border ${
                 dualBoard!.cryptoPulse.majorChop
                   ? 'bg-amber-500/20 text-amber-200 border-amber-400/50'
                   : dualBoard!.cryptoPulse.bullCount > dualBoard!.cryptoPulse.bearCount
                     ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/50'
                     : dualBoard!.cryptoPulse.bearCount > dualBoard!.cryptoPulse.bullCount
                       ? 'bg-rose-500/20 text-rose-200 border-rose-400/50'
                      : 'bg-slate-700/40 text-slate-300 border-slate-500/40'
              }`}>
                {dualBoard!.cryptoPulse.marketVerdict}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[10px] font-mono">
              <span className="text-emerald-300 font-bold">BULL {dualBoard!.cryptoPulse.marketBullishPct}% ({dualBoard!.cryptoPulse.bullCount})</span>
              <span className="text-slate-500">·</span>
              <span className="text-rose-300 font-bold">BEAR {dualBoard!.cryptoPulse.marketBearishPct}% ({dualBoard!.cryptoPulse.bearCount})</span>
              <span className="text-slate-500">·</span>
              <span className="text-amber-300">CHOP {dualBoard!.cryptoPulse.chopCount}/{dualBoard!.cryptoPulse.totalScanned}</span>
            </div>
          </div>
          {dualBoard!.cryptoPulse.majorChop && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[10px] font-mono text-amber-200">
              ⚠ BTC &amp; ETH abhi SIDEWAYS / CHOP regime me hain — low ADX / low Efficiency Ratio ki wajah se choppy setups blocked/capped (≤74) hain. Clear SuperTrend breakout ka wait karein.
            </div>
          )}
          {dualBoard!.cryptoPulse.anchors.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
              {dualBoard!.cryptoPulse.anchors.map(a => {
                const liveAnchorQuote = resolveMtfLivePrice(livePrices, ssePrices, market, a);
                const liveAnchorPx = liveAnchorQuote?.price ?? a.ltp;
                const liveVsSt = liveAnchorPx != null && a.stTrigLine != null
                  ? (liveAnchorPx >= a.stTrigLine ? 'BULL' : 'BEAR')
                  : null;
                const aCls = a.conflict
                  ? 'border-red-500/50 bg-red-500/[0.06]'
                  : a.isChop
                    ? 'border-amber-500/40 bg-amber-500/[0.05]'
                    : (a.dir ?? 0) > 0
                      ? 'border-emerald-500/40 bg-emerald-500/[0.06]'
                      : (a.dir ?? 0) < 0
                        ? 'border-rose-500/40 bg-rose-500/[0.06]'
                        : 'border-slate-700/60 bg-black/40';
                return (
                  <div key={`pulse-${a.symbol}`} className={`rounded-xl border px-2.5 py-2 space-y-1 ${aCls}`}>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[11px] font-black text-white">{a.symbol}</span>
                      <span className="text-[10px] font-mono font-bold text-slate-200">
                        {liveAnchorPx != null ? `$${fmt(liveAnchorPx)}` : '—'}
                        {liveAnchorQuote && <span className="ml-0.5 text-[8px] text-emerald-400">⚡</span>}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1 text-[9px] font-mono font-black">
                      <span className={a.conflict ? 'text-red-300' : a.isChop ? 'text-amber-300' : (a.dir ?? 0) > 0 ? 'text-emerald-300' : (a.dir ?? 0) < 0 ? 'text-rose-300' : 'text-slate-400'}>
                        {a.conflict ? '⛔ ' : (a.dir ?? 0) > 0 ? '▲ ' : (a.dir ?? 0) < 0 ? '▼ ' : '◆ '}{a.verdict}
                      </span>
                      {a.isSqueezeBreakout && <span className="text-fuchsia-300">💥SQZ</span>}
                    </div>
                    <div className="flex h-1.5 rounded-full overflow-hidden bg-slate-800 border border-white/10">
                      <div className="bg-emerald-500/85" style={{ width: `${a.bullishPct}%` }} />
                      <div className="bg-slate-600/30 flex-1" />
                      <div className="bg-rose-500/85" style={{ width: `${a.bearishPct}%` }} />
                    </div>
                    <div className="flex items-center justify-between text-[8px] font-mono text-slate-400">
                      <span className="text-emerald-300">{a.bullishPct}%B</span>
                      <span>
                        {a.conflict
                          ? `Board ${a.boardSide || '—'}≠TF`
                          : a.isChop
                            ? `CHOP${liveVsSt ? ` · Px${liveVsSt === 'BULL' ? '>' : '<'}ST` : ''}`
                            : `${a.side || ((a.dir ?? 0) > 0 ? 'LONG' : 'SHORT')} SYNC${a.adx != null ? ` · ADX ${fmt(a.adx, 0)}` : ''}`}
                      </span>
                      <span className="text-rose-300">{a.bearishPct}%S</span>
                    </div>
                    {a.entryBadge && (
                      <div className={`text-[8px] font-mono font-black truncate pt-0.5 ${
                        a.conflict
                          ? 'text-red-300'
                          : a.allowAutoEntry
                            ? 'text-emerald-300'
                            : a.entryAction === 'LATE_EXHAUSTED'
                              ? 'text-rose-300'
                              : 'text-amber-300'
                      }`}>
                        {a.entryBadge}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className="rounded-lg border border-slate-700/60 bg-black/40 px-2.5 py-1.5 text-[9px] font-mono text-slate-300 flex items-center justify-between gap-2 flex-wrap">
            <span>
              🎯 <b className="text-cyan-300">KAB ENTRY LENA HAI (AUTO LIVE + PAPER):</b>{' '}
              <span className="text-emerald-300">⚡ ENTER NOW / DIP RECLAIM</span> par hi entry (Fresh ST flip Bar #1–5 ya EMA9/21/VWAP retest).
            </span>
            <span className="text-rose-300">
              🛑 <b>LATE EXHAUSTED / WAIT PULLBACK (&gt;1.35×ATR) / CHOP / CONFLICT</b> par Auto Live &amp; Paper BLOCKED (reversal loss guard).
            </span>
          </div>
        </div>
      )}

      {/* ================= CARD GRID (Signal-Board parity + Gold/Silver XAU/XAG + Equity Sim) ================= */}
      {boardBusy && !displayedRows.length && <div className="text-[10px] text-slate-400 animate-pulse py-3">Dual-TF board compute ho raha hai…</div>}
      {!boardBusy && !displayedRows.length && (
        <div className="quantum-panel rounded-2xl p-6 text-center mt-2">
          <div className="text-2xl mb-1">😌</div>
          <div className="text-[11px] font-bold text-amber-400">Board par abhi koi WATCH+ trade-ready directional setup nahi</div>
          <div className="text-[10px] text-slate-500 mt-1">
            {scanRows.length > 0
              ? `${scanRows.length} coins scan hue — neeche FULL MARKET SCAN me sabki honest state hai. NEUTRAL/WAIT rows non-tradeable hain (fake signal nahi).`
              : 'Sirf WATCH+ LONG/SHORT rows dikhte hain — NEUTRAL, counter-HTF aur data-down rows honest khaali rehte hain (fake signal nahi).'}
          </div>
        </div>
      )}
      {displayedRows.length > 0 && (
        <div className="mt-2 grid grid-cols-1 lg:grid-cols-2 gap-2.5">
          {displayedRows.map((r: MtfDualRow) => {
            const long = r.side === 'LONG';
            const sideCls = long ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
              : r.side === 'SHORT' ? 'bg-red-500/15 text-red-300 border border-red-500/40'
                : 'bg-slate-500/15 text-slate-400 border border-slate-500/40';
            const p = r.plan || null;
            const wp = r.signals?.board?.winProb || null;
            // v21.25.0 DIRECTION CERTIFICATE — explicit signal → order side.
            const dirCert = r.directionCertificate || null;
            const dirBlocked = Boolean(dirCert && dirCert.ok !== true);
            const orderSide = dirCert?.orderSide ?? r.orderSide ?? null;
            const dirVerdict = dirCert?.verdict ?? r.directionVerdict ?? null;
            const scorePct = Math.max(2, Math.min(100, Number(r.superScore) || 0));
            // v21.26.3 SINGLE AI SCORE: the headline is the MAIN ensemble's
            // aiScore/tier — the exact pair the DEEP ENSEMBLE modal shows.
            // The MTF fusion score is rendered separately (never as "AI score").
            const mainAi = r.signals?.board || null;
            const mainAiScore = mainAi?.aiScore != null && Number.isFinite(Number(mainAi.aiScore)) ? Number(mainAi.aiScore) : null;
            const mainAiTier = mainAi?.aiTier || null;
            const mainAiPct = Math.max(2, Math.min(100, mainAiScore ?? 0));
            // ✅ only when BOTH engines agree the row is tradeable: MTF gates
            // cleared AND the main ensemble signal is genuinely available.
            // STRONG rows carry `blockers` (not autoBlockers) and no
            // ensembleSignalAvailable field — treat them as auto-ready
            // when the strong gates passed (no blockers + trigger fired).
            const isStrongRow = 'strongEligible' in r;
            const strongReady = isStrongRow
              && (r as unknown as { strongEligible?: boolean }).strongEligible === true
              && Array.isArray((r as unknown as { blockers?: unknown[] }).blockers)
              && ((r as unknown as { blockers?: unknown[] }).blockers as unknown[]).length === 0
              && (r.side === 'LONG' || r.side === 'SHORT')
              && r.triggerFired === true;
            const isAutoReady = strongReady || (r.autoEligible === true
              && r.ensembleSignalAvailable === true
              && (r.side === 'LONG' || r.side === 'SHORT')
              && r.triggerFired === true);
            const autoBlockedLabel = isStrongRow
              ? (((r as unknown as { blockers?: string[] }).blockers || [])[0] || 'blocked')
              : r.ensembleSignalAvailable === false
                ? 'AI ENSEMBLE NOT READY'
                : (r.autoBlockers?.[0] || 'blocked');
            const key = `${r.symbol}-${r.mode}`;
            const open = !!expanded[key];
            const canPaper = r.ok && !dirBlocked && (r.side === 'LONG' || r.side === 'SHORT') && p?.entry && p?.stopLoss && p?.t1
              && !r.counterHtf && !r.counterTrend && r.ensembleSignalAvailable !== false
              && r.directionVerified === true && r.triggerFired === true && r.autoEligible === true
              && Number(r.superScore ?? 0) >= 65;
            const isRowUsd = r.quoteCcy === 'USDT' || r.quoteCcy === 'USD';
            const rowCcyPrefix = isRowUsd ? '$' : '₹';
            const assetTag = r.assetClass === 'METALS' || r.symbol === 'XAU' || r.symbol === 'XAG'
              ? { label: r.symbol === 'XAU' ? '🪙 GOLD PERP (XAU/USDT)' : '🥈 SILVER PERP (XAG/USDT)', cls: 'bg-amber-500/20 text-amber-200 border-amber-400/50' }
              : r.assetClass === 'EQUITY_SIM' || r.market === 'GLOBALFUTURES'
                ? { label: '🌎 EQUITY SIM (US)', cls: 'bg-sky-500/20 text-sky-200 border-sky-400/50' }
                : r.market === 'INDIA'
                  ? { label: '🇮🇳 NSE INTRADAY', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-400/40' }
                  : { label: '⚡ CRYPTO PERP', cls: 'bg-violet-500/15 text-violet-200 border-violet-400/40' };
            // v21.23.1 HONEST P(WIN): fabricated `?? 95` fallback HATA — priority:
            // ledger-calibrated → server winRatePct → heuristic confluence → plan estimate.
            // Koi number nahi hai to chip honest '—' dikhata hai (jhoothe 95% claim nahi).
            const winRateIsCalibrated = r.pWinCalibrated != null;
            const winRateShown = winRateIsCalibrated
              ? r.pWinCalibrated
              : (r.winRatePct ?? r.heuristicConfluencePct ?? r.worldIndicators?.estimatedWinRatePct ?? null);
            const worldAligned = r.worldIndicators?.alignedCount ?? 0;
            const inst8Aligned = r.worldIndicators?.aligned8Count ?? Math.min(8, worldAligned);
            const inst8List = r.worldIndicators?.institutional8 || [];
            const isPakka = Boolean(r.directionVerified ?? r.worldIndicators?.directionVerified);
            // v21.36.0: independent 25-strategy cross-check (display only —
            // the server already applied its bounded bonus/penalty to the score).
            const sc = r.strategyConsensus || null;
            const famLine = sc?.families
              ? Object.entries(sc.families).map(([k, v]) => `${k} ${fmt(v?.net, 2)}`).join(' · ')
              : '';
            const stratTitle = sc
              ? `29-classic-strategy engine (independent): ${sc.side ?? 'no side'} ${sc.confidence}% · ${sc.votesFor} for / ${sc.votesAgainst} against · ${sc.ready}/${sc.total} ready · regime ${sc.regime ?? '—'}${famLine ? ` · ${famLine}` : ''}${sc.top?.length ? ` · top ${sc.top.map(d => d.id).join(', ')}` : ''}${sc.dissent?.length ? ` · dissent ${sc.dissent.map(d => d.id).join(', ')}` : ''}`
              : '';
            const oppBoardSide = r.boardSide || r.signals?.board?.side || null;
            const hasBoardConflict = Boolean(r.boardSideConflict || (oppBoardSide && r.side && oppBoardSide !== r.side));
            const tfConflict = Boolean(
              r.trendFollowConflict
              || (r.trendFollow?.available && r.side && r.trendFollow.dir !== 0
                && ((r.side === 'LONG' && r.trendFollow.dir === -1) || (r.side === 'SHORT' && r.trendFollow.dir === 1))),
            );
            const tfChop = Boolean(r.trendFollow?.available && r.trendFollow.isChop);
            const tfTiming = r.trendFollow?.entryTiming || r.entryTiming || null;
            const tfLate = Boolean(tfTiming?.isLateOrExhausted);
            const tfWaitPullback = Boolean(tfTiming?.action === 'WAIT_PULLBACK');
            const tfWaitAnchor = Boolean(tfTiming?.action === 'WAIT_ANCHOR' || r.trendFollow?.counterAnchor);
            const cardTriggerFired = Boolean(r.triggerFired && !tfConflict && !tfChop && !tfLate && !tfWaitAnchor);
            const isPakkaSafe = Boolean(isPakka && !tfConflict && !tfChop && !tfLate && !tfWaitAnchor);
            const canPaperSafe = Boolean(canPaper && !tfConflict && !tfChop && !tfLate && !tfWaitPullback && !tfWaitAnchor);
            const rowLiveReady = canPaperSafe && !dirBlocked && !!r.directionVerified && !r.counterTrend && !r.counterHtf && !hasBoardConflict && !r.svaConflict && !r.councilConflict
              && r.assetClass !== 'EQUITY_SIM' && r.market !== 'GLOBALFUTURES' && Number(r.superScore ?? 0) >= 65;
            const isHighConviction = Boolean(
              r.dualAligned && cardTriggerFired && isPakkaSafe
              && (r.tier === 'ELITE' || r.tier === 'STRONG')
              && !r.trapVeto && !r.zoneWallVeto && !r.reversalRisk
              && !r.counterTrend && !r.counterHtf
              && !hasBoardConflict && !r.svaConflict && !r.councilConflict
              && !tfWaitPullback
              && !tfWaitAnchor
            );
            return (
              <div key={key} data-testid={`mtf-card-${r.symbol}`} className="quantum-panel rounded-2xl p-3 border border-violet-500/15">
                {/* card header */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-black text-slate-100">{r.symbol}</span>
                      <span className={`px-1.5 py-0.5 rounded-md text-[8px] font-black border ${assetTag.cls}`}>
                        {assetTag.label}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-black tracking-wider ${
                        tfConflict ? 'bg-amber-500/20 text-amber-200 border border-amber-400/60' : sideCls
                      }`}>
                        {tfConflict
                          ? `${r.side ?? 'SIGNAL'} · ⛔ CONFLICT (Trend ${r.trendFollow?.verdict || 'Opposite'})`
                          : `${r.side ?? 'WAIT'} ${cardTriggerFired ? '· ⚡ FIRED' : r.side ? (tfLate ? '· 🛑 LATE / WAIT PULLBACK' : tfWaitAnchor ? '· ⏳ ANCHOR WAIT' : tfChop ? '· ⚠ CHOP / WAIT' : '· ⏸ PENDING') : ''}`}
                      </span>
                      {dirCert && !tfConflict && (
                        <span
                          data-testid={`mtf-dir-cert-${r.symbol}`}
                          className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border font-mono ${
                            dirBlocked
                              ? 'bg-red-500/25 text-red-100 border-red-400/70'
                              : dirCert.pakka
                                ? 'bg-emerald-500/20 text-emerald-100 border-emerald-400/60'
                                : 'bg-cyan-500/15 text-cyan-200 border-cyan-500/45'
                          }`}
                          title={`Direction certificate ${dirCert.version}: ${dirCert.label} · ${dirCert.reasons.join(' · ') || 'side + order + geometry verified'}`}
                        >
                          🧭 {r.side && orderSide ? `${r.side} → ${orderSide.toUpperCase()}` : (dirVerdict || 'NO DIRECTION')}
                          {dirCert.pakka ? ' 🔒 PAKKA' : dirBlocked ? ' ⛔' : ''}
                        </span>
                      )}
                      {dirBlocked && (
                        <span
                          data-testid={`mtf-dir-blocked-${r.symbol}`}
                          className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/30 text-red-100 border border-red-400/70"
                          title={dirCert?.reasons.join(' · ') || 'direction certificate blocked this row'}
                        >
                          ⛔ DIRECTION BLOCKED · {dirVerdict}
                        </span>
                      )}
                      {isPakkaSafe && (r.side === 'LONG' || r.side === 'SHORT') && (
                        <span className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border ${long ? 'bg-emerald-500/25 text-emerald-100 border-emerald-400/60' : 'bg-rose-500/25 text-rose-100 border-rose-400/60'}`}
                          title="PAKKA = ticket INTEGRITY certificate (direction lock + geometry + no trap/wall/trend conflict).">
                          🔒 PAKKA · ticket OK
                        </span>
                      )}
                      {tfConflict && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/30 text-red-100 border border-red-400/70"
                          title="MTF signal vs Real-Time Trend-Follow opposite direction — Auto Live & Paper BLOCKED">
                          ⛔ TREND CONFLICT · NO ENTRY
                        </span>
                      )}
                      {tfLate && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-rose-500/30 text-rose-100 border border-rose-400/70"
                          title={tfTiming?.ruleText || 'Late/Exhausted move — wait for pullback before entry'}>
                          🛑 LATE / EXHAUSTED · NO CHASE
                        </span>
                      )}
                      {tfWaitPullback && !tfLate && !tfConflict && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-amber-500/25 text-amber-100 border border-amber-400/60"
                          title={tfTiming?.ruleText || 'Extended from EMA21/VWAP — wait for pullback retest'}>
                          ⏳ WAIT PULLBACK{tfTiming?.idealZoneLow != null ? ` (${rowCcyPrefix}${fmt(tfTiming.idealZoneLow)})` : ''}
                        </span>
                      )}
                      {isHighConviction && (
                        <span
                          data-testid={`mtf-high-conviction-${r.symbol}`}
                          className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border bg-amber-500/25 text-amber-100 border-amber-400/70 shadow shadow-amber-950/40`}
                          title="HIGH CONVICTION (honest): dual-TF aligned + trigger fired + direction verified + ELITE/STRONG tier + zero trap/wall/counter/reversal vetos + no cross-engine conflict. Yeh badge sirf genuinely-pakka setup par light hota hai — koi fabricated 95% ya guessed 8/10 nahi.">
                          🏆 HIGH CONVICTION
                        </span>
                      )}
                      {hasBoardConflict && (
                        <span data-testid={`mtf-conflict-chip-${r.symbol}`}
                          className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/30 text-red-100 border border-red-400/70"
                          title={`Cross-Engine Direction Conflict: Board Ensemble says ${oppBoardSide} (${r.signals?.board?.aiScore ?? '—'}) while MTF Dual Board says ${r.side} — capped ≤64 & blocked from auto-entry`}>
                          ⚠ BOARD: {oppBoardSide}{r.signals?.board?.aiScore != null ? ` ${r.signals.board.aiScore}` : ''} vs MTF: {r.side}
                        </span>
                      )}
                      {r.ensembleSignalAvailable === false && (
                        <span data-testid={`mtf-ensemble-warming-${r.symbol}`}
                          className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-amber-500/20 text-amber-200 border border-amber-400/60"
                          title="Main AI-BOARD ensemble is missing, non-actionable, or too weak for this scan — PAPER/LIVE entries are blocked until cross-engine confirmation is ready">
                          AI ENSEMBLE NOT READY
                        </span>
                      )}
                      {!isPakka && r.pakkaDirectionLabel?.startsWith('CONFLICT-') && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/25 text-red-200 border border-red-400/60"
                          title="Direction Conflict across Board Ensemble / SVA Verifier / AI Council — Auto-Trade blocked">
                          🛑 {r.pakkaDirectionLabel}
                        </span>
                      )}
                      {r.trapVeto && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/25 text-red-200 border border-red-400/60" title="Liquidity Sweep / Bull-Bear Trap Veto Active">
                          🛑 TRAP VETO
                        </span>
                      )}
                      {r.trigger?.postPeakTrap && (
                        <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-rose-500/25 text-rose-200 border border-rose-400/60" title="Anti-Late-Entry Guard: Trend wave already peaked — post-momentum exhaustion trap blocked!">
                          🛑 POST-PEAK TRAP{r.trigger?.rangePct != null ? ` (${fmt(r.trigger.rangePct, 0)}% Range)` : ''}
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 rounded-md text-[9px] font-black border ${winRateIsCalibrated ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50' : 'bg-emerald-500/10 text-emerald-300/90 border-emerald-500/35'}`}
                        title={winRateIsCalibrated
                          ? 'P(win) LEDGER-CALIBRATED (n ≥ 20 resolved trades, signalLedger σ-calibration) — authoritative number'
                          : 'P(win) HEURISTIC ESTIMATE (confluence × score blend) — ledger-calibrated number abhi accumulate ho raha hai; yeh guaranteed win-rate claim NAHI hai'}
                      >
                        🏆 {inst8Aligned}/8 Top Institutional Ind · {winRateShown != null ? `${winRateShown}%${winRateIsCalibrated ? '' : '~'} P(WIN)` : 'P(WIN) CALIBRATING'}
                      </span>
                      {r.earlyIgnition && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-amber-500/20 text-amber-200 border border-amber-500/50" title="Ultra-Fast Early Trend Ignition — fresh EMA5/9/20 + MACD velocity">⚡ EARLY IGNITION</span>}
                      {r.counterTrend && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/15 text-red-300 border border-red-500/40">⚠ COUNTER</span>}
                      {r.counterHtf && (
                        <span data-testid={`mtf-htf-conflict-chip-${r.symbol}`}
                          className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-red-500/30 text-red-100 border border-red-400/70"
                          title={`1d+4h HTF bias ${r.htfBias || 'opposite'} is against this ${r.side} — counter-HTF rows are capped at WATCH, not direction-verified, and can never be auto-traded or live-ordered`}>
                          ⚠ HTF {r.htfBias || 'AGAINST'} vs {r.side}
                        </span>
                      )}
                      {r.dualAligned && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-cyan-500/15 text-cyan-300 border border-cyan-500/40" title="context + trigger + side teeno aligned">DUAL ✓</span>}
                      {r.tripleAligned && <span className="px-1.5 py-0.5 rounded-md text-[9px] font-black bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/40" title="1d+4h extended bias bhi aligned">TRIPLE ✓</span>}
                    </div>
                    {(() => {
                      const rowLive = resolveMtfLivePrice(livePrices, ssePrices, market, r);
                      const rowPx = rowLive?.price ?? r.ltp ?? p?.entry;
                      return (
                    <div className="mt-0.5 text-[9px] text-slate-500 font-mono">
                      {r.label} · hold {r.holdMin}m · {isRowUsd ? `$ ${fmt(rowPx)} ${r.quoteCcy}` : `₹ ${fmt(rowPx)}`}
                      {rowLive && <span className="text-emerald-400 font-bold"> ⚡LIVE</span>}
                      {r.ltpInr != null && <span className="text-slate-600"> (≈ ₹{fmt(r.ltpInr, 0)})</span>}
                      {r.signals?.board?.aiScore != null && <span> · main AI {r.signals.board.side ? `${r.signals.board.side} ` : ''}{r.signals.board.aiScore}{r.signals.board.aiTier ? ` ${r.signals.board.aiTier}` : ''}</span>}
                      {r.signals?.mtf6?.agreementPct != null && <span> · MTF6 {r.signals.mtf6.agreementPct}%</span>}
                    </div>
                      );
                    })()}
                  </div>
                  <div className="text-right shrink-0">
                    {/* v21.26.3 HEADLINE = MAIN AI SCORE (DEEP ENTROPY PARITY).
                        Same aiScore + tier as the DEEP ENSEMBLE ring. */}
                    <div className="flex items-center justify-end gap-1">
                      <span className="text-[8px] font-black tracking-wider text-slate-500">MAIN AI</span>
                      <span
                        data-testid={`mtf-main-ai-${r.symbol}`}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-black tracking-wider ${mainAiTierCls(mainAiTier)}`}
                        title={mainAiScore != null
                          ? `MAIN ENSEMBLE AI score ${mainAiScore} · tier ${mainAiTier || '—'} · grade ${mainAi?.grade || '—'} · conf ${mainAi?.confidence ?? '—'}% — bilkul wahi number jo DEEP ENSEMBLE ANALYSIS ring dikhata hai.`
                          : 'Main AI-BOARD ensemble par is symbol ka signal nahi hai — MTF fusion score iske bina tradeable nahi.'}
                      >
                        {mainAiScore != null ? `${mainAiScore} ${mainAiTier || mainAi?.grade || ''}`.trim() : 'NOT ON BOARD'}
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 w-24 bg-slate-800 rounded-full overflow-hidden ml-auto"
                      title={mainAiScore != null ? `Main AI ${mainAiScore}/100 (${mainAiTier || mainAi?.grade || '—'})` : 'Main AI score unavailable'}>
                      <div className={`h-full rounded-full ${mainAiScore == null ? 'bg-slate-600' : mainAiPct >= 85 ? 'bg-fuchsia-400' : mainAiPct >= 80 ? 'bg-emerald-400' : mainAiPct >= 65 ? 'bg-cyan-400' : 'bg-amber-400'}`} style={{ width: `${mainAiPct}%` }} />
                    </div>
                    {/* Secondary, clearly-labelled MTF fusion metric (NOT the AI score). */}
                    <div className="mt-1 flex items-center justify-end gap-1">
                      <span className="text-[8px] font-black tracking-wider text-slate-500">MTF FUSION</span>
                      <span className={`px-1.5 py-0.5 rounded border text-[9px] font-black tracking-wider ${tierCls(r.tier)}`} title={(r.drivers || []).join(' · ') || 'MTF dual-timeframe fusion score (context 30% · trigger 25% · plan 20% · HTF bias 15% · board base 10%)'}>
                        {r.superScore ?? '—'} {r.tier}
                      </span>
                      {r.labPromotion && r.labPromotion.delta !== 0 && (
                        <span
                          className={`px-1 py-0.5 rounded border text-[8px] font-black tracking-wider ${r.labPromotion.delta > 0 ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-rose-500/40 bg-rose-500/10 text-rose-300'}`}
                          title={`★ Crypto Lab live-ready winner tilt ${r.labPromotion.delta > 0 ? '+' : ''}${r.labPromotion.delta} — ${r.labPromotion.hits.map(h => `${h.strategy} (${h.timeframe}) ${h.relation}${h.oosAvgR != null ? ` · OOS ${h.oosAvgR}R` : ''}`).join(', ')} — soft score tilt only, no hard gate.`}
                        >
                          ★ LAB {r.labPromotion.delta > 0 ? '+' : ''}{r.labPromotion.delta}
                        </span>
                      )}
                      {/* P3 display-only "near-STRONG" marker: rows 75–79 are one
                          additive bonus / cloud-CONFIRM away from STRONG (80+).
                          Pure watchlist hint — it changes no score or execution. */}
                      {Number(r.superScore) >= 75 && Number(r.superScore) < 80 && (
                        <span
                          className="px-1 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 text-[8px] font-black tracking-wider"
                          title="Near-STRONG: 75–79 · one confluence bonus or a cloud-AI CONFIRM away from STRONG (80+). Display hint only — not auto-traded.">
                          near-STRONG
                        </span>
                      )}
                    </div>
                    <div className="mt-1 h-1 w-24 bg-slate-800/70 rounded-full overflow-hidden ml-auto" title={`MTF fusion ${r.superScore ?? '—'}/100 (secondary timing metric)`}>
                      <div className={`h-full rounded-full ${scorePct >= 85 ? 'bg-fuchsia-400/70' : scorePct >= 80 ? 'bg-emerald-400/70' : scorePct >= 65 ? 'bg-cyan-400/70' : 'bg-amber-400/70'}`} style={{ width: `${scorePct}%` }} />
                    </div>
                  </div>
                </div>

                {/* Real-Time Bullish vs Bearish Multi-Indicator Trend-Follow Strip */}
                {r.trendFollow?.available && (() => {
                  const tf = r.trendFollow;
                  const liveSpot = resolveMtfLivePrice(livePrices, ssePrices, market, r)?.price ?? r.ltp ?? p?.entry ?? null;
                  const stLine = tf.levels?.stTrigLine ?? null;
                  const vwLine = tf.levels?.vwapLine ?? null;
                  const tickVsSt = liveSpot != null && stLine != null ? (liveSpot >= stLine ? 'BULL' : 'BEAR') : null;
                  const tickVsVw = liveSpot != null && vwLine != null ? (liveSpot >= vwLine ? 'ABOVE' : 'BELOW') : null;
                  const tfCls = tf.isChop
                    ? 'bg-amber-500/15 text-amber-200 border-amber-500/40'
                    : tf.dir > 0
                      ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/40'
                      : tf.dir < 0
                        ? 'bg-rose-500/15 text-rose-200 border-rose-500/40'
                        : 'bg-slate-700/40 text-slate-300 border-white/10';
                  return (
                    <div className="mt-2 rounded-xl border border-white/10 bg-black/35 p-2 space-y-1.5">
                      <div className="flex items-center justify-between gap-1.5 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[9px] font-black tracking-wider text-cyan-300 uppercase">TREND FOLLOW</span>
                          <span className={`px-1.5 py-0.5 rounded text-[8px] font-mono font-black border ${
                            tf.isChop ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                              : tf.isSqueezeBreakout ? 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/35'
                                : 'bg-cyan-500/10 text-cyan-300 border-cyan-500/25'
                          }`}>
                            {tf.regimeLabel}
                          </span>
                        </div>
                        <span className={`px-2 py-0.5 rounded text-[9px] font-mono font-black border ${tfCls}`}>
                          {tf.dir > 0 ? '▲ ' : tf.dir < 0 ? '▼ ' : '◆ '}{tf.verdict}
                        </span>
                      </div>
                      <div className="space-y-0.5">
                        <div className="flex justify-between text-[9px] font-mono font-bold">
                          <span className="text-emerald-300">BULLISH {tf.bullishPct}%</span>
                          <span className="text-slate-400">Net {tf.netScore >= 0 ? `+${tf.netScore}` : tf.netScore}</span>
                          <span className="text-rose-300">BEARISH {tf.bearishPct}%</span>
                        </div>
                        <div className="flex h-1.5 rounded-full overflow-hidden bg-slate-800 border border-white/10">
                          <div className="bg-emerald-500/85" style={{ width: `${tf.bullishPct}%` }} />
                          <div className="bg-slate-600/30 flex-1" />
                          <div className="bg-rose-500/85" style={{ width: `${tf.bearishPct}%` }} />
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap text-[8px] font-mono">
                        {tickVsSt && (
                          <span className={`px-1 py-0.5 rounded border ${tickVsSt === 'BULL' ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10' : 'border-rose-500/35 text-rose-300 bg-rose-500/10'}`}>
                            ST({r.triggerTf || '5m'}) {tickVsSt} {fmt(stLine)}
                          </span>
                        )}
                        {tickVsVw && (
                          <span className={`px-1 py-0.5 rounded border ${tickVsVw === 'ABOVE' ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/10' : 'border-rose-500/35 text-rose-300 bg-rose-500/10'}`}>
                            {tf.levels?.vwapMode || 'VWAP'} {tickVsVw}
                          </span>
                        )}
                        {tf.levels?.adx != null && <span className="text-slate-400">ADX {fmt(tf.levels.adx, 0)}</span>}
                        {tf.levels?.rsi != null && <span className="text-slate-400">RSI {fmt(tf.levels.rsi, 0)}</span>}
                        {tf.efficiencyRatio != null && <span className="text-slate-400">ER {tf.efficiencyRatio}</span>}
                        {tfTiming?.barsInDirection ? <span className="text-slate-400">ST Bar #{tfTiming.barsInDirection}</span> : null}
                        {tfTiming?.distEma21Atr != null && <span className="text-slate-400">EMA21 {tfTiming.distEma21Atr >= 0 ? `+${tfTiming.distEma21Atr}` : tfTiming.distEma21Atr}×ATR</span>}
                      </div>
                      {tfTiming && (
                        <div className={`rounded-lg border px-2 py-1.5 text-[9px] font-mono space-y-0.5 ${
                          tfConflict
                            ? 'border-red-500/50 bg-red-500/10 text-red-200'
                            : tfLate
                              ? 'border-rose-500/50 bg-rose-500/10 text-rose-200'
                              : tfTiming.allowAutoEntry
                                ? 'border-emerald-500/45 bg-emerald-500/10 text-emerald-200'
                                : 'border-amber-500/45 bg-amber-500/10 text-amber-200'
                        }`}>
                          <div className="flex items-center justify-between gap-2 flex-wrap font-black">
                            <span>
                              {tfConflict
                                ? `⛔ CONFLICT — Signal ${r.side} vs Trend ${tf.verdict} (AUTO & PAPER BLOCKED)`
                                : `${tfTiming.badge} — ${tfTiming.headline}`}
                            </span>
                            {tfTiming.idealZoneLow != null && tfTiming.idealZoneHigh != null && (
                              <span className="text-[8px] font-bold opacity-90">
                                Retest Zone: {rowCcyPrefix}{fmt(tfTiming.idealZoneLow)}–{rowCcyPrefix}{fmt(tfTiming.idealZoneHigh)}
                              </span>
                            )}
                          </div>
                          <div className="text-[8px] opacity-90">
                            {tfConflict
                              ? `MTF board aur real-time indicators opposite hain — yahan entry loss deti hai. Trend align hone ka wait karein.`
                              : tfTiming.ruleText}
                          </div>
                        </div>
                      )}
                      {tf.indicatorChecklist.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1 text-[8px] font-mono pt-0.5">
                          {tf.indicatorChecklist.map(ind => (
                            <div
                              key={ind.id}
                              title={ind.detail || ind.name}
                              className={`rounded-lg px-1.5 py-1 border ${
                                ind.state === 'BULL'
                                  ? 'border-emerald-500/35 bg-emerald-500/[0.06] text-emerald-200'
                                  : ind.state === 'BEAR'
                                    ? 'border-rose-500/35 bg-rose-500/[0.06] text-rose-200'
                                    : 'border-white/10 bg-black/30 text-slate-400'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-0.5">
                                <span className="text-[7px] text-slate-400 truncate">{ind.name}</span>
                                <span className={ind.state === 'BULL' ? 'text-emerald-400 font-black' : ind.state === 'BEAR' ? 'text-rose-400 font-black' : 'text-slate-500'}>
                                  {ind.tf}
                                </span>
                              </div>
                              <div className="font-black truncate">{ind.value}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* 8 Institutional Indicators live alignment strip */}
                {inst8List.length > 0 && (
                  <div className="mt-1.5 flex items-center gap-1 flex-wrap text-[8px] font-mono">
                    {inst8List.map(ind => {
                      const shortTag = ind.id === 'smc' ? 'SMC'
                        : ind.id === 'liquiditySweep' ? 'LIQ-SWEEP'
                          : ind.id === 'volumeProfile' ? 'VOL-PROFILE'
                            : ind.id === 'fvg' ? 'FVG'
                              : ind.id === 'ict' ? 'ICT'
                                : ind.id === 'emaRibbon' ? 'EMA'
                                  : ind.id === 'supplyDemand' ? 'SUP/DEM'
                                    : 'PRICE-ACT';
                      return (
                        <span key={ind.id}
                          title={`${ind.label}${ind.detail ? ` — ${ind.detail}` : ''}`}
                          className={`px-1.5 py-0.5 rounded border font-black ${ind.aligned ? 'border-emerald-500/45 bg-emerald-500/10 text-emerald-200' : 'border-slate-600/40 bg-slate-800/40 text-slate-400'}`}>
                          {ind.aligned ? '✓' : '·'} {shortTag}
                        </span>
                      );
                    })}
                  </div>
                )}

                {/* chips row */}
                <div className="mt-2 flex items-center gap-1.5 flex-wrap text-[9px] font-mono">
                  <span className={`px-1.5 py-0.5 rounded border font-black ${fitCls(r.tfFit)}`} title={r.tfFitNote || ''}>
                    TF-FIT {r.tfFit ?? '—'}{r.tfFitRatio != null ? ` ${fmt(r.tfFitRatio, 2)}×` : ''}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded border ${((r.costR ?? 0) > 0.2) ? 'text-amber-300 border-amber-500/40' : 'text-slate-300 border-slate-500/30'}`} title="Round-trip cost R me (T1 risk ke against)">
                    COST {r.costR != null ? `${fmt(r.costR, 2)}R` : '—'}
                  </span>
                  {p?.netRR?.t2 != null && <span className="px-1.5 py-0.5 rounded border border-slate-500/30 text-slate-300" title="Net RR (cost ke baad)">netRR {fmt(p.netRR.t1, 1)}/{fmt(p.netRR.t2, 1)}</span>}
                  <span className="px-1.5 py-0.5 rounded border border-slate-500/30 text-slate-400" title="Context (deep) / Trigger (action) / Extended (1d+4h) bias">
                    C{dirArrow(r.trendDir)} T{dirArrow(r.triggerDir)} E{dirArrow(r.extendedDir)}
                  </span>
                  {wp && (
                    <span className={`px-1.5 py-0.5 rounded border font-black ${wp.verdict === 'EDGE' ? 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10' : wp.verdict === 'NO-EDGE' ? 'text-red-300 border-red-500/40 bg-red-500/10' : 'text-amber-300 border-amber-500/40'}`}
                      title={`P(win) ${wp.pWin}% · EV ${fmt(wp.evR, 2)}R ${wp.calibrated ? '· ledger-calibrated' : '· uncalibrated'}`}>
                      P(WIN) {wp.pWin}% · {wp.verdict}
                    </span>
                  )}
                  {r.grade && <span className="px-1.5 py-0.5 rounded border border-slate-500/30 text-slate-400">grade {r.grade}</span>}
                  {sc && (
                    <span
                      className={`px-1.5 py-0.5 rounded border font-black ${stratFitCls(r.strategyFit)}`}
                      title={stratTitle}>
                      29-STRAT {sc.side ?? 'FLAT'}{sc.side ? ` ${sc.confidence}%` : ''}{r.strategyFit ? ` · ${r.strategyFit}` : ''}
                    </span>
                  )}
                  <span className="px-1.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-500/10 text-cyan-200 font-black" title="Configured Wallet Deploy % & Leverage">
                    ⚡ {walletDeployPct}% Wallet · {activeLeverage}x LEV
                  </span>
                  {superSizingOn && market !== 'INDIA' && (() => {
                    const aiPlan = computeSuperSizingPreview(r, {
                      totalWalletINR: effectiveWalletINR,
                      availableWalletINR: isLiveModeConfig ? effectiveWalletINR : virtualPaperAvailINR,
                      userMaxDeployPct: walletDeployPct,
                      maxRiskPerTradePct: auto?.riskCaps?.maxRiskPerTradePct ?? 2,
                    });
                    return (
                      <span
                        data-testid={`mtf-ai-sizing-${r.symbol}`}
                        className="px-1.5 py-0.5 rounded border border-emerald-400/50 bg-emerald-500/15 text-emerald-200 font-black"
                        title={`Superintelligence Sizing Agent (${isLiveModeConfig ? 'LIVE' : 'VIRTUAL PAPER'} ₹${Math.round(effectiveWalletINR).toLocaleString('en-IN')}): Alloc ${aiPlan.walletDeployPct}% (₹${aiPlan.marginINR}) · Risk ${aiPlan.riskPct}% (₹${aiPlan.riskINR}) · Target R:R 1:${aiPlan.rrT2} · Safe Lev ${aiPlan.leverage}x (${aiPlan.liqBufferMult}× SL cushion)`}
                      >
                        🧠 AI: {aiPlan.walletDeployPct}% (₹{aiPlan.marginINR.toLocaleString('en-IN')}) · Risk {aiPlan.riskPct}% · 1:{aiPlan.rrT2} · {aiPlan.leverage}x
                      </span>
                    );
                  })()}
                  {r.luxSummary && (
                    <span
                      className={`px-1.5 py-0.5 rounded border font-black ${
                        r.luxSummary.scoreAdj > 0
                          ? 'border-indigo-400/50 bg-indigo-500/15 text-indigo-200'
                          : r.luxSummary.scoreAdj < 0
                            ? 'border-rose-500/45 bg-rose-500/15 text-rose-200'
                            : 'border-slate-500/35 bg-slate-500/10 text-slate-300'
                      }`}
                      title={`LuxAlgo Quant & MCP Lab: ${(r.luxSummary.reasons || []).join(' · ') || 'Neutral'}${r.luxSummary.r2Trend != null ? ` · R² ${r.luxSummary.r2Trend}` : ''}${r.luxSummary.eqPct != null ? ` · Pos ${r.luxSummary.eqPct}% (${r.luxSummary.zone || ''})` : ''}`}
                    >
                      📐 LUX {r.luxSummary.scoreAdj >= 0 ? `+${r.luxSummary.scoreAdj}` : r.luxSummary.scoreAdj}
                      {r.luxSummary.squeezeFired ? ' 🚀' : r.luxSummary.inOte ? ' OTE' : ''}
                      {r.luxSummary.winRatePct != null && (r.luxSummary.edgeN ?? 0) > 0 ? ` · ${r.luxSummary.winRatePct}%W` : ''}
                    </span>
                  )}
                  {r.feeProtection?.feeBreakevenPrice != null && (
                    <span className="px-1.5 py-0.5 rounded border border-emerald-500/35 bg-emerald-500/10 text-emerald-200" title="Confirmed reversal par is fee-covered floor ke upar/neeche zero-loss exit hota hai">
                      🛡️ Fee-BE {rowCcyPrefix}{fmt(r.feeProtection.feeBreakevenPrice)}
                    </span>
                  )}
                  {r.aiGuard && (
                    <span className="px-1.5 py-0.5 rounded border border-violet-500/45 bg-violet-500/15 text-violet-200 font-black" title={r.aiGuard.liveNote || (r.aiGuard.ruleBasedGuard ? 'Rule-based 3-seat guard — FreeLLMAPI router offline (koi live AI response nahi)' : 'FreeLLMAPI 3-seat AI guard (live)')}>
                      🧠 {r.aiGuard.honestLabel || r.aiGuard.verdict}{r.aiGuard.latencyMs != null ? ` (${r.aiGuard.latencyMs}ms)` : ''}
                    </span>
                  )}
                  {r.aiAgents && (
                    <span className="px-1.5 py-0.5 rounded border border-violet-500/35 bg-violet-500/10 text-violet-200" title={`Top AI Agents: ${(r.aiAgents.topSeats || []).join(', ') || '16-seat ensemble'} · FreeLLMAPI: ${r.aiAgents.councilModel || r.aiAgents.aiGuardFastModel || 'ready'}`}>
                      🤖 {r.aiAgents.svaAction ? `SVA ${r.aiAgents.svaAction}` : 'AI Agents'}{r.aiAgents.voters ? ` · ${r.aiAgents.voters}/16` : ''}
                    </span>
                  )}
                  {/* v21.36.6 MTF BOARD + DEEP ENSEMBLE → COMBINED FINAL VERDICT
                      (user ask: "DEEP ENSEMBLE ANALYSIS ko MTF board se dono
                      combine karo final verdict"). The server fuses the MTF
                      lane (this row's side/superScore/PAKKA) with the
                      per-symbol DEEP ENSEMBLE (29-model votes + SVA + edge)
                      — the chip shows the combined decision + confidence,
                      and a CONFLICT is an honest STAND-ASIDE (auto-blocked). */}
                  {r.finalVerdict && (
                    <span
                      className={`px-1.5 py-0.5 rounded border font-black ${finalVerdictChip(r.finalVerdict.decision)}`}
                      title={`FINAL VERDICT (v21.36.6 MTF+DEEP ENSEMBLE) — ${r.finalVerdict.decisionLabel}\nMTF: ${r.finalVerdict.mtf.side ?? '—'} ${r.finalVerdict.mtf.superScore ?? ''}/100 · DEEP: ${r.finalVerdict.deep.side ?? '—'}${r.finalVerdict.deep.confidence != null ? ` conf ${r.finalVerdict.deep.confidence}` : ''}\n${r.finalVerdict.reason}`}
                    >
                      ✅ FINAL: {r.finalVerdict.decision}{r.finalVerdict.finalConfidence != null ? ` ${r.finalVerdict.finalConfidence}%` : ''}
                    </span>
                  )}
                  {r.deepEnsemble && !r.deepEnsemble.ok && (
                    <span className="px-1.5 py-0.5 rounded border border-slate-500/30 text-slate-400" title="Deep ensemble lane warming (30s cache) — next board poll par FINAL VERDICT complete hoga">
                      ⏳ DEEP LANE WARMING
                    </span>
                  )}
                </div>

                {/* 4-box trade plan grid (SignalCard language) */}
                {p ? (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 mt-2">
                    <div className="bg-black/30 rounded-lg px-2 py-1.5" title={p.entryZoneLow != null && p.entryZoneHigh != null ? `Entry zone ${fmt(p.entryZoneLow)}–${fmt(p.entryZoneHigh)}` : ''}>
                      <div className="text-[8px] text-slate-500 font-black tracking-wider">⏱ ENTRY</div>
                      <div className="text-[11px] font-mono font-bold text-slate-100">{rowCcyPrefix}{fmt(p.entry)}</div>
                      {p.pullbackEntry != null && <div className="text-[8px] text-slate-500 font-mono">pb {fmt(p.pullbackEntry)} · bo {fmt(p.breakoutEntry)}</div>}
                    </div>
                    <div className="bg-black/30 rounded-lg px-2 py-1.5" title={`Risk per unit ${fmt(Math.abs((p.entry ?? 0) - (p.stopLoss ?? 0)))} · R-multiple sizing`}>
                      <div className="text-[8px] text-slate-500 font-black tracking-wider">🛑 STOP (TRAIL GUARD)</div>
                      <div className="text-[11px] font-mono font-bold text-red-300">{fmt(p.stopLoss)} <span className="text-[9px] text-slate-500">({fmt(p.stopPct)}%)</span></div>
                    </div>
                    <div className="bg-black/30 rounded-lg px-2 py-1.5" title="T1 pe 50% book + runner BE-trail · T2 full close (paper engine)">
                      <div className="text-[8px] text-slate-500 font-black tracking-wider">🎯 TARGETS (TP1 · TP2)</div>
                      <div className="text-[11px] font-mono font-bold text-emerald-300">{fmt(p.t1)} · {fmt(p.t2)}</div>
                    </div>
                    <div className="bg-black/30 rounded-lg px-2 py-1.5" title={r.suggestedHoldMin && r.suggestedHoldMin !== r.holdMin ? `Suggested ${r.suggestedHoldMin}m (TF-fit ke hisaab se)` : 'Plan window ke andar T1 na aaye to time-stop'}>
                      <div className="text-[8px] text-slate-500 font-black tracking-wider">⏰ EXIT-BY</div>
                      <div className="text-[11px] font-mono font-bold text-amber-300">{r.holdMin}m{r.suggestedHoldMin != null && r.suggestedHoldMin !== r.holdMin ? <span className="text-[9px] text-slate-500"> →{r.suggestedHoldMin}m</span> : null}</div>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 text-[10px] text-amber-300/90 font-bold">⚠ {r.error || 'plan unavailable'} — is row par ticket nahi bana (honest degrade, koi fake level nahi).</div>
                )}

                {/* drivers + auto status + actions */}
                <div className="mt-2 flex items-center justify-between gap-2 flex-wrap">
                  <div className="min-w-0">
                    {isAutoReady && !tfConflict && !tfChop && !tfLate && !tfWaitPullback
                      ? <span className="px-1.5 py-0.5 rounded text-[9px] font-black border border-emerald-500/50 text-emerald-300 bg-emerald-500/10" title="Full confirm: main AI ensemble available + score≥bar + trigger fired + TF-fit GOOD/OK + fresh/pullback entry + dual aligned + grade A/B + cost<0.5R">✅ AUTO-READY</span>
                      : <span className="px-1.5 py-0.5 rounded text-[9px] font-black border border-slate-500/40 text-slate-400" title={[...(r.ensembleSignalAvailable === false ? ['main AI-BOARD ensemble signal unavailable'] : []), ...(r.autoBlockers || [])].join(' · ') || 'blocked'}>⛔ {autoBlockedLabel}{(r.autoBlockers?.length || 0) > 1 ? ` +${(r.autoBlockers?.length || 0) - 1}` : ''}</span>}
                    {r.autoPickBlockers?.length ? <span className="ml-1 text-[8px] text-amber-300/70 font-mono" title={r.autoPickBlockers.join(' · ')}>pick: {r.autoPickBlockers[0]}</span> : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(r.drivers || []).length > 0 && (
                      <button onClick={() => setExpanded(s => ({ ...s, [key]: !s[key] }))} className="text-[9px] text-slate-500 hover:text-slate-300 font-mono" title="Fuse drivers dekho">
                        {open ? '▾' : '▸'} why {r.superScore}?
                      </button>
                    )}
                    {canPaperSafe && (
                      <button
                        type="button"
                        data-testid={`mtf-card-paper-${r.symbol}`}
                        onClick={() => void onPaperOrder(r)}
                        disabled={paperOrdering === r.symbol || busy}
                        title={`Open Paper Test ${r.side} trade on ${r.symbol} — test & verify in real time whether live price follows the ${r.side} direction + 3s Ultra-Fast Auto SL Trail`}
                        className="px-1.5 py-0.5 rounded text-[9px] font-black border border-cyan-500/60 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40">
                        {paperOrdering === r.symbol ? '…' : `🧪 PAPER ${r.side}`}
                      </button>
                    )}
                    {liveExecEnabled && rowLiveReady && (
                      <button
                        onClick={() => void onLiveOrder(r)}
                        disabled={liveOrdering === r.symbol || busy || liveEntriesPaused}
                        title={liveEntriesPaused
                          ? 'LIVE entries Phase 0 me PAUSED hain — pehle RESUME ENTRIES dabao'
                          : `Place real CoinDCX Futures ${r.side} order (${activeLeverage}x leverage — Wallet ₹${Math.round(effectiveWalletINR).toLocaleString('en-IN')}) — sirf direction-verified, non-counter-HTF setups`}
                        className="px-1.5 py-0.5 rounded text-[9px] font-black border border-amber-500/60 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 disabled:opacity-40">
                        {liveOrdering === r.symbol ? '…' : `⚡ LIVE ${activeLeverage}x`}
                      </button>
                    )}
                    {onDeep && (
                      <button onClick={() => onDeep(r.symbol, r.market as MarketKind, r)} title="Deep analysis + MTF trade plan kholo"
                        className="px-1.5 py-0.5 rounded text-[9px] font-black border border-cyan-500/40 text-cyan-200 hover:bg-cyan-500/10">🔬</button>
                    )}
                  </div>
                </div>

                {open && (
                  <div className="mt-2 border-t border-slate-700/30 pt-1.5 space-y-0.5">
                    {(r.drivers || []).map((d, i) => (
                      <div key={i} className="text-[9px] font-mono text-slate-400">· {d}</div>
                    ))}
                    {r.labPromotion && r.labPromotion.delta !== 0 && (
                      <div className="text-[9px] font-mono text-violet-300/90">
                        ★ Crypto Lab promotion {r.labPromotion.delta > 0 ? '+' : ''}{r.labPromotion.delta} — {r.labPromotion.hits.map(h => `${h.strategy} (${h.timeframe}) ${h.relation}${h.oosN != null ? ` · OOS ${h.oosAvgR}R · n=${h.oosN}` : ''}`).join(' · ')}
                      </div>
                    )}
                    {(r.gates || []).length > 0 && (
                      <div className="text-[9px] font-mono text-amber-300/80">gates: {(r.gates || []).join(' · ')}</div>
                    )}
                    {(r.components || []).length > 0 && (
                      <div className="text-[9px] font-mono text-slate-500">
                        fuse: {(r.components || []).map(c => `${c.k} ${c.w * 100}%×${c.v}`).join(' · ')}
                      </div>
                    )}
                    {r.context && (
                      <div className="text-[9px] font-mono text-slate-500">
                        ctx[{r.contextTf}] {r.context.struct ?? ''} · RSI {fmt(r.context.rsi, 0)} · ADX {fmt(r.context.adx, 0)} · ST {r.context.supertrend ?? '—'}
                        {r.trigger && <span> · trig[{r.triggerTf}] vol {fmt(r.trigger.volRatio, 2)}× · body {fmt(r.trigger.bodyPct, 0)}%</span>}
                      </div>
                    )}
                    {(r.warnings || []).length > 0 && (
                      <div className="text-[9px] font-mono text-amber-300/70">warn: {(r.warnings || []).map(w => w.code).join(' · ')}</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ================= v21.25.1 FULL MARKET SCAN — never-empty coin universe ================= */}
      {scanRows.length > 0 && (
        <div data-testid="mtf-market-scan" className="mt-2 rounded-xl border border-slate-500/25 bg-slate-950/60 px-3 py-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[10px] font-black text-slate-200 tracking-wider">
              🔍 FULL MARKET SCAN — {scanRows.length} coins
            </span>
            <span className="text-[8px] text-slate-500">
              {scanRows.filter(s => s.actionable).length} WATCH+ · {scanRows.filter(s => !s.actionable).length} NEUTRAL/WAIT · action sirf WATCH+ cards par
            </span>
          </div>
          <div className="mt-1.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
            {scanRows.map(s => {
              const sLong = s.side === 'LONG';
              const sCcy = s.quoteCcy === 'USDT' || s.quoteCcy === 'USD' ? '$' : '₹';
              return (
                <div
                  key={`scan-${s.symbol}`}
                  data-testid={`mtf-scan-${s.symbol}`}
                  className={`rounded-lg border px-2 py-1.5 ${s.actionable ? 'border-slate-500/40 bg-slate-900/60' : 'border-slate-700/40 bg-black/30'}`}
                  title={[s.blocker, s.directionVerdict ? `cert ${s.directionVerdict}` : null, s.htfBias ? `HTF ${s.htfBias}` : null].filter(Boolean).join(' · ') || 'Scanned — no blocker detail'}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] font-black text-slate-100">{s.symbol}</span>
                    <span className="text-[9px] font-mono text-slate-400">{s.superScore ?? '—'}</span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-1 flex-wrap">
                    {s.actionable ? (
                      <span className={`px-1 py-0.5 rounded text-[8px] font-black border ${sLong ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' : 'bg-red-500/15 text-red-300 border-red-500/40'}`}>
                        {s.side}
                      </span>
                    ) : (
                      <span className="px-1 py-0.5 rounded text-[8px] font-black border border-slate-600/50 text-slate-400 bg-slate-800/40">WAIT</span>
                    )}
                    <span className={`px-1 py-0.5 rounded text-[8px] font-black ${tierCls(s.tier)}`}>{s.tier}</span>
                    {s.autoEligible && (
                      <span className="px-1 py-0.5 rounded text-[8px] font-black border border-emerald-500/40 bg-emerald-500/15 text-emerald-200">AUTO</span>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-1 text-[8px] font-mono text-slate-500">
                    {(() => {
                      const sLive = resolveMtfLivePrice(livePrices, ssePrices, market, s);
                      const sPx = sLive?.price ?? s.ltp;
                      return (
                        <span>
                          {sPx != null ? `${sCcy}${fmt(sPx)}` : '—'}
                          {sLive && <span className="ml-0.5 text-emerald-400">⚡</span>}
                        </span>
                      );
                    })()}
                    <span>
                      {s.trendFollowConflict
                        ? '⛔ CONFLICT'
                        : s.isChop
                          ? '⚠ CHOP'
                          : s.entryAction === 'LATE_EXHAUSTED'
                            ? '🛑 LATE'
                            : s.entryAction === 'WAIT_PULLBACK'
                              ? '⏳ RETEST'
                              : s.entryAction === 'WAIT_ANCHOR'
                                ? '⏳ ANCHOR'
                                : s.bullishPct != null && s.bearishPct != null
                                ? `${s.bullishPct}%B / ${s.bearishPct}%S`
                                : (s.triggerFired ? 'trigger ✓' : s.directionVerified ? 'waiting' : 'scan')}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ================= P0-P2 NET EDGE & GATE SCORECARD ================= */}
      {auto?.scorecard && (
        <div className="mt-2 rounded-lg border border-cyan-500/20 bg-slate-950/60 px-2.5 py-2 text-[9px] font-mono">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-black text-cyan-300">📊 NET EDGE</span>
              {auto.scorecard.paperFees ? (
                <>
                  <span className="text-slate-400">Gross <b className={auto.scorecard.paperFees.grossUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'}>${fmt(auto.scorecard.paperFees.grossUsdt, 2)}</b></span>
                  <span className="text-slate-400">Fees <b className="text-amber-300">-${fmt(auto.scorecard.paperFees.costsUsdt, 2)}</b></span>
                  <span className="text-slate-400">Net <b className={auto.scorecard.paperFees.netUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'}>${fmt(auto.scorecard.paperFees.netUsdt, 2)} (₹{fmt(auto.scorecard.paperFees.netInr, 0)})</b></span>
                  {auto.scorecard.paperFees.avgCostR != null && <span className="text-slate-500">cost/R {auto.scorecard.paperFees.avgCostR.toFixed(2)}R</span>}
                  {auto.scorecard.paperFees.greenGrossRedNet > 0 && <span className="text-amber-300">G→R:{auto.scorecard.paperFees.greenGrossRedNet}</span>}
                </>
              ) : (
                <span className="text-slate-400">{auto.scorecard.bookTrades}T · {auto.scorecard.bookWinRatePct}%W · PF {auto.scorecard.bookProfitFactor} · ${fmt(auto.scorecard.bookPnlUsdt, 2)}</span>
              )}
            </div>
            <div className="flex items-center gap-1 flex-wrap">
              {auto.scorecard.upgrades.btcRegime && <span className="px-1 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">BTC</span>}
              {auto.scorecard.upgrades.perpIntel && <span className="px-1 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">OI/Fund</span>}
              {auto.scorecard.upgrades.tapeFlow && <span className="px-1 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">POC/CVD</span>}
              {auto.scorecard.upgrades.depthGuard && <span className="px-1 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">L2</span>}
              {auto.scorecard.upgrades.maxEntryCostR > 0 && <span className="px-1 rounded bg-cyan-500/15 border border-cyan-500/30 text-cyan-300">Fee≤{auto.scorecard.upgrades.maxEntryCostR}R</span>}
              {auto.scorecard.upgrades.usOpenBlackout && <span className="px-1 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">US-Open</span>}
              {auto.scorecard.upgrades.symbolAutoThrottle && <span className="px-1 rounded bg-purple-500/15 border border-purple-500/30 text-purple-300">Throttle</span>}
              {auto.scorecard.upgrades.adaptiveTp1Runner && <span className="px-1 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300">60/40</span>}
              {auto.scorecard.upgrades.pullbackLimitEntries && <span className="px-1 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300">Limit</span>}
              <button onClick={() => setShowScorecard(s => !s)} className="ml-1 px-1.5 py-0.5 rounded border border-cyan-500/30 text-cyan-200 hover:bg-cyan-500/15 font-black">
                {showScorecard ? 'HIDE' : 'SCORECARD'}
              </button>
            </div>
          </div>
          {showScorecard && (
            <div className="mt-2 pt-2 border-t border-white/10 grid grid-cols-1 md:grid-cols-3 gap-2">
              <div className="space-y-0.5">
                <div className="font-black text-slate-300">Tier &amp; Side Split</div>
                {auto.scorecard.byTier.map(t => (
                  <div key={t.key} className="flex justify-between gap-2 text-slate-400">
                    <span>{t.key} ({t.n})</span>
                    <span className={t.pnlUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'}>{t.winRatePct}%W · PF {t.profitFactor} · ${fmt(t.pnlUsdt, 2)}</span>
                  </div>
                ))}
                <div className="pt-1 border-t border-white/5" />
                {auto.scorecard.bySide.map(s => (
                  <div key={s.key} className="flex justify-between gap-2 text-slate-400">
                    <span>{s.key} ({s.n})</span>
                    <span className={s.pnlUsdt >= 0 ? 'text-emerald-300' : 'text-rose-300'}>{s.winRatePct}%W · PF {s.profitFactor} · ${fmt(s.pnlUsdt, 2)}</span>
                  </div>
                ))}
              </div>
              <div className="space-y-0.5">
                <div className="font-black text-slate-300">Best / Worst Coins</div>
                {auto.scorecard.bySymbolBest.slice(0, 3).map(s => (
                  <div key={`b-${s.key}`} className="flex justify-between text-emerald-300/90"><span>{s.key} ({s.n})</span><span>+${fmt(s.pnlUsdt, 2)}</span></div>
                ))}
                {auto.scorecard.bySymbolWorst.slice(0, 3).map(s => (
                  <div key={`w-${s.key}`} className="flex justify-between text-rose-300/90"><span>{s.key} ({s.n})</span><span>${fmt(s.pnlUsdt, 2)}</span></div>
                ))}
                {auto.scorecard.throttledSymbols.length > 0 && (
                  <div className="pt-1 text-amber-300">Throttled: {auto.scorecard.throttledSymbols.map(x => `${x.symbol} (PF ${x.profitFactor})`).join(', ')}</div>
                )}
              </div>
              <div className="space-y-0.5">
                <div className="font-black text-slate-300">Shadow Gate Hit-Rates</div>
                {auto.scorecard.shadowGates.slice(0, 6).map(g => (
                  <div key={g.filter} className="flex justify-between gap-2 text-slate-400">
                    <span className="truncate">{g.filter}</span>
                    <span className={g.blockRatePct >= 20 ? 'text-amber-300' : 'text-slate-300'}>{g.wouldBlock}/{g.decisions} ({g.blockRatePct}%)</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================= linked book + events ================= */}
      <div className="mt-2 flex items-center gap-2 flex-wrap text-[10px]">
        <button onClick={() => setShowBook(s => !s)} className="font-black text-slate-300 border border-slate-500/30 rounded px-2 py-0.5 hover:border-slate-400/50">
          📒 LINKED BOOK ({auto?.openCount ?? 0} open)</button>
        <button onClick={() => setShowLog(s => !s)} className="font-black text-slate-300 border border-slate-500/30 rounded px-2 py-0.5 hover:border-slate-400/50">
          🧾 AUTO EVENTS ({auto?.events?.length ?? 0})</button>
      </div>
      {showBook && auto?.book?.length ? (
        <div className="mt-1.5 space-y-0.5">
          {auto.book.slice(0, 10).map(b => (
            <div key={`${b.paperId}-${b.symbol}`} className="flex items-center gap-1.5 text-[9px] font-mono flex-wrap">
              <span className={b.status === 'OPEN' ? 'text-emerald-300' : 'text-slate-500'}>{b.status}</span>
              <span className="font-bold text-slate-200">{b.symbol}</span>
              <span className={b.side === 'LONG' ? 'text-emerald-300' : 'text-red-300'}>{b.side}</span>
              {b.orderSide && (
                <span className={`px-1 rounded border text-[8px] font-black ${b.orderSide === 'buy' ? 'border-emerald-500/40 text-emerald-300' : 'border-rose-500/40 text-rose-300'}`}
                  title="Direction certificate: signal side → exchange order side">
                  → {b.orderSide.toUpperCase()}
                </span>
              )}
              {b.directionBlocked && <span className="px-1 rounded border border-red-500/50 bg-red-500/20 text-red-200 text-[8px] font-black">⛔ BLOCKED</span>}
              <span className="text-slate-300">{b.score} {b.tier}</span>
              <span className="text-slate-400">qty {b.qty} · risk ₹{fmt(b.riskINR, 0)}{b.ccy === 'USDT' ? ` ($${fmt(b.riskUsdt, 2)})` : ''} · e {b.ccy === 'USDT' ? '$' : '₹'}{fmt(b.entry)} · sl {fmt(b.stopLoss)}</span>
              <span className="text-slate-500">{b.holdMin}m window · {fmtAge(b.openedAt)} ago{b.closeReason ? ` · ${b.closeReason}` : ''}{b.pnl != null ? ` · ${b.ccy === 'USDT' ? '$' : '₹'}${fmt(b.pnl, 2)}` : ''}</span>
            </div>
          ))}
        </div>
      ) : null}
      {showLog && auto?.events?.length ? (
        <div className="mt-1.5 space-y-0.5">
          {auto.events.slice(0, 10).map((e, i) => (
            <div key={i} className="text-[9px] font-mono">
              <span className="text-slate-500">{fmtAge(e.at)} ago</span>{' '}
              <span className={e.kind === 'entry' ? 'text-emerald-300' : e.kind === 'time-exit' ? 'text-amber-300' : 'text-slate-400'}>[{e.kind}]</span>{' '}
              <span className="text-slate-300">{e.text}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* ================= institutional verification & execution summary ================= */}
      <div className="mt-2 text-[9px] text-slate-500 leading-relaxed">
        <div>• <b className="text-slate-400">8 Institutional Top Indicators Integrated</b>: 1. SMC (BOS/CHoCH/OB) · 2. Liquidity Sweep/Trap · 3. Volume Profile (POC/VAH/VAL) · 4. Fair Value Gap (FVG) · 5. ICT (OTE 62–79%/MSS) · 6. EMA (9/20/50/200) · 7. Supply & Demand Zones · 8. Price Action (+ Supertrend/VWAP/Ichimoku + CVD/Chandelier/TTM Squeeze).</div>
        <div>• <b className="text-slate-400">Pakka LONG/SHORT Direction Lock</b>: Deep Context TF + Action Trigger TF + 8 Institutional Pillars consensus + Liquidity Trap Veto & Supply/Demand Wall Veto — false breakout traps auto-blocked.</div>
        <div>• <b className="text-slate-400">One-Click Live Auto-Trade & Deep Monitor</b>: Full {walletDeployPct}% CoinDCX Futures Wallet deployment (<b className="text-slate-400">{activeLeverage}x wallet-tier leverage · 1% risk/trade</b>) + Full Control of CoinDCX Active Positions (Sirf Active Traded Positions) + 15s Live Signal Recheck + 5-Stage Dynamic SL Trailing & Reversal Profit-Booking until TP1/TP2.</div>
      </div>
    </div>
  );
});
