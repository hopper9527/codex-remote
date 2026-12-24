@echo off
setlocal
pushd "%~dp0windows-deployment" || exit /b 1
where.exe node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 x64 is required.
  goto :failed
)
node.exe -e "process.exit(process.versions.node.split('.')[0]==='24' && process.arch==='x64' ? 0 : 1)"
if errorlevel 1 (
  echo Install Node.js 24 x64 first.
  goto :failed
)
if not exist "node_modules\@twsxtd\hapi-win32-x64\bin\hapi.exe" (
  echo Installing the project-local HAPI 0.30.7 dependency...
  call npm.cmd install --ignore-scripts --no-fund --no-audit
  if errorlevel 1 goto :failed
)
if /i "%~1"=="--check" (
  node.exe run.cjs --check
) else (
  node.exe run.cjs
)
if errorlevel 1 goto :failed
popd
exit /b 0
:failed
popd
echo Check docs\windows.md for setup instructions.
pause
exit /b 1
