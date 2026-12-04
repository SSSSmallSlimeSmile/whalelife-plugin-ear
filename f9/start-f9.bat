@echo off
setlocal
rem Launch the global F9 hold-to-talk helper without going through the host.
rem Config and log go to the plugin's data\f9, NOT this program dir -- so that
rem uninstalling the plugin does not leave files the host cannot account for.
rem
rem Interpreter lookup order:
rem   1. %WHALELIFE_F9_PYTHON%
rem   2. data\config.json -> f9_python, then python (sibling pythonw.exe preferred)
rem   3. pythonw.exe / python.exe found on PATH (python.exe -> sibling pythonw.exe)
rem Nothing is started when none of them resolves: a bare "start pythonw" used to
rem pop up a Windows "cannot find file pythonw" dialog instead of saying why.

set "HERE=%~dp0"
set "DATA=%~dp0..\data\f9"
set "CFG=%~dp0..\data\config.json"
if not exist "%DATA%" mkdir "%DATA%" 2>nul

rem Files left in the old location by earlier versions: move them over once.
if not exist "%DATA%\f9.json" if exist "%~dp0f9.json" move /y "%~dp0f9.json" "%DATA%\f9.json" >nul 2>nul
if not exist "%DATA%\f9.log" if exist "%~dp0f9.log" move /y "%~dp0f9.log" "%DATA%\f9.log" >nul 2>nul

set "PY="
if defined WHALELIFE_F9_PYTHON if exist "%WHALELIFE_F9_PYTHON%" set "PY=%WHALELIFE_F9_PYTHON%"
if defined PY goto :launch

if exist "%CFG%" for /f "usebackq delims=" %%i in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%resolve-python.ps1" -Config "%CFG%" 2^>nul`) do set "PY=%%i"
if defined PY if exist "%PY%" goto :launch
set "PY="

for %%P in (pythonw.exe) do if not defined PY if not "%%~$PATH:P"=="" set "PY=%%~$PATH:P"
if defined PY goto :launch
for %%P in (python.exe) do if not defined PY if not "%%~$PATH:P"=="" set "PY=%%~$PATH:P"
if not defined PY goto :nointerp
if /i not "%PY:~-10%"=="python.exe" goto :launch
if not exist "%PY:~0,-10%pythonw.exe" goto :launch
set "PY=%PY:~0,-10%pythonw.exe"
goto :launch

:nointerp
echo [ear] No Python interpreter found (pythonw.exe).
echo.
echo   Pick one:
echo     1. Open the "ear" plugin page in WhaleLife, fill "F9 interpreter" with the
echo        full path to pythonw.exe, e.g. K:\GPT-SoVITS\venv\Scripts\pythonw.exe
echo     2. Or set WHALELIFE_F9_PYTHON to that path and run this file again.
echo.
echo   Nothing was started.
pause
exit /b 1

:launch
echo [ear] Starting F9 helper with: %PY%
rem NUL redirect: a pythonw started from a captured shell otherwise keeps the
rem inherited stdout handle open, and whatever launched the .bat waits for it.
start "" "%PY%" "%HERE%hold_to_talk.py" --data-dir "%DATA%" >nul 2>nul
exit /b 0
