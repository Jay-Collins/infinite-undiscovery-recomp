@echo off
rem Starts Infinite Undiscovery Recomp (or uses the copy already running) and applies the
rem 60 FPS fix to the game process. Keep this window open while playing.
rem Put this folder inside the game folder, next to InfiniteUndiscoveryRecomp.exe.
cd /d "%~dp0"
set "PY=%LOCALAPPDATA%\Kingdom Key Mod\v14\runtime\python.exe"
if exist "%PY%" goto run
rem No Kingdom Key Mod runtime: use a Python 3 on PATH that has frida installed (pip install frida).
set "PY="
for %%P in (python.exe) do set "PY=%%~$PATH:P"
if not defined PY (
  echo The 60 FPS fix needs Python 3 with Frida. Install Python 3, then run:  pip install frida
  pause
  exit /b 1
)
:run
"%PY%" -I "%~dp0fps60_watch.py" --launch
if errorlevel 1 pause
