# MTF Parameter Sweep — measured results (Yahoo data)

Generated: 2026-12-22T20:12:17.896Z · window ≈ 30 days · symbols: 9 · runtime 20s · sorted by ALL netExpR

| Variant | n | win% | gross R | NET R | TP% | SL% | time% | med min |
|---|---|---|---|---|---|---|---|---|
| align4 (15m+1h+1d) | 727 | 46.7 | 0.224 | **0.007** | 28.6 | 44.9 | 26.5 | 49 |
| align3 | 1521 | 45.8 | 0.156 | **-0.075** | 24.5 | 45.1 | 30.4 | 54 |
| sl1.9 hold120 | 2365 | 42.9 | 0.145 | **-0.088** | 27.8 | 49.8 | 22.3 | 55 |
| baseline-live PRIMARY_5M (1.9x,90m,2R,align2) | 2365 | 44.9 | 0.136 | **-0.097** | 24.1 | 45.5 | 30.4 | 55 |
| sl1.9 hold60 | 2365 | 47.6 | 0.125 | **-0.109** | 18.4 | 37.2 | 44.5 | 54 |
| no rsi gate | 2780 | 43.7 | 0.106 | **-0.122** | 23.2 | 46.3 | 30.5 | 54 |
| sl1.9 hold45 | 2365 | 47.6 | 0.099 | **-0.134** | 14 | 31.1 | 54.9 | 45 |
| adx>=14 | 2120 | 43.4 | 0.094 | **-0.135** | 22.6 | 46.3 | 31.1 | 56 |
| align0 (no HTF filter) | 4113 | 42.9 | 0.075 | **-0.161** | 22 | 47.7 | 30.4 | 54 |
| T1 1.05R full (no partial) | 2365 | 52.7 | 0.072 | **-0.162** | 44.4 | 39.8 | 15.8 | 34 |
| sl1.5 (lab) | 2365 | 42.3 | 0.128 | **-0.167** | 28.6 | 52.6 | 18.8 | 37 |
| T1 1.05R partial 50% | 2365 | 52.7 | 0.032 | **-0.201** | 36.4 | 46.4 | 17.1 | 37 |
| T1 1.05R partial 40% | 2365 | 52 | 0.025 | **-0.209** | 36.4 | 46.4 | 17.1 | 37 |
| combo: align3 + adx14 + 2R + trail | 1377 | 46.7 | -0.256 | **-0.482** | 0.4 | 94.7 | 4.9 | 18 |
| combo: align2 + adx14 + 2R + trail | 2120 | 46.7 | -0.257 | **-0.486** | 0.5 | 94.5 | 5.1 | 18 |
| 2R + trail 0.5R/0.35 | 2365 | 46.6 | -0.258 | **-0.491** | 0.4 | 94.9 | 4.6 | 18 |
| 2R + trail 0.5R/0.45 | 2365 | 46.4 | -0.259 | **-0.492** | 0.4 | 94.8 | 4.8 | 18 |
| 2R + trail 1.0R/0.45 | 2365 | 43.5 | -0.265 | **-0.499** | 0.5 | 84 | 15.5 | 34 |
| combo: align4 + adx14 + 2R + trail | 671 | 44 | -0.293 | **-0.505** | 0.9 | 94.8 | 4.3 | 18 |
| T1 1.05R partial 50% + trail 0.5R/0.45 | 2365 | 39.5 | -0.361 | **-0.594** | 3.2 | 92 | 4.8 | 18 |
| combo: align3 + adx14 + T1 1.05 partial50% + trail | 1377 | 39.2 | -0.368 | **-0.594** | 3.1 | 92 | 4.9 | 18 |
| combo: align4 + adx14 + T1 1.05 partial50% + trail | 671 | 37.2 | -0.396 | **-0.608** | 4.8 | 91 | 4.3 | 18 |

## Per-market (best 10 by ALL netExpR)

- **align4 (15m+1h+1d)** — ALL net 0.007 (n=727) · INDIA net 0.07 (n=318, win 49.8%) · CRYPTO net -0.119 (n=409, win 40.6%)
- **align3** — ALL net -0.075 (n=1521) · INDIA net -0.016 (n=640, win 48.5%) · CRYPTO net -0.194 (n=881, win 40.5%)
- **sl1.9 hold120** — ALL net -0.088 (n=2365) · INDIA net -0.082 (n=1010, win 43.1%) · CRYPTO net -0.1 (n=1355, win 42.5%)
- **baseline-live PRIMARY_5M (1.9x,90m,2R,align2)** — ALL net -0.097 (n=2365) · INDIA net -0.088 (n=1010, win 45.7%) · CRYPTO net -0.115 (n=1355, win 43.3%)
- **sl1.9 hold60** — ALL net -0.109 (n=2365) · INDIA net -0.108 (n=1010, win 47.9%) · CRYPTO net -0.109 (n=1355, win 46.8%)
- **no rsi gate** — ALL net -0.122 (n=2780) · INDIA net -0.125 (n=1181, win 44.1%) · CRYPTO net -0.117 (n=1599, win 43.1%)
- **sl1.9 hold45** — ALL net -0.134 (n=2365) · INDIA net -0.135 (n=1010, win 48.5%) · CRYPTO net -0.132 (n=1355, win 45.9%)
- **adx>=14** — ALL net -0.135 (n=2120) · INDIA net -0.139 (n=905, win 43.5%) · CRYPTO net -0.125 (n=1215, win 43.2%)
- **align0 (no HTF filter)** — ALL net -0.161 (n=4113) · INDIA net -0.175 (n=1733, win 42.5%) · CRYPTO net -0.133 (n=2380, win 43.8%)
- **T1 1.05R full (no partial)** — ALL net -0.162 (n=2365) · INDIA net -0.163 (n=1010, win 53.2%) · CRYPTO net -0.158 (n=1355, win 51.6%)