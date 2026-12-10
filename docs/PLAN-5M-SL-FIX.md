# PLAN — 5m desk ka SL-hit problem: root cause + implementation plan

**Date:** 2026-12-08 · **Scope:** SmartAI Pro MTF Auto (CoinDCX desk) · **Mode:** PAPER only
**Evidence base:** 27 closed book trades (Dec 8, 14:57 IST snapshot) + `scripts/mtf-accuracy-lab.mjs` run (30 days, 9 symbols, Yahoo 5m/15m/1h/1d)
**Guardrail:** is plan ka koi bhi step LIVE order, START LIVE, ya real funds ko touch nahi karta. Sab kuch paper + config par.

---

## 0. TL;DR

| # | Finding (measured) | Number |
|---|---|---|
| 1 | Book ka poora nuksaan 6 trades se aaya jo **0.8–3.9 second** me band hue | −10.17R / −₹69 |
| 2 | Un 6 ke bina poora book profit me hota | **+2.95R** |
| 3 | Asli `SL_HIT` sirf 1 trade tha — "95% SL hit" literally galat hai | 1/27 = 3.7% |
| 4 | `PAKKA` verdict wale trades `CONFLICT` se **zyada** hare | −0.65R vs +0.49R |
| 5 | 5m → 15m/1h shift ka measured fayda | win 34.3% → **40.2%**, net −0.26R → **+0.01R** |
| 6 | "SL hit 90% kam" possible nahi — realistic target 95% → 55–65% | math §5 |

**Fix order:** F1 entry anchor (P0) → F2 geometry guard (P0) → F3 target/hold structure (P1) → F4 verdict semantics + edge gate (P1) → F5 min-loss exit recalibration (P2) → F6 mode switch + measurement.

**Phase 0 (aaj, zero code):** `mode: PRIMARY_5M → INTRADAY`, 20–30 paper trades, phir measure.

---

## 1. Evidence

### 1.1 Aapka book (27 closed, Dec 8 14:57 IST)

| Close reason | Trades | Total R | Avg R | Hold time |
|---|---|---|---|---|
| `INITIAL_SL_PROTECTIVE_EXIT` | 6 | **−10.17R** | −1.70R | **0.8–3.9 sec** |
| `SUPER_AGENT_MINIMAL_LOSS_EXIT` | 7 | −4.86R | −0.69R | median 28 min |
| `SL_HIT` | 1 | −1.01R | −1.01R | 14.6 min |
| `TIME_STOP 90m` | 1 | 0.00R | 0 | 94 min |
| `MANUAL` | 12 | +8.82R | +0.73R | median 20 min |

Win rate **37%** (10W / 16L / 1 flat) · total **−7.22R** · avg **−0.27R** · avgWin **+0.93R** · avgLoss **−1.03R**.

Instant-exit cluster (sab SHORT, sab ek 12-min window me, sab peakR = 0):

| Symbol | Hold | R at close |
|---|---|---|
| WLD | 0.81 s | −1.48R |
| DOT | 2.10 s | −1.66R |
| DOGE | 2.19 s | −1.86R |
| BNB | 2.57 s | −1.72R |
| OP | 2.76 s | −1.44R |
| SOL | 3.89 s | −2.01R |

### 1.2 Lab (measured, 30 days)

| Setup | Trades | Win% (2R) | Net exp | Median hold |
|---|---|---|---|---|
| S1: 5m only (current) | 1582 | 34.3% | −0.26R | 37 min |
| S2: 15m context + 5m trigger | 1934 | 38.1% | −0.145R | 36 min |
| S3: 1h context + 15m trigger | 714 | 40.2% | **+0.012R** | 83 min |
| S4: S2 + 1h alignment | 1353 | 41.0% | −0.056R | 36 min |

TF alignment: 0 TF agree = 30.2% win · 4 TF agree = 38.4% win.

MFE diagnostic: 20 min me median favourable move **0.58R**; **+1R tak sirf 29%**, +0.5R tak 54.8%.

### 1.3 Cost math

Stop ~0.9% of price, crypto round-trip ~0.10% → **~0.11R fees per trade**. Lab ke tight stops (0.37%) par ye 0.26R tha — isi liye 52.9% win ke baad bhi net negative.

---

## 2. Root causes

### RC-1 — Entry price executable price nahi hai (P0, sabse bada)

