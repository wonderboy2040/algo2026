---
name: openmausbot-smartai-crypto-auditor
description: >-
  OpenMausBot playbook for continuous LIVE and PAPER trade auditing across SmartAI Pro
  (CoinDCX MTF Auto + NSE F&O, Sniper Entry, SL-Trail, APX, UC-Flip) via Antigravity + smartai-crypto-auditor MCP.
---

# SmartAI Pro Super-Intelligent Trade Auditor (OpenMausBot Playbook)

Use this skill inside **OpenMausBot (`SmartAI Trade Auditor` / `MausBot`)** to continuously monitor LIVE and PAPER auto-trades running on SmartAI Pro (`http://127.0.0.1:8080`).

## Connected MCP Architecture

1. **Antigravity (`~/.gemini/config/mcp_config.json`)**:
   - `openmausbot` -> `OpenMausBot.exe` (`resources/server/mcp-server.js`, `ELECTRON_RUN_AS_NODE=1`, `OMB_PORT=8799`)
   - `smartai-crypto-auditor` -> `node E:/Algo Deepseek/algo/scripts/algo-auditor-mcp.mjs`
2. **OpenMausBot (`~/.openmausbot/config.json`)**:
   - `smartai-crypto-auditor` -> `node E:/Algo Deepseek/algo/scripts/algo-auditor-mcp.mjs`
3. **Server Boot & Continuous Watcher (`server/ai/openMausBotBridge.js`)**:
   - Activates automatically whenever `server/index.js` starts (`GET /api/ai/openmausbot/status`, `POST /api/ai/openmausbot/audit-now`).
   - Polls LIVE & PAPER CoinDCX + NSE F&O state every 90s and dispatches new CRITICAL/HIGH/WARN briefs to OpenMausBot.

## Standard Audit Workflow

When triggered on server boot, anomaly alert, or manually (*"live or paper auto trades analyze karo"*):
1. Call `audit_live_and_paper_trades` (`limit: 10`).
2. Call `analyze_four_engines` and `inspect_quarantined_positions`.
3. Call `generate_mausbot_brief` (`limit: 5`) for True 1R & MFE-R vs INR PnL forensics.
4. Check priority order:
   - **LIVE Safety**: `LIVE_SL_SYNC_PENDING`, `LIVE_TP_SYNC_PENDING`, `LIVE_SYNC_ERROR`, `UNVERIFIED_LIVE_PNL`.
   - **Book & Geometry Integrity**: `GEOMETRY_QUARANTINE_ORPHAN`, `GEOMETRY_QUARANTINE_ON_PROFIT_TRAIL`, `LIVE_PAPER_BOOK_MISMATCH`.
   - **4-Engine Health**: **Sniper Entry**, **SL-Trail**, **APX**, **UC-Flip**, plus `PROFIT_LEFT_ON_TABLE`.
   - **NSE F&O Health**: Open/recent NIFTY & SENSEX live & paper positions, Angel One tick staleness, expiry square-offs.
