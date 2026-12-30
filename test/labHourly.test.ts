import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// labHourly is a thin orchestration module; its pure gates (enabled
// flag, disabled-run short-circuit, status shape) are unit-tested here
// without invoking the network backtest runners.

vi.mock('../server/ai/cryptoBacktest.js', () => ({
  runAllCryptoLab: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../server/ai/fnoBacktest.js', () => ({
  runFnoBacktest: vi.fn(async () => ({ ok: true })),
  FNO_BACKTEST_SYMBOLS: ['NIFTY', 'SENSEX'],
}));
vi.mock('../server/ai/labFeedback.js', () => ({
  ingestCoindcxOutcomes: vi.fn(() => ({ ingested: 0 })),
  ingestFnoOutcomes: vi.fn(() => ({ ingested: 0 })),
}));

import { labHourlyEnabled, runLabHourly, labHourlyStatus } from '../server/ai/labHourly.js';

describe('labHourly gates', () => {
  const orig = process.env.LAB_HOURLY;

  beforeEach(() => {
    delete process.env.LAB_HOURLY;
  });
  afterEach(() => {
    if (orig === undefined) delete process.env.LAB_HOURLY;
    else process.env.LAB_HOURLY = orig;
  });

  it('enabled by default and when set to 1/on/true', () => {
    expect(labHourlyEnabled()).toBe(true);
    process.env.LAB_HOURLY = '1';
    expect(labHourlyEnabled()).toBe(true);
    process.env.LAB_HOURLY = 'on';
    expect(labHourlyEnabled()).toBe(true);
    process.env.LAB_HOURLY = '0';
    expect(labHourlyEnabled()).toBe(false);
    process.env.LAB_HOURLY = 'off';
    expect(labHourlyEnabled()).toBe(false);
  });

  it('runLabHourly short-circuits when disabled', async () => {
    process.env.LAB_HOURLY = '0';
    expect(await runLabHourly()).toEqual({ skipped: true, reason: 'LAB_HOURLY off' });
  });

  it('labHourlyStatus reports enabled + desk slots', () => {
    const st = labHourlyStatus();
    expect(typeof st.enabled).toBe('boolean');
    expect('fno' in st).toBe(true);
    expect('coindcx' in st).toBe(true);
  });
});
