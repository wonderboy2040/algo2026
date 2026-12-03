# E:\algo — full-site code recheck (goldfish-isolated, read-only reviewers + self-verified)

Scope: the highest-risk areas this session touched (live execution, stale-board/forming-bar,
pre-TP1 trail math, new modules, frontend/stream). NOT a re-read of all 700+ files — the
5524-test suite already covers broad green; reviewers target real-money + changed surface.

Severity key: 🔴 blocker · 🟡 major · 🟢 nit / observation.
Only CONFIRMED (traced) and plausible (inferred) findings below; each was re-verified before
any fix. Safety-rail rule (operator standing decision) held throughout.

---

## Scope: frontend + stream (reviewer: goldfish)
- 🟢 `MTFDualBoardPanel.tsx` sseSymKey: `.sort().slice(0,24)` is safe TODAY (board capped at
  6 rows → union ≤8) but a future board-cap raise >24 would let a core-4 symbol sort into the
  tail and silently drop off the fast SSE watch. **FIXED this session** → core-safe cut
  (non-core capped to 24, the 4 core symbols always retained).
- ✅ Open auto-trades stay pinned into the 15s recheck watch independently of the core-4
  allow-list (`signalRecheck.js` `getActiveAutoTradesDeepMonitor` loop has no `_isWatchSymbol`
  filter) — a live XRP/SOL auto-trade still gets monitored to exit.
- ✅ `tickGate.js` precedence is `fast ? (hot ? 5s : 15s) : 45s`; a hot key NOT in fastKeys
  (an equity IN_ / a GLOB_ the client didn't subscribe) inherits nothing from hot — correct.
- ✅ `mtfDualBoard.test.ts` 37/37 green; `index.css` is not text-pinned by any test.

## Scope: pre-TP1 trail / exit math (self-verified, widened constants)
- ✅ No-loss floor holds: `candidate = max(noLossSl, trailSl, profitLockSl)`; `noLossSl`
  (fee-breakeven + buffer) is always in the max → stop never trails back below fee-breakeven.
- ✅ Ratchet-only holds: applied stop only replaces `currentSl` when strictly greater; a later
  lower peak gives smaller terms but `noLossSl` stays in the max → carried stop is monotone
  non-decreasing (LONG). Cannot loosen.
- ✅ `would_cross_ltp` guard intact; wider giveback reduces at/through-LTP churn.
- 🟢 Observation: at the lowest early peaks (0.45–1.0R) the *softened* profit-lock floor can
  sit below `noLossSl`, so the "progressive lock" is decorative in that band (the no-loss floor
  dominates). Harmless — still no-loss, and it is the intended "give the runner room" behavior.
  No fix needed.
- Verified against the real XAG replay: new trail held to ~45.70 (exited 45.70 vs the old
  45.61 early-stop), booking more of the 45.82 run.

## Scope: live execution (goldfish reviewer → verified + 3 fixes applied)
All 4 findings verified against the code before acting (subagent claims are not authority).

- 🟡 **F2 flip-reverse leverage parity** (mtfAutoLink.js:3755) — CONFIRMED bug: the UC
  stop-reversal re-entry used only the wallet-tier leverage, so a 20x BTC / 50x XAU entry
  was reversed into a much smaller 10x/5x position the monitor/journal never expected.
  **FIXED** — the flip path now rides `symbolLeverageFor(cfg, sym)` like the main entry
  (non-core → null → wallet-tier, unchanged). Rail-preserving.
- 🟡 **F3 config-revert race** (mtfAutoLink.js:3947) — CONFIRMED: a live→paper save POSTed
  mid-tick replaced the in-memory config, but the in-flight tick still fired its live order.
  **FIXED** — added a config-generation fence (`loadMtfAutoConfig() !== cfg`) at BOTH live
  dispatch sites (main entry ~5742 + flip-reverse ~3804). Only-ever-stops guard: a mid-tick
  save can now abort a live dispatch, never create one; the next tick re-evaluates cleanly.
- 🟡 **F1 silent leverage clamp** (futures.js:2899) — the clamp itself is a SAFETY RAIL
  (never exceed the instrument ceiling) and is KEPT. The defect was that a downgrade
  (e.g. XAU 50x requested but the meta fell back to static 10x → placed at 10x) was SILENT.
  **FIXED** — now surfaces `leverageFitted: {requested, applied, capSource}` on the result
  only when the applied lev < requested. Did NOT fire a doomed order at the raw value
  (that would drop the rail); did NOT loosen the clamp.
- 🟢 **F4 multi-trade executor lock** (futures.js:3069) — NOT a defect: with
  `multiTradeMode=true` the engine bypasses its own 1-session lock but the executor still
  applies it for non-metals (metals get the `allowConcurrentGroup` waiver by design).
  Same-pair duplicate guards confirmed intact (3055/3069/3118 + idempotency 2685). Left as-is
  (intended metals-only concurrency). Noted for logging parity only.

Directly-affected suites green: ucFlipReverse21238 + mtfAutoLink + mtfAutoApiHonesty = 87/87.
Executor-pinning suites (liveRecheck212310, orderHygieneR1, v2122, recheck212315, mtfAutoPhase0,
signalFidelity) running as the regression gate.

## Scope: new modules (symbolProfiles / optionsFlow) — CLEAN (no fix needed)
- ✅ profileEntryBoost is bounded ≤+2 on every return path and is added BEFORE the lane's
  cap-clamp, so the 85 cap still wins. Returns 0 for non-core symbols (SOL/XRP/etc.).
- ✅ optimizeTpTargets cannot produce t1 < entry (LONG) / t1 > entry (SHORT), cannot sit
  below the fee-breakeven floor, and returns applied:false on incomplete inputs (no bad
  number leaks into execution). Execution override at mtfAutoLink.js re-anchors to the live
  LTP, not a stale plan entry.
- ✅ optionsFlow degrades honestly: null/NaN factors renormalize OUT of the composite, and a
  data-free desk returns dataStatus "no-data" + null score (not a 0 that reads as "0%").
  GEX/PCR/IV are real computed inputs, not placeholders. OptionsDeskPanel surfaces dataStatus
  so a partial score isn't over-read as a win-rate.

## Scope: forming-bar / cxWsCandles fallback — 1 test-gap fixed, 3 documented
- ✅ Cross-domain: liveFeed key is exactly `FUT_${base}`; India reads `IN_`, GLOB rides the
  `IN_` path — a crypto tick can't reach another domain. WS-book tick cleanly subordinate to
  the fallback (fallback only fires when the book has no usable LTP). Empty book → safe
  `undefined` → price 0 → falls to the liveFeed leg. Confirmed.
- ✅ 0-volume rolled bar: no NaN/DIV0 anywhere — every candle-volume indicator (OBV, MFI,
  VWAP, CVD, avgVolume20) is `||0`/`>0` guarded; relVolume is quote-based (unaffected); the
  MTF-6 vote path is volume-free. Documented, accepted tradeoff. No fix.
- ✅ Roll-stamp (single-step past the anchor's last bar): no duplicate-time bar, no 1-bar
  gap, no resampling break — reads always restart from the RAW cache. Self-heals on next
  REST anchor. No fix.
- 🟢 **Test gap FIXED** — the liveFeed leg's cross-domain isolation + the receivedAt-fallback
  branch (cxWsCandles.js:244) were un-pinned. Added 2 regression pins to
  test/cxWsCandles.test.ts (now 32/32). No production-code change.
- 🟢 GLOB coverage (subagent "plausible" note): NOT a real gap — GLOBALFUTURES rows strip
  `GLOB_` and ride the India (`IN_`) overlay path, so they already get the liveFeed
  fallback. Documented, no action.

---
## Consolidated — all 5 scopes verified against code before any fix
Fixes applied this recheck (all rail-preserving / additive):
1. `MTFDualBoardPanel.tsx` — core-safe SSE cut (core-4 never dropped past a 24-row cap).
2. `mtfAutoLink.js:3755` — flip-reverse now rides the per-symbol leverage map (parity).
3. `mtfAutoLink.js` — config-generation fence at BOTH live-dispatch sites (mid-tick save
   can now abort, never add, a live order).
4. `futures.js:2899` — leverage clamp kept as a safety rail; made non-silent via
   `leverageFitted` telemetry on the result.
5. `test/cxWsCandles.test.ts` — 2 new pins (cross-domain + receivedAt fallback).
Known/accepted (no fix): 0-volume last-bar (documented tradeoff), GLOB rides IN_ path,
multi-trade executor lock (intended metals-only concurrency).

Regression gates green: 5524/5524 full suite; ucFlipReverse+mtfAutoLink+mtfAutoApiHonesty
87/87; executor-pinning suites 155/155; cxWsCandles 32/32.
