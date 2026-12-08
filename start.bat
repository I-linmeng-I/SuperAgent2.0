@echo off
setlocal
cd /d "%~dp0"

where git >nul 2>nul
if errorlevel 1 call :ensureGit
if errorlevel 1 goto setupFailed

node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)" >nul 2>nul
if errorlevel 1 call :ensureNode
if errorlevel 1 goto setupFailed

where npm >nul 2>nul
if errorlevel 1 call :ensureNode
if errorlevel 1 goto setupFailed
where npm >nul 2>nul
if errorlevel 1 (
  echo 未找到 npm。请重新打开终端，或手动安装 Node.js LTS。
  goto setupFailed
)

call npm ls --depth=0 >nul 2>nul
if errorlevel 1 (
  echo 项目依赖缺失或不完整。请在仓库目录执行 npm install 后重试。
  goto setupFailed
)

echo Harness 需自行安装并完成配置。
call npm start
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo 启动失败。
  pause
)
exit /b %exitCode%

:ensureGit
where winget >nul 2>nul
if errorlevel 1 (
  echo 未找到 Git。请安装 Git，或先安装 Windows 应用程序安装程序 winget。
  exit /b 1
)
choice /C YN /N /M "未找到 Git。是否通过 winget 安装？[Y/N] "
if errorlevel 2 exit /b 1
winget install --id Git.Git --exact --accept-package-agreements --accept-source-agreements
if errorlevel 1 exit /b 1
if exist "%ProgramFiles%\Git\cmd\git.exe" set "PATH=%ProgramFiles%\Git\cmd;%PATH%"
if exist "%LocalAppData%\Programs\Git\cmd\git.exe" set "PATH=%LocalAppData%\Programs\Git\cmd;%PATH%"
where git >nul 2>nul
if errorlevel 1 (
  echo Git 已安装。请重新打开终端后再次启动。
  exit /b 1
)
exit /b 0

:ensureNode
where winget >nul 2>nul
if errorlevel 1 (
  echo 需要 Node.js 22.12+、24.x 或 26+。请安装 Windows 应用程序安装程序 winget，或手动安装 Node.js LTS。
  exit /b 1
)
choice /C YN /N /M "Node.js 版本不兼容或未安装。是否通过 winget 安装/更新 LTS？[Y/N] "
if errorlevel 2 exit /b 1
winget upgrade --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements
if errorlevel 1 winget install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements
if errorlevel 1 exit /b 1
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 已安装或更新，但当前终端未识别兼容版本。请重新打开终端后再次启动。
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo 未找到 npm。请重新打开终端后再次启动。
  exit /b 1
)
exit /b 0

:setupFailed
echo 环境准备未完成。请检查提示并重试。
pause
exit /b 1
