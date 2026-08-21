param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Workspace = (Get-Location).Path
$AgentHome = Join-Path $env:USERPROFILE ".web-agent"
$RuntimeHome = Join-Path $AgentHome "codex-home"
$Logs = Join-Path $AgentHome "logs"
$RuntimeConfig = Join-Path $RuntimeHome "config.toml"
$RuntimeCatalog = Join-Path $RuntimeHome "model-catalog.json"
$StatePath = Join-Path $AgentHome "state.json"
$BridgeState = Join-Path $AgentHome "bridge-sessions.json"
$BridgeStamp = Join-Path $AgentHome "bridge.version"
$SupervisorStamp = Join-Path $AgentHome "supervisor.version"
$AppProxyStamp = Join-Path $AgentHome "app-proxy.version"
$SupervisorUrl = "http://127.0.0.1:8770"
$BridgeUrl = "http://127.0.0.1:8766"
$AppServerPort = 8771
$AppProxyPort = 8772
$BrowserRelayPort = 9224
$ChromeApprovalLog = Join-Path $Logs "chrome-remote-debugging-allow.log"
$ChromeProbeLog = Join-Path $Logs "chrome-direct-probe.log"

function Test-Service([string]$Url) {
    try {
        $result = Invoke-RestMethod -Uri $Url -TimeoutSec 2
        return [bool]$result.ok
    } catch {
        return $false
    }
}

function Test-TcpPort([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne(1000)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Wait-TcpPort([int]$Port, [string]$Name) {
    foreach ($attempt in 1..40) {
        if (Test-TcpPort $Port) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "$Name did not become ready on port $Port. See $Logs for details."
}

function Wait-Service([string]$Url, [string]$Name) {
    foreach ($attempt in 1..40) {
        if (Test-Service $Url) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "$Name did not become ready. See $Logs for details."
}

function Wait-BridgeLanes([int]$Expected) {
    # Chrome DevTools MCP binds pages one by one on purpose so two lanes can
    # never race and claim the same ChatGPT tab. Several cold lanes can therefore
    # take several minutes on this machine even though ready lanes are usable
    # immediately while the remaining ones start.
    foreach ($attempt in 1..720) {
        try {
            $health = Invoke-RestMethod -Uri "$BridgeUrl/health" -TimeoutSec 3
            $readyLanes = @($health.browser.lanes | Where-Object {
                $_.state -in @("idle", "busy") -and $_.browserStatus -eq "ready"
            })
            if ($health.ok -and $health.browser.configured -eq $Expected -and $readyLanes.Count -eq $Expected) {
                return
            }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    throw "ChatGPT web bridge did not bring all $Expected browser lanes online. See $Logs for details."
}

function Get-SourceVersion([string[]]$Paths) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hashes = foreach ($path in $Paths) {
            $stream = [System.IO.File]::OpenRead($path)
            try { ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "") }
            finally { $stream.Dispose() }
        }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes(($hashes -join "`n"))
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-", "")
    } finally {
        $sha.Dispose()
    }
}

function Test-Version([string]$StampPath, [string]$Expected) {
    if (-not (Test-Path -LiteralPath $StampPath)) { return $false }
    return (Get-Content -Raw -LiteralPath $StampPath).Trim() -eq $Expected
}

function Stop-PortOwner([int]$Port, [string]$Name) {
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $listener) { return }
    Stop-Process -Id $listener.OwningProcess -ErrorAction Stop
    foreach ($attempt in 1..20) {
        if (-not (Test-TcpPort $Port)) { return }
        Start-Sleep -Milliseconds 250
    }
    throw "$Name did not stop cleanly on port $Port."
}

function Start-ChromeApprovalWatcher {
    if ($env:CODEX_WEB_AUTO_ALLOW_REMOTE_DEBUGGING -eq "0") { return }
    $watcherScript = Join-Path $ProjectRoot "scripts\allow-chrome-remote-debugging.ps1"
    if (-not (Test-Path -LiteralPath $watcherScript)) { return }
    $escapedScript = [regex]::Escape($watcherScript)
    $existing = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -match $escapedScript
    })
    if ($existing.Count -gt 0) { return }
    $watcherOut = Join-Path $Logs "chrome-remote-debugging-allow.out.log"
    $watcherErr = Join-Path $Logs "chrome-remote-debugging-allow.err.log"
    Start-Process -FilePath "powershell.exe" `
        -ArgumentList @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-File", "`"$watcherScript`"",
            "-TimeoutSeconds", "240",
        "-ExpectedApprovals", "0",
            "-IdleExitSeconds", "30",
            "-LogPath", "`"$ChromeApprovalLog`""
        ) `
        -WindowStyle Hidden `
        -RedirectStandardOutput $watcherOut `
        -RedirectStandardError $watcherErr | Out-Null
}

