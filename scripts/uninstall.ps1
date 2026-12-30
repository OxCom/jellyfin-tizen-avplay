. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
Assert-Env 'TIZEN_PACKAGE_ID'
$tools = Get-TizenTools
$tv = Connect-Tv $tools

& $tools.Tizen uninstall -p $env:TIZEN_PACKAGE_ID -t $tv.Name
if ($LASTEXITCODE -ne 0) { throw 'tizen uninstall failed' }
