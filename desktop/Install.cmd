@echo off
setlocal DisableDelayedExpansion
set "DPR_KIT=%~dp0"
set "DPR_APP=%~1"
set "DPR_OPERATION=install"
powershell.exe -NoLogo -NonInteractive -Command "$ErrorActionPreference='Stop'; $dir=$env:DPR_APP; if (!$dir) { $dir=Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } | Select-Object -First 1 -ExpandProperty InstallLocation }; if ($dir -and [IO.Path]::GetFileName($dir) -eq 'DeepSeek Harness.exe') { $dir=Split-Path -LiteralPath $dir }; if (!$dir) { throw 'Drag the DeepSeek Harness installation folder onto this command file.' }; $node=Join-Path $dir 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'; if (!(Test-Path -LiteralPath $node)) { throw 'Missing DSH runtime. Drag your original installation folder onto this file.' }; & $node (Join-Path $env:DPR_KIT 'tools\setup.mjs') $env:DPR_OPERATION $dir; exit $LASTEXITCODE"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo Setup did not complete. See the message above.
pause
exit /b %RESULT%
