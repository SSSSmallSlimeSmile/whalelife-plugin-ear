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

# A candidate is usable only when it is a leaf, non-empty, and an .exe.
# Test-Path alone is true for directories and for any regular file, so a
# mis-typed config (a folder, a .txt) used to sail through here and blow up at
# start. A 0-byte file is the Microsoft Store alias stub under WindowsApps:
# starting it opens the Store instead of running Python. Filesystem errors
# (permission, vanished mid-check) count as "not usable" rather than aborting
# the whole lookup -- the next candidate may well be fine.
function Test-Interpreter([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if ($Path.Contains('"')) { return $false }
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $Path -Force).Length -le 0) { return $false }
  } catch { return $false }
  return ([System.IO.Path]::GetExtension($Path) -ieq ".exe")
}

# ...\Scripts\python.exe -> ...\Scripts\pythonw.exe when that sibling is itself
# valid; otherwise keep what we were given.
function Select-Windowed([string]$Path) {
  if (-not $Path) { return $null }
  if ([System.IO.Path]::GetFileName($Path) -ine "python.exe") { return $Path }
  $w = Join-Path (Split-Path -Parent $Path) "pythonw.exe"
  if (Test-Interpreter $w) { return $w }
  return $Path
}

function Read-Config([string]$Path) {
  if (-not $Path) { return $null }
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    # Read as UTF-8 explicitly: Get-Content -Raw on Windows PowerShell 5.1 decodes
    # without BOM as ANSI (GBK here), which mangles CJK and can even eat quotes,
    # leaving valid JSON unparseable.
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    return (ConvertFrom-Json -InputObject $raw)
  } catch { return $null }
}

# Same hotkey grammar as ui.ts / index.ts: optional modifiers (no repeats),
# then exactly one key. Anything else is rejected rather than guessed at.
#   "F9+F10"        -> null (two keys)
#   "Ctrl+Ctrl+F9"  -> null (repeated modifier)
#   "Bogus+F9"      -> null (unknown modifier)
#   " ctrl + f9 "   -> CTRL+F9
function Normalize-Hotkey([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  $t = ($Value -replace '\s', '').ToUpperInvariant()
  if ($t -notmatch '^(?:(?:CTRL|ALT|SHIFT|WIN)\+)*(?:F[1-9]|F1[0-2]|[A-Z]|[0-9])$') { return $null }
  $parts = $t.Split('+')
  if ($parts.Count -gt 1) {
    $mods = $parts[0..($parts.Count - 2)]
    if (@($mods | Sort-Object -Unique).Count -ne $mods.Count) { return $null }
  }
  return $t
}

# Copy a program-dir leftover into data\f9\legacy under a unique name, then
# remove the original. Copies are exclusive (the third argument says do not
# overwrite): if the name is taken, try another. Overwriting a previous
# archive would quietly destroy somebody's real settings.
# "exists" is not "complete". A publish killed mid-copy leaves a truncated
# file behind. If the next pass only tests existence, it archives the good
# original away and the helper then reads the fragment and falls back to
# defaults -- which looks exactly like "my settings were reset".
function Test-StrictJson([string]$Text) {
  # PowerShell 5.1's ConvertFrom-Json is looser than JSON: it takes bare keys,
  # single-quoted values and trailing commas. Node and Python reject those, so a
  # file only PowerShell can read must not be treated as a good config -- else a
  # fragment passes here, the real original gets archived, helper falls back.
  $t = $Text.Trim()
  if ($t.Length -lt 2) { return $false }
  if ($t[0] -ne [char]0x7B -or $t[$t.Length - 1] -ne [char]0x7D) { return $false }
  $n = $t.Length
  $i = 0
  $inStr = $false
  $esc = $false
  while ($i -lt $n) {
    $c = $t[$i]
    if ($inStr) {
      if ($esc) { $esc = $false }
      elseif ($c -eq [char]0x5C) { $esc = $true }
      elseif ($c -eq [char]0x22) { $inStr = $false }
    } else {
      if ($c -eq [char]0x27) { return $false }
      if ($c -eq [char]0x22) { $inStr = $true }
      elseif ($c -eq [char]0x3A) {
        $j = $i - 1
        while ($j -ge 0 -and [char]::IsWhiteSpace($t[$j])) { $j-- }
        if ($j -lt 0 -or $t[$j] -ne [char]0x22) { return $false }
      }
      elseif ($c -eq [char]0x2C) {
        $j = $i + 1
        while ($j -lt $n -and [char]::IsWhiteSpace($t[$j])) { $j++ }
        if ($j -lt $n -and ($t[$j] -eq [char]0x7D -or $t[$j] -eq [char]0x5D)) { return $false }
      }
      elseif ($c -eq [char]0x2F -and $i + 1 -lt $n -and ($t[$i + 1] -eq [char]0x2F -or $t[$i + 1] -eq [char]0x2A)) {
        return $false
      }
    }
    $i++
  }
  if ($inStr) { return $false }
  return $true
}

function Test-UsableData([string]$Path, [string]$Name) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  try {
    if ($Name -eq "f9.json") {
      $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
      if ([string]::IsNullOrWhiteSpace($raw)) { return $false }
      if (-not (Test-StrictJson $raw)) { return $false }
      $obj = $raw | ConvertFrom-Json -ErrorAction Stop
      # Arrays / strings / numbers all parse fine, but the helper only accepts a dict.
      # Accepting them here would let a fragment pass as a good file.
      return ($obj -is [System.Management.Automation.PSCustomObject])
    }
    return ((Get-Item -LiteralPath $Path -Force).Length -gt 0)
  } catch { return $false }
}

# $Tag marks why the copy was made (e.g. "leftover" = judged a fragment).
# The backup does not depend on the judgement: that check is best-effort
# (PowerShell 5.1 parses looser JSON than the Python helper accepts), so any
# file about to be deleted is copied first. Worst case is one extra unused
# copy in legacy; the user settings are never lost.
function Archive-Old([string]$Old, [string]$Name, [string]$Legacy, [string]$Tag = "") {
  if (-not (Test-Path -LiteralPath $Legacy -PathType Container)) {
    New-Item -ItemType Directory -Path $Legacy -Force | Out-Null
  }
  $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
  $tagPart = if ($Tag) { "." + $Tag } else { "" }
  $srcLen = (Get-Item -LiteralPath $Old -Force).Length
  $dest = $null
  for ($n = 0; $n -lt 5; $n++) {
    $suffix = if ($n -eq 0) { "" } else { "-" + [guid]::NewGuid().ToString("N").Substring(0, 6) }
    $try = Join-Path $Legacy ($Name + "." + $stamp + $tagPart + $suffix)
    try {
      [System.IO.File]::Copy($Old, $try, $false)
      $dest = $try
      break
    } catch [System.IO.IOException] { continue }
  }
  if (-not $dest) { throw "5 archive names all collided" }
  if (-not (Test-Path -LiteralPath $dest -PathType Leaf)) { throw "archive copy did not land" }
  if ($srcLen -gt 0 -and (Get-Item -LiteralPath $dest -Force).Length -le 0) { throw "archive copy is empty" }
  Remove-Item -LiteralPath $Old -Force -ErrorAction Stop
  return $dest
}

function Resolve-Interpreter([string]$ConfigPath) {
  # 1. environment variable, read raw: no cmd parsing in between.
  # An embedded quote cannot be a real path, and deliberately is not "repaired"
  # -- that is exactly the shape that used to run a command.
  $envPath = $env:WHALELIFE_F9_PYTHON
  if (-not [string]::IsNullOrWhiteSpace($envPath)) {
    $envPath = $envPath.Trim()
    if ($envPath.StartsWith('"') -and $envPath.EndsWith('"') -and $envPath.Length -gt 2) {
      $envPath = $envPath.Substring(1, $envPath.Length - 2)
    }
    if (Test-Interpreter $envPath) { return (Select-Windowed $envPath) }
    Write-Host "[ear] WHALELIFE_F9_PYTHON is not a usable interpreter, ignoring it: $envPath"
  }

  # 2. plugin config: f9_python, then python.
  $j = Read-Config $ConfigPath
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

  # 3. PATH: pythonw.exe first, then python.exe. -All matters: the first hit for
  # a name may be an unusable stub (e.g. the 0-byte WindowsApps alias), and the
  # real interpreter further along PATH must still be tried.
  foreach ($name in @("pythonw.exe", "python.exe")) {
    foreach ($cmd in @(Get-Command $name -CommandType Application -All -ErrorAction SilentlyContinue)) {
      if (Test-Interpreter $cmd.Source) { return (Select-Windowed $cmd.Source) }
    }
  }
  return $null
}

