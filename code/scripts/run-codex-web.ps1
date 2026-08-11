param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
& (Join-Path $PSScriptRoot "codex-web.ps1") @Arguments
exit $LASTEXITCODE
