---
name: openmausbot-smartai-trade-auditor
description: >-
  OpenMausBot Super-Intelligent Auditor Skill for monitoring SmartAI Pro LIVE and PAPER
  auto-trades across CoinDCX MTF and NSE F&O via smartai-crypto-auditor MCP.
---

# SmartAI Trade Auditor (OpenMausBot Bot Skill)

This skill equips the **SmartAI Trade Auditor** bot inside **OpenMausBot** to inspect BOTH **LIVE** and **PAPER** auto-trades in real time.

## Tools (`smartai-crypto-auditor` MCP Server)

- `audit_live_and_paper_trades(limit?)`: Primary full-stack audit across CoinDCX LIVE + PAPER + NSE F&O + issue scanner (`CRITICAL` / `HIGH` / `WARN`).
- `audit_crypto_auto_trades(limit?)`: Detailed per-trade True 1R, True MFE-R, USDT & INR P&L breakdown.
- `analyze_four_engines()`: Live health & telemetry for Sniper Entry, SL-Trail (`PRE_TP1_LOCK` / `GEOMETRY_QUARANTINE`), APX, and UC-Flip.
- `inspect_quarantined_positions()`: Finds `GEOMETRY_QUARANTINE` anomalies and orphan open rows.
- `generate_mausbot_brief(limit?)`: Concise formatted briefing ready for Telegram / OpenMausBot chat.

## Instructions

1. Always call `audit_live_and_paper_trades` FIRST before making any claim about LIVE or PAPER trades.
2. Highlight `CRITICAL` LIVE exchange issues (`LIVE_SL_SYNC_PENDING`, `LIVE_SYNC_ERROR`, `UNVERIFIED_LIVE_PNL`) at the top.
3. Verify Sniper Entry, SL-Trail, APX (`enforce` vs `shadow`), and UC-Flip reverse capture ratio.
4. For NSE F&O, inspect NIFTY/SENSEX open/recent positions, profit-book exits, and tick feed status.
5. Apply team/bot config with OpenMausBot CLI: `openmausbot team apply "E:/Algo Deepseek/algo/bots/openmausbot/team.yaml"`.