**Symptom:** 6 trades 1 second ke andar −1.4R se −2.0R par band.

**Mechanism:**
- `mtfAutoLink.js:5297-5322` — `dynRecalc` plan entry ko sirf **30%** live price ki taraf kheenchta hai (`0.3 * (px - entry)`), risk distance plan ka hi rehta hai.
- `mtfAutoLink.js:5893-5911` — `paper.openPaperTrade({ entry: _entry, ... })` ko wahi **stale `_entry`** milta hai.
- `paperTrading.js:285-362` — paper engine entry ko as-is record karta hai (market fill simulate nahi karta), geometry validate karta hai par **quote se compare nahi** karta.
- `mtfAutoLink.js:2488` — monitor ka pehla tick `ltp <= candidateSl` dekhta hai; price already stop ke paar → `trailedSlHit = true` → `mtfAutoLink.js:2620` `INITIAL_SL_PROTECTIVE_EXIT`.

**Matlab:** recorded entry market se 1.4R door tha; guard ne sahi kaam kiya, par fill hi galat tha. Ye timeframe ka problem nahi hai.

**Proof:** DOT entry 0.0641, SL 0.0648, close −1.66R ⇒ close price ≈ 0.0651 — entry 1.66R stale.

### RC-2 — Manual board paper lane me geometry validation nahi (P0)

`recordPaperMtfBoardTrade()` (`mtfAutoLink.js:7600-7711`) seedha `st.book.push(rec)` karta hai — koi SL-side check nahi. Isi lane se 3 rows aaye:

| Symbol | Side | Entry | SL | Stop % | ATR× |
|---|---|---|---|---|---|
| BTC | LONG | 47620.6 | 47698.64 | 0.16% | 0.31× |
| AVAX | LONG | 5.647 | 5.65632 | 0.17% | 0.31× |
| XRP | LONG | 0.7871 | 0.796 | 1.13% | 1.71× |

LONG ka stop entry ke **upar** = live me instant stop-out. (`paperTrading.js:357-362` validate karta hai, par ye lane usse guzarta hi nahi.)

### RC-3 — T1 1R par hai, jabki 5m ka median travel 0.58R (P1)

`tradePlanner.js:69-81` — T1 ≈ 1R. Lab: 20 min me 29% trades hi +1R tak pahunchte hain. Yaani **71% trades structurally T1 tak pahunch hi nahi sakte**. `holdMin: 90` (v21.47.0 fix) isko thoda theek karta hai par target distance nahi badalta.

### RC-4 — `PAKKA` ek integrity certificate hai, edge certificate nahi (P1)

`directionCertificate.js:295-335` — `PAKKA` ka matlab sirf: side valid + order map valid + activePos align + **geometry valid** + `directionVerified` + koi conflict nahi. Ye **profitability ke baare me kuch nahi kehta**.

Data: PAKKA 18 trades avg **−0.65R**, CONFLICT 9 trades avg **+0.49R**. UI isko "strong signal" ki tarah dikhata hai — isliye operator ka bharosa galat jagah ja raha hai.

### RC-5 — `SUPER_AGENT_MINIMAL_LOSS_EXIT` jaldi kaat raha hai (P2)

7 trades, avg −0.69R, median hold 28 min, peakR 0.18–0.76 (4 of 7 ne 0.36R+ profit dekha). Normal pullback par bhi cut ho raha hai, jabki SL abhi kaam kar sakta tha.

### Supporting observation (fix nahi, note)

`maxOpenPositions: 1` set hai par 2 trade ek hi tick par khule (`plannedCount` batch path). Isko alag se review karna hai — is plan me nahi.

---

## 3. Fixes

### F1 — Entry anchor: quote = fill, plan = reference (P0)

**New file:** `server/ai/entryAnchor.js` (pure, dependency-light, testable)

