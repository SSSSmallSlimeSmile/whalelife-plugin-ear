@echo off
setlocal DisableDelayedExpansion
rem Launch the global F9 hold-to-talk helper without going through the host.
rem
rem This file is a forwarder and nothing else. Resolving the interpreter, checking
rem it, moving old config/log files and starting python live in
rem resolve-python.ps1, because cmd re-parses path values: `call :label "path"`
rem expands %VAR% a second time and rewrites ^, an inherited environment variable
rem holding a quote could run a command before any check, and a `for /f` backquote
rem command re-parses whatever path text it is given. No amount of quoting fixes
rem that; not passing path values through cmd does.
rem
rem "%~dp0" below is expanded once by cmd and never rescanned, so an install path
rem containing %VAR% survives. Quotes keep & ^ and spaces inert.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0resolve-python.ps1" -Launch
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" pause
exit /b %RC%
