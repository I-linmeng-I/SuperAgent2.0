@echo off
setlocal
cd /d "%~dp0"

rem === 安装阶段：检测到缺 Git / Node / 依赖就装（当前「装」的动作是模拟下载，不真装）。
rem 用法（PowerShell 里直接粘）：.\start.bat           默认 -auto
rem                            .\start.bat -mock     预览：三项都走一遍模拟下载
rem                            .\start.bat -real     真实安装
set "INSTALL_MODE=auto"
if /i "%~1"=="-mock" set "INSTALL_MODE=mock"
if /i "%~1"=="mock" set "INSTALL_MODE=mock"
if /i "%~1"=="-real" set "INSTALL_MODE=real"
if /i "%~1"=="real" set "INSTALL_MODE=real"
if /i "%~1"=="-auto" set "INSTALL_MODE=auto"
if /i "%~1"=="auto" set "INSTALL_MODE=auto"
if /i "%~1"=="-h" goto usage
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-?" goto usage

set "NEED_GIT=0"
where git >nul 2>nul
if errorlevel 1 set "NEED_GIT=1"
set "NEED_NODE=0"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)" >nul 2>nul
if errorlevel 1 set "NEED_NODE=1"
set "NEED_DEPS=0"
call npm ls --depth=0 >nul 2>nul
if errorlevel 1 set "NEED_DEPS=1"
if /i "%INSTALL_MODE%"=="mock" (
  set "NEED_GIT=1"
  set "NEED_NODE=1"
  set "NEED_DEPS=1"
)

rem --- 第一步：检查运行环境（先看有没有，再决定去哪下）---
echo 检查运行环境：
if "%NEED_GIT%"=="1" echo    Git      未安装，需要下载
if not "%NEED_GIT%"=="1" echo    Git      已就绪
if "%NEED_NODE%"=="1" echo    Node.js  未安装，需要下载
if not "%NEED_NODE%"=="1" echo    Node.js  已就绪
if "%NEED_DEPS%"=="1" echo    依赖     不完整，需要下载
if not "%NEED_DEPS%"=="1" echo    依赖     已就绪

rem --- 第二步：再去哪下（官方优先，探测不通就自动换国内镜像）---
set "NODE_URL=https://nodejs.org/dist/"
set "NODE_MANUAL=https://nodejs.org/zh-cn/download"
set "NODE_NOTE="
set "GIT_URL=https://git-scm.com/download/win"
set "GIT_MANUAL=https://git-scm.com/download/win"
set "GIT_NOTE="
set "NPM_REGISTRY=https://registry.npmjs.org/"
set "NPM_NOTE="
if "%NEED_GIT%%NEED_NODE%%NEED_DEPS%"=="000" goto sourcesDone
echo 正在检测下载地址…
if "%NEED_NODE%"=="1" call :probeUrl "https://nodejs.org/dist/" "nodejs.org"
if "%NEED_NODE%"=="1" if "%PROBE_OK%"=="0" set "NODE_URL=https://registry.npmmirror.com/-/binary/node/"
if "%NEED_NODE%"=="1" if "%PROBE_OK%"=="0" set "NODE_NOTE=（官方地址不通，已自动换国内镜像）"
if "%NEED_GIT%"=="1" call :probeUrl "https://git-scm.com/download/win" "git-scm.com"
if "%NEED_GIT%"=="1" if "%PROBE_OK%"=="0" set "GIT_URL=https://registry.npmmirror.com/-/binary/git-for-windows/"
if "%NEED_GIT%"=="1" if "%PROBE_OK%"=="0" set "GIT_NOTE=（官方地址不通，已自动换国内镜像）"
if "%NEED_DEPS%"=="1" call :probeUrl "https://registry.npmjs.org/" "registry.npmjs.org"
if "%NEED_DEPS%"=="1" if "%PROBE_OK%"=="0" set "NPM_REGISTRY=https://registry.npmmirror.com/"
if "%NEED_DEPS%"=="1" if "%PROBE_OK%"=="0" set "NPM_NOTE=（官方地址不通，已自动换国内镜像）"
:sourcesDone

if /i "%INSTALL_MODE%"=="real" goto realInstall

if not "%NEED_GIT%%NEED_NODE%%NEED_DEPS%"=="000" echo 开始下载（预览模式：只演示，不真的装）
if "%NEED_GIT%"=="1" call :mockDownload "Git"
if "%NEED_GIT%"=="1" call :showSource "GIT"
if "%NEED_NODE%"=="1" call :mockDownload "Node.js"
if "%NEED_NODE%"=="1" call :showSource "NODE"
if "%NEED_DEPS%"=="1" call :mockDownload "依赖"
if "%NEED_DEPS%"=="1" call :showSource "DEPS"
goto installDone

:realInstall
echo 开始安装（真实）：
if "%NEED_GIT%"=="1" call :showSource "GIT"
if "%NEED_NODE%"=="1" call :showSource "NODE"
if "%NEED_DEPS%"=="1" call :showSource "DEPS"
if "%NEED_GIT%"=="1" (
  call :ensureGit
  if errorlevel 1 goto setupFailed
)
if "%NEED_NODE%"=="1" (
  call :ensureNode
  if errorlevel 1 goto setupFailed
)
if "%NEED_DEPS%"=="1" (
  echo 依赖缺失或不完整，正在安装（npm install）...
  call npm install --registry=%NPM_REGISTRY%
  if errorlevel 1 (
    echo 依赖安装失败，请按上面「手动下载」的地址自查网络后重试。
    goto setupFailed
  )
)

:installDone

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

echo.
powershell -NoProfile -NonInteractive -Command "Write-Host ' 目前支持的工具：codex、copilot(vs code)、zcode' -ForegroundColor Green"
echo.
echo （用哪个请你先自己装好并登录，本工具会直接用你已装好的那个。）
call npm start
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo 启动失败。
  pause
)
exit /b %exitCode%

rem 检测网址是否通：%~1=网址，%~2=主机名（没装 curl 时退回 ping）
:probeUrl
set "PROBE_OK=0"
where curl >nul 2>nul
if errorlevel 1 goto probeByPing
curl -s -o NUL --max-time 5 "%~1" >nul 2>nul
if not errorlevel 1 set "PROBE_OK=1"
exit /b 0
:probeByPing
ping -n 1 -w 3000 %~2 >nul 2>nul
if not errorlevel 1 set "PROBE_OK=1"
exit /b 0

rem 打印「下载地址 / 手动下载地址」：%~1 = GIT | NODE | DEPS
:showSource
if /i "%~1"=="GIT" (
  echo       下载地址：%GIT_URL%%GIT_NOTE%
  echo       装不上时手动下载：%GIT_MANUAL%
  exit /b 0
)
if /i "%~1"=="NODE" (
  echo       下载地址：%NODE_URL%%NODE_NOTE%
  echo       装不上时手动下载：%NODE_MANUAL%
  exit /b 0
)
if /i "%~1"=="DEPS" (
  echo       从这里取包：%NPM_REGISTRY%%NPM_NOTE%
  echo       装不上时手动运行：npm install --registry=%NPM_REGISTRY%
  exit /b 0
)
exit /b 0

:usage
echo 用法：start.bat [-auto ^| -mock ^| -real]
echo   -auto  默认：检测缺 Git / Node / 依赖，只装缺的
echo   -mock  预览：三项都走一遍模拟下载
echo   -real  真实安装（Git / Node 走 winget，依赖跑 npm install）
exit /b 0

:mockDownload
echo   %~1 准备中...
ping -n 2 127.0.0.1 >nul 2>nul
echo   %~1 下载中 [==========    ] 80%%
ping -n 2 127.0.0.1 >nul 2>nul
echo   %~1 下载完成（模拟）
exit /b 0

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
