# Resolve the interpreter for the F9 hold-to-talk helper.
# Order: data\config.json -> f9_python, then python (sibling pythonw.exe preferred).
# Prints one path on success, exits 1 when it cannot resolve anything readable.
# Kept in its own file because inlining this into a .bat means fighting cmd + PS quoting.
param([string]$Config = "")
$p = $null
if ($Config -and (Test-Path -LiteralPath $Config)) {
  try {
    # Read as UTF-8 explicitly: Get-Content -Raw on Windows PowerShell 5.1 decodes
    # without BOM as ANSI (GBK here), which mangles CJK and can even eat quotes,
    # leaving valid JSON unparseable.
    $raw = [System.IO.File]::ReadAllText($Config, [System.Text.Encoding]::UTF8)
    $j = ConvertFrom-Json -InputObject $raw
    if ($j.f9_python) { $p = [string]$j.f9_python }
    if (-not $p -and $j.python) { $p = [string]$j.python }
  } catch { }
}
if ($p -and (Test-Path -LiteralPath $p)) {
  $w = Join-Path (Split-Path -LiteralPath $p) "pythonw.exe"
  if (Test-Path -LiteralPath $w) { $p = $w }
  Write-Output $p
  exit 0
}
exit 1