function Initialize-Runtime {
    New-Item -ItemType Directory -Force -Path $AgentHome, $RuntimeHome, $Logs | Out-Null
    Copy-Item -LiteralPath (Join-Path $ProjectRoot "config\chatgpt-web-models.json") -Destination $RuntimeCatalog -Force

    $source = Get-Content -Raw (Join-Path $ProjectRoot "config\codex-web.toml")
    $catalogPath = $RuntimeCatalog.Replace("\", "/")
    $workflowServer = (Join-Path $ProjectRoot "src\workflow-mcp.mjs").Replace("\", "/")
    $generated = "model_catalog_json = `"$catalogPath`"`r`n" + $source.TrimEnd() + "`r`n`r`n" + @"
[mcp_servers.workflow]
command = "node"
args = ["$workflowServer"]
startup_timeout_sec = 30
tool_timeout_sec = 900

[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
startup_timeout_sec = 30
tool_timeout_sec = 120
"@
    Set-Content -LiteralPath $RuntimeConfig -Value $generated -Encoding UTF8

    $skillTarget = Join-Path $RuntimeHome "skills"
    New-Item -ItemType Directory -Force -Path $skillTarget | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $ProjectRoot "skills") -Directory | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $skillTarget -Recurse -Force
    }
}

function Start-Services {
    $script:SupervisorReady = $false
    $env:CODEX_HOME = $RuntimeHome
    $env:WEB_AGENT_STATE_PATH = $StatePath
    $env:WEB_AGENT_SUPERVISOR_URL = $SupervisorUrl
   $env:BRIDGE_SESSION_STATE = $BridgeState
   $env:BRIDGE_AUDIT_LOG = Join-Path $Logs "bridge-requests.jsonl"
   $env:CHATGPT_BROWSER_MODE = "existing-chrome"
   $env:BRIDGE_MAX_HOT_SESSIONS = "64"
   $existingBridgeDebug = $null
   try { $existingBridgeDebug = Invoke-RestMethod -Uri "$BridgeUrl/debug" -TimeoutSec 3 } catch { }
   $healthyExistingMultiLane = [bool](
       $existingBridgeDebug -and
       $existingBridgeDebug.browser.configured -ge 3 -and
       $existingBridgeDebug.browser.usable -ge 3 -and
       $existingBridgeDebug.observer.enabled
   )
   $devToolsActivePort = Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data\DevToolsActivePort"
   $devToolsLines = if (Test-Path -LiteralPath $devToolsActivePort) { @(Get-Content -LiteralPath $devToolsActivePort) } else { @() }
   $directChromePort = if ($devToolsLines.Count -ge 2 -and $devToolsLines[0] -match '^\d+$') { [int]$devToolsLines[0] } else { 0 }
   $directChromeWsEndpoint = if ($directChromePort -gt 0 -and $devToolsLines.Count -ge 2 -and $devToolsLines[1].StartsWith("/")) {
       "ws://127.0.0.1:$directChromePort$($devToolsLines[1])"
   } else { $null }
    $directChromeReady = $false
    if ($directChromeWsEndpoint -and (Test-TcpPort $directChromePort)) {
        Start-ChromeApprovalWatcher
        try {
            $directVersion = Invoke-RestMethod `
                -Uri "http://127.0.0.1:$directChromePort/json/version" `
                -TimeoutSec 2
            $directChromeReady = [bool](
                $directVersion.Browser -and
                $directVersion.webSocketDebuggerUrl
            )
        } catch {
            # Chrome 150/151 can expose a valid DevToolsActivePort WebSocket
            # while its legacy HTTP discovery endpoint returns 404. Probe the
            # real WebSocket several times while the narrow UIA watcher handles
            # Chrome's per-client approval prompts.
            $probeScript = Join-Path $ProjectRoot "scripts\probe-chrome-ws.mjs"
            $probeDelaysMs = @(0, 500, 1000, 2000, 4000)
            foreach ($probeAttempt in 0..($probeDelaysMs.Count - 1)) {
                if ($probeDelaysMs[$probeAttempt] -gt 0) {
                    Start-Sleep -Milliseconds $probeDelaysMs[$probeAttempt]
                }
                $probeOutput = @(& node.exe $probeScript $directChromeWsEndpoint 2>&1)
                if ($LASTEXITCODE -eq 0) {
                    $directChromeReady = $true
                    Add-Content -LiteralPath $ChromeProbeLog -Encoding UTF8 -Value "$(Get-Date -Format o) direct Chrome probe succeeded on attempt $($probeAttempt + 1)."
                    break
                }
                $reason = ($probeOutput -join " ").Trim()
                if (-not $reason) { $reason = "unknown probe failure" }
                Add-Content -LiteralPath $ChromeProbeLog -Encoding UTF8 -Value "$(Get-Date -Format o) direct Chrome probe attempt $($probeAttempt + 1) failed: $reason"
            }
       }
   }
   $preserveHealthyMultiLane = -not $directChromeReady -and $healthyExistingMultiLane
   if ($directChromeReady -or $preserveHealthyMultiLane) {
        # Direct Chrome DevTools can sustain independent MCP workers, so keep
        # the normal multi-lane pool. Never downgrade a healthy 3+1 process
        # because one new preflight sequence was inconclusive.
        $desiredBridgeLanes = 4
       $env:CHROME_DEVTOOLS_WS_ENDPOINT = $directChromeWsEndpoint
       Remove-Item Env:CHROME_DEVTOOLS_BROWSER_URL -ErrorAction SilentlyContinue
   } else {
        # The extension-backed Browser Relay currently exposes one stable CDP
        # attachment. Starting several Chrome DevTools MCP clients against it
        # leaves only the first lane healthy, so advertise one lane instead
        # of waiting several minutes for impossible 4/4 readiness.
        $desiredBridgeLanes = 1
       Remove-Item Env:CHROME_DEVTOOLS_WS_ENDPOINT -ErrorAction SilentlyContinue
       $env:CHROME_DEVTOOLS_BROWSER_URL = "http://127.0.0.1:$BrowserRelayPort"
   }
    $env:BRIDGE_BROWSER_LANES = "$desiredBridgeLanes"
   $expectedWorkLanes = if ($desiredBridgeLanes -ge 2) { $desiredBridgeLanes - 1 } else { $desiredBridgeLanes }
   $env:BRIDGE_OBSERVER_ENABLED = if ($desiredBridgeLanes -ge 2) { "1" } else { "0" }
   $env:BRIDGE_TOOL_ALLOWLIST = "*"
    $env:NO_PROXY = "127.0.0.1,localhost,$env:NO_PROXY".TrimEnd(",")
    $env:no_proxy = $env:NO_PROXY

    $supervisorVersion = Get-SourceVersion @(
        (Join-Path $ProjectRoot "src\supervisor.mjs"),
        (Join-Path $ProjectRoot "src\attention-notifier.mjs")
    )
    $bridgeVersion = (Get-SourceVersion @(
        (Join-Path $ProjectRoot "src\server.mjs"),
        (Join-Path $ProjectRoot "src\browser-lane-pool.mjs"),
        (Join-Path $ProjectRoot "src\chrome-mcp-browser.mjs"),
        (Join-Path $ProjectRoot "src\observer-service.mjs"),
        (Join-Path $ProjectRoot "scripts\probe-chrome-ws.mjs"),
        (Join-Path $ProjectRoot "scripts\allow-chrome-remote-debugging.ps1")
    )) + "-lanes-$desiredBridgeLanes"
    $appProxyVersion = Get-SourceVersion @((Join-Path $ProjectRoot "src\app-server-proxy.mjs"))

    if ((Test-TcpPort 8770) -and -not (Test-Version $SupervisorStamp $supervisorVersion)) {
        Stop-PortOwner 8770 "Workflow supervisor"
    }

    $script:SupervisorReady = Test-Service "$SupervisorUrl/ready"
    if (-not $script:SupervisorReady) {
        if (Test-TcpPort 8770) {
            Write-Warning "Workflow dashboard is listening but not ready. Codex Web will continue without dashboard recording; no duplicate supervisor was started."
        } else {
            Start-Process -FilePath "node.exe" `
                -ArgumentList @((Join-Path $ProjectRoot "src\supervisor.mjs")) `
                -WorkingDirectory $ProjectRoot `
                -WindowStyle Hidden `
                -RedirectStandardOutput (Join-Path $Logs "supervisor.out.log") `
                -RedirectStandardError (Join-Path $Logs "supervisor.err.log")
            try {
                Wait-Service "$SupervisorUrl/ready" "Workflow supervisor"
                $script:SupervisorReady = $true
                Set-Content -LiteralPath $SupervisorStamp -Value $supervisorVersion -Encoding ASCII
            } catch {
                Write-Warning "Workflow dashboard did not become ready. Codex Web will continue in dashboard-degraded mode. See $Logs for details."
            }
        }
    }
    if ($script:SupervisorReady -and -not (Test-Path -LiteralPath $SupervisorStamp)) {
        Set-Content -LiteralPath $SupervisorStamp -Value $supervisorVersion -Encoding ASCII
    }

    if (-not (Test-TcpPort $BrowserRelayPort)) {
        $ompCommand = (Get-Command "omp.exe" -ErrorAction Stop).Source
        Start-Process -FilePath $ompCommand `
            -ArgumentList @("browser-relay", "serve", "--port", "$BrowserRelayPort", "--no-group") `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "browser-relay.out.log") `
            -RedirectStandardError (Join-Path $Logs "browser-relay.err.log")
        Wait-TcpPort $BrowserRelayPort "Chrome browser relay"
    }

    $bridgeHealth = $null
    try { $bridgeHealth = Invoke-RestMethod -Uri "$BridgeUrl/health" -TimeoutSec 15 } catch { }
    $bridgeWasStopped = $false
    $bridgeUpdateDeferred = $false
    if ((Test-TcpPort 8766) -and ($bridgeHealth.browser.configured -ne $expectedWorkLanes -or -not (Test-Version $BridgeStamp $bridgeVersion))) {
        if ($preserveHealthyMultiLane) {
            $bridgeUpdateDeferred = $true
            Write-Warning "Direct Chrome preflight was inconclusive, so the healthy 3+1 bridge was preserved instead of being downgraded."
        } elseif ($bridgeHealth -and $bridgeHealth.browser.busy -eq 0 -and $bridgeHealth.browser.queued -eq 0) {
            Stop-PortOwner 8766 "ChatGPT web bridge"
            $bridgeHealth = $null
            $bridgeWasStopped = $true
        } else {
            Write-Warning "The browser-lane bridge update is waiting for current web work to finish; no running request was interrupted."
        }
    }

    if ($bridgeWasStopped -or -not (Test-Service "$BridgeUrl/health")) {
        if (-not $bridgeWasStopped -and (Test-TcpPort 8766)) {
            Wait-Service "$BridgeUrl/health" "Existing ChatGPT web bridge"
        } else {
            if ($desiredBridgeLanes -ge 2) { Start-ChromeApprovalWatcher }
            Start-Process -FilePath "node.exe" `
                -ArgumentList @((Join-Path $ProjectRoot "src\server.mjs")) `
                -WorkingDirectory $ProjectRoot `
                -WindowStyle Hidden `
                -RedirectStandardOutput (Join-Path $Logs "bridge.out.log") `
                -RedirectStandardError (Join-Path $Logs "bridge.err.log")
            Wait-Service "$BridgeUrl/health" "ChatGPT web bridge"
            Wait-BridgeLanes $expectedWorkLanes
            Set-Content -LiteralPath $BridgeStamp -Value $bridgeVersion -Encoding ASCII
        }
    }
    if (
        -not $bridgeUpdateDeferred -and
        (Test-Service "$BridgeUrl/health") -and
        -not (Test-Path -LiteralPath $BridgeStamp)
    ) {
        Set-Content -LiteralPath $BridgeStamp -Value $bridgeVersion -Encoding ASCII
    }

    if (-not (Test-TcpPort $AppServerPort)) {
        $codexCommand = (Get-Command "codex.cmd" -ErrorAction Stop).Source
        $appCommand = "& '$codexCommand' app-server --listen ws://127.0.0.1:$AppServerPort"
        Start-Process -FilePath "powershell.exe" `
            -ArgumentList @("-NoProfile", "-Command", $appCommand) `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "app-server.out.log") `
            -RedirectStandardError (Join-Path $Logs "app-server.err.log")
        Wait-TcpPort $AppServerPort "Codex app server"
    }

    if ((Test-TcpPort $AppProxyPort) -and -not (Test-Version $AppProxyStamp $appProxyVersion)) {
        $activeProxyClients = @(Get-NetTCPConnection -LocalPort $AppProxyPort -State Established -ErrorAction SilentlyContinue)
        if ($activeProxyClients.Count -eq 0) {
            Stop-PortOwner $AppProxyPort "Codex dashboard proxy"
        } else {
            Write-Warning "A Codex dashboard proxy update is waiting for $($activeProxyClients.Count) open Codex Web connection(s) to close. Existing tasks were not interrupted."
        }
    }

    if (-not (Test-TcpPort $AppProxyPort)) {
        Start-Process -FilePath "node.exe" `
            -ArgumentList @((Join-Path $ProjectRoot "src\app-server-proxy.mjs")) `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "app-proxy.out.log") `
            -RedirectStandardError (Join-Path $Logs "app-proxy.err.log")
        Wait-TcpPort $AppProxyPort "Codex dashboard proxy"
        Set-Content -LiteralPath $AppProxyStamp -Value $appProxyVersion -Encoding ASCII
    }
}

