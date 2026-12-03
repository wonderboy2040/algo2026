# Restart SmartAI server and verify direction fix
Set-Location "E:\Smartv27\SMARTV27"

# Step 1: Kill existing server on port 8080
Write-Host "=== Killing existing server ==="
$existing = netstat -ano | Select-String ":8080.*LISTENING"
if ($existing) {
    $pid = ($existing -split '\s+') | Where-Object { $_ -match '^\d+$' } | Select-Object -First 1
    if ($pid) {
        Write-Host "Killing PID $pid"
        Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }
}

# Step 2: Verify direction fix is in code
Write-Host "=== Verifying direction fix ==="
$code = Get-Content "server/ai/futures.js" -Raw
$hasFix = $code.Contains("no auto-flip in any mode")
Write-Host "Direction fix present in futures.js: $hasFix"

# Step 3: Start server
Write-Host "=== Starting server ==="
Start-Process -NoNewWindow -FilePath "node" -ArgumentList "server/index.js" -RedirectStandardOutput ".scratch-server.log" -RedirectStandardError ".scratch-server.log"
Start-Sleep -Seconds 8

# Step 4: Check server is up
Write-Host "=== Checking server ==="
try {
    $ping = Invoke-RestMethod -Uri "http://localhost:8080/api/ping" -Method Get -TimeoutSec 5
    Write-Host "Server ping: $($ping | ConvertTo-Json -Compress)"
} catch {
    Write-Host "Server not responding: $_"
    Write-Host "=== Server log ==="
    Get-Content ".scratch-server.log" -Tail 20
    exit 1
}

# Step 5: Check signals
Write-Host "=== Checking signals ==="
$env:API_TOKEN = (Get-Content ".env" | Select-String "^API_TOKEN=").Line.Split("=",2)[1].Trim()
try {
    $headers = @{ Authorization = "Bearer $env:API_TOKEN" }
    $board = Invoke-RestMethod -Uri "http://localhost:8080/api/ai/signals?market=FUTURES&limit=5" -Headers $headers -TimeoutSec 10
    ($board.signals | Select-Object -First 5) | ForEach-Object {
        Write-Host "$($_.symbol.PadRight(14)) side:$($_.side) | conf:$($_.confidence)% | grade:$($_.grade)"
    }
} catch {
    Write-Host "Signals error: $_"
}

# Step 6: Place paper trade LONG on NEAR
Write-Host "=== Placing PAPER trade LONG on NEAR ==="
try {
    $body = @{ symbol = "NEAR"; side = "LONG"; mode = "paper"; marginUSDT = 5; leverage = 5 } | ConvertTo-Json
    $headers = @{ Authorization = "Bearer $env:API_TOKEN"; "Content-Type" = "application/json" }
    $trade = Invoke-RestMethod -Uri "http://localhost:8080/api/ai/futures/execute" -Method Post -Body $body -Headers $headers -ContentType "application/json" -TimeoutSec 30
    Write-Host "Trade result:"
    Write-Host "  ok: $($trade.ok)"
    Write-Host "  position side: $($trade.position.side)"
    Write-Host "  mode: $($trade.position.mode)"
    Write-Host "  entry: $($trade.position.entryPrice)"
    Write-Host "  error: $($trade.error)"
    Write-Host "  fitted: $($trade.fitted)"
} catch {
    Write-Host "Trade error: $_"
}

# Step 7: Verify journal
Write-Host "=== Journal verification ==="
$journal = Get-Content "server/data/ai-trading-journal.json" -Raw | ConvertFrom-Json
$positions = @($journal.positions | Select-Object -Last 3)
foreach ($p in $positions) {
    Write-Host "$($p.pair.PadRight(14)) side:$($p.side) | status:$($p.status) | entry:$($p.entryPrice) | mode:$($p.mode)"
}
