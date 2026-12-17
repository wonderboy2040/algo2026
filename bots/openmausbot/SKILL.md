---
name: openmausbot-smartai-crypto-auditor
description: >-
  OpenMausBot playbook for auditing SmartAI Pro CoinDCX auto-paper trades
  (Sniper Entry, SL-Trail, APX, UC-Flip) via the smartai-crypto-auditor MCP server.
---

# SmartAI Pro Crypto Auto-Paper Auditor (OpenMausBot Playbook)

Use this skill inside **OpenMausBot (`MausBot`)** to monitor and audit live CoinDCX auto-paper trades running on `http://localhost:8080`.

## Setup in OpenMausBot & Antigravity

1. **In OpenMausBot**: Open **Connect apps / Plugins -> Add MCP Server** and paste the `smartai-crypto-auditor` entry from `mcp-config.json` (`node E:/Algo Deepseek/algo/scripts/algo-auditor-mcp.mjs`). Optionally import `team.yaml` (`openmausbot team apply bots/openmausbot/team.yaml`) to spawn the 4 specialist bots (`Quant Audit Coordinator`, `Sniper Entry Auditor`, `SL-Trail & APX Specialist`, `UC-Flip & Churn Reviewer`).
2. **In Antigravity IDE**: Copy `bots/openmausbot/mcp-config.json` into `~/.gemini/config/mcp_config.json` (or merge `mcpServers["smartai-crypto-auditor"]`), and keep `.agents/skills/crypto-auto-auditor/SKILL.md` enabled.

## Standard Audit Workflow

When the user asks *"Auto paper trades analyze karo"*:
1. Call `audit_crypto_auto_trades` (`limit: 5`).
2. Call `analyze_four_engines` and `inspect_quarantined_positions`.
3. Call `generate_mausbot_brief` (`limit: 5`) and report:
   - True 1R, True MFE-R vs Stored `mfeR`, Net PnL (`USDT` + `INR`).
   - Exact bugs active in **Sniper Entry**, **SL-Trail**, **APX**, and **UC-Flip**.
   - Any `GEOMETRY_QUARANTINE` orphan trades still `OPEN` in `paper-trades.json`.