# Windows argv quoting. Start-Process joins ArgumentList into one command line,
# so each item has to be quoted by hand: a trailing backslash before the closing
# quote would otherwise escape it, and an embedded quote would move the boundary.
function Quote-Arg([string]$a) {
  if ($null -eq $a) { $a = "" }
  if ($a -eq "") { return '""' }
  if ($a -notmatch '[\s"]' -and -not $a.EndsWith("\")) { return $a }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($ch in $a.ToCharArray()) {
    if ($ch -eq "\") { $bs++; continue }
    if ($ch -eq '"') {
      [void]$sb.Append("\" * (2 * $bs + 1))
      [void]$sb.Append('"')
      $bs = 0
      continue
    }
    if ($bs -gt 0) { [void]$sb.Append("\" * $bs); $bs = 0 }
    [void]$sb.Append($ch)
  }
  if ($bs -gt 0) { [void]$sb.Append("\" * (2 * $bs)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

try {
  # f9\ -> plugins\ear\
  $root = $PSScriptRoot
  if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }
  $plugin = Split-Path -Parent $root
  if (-not $Config) { $Config = Join-Path $plugin "data\config.json" }
  if (-not $Data) { $Data = Join-Path $plugin "data\f9" }

  $exe = Resolve-Interpreter $Config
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
  # Resolve relative to the PowerShell location, not the process working dir:
  # from an existing session those two can differ.
  if (-not $Data.Contains('"')) {
    $Data = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Data)
  }
  if (Test-Path -LiteralPath $Data) {
    if (-not (Test-Path -LiteralPath $Data -PathType Container)) {
      Write-Host "[ear] Data path is not a directory: $Data"
      exit 1
    }
  } else {
    New-Item -ItemType Directory -Path $Data -Force | Out-Null
  }
  # f9\ (program dir) must end up with no f9.json / f9.log left in it: anything
  # there is a file the host cannot account for at uninstall time, and it stops the
  # whole uninstall until the user answers who owns it. Two cases:
  #   data\f9 does not have that name -> move it over, old users keep their settings
  #   data\f9 already has that name   -> do not overwrite and do not just delete:
  #                                      both copies are somebody's real settings
  #                                      or log. Archive the program-dir one under
  #                                      data\f9\legacy\ with a timestamp, and only
  #                                      remove the original once the archive copy is
  #                                      confirmed on disk. A failed archive leaves
  #                                      the original where it was and says so.
  # One entry point at a time. The plugin page and this launcher can both be
  # running; check-then-write gives no exclusivity, and a forced copy overwrites
  # -- both passing the check means they wreck each other's work. Take an
  # exclusive lock file; if someone else holds it, wait briefly, then give up
  # and do NOT start the helper: starting it would make it write a default
  # f9.json into data\f9, and the next pass would archive the user's real
  # settings into legacy instead of using them.
  #
  # The lock file carries a token so we only ever delete our own: A can overrun,
  # B can take the stale lock, and A finishing must not remove B's lock.
  # Every file gets a touch before it is moved, so moving a big log does not
  # make the lock look stale. 5 minutes, not 60 seconds: a live migration must
  # not be robbed mid-way.
  $lock = Join-Path $Data ".migrate.lock"
  $lockStream = $null
  $lockToken = "$PID-" + [guid]::NewGuid().ToString("N").Substring(0, 8)
  for ($i = 0; $i -lt 6; $i++) {
    if ($i -gt 0) { Start-Sleep -Milliseconds 40 }
    try {
      $lockStream = [System.IO.File]::Open($lock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($lockToken)
      $lockStream.Write($bytes, 0, $bytes.Length)
      $lockStream.Flush()
      break
    } catch [System.IO.IOException] {
      try {
        if (((Get-Item -LiteralPath $lock -Force).LastWriteTimeUtc).AddMilliseconds(300000) -lt [DateTime]::UtcNow) {
          Remove-Item -LiteralPath $lock -Force -ErrorAction Stop
          continue
        }
      } catch { continue }
      break
    }
  }
  if (-not $lockStream) {
    Write-Host "[ear] another entry point is migrating F9 config right now; helper not started, try again in a few seconds"
    exit 1
  }
  $migFailed = $false
  try {
    $legacy = Join-Path $Data "legacy"
    foreach ($f in @("f9.json", "f9.log")) {
      try { (Get-Item -LiteralPath $lock -Force).LastWriteTimeUtc = [DateTime]::UtcNow } catch { }
      $old = Join-Path $root $f
      if (-not (Test-Path -LiteralPath $old -PathType Leaf)) { continue }
      $new = Join-Path $Data $f
      if ((Test-Path -LiteralPath $new) -and -not (Test-UsableData $new $f)) {
        # Clear the fragment first, otherwise the branch below treats it as a
        # real config and archives the intact original into legacy.
        # Cannot remove it -> do not start the helper; a fragment must never
        # replace the user's real settings.
        # Back it up before deleting. The check above is best-effort, so if it
        # ever calls a real config a fragment, the user can still recover it
        # from the .leftover copy in legacy.
        try {
          $keep = Archive-Old $new $f $legacy "leftover"
          Write-Host "[ear] $f in data\f9 was a half-written leftover, backed up to $keep and removed; re-publishing"
        } catch {
          $migFailed = $true
          Write-Host "[ear] $f in data\f9 looks truncated; backup/removal failed, leaving it alone: $($_.Exception.Message)"
          continue
        }
      }
      if (-not (Test-Path -LiteralPath $new)) {
        # Publish via a temp file in the same directory: write, confirm (exists and
        # not empty), then Move (File.Move refuses to overwrite, unlike Node's
        # rename on Windows). A half-written temp never becomes a real config that
        # the next pass would treat as authoritative and archive the good original
        # away.
        $tmp = Join-Path $Data ("." + $f + ".tmp-" + [guid]::NewGuid().ToString("N").Substring(0, 6))
        try {
          [System.IO.File]::Copy($old, $tmp, $false)
          if (-not (Test-Path -LiteralPath $tmp -PathType Leaf)) { throw "temp file did not land" }
          if ((Get-Item -LiteralPath $tmp -Force).Length -le 0) { throw "temp file is empty" }
          [System.IO.File]::Move($tmp, $new)
          Remove-Item -LiteralPath $old -Force -ErrorAction Stop
        } catch {
          if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
          if (-not (Test-Path -LiteralPath $old -PathType Leaf)) {
            Write-Host "[ear] old $f was taken by the other entry point mid-migration; nothing to do"
            continue
          }
          if (Test-Path -LiteralPath $new) {
            try {
              $dest = Archive-Old $old $f $legacy
              Write-Host "[ear] old $f clashed with data\f9, archived to $dest"
            } catch {
              $migFailed = $true
              Write-Host "[ear] could not archive old $f, left it alone: $($_.Exception.Message)"
            }
            continue
          }
          $migFailed = $true
          Write-Host "[ear] could not move old $f into data\f9, left it alone: $($_.Exception.Message)"
        }
        continue
      }
      try {
        $dest = Archive-Old $old $f $legacy
        Write-Host "[ear] old $f clashed with data\f9, archived to $dest"
      } catch {
        $migFailed = $true
        Write-Host "[ear] could not archive old $f, left it alone: $($_.Exception.Message)"
      }
    }
  } finally {
    $lockStream.Dispose()
    try {
      if (([System.IO.File]::ReadAllText($lock, [System.Text.Encoding]::UTF8)) -eq $lockToken) {
        Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
      }
    } catch { }
  }
  if ($migFailed) {
    Write-Host "[ear] something in f9\ could not be migrated; helper not started -- starting it would create a default config in data\f9 and push the real one into legacy"
    exit 1
  }

  Write-Host "[ear] Starting F9 helper with: ""$exe"""
  # Keep the helper from dropping __pycache__ into the program dir, which the host
  # would then report as a file it cannot account for on uninstall.
  $env:PYTHONDONTWRITEBYTECODE = "1"
  # The hotkey saved on the plugin page lives in data\config.json as f9_hotkey.
  # The plugin's own spawn passes it down as --plugin-hotkey; this launcher has to
  # read that same field, otherwise a key changed on the page is honoured when the
  # plugin starts the helper and silently ignored when start-f9.bat does. The value
  # is narrowed to [A-Za-z0-9+] before it goes anywhere near a command line.
  $hkArg = ""
  $pc = Read-Config $Config
  if (-not $pc) {
    # The plugin page keeps the last value it had in memory when config.json is
    # unreadable; this launcher has no memory to fall back on. Say so instead of
    # pretending it read a key, and let the helper pick from f9.json / default.
    if (Test-Path -LiteralPath $Config -PathType Leaf) {
      Write-Host "[ear] could not parse config.json; the helper will use its own hotkey setting"
    } else {
      # Fresh install lands here: missing config.json is not an error, but stay quiet either.
      Write-Host "[ear] no config.json yet; the helper will use its own hotkey setting"
    }
  } elseif ($pc.PSObject.Properties.Name -contains "f9_hotkey") {
    $rawHk = [string]$pc.f9_hotkey
    $hk = Normalize-Hotkey $rawHk
    if ($hk) {
      $hkArg = $hk
    } elseif (-not [string]::IsNullOrWhiteSpace($rawHk)) {
      Write-Host "[ear] f9_hotkey is not a hotkey this launcher understands, ignored: $rawHk"
    }
  }  $argLine = (Quote-Arg $script) + ' --data-dir ' + (Quote-Arg $Data)
  if ($hkArg) { $argLine += ' --plugin-hotkey ' + (Quote-Arg $hkArg) }
  Start-Process -FilePath $exe -ArgumentList $argLine -WindowStyle Hidden
  exit 0
} catch {
  Write-Host "[ear] Failed: $($_.Exception.Message)"
  exit 1
}
