. (Join-Path $PSScriptRoot '_common.ps1')

Import-DotEnv
$tools = Get-TizenTools
$tv = Connect-Tv $tools

# Filtering happens in PowerShell because dlog tag filters do not match console output prefixes reliably.
& $tools.Sdb -s $tv.Serial dlog | Select-String -Pattern '\[AVPlay\w*\]|\[Settings\]|ConsoleMessage'
