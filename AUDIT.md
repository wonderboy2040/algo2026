# Algo2026 — market feed and order-path audit

Source: https://github.com/wonderboy2040/algo2026 at abae2e53ba9f40dff31bbf625f60c0c1bff6edd1. This is a locally patched ZIP of the original full Vite/Express source plus its companion services, not a GitHub push or preconfigured trading instance. Keep backups of your configuration, keys, journals, open orders and positions. Extract into a new folder, not over a running installation. No credentials or trading state are supplied. Do not run a second trading instance against the same account.

## What changed

- CoinDCX: request the existing 100 ms sparse-snapshot path even for spot-only subscriptions. Normalize BTCUSDT / B-BTC_USDT / FUT_BTC / BTC consistently for subscription deduplication, watch sets and lookups. Reject non-finite display prices, avoid double-counting local age in legacy frames, and stop scheduled reconnects from waking a parked tab.
- Pass observed tick age to CoinDCX charts so a history refresh cannot treat an old quote as a new trade, and exclude mark-only updates from these live overlays. Normal watch-list prices and execution rules are separate.
- Chart: keep bounded, validated history for fast recent timeframe revisits while revalidating. Cancel superseded requests, avoid overlapping refreshes and retain the previous valid series with a warning on transient failures. Cached history is not a trade signal. History anchors refresh at 15/25/45/45 seconds for 5m/15m/1h/1d respectively (metals separate). Live overlays do not re-fetch the entire history on each quote.
- Added four automated regression cases and scripts/feed-audit.mjs. No risk gate, order logic, broker credentials, arming configuration, quotas or trading defaults changed.

## Observations, not a service guarantee

A 60-second public capture subscribed through the repo's cryptoStream + cxRtStream (direct mode) and liveFeed, using its createTradeBatch callback in Node. The figures below are same-key, same-source **server dispatch** gaps, not raw trades or browser latency. Local load, network and market activity vary. Timestamps use nearest-rank percentiles in ms. Repeated prices can count. Fallback/REST observations excluded here.

| symbol | source label | observations | gap p50 | gap p95 | max gap | local ingest to dispatch p95 |
|---|---|---:|---:|---:|---:|---:|
| FUT_BTC | coindcx-fut-ws | 250 | 200 | 600 | 3312 | 94 |
| FUT_ETH | coindcx-fut-ws | 294 | 200 | 402 | 3211 | 95 |
| IN_BTC | coindcx-spot-ws | 21 | 2003 | 2015 | 2018 | 98 |

Bybit and REST labels were observed separately; never assume every quote comes from CoinDCX. The spot WS book may be republished by a poll. Only four distinct spot prices appeared in the 21 WS-labelled observations. A separate 30-second public futures probe confirmed source activity. Neither probe measured authenticated SSE, order speed or execution quality. A 100 ms delivery window does NOT imply fresh exchange data every 100 ms. No synthetic market prices or high-rate REST loops were added.

NSE: no authenticated Angel One feed was available. In a network-disabled handler check with synthetic exchangeType=2 option inputs, 50 updates approximately 10 ms apart yielded six tick frames at offsets 5, 105, 207, 312, 412, 512 ms; latest LTP survived and further sends after disconnect were ignored. This tests local batching only, NOT exchange lag or actual NFO coverage.

Public history sample (single requests, milliseconds; 5m / 15m / 1h / 1d): CoinDCX B-BTC_USDT futures pcode=f 420 / 373 / 1157 / 318 (120 rows each); Yahoo ^NSEI index spot 177 / 118 / 134 / 117 (376 / 126 / 148 / 126 timestamps). Different ranges, not equivalent load. This is not option premium data. No guarantee of in-session freshness or UI render times. A separate sample powers the download page.

## Trading checks

Tests cover controlled paper-entry fixtures, stale-quote rejection, cooldowns, quotas, duplicate prevention, mocked Angel NFO entry and stop-loss handling, kill switch and live-arming guards. Disabled automation can correctly produce zero orders. A signal must qualify and pass the configured mode, session, risk, credentials and other gates. Automated tests do not establish whether your deployed instance has any active orders. No account accessed, live arming attempted, real order placed, fill confirmed or persistent broker-connected paper session verified.

## How to verify locally

1. See RUN-FIRST.md for original setup. Node 22 used here. In a fresh isolated directory: `npm ci`, `npm run build`, configure locally per .env.example, then `npm start`. Keep live arming off, use paper mode, do not import active strategy state. Verify configuration independently.
2. On your own machine with the local server running, set PORT if not 8080 and, if required, supply an authorized app session via the temporary AUDIT_SESSION environment variable, NOT broker API keys. Never share it. Run `node scripts/feed-audit.mjs 60` during trading hours; remove the temporary variable afterwards. The script issues GETs only to 127.0.0.1. It measures per-symbol/source interarrival gaps and age at send, and queries eight candle series. Smoke-tested on simulated SSE and candle responses. Nonzero exit for stream failure, insufficient activity on a desk or failed history checks; inspect individual instruments even on success. A cached snapshot may be the first observation, quiet markets produce fewer events, and time between frames is not exchange latency.
3. Confirm exact contract, expiry, strike, lot size, currency, tick age and OHLC vs broker. Inspect the NSE F&O auto status and CoinDCX MTF auto status/skip reasons in the app. Paper-test qualifying entries, stops, exits and reconnect/restart behavior. Reconcile against the broker order book before considering any live use. Do not infer profitability or readiness from tests.
4. Reproduce in a separate clean test copy without credentials: `npm ci --ignore-scripts`, `npm run typecheck`, `npm run lint`, `npm run check:version`, `npm test -- --fileParallelism --maxWorkers=5`, `npm run build`, `npm run check:routes`. See audit-results.json for suite counts. Root production npm audit returned zero known advisories during this check; no blanket security claim for other services or transitive dev tools.
