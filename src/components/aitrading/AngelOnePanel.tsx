// ============================================================
// src/components/aitrading/AngelOnePanel.tsx — v21.53 ANGEL ONE
// ------------------------------------------------------------
// Mirrors `market-lab-main`'s Angel One SmartAPI + WebSocket 2.0
// setup directly inside both `NseFnoTab` and `OrderConsole`:
//   • 4-box connect form: API Key, Client Code, MPIN, TOTP Secret
//   • Real Angel One SmartAPI login verification before saving
//   • 1-click Import for `market-lab-main/data/settings.json`
//   • Live WebSocket 2.0 mode toggle (ANGEL REAL-TIME 4Hz vs FREE)
//   • Optional India LIVE arming bar (typed "LIVE") when used in
//     OrderConsole
// ============================================================

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Wifi, Upload, KeyRound, ShieldAlert } from 'lucide-react';
import { apiFetch, getProxyBase } from '../../utils/api';
import type { AngelOneStatus } from './types';

interface Props {
  status: AngelOneStatus | null;
  busy?: boolean;
  compact?: boolean;
  showIndiaArming?: boolean;
  indiaMode?: 'paper' | 'live';
  onSaveConfig?: (patch: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>;
  onRefresh: () => void;
}

export const AngelOnePanel = memo(function AngelOnePanel({
  status,
  busy = false,
  compact = false,
  showIndiaArming = false,
  indiaMode,
  onSaveConfig,
  onRefresh,
}: Props) {
  const [apiKey, setApiKey] = useState('');
  const [clientCode, setClientCode] = useState('');
  const [mpin, setMpin] = useState('');
  const [totpSecret, setTotpSecret] = useState('');
  const [phrase, setPhrase] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const connected = !!status?.connected;
  const feedMode = status?.mode || 'free';
  const feedState = status?.state || 'free';
  const isLiveWs = connected && feedMode === 'angel' && feedState === 'live';

  const flash = useCallback((ok: boolean, text: string) => {
    setMsg({ ok, text });
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setMsg(null), 6000);
  }, []);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const handleConnect = async () => {
    setLocalBusy(true);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/angel/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: apiKey.trim(),
          clientCode: clientCode.trim(),
          mpin: mpin.trim(),
          totpSecret: totpSecret.trim(),
          mode: 'angel',
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const j = await r.json().catch(() => ({ ok: false, error: 'Bad server reply' }));
      if (!r.ok || !j.ok) {
        flash(false, `⛔ ${j.error || 'Angel One login failed'}`);
      } else {
        flash(true, `✅ Angel One SmartAPI connected (${j.clientCode}) — WS 2.0 real-time starting`);
        setApiKey('');
        setClientCode('');
        setMpin('');
        setTotpSecret('');
        setShowForm(false);
        onRefresh();
      }
    } catch (e) {
      flash(false, `⛔ ${e instanceof Error ? e.message : 'Connect error'}`);
    } finally {
      setLocalBusy(false);
    }
  };

