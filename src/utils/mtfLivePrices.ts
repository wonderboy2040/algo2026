// ============================================================
// src/utils/mtfLivePrices.ts — Domain-safe WS/SSE live price lookup & R calc
// ============================================================

export interface MtfLiveQuote {
  price: number;
  src?: string;
  ts?: number;
}

export type MtfWatchDomain = 'fut' | 'glob' | 'spot' | 'india';

export interface MtfWatchItem {
  symbol?: unknown;
  market?: unknown;
  execMarket?: unknown;
  quoteCcy?: unknown;
  ccy?: unknown;
}

/** Normalize raw board/position ticker strings (e.g. FUT_BTC, B-EIGEN_USDT, BTCINR) cleanly. */
export function normWatchSymbol(raw: unknown): string {
  let s = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/^(FUT_|GLOB_|IN_|US_)/, '')
    .replace(/^B-/, '')
    .replace(/_(USDT|USDC)$/, '');
  if (s.length > 5 && (s.endsWith('USDT') || s.endsWith('USDC'))) {
    s = s.slice(0, -4);
  } else if (s.length > 4 && s.endsWith('INR')) {
    s = s.slice(0, -3);
  }
  return s;
}

/** Determine the authoritative live feed domain for an MTF board/monitor/scan item. */
export function classifyMtfDomain(
  panelMarket: string,
  item?: MtfWatchItem | null,
): MtfWatchDomain {
  const pm = String(panelMarket || '').toUpperCase();
  const em = String(item?.execMarket || item?.market || pm).toUpperCase();
  const q = String(item?.quoteCcy || item?.ccy || '').toUpperCase();
  if (em === 'GLOBALFUTURES') return 'glob';
  if (em === 'INDIA') return 'india';
  if (q === 'INR') return pm === 'INDIA' ? 'india' : 'spot';
  if (pm === 'GLOBALFUTURES') return 'glob';
  if (pm === 'INDIA') return 'india';
  return 'fut';
}

/** Resolve live WS/SSE price using domain-prefixed keys first to avoid INR/USDT collisions. */
export function resolveMtfLivePrice(
  livePrices: Record<string, MtfLiveQuote> | undefined,
  ssePrices: Record<string, number> | undefined,
  panelMarket: string,
  item: MtfWatchItem | null | undefined,
): { price: number; src: string } | null {
  const sym = normWatchSymbol(item?.symbol);
  if (!sym) return null;
  const domain = classifyMtfDomain(panelMarket, item);
  const candidates =
    domain === 'glob'
      ? [`GLOB_${sym}`, `GLOBALFUTURES|${sym}`, sym]
      : domain === 'india'
        ? [`IN_${sym}`, `INDIA|${sym}`, sym]
        : domain === 'spot'
          ? [`IN_${sym}`, `CRYPTO|${sym}`, sym]
          : [`FUT_${sym}`, `FUTURES|${sym}`, sym];

  for (const key of candidates) {
    const q = livePrices?.[key];
    if (q && Number(q.price) > 0) {
      return { price: Number(q.price), src: q.src || 'ws' };
    }
    const px = ssePrices?.[key];
    if (px != null && Number(px) > 0) {
      return { price: Number(px), src: 'sse-ws' };
    }
  }
  return null;
}

/** Compute real-time R-multiple from live WS LTP without masking missing SL/entry. */
export function computeLiveTradeR(
  side: string | null | undefined,
  entry: number | null | undefined,
  initialSl: number | null | undefined,
  livePrice: number | null | undefined,
  fallbackR = 0,
): number {
  const e = Number(entry);
  const sl = Number(initialSl);
  const px = Number(livePrice);
  if (!(e > 0) || !(sl > 0) || !(px > 0)) return fallbackR;
  const risk = Math.abs(e - sl);
  if (!(risk > 0)) return fallbackR;
  const signedMove = String(side || '').toUpperCase() === 'SHORT' ? (e - px) : (px - e);
  return Math.round((signedMove / risk) * 100) / 100;
}
