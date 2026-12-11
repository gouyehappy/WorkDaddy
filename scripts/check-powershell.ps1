# PowerShell syntax check for published .ps1 scripts.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$scriptsDir = Join-Path $root 'scripts'
$files = @(Get-ChildItem -LiteralPath $scriptsDir -Filter '*.ps1' -File -Recurse)
if ($files.Count -eq 0) {
  Write-Error "No PowerShell scripts found: $scriptsDir"
  exit 1
}

$failures = @()
foreach ($file in $files) {
  $tokens = $null
  $errors = $null
  try {
    [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
  } catch {
    $failures += "$($file.Name): parse exception $($_.Exception.Message)"
    continue
  }
  if ($errors -and $errors.Count -gt 0) {
    foreach ($err in $errors) {
      $failures += "$($file.Name):$($err.Extent.StartLineNumber) $($err.Message)"
    }
  }
}

if ($failures.Count -gt 0) {
  $failures | ForEach-Object { Write-Host "PowerShell syntax error: $_" }
  exit 1
}

Write-Host "PowerShell syntax OK: $($files.Count) files"
exit 0