param(
    [Parameter(Position = 0)]
    [string]$Prompt
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$RuntimeHome = Join-Path $ProjectRoot ".runtime\codex-home"
$RuntimeConfig = Join-Path $RuntimeHome "config.toml"
$RuntimeCatalog = Join-Path $RuntimeHome "model-catalog.json"
$SourceConfig = Join-Path $ProjectRoot "config\codex-web.toml"
$SourceCatalog = Join-Path $ProjectRoot "config\chatgpt-web-models.json"

New-Item -ItemType Directory -Force -Path $RuntimeHome | Out-Null
Copy-Item -LiteralPath $SourceConfig -Destination $RuntimeConfig -Force
Copy-Item -LiteralPath $SourceCatalog -Destination $RuntimeCatalog -Force
$env:CODEX_HOME = $RuntimeHome
$CatalogOverride = 'model_catalog_json="{0}"' -f $RuntimeCatalog.Replace('\', '/')

$LocalBypass = "127.0.0.1,localhost"
if ($env:NO_PROXY) {
    $env:NO_PROXY = "$LocalBypass,$env:NO_PROXY"
} else {
    $env:NO_PROXY = $LocalBypass
}
$env:no_proxy = $env:NO_PROXY

# Do not let a Codex process launched from inside the desktop app inherit the
# parent task's CI/thread identity or permission clamp.
Remove-Item Env:CODEX_CI -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_THREAD_ID -ErrorAction SilentlyContinue
Remove-Item Env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE -ErrorAction SilentlyContinue

Set-Location -LiteralPath $ProjectRoot
if ($Prompt) {
    codex exec --skip-git-repo-check --sandbox danger-full-access -c $CatalogOverride $Prompt
} else {
    codex --sandbox danger-full-access -c $CatalogOverride
}
