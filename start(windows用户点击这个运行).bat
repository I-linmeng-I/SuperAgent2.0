@echo off
setlocal
chcp 936 >nul
cd /d "%~dp0"

rem === 安装阶段：检测到缺 Git / Node / 依赖就装。
rem 用法（PowerShell 里直接粘）：.\start.bat           默认 -auto，缺什么装什么
rem                            .\start.bat -mock     预览：三项都走一遍模拟下载，不真的装
rem                            .\start.bat -real     同 -auto（兼容旧用法）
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
if not "%~1"=="" if /i not "%~1"=="-mock" if /i not "%~1"=="mock" if /i not "%~1"=="-real" if /i not "%~1"=="real" if /i not "%~1"=="-auto" if /i not "%~1"=="auto" echo 未知参数：%~1（可用 -mock / -real；默认 -auto）

set "NEED_GIT=0"
where git >nul 2>nul
if errorlevel 1 set "NEED_GIT=1"
set "NEED_NODE=0"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)" >nul 2>nul
if errorlevel 1 set "NEED_NODE=1"
set "NEED_DEPS=0"
call npm ls --depth=0 >nul 2>nul
if errorlevel 1 set "NEED_DEPS=1"
if "%NEED_DEPS%"=="0" call :depsMarkerOk
if errorlevel 1 set "NEED_DEPS=1"
if /i "%INSTALL_MODE%"=="mock" (
  set "NEED_GIT=1"
  set "NEED_NODE=1"
  set "NEED_DEPS=1"
)

rem --- 第一步：检查运行环境（先看有没有，再决定去哪下）---
echo 检查运行环境：
if "%NEED_GIT%"=="1" echo     Git      未安装，需要下载
if not "%NEED_GIT%"=="1" echo     Git      已就绪
if "%NEED_NODE%"=="1" echo     Node.js  未安装，需要下载
if not "%NEED_NODE%"=="1" echo     Node.js  已就绪
if "%NEED_DEPS%"=="1" echo     依赖     不完整，需要下载
if not "%NEED_DEPS%"=="1" echo     依赖     已就绪

rem --- 第二步：再去哪下（依赖按官方与国内镜像的实测速度择优，其余探测不通就换国内镜像）---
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
if "%NEED_DEPS%"=="1" call :probeSpeed "https://registry.npmjs.org/vitest/-/vitest-5.1.1.tgz"
if "%NEED_DEPS%"=="1" set "OFFICIAL_SPEED=%PROBE_SPEED%"
if "%NEED_DEPS%"=="1" call :probeSpeed "https://registry.npmmirror.com/vitest/-/vitest-5.1.1.tgz"
if "%NEED_DEPS%"=="1" set "MIRROR_SPEED=%PROBE_SPEED%"
if "%NEED_DEPS%"=="1" if not "%MIRROR_SPEED%"=="0" if "%OFFICIAL_SPEED%"=="0" set "NPM_REGISTRY=https://registry.npmmirror.com/"
if "%NEED_DEPS%"=="1" if not "%MIRROR_SPEED%"=="0" if "%OFFICIAL_SPEED%"=="0" set "NPM_NOTE=（官方地址不通，已自动换国内镜像）"
if "%NEED_DEPS%"=="1" if not "%MIRROR_SPEED%"=="0" if not "%OFFICIAL_SPEED%"=="0" if %MIRROR_SPEED% GTR %OFFICIAL_SPEED% set "NPM_REGISTRY=https://registry.npmmirror.com/"
if "%NEED_DEPS%"=="1" if not "%MIRROR_SPEED%"=="0" if not "%OFFICIAL_SPEED%"=="0" if %MIRROR_SPEED% GTR %OFFICIAL_SPEED% set "NPM_NOTE=（国内镜像更快，已自动切换）"
if "%NEED_DEPS%"=="1" if "%MIRROR_SPEED%%OFFICIAL_SPEED%"=="00" call :probeUrl "https://registry.npmjs.org/" "registry.npmjs.org"
if "%NEED_DEPS%"=="1" if "%MIRROR_SPEED%%OFFICIAL_SPEED%"=="00" if "%PROBE_OK%"=="0" set "NPM_REGISTRY=https://registry.npmmirror.com/"
if "%NEED_DEPS%"=="1" if "%MIRROR_SPEED%%OFFICIAL_SPEED%"=="00" if "%PROBE_OK%"=="0" set "NPM_NOTE=（官方地址不通，已自动换国内镜像）"
:sourcesDone

