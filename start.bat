@echo off
setlocal
cd /d "%~dp0"
call npm start
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo 启动失败。请确认已安装 Node.js 和 npm，并已在仓库目录运行 npm install。
  pause
)
exit /b %exitCode%
