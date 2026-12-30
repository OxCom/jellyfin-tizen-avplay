. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
Assert-Env 'TIZEN_CERT_PROFILE'
$tools = Get-TizenTools

Push-Location $script:RepoRoot
try {
    if (-not (Test-Path 'www')) { throw 'www/ not found; run scripts\build-www.ps1 first' }

    # A leftover .wgt from an earlier run would otherwise be picked up as the result.
    New-Item -ItemType Directory -Force -Path $script:WgtDir | Out-Null
    Get-ChildItem -Path $script:WgtDir -Filter *.wgt | Remove-Item -Force

    & $tools.Tizen build-web -e ".*" -e gulpfile.babel.js -e README.md -e "node_modules/*" -e "package*.json" -e "yarn.lock" -e "docs/*" -e "tests/*" -e "scripts/*" -e "src/manifest.json" -e "CLAUDE.md" -e "graphify-out" -e "graphify-out/*" -e ".superpowers/*" -e ".research/*" -e "$($script:WgtDir)/*"
    if ($LASTEXITCODE -ne 0) { throw 'tizen build-web failed' }

    node scripts/set-app-id.mjs .buildResult/config.xml
    if ($LASTEXITCODE -ne 0) { throw 'set-app-id failed' }

    & $tools.Tizen package -t wgt -s $env:TIZEN_CERT_PROFILE -o $script:WgtDir -- .buildResult
    if ($LASTEXITCODE -ne 0) { throw 'tizen package failed' }

    Write-Host (Get-WgtPath)
} finally {
    Pop-Location
}