if /i not "%INSTALL_MODE%"=="mock" goto realInstall

if not "%NEED_GIT%%NEED_NODE%%NEED_DEPS%"=="000" echo 开始下载（预览模式：只演示，不真的装）：
if "%NEED_GIT%"=="1" call :mockDownload "Git"
if "%NEED_GIT%"=="1" call :showSource "GIT"
if "%NEED_NODE%"=="1" call :mockDownload "Node.js"
if "%NEED_NODE%"=="1" call :showSource "NODE"
if "%NEED_DEPS%"=="1" call :mockDownload "依赖"
if "%NEED_DEPS%"=="1" call :showSource "DEPS"
goto installDone

:realInstall
echo 开始安装（缺什么装什么）：
if "%NEED_GIT%"=="1" (
  call :showSource "GIT"
  call :ensureGit
  if errorlevel 2 goto restartSelf
  if errorlevel 1 goto setupFailed
)
if "%NEED_NODE%"=="1" (
  call :showSource "NODE"
  call :ensureNode
  if errorlevel 2 goto restartSelf
  if errorlevel 1 goto setupFailed
)
if "%NEED_DEPS%"=="1" (
  call :showSource "DEPS"
  echo 依赖缺失或不完整，正在安装（npm install）...
  if exist "node_modules\.superagent-deps-ok" del /f /q "node_modules\.superagent-deps-ok" >nul 2>nul
  call npm install --registry=%NPM_REGISTRY% --no-audit --no-fund
  if errorlevel 1 (
    echo 依赖安装失败，请按上面的「手动下载」地址自查网络后重试。
    goto setupFailed
  )
  call :writeDepsMarker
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

call npm start
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo 启动失败（退出码 %exitCode%）。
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

rem 测下载速度：%~1=网址，结果写入 PROBE_SPEED（字节/秒，失败为 0）
:probeSpeed
set "PROBE_SPEED=0"
set "SPEED_LINE="
where curl >nul 2>nul
if errorlevel 1 exit /b 0
for /f "usebackq delims=" %%S in (`curl -s -L -o NUL --max-time 4 -w "%%{http_code},%%{speed_download}" "%~1" 2^>nul`) do set "SPEED_LINE=%%S"
if not defined SPEED_LINE exit /b 0
for /f "tokens=1,2 delims=,." %%A in ("%SPEED_LINE%") do if "%%A"=="200" set "PROBE_SPEED=%%B"
exit /b 0

rem 依赖安装完成标记：内容为 package.json + package-lock.json 的 sha256。
rem 只有 npm install 成功退出才写；中途被关闭或失败时不写，下次启动会重新补装。
:depsMarkerOk
node -e "const fs=require('fs'),c=require('crypto'),h=c.createHash('sha256');for(const f of ['package.json','package-lock.json'])if(fs.existsSync(f))h.update(fs.readFileSync(f));const p='node_modules/.superagent-deps-ok';process.exit(fs.existsSync(p)&&fs.readFileSync(p,'utf8').trim()===h.digest('hex')?0:1)" >nul 2>nul
exit /b %errorlevel%

:writeDepsMarker
node -e "const fs=require('fs'),c=require('crypto'),h=c.createHash('sha256');for(const f of ['package.json','package-lock.json'])if(fs.existsSync(f))h.update(fs.readFileSync(f));fs.writeFileSync('node_modules/.superagent-deps-ok',h.digest('hex'))" >nul 2>nul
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
echo 用法：start.bat [-auto^|-mock^|-real]
echo   -auto  默认，缺什么装什么
echo   -mock  预览，三项都走一遍模拟下载，不真的装
echo   -real  同 -auto（兼容旧用法）
exit /b 0

:mockDownload
echo   %~1 准备中…
ping -n 2 127.0.0.1 >nul 2>nul
echo   %~1 下载中 [==========    ] 80%%
ping -n 2 127.0.0.1 >nul 2>nul
echo   %~1 下载完成（模拟）
exit /b 0

:ensureGit
where winget >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Git，且无法自动安装。
  echo 请先安装 Git，或安装 Windows 应用程序安装程序 winget 后重试。
  exit /b 1
)
call :askYes "未检测到 Git，是否自动安装？"
if errorlevel 1 exit /b 1
winget install --id Git.Git --source winget --exact --accept-package-agreements --accept-source-agreements
set "WINGET_RC=%ERRORLEVEL%"
call :refreshPath
if exist "%ProgramFiles%\Git\cmd\git.exe" set "PATH=%ProgramFiles%\Git\cmd;%PATH%"
if exist "%LocalAppData%\Programs\Git\cmd\git.exe" set "PATH=%LocalAppData%\Programs\Git\cmd;%PATH%"
where git >nul 2>nul
if errorlevel 1 (
  if "%WINGET_RC%"=="0" exit /b 2
  exit /b 1
)
exit /b 0

