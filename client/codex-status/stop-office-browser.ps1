param(
  [Parameter(Mandatory = $true)][string]$BrowserPath,
  [Parameter(Mandatory = $true)][string]$BrowserProfile
)

$ErrorActionPreference = 'Stop'
$browserName = [IO.Path]::GetFileName($BrowserPath)
$pattern = '(?i)(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+))(?=\s|$)'
foreach ($browserProcess in Get-CimInstance Win32_Process -Filter ("Name='" + $browserName.Replace("'", "''") + "'")) {
  if ($browserProcess.ExecutablePath -ne $BrowserPath -or $browserProcess.CommandLine -notmatch $pattern) {
    continue
  }
  $profile = ($Matches[1], $Matches[2], $Matches[3] | Where-Object { $_ })[0]
  if ($profile -eq $BrowserProfile) {
    Stop-Process -Id $browserProcess.ProcessId -Force -ErrorAction SilentlyContinue
  }
}
