$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\session-family"

Write-Host "[1/3] Building single-file MCP App UI..."
Push-Location $RepoRoot
try {
    if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
        npm install
    }
    npm run build
} finally {
    Pop-Location
}

Write-Host "[2/3] Syncing plugin to $TargetDir..."
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$ItemsToCopy = @(
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "package.json",
    "README.md",
    "assets",
    "rules",
    "skills",
    "server",
    "hooks",
    "dist",
    "node_modules"
)

foreach ($item in $ItemsToCopy) {
    $src = Join-Path $RepoRoot $item
    $dst = Join-Path $TargetDir $item
    if (Test-Path $src) {
        if (Test-Path $dst) {
            Remove-Item -Recurse -Force $dst
        }
        Copy-Item -Recurse -Force $src $dst
    }
}

Write-Host "[3/3] Installed session-family plugin to $TargetDir"
Write-Host "      Antigravity 2.0 discovers plugins automatically without restart."