  const handleImportSettings = async (file: File) => {
    setLocalBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const r = await apiFetch(`${getProxyBase()}/api/ai/angel/import-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
        signal: AbortSignal.timeout(30_000),
      });
      const j = await r.json().catch(() => ({ ok: false, error: 'Invalid response' }));
      if (!r.ok || !j.ok) {
        flash(false, `⛔ ${j.error || 'Import failed'}`);
      } else {
        flash(true, `✅ Imported Angel One settings (${j.clientCode}) — WebSocket 2.0 live`);
        setShowForm(false);
        onRefresh();
      }
    } catch (e) {
      flash(false, `⛔ Import failed: ${e instanceof Error ? e.message : 'Invalid JSON'}`);
    } finally {
      setLocalBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSetMode = async (mode: 'angel' | 'free') => {
    setLocalBusy(true);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/angel/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
        signal: AbortSignal.timeout(15_000),
      });
      const j = await r.json().catch(() => ({ ok: false, error: 'Failed' }));
      if (!r.ok || !j.ok) flash(false, `⛔ ${j.error || 'Mode change failed'}`);
      else {
        flash(true, mode === 'angel' ? '⚡ Angel One WebSocket 2.0 REAL-TIME ON' : 'Switched feed to FREE delayed data');
        onRefresh();
      }
    } finally {
      setLocalBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setLocalBusy(true);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/angel/disconnect`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
      });
      const j = await r.json().catch(() => ({ ok: false }));
      flash(j.ok, j.ok ? 'Angel One keys removed & feed stopped' : 'Disconnect failed');
      onRefresh();
    } finally {
      setLocalBusy(false);
    }
  };

  const handleResync = async () => {
    setLocalBusy(true);
    try {
      const r = await apiFetch(`${getProxyBase()}/api/ai/angel/resync`, {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
      });
      const j = await r.json().catch(() => ({ ok: false }));
      if (r.ok && j?.ok) {
        flash(true, `⚡ Re-synced Angel One WS 2.0 + ${j.updated || 0} option quote(s) refreshed`);
        onRefresh();
      } else {
        flash(false, `⛔ ${j?.reason || j?.error || 'Re-sync failed'}`);
      }
    } catch (e) {
      flash(false, `⛔ ${e instanceof Error ? e.message : 'Re-sync failed'}`);
    } finally {
      setLocalBusy(false);
    }
  };

  const allBusy = busy || localBusy;
  const formVisible = !connected || showForm;
  const indiaArmed = indiaMode === 'live';

  return (
    <div className="quantum-panel rounded-2xl p-4 space-y-3 border border-cyan-500/20" aria-label="Angel One SmartAPI broker panel">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs font-black text-slate-100 flex items-center gap-1.5">
          <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
          INDIA BROKER &amp; REAL-TIME FEED — ANGEL ONE SMARTAPI
        </span>
        <span className={`px-2 py-0.5 rounded-lg text-[10px] font-mono font-black border flex items-center gap-1 ${
          isLiveWs
            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
            : connected
              ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
              : 'bg-slate-700/40 text-slate-400 border-white/10'
        }`}>
          <Wifi className={`w-3 h-3 ${isLiveWs ? 'animate-pulse text-emerald-400' : ''}`} />
          {isLiveWs
            ? `WS 2.0 LIVE · ${(status?.ticks || 0).toLocaleString('en-IN')} ticks · ${(status?.optionTicks || 0).toLocaleString('en-IN')} Opt · ${status?.subscribed || 0} syms`
            : connected
              ? `${feedMode.toUpperCase()} · ${feedState.toUpperCase()}${status?.clientCode ? ` · ${status.clientCode}` : ''}`
              : 'NOT CONNECTED'}
        </span>
        {(status?.error || status?.optionRefresh?.lastErr) && (
          <span className="text-[10px] font-mono text-amber-300 truncate max-w-xs" title={status?.error || status?.optionRefresh?.lastErr || ''}>
            ⚠ {status?.error || status?.optionRefresh?.lastErr}
          </span>
        )}
        {status?.scrips && (status.scrips.fnoContracts > 0 || status.scrips.equities > 0) && (
          <span className="text-[10px] font-mono text-slate-500 ml-auto">
            OpenAPIScripMaster: {status.scrips.fnoContracts.toLocaleString('en-IN')} F&amp;O · {status.scrips.equities.toLocaleString('en-IN')} EQ
          </span>
        )}
      </div>

      {msg && (
        <div className={`px-3 py-1.5 rounded-xl text-[11px] font-mono font-bold border ${
          msg.ok ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30' : 'bg-red-500/15 text-red-200 border-red-500/30'
        }`}>
          {msg.text}
        </div>
      )}

      {connected && (
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex rounded-xl bg-black/40 p-1 border border-white/10 text-[11px] font-mono">
            <button
              onClick={() => handleSetMode('angel')}
              disabled={allBusy}
              className={`px-2.5 py-1 rounded-lg font-black cursor-pointer ${
                feedMode === 'angel' ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/40' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              ⚡ Angel WS Real-Time (4Hz)
            </button>
            <button
              onClick={() => handleSetMode('free')}
              disabled={allBusy}
              className={`px-2.5 py-1 rounded-lg font-black cursor-pointer ${
                feedMode === 'free' ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Free Public Poll
            </button>
          </div>
          <button
            onClick={() => setShowForm(s => !s)}
            className="quantum-btn-ghost px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer"
          >
            {showForm ? 'Hide Keys' : 'Update Keys'}
          </button>
          <button
            onClick={handleResync}
            disabled={allBusy}
            title="Re-subscribe NIFTY/SENSEX weekly NFO+BFO option tokens & force SmartAPI LTP refresh"
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-400/35 cursor-pointer disabled:opacity-50"
          >
            Re-Sync Feed
          </button>
          <button
            onClick={handleDisconnect}
            disabled={allBusy}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-300 border border-white/10 cursor-pointer"
          >
            Disconnect
          </button>
          <span className="text-[10px] font-mono text-slate-500">
            Client: <b className="text-slate-300">{status?.clientCode}</b> · Real-time NFO/BFO ticks + SmartAPI F&amp;O orders
          </span>
        </div>
      )}

      {formVisible && (
        <div className="space-y-2.5 bg-black/25 rounded-xl p-3 border border-white/5">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="text-[9px] text-slate-400 font-black tracking-wider block mb-1">API KEY (My Apps)</label>
              <input
                type="password"
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                placeholder="SmartAPI key"
                autoComplete="new-password"
                className="quantum-input px-2.5 py-1.5 rounded-lg text-[11px] font-mono w-full"
              />
            </div>
            <div>
              <label className="text-[9px] text-slate-400 font-black tracking-wider block mb-1">CLIENT CODE</label>
              <input
                type="text"
                value={clientCode}
                onChange={e => setClientCode(e.target.value.toUpperCase())}
                placeholder="e.g. A123456"
                autoComplete="off"
                className="quantum-input px-2.5 py-1.5 rounded-lg text-[11px] font-mono w-full uppercase"
              />
            </div>
            <div>
              <label className="text-[9px] text-slate-400 font-black tracking-wider block mb-1">MPIN</label>
              <input
                type="password"
                value={mpin}
                onChange={e => setMpin(e.target.value)}
                placeholder="4-digit MPIN"
                inputMode="numeric"
                autoComplete="new-password"
                className="quantum-input px-2.5 py-1.5 rounded-lg text-[11px] font-mono w-full"
              />
            </div>
            <div>
              <label className="text-[9px] text-slate-400 font-black tracking-wider block mb-1">TOTP SECRET (Base32)</label>
              <input
                type="password"
                value={totpSecret}
                onChange={e => setTotpSecret(e.target.value)}
                placeholder="key under QR code"
                autoComplete="new-password"
                className="quantum-input px-2.5 py-1.5 rounded-lg text-[11px] font-mono w-full"
              />
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleConnect}
              disabled={allBusy || !apiKey.trim() || !clientCode.trim() || !mpin.trim() || !totpSecret.trim()}
              className="px-3 py-1.5 rounded-lg text-[11px] font-black bg-cyan-500/25 hover:bg-cyan-500/35 text-cyan-100 border border-cyan-400/40 disabled:opacity-40 cursor-pointer"
            >
              {localBusy ? 'Verifying Login...' : '⚡ Test & Connect Angel One'}
            </button>

            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={e => {
                const f = e.target.files?.[0];
                if (f) handleImportSettings(f);
              }}
            />
            <button
              onClick={() => fileRef.current?.click()}
              disabled={allBusy}
              className="quantum-btn-ghost px-3 py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1.5 cursor-pointer"
              title="Import market-lab-main/data/settings.json directly"
            >
              <Upload className="w-3.5 h-3.5" />
              Import market-lab settings.json
            </button>

            {!compact && (
              <span className="text-[10px] font-mono text-slate-500">
                Uses SmartAPI login + TOTP (verified live before saving; encrypted server-side)
              </span>
            )}
          </div>
        </div>
      )}

      {showIndiaArming && onSaveConfig && (
        <div className="flex items-center gap-2 flex-wrap bg-black/25 rounded-xl px-3 py-2.5 border border-white/5">
          <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black border flex items-center gap-1 ${
            indiaArmed ? 'bg-red-500/15 text-red-300 border-red-500/40 animate-pulse' : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
          }`}>
            {indiaArmed ? <><ShieldAlert className="w-3 h-3" /> INDIA LIVE ARMED (ANGEL ONE)</> : '🧪 INDIA PAPER MODE'}
          </span>
          {!indiaArmed ? (
            <div className="flex gap-1.5 items-center">
              <input
                value={phrase}
                onChange={e => setPhrase(e.target.value)}
                placeholder="type LIVE"
                className="quantum-input px-3 py-1.5 rounded-lg text-[11px] font-mono w-28"
                aria-label="India LIVE confirmation phrase"
              />
              <button
                onClick={async () => {
                  const r = await onSaveConfig({ indiaMode: 'live', liveConfirmPhrase: phrase });
                  flash(r.ok, r.ok ? '🔴 India LIVE armed — Angel One SmartAPI par real orders active' : `⛔ ${r.error}`);
                  setPhrase('');
                }}
                disabled={allBusy || !connected || phrase.trim().toUpperCase() !== 'LIVE'}
                title={connected ? 'Typed LIVE required' : 'Connect Angel One first'}
                className="px-3 py-1.5 rounded-lg text-[11px] font-black bg-red-600/80 text-white hover:bg-red-600 disabled:opacity-40 cursor-pointer"
              >
                ⚡ ARM INDIA LIVE
              </button>
            </div>
          ) : (
            <button
              onClick={async () => {
                const r = await onSaveConfig({ indiaMode: 'paper' });
                flash(r.ok, r.ok ? 'India disarmed to paper' : `⛔ ${r.error}`);
              }}
              disabled={allBusy}
              className="px-3 py-1.5 rounded-lg text-[11px] font-black bg-slate-700 text-slate-200 hover:bg-slate-600 cursor-pointer"
            >
              ✋ Disarm India
            </button>
          )}
          <span className="text-[9px] font-mono text-slate-500">STRONG signals only · 09:30–15:00 · 15:15 IST square-off</span>
        </div>
      )}
    </div>
  );
});
