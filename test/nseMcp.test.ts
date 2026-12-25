// NSE MCP client — pure logic tests (no network).
import { describe, it, expect } from 'vitest';
import { fetchNseMcpDaily, fetchNseMcpLiveIndex, nseMcpProbe, NSE_MCP_INDEX_NAME } from '../server/ai/nseMcp.js';

describe('nseMcp', () => {
  it('index mapping: NIFTY -> NIFTY 50, SENSEX -> null (BSE)', () => {
    expect(NSE_MCP_INDEX_NAME.NIFTY).toBe('NIFTY 50');
    expect(NSE_MCP_INDEX_NAME.SENSEX).toBeNull();
  });

  it('SENSEX returns null without network (BSE index, no Bhavcopy)', async () => {
    expect(await fetchNseMcpDaily('SENSEX')).toBeNull();
  });

  it('health probe returns booleans (network may be unavailable in CI)', async () => {
    const h = await nseMcpProbe();
    expect(typeof h.bhavcopy).toBe('boolean');
    expect(typeof h.cmmkt).toBe('boolean');
    expect(typeof h.ms).toBe('number');
  });

  it('live index with bad name returns null instead of throwing', async () => {
    const out = await fetchNseMcpLiveIndex('NOPE_NOT_AN_INDEX');
    expect(out).toBeNull();
  });
});
