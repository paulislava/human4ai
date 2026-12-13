#Requires -RunAsAdministrator
param(
  [string]$Endpoint = $env:HUMAN4AI_CODEX_STATUS_ENDPOINT,
  [string[]]$ProfileRoots = @(),
  [string]$BrowserPath
)

$ErrorActionPreference = 'Stop'
$token = $env:HUMAN4AI_CODEX_STATUS_TOKEN
if ($token -cnotmatch '^[!-~]+$') {
  throw 'Set the desktop snapshot token in HUMAN4AI_CODEX_STATUS_TOKEN.'
}
if (-not $Endpoint) {
  $Endpoint = 'https://human4ai.paulislava.space'
}
if (-not $BrowserPath) {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe')
  )
  $BrowserPath = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (-not $BrowserPath -or -not (Test-Path -LiteralPath $BrowserPath -PathType Leaf)) {
  throw 'Install Chrome or set BrowserPath to the local Chromium executable.'
}
$BrowserPath = (Resolve-Path -LiteralPath $BrowserPath).ProviderPath
$node = $null
foreach ($candidate in Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue) {
  $path = $candidate.Source
  if (-not [IO.Path]::IsPathRooted($path)) { continue }
  try {
    & $path --no-warnings -e 'require(''node:sqlite'')' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      $node = $path
      break
    }
  } catch {
    continue
  }
}
if (-not $node) {
  throw 'Install a Node.js version with node:sqlite.'
}

$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$destination = Join-Path $env:LOCALAPPDATA 'Human4AI\CodexStatus'
$collectorTask = 'Human4AI Codex Status Collector'
$officeTask = 'Human4AI Codex Office Presentation'
New-Item -ItemType Directory -Force -Path $destination | Out-Null
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($user.User)
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($user.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
  $rule = New-Object Security.AccessControl.FileSystemAccessRule(
    $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
  )
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $destination -AclObject $acl

foreach ($taskName in @($collectorTask, $officeTask)) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName
  }
}
foreach ($file in @('collect.mjs', 'config.mjs', 'run-collector.mjs', 'office.mjs', 'stop-office-browser.ps1', 'run-task.ps1')) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $destination -Force
}
$roots = @($env:USERPROFILE) + $ProfileRoots
if ($env:CODEX_HOME) {
  $roots += $env:CODEX_HOME
}
$settings = [ordered]@{
  source = 'desktop'
  endpoint = $Endpoint
  token = $token
  profileRoots = @($roots | Select-Object -Unique)
  browserPath = $BrowserPath
  nodePath = $node
}
$configPath = Join-Path $destination 'settings.json'
$json = $settings | ConvertTo-Json -Depth 3 -Compress
$pendingConfig = $configPath + '.' + $PID + '.tmp'
try {
  [IO.File]::WriteAllText($pendingConfig, $json, [Text.UTF8Encoding]::new($false))
  $env:HUMAN4AI_CODEX_STATUS_PENDING = $pendingConfig
  $env:HUMAN4AI_CODEX_STATUS_MODULES = $destination
  @'
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const module = name => pathToFileURL(join(process.env.HUMAN4AI_CODEX_STATUS_MODULES, name));
const { readSettings } = await import(module('config.mjs'));
const { discoverProfiles } = await import(module('collect.mjs'));
discoverProfiles(readSettings(process.env.HUMAN4AI_CODEX_STATUS_PENDING).profileRoots);
'@ | & $node --input-type=module -
  if ($LASTEXITCODE -ne 0) {
    throw 'The collector settings or Codex profile roots are invalid.'
  }
  if (Test-Path -LiteralPath $configPath) {
    $changed = [IO.File]::ReadAllText($configPath) -cne $json
    [IO.File]::Replace($pendingConfig, $configPath, [System.Management.Automation.Language.NullString]::Value)
  } else {
    $changed = $true
    [IO.File]::Move($pendingConfig, $configPath)
  }
  if ($changed) {
    Remove-Item -LiteralPath (Join-Path $destination 'last-collection') -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item -LiteralPath $pendingConfig -Force -ErrorAction SilentlyContinue
  Remove-Item Env:HUMAN4AI_CODEX_STATUS_PENDING, Env:HUMAN4AI_CODEX_STATUS_MODULES -ErrorAction SilentlyContinue
}

$runner = Join-Path $destination 'run-task.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$taskArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $runner + '"'
$collectorAction = New-ScheduledTaskAction -Execute $powershell -Argument ($taskArgs + ' collector')
$startup = New-ScheduledTaskTrigger -AtStartup
$regular = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Hours 5)
$collectorPrincipal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType S4U -RunLevel Limited
$collectorSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName $collectorTask -Trigger @($startup, $regular) -Action $collectorAction `
  -Settings $collectorSettings -Principal $collectorPrincipal -Force | Out-Null

$officeAction = New-ScheduledTaskAction -Execute $powershell -Argument ($taskArgs + ' office')
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
$officePrincipal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$officeSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $officeTask -Trigger $logon -Action $officeAction `
  -Settings $officeSettings -Principal $officePrincipal -Force | Out-Null

Start-ScheduledTask -TaskName $collectorTask
try {
  Start-ScheduledTask -TaskName $officeTask
} catch {
  Write-Host 'The office presentation task starts at the next Windows sign-in.'
}
