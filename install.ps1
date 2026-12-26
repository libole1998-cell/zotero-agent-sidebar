<#
.SYNOPSIS
  One-click setup script for Zotero Agent Sidebar on Windows.
  Creates a local Python virtual environment, installs bridge dependencies,
  builds the Zotero .xpi plugin, registers silent Windows startup, and starts the bridge.
#>

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $RepoRoot ".venv"
$PythonExe = Join-Path $VenvDir "Scripts\python.exe"
$PythonwExe = Join-Path $VenvDir "Scripts\pythonw.exe"
$PipExe = Join-Path $VenvDir "Scripts\pip.exe"
$ServerPy = Join-Path $RepoRoot "bridge\server.py"

Write-Host "[1/4] Creating Python virtual environment in $VenvDir ..." -ForegroundColor Cyan
if (-not (Test-Path $PythonExe)) {
    python -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to create Python virtual environment (exit $LASTEXITCODE)." }
}

Write-Host "[2/4] Installing bridge dependencies ..." -ForegroundColor Cyan
& $PipExe install -r (Join-Path $RepoRoot "bridge\requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "Failed to install bridge dependencies (exit $LASTEXITCODE)." }

Write-Host "[3/4] Building Zotero .xpi plugin package ..." -ForegroundColor Cyan
& $PythonExe (Join-Path $RepoRoot "build_xpi.py")
if ($LASTEXITCODE -ne 0) { throw "Failed to build Zotero .xpi package (exit $LASTEXITCODE)." }

Write-Host "[4/4] Registering silent background launcher & starting bridge ..." -ForegroundColor Cyan
$StartupDir = [Environment]::GetFolderPath("Startup")
$StartupVbs = Join-Path $StartupDir "ZoteroAgentBridge.vbs"
$VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$PythonwExe"" ""$ServerPy""", 0, False
"@
Set-Content -Path $StartupVbs -Value $VbsContent -Encoding ASCII

# Stop any older bridge instance and launch freshly
& (Join-Path $RepoRoot "bridge\stop_bridge.ps1") -ErrorAction SilentlyContinue
Start-Process -FilePath "wscript.exe" -ArgumentList "`"$StartupVbs`""
Start-Sleep -Seconds 3

try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:23120/api/health" -TimeoutSec 5
    Write-Host "`nBridge is ONLINE: $($health | ConvertTo-Json -Compress)" -ForegroundColor Green
} catch {
    Write-Warning "Bridge is still starting up. Check http://127.0.0.1:23120/api/health in a few seconds."
}

$Manifest = Get-Content -Raw -Encoding UTF8 (Join-Path $RepoRoot "plugin\manifest.json") | ConvertFrom-Json
$ExpectedXpi = Join-Path $RepoRoot "zotero-agent-sidebar-$($Manifest.version).xpi"
if (-not (Test-Path $ExpectedXpi)) {
    throw "Expected XPI not found: $ExpectedXpi"
}
Write-Host "`nDone! Install the plugin in Zotero:" -ForegroundColor Green
Write-Host "  Zotero -> Tools -> Plugins -> Gear Icon -> Install Plugin From File..."
Write-Host "  Select: $ExpectedXpi" -ForegroundColor Yellow