function Register-Workspace {
    if (-not $script:SupervisorReady) { return }
    $body = @{ path = $Workspace } | ConvertTo-Json
    $utf8Body = [System.Text.Encoding]::UTF8.GetBytes($body)
    try {
        Invoke-RestMethod -Uri "$SupervisorUrl/api/workspaces/register" -Method Post -ContentType "application/json; charset=utf-8" -Body $utf8Body -TimeoutSec 3 | Out-Null
    } catch {
        $script:SupervisorReady = $false
        Write-Warning "Workspace dashboard registration failed; Codex Web will continue without dashboard recording."
    }
}

function Show-Doctor {
    $chrome = Get-ItemProperty "HKCU:\Software\Google\Chrome\BLBeacon" -ErrorAction SilentlyContinue
    $browserState = $null
    try { $browserState = (Invoke-RestMethod -Uri "$BridgeUrl/debug" -TimeoutSec 3).browser.status } catch { }
    $phoneAlerts = try {
        $attention = Invoke-RestMethod -Uri "$SupervisorUrl/api/attention/status" -TimeoutSec 3
        if ($attention.configured) { "configured; queued=$($attention.queuedOperations)" } else { "not configured" }
    } catch { "supervisor update pending" }
    $checks = [ordered]@{
        Codex = (& codex --version 2>$null)
        OMP = (& omp --version 2>$null | Select-Object -First 1)
        Node = (& node --version 2>$null)
        Chrome = $chrome.version
        Supervisor = if (Test-Service "$SupervisorUrl/ready") { "ready" } elseif (Test-TcpPort 8770) { "listening but not ready (Codex fail-open enabled)" } else { "stopped (Codex fail-open enabled)" }
        Bridge = if (-not (Test-Service "$BridgeUrl/health")) { "stopped" } elseif ($browserState -eq "ready") { "ready" } else { "service ready; Chrome: $browserState" }
        BrowserRelay = if (Test-TcpPort $BrowserRelayPort) { "listening (extension badge must show on)" } else { "stopped" }
        AppServer = if (Test-TcpPort $AppProxyPort) { "ready via dashboard proxy" } else { "stopped" }
        PhoneAlerts = $phoneAlerts
        Runtime = $AgentHome
        Workspace = $Workspace
    }
    $checks.GetEnumerator() | Format-Table -AutoSize
    Write-Host ""
    Write-Host "Chrome first-time setup: open chrome://inspect/#remote-debugging, enable remote debugging, then click Allow."
    Write-Host "OpenCode one-time auth: run 'codex-web auth opencode', then enter '/login opencode-go' in OMP."
}

