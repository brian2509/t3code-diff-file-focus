# Keeps the diff-file-focus mod applied across T3 Code updates.
#   powershell -ExecutionPolicy Bypass -File watch.ps1 -Install     start now and at every logon
#   powershell -ExecutionPolicy Bypass -File watch.ps1 -Uninstall   stop and remove
#   powershell -ExecutionPolicy Bypass -File watch.ps1              run the watcher in this window
#
# An update replaces server.asar. When the watcher sees an unpatched archive it patches it as soon
# as T3 Code is closed. When the updater has just relaunched T3 Code (it started under two minutes
# ago, right after the archive changed), the watcher closes it, patches, and starts it again.
# Otherwise it shows a notification and patches the next time T3 Code quits.
param([switch]$Install, [switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$taskName = 'T3 Code diff mod watcher'
$appDir = Join-Path $env:LOCALAPPDATA 'Programs\t3code'
$cacheDir = Join-Path $env:APPDATA 't3code-v2\Cache'
$updaterDir = Join-Path $env:LOCALAPPDATA 't3code-updater'
$stateDir = $PSScriptRoot
# Test runs point the watcher at a throwaway copy of the app.
if ($env:T3MOD_TEST_DIR) {
  $appDir = Join-Path $env:T3MOD_TEST_DIR 'app'
  $cacheDir = Join-Path $env:T3MOD_TEST_DIR 'cache'
  $updaterDir = Join-Path $env:T3MOD_TEST_DIR 'updater'
  $stateDir = $env:T3MOD_TEST_DIR
}
$asar = Join-Path $appDir 'resources\server.asar'
$patcher = Join-Path $PSScriptRoot 'patch.mjs'
$logFile = Join-Path $stateDir 'watch.log'
$stateFile = Join-Path $stateDir 'watch.state.json'
# Patcher errors that mean the app's code no longer matches; anything else is worth retrying.
$shapeError = 'needs updating|expected one|not found|does not parse|another T3 Code version'

if ($Install -or $Uninstall) {
  Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  }
  # Stopping the task ends conhost but can leave its PowerShell child running.
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like "*$PSCommandPath*" -and $_.CommandLine -notmatch '-(Install|Uninstall)\b' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($Uninstall) { Write-Host "removed scheduled task '$taskName'"; exit 0 }
  # conhost --headless runs PowerShell without a console window.
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Re-applies the T3 Code diff-file-focus mod after updates.' | Out-Null
  Start-ScheduledTask -TaskName $taskName
  Write-Host "installed and started scheduled task '$taskName' (log: $logFile)"
  exit 0
}

function Write-Log([string]$message) {
  if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 1MB) { Move-Item $logFile "$logFile.old" -Force }
  Add-Content -Path $logFile -Value ("{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $message)
}

function Show-Toast([string]$title, [string]$text) {
  Write-Log "notify: $title. $text"
  if ($env:T3MOD_TEST_DIR -and -not $env:T3MOD_TEST_TOAST) { return }
  try {
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $escape = { param($s) [Security.SecurityElement]::Escape($s) }
    $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$(& $escape $title)</text><text>$(& $escape $text)</text></binding></visual></toast>")
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe')
    $notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))
  } catch {
    Write-Log "notification failed: $_"
  }
}

function Get-AppProcesses {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$appDir\*" -or $_.ExecutablePath -like "$updaterDir\*" })
}

function Get-Signature {
  if (-not (Test-Path $asar)) { return $null }
  $item = Get-Item $asar
  return '{0}:{1}' -f $item.Length, $item.LastWriteTimeUtc.Ticks
}

# The patcher's own fingerprint: a new mod version must get its chance on a build the old one failed on.
# .NET rather than Get-FileHash: started from PowerShell 7, Windows PowerShell inherits a module
# path where that cmdlet does not load.
function Get-PatcherStamp {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($patcher))) -replace '-', '').Substring(0, 16) }
  finally { $sha.Dispose() }
}

function Invoke-Patcher([string[]]$extra) {
  # Windows PowerShell turns a native command's stderr into terminating errors under 'Stop'.
  $ErrorActionPreference = 'Continue'
  $patchArgs = @($patcher, '--asar', $asar) + $extra
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) {
    $output = & $node.Source @patchArgs 2>&1 | ForEach-Object { "$_" } | Out-String
  } else {
    # No Node on PATH: T3 Code's own Electron runs the script as Node.
    $exe = Get-ChildItem $appDir -Filter 'T3 Code*.exe' | Where-Object Name -notlike 'Uninstall*' | Select-Object -First 1
    $env:ELECTRON_RUN_AS_NODE = '1'
    $output = & $exe.FullName @patchArgs 2>&1 | ForEach-Object { "$_" } | Out-String
    Remove-Item Env:ELECTRON_RUN_AS_NODE
  }
  return @{ ok = ($LASTEXITCODE -eq 0); output = $output.Trim() }
}

