param(
    [int]$TimeoutSeconds = 240,
    [int]$ExpectedApprovals = 0,
    [int]$PollMilliseconds = 200,
    [int]$IdleExitSeconds = 30,
    [string]$LogPath = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# Keep this source file ASCII-only so Windows PowerShell 5.1 cannot misread an
# unmarked UTF-8 file. Build the localized Chrome labels from Unicode code
# points at runtime instead.
$ChineseRemoteDebuggingPrompt = -join ([char[]]@(
    0x8981, 0x5141, 0x8BB8, 0x8FDC, 0x7A0B,
    0x8C03, 0x8BD5, 0x5417, 0xFF1F
))
$ChineseRemoteDebuggingPromptAsciiQuestion =
    $ChineseRemoteDebuggingPrompt.Substring(0, $ChineseRemoteDebuggingPrompt.Length - 1) + "?"
$ChineseAllowButton = -join ([char[]]@(0x5141, 0x8BB8))

function Write-AutoAllowLog([string]$Message) {
    $line = "$(Get-Date -Format o) $Message"
    if ($LogPath) {
        $directory = Split-Path -Parent $LogPath
        if ($directory) { New-Item -ItemType Directory -Force -Path $directory | Out-Null }
        Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
    }
    Write-Output $line
}

function Get-ChromeTopLevelWindows {
    $chromeIds = @(Get-Process chrome -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    if ($chromeIds.Count -eq 0) { return @() }
    $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
        [System.Windows.Automation.TreeScope]::Children,
        [System.Windows.Automation.Condition]::TrueCondition
    )
    return @($windows | Where-Object { $chromeIds -contains $_.Current.ProcessId })
}

function Invoke-ExactRemoteDebuggingApproval {
    foreach ($window in @(Get-ChromeTopLevelWindows)) {
        try {
            $prompt = $null
            foreach ($promptName in @(
                "Allow remote debugging?",
                $ChineseRemoteDebuggingPrompt,
                $ChineseRemoteDebuggingPromptAsciiQuestion
            )) {
                $condition = [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::NameProperty,
                    $promptName
                )
                $prompt = $window.FindFirst(
                    [System.Windows.Automation.TreeScope]::Descendants,
                    $condition
                )
                if ($prompt) { break }
            }
            if (-not $prompt) { continue }

            foreach ($buttonName in @("Allow", $ChineseAllowButton)) {
                $nameCondition = [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::NameProperty,
                    $buttonName
                )
                $typeCondition = [System.Windows.Automation.PropertyCondition]::new(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [System.Windows.Automation.ControlType]::Button
                )
                $buttonCondition = [System.Windows.Automation.AndCondition]::new(
                    $nameCondition,
                    $typeCondition
                )
                $button = $window.FindFirst(
                    [System.Windows.Automation.TreeScope]::Descendants,
                    $buttonCondition
                )
                if (-not $button) { continue }
                $pattern = $null
                if (-not $button.TryGetCurrentPattern(
                    [System.Windows.Automation.InvokePattern]::Pattern,
                    [ref]$pattern
                )) { continue }
                ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
                Write-AutoAllowLog "Invoked the exact Chrome remote-debugging Allow button in process $($window.Current.ProcessId)."
                return $true
            }
        } catch {
            # Chrome can replace the prompt subtree between discovery and Invoke().
            # The next short polling pass will inspect the fresh UI tree.
        }
    }
    return $false
}

$deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSeconds))
$lastApprovalAt = $null
$approved = 0
Write-AutoAllowLog "Chrome remote-debugging approval watcher started."

while ((Get-Date) -lt $deadline) {
    if (Invoke-ExactRemoteDebuggingApproval) {
        $approved += 1
        $lastApprovalAt = Get-Date
        if ($ExpectedApprovals -gt 0 -and $approved -ge $ExpectedApprovals) { break }
        Start-Sleep -Milliseconds 350
        continue
    }
    if (
        $lastApprovalAt -and
        ((Get-Date) - $lastApprovalAt).TotalSeconds -ge [Math]::Max(1, $IdleExitSeconds)
    ) { break }
    Start-Sleep -Milliseconds ([Math]::Max(50, $PollMilliseconds))
}

Write-AutoAllowLog "Chrome remote-debugging approval watcher stopped after $approved approval(s)."
