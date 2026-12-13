param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('collector', 'office')]
  [string]$Mode
)

$ErrorActionPreference = 'Stop'
$settings = Join-Path $PSScriptRoot 'settings.json'
$config = Get-Content -LiteralPath $settings -Encoding UTF8 -Raw | ConvertFrom-Json
$script = if ($Mode -eq 'office') { 'office.mjs' } else { 'run-collector.mjs' }
$entry = Join-Path $PSScriptRoot $script
$log = Join-Path $PSScriptRoot ($Mode + '.log')
$arguments = '"' + $entry + '" "' + $settings + '"'
if ($Mode -eq 'collector') { $arguments += ' --watch' }
$process = Start-Process -FilePath $config.nodePath -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError ($log + '.errors')
exit $process.ExitCode
