$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TargetDirectory = "D:\npm-global"
$Target = Join-Path $TargetDirectory "codex-web.cmd"
$PowerShellTarget = Join-Path $TargetDirectory "codex-web.ps1"

if (-not (Test-Path -LiteralPath $TargetDirectory)) {
    throw "$TargetDirectory is not present on this machine. Set TargetDirectory to a folder already on PATH."
}

$source = Join-Path $ProjectRoot "scripts\codex-web.ps1"
$launcher = "& '$($source.Replace("'", "''"))' @args`r`nexit `$LASTEXITCODE`r`n"
$command = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PowerShellTarget`" %*`r`n"
Set-Content -LiteralPath $PowerShellTarget -Value $launcher -Encoding Unicode
Set-Content -LiteralPath $Target -Value $command -Encoding ASCII
Write-Host "Installed: $Target"
Write-Host "Run codex-web from any VS Code terminal."