```js
// anchorPlanToQuote({ side, planEntry, planSl, planT1, planT2, liveQuote, atr, cfg })
// returns { ok, entry, sl, t1, t2, risk, metrics:{chaseRatio, adverseRatio, atrMult, quoteAgeMs}, reason }
//
// rules:
//   R = |planEntry - planSl|
//   adverseRatio = LONG ? (planEntry - liveQuote)/R : (liveQuote - planEntry)/R
//   chaseRatio   = LONG ? (liveQuote - planEntry)/R : (planEntry - liveQuote)/R
//   if (adverseRatio >= 1)                  -> { ok:false, reason:'already_past_stop' }
//   if (adverseRatio >  cfg.preEntryMaxAdverseRiskRatio) -> { ok:false, reason:'adverse_beyond_limit' }
//   if (chaseRatio   >  cfg.preEntryMaxChaseRiskRatio)   -> { ok:false, reason:'late_chase' }
//   entry = liveQuote
//   sl    = LONG ? entry - R : entry + R
//   t1    = LONG ? entry + (planT1 - planEntry) : entry - (planEntry - planT1)
//   t2    = same shift as t1
//   atrMult = R / atr;  if (!(0.75 <= atrMult <= 2.2)) -> { ok:false, reason:'stop_atr_out_of_band' }
//   all prices through pRoundLadder (server/ai/lib/priceRound.js)
```

**Changes in `server/ai/mtfAutoLink.js`:**

1. `5297-5322` — `dynRecalc` block hatao, `anchorPlanToQuote()` call karo. `_entry/_sl/_t1/_t2/_risk` anchored values se.
2. `5893-5911` — `paper.openPaperTrade({ entry: anchor.entry, stopLoss: anchor.sl, ... })`.
3. `6000-6080` rec me add:
   ```js
   entry: anchor.entry,                    // executable price
   planEntry: Number(row.plan?.entry) || null,
   entryAnchor: { quote: anchor.entry, quoteAgeMs, chaseRatio, adverseRatio, atr, atrMult, source: 'live-quote' },
   ```
4. Block par `out.skipped.push()` + `recordShadowDecision({filter:'entryAnchor', wouldBlock:true, reason})` — taaki count dikhe kitne entry isse ruke.
5. **First-tick late-fill guard** (`mtfAutoLink.js:2488` ke aas-paas): trade open hone ke 5 s ke andar agar `|ltp - entry| > 0.25R` hai, to `late_fill` flag + fee-safe close (`feeCovered` check ke saath) — `INITIAL_SL_PROTECTIVE_EXIT` ki jagah honest reason `LATE_FILL_GUARD_EXIT`.

**Config:** koi naya key nahi — `preEntryMaxChaseRiskRatio` (0.10) aur `preEntryMaxAdverseRiskRatio` (0.15) already exist karte hain, ab pehli baar actually entry par lagenge.

**Test:** replay last 30 closed rows; assert:
- koi bhi entry na khule jab `adverseRatio > 0.15`;
- sabhi naye entries ka `atrMult` [0.75, 2.2] me;
- 6 instant-exit trades replay me **block** ho jaayein.

**Expected:** book −7.22R → **+2.95R** (same trades, sirf 6 skip). Sabse bada single win.

**Risk:** kam entries (6/27 = 22% skip). Acceptable — wo 6 loss hi the.

---

### F2 — Geometry invariant har lane me (P0)

1. `server/ai/directionCertificate.js` me `audit.geometryValid` already hai. Ek chhota exported wrapper banao:
   ```js
   export function assertTicketGeometry({ side, entry, stopLoss, t1, t2 })
   // LONG: sl < entry < t1 < t2 ; SHORT: sl > entry > t1 > t2
   ```
2. `mtfAutoLink.js:7711` se pehle (manual board lane) isko call karo; fail par `{ok:false,error}` + `_logEvent('geometry-block', ...)`, book push nahi.
3. `mtfAutoLink.js:6082` (`stx.book.push(rec)`) se pehle bhi wahi guard — defence in depth.
4. **Startup audit** (`loadMtfAutoState` ke baad): book me maujood wrong-side rows ko `status:'QUARANTINED'`, `closeReason:'GEOMETRY_QUARANTINE'` karo (delete nahi — audit trail rakho), aur `status` API me `bookAudit:{geometryViolations}` expose karo.
5. Frontend: `MTFDualBoardPanel.tsx` me row par red "GEOMETRY" chip jab certificate `INVALID_GEOMETRY` ho.

**Test:** 3 known-bad rows (BTC/AVAX/XRP) audit me pakde jaayein; naye manual click par galat SL reject ho.

---

### F3 — Target/hold structure ko measured MFE se match karo (P1)

Measured: 55% trades +0.5R tak, 29% +1R tak, median 0.58R.

**Spec (paper first, ek flag ek baar me):**

