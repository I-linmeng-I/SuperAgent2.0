# 跨平台启动脚本

## 检查项

| 检查 | 结果 |
| --- | --- |
| Node.js 版本约束与锁文件中的 Harness / 测试依赖一致 | 已验证（`@microsoft/copilot-sdk`、`vitest` 的锁定版本要求） |
| Windows 依赖检测与缺失提示 | 已验证（替代 npm 命令） |
| POSIX 脚本语法、正常启动与依赖缺失提示 | 已验证（Git Bash 和替代 npm 命令） |
| Windows 包管理器安装/更新流程 | 未验证（当前验证环境未执行 winget 安装） |
| POSIX 包管理器安装/更新流程 | 未验证（当前验证环境未执行 Homebrew / Linux 包管理器安装） |
| macOS / Linux 实机启动 | 未验证 |
