param(
    [int]$Port = 7011
)

. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
Assert-Env 'TIZEN_PACKAGE_ID', 'TIZEN_APP_NAME'
$tools = Get-TizenTools
$tv = Connect-Tv $tools

$appId = "$env:TIZEN_PACKAGE_ID.$env:TIZEN_APP_NAME"

$output = (& $tools.Sdb -s $tv.Serial shell 0 debug $appId) -join "`n"
if ($output -notmatch 'port:\s*(\d+)') {
    throw "could not find a debug port in sdb output: $output"
}
$remotePort = $Matches[1]

& $tools.Sdb -s $tv.Serial forward "tcp:$Port" "tcp:$remotePort"
if ($LASTEXITCODE -ne 0) { throw 'sdb forward failed' }

Write-Host "Open chrome://inspect or http://localhost:$Port (TV port $remotePort)"
