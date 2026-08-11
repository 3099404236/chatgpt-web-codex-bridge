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
$SupervisorUrl = "http://127.0.0.1:8770"
$BridgeUrl = "http://127.0.0.1:8766"
$AppServerPort = 8771
$AppProxyPort = 8772
$BrowserRelayPort = 9224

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
    $env:CODEX_HOME = $RuntimeHome
    $env:WEB_AGENT_STATE_PATH = $StatePath
    $env:WEB_AGENT_SUPERVISOR_URL = $SupervisorUrl
    $env:BRIDGE_SESSION_STATE = $BridgeState
    $env:BRIDGE_AUDIT_LOG = Join-Path $Logs "bridge-requests.jsonl"
    $env:CHATGPT_BROWSER_MODE = "existing-chrome"
    $env:CHROME_DEVTOOLS_BROWSER_URL = "http://127.0.0.1:$BrowserRelayPort"
    $env:BRIDGE_TOOL_ALLOWLIST = "*"
    $env:NO_PROXY = "127.0.0.1,localhost,$env:NO_PROXY".TrimEnd(",")
    $env:no_proxy = $env:NO_PROXY

    if (-not (Test-Service "$SupervisorUrl/health")) {
        Start-Process -FilePath "node.exe" `
            -ArgumentList @((Join-Path $ProjectRoot "src\supervisor.mjs")) `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "supervisor.out.log") `
            -RedirectStandardError (Join-Path $Logs "supervisor.err.log")
        Wait-Service "$SupervisorUrl/health" "Workflow supervisor"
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

    if (-not (Test-Service "$BridgeUrl/health")) {
        Start-Process -FilePath "node.exe" `
            -ArgumentList @((Join-Path $ProjectRoot "src\server.mjs")) `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "bridge.out.log") `
            -RedirectStandardError (Join-Path $Logs "bridge.err.log")
        Wait-Service "$BridgeUrl/health" "ChatGPT web bridge"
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

    if (-not (Test-TcpPort $AppProxyPort)) {
        Start-Process -FilePath "node.exe" `
            -ArgumentList @((Join-Path $ProjectRoot "src\app-server-proxy.mjs")) `
            -WorkingDirectory $ProjectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $Logs "app-proxy.out.log") `
            -RedirectStandardError (Join-Path $Logs "app-proxy.err.log")
        Wait-TcpPort $AppProxyPort "Codex dashboard proxy"
    }
}

function Register-Workspace {
    $body = @{ path = $Workspace } | ConvertTo-Json
    $utf8Body = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri "$SupervisorUrl/api/workspaces/register" -Method Post -ContentType "application/json; charset=utf-8" -Body $utf8Body | Out-Null
}

function Show-Doctor {
    $chrome = Get-ItemProperty "HKCU:\Software\Google\Chrome\BLBeacon" -ErrorAction SilentlyContinue
    $browserState = $null
    try { $browserState = (Invoke-RestMethod -Uri "$BridgeUrl/debug" -TimeoutSec 3).browser.status } catch { }
    $checks = [ordered]@{
        Codex = (& codex --version 2>$null)
        OMP = (& omp --version 2>$null | Select-Object -First 1)
        Node = (& node --version 2>$null)
        Chrome = $chrome.version
        Supervisor = if (Test-Service "$SupervisorUrl/health") { "ready" } else { "stopped" }
        Bridge = if (-not (Test-Service "$BridgeUrl/health")) { "stopped" } elseif ($browserState -eq "ready") { "ready" } else { "service ready; Chrome: $browserState" }
        BrowserRelay = if (Test-TcpPort $BrowserRelayPort) { "listening (extension badge must show on)" } else { "stopped" }
        AppServer = if (Test-TcpPort $AppProxyPort) { "ready via dashboard proxy" } else { "stopped" }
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
    Start-Process "$SupervisorUrl/"
    Write-Host "Dashboard opened: $SupervisorUrl/"
    exit 0
}

$env:CODEX_HOME = $RuntimeHome
Remove-Item Env:CODEX_CI -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_THREAD_ID -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE -ErrorAction SilentlyContinue
$catalogOverride = 'model_catalog_json="{0}"' -f $RuntimeCatalog.Replace("\", "/")
$prompt = if ($Arguments.Count) { $Arguments -join " " } else { $null }
Write-Host "Codex Web workspace: $Workspace"
Write-Host "Dashboard: $SupervisorUrl/  |  Resume an old task inside Codex with /resume"
if ($prompt) {
    & codex --remote "ws://127.0.0.1:$AppProxyPort" --cd $Workspace --sandbox danger-full-access -c $catalogOverride $prompt
} else {
    & codex --remote "ws://127.0.0.1:$AppProxyPort" --cd $Workspace --sandbox danger-full-access -c $catalogOverride
}
exit $LASTEXITCODE