| Key | Now | Proposed | Why |
|---|---|---|---|
| `t1RMultiple` (naya) | 1.0 (hard-coded planner) | **0.6** | 55% hit rate vs 29% |
| `t1ClosePct` | 0.5 | 0.5 (same) | half at 0.6R |
| runner target | T2 ≈ 2R | 2R + trail after 0.75R | lab S3 jaisa |
| `holdMin` | 90 | 90 (same) | already measured OK |
| `preTp1Trail` | off | off | on karne se pehle F1 chahiye |

`tradePlanner.js:69-102` me `t1RMultiple` mode-wise add karo (`PRIMARY_5M: 0.6`, `INTRADAY: 0.8`, `SWING: 1.0`).

**Guard:** ek baar me ek hi knob. Pehle `t1RMultiple`, 20 trades, phir measure.

**Expected:** SL-hit rate 95% → ~65%, aur avg win chhota (0.6R) par hit rate zyada. Net expectancy sign flip ka target.

---

### F4 — Verdict semantics + separate EDGE gate (P1)

**A. Label fix (1 line UI + 1 line API):**
`directionCertificate.verdict === 'PAKKA'` ko UI me `PAKKA · ticket OK` dikhao, aur ek alag badge `EDGE` add karo. `PAKKA` ko "strong trade" mat bolo — wo integrity check hai.

**B. Naya `edgeScore` (0–100), `server/ai/edgeScore.js`:**

| Component | Weight | Source |
|---|---|---|
| TF alignment count (5m/15m/1h/1d) | 40 | lab: 0 TF 30.2% → 4 TF 38.4% |
| 15m structure (EMA9/21 + swing) | 25 | direction gate |
| Calibration bucket win% (score band) | 20 | `status.calibration.buckets` |
| Regime filter pass | 15 | `guards.regimeFilter` |

Entry gate: `edgeScore >= 55` (paper me 50 se start, 20 trades ke baad tune).

**C. `PAKKA` ko entry ka **primary** reason mat banao:** `mtfAutoEntry.js:267-268` ka `if (!_pakkaVerdict(sig)) reasons.push(...)` waise hi rahe (safety), par score/edge alag se report ho.

**Expected:** PAKKA-only entries ka share gir jayega; jo bache wo measured alignment wale honge.

---

### F5 — `SUPER_AGENT_MINIMAL_LOSS_EXIT` ko structure se bind karo (P2)

Ab: 7 trades, avg −0.69R, peak 0.18–0.76R.

**Spec:** `superAgentMinimalLossExit` tabhi fire ho jab `structureInvalidated === true`:
- 15m EMA9/21 flip **ya** 15m swing break (LONG: last swing low; SHORT: last swing high), **aur**
- `currentR <= -0.35` (already `adverseProtectiveThresholdR`).

Warna SL ko kaam karne do. `superAgentMinLossR` (−1.0) unchanged.

**Expected:** −0.69R cuts kam; unme se kuch T1 (0.6R) hit karengi, kuch SL par −1R — par normal pullback par exit nahi hoga.

---

### F6 — Timeframe switch + measurement loop (Phase 0 / P2)

**Phase 0 (aaj, zero code):**
```
POST /api/ai/mtf-auto/config
{ "mode": "INTRADAY", "holdMin": 45 }
```
Modes already built (`tradePlanner.js:68-103`), UI me bhi selectable (`MTFDualBoardPanel.tsx:56-61`).

**Measurement protocol (har mode par):**
1. 20–30 paper trades (ya 2 trading days).
2. `GET /api/ai/mtf-auto/status` → book snapshot save.
3. Wahi table banao: closeReason × avg R, instant-exit count, geometry violations.
4. `node scripts/mtf-accuracy-lab.mjs --fast --days=30` dobara — lab numbers se compare.
5. Decision rule: net expectancy ≥ 0 aur instant-exit = 0 → next phase; warna rollback.

**Lab-based expectation:** PRIMARY_5M (−0.26R) → INTRADAY (−0.145R) → SWING (+0.012R).

---

## 4. Sequencing

| Step | Fix | Effort | Risk | Expected Δ |
|---|---|---|---|---|
| 0 | F6 mode → INTRADAY | 5 min, 0 code | low | −0.26R → −0.145R |
| 1 | F1 entry anchor | ~120 lines + 1 new file | medium (entry count −20%) | **+10R on 27 trades** |
| 2 | F2 geometry guard | ~60 lines | low | 0 bad rows |
| 3 | F4 verdict relabel + edgeScore | ~150 lines + UI | low | quality of entries |
| 4 | F3 T1 0.6R | ~40 lines | medium | SL rate 95% → ~65% |
| 5 | F5 min-loss exit bind | ~30 lines | low | −0.69R cuts kam |

