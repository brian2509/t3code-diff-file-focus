# Applies the diff-file-focus mod to the installed T3 Code once the app is closed, then relaunches it.
#   powershell -ExecutionPolicy Bypass -File install.ps1            apply once (re-run after updates)
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Watch     apply and keep applied (watch.ps1)
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Restore   remove the watcher and undo
param([switch]$Watch, [switch]$Restore)

$ErrorActionPreference = 'Stop'
trap { Write-Host "error: $_"; Read-Host 'Press Enter to close'; exit 1 }
$appDir = Join-Path $env:LOCALAPPDATA 'Programs\t3code'
$exe = Get-ChildItem $appDir -Filter 'T3 Code*.exe' | Where-Object Name -notlike 'Uninstall*' | Select-Object -First 1
$cacheDir = Join-Path $env:APPDATA 't3code-v2\Cache'
$watcher = Join-Path $PSScriptRoot 'watch.ps1'

function Get-AppProcesses {
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$appDir\*" }
}

$host.UI.RawUI.WindowTitle = 'T3 Code mod: diff file focus'
Start-Transcript -Path (Join-Path $PSScriptRoot 'install.log') -Append | Out-Null

$hadWatcher = [bool](Get-ScheduledTask -TaskName 'T3 Code diff mod watcher' -ErrorAction SilentlyContinue)
$keepWatching = -not $Restore -and ($Watch -or $hadWatcher)

if (Get-AppProcesses) {
  Write-Host 'Waiting for T3 Code to close. Quit it fully (File > Quit or the tray icon), then this continues.'
  while ($running = Get-AppProcesses) {
    Write-Host -NoNewline ("`r  still running: {0} process(es)   " -f @($running).Count)
    Start-Sleep -Seconds 2
  }
  Write-Host ''
}

# The watcher pauses only from here on, so this window closing while it waits leaves the watcher
# in place. It comes back afterwards when it was installed before or -Watch asks for it, and
# stays off after -Restore, or it would patch the restored archive again.
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $watcher -Uninstall | Out-Null

$patchArgs = @("$PSScriptRoot\patch.mjs") + $(if ($Restore) { @('--restore') } else { @() })
if (Get-Command node -ErrorAction SilentlyContinue) {
  & node @patchArgs
} else {
  # No Node on PATH: T3 Code's own Electron runs the script as Node.
  $env:ELECTRON_RUN_AS_NODE = '1'
  & $exe.FullName @patchArgs | Out-Host
  Remove-Item Env:ELECTRON_RUN_AS_NODE
}
$failed = $LASTEXITCODE -ne 0

# The web client's chunks are served as immutable, so the old chunks stay cached until this goes.
if (-not $failed -and (Test-Path $cacheDir)) {
  Remove-Item -Recurse -Force $cacheDir
  Write-Host "cleared $cacheDir"
}

Start-Process $exe.FullName
if ($keepWatching) { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $watcher -Install }

if ($failed) {
  Write-Host 'The mod did not apply; T3 Code restarted unchanged.'
  Stop-Transcript | Out-Null
  Read-Host 'Press Enter to close'
  exit 1
}
if ($Restore) {
  Write-Host 'Done. T3 Code is starting without the mod, and the watcher is removed.'
} elseif ($keepWatching) {
  Write-Host 'Done. T3 Code is starting with the mod; the watcher re-applies it after updates.'
} else {
  Write-Host 'Done. T3 Code is starting with the mod. Run this again after T3 Code updates, or use -Watch.'
}
Stop-Transcript | Out-Null
Start-Sleep -Seconds 3
