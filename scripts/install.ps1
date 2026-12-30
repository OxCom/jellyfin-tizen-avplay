param([string]$Wgt)

. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
$tools = Get-TizenTools
$wgtPath = Get-WgtPath -Path $Wgt
$tv = Connect-Tv $tools

& $tools.Tizen install -n $wgtPath -t $tv.Name
if ($LASTEXITCODE -ne 0) { throw 'tizen install failed' }
