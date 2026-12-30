$ErrorActionPreference = 'Stop'

$script:RepoRoot = Split-Path -Parent $PSScriptRoot
$script:WgtDir = 'dist-wgt'

# Format: KEY=value, optional "export " prefix, optional surrounding quotes, whole-line # comments.
# A variable that is already set in the environment wins over the file.
function Import-DotEnv {
    param([string]$Path = (Join-Path $script:RepoRoot '.env'))
    if (-not (Test-Path $Path)) { return }
    foreach ($line in Get-Content $Path) {
        if ($line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { continue }
        $key = $Matches[1]
        $value = $Matches[2].Trim()
        if ($value -match '^"(.*)"$' -or $value -match "^'(.*)'$") { $value = $Matches[1] }
        if (-not [Environment]::GetEnvironmentVariable($key, 'Process')) {
            [Environment]::SetEnvironmentVariable($key, $value, 'Process')
        }
    }
}

function Assert-Env {
    param([string[]]$Name)
    foreach ($n in $Name) {
        if (-not [Environment]::GetEnvironmentVariable($n, 'Process')) {
            throw "$n is not set (see .env.example)"
        }
    }
}

function Get-TizenTools {
    $studio = $env:TIZEN_STUDIO
    if (-not $studio) { $studio = 'C:\tizen-studio' }
    $tools = @{
        Sdb   = Join-Path $studio 'tools\sdb.exe'
        Tizen = Join-Path $studio 'tools\ide\bin\tizen.bat'
    }
    foreach ($path in $tools.Values) {
        if (-not (Test-Path $path)) { throw "$path not found. Set TIZEN_STUDIO in .env." }
    }
    return $tools
}

# Returns the sdb serial (address:port) and the device name (third column of
# `sdb devices`), which is what `tizen install -t` expects.
function Connect-Tv {
    param([hashtable]$Tools)
    Assert-Env 'TV_ADDRESS'
    & $Tools.Sdb connect $env:TV_ADDRESS | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'sdb connect failed' }

    $pattern = '^(' + [regex]::Escape($env:TV_ADDRESS) + '(?::\d+)?)\s+device\s*(\S*)'
    foreach ($line in (& $Tools.Sdb devices)) {
        if ($line -match $pattern) {
            $name = $Matches[2]
            if (-not $name) { $name = $Matches[1] }
            return @{ Serial = $Matches[1]; Name = $name }
        }
    }
    throw "TV $($env:TV_ADDRESS) is not listed as an online device by sdb devices"
}

function Get-WgtPath {
    param([string]$Path)
    if ($Path) {
        if ($Path -notlike '*.wgt') { throw "$Path is not a .wgt file" }
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Path not found" }
        return (Resolve-Path -LiteralPath $Path).ProviderPath
    }
    $dir = Join-Path $script:RepoRoot $script:WgtDir
    if (-not (Test-Path $dir)) { throw "$dir not found; run scripts\package-wgt.ps1 first" }
    $wgt = Get-ChildItem -Path $dir -Filter *.wgt | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $wgt) { throw "no .wgt in $dir; run scripts\package-wgt.ps1 first" }
    return $wgt.FullName
}
