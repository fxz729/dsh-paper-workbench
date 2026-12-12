@echo off
setlocal DisableDelayedExpansion
set "DPR_KIT=%~dp0"
set "DPR_APP=%~1"
set "DPR_REPAIR_ACTION=install"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';$dir=$env:DPR_APP;if(!$dir){$dir=Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation} | Select-Object -First 1 -ExpandProperty InstallLocation};if($dir -and [IO.Path]::GetFileName($dir) -eq 'DeepSeek Harness.exe'){$dir=Split-Path -LiteralPath $dir};if(!$dir){throw 'Drag the original DeepSeek Harness installation folder onto this file.'};$node=Join-Path $dir 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe';if(!(Test-Path -LiteralPath $node -PathType Leaf)){throw 'Missing Desktop runtime.'};& $node (Join-Path $env:DPR_KIT 'tools\window-repair.mjs') $env:DPR_REPAIR_ACTION $dir --wait;exit $LASTEXITCODE"
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
