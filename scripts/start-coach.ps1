param([switch]$Open)
# Use a recent installed Node for this process only. Leave the NVM default intact.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$oldPath = $env:Path
Push-Location -LiteralPath $root
try {
    $version = [version](node -p 'process.versions.node')
    if ($version -lt [version]'22.13.0') {
        $nvmHome = if ($env:NVM_HOME) { $env:NVM_HOME } else { Join-Path $env:APPDATA 'nvm' }
        $nodeFolder = Get-ChildItem -LiteralPath $nvmHome -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^v22\.\d+\.\d+$' -and [version]$_.Name.Substring(1) -ge [version]'22.13.0' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'node.exe')) } |
            Sort-Object { [version]$_.Name.Substring(1) } -Descending | Select-Object -First 1
        if (-not $nodeFolder) { throw 'Install Node 22.13 or later before starting the coach.' }
        $env:Path = "$($nodeFolder.FullName);$oldPath"
    }
    node node_modules/typescript/bin/tsc -b apps/bot-gui
    if ($LASTEXITCODE -ne 0) { throw 'Build failed. Check pnpm install --frozen-lockfile.' }
    if (-not (Test-Path -LiteralPath 'packages/environment-windows/bin/DesktopBridge.exe')) {
        node packages/environment-windows/scripts/build-native.mjs
        if ($LASTEXITCODE -ne 0) { Write-Warning 'Desktop setup failed. Built-in browser play is still available.' }
    }
    if ($Open) { node apps/bot-gui/dist/server.js --open-coach }
    else { node apps/bot-gui/dist/server.js }
    if ($LASTEXITCODE -ne 0) { throw 'The Game coach server stopped unexpectedly.' }
} finally {
    $env:Path = $oldPath
    Pop-Location
}
