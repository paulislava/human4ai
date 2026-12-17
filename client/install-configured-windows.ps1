[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$ConfigFile,
  [Parameter(Mandatory=$true)][string]$Runtime,
  [Parameter(Mandatory=$true)][string]$Service,
  [string]$Node,
  [string]$Nssm,
  [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Utf8 = New-Object System.Text.UTF8Encoding $false
$Config = [ordered]@{}
$allowedKeys = @(
  'HUMAN4AI_URL', 'HUMAN4AI_VOICE_CLIENT_TOKEN', 'HUMAN4AI_CLIENT_ID',
  'VOICE_YANDEX_TOKEN', 'VOICE_PROVIDERS', 'VOICE_STATION', 'VOICE_STATION_NAMES', 'VOICE_STATION_ROOMS', 'VOICE_STATIONS'
)
$source = Get-Item -LiteralPath $ConfigFile
if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Укажите обычный файл настроек голосового моста'
}
foreach ($line in Get-Content -LiteralPath $source.FullName -Encoding UTF8) {
  if ($line -match '^([A-Z_]+)=(.*)$' -and $Matches[1] -cin $allowedKeys) {
    $Config[$Matches[1]] = $Matches[2]
  }
}
foreach ($key in $allowedKeys[0..2]) {
  if (-not $Config[$key]) { throw "В конфигурации голосового моста отсутствует $key" }
}
if ((-not $Config['VOICE_PROVIDERS'] -or $Config['VOICE_PROVIDERS'].Split(',') -contains 'alice') -and -not $Config['VOICE_YANDEX_TOKEN']) {
  throw 'В конфигурации моста Алисы отсутствует VOICE_YANDEX_TOKEN'
}
try { $url = [uri]$Config['HUMAN4AI_URL'] } catch { throw 'Некорректный адрес Human4AI' }
if (-not $url.IsAbsoluteUri -or $url.Scheme -notin @('http', 'https') -or
    ($url.Scheme -eq 'http' -and -not $url.IsLoopback) -or $url.UserInfo -or
    $url.AbsolutePath -ne '/' -or $url.Query -or $url.Fragment) {
  throw 'Укажите HTTPS-адрес Human4AI без пути, параметров и учётных данных'
}
if ($ValidateOnly) {
  Write-Host 'Голосовой мост: конфигурация службы Windows проверена'
  exit 0
}
if (-not $Node -or -not $Nssm) { throw 'Для системной службы Windows нужны Node.js 22+ и NSSM' }
if ($Service -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$') { throw 'Некорректное имя службы' }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Откройте PowerShell от имени администратора'
}

function Run-Checked([string]$Executable, [string[]]$Arguments) {
  & $Executable @Arguments | Out-Host
  if ($LASTEXITCODE -ne 0) {
    throw "$([IO.Path]::GetFileName($Executable)) завершился с кодом $LASTEXITCODE"
  }
}

function Set-PrivateRuntimeAcl([string]$Directory) {
  # Language-independent SIDs: administrators and SYSTEM write; LocalService reads.
  Run-Checked 'icacls.exe' @($Directory, '/inheritance:r', '/grant:r',
    '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-19:(OI)(CI)RX')
}

$Major = & $Node '-p' "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$Major -lt 22) { throw 'Установите Node.js 22 или новее' }
$Npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
if (-not $Npm) { throw 'npm.cmd не найден' }

$Release = Join-Path (Join-Path $Runtime 'releases') ([guid]::NewGuid().ToString('N'))
$Stage = Join-Path $env:TEMP "human4ai-bridge-build-$([guid]::NewGuid().ToString('N'))"
$runtimeItem = New-Item -ItemType Directory -Force -Path $Runtime
if ($runtimeItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
  throw 'Каталог службы не должен быть ссылкой'
}
Set-PrivateRuntimeAcl $Runtime
New-Item -ItemType Directory -Force -Path $Release, $Stage | Out-Null
$installComplete = $false

try {
  Copy-Item (Join-Path $Root 'package.json'), (Join-Path $Root 'package-lock.json'),
    (Join-Path $Root 'tsconfig.json') $Stage
  Copy-Item -Recurse (Join-Path $Root 'src') $Stage
  Push-Location $Stage
  try {
    Run-Checked $Npm @('ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund')
    Run-Checked $Node @('node_modules/typescript/bin/tsc')
  } finally { Pop-Location }

  foreach ($relative in @('config.js', 'bridge/protocol.js', 'voice/client.js',
      'voice/glagol.js', 'voice/stations.js', 'salute/local.js', 'salute/cloud.js', 'salute/discovery.js', 'salute/http.js')) {
    $target = Join-Path (Join-Path $Release 'dist') $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    Copy-Item (Join-Path (Join-Path $Stage 'dist') $relative) $target
  }
  Copy-Item (Join-Path $PSScriptRoot 'runtime-package.json') (Join-Path $Release 'package.json')
  Push-Location $Release
  try {
    Run-Checked $Npm @('install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
  } finally { Pop-Location }
  if ($Config['VOICE_YANDEX_TOKEN'] -and -not $Config['VOICE_STATIONS']) {
    $stations = & $Node (Join-Path $Root 'scripts\find-stations.mjs') --env 2>$null
    foreach ($line in $stations) {
      if ($line -match '^(VOICE_STATIONS|VOICE_STATION)=(.*)$' -and -not $Config[$Matches[1]]) {
        $Config[$Matches[1]] = $Matches[2]
      }
    }
    if ($Config['VOICE_YANDEX_TOKEN'] -and -not $Config['VOICE_STATIONS']) {
      Write-Warning 'Колонки пока не найдены. Для озвучки добавьте VOICE_STATIONS в настройки моста.'
    }
  }
  $envLines = foreach ($key in $Config.Keys) {
    if ($Config[$key] -match '[\r\n#]') { throw 'Некорректное значение в конфигурации моста' }
    "$key=$($Config[$key])"
  }
  [IO.File]::WriteAllLines((Join-Path $Release '.env'), [string[]]$envLines, $Utf8)

  $existing = Get-Service -Name $Service -ErrorAction SilentlyContinue
  $previousRegistry = $null
  $serviceCreated = $false
  $registryPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$Service"
  if ($existing) {
    $registry = Get-ItemProperty -LiteralPath $registryPath
    if (-not $registry.ImagePath.ToLowerInvariant().Contains('nssm')) {
      throw 'Существующая служба с таким именем не управляется NSSM'
    }
    $previousRegistry = Get-ItemProperty -LiteralPath (Join-Path $registryPath 'Parameters')
    if (-not $previousRegistry.AppDirectory -or
        -not $previousRegistry.AppDirectory.StartsWith((Join-Path $Runtime 'releases') + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw 'Существующая служба принадлежит другому установщику'
    }
  }
  try {
    if ($existing) {
      Stop-Service -Name $Service
      Run-Checked $Nssm @('set', $Service, 'Application', $Node)
      Run-Checked $Nssm @('set', $Service, 'AppParameters', 'dist\voice\client.js')
    } else {
      Run-Checked $Nssm @('install', $Service, $Node, 'dist\voice\client.js')
      $serviceCreated = $true
      Run-Checked $Nssm @('set', $Service, 'ObjectName', 'LocalService')
      Run-Checked $Nssm @('set', $Service, 'Start', 'SERVICE_AUTO_START')
    }
    Run-Checked $Nssm @('set', $Service, 'AppDirectory', $Release)
    Run-Checked $Nssm @('set', $Service, 'AppEnvironmentExtra', 'NODE_ENV=production', 'DOTENV_CONFIG_QUIET=true')
    Start-Service -Name $Service
    (Get-Service -Name $Service).WaitForStatus('Running', [TimeSpan]::FromSeconds(10))
  } catch {
    if ($serviceCreated) {
      Stop-Service -Name $Service -ErrorAction SilentlyContinue
      & $Nssm remove $Service confirm | Out-Null
    } elseif ($previousRegistry) {
      Stop-Service -Name $Service -ErrorAction SilentlyContinue
      foreach ($key in @('Application','AppParameters','AppDirectory','AppEnvironmentExtra')) {
        Set-ItemProperty -LiteralPath (Join-Path $registryPath 'Parameters') -Name $key -Value $previousRegistry.$key
      }
      Start-Service -Name $Service
    }
    throw
  }
  $installComplete = $true
  Write-Host "Голосовой мост запущен как системная служба $Service"
} finally {
  Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
  if (-not $installComplete) {
    Remove-Item -LiteralPath $Release -Recurse -Force -ErrorAction SilentlyContinue
  }
}
