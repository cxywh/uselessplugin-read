param(
  [switch]$Wait,
  [switch]$WaitAfterExit,
  [string]$ResourcesDir = '',
  [string]$PluginDir = '',
  [string]$NodeExe = '',
  [string]$LogFile = ''
)

$ErrorActionPreference = 'Stop'
if (-not $ResourcesDir -and $env:DSH_RESOURCES_DIR) { $ResourcesDir = $env:DSH_RESOURCES_DIR }
if (-not $ResourcesDir) { throw 'ResourcesDir is required: pass -ResourcesDir <DSH resources directory> or set DSH_RESOURCES_DIR.' }
if (-not $PluginDir) { $PluginDir = Split-Path -Parent $PSScriptRoot }
if (-not $LogFile) { $LogFile = Join-Path $PluginDir 'desktop\deferred-install.log' }
$logDir = Split-Path -Parent $LogFile
if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
if (-not $NodeExe) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { $nodeCmd = Get-Command node -ErrorAction SilentlyContinue }
  if (-not $nodeCmd) { throw 'node executable was not found in PATH' }
  $NodeExe = $nodeCmd.Source
}

$patchScript = Join-Path $PluginDir 'scripts\patch-desktop-bridge.mjs'
$archive = Join-Path $ResourcesDir 'app.asar'
$appExe = Join-Path (Split-Path -Parent $ResourcesDir) 'DeepSeek Harness.exe'

function Write-InstallLog([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  try { Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8 } catch { }
  Write-Host $line
}

function Test-DshRunning {
  $running = Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $appExe) }
  return [bool]$running
}

function Invoke-Apply {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $NodeExe $patchScript apply --resources $ResourcesDir 2>&1
    $code = [int]$LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  foreach ($line in $output) { Write-Host ([string]$line) }
  return $code
}

function Wait-AndApply {
  Write-InstallLog "Waiting for DSH Desktop to exit before replacing $archive ..."
  while (Test-DshRunning) { Start-Sleep -Milliseconds 1000 }
  Start-Sleep -Milliseconds 800
  Write-InstallLog 'DSH Desktop exited. Applying the prepared desktop bridge archive.'
  $code = Invoke-Apply
  if ($code -eq 0) {
    Write-InstallLog 'PATCHED: app.asar now contains the reading desktop bridge. Start DSH Desktop to activate it.'
  } else {
    Write-InstallLog "FAILED: patch apply exited with code $code. See messages above and desktop\patch-state.json."
    throw "patch apply exited with code $code"
  }
}

try {
  if (-not (Test-Path -LiteralPath $archive)) { throw "Installed archive not found: $archive" }
  if (-not (Test-Path -LiteralPath $patchScript)) { throw "Patch script not found: $patchScript" }

  if ($WaitAfterExit) {
    Wait-AndApply
    exit 0
  }

  Write-InstallLog "Checking desktop bridge installation for $ResourcesDir"
  if (-not (Test-DshRunning)) {
    Write-InstallLog 'DSH Desktop is not running. Applying now.'
    $code = Invoke-Apply
    if ($code -ne 0) { throw "patch apply exited with code $code" }
    Write-InstallLog 'PATCHED: app.asar now contains the reading desktop bridge. Restart DSH Desktop if it was open.'
    exit 0
  }

  # Prepare/validate the new archive and make the backup. While DSH is running the
  # atomic rename is expected to fail with exit code 2 and leave app.asar.reading-new.
  Write-InstallLog 'DSH Desktop is running. Preparing the patched archive.'
  $code = Invoke-Apply
  if ($code -eq 0) {
    Write-InstallLog 'PATCHED: app.asar was replaced immediately. Restart DSH Desktop to activate it.'
    exit 0
  }
  if ($code -ne 2) { throw "patch apply exited with code $code" }

  if ($Wait) {
    Write-InstallLog 'Waiting in this process for DSH Desktop to exit (close DSH Desktop to finish installation).'
    Wait-AndApply
    exit 0
  }

  $psExe = (Get-Process -Id $PID).Path
  $arguments = @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'),
    '-WaitAfterExit', '-ResourcesDir', ('"' + $ResourcesDir + '"'),
    '-PluginDir', ('"' + $PluginDir + '"'), '-NodeExe', ('"' + $NodeExe + '"'),
    '-LogFile', ('"' + $LogFile + '"')
  ) -join ' '
  $commandLine = '"' + $psExe + '" ' + $arguments
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine }
  if ($created.ReturnValue -ne 0) {
    throw "Could not start the deferred installer (Win32_Process.Create returned $($created.ReturnValue))."
  }
  Write-InstallLog "DEFERRED: helper PID $($created.ProcessId) will replace app.asar after DSH Desktop exits. Restart DSH Desktop to activate the bridge."
  exit 0
} catch {
  Write-InstallLog ('FAILED: ' + $_.Exception.Message)
  exit 1
}
