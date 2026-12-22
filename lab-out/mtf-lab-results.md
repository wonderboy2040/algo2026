# MTF Accuracy Lab — measured results (Yahoo data)

Generated: 2026-12-22T20:02:56.879Z · window ≈ 30 days · symbols: 9 · runtime 20s
Config: SL = 1.5×ATR(trigger) · target = 2R · entry = next-bar open · same-bar SL+TP → SL · costs: India 0.082% / crypto 0.10% of turnover

## A) Alignment study — 5m breakout trades bucketed by how many TFs agreed

| TFs aligned (5m/15m/1h/1d) | trades | win% (2R) | gross exp (R) | NET exp (R) | win% (T1=1R) | gross exp (R) 1R | NET exp (R) 1R | median MFE (R) | TP hit % |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 1414 | 34.1 | 0.019 | -0.265 | 48.3 | -0.035 | -0.319 | 1.08 | 33.7 |
| 1 | 1486 | 31.7 | -0.062 | -0.373 | 46.2 | -0.076 | -0.387 | 0.92 | 30.5 |
| 2 | 1084 | 36.4 | 0.094 | -0.2 | 50.9 | 0.019 | -0.274 | 1.13 | 36.2 |
| 3 | 916 | 36.4 | 0.092 | -0.209 | 51.3 | 0.026 | -0.275 | 1.22 | 36.3 |
| 4 | 852 | 37.7 | 0.128 | -0.141 | 52.8 | 0.057 | -0.213 | 1.28 | 37.5 |

## B) Strategy comparison

| Strategy | trades | win% | gross exp (R) | NET exp (R) | median hold (min) | time-stop % |
|---|---|---|---|---|---|---|
| S0: random-entry baseline | 972 | 33.8 | 0.008 | -0.281 | 41 | 1 |
| S1: 5m-only (single TF) | 1560 | 36.2 | 0.085 | -0.208 | 40 | 0.8 |
| S2: 15m context + 5m trigger (user plan A) | 1942 | 38.3 | 0.146 | -0.15 | 36 | 0.4 |
| S3: 1h context + 15m trigger (user plan B) | 681 | 38.3 | 0.116 | -0.043 | 83 | 5.3 |
| S4: S2 + 1h alignment | 1311 | 40.9 | 0.224 | -0.071 | 37 | 0.5 |
| S5: S2 + 1h + 1d alignment (4 TF) | 801 | 39.9 | 0.194 | -0.085 | 33 | 0.4 |

## C) Hold-window lab (15m context + 5m trigger rule)

| Exit window | trades | win% | gross exp (R) | NET exp (R) | TP hit % | time-stop % |
|---|---|---|---|---|---|---|
| 15 min | 1992 | 47.7 | 0.049 | -0.247 | 7.1 | 73.5 |
| 20 min | 1992 | 47.8 | 0.07 | -0.227 | 9.8 | 65.4 |
| 30 min | 1992 | 47 | 0.073 | -0.223 | 13.9 | 52.8 |
| 60 min | 1992 | 44.8 | 0.112 | -0.184 | 22.4 | 31.2 |
| 120 min | 1992 | 40.6 | 0.128 | -0.169 | 31.3 | 12.9 |
| session (rest of day) | 1992 | 38.2 | 0.145 | -0.151 | 38 | 0.4 |

## D) 20-minute MFE diagnostic (all 5m breakout entries)

trades=5748 · median MFE in 20 min = **0.58R** · p75 = 1.11R · reached +1R: 29% · reached +0.5R: 55.1% · avg risk size = 0.35% of price