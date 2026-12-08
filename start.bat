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

rem === ZCode 路径配置 ===
rem 优先以当前运行中的 ZCode 进程目录为准（防止误改环境变量）；未运行时才读取下方环境变量或默认目录。
rem 如未运行且安装在自定义目录，可取消下方两行注释并改为实际路径：
rem set "ZCODE_CLI_PATH=D:\ZCode\resources\glm\zcode.cjs"
rem set "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=D:\ZCode\resources\config\provider\zcode-builtin.json"
set "ZCODE_PROC_ROOT="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -NonInteractive -Command "$p = Get-Process -Name ZCode -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -First 1; if ($p) { Split-Path -Parent $p }" 2^>nul`) do (
  if not defined ZCODE_PROC_ROOT set "ZCODE_PROC_ROOT=%%I"
)
if defined ZCODE_PROC_ROOT (
  if exist "%ZCODE_PROC_ROOT%\resources\glm\zcode.cjs" (
    set "ZCODE_CLI_PATH=%ZCODE_PROC_ROOT%\resources\glm\zcode.cjs"
    if exist "%ZCODE_PROC_ROOT%\resources\config\provider\zcode-builtin.json" (
      set "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=%ZCODE_PROC_ROOT%\resources\config\provider\zcode-builtin.json"
    )
  )
)
if not defined ZCODE_CLI_PATH (
  if exist "%ProgramFiles%\ZCode\resources\glm\zcode.cjs" (
    set "ZCODE_CLI_PATH=%ProgramFiles%\ZCode\resources\glm\zcode.cjs"
    if not defined ZCODE_BUILTIN_PROVIDER_CONFIG_FILE if exist "%ProgramFiles%\ZCode\resources\config\provider\zcode-builtin.json" (
      set "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=%ProgramFiles%\ZCode\resources\config\provider\zcode-builtin.json"
    )
  ) else if exist "%LocalAppData%\Programs\ZCode\resources\glm\zcode.cjs" (
    set "ZCODE_CLI_PATH=%LocalAppData%\Programs\ZCode\resources\glm\zcode.cjs"
    if not defined ZCODE_BUILTIN_PROVIDER_CONFIG_FILE if exist "%LocalAppData%\Programs\ZCode\resources\config\provider\zcode-builtin.json" (
      set "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=%LocalAppData%\Programs\ZCode\resources\config\provider\zcode-builtin.json"
    )
  )
)

rem === Codex 路径配置 ===
rem 优先以当前运行中的 Codex 进程目录为准；未运行时再探微软商店包或默认目录。
rem 如安装在自定义目录，可取消下方注释并改为实际路径：
rem set "CODEX_CLI_PATH=C:\Users\you\.codex\plugins\.plugin-appserver\codex.exe"
set "CODEX_PROC_BIN="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -NonInteractive -Command "$p = Get-Process -Name Codex,codex -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -First 1; if ($p) { $d = Split-Path -Parent $p; foreach ($c in @((Join-Path $d 'resources\codex.exe'), (Join-Path $d 'app\resources\codex.exe'), $p)) { if (Test-Path $c) { $c; break } } }" 2^>nul`) do (
  if not defined CODEX_PROC_BIN set "CODEX_PROC_BIN=%%I"
)
if defined CODEX_PROC_BIN (
  set "CODEX_CLI_PATH=%CODEX_PROC_BIN%"
)
if not defined CODEX_CLI_PATH (
  for /f "usebackq delims=" %%I in (`powershell -NoProfile -NonInteractive -Command "$loc = (Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue).InstallLocation | Select-Object -First 1; if ($loc) { $c = Join-Path $loc 'app\resources\codex.exe'; if (Test-Path $c) { $c } }" 2^>nul`) do (
    if not defined CODEX_CLI_PATH set "CODEX_CLI_PATH=%%I"
  )
)
if not defined CODEX_CLI_PATH (
  if exist "%UserProfile%\.codex\plugins\.plugin-appserver\codex.exe" (
    set "CODEX_CLI_PATH=%UserProfile%\.codex\plugins\.plugin-appserver\codex.exe"
  )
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
