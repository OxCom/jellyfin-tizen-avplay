. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
Assert-Env 'JELLYFIN_WEB_SRC'

$webBranch = $env:JELLYFIN_WEB_BRANCH
if (-not $webBranch) { $webBranch = 'release-12.z' }

$webSrc = $env:JELLYFIN_WEB_SRC
if (-not [System.IO.Path]::IsPathRooted($webSrc)) { $webSrc = Join-Path $script:RepoRoot $webSrc }
$webSrc = [System.IO.Path]::GetFullPath($webSrc)

if (-not (Test-Path (Join-Path $webSrc '.git'))) {
    git clone -b $webBranch https://github.com/jellyfin/jellyfin-web.git $webSrc
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
} else {
    git -C $webSrc fetch origin $webBranch
    if ($LASTEXITCODE -ne 0) { throw 'git fetch failed' }
    git -C $webSrc checkout $webBranch
    if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
    git -C $webSrc merge --ff-only "origin/$webBranch"
    if ($LASTEXITCODE -ne 0) { throw 'git merge failed' }
}

$savedFonts = $env:USE_SYSTEM_FONTS
$savedWebDir = $env:JELLYFIN_WEB_DIR
try {
    Push-Location $webSrc
    try {
        npm ci --no-audit
        if ($LASTEXITCODE -ne 0) { throw 'npm ci (jellyfin-web) failed' }
        $env:USE_SYSTEM_FONTS = '1'
        npm run build:production
        if ($LASTEXITCODE -ne 0) { throw 'jellyfin-web build failed' }
    } finally {
        Pop-Location
    }

    Push-Location $script:RepoRoot
    try {
        $env:JELLYFIN_WEB_DIR = Join-Path $webSrc 'dist'
        npm ci --no-audit
        if ($LASTEXITCODE -ne 0) { throw 'npm ci (jellyfin-tizen) failed' }
    } finally {
        Pop-Location
    }
} finally {
    $env:USE_SYSTEM_FONTS = $savedFonts
    $env:JELLYFIN_WEB_DIR = $savedWebDir
}
Write-Host "www/ ready at $(Join-Path $script:RepoRoot 'www')"
