# 跨项目任务端口

| 编号 | 检查项 | 状态 |
| --- | --- | --- |
| GP-1 | 两个项目同时建单，端口直到章程写入才允许下一次分配，服务未启动也不能重号 | 已验证，两个项目同名任务分别取得 4400、4401 |
| GP-2 | 写入失败不占号，保留任务占号，删除后可复用，跳过实际占用的端口 | 已验证，删除后有监听时跳过 4400，空闲后可复用 |
| GP-3 | 启动时修复历史重号，保留能识别的服务，归属不明时避开旧端口，重复启动不改号，池满不重复发号 | 已验证，GP-3a 至 GP-3c |
| GP-4 | 跨项目、端口已变更或已取消的旧卡不能停服务或启动命令 | 已验证，GP-4 和 SVC-ACTION-06 |
| GP-5 | 服务重启、撤回、删除校验进程归属，检查子进程退出、Windows 路径边界和 POSIX 混合归属 | 归属判断已验证，真实进程回收见下方限制 |
| GP-6 | 现有分配、服务卡、撤回和删除用例及 TypeScript 检查 | 已验证，范围见下方命令 |
| GP-7 | 用指定的 127.0.0.1:4402 验证 TCP、UDP 占用探测，关闭后检查监听状态 | 已验证，PORT-03 三项通过，结束后 netstat 未见 4402 监听 |

## 2026-12-29 定向验证

GP-1 至 GP-3 使用两个临时 SQLite 项目库和真实任务流水，注入监听状态。GP-4 和 GP-5 使用进程接口或系统命令输出样本。PORT-03 使用本机真实监听。未连接飞书，未执行全量回归。

```powershell
$env:PORT='4402'
$env:SUPERAGENT_PORT='4402'
npx.cmd --no-install vitest run --configLoader native tests/flows/task-ports.test.ts tests/flows/service-action.test.ts tests/flows/stop-undo-recall.test.ts tests/flows/merge-decision.test.ts tests/flows/artifacts-delivery.test.ts
# Test Files  5 passed (5)
# Tests  100 passed (100)
npx.cmd --no-install vitest run --configLoader native tests/flows/port-alloc.test.ts -t "PORT-0[1-4]"
# Test Files  1 passed (1)
# Tests  17 passed | 4 skipped (21)
npm.cmd run typecheck
# > tsc --noEmit
# EXIT=0
netstat -ano | Select-String ':4402\s'
# 无输出
```

首次运行的旧监听用例使用了系统临时端口。改为读取任务环境变量后，在 4402 上复测。回环连接报 `EACCES` 时，独占试绑能正确识别 `EADDRINUSE`。

上面筛选跳过的 PORT-05 在此前含真实子进程的运行中有 3 项失败、1 项通过。TCP、UDP 回收均报 `Command failed: taskkill /T /F /PID … ERROR: Access denied`。目录回收返回空列表，单独查询 `Get-CimInstance Win32_Process` 也报 `Access denied`。真实 Windows 进程回收仍需在允许查询和终止测试进程的环境中复核。