Initialize-Runtime
$command = if ($Arguments.Count) { $Arguments[0].ToLowerInvariant() } else { "" }

if ($command -eq "setup" -and $Arguments.Count -gt 1 -and $Arguments[1].ToLowerInvariant() -eq "chrome") {
    $chromePath = "C:\Program Files\Google\Chrome\Application\chrome.exe"
    if (-not (Test-Path -LiteralPath $chromePath)) { $chromePath = Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe" }
    if (-not (Test-Path -LiteralPath $chromePath)) { throw "Chrome executable not found." }
    Start-Process -FilePath $chromePath -ArgumentList "chrome://inspect/#remote-debugging"
    Write-Host "Enable Remote debugging and allow the local connection. Keep your signed-in ChatGPT tab open."
    exit 0
}

if ($command -eq "auth" -and $Arguments.Count -gt 1 -and $Arguments[1].ToLowerInvariant() -eq "opencode") {
    Write-Host "OMP will open. Enter /login opencode-go and paste the rotated key when prompted. OMP saves it in the codex-web profile."
    & omp --profile codex-web --cwd $Workspace
    exit $LASTEXITCODE
}

if ($command -eq "doctor") {
    Start-Services
    Show-Doctor
    exit 0
}

Start-Services
Register-Workspace

if ($command -eq "dashboard") {
    if ($script:SupervisorReady) {
        Start-Process "$SupervisorUrl/"
        Write-Host "Dashboard opened: $SupervisorUrl/"
    } else {
        Write-Warning "Dashboard is currently unavailable; Codex Web itself remains usable."
    }
    exit 0
}

$env:CODEX_HOME = $RuntimeHome
Remove-Item Env:CODEX_CI -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_THREAD_ID -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE -ErrorAction SilentlyContinue
$catalogOverride = 'model_catalog_json="{0}"' -f $RuntimeCatalog.Replace("\", "/")
$prompt = if ($Arguments.Count) { $Arguments -join " " } else { $null }
Write-Host "Codex Web workspace: $Workspace"
if ($script:SupervisorReady) {
    Write-Host "Dashboard: $SupervisorUrl/  |  Resume an old task inside Codex with /resume"
} else {
    Write-Warning "Dashboard recording is temporarily unavailable; Codex and /resume remain available."
}
if ($prompt) {
    & codex --remote "ws://127.0.0.1:$AppProxyPort" --cd $Workspace --sandbox danger-full-access -c $catalogOverride $prompt
} else {
    & codex --remote "ws://127.0.0.1:$AppProxyPort" --cd $Workspace --sandbox danger-full-access -c $catalogOverride
}
exit $LASTEXITCODE
