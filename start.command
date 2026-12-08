#!/bin/sh
cd "$(dirname "$0")" || exit 1
npm start
status=$?
if [ "$status" -ne 0 ]; then
  printf '\n启动失败（退出码 %s）。请确认已安装 Node.js 和 npm，并已运行 npm install。\n' "$status"
  printf '按回车键关闭窗口...'
  IFS= read -r _
fi
exit "$status"
