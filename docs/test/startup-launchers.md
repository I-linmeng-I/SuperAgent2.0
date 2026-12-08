# 跨平台启动脚本

## 检查项

| 检查 | 结果 |
| --- | --- |
| Windows 批处理调用 `npm start`，且工作目录为仓库根目录 | 已验证（使用替代 npm 命令） |
| POSIX 脚本语法有效，且工作目录为仓库根目录 | 已验证（Git Bash 下执行 `sh -n` 和替代 npm 命令） |
| macOS 与 Linux 实机启动 | 未验证（当前验证环境为 Windows） |
