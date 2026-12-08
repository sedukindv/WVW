# Windows 10/11 x64. Run from the unpacked release, not inside a ZIP.
[CmdletBinding()]
param([string]$AppDir = "$env:ProgramData\WVW\app", [string]$DataDir = "$env:ProgramData\WVW\data")
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitOperatingSystem) { throw 'WVW installer requires Windows x64.' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64') { throw 'This installer supports Windows x64.' }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Open PowerShell as Administrator and run this installer again.' }
$sourceRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$AppDir = [IO.Path]::GetFullPath($AppDir)
$DataDir = [IO.Path]::GetFullPath($DataDir)
function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $Executable" }
}
function Update-Path {
    $env:PATH = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
}
function Find-Python {
    foreach ($candidate in @('python', "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe", "$env:ProgramFiles\Python312\python.exe")) {
        if (Get-Command $candidate -ErrorAction SilentlyContinue) {
            if ((Get-Command $candidate).Source -like '*\Microsoft\WindowsApps\*') { continue }
            & $candidate -c 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)' 2>$null
            if ($LASTEXITCODE -eq 0) { return $candidate }
        }
    }
    return $null
}
$python = Find-Python
if (-not $python) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'Install Microsoft App Installer (winget), then run this script again.' }
    Invoke-Checked 'winget' @('install','--id','Python.Python.3.12','--exact','--scope','machine','--silent','--accept-package-agreements','--accept-source-agreements')
    Update-Path
    $python = Find-Python
    if (-not $python) { throw 'Python 3.11+ was not found after installation. Reopen PowerShell.' }
}
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue) -or -not (Get-Command ffprobe -ErrorAction SilentlyContinue)) {
    Invoke-Checked 'winget' @('install','--id','Gyan.FFmpeg','--exact','--scope','machine','--silent','--accept-package-agreements','--accept-source-agreements')
    Update-Path
    if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue) -or -not (Get-Command ffprobe -ErrorAction SilentlyContinue)) { throw 'FFmpeg/FFprobe not found. Reopen PowerShell and repeat installation.' }
}
$service = Get-Service -Name WVW -ErrorAction SilentlyContinue
if ($service -and $service.Status -ne 'Stopped') { Stop-Service -Name WVW; $service.WaitForStatus('Stopped',[TimeSpan]::FromSeconds(45)) }
$oldDirectory = Get-Location
try {
    Set-Location -LiteralPath $sourceRoot
    Invoke-Checked $python @('-m','wvw.installation','stage','--source',$sourceRoot,'--root',$AppDir)
    Set-Location -LiteralPath $AppDir
    $venvPython = Join-Path $AppDir '.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $venvPython)) { Invoke-Checked $python @('-m','venv',(Join-Path $AppDir '.venv')) }
    Invoke-Checked $venvPython @('-m','pip','install','--upgrade','pip')
    Invoke-Checked $venvPython @('-m','pip','install','-r','requirements.txt')
    Invoke-Checked $venvPython @('-m','wvw.installation','media','--root',$AppDir,'--platform','windows_amd64')
    Invoke-Checked $venvPython @('-m','wvw.installation','validate-data','--root',$AppDir,'--data',$DataDir)
    if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force > $null }
    # Restrict configuration, keys and future recordings to local admins/SYSTEM.
    Invoke-Checked 'icacls' @($DataDir,'/inheritance:r','/grant:r','*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F','/T','/Q')
    Invoke-Checked $venvPython @('-m','wvw.installation','configure','--root',$AppDir,'--data',$DataDir,'--platform','windows_amd64')
    $instance = Join-Path $DataDir 'installation.json'
    $startScript = Join-Path $AppDir 'Start-WVW.ps1'
    $quotedPython = $venvPython.Replace("'","''")
    $quotedConfig = $instance.Replace("'","''")
    $quotedRoot = $AppDir.Replace("'","''")
    "Set-Location -LiteralPath '$quotedRoot'`r`n& '$quotedPython' -m wvw.service_runtime --config '$quotedConfig'" | Set-Content -LiteralPath $startScript -Encoding UTF8
    $answer = Read-Host 'Install/start WVW as a Windows service? [Y/n]'
    if ($answer -notin @('n','no','н','нет')) {
        Invoke-Checked $venvPython @('-m','wvw.installation','winsw','--root',$AppDir)
        $serviceExe = Join-Path $AppDir 'bin\WVW-Service.exe'
        $escape = { param($value) [Security.SecurityElement]::Escape($value) }
        $xml = @"
<service>
  <id>WVW</id><name>WVW Video Workspace</name><description>WVW and dedicated local MediaMTX</description>
  <executable>$(& $escape $venvPython)</executable>
  <arguments>-m wvw.service_runtime --config &quot;$(& $escape $instance)&quot;</arguments>
  <workingdirectory>$(& $escape $AppDir)</workingdirectory>
  <env name="PATH" value="$(& $escape $env:PATH)" />
  <logpath>$(& $escape (Join-Path $DataDir 'service-logs'))</logpath>
  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>
  <onfailure action="restart" delay="10 sec" /><stoptimeout>30 sec</stoptimeout><startmode>Automatic</startmode>
</service>
"@
        $xml | Set-Content -LiteralPath (Join-Path $AppDir 'bin\WVW-Service.xml') -Encoding UTF8
        if (-not $service) { Invoke-Checked $serviceExe @('install') }
        Invoke-Checked $serviceExe @('start')
    } else { Write-Host "Manual start: powershell -File `"$startScript`"" }
    Write-Host 'Installation completed. Existing users, settings and recordings are preserved.'
    Write-Host 'If LAN access was enabled, allow the chosen web port in your firewall. MediaMTX ports stay local.'
} finally { Set-Location -LiteralPath $oldDirectory.Path }
