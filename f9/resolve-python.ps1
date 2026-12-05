# Resolve and (optionally) launch the F9 hold-to-talk helper.
#
# Everything that touches a path lives here on purpose. The .bat wrapper used to
# validate and start the interpreter itself, which meant every value had to
# survive cmd quoting: `call :label "path"` re-parses its argument (%VAR% gets
# expanded a second time, ^ gets rewritten), a " in an inherited environment
# variable could run a command before any check, and the python.exe ->
# pythonw.exe sibling swap bypassed validation entirely. None of that can be
# fixed by adding more quotes, so the wrapper now passes no path values at all.
#
# Modes:
#   (default) / -Resolve   print the interpreter path, exit 0; exit 1 if none
#   -Launch                resolve, then start hold_to_talk.py with --data-dir
param(
  [string]$Config = "",
  [string]$Data = "",
  [switch]$Launch,
  [switch]$Resolve
)

$ErrorActionPreference = "Stop"

# f9\ -> plugins\ear\
$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }
$plugin = Split-Path -Parent $root
if (-not $Config) { $Config = Join-Path $plugin "data\config.json" }
if (-not $Data) { $Data = Join-Path $plugin "data\f9" }

# A candidate is usable only when it is a leaf, non-empty, and an .exe (or has no
# extension at all). Test-Path alone is true for directories and for any regular
# file, so a mis-typed config (a folder, a .txt) used to sail through here and
# blow up at start. A 0-byte file is the Microsoft Store alias stub under
# WindowsApps: starting it opens the Store instead of running Python.
function Test-Interpreter([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ($(Get-Item -LiteralPath $Path -Force).Length -le 0) { return $false }
  $ext = [System.IO.Path]::GetExtension($Path)
  if ($ext -eq "") { return $true }
  return ($ext -ieq ".exe")
}

# ...\Scripts\python.exe -> ...\Scripts\pythonw.exe when that sibling is itself
# valid; otherwise keep what we were given.
function Select-Windowed([string]$Path) {
  if (-not $Path) { return $null }
  if ([System.IO.Path]::GetExtension($Path) -ine ".exe") { return $Path }
  if ([System.IO.Path]::GetFileName($Path) -ine "python.exe") { return $Path }
  $w = Join-Path (Split-Path -Parent $Path) "pythonw.exe"
  if (Test-Interpreter $w) { return $w }
  return $Path
}

function Read-Config([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try {
    # Read as UTF-8 explicitly: Get-Content -Raw on Windows PowerShell 5.1 decodes
    # without BOM as ANSI (GBK here), which mangles CJK and can even eat quotes,
    # leaving valid JSON unparseable.
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    return (ConvertFrom-Json -InputObject $raw)
  } catch { return $null }
}

function Resolve-Interpreter {
  # 1. environment variable, read raw: no cmd parsing in between.
  # An embedded quote cannot be a real path, and deliberately is not "repaired"
  # -- that is exactly the shape that used to run a command.
  $envPath = $env:WHALELIFE_F9_PYTHON
  if (-not [string]::IsNullOrWhiteSpace($envPath)) {
    $envPath = $envPath.Trim()
    if ($envPath.StartsWith('"') -and $envPath.EndsWith('"') -and $envPath.Length -gt 2) {
      $envPath = $envPath.Substring(1, $envPath.Length - 2)
    }
    if ($envPath -notmatch '"' -and (Test-Interpreter $envPath)) {
      return (Select-Windowed $envPath)
    }
    Write-Host "[ear] WHALELIFE_F9_PYTHON is not a usable interpreter, ignoring it: $envPath"
  }

  # 2. plugin config: f9_python, then python.
  $j = Read-Config $Config
  if ($j) {
    foreach ($key in @("f9_python", "python")) {
      $v = $null
      if ($j.PSObject.Properties.Name -contains $key) { $v = [string]$j.$key }
      if (-not [string]::IsNullOrWhiteSpace($v)) {
        if (Test-Interpreter $v) { return (Select-Windowed $v) }
        Write-Host "[ear] $key in config.json is not a usable interpreter: $v"
      }
    }
  }

  # 3. PATH: pythonw.exe first, then python.exe.
  foreach ($name in @("pythonw.exe", "python.exe")) {
    foreach ($cmd in @(Get-Command $name -CommandType Application -ErrorAction SilentlyContinue)) {
      if (Test-Interpreter $cmd.Source) { return (Select-Windowed $cmd.Source) }
    }
  }
  return $null
}

$exe = Resolve-Interpreter
if (-not $exe) {
  if ($Launch) {
    Write-Host "[ear] No Python interpreter found (pythonw.exe)."
    Write-Host ""
    Write-Host "  Pick one:"
    Write-Host "    1. Open the ""ear"" plugin page in WhaleLife, fill ""F9 interpreter"" with the"
    Write-Host "       full path to pythonw.exe, e.g. K:\GPT-SoVITS\venv\Scripts\pythonw.exe"
    Write-Host "    2. Or set WHALELIFE_F9_PYTHON to that path and run this file again."
    Write-Host ""
    Write-Host "  Nothing was started."
    exit 1
  }
  exit 1
}

if (-not $Launch) {
  Write-Output $exe
  exit 0
}

$script = Join-Path $root "hold_to_talk.py"
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) {
  Write-Host "[ear] hold_to_talk.py is missing next to this script: $script"
  exit 1
}

# Config and log go to the plugin's data\f9, never this program dir, so that
# uninstalling the plugin does not leave files the host cannot account for.
if (-not (Test-Path -LiteralPath $Data)) { New-Item -ItemType Directory -Path $Data -Force | Out-Null }
foreach ($f in @("f9.json", "f9.log")) {
  $old = Join-Path $root $f
  $new = Join-Path $Data $f
  if ((Test-Path -LiteralPath $old -PathType Leaf) -and -not (Test-Path -LiteralPath $new)) {
    Move-Item -LiteralPath $old -Destination $new -Force -ErrorAction SilentlyContinue
  }
}

Write-Host "[ear] Starting F9 helper with: ""$exe"""
# Keep the helper from dropping __pycache__ into the program dir, which the host
# would then report as a file it cannot account for on uninstall.
$env:PYTHONDONTWRITEBYTECODE = "1"
try {
  Start-Process -FilePath $exe -ArgumentList @("`"$script`"", "--data-dir", "`"$Data`"") -WindowStyle Hidden
} catch {
  Write-Host "[ear] Failed to start: $($_.Exception.Message)"
  exit 1
}
exit 0
