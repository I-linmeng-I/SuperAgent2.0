#!/bin/sh
cd "$(dirname "$0")" || exit 1
sh ./start.sh "$@"
status=$?
if [ "$status" -ne 0 ]; then
  printf '\n启动失败（退出码 %s）。\n' "$status"
  printf '按回车键关闭窗口...'
  IFS= read -r _
fi
exit "$status"
