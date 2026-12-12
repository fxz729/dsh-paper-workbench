@echo off
setlocal
if "%~1"=="" (
  echo Drag the installed DeepSeek Harness folder onto this file.
  pause
  exit /b 1
)
set "APPDIR=%~f1"
if /i "%~nx1"=="DeepSeek Harness.exe" set "APPDIR=%~dp1."
if not exist "%APPDIR%\DeepSeek Harness.exe" (
  echo Choose the original application folder.
  pause
  exit /b 1
)
set "RUNTIME=%APPDIR%\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%RUNTIME%" (
  echo This installation has no supported runtime. Please use focus mode.
  pause
  exit /b 1
)
"%RUNTIME%" "%~dp0create-preview.mjs" "%APPDIR%"
pause
