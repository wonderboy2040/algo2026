// test/angelHistoricalGuard.test.ts — Angel One historical rate-limit guard.
// The 403 "exceeding access rate" from SmartAPI must trip a cooldown so
// concurrent desks fail fast instead of hammering the API, and identical
// in-flight requests must collapse to one upstream call.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('ws', () => ({ default: class {} }));
vi.mock('../server/liveFeed.js', () => ({ setTick: () => {} }));
vi.mock('../server/lib/store.js', () => ({
  // Saved creds take precedence over the VITEST env guard in angelCreds().
  loadJSON: (path: string) => (path === 'mcp-angelone.json'
    ? { apiKey: 'test-key', clientCode: 'AAAD683294', mpin: '123456', totpSecret: 'JBSWY3DPEHPK3PXP', mode: 'angel' }
    : null),
  saveJSON: () => {},
}));

import {
  angelHistorical, angelHistoricalSingleFlight, angelHistoricalThrottled,
  angelHistoricalCooldownSecs, __clearAngelHistoricalGuardForTests,
  angelPrivate, normalizeAngelOrderIds,
} from '../server/ai/angelOne.js';

type FetchMock = ReturnType<typeof vi.fn>;

describe('angelHistorical guard', () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    __clearAngelHistoricalGuardForTests();
    vi.restoreAllMocks();
    // Login succeeds (200 + tokens), every other API call returns the
    // Angel 403 rate-limit body the guard must detect.
    fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/loginByPassword')) {
        return { ok: true, status: 200, json: async () => ({ status: true, data: { jwtToken: 'jwt', feedToken: 'ft', refreshToken: 'rt' } }), text: async () => '' };
      }
      return { ok: false, status: 403, json: async () => null, text: async () => JSON.stringify({ status: false, message: 'Access denied because of exceeding access rate' }) };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('403 rate-limit trips cooldown; subsequent calls fail fast with 429 and no fetch', async () => {
    await expect(angelHistorical('/rest/secure/angelbroking/historical/v1/getCandleData', { body: { a: 1 } }))
      .rejects.toMatchObject({ status: 403 });
    expect(angelHistoricalThrottled()).toBe(true);
    expect(angelHistoricalCooldownSecs()).toBeGreaterThan(0);
    const calls = fetchMock.mock.calls.length;
    await expect(angelHistorical('/rest/secure/angelbroking/historical/v1/getCandleData', { body: { a: 2 } }))
      .rejects.toMatchObject({ status: 429 });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('HTTP 200 success:false envelope (e.g. AG7002 unregistered IP) throws instead of returning empty data', async () => {
    // Live 2026-12-24: placeOrder answered 200 + success:false + data:"" —
    // angelPrivate only checked status:false, so the broker IP error was
    // swallowed and the caller saw a phantom "no order id" instead.
    const envelope = { success: false, message: '223.181.113.192 is not a registered IP, please check your registered IP.', errorCode: 'AG7002', data: '' };
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/loginByPassword')) {
        const login = { status: true, data: { jwtToken: 'jwt', feedToken: 'ft', refreshToken: 'rt' } };
        return { ok: true, status: 200, json: async () => login, text: async () => JSON.stringify(login) };
      }
      // angelPrivate reads text() first and JSON-parses it — json() is never called.
      return { ok: true, status: 200, json: async () => envelope, text: async () => JSON.stringify(envelope) };
    });
    await expect(angelPrivate('/rest/secure/angelbroking/order/v1/placeOrder', { method: 'POST', body: { a: 1 } }))
      .rejects.toMatchObject({ status: 200 });
    await expect(angelPrivate('/rest/secure/angelbroking/order/v1/placeOrder', { method: 'POST', body: { a: 1 } }))
      .rejects.toThrow(/not a registered IP/);
  });

  it('normalizeAngelOrderIds accepts snake_case and camelCase placeOrder ids', () => {
    expect(normalizeAngelOrderIds({ orderid: '12345', uniqueorderid: 'U1' })).toEqual({ orderId: '12345', uniqueOrderId: 'U1' });
    expect(normalizeAngelOrderIds({ orderId: '678', uniqueOrderId: 'U2' })).toEqual({ orderId: '678', uniqueOrderId: 'U2' });
    expect(normalizeAngelOrderIds('')).toEqual({ orderId: null, uniqueOrderId: null });
    expect(normalizeAngelOrderIds(null)).toEqual({ orderId: null, uniqueOrderId: null });
  });

  it('identical concurrent single-flight calls share one upstream fetch', async () => {
    const p1 = angelHistoricalSingleFlight('/x', { body: { strike: 1 } });
    const p2 = angelHistoricalSingleFlight('/x', { body: { strike: 1 } });
    expect(p1).toBe(p2);
    await expect(p1).rejects.toMatchObject({ status: 403 });
    await expect(p2).rejects.toMatchObject({ status: 403 });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
  });
});