:ensureNode
where winget >nul 2>nul
if errorlevel 1 (
  echo 未检测到可用的 Node.js，且无法自动安装。
  echo 请打开 %NODE_MANUAL% 下载安装 Node.js LTS，装好后重新双击本文件。
  exit /b 1
)
call :askYes "未检测到可用的 Node.js，是否自动安装 Node.js LTS？"
if errorlevel 1 exit /b 1
set "WINGET_RC=1"
where node >nul 2>nul
if not errorlevel 1 goto nodeUpgrade
if exist "%ProgramFiles%\nodejs\node.exe" goto nodeUpgrade
if exist "%LocalAppData%\Programs\nodejs\node.exe" goto nodeUpgrade
winget install --id OpenJS.NodeJS.LTS --source winget --exact --accept-package-agreements --accept-source-agreements
set "WINGET_RC=%ERRORLEVEL%"
goto nodeAfterInstall
:nodeUpgrade
winget upgrade --id OpenJS.NodeJS.LTS --source winget --exact --accept-package-agreements --accept-source-agreements
set "WINGET_RC=%ERRORLEVEL%"
if "%WINGET_RC%"=="0" goto nodeAfterInstall
winget install --id OpenJS.NodeJS.LTS --source winget --exact --accept-package-agreements --accept-source-agreements
set "WINGET_RC=%ERRORLEVEL%"
:nodeAfterInstall
call :refreshPath
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LocalAppData%\Programs\nodejs\node.exe" set "PATH=%LocalAppData%\Programs\nodejs;%PATH%"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)" >nul 2>nul
if not errorlevel 1 goto nodeReady
if "%WINGET_RC%"=="0" exit /b 2
exit /b 1
:nodeReady
where npm >nul 2>nul
if errorlevel 1 (
  if "%WINGET_RC%"=="0" exit /b 2
  exit /b 1
)
exit /b 0

:askYes
set "ANSWER="
set /p "ANSWER=%~1（输入 Y 确认，输入 N 退出；什么都不输入直接回车默认为 Y）："
if not defined ANSWER set "ANSWER=Y"
if /i "%ANSWER%"=="Y" exit /b 0
if /i "%ANSWER%"=="N" exit /b 1
echo 请输入 Y 或 N。
goto askYes

:refreshPath
for /f "usebackq delims=" %%A in (`powershell -NoProfile -NonInteractive -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')" 2^>nul`) do set "PATH=%%A"
exit /b 0

:restartSelf
if defined SA_RESTARTED (
  echo.
  echo 安装完成，但当前环境仍未识别新安装的程序。
  echo 请关闭本窗口后，重新双击本文件启动。
  pause
  exit /b 1
)
set "SA_RESTARTED=1"
echo.
echo 安装完成，正在自动打开新窗口继续启动…
start "" /d "%~dp0" "%~f0"
exit /b 0

:setupFailed
echo 环境准备未完成。请检查提示并重试。
pause
exit /b 1
