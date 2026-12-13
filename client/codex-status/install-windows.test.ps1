param([string]$Installer = (Join-Path $PSScriptRoot 'install-windows.ps1'))

$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
if ($errors) { throw 'The installer has syntax errors.' }

# Exercise the real installer preflight without registering jobs or writing configuration.
$checks = foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement.Extent.Text -match '^\$user\s*=') { break }
  $statement.Extent.Text
}
if (-not $checks -or $checks[-1] -notmatch 'node:sqlite') { throw 'Installer preflight boundary not found.' }

$installedNode = Get-Command node.exe -CommandType Application -All | Select-Object -First 1
$oldPath = $env:PATH
$temp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
New-Item -Path $temp -ItemType Directory | Out-Null
try {
  Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\where.exe') -Destination (Join-Path $temp 'node.exe')
  $env:PATH = $temp + ';' + $oldPath
  $env:HUMAN4AI_CODEX_STATUS_TOKEN = 'preflight-test-token'
  $BrowserPath = Join-Path $env:SystemRoot 'System32\where.exe'
  . ([scriptblock]::Create($checks -join "`n"))
  if ($node -ne $installedNode.Source) { throw 'Installer did not choose the first compatible Node executable.' }
  Write-Output 'Node selector skipped the incompatible executable and chose the installed Node.'
} finally {
  $env:PATH = $oldPath
  Remove-Item -LiteralPath (Join-Path $temp 'node.exe') -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
}
