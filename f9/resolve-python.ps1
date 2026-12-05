# Resolve the interpreter for the F9 hold-to-talk helper.
# Order: data\config.json -> f9_python, then python (sibling pythonw.exe preferred).
# Prints one path on success, exits 1 when it cannot resolve anything usable.
# Kept in its own file because inlining this into a .bat means fighting cmd + PS quoting.
param([string]$Config = "")

# A configured path is only usable when it is a leaf whose extension is .exe
# (or has no extension at all). Test-Path alone is true for directories and for
# any regular file, so pointing f9_python at a folder or a .txt used to be
# accepted here and then failed at start.
function Test-Interpreter([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  # 0-byte file = the Microsoft Store alias stub under WindowsApps; starting it just opens the Store.
  if ($(Get-Item -LiteralPath $Path -Force).Length -le 0) { return $false }
  $ext = [System.IO.Path]::GetExtension($Path)
  if ($ext -eq "") { return $true }
  return ($ext -ieq ".exe")
}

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
if (Test-Interpreter $p) {
  $w = Join-Path (Split-Path -LiteralPath $p) "pythonw.exe"
  if (Test-Interpreter $w) { $p = $w }
  Write-Output $p
  exit 0
}
exit 1
