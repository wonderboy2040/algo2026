---
name: crypto-auto-auditor
description: >-
  Use this skill when auditing CoinDCX crypto auto-paper trades, evaluating
  Sniper Entry, SL-Trail, APX (Adverse Protective Exit), or UC-Flip behavior,
  or coordinating analysis between Antigravity and OpenMausBot.
---

# Crypto Auto-Paper & 4-Engine Auditor (Antigravity + OpenMausBot)

This skill connects **Antigravity IDE** and **OpenMausBot** (`MausBot`) to the live read-only telemetry of SmartAI Pro (`server/data/paper-trades.json`, `server/data/mtf-auto-state.json`, `server/data/mtf-auto-config.json`).

## Procedure

1. Run the shared auditor diagnostic directly or via MCP (`scripts/algo-auditor-mcp.mjs`):
   ```powershell
   node -e "import('./server/ai/cryptoAutoAudit.js').then(m => console.log(m.formatAuditMarkdownBrief(m.runCryptoAutoAudit({ limit: 5 }))))"
   ```
2. Verify each of the 4 execution engines against live facts:
   - **Sniper Entry (`server/ai/sniperEntryEngine.js`)**: Confirm whether `mtfDualBoard` (`PRIMARY_5M`) ticks are triggering sniper entries vs legacy `mtfBoard` (`ARMED`). Check `sniperEventCount`.
   - **SL-Trail (`server/ai/mtfAutoLink.js` + `preTp1Trail.js` + `paperTrading.js`)**: Check for `GEOMETRY_QUARANTINE_ON_PROFIT_TRAIL` (trailed SL past entry misclassified as invalid ticket geometry on restart) and `MFE_R_DISTORTED` (`_risk0` divided by trailed SL instead of `initialStopLoss`).
   - **APX (`adverseProtectiveExit` in `tradeGuards.js` + `mtf-auto-config.json`)**: Verify mode is `enforce` (not `shadow`) and check `adverseProtectiveThresholdR` / `adverseProtectiveNeverGreenR`.
   - **UC-Flip (`_tryOpenUcFlipReverse` in `mtfAutoLink.js`)**: Compare `flipExitEvents` vs `reverseOpenedCount` and `flipSkipEvents`, plus `pullback-held` event log saturation.
3. For **OpenMausBot** integration, use the MCP server config and specialist bot team in [bots/openmausbot/](../../bots/openmausbot/team.yaml).
