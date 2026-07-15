$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$BridgeScript = Join-Path $PSScriptRoot "start-bridge.ps1"
$CodexScript = Join-Path $PSScriptRoot "run-codex-web.ps1"

$BridgeReady = $false
try {
    $Health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 2
    $BridgeReady = [bool]$Health.ok
} catch {
    $BridgeReady = $false
}

if (-not $BridgeReady) {
    $BridgeArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$BridgeScript`""
    Start-Process -FilePath "powershell.exe" -ArgumentList $BridgeArgs -WindowStyle Hidden

    foreach ($Attempt in 1..20) {
        Start-Sleep -Milliseconds 500
        try {
            $Health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 2
            if ($Health.ok) {
                $BridgeReady = $true
                break
            }
        } catch {
        }
    }
}

if (-not $BridgeReady) {
    throw "ChatGPT web bridge did not become ready on port 8766."
}

$WindowsTerminal = Get-Command "wt.exe" -ErrorAction SilentlyContinue
if ($WindowsTerminal) {
    $TerminalArgs = "-w new new-tab --title Codex-Web -d `"$ProjectRoot`" powershell.exe -NoProfile -NoExit -ExecutionPolicy Bypass -File `"$CodexScript`""
    Start-Process -FilePath $WindowsTerminal.Source -ArgumentList $TerminalArgs -WindowStyle Normal
} else {
    $CodexArgs = "-NoProfile -NoExit -ExecutionPolicy Bypass -File `"$CodexScript`""
    Start-Process -FilePath "powershell.exe" -ArgumentList $CodexArgs -WindowStyle Normal
}