function Read-State {
  $state = [pscustomobject]@{ patched = $null; failed = $null; notified = $null }
  if (Test-Path $stateFile) {
    try {
      $saved = Get-Content $stateFile -Raw | ConvertFrom-Json
      foreach ($key in 'patched', 'failed', 'notified') { $state.$key = $saved.$key }
    } catch {}
  }
  return $state
}
function Save-State($state) { $state | ConvertTo-Json | Set-Content $stateFile }

function Wait-AppClosed {
  while (Get-AppProcesses) { Start-Sleep -Seconds 2 }
}

function Start-App {
  $exe = Get-ChildItem $appDir -Filter 'T3 Code*.exe' | Where-Object Name -notlike 'Uninstall*' | Select-Object -First 1
  if ($exe) { Start-Process $exe.FullName }
}

# One watcher per user session.
$mutexName = if ($env:T3MOD_TEST_DIR) { 'Local\t3mod-diff-file-focus-watch-test' } else { 'Local\t3mod-diff-file-focus-watch' }
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
if (-not $mutex.WaitOne(0)) { exit 0 }

Write-Log "watcher started (patcher $(Get-PatcherStamp))"
$state = Read-State
$lastSig = $null
$sigSeenAt = Get-Date

while ($true) {
  try {
    $sig = Get-Signature
    if ($sig -ne $lastSig) { $lastSig = $sig; $sigSeenAt = Get-Date }
    $stamp = Get-PatcherStamp
    # A build is settled per patcher version: a new patch.mjs gets checked against it again.
    $key = "${sig}|${stamp}"
    $known = $sig -eq $null -or $key -eq $state.patched -or $key -eq $state.failed
    # Let an update finish writing before touching the archive.
    if ($known -or ((Get-Date) - $sigSeenAt).TotalSeconds -lt 10) { Start-Sleep -Seconds 5; continue }

    $check = Invoke-Patcher @('--check')
    if ($check.output -match 'already patched') {
      $state.patched = $key; Save-State $state
      Write-Log "archive is patched ($sig)"
      continue
    }
    if (-not $check.ok) {
      if ($check.output -notmatch $shapeError) {
        # Cut short or locked, not a mismatch: try again shortly.
        Write-Log "check did not finish, retrying: $($check.output)"
        Start-Sleep -Seconds 30
        continue
      }
      $state.failed = $key; Save-State $state
      Write-Log "T3 Code changed beyond what the mod handles: $($check.output)"
      Show-Toast 'T3 Code diff mod needs an update' 'This T3 Code version changed the code the mod patches. The mod stays off until it is updated.'
      continue
    }

    # Unpatched and patchable.
    # @() keeps a single process an array; a lone CimInstance has no Count in Windows PowerShell.
    $procs = @(Get-AppProcesses)
    $relaunch = $false
    if ($procs.Count -gt 0) {
      $main = $procs | Where-Object { $_.ExecutablePath -like "$appDir\T3 Code*.exe" } | Sort-Object CreationDate | Select-Object -First 1
      $age = if ($main) { ((Get-Date) - $main.CreationDate).TotalSeconds } else { [double]::MaxValue }
      $sinceUpdate = ((Get-Date) - $sigSeenAt).TotalSeconds
      if ($age -lt 120 -and $sinceUpdate -lt 180) {
        Write-Log "T3 Code was just relaunched after an update; restarting it with the mod"
        $relaunch = $true
        $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 2
      } else {
        if ($state.notified -ne $key) {
          $state.notified = $key; Save-State $state
          Write-Log "unpatched build or new mod version while T3 Code runs; waiting for it to close"
          Show-Toast 'T3 Code diff mod waiting' 'T3 Code or the mod was updated. The mod applies the next time you quit T3 Code.'
        }
      }
      Wait-AppClosed
    }

    $result = Invoke-Patcher @()
    Write-Log $result.output
    if ($result.ok) {
      # When install.ps1 got there first, it already cleared the cache and may be starting the app.
      if ($result.output -notmatch 'already patched' -and (Test-Path $cacheDir)) { Remove-Item -Recurse -Force $cacheDir -ErrorAction SilentlyContinue }
      $lastSig = Get-Signature; $sigSeenAt = Get-Date
      $state.patched = "${lastSig}|${stamp}"; Save-State $state
      if ($result.output -match 'warning:') {
        Show-Toast 'T3 Code diff mod applied, PR tab skipped' 'The Diff panel mod is back. The PR Code tab changed and stays unmodded until the mod is updated.'
      }
      if ($relaunch) { Start-App }
    } elseif ($result.output -notmatch $shapeError) {
      # Locked (T3 Code reopened before the patch landed) or cut short: try again later.
      Write-Log 'patch did not finish; retrying after T3 Code closes again'
      if ($relaunch) { Start-App }
      Start-Sleep -Seconds 30
    } else {
      $state.failed = $key; Save-State $state
      Show-Toast 'T3 Code diff mod failed to apply' 'See watch.log next to the mod. The mod stays off until it is updated.'
      if ($relaunch) { Start-App }
    }
  } catch {
    Write-Log "error: $_"
    Start-Sleep -Seconds 30
  }
  Start-Sleep -Seconds 5
}