Step 0–2 is hafte. Step 3–5 uske baad, har ek ke baad 20-trade measure.

**Deploy:** `E:\algo\build-frontend.bat` + server restart (project ka `deploy-hot-reload` skill follow karo). Har step ke pehle `data/` state ka backup.

---

## 5. "SL hit 90% kam" ka honest math

| R:R (T1) | Breakeven win% | Aapke 37% par |
|---|---|---|
| 1R (abhi) | 50% | −0.30R/trade |
| 1.5R | 40% | −0.11R/trade |
| 2R | 33% | ≈ breakeven |

SL hit rate aur win rate ek hi sikka hain. 95% → 9.5% ka matlab **90% win rate** — lab ka best 41% hai. **Realistic target: 95% → 55–65%, win 37% → 45–50%, R:R 1.5–2R.** Isse expectancy negative se zero-plus ho jaati hai.

**Jo nahi karna:**
- Stops wider karna (abhi 1.6–2.6× ATR hai — already theek; wider = bada loss).
- Stop hatana (ek trade −5R).
- Naye indicators add karna (lab me alignment ka fayda 8 pp hai, indicator count ka nahi).

---

## 6. Acceptance metrics (har fix ke baad)

| Metric | Baseline | Target |
|---|---|---|
| Instant exits (<10 s) per 50 trades | 6 | **0** |
| Geometry violations | 3 | **0** |
| Stop-out rate | ~95% (perceived) | ≤ 65% |
| Avg loss | −1.03R | ≥ −1.05R (same) |
| Avg win | +0.93R | ≥ +0.60R (T1 0.6R) |
| Net expectancy (30 trades) | −0.27R | **≥ 0** |
| MFE capture (exit / peakR) | ~0.55 | ≥ 0.70 |

---

## 7. Rollback

- Config-only steps (F3/F6): purani value wapas POST karo — `{ "mode": "PRIMARY_5M" }`.
- Code steps: per-fix git commit; `git revert <sha>`.
- State: `data/` backup se restore; quarantine rows `status` ko `CLOSED`/`GEOMETRY_QUARANTINE` chhod do (delete nahi).

---

## 8. Open questions (person ke liye)

1. Phase 0 me **INTRADAY** (15m+5m, 45 min hold) ya seedha **SWING** (1h+15m, 150 min hold)?
2. T1 0.6R par 50% book karna theek hai, ya 0.8R chahiye (kam hit rate, bada win)?
3. F1 ke baad entries ~20% kam hongi — acceptable?

---

## Appendix A — File map

| File | Role in this plan |
|---|---|
| `server/ai/mtfAutoLink.js` | entry dispatch (5292-5322, 5893-5911), rec (6000-6080), monitor exit (2488, 2620, 4490-4560), manual lane (7600-7711) |
| `server/ai/preEntryGate.js` | chase/adverse thresholds (29-44), `preEntryRecheck` |
| `server/ai/tradePlanner.js` | `PLAN_MODES` (68-103), T1/ATR multiples |
| `server/ai/directionCertificate.js` | verdict logic (295-335), geometry audit |
| `server/intraday/paperTrading.js` | `openPaperTrade` (285-362) — geometry validation |
| `src/components/aitrading/MTFDualBoardPanel.tsx` | mode selector (56-61), verdict chips |
| `scripts/mtf-accuracy-lab.mjs` | measurement harness |
| `lab-out/mtf-lab-results.md` | baseline lab output (2026-12-08) |

## Appendix B — Baseline snapshot (Dec 8, 14:57 IST)

```
closed 27 · wins 10 · losses 16 · flat 1 · winRate 37%
sumR -7.22 · avgR -0.27 · avgWin +0.93R · avgLoss -1.03R
INITIAL_SL_PROTECTIVE_EXIT 6 (-10.17R) · SUPER_AGENT_MINIMAL_LOSS_EXIT 7 (-4.86R)
SL_HIT 1 (-1.01R) · TIME_STOP 1 (0R) · MANUAL 12 (+8.82R)
PAKKA 18 (-0.65R avg) · CONFLICT 9 (+0.49R avg)
```
