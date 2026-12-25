// ============================================================
// test/squeezeFreshReleaseV21542.test.ts — v21.54.2 SQUEEZE LAG FIX
// ------------------------------------------------------------
// Pehle ttmSqueeze.squeezeFired sirf `!squeezeOn && |mom| > 0.25*ATR` tha
// — squeeze band hone ke baad har bar true rehta tha (BB/KC hamesha
// phir se wide hote hain), isliye board par 5/6 rows par stale
// "Squeeze Breakout" bonus milta tha jabki state EXHAUSTION hota tha.
// Ab sirf fresh release (pichli bar squeeze ON + is bar release +
// momentum accelerate) count hota hai; stale release flag alag se
// squeezeReleaseStale me rehta hai.
// ============================================================
import { describe, it, expect } from 'vitest';
import { ttmSqueeze } from '../server/ai/lib/indicators.js';

function flatBars(n: number, start = 100) {
  return Array.from({ length: n }, (_, i) => ({
    time: i * 300_000, open: start, high: start + 0.2, low: start - 0.2, close: start, volume: 100,
  }));
}

describe('ttmSqueeze fresh-release (v21.54.2)', () => {
  it('flat series: squeezeOn true, squeezeFired false', () => {
    const sq = ttmSqueeze(flatBars(40));
    expect(sq?.squeezeOn).toBe(true);
    expect(sq?.squeezeFired).toBe(false);
    expect(sq?.squeezeReleaseStale).toBe(false);
  });

  it('first release bar (still inside KC): no fire yet', () => {
    const bars = flatBars(40).concat([
      { time: 40 * 300_000, open: 100, high: 101.5, low: 99.9, close: 101.4, volume: 500 },
    ]);
    const sq = ttmSqueeze(bars);
    expect(sq?.squeezeFired).toBe(false);
  });

  it('second release bar (BB exits KC, momentum accelerating): fresh fire', () => {
    const bars = flatBars(40).concat([
      { time: 40 * 300_000, open: 100, high: 101.5, low: 99.9, close: 101.4, volume: 500 },
      { time: 41 * 300_000, open: 101.4, high: 102.2, low: 101.2, close: 102.0, volume: 400 },
    ]);
    const sq = ttmSqueeze(bars);
    expect(sq?.squeezeOn).toBe(false);
    expect(sq?.squeezeFired).toBe(true);
    expect(sq?.squeezeReleaseStale).toBe(false);
  });

  it('third bar after release: stale, no fire', () => {
    const bars = flatBars(40).concat([
      { time: 40 * 300_000, open: 100, high: 101.5, low: 99.9, close: 101.4, volume: 500 },
      { time: 41 * 300_000, open: 101.4, high: 102.2, low: 101.2, close: 102.0, volume: 400 },
      { time: 42 * 300_000, open: 102, high: 102.6, low: 101.9, close: 102.5, volume: 300 },
    ]);
    const sq = ttmSqueeze(bars);
    expect(sq?.squeezeFired).toBe(false);
    expect(sq?.squeezeReleaseStale).toBe(true);
  });

  it('long trend after release: never fires again (old bug was always true)', () => {
    const bars = flatBars(40).concat(Array.from({ length: 12 }, (_, i) => ({
      time: (40 + i) * 300_000, open: 100 + i * 0.5, high: 100.6 + i * 0.5, low: 99.9 + i * 0.5, close: 100.5 + i * 0.5, volume: 200,
    })));
    expect(ttmSqueeze(bars)?.squeezeFired).toBe(false);
  });
});
