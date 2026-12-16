// ============================================================
// src/utils/soundAlert.ts — WebAudio Signal Chime Helper
// ------------------------------------------------------------
// Plays a crisp, pleasant chime when a STRONG or ELITE setup
// appears on the NSE F&O Strong Trade Board. Safe in SSR,
// headless tests, and autoplay-restricted browsers.
// ============================================================

const STORAGE_KEY = 'nse_fno_sound_enabled';

let _audioCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!_audioCtx) {
    try {
      _audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return _audioCtx;
}

export function getFnoSoundEnabled(): boolean {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return v == null ? true : v !== '0' && v !== 'false';
  } catch {
    return true;
  }
}

export function setFnoSoundEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

export function unlockAudioContext(): void {
  const ctx = getCtx();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
}

/**
 * Plays a distinct multi-tone chime for STRONG vs ELITE F&O signals.
 * Returns true if audio scheduling ran cleanly, false when unavailable/blocked.
 */
export function playStrongSignalChime(tier: 'STRONG' | 'ELITE' = 'STRONG'): boolean {
  const ctx = getCtx();
  if (!ctx) return false;
  try {
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime + 0.01;
    const notes = tier === 'ELITE'
      ? [
          { freq: 987.77, start: 0, dur: 0.14, peak: 0.16 },     // B5
          { freq: 1318.51, start: 0.11, dur: 0.22, peak: 0.18 }, // E6
          { freq: 1567.98, start: 0.24, dur: 0.28, peak: 0.15 }, // G6
        ]
      : [
          { freq: 880.0, start: 0, dur: 0.15, peak: 0.15 },      // A5
          { freq: 1174.66, start: 0.12, dur: 0.24, peak: 0.16 }, // D6
        ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = tier === 'ELITE' ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}
