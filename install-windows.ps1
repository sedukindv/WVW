# WVW 1.0.0 installer entry point for Windows 10/11 x64.
# Run PowerShell as Administrator from the extracted release directory.
[CmdletBinding()]
param(
    [string]$AppDir = "$env:ProgramData\WVW\app",
    [string]$DataDir = "$env:ProgramData\WVW\data"
)
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot 'deploy\install-windows.ps1'
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw "WVW Windows installer not found: $installer"
}
& $installer -AppDir $AppDir -DataDir $DataDir
