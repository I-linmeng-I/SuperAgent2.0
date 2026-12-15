# 软件订阅与模型下拉（验证记录）

范围：内建供应商「软件订阅」、添加模型默认选中、按 harness 动态拉取订阅模型（Copilot 含 `auto`）、项目/各 agent 切换供应商且仅限**没有轮次在跑**时。

## 用例

| 编号 | 目标 | 证据 |
| --- | --- | --- |
| SUB-01 | `buildInference` 对 `provider: "软件订阅"` 不要求 BYOK provider，产出 `subscription.model` / `reasoningEffort` | `tests/config/resolve.test.ts`：`buildInference 软件订阅`（2 例） |
| SUB-02 | 订阅模型不进入 `listUnregisteredModels` 告警 | `tests/config/resolve.test.ts`：`「软件订阅」模型不当作未登记` |
| SUB-03 | Copilot 订阅模式保留 CAPI、不注入 `inference.providers/models`，只选模型与思考强度 | `tests/harness/options.test.ts`：`软件订阅：保留 CAPI…` |
| SUB-04 | ZCode 订阅只列账号套餐模型、解析回 `account:*` provider、personal provider 配置为空 | `tests/harness/zcode/options.test.ts`：`软件订阅：只列账号套餐模型…` |
| SUB-05 | 项目视图/创建默认值恒带「软件订阅」；保存可把某个 agent 切到订阅；切到不存在的 BYOK provider 整体拒绝 | `tests/panel/projects.test.ts`：`把某个 agent 切到「软件订阅」并保存`、`切到不存在的服务商整体拒绝且不写盘`、`readProjectCreateDefaults…` |
| SUB-06 | 没有 BYOK 服务商/模型时仍可用「软件订阅」创建项目 | `tests/panel/projects.test.ts`：`未配置 BYOK 服务商时仍可用「软件订阅」创建` |
| SUB-07 | 设置页恒展示内建「软件订阅」且不落盘 | `tests/panel/settings.test.ts`：`内建「软件订阅」不落盘` |
| SUB-08 | 模型不能登记到「软件订阅」 | `tests/panel/settings.test.ts`：`模型不能登记到「软件订阅」` |
| SUB-09 | 同一模型 ID 可挂不同服务商、各带显示名；同一服务商下重复仍拒绝 | `tests/panel/settings.test.ts`：`同一模型 ID 可挂在两个服务商下…`、`同一服务商下模型 ID 重复被拒绝` |
| SUB-10 | 供应商/模型改动在**没有轮次在跑**时热生效（触发运行时同步）；轮次在跑时切换供应商 409 拒绝；停在 `waiting_user` 的空闲任务不拦人 | `tests/panel/harness-switch.test.ts`：`面板供应商/模型改动热生效`（4 例）、`tests/harness/factory-and-router.test.ts`：`hasRunning：轮次跑着为 true、跑完为 false…` |
| SUB-11 | 「供应商 + 模型」组合键判定登记表，同名模型跨供应商不误报未登记 | `tests/config/resolve.test.ts`：`同名模型挂在两个供应商下…` |
| SUB-12 | `/api/harness-models` 按 harness 返回模型；未注入 501、非法 harness 400、失败 502 | `tests/panel/harness-models-route.test.ts`（5 例） |
| SUB-13 | ZCode `enc:v2` 凭证加解密往返、非密文透传、指纹不匹配/结构错误报错；cipher 反向请求不支持 operation 时回答 `ok:false` 并回显 `requestId` | `tests/harness/zcode/credentials.test.ts`（4 例） |
| SUB-14 | 账号 provider 注册参数：带 `revision` 产出 `basedOnZCodeBuiltinRevision` + 单 provider（`access` 仅 `type`/`entitled`）+ `states.current`；无 `revision` 返回 `undefined`（不注册） | `tests/harness/zcode/credentials.test.ts`（2 例） |

## 命令与结果

```text
npx tsc --noEmit
EXIT=0

npx vitest run tests/panel/open-path.test.ts tests/panel/harness-switch.test.ts tests/harness/factory-and-router.test.ts
Test Files  3 passed (3)
     Tests  14 passed (14)

npx vitest run --exclude "tests/live/**"          # 全量离线回归（2026-12-09）
Test Files  147 passed (147)
     Tests  1446 passed | 1 skipped (1447)
```

前端冒烟（`npx tsx src/panel/dev-preview.ts`，`PORT=4401`，地址 `http://127.0.0.1:4401`）：

- 设置页「服务商」首行显示内建「软件订阅」，接口地址/密钥/类型只读且无删除按钮。
- 同时有 teamrouter 时点「添加模型」，供应商下拉只列 teamrouter；模型表头与输入框左边缘逐列对齐，上下文窗口提示在表头上方。
- 只有「软件订阅」时「添加模型」禁用，并提示先添加一个非订阅服务商。
- 项目弹层四个 agent 的 provider 可切到「软件订阅」；模型变成真正的下拉，Copilot 显示 `Auto`，切到 ZCode 后变为 `GLM-5.4` / `GLM-5.3`。
- 没有轮次在跑时下拉可操作（含停在 `waiting_user` 的任务）；有轮次在跑时前端禁用，后端保存时再次校验。

## 说明

- Copilot 订阅清单来自 SDK `listModels()`；拉取失败（未登录 / 未订阅）时仍返回 `auto`，保证下拉里始终能选。本机当前未登录 Copilot，真实账号清单未验证（**未验证**）。
- ZCode 订阅清单读取已安装的 `zcode-builtin.json` 里账号套餐的 `builtinModelIds`，按 `~/.zcode/v2/setting.json` 的 `providerFamilyDomain` 过滤厂商家族。
- ZCode 账号订阅通道（方案 A 已实现）：应答 `interaction/requestCredentialCipher`（代 ZCode 解密 `enc:v2` 凭证）、`interaction/requestProviderRuntimeHeaders`（返回登录 jwt + 标识头），transport 启动后发 `provider/updateAccountConfig` + `provider/refreshRegistry` 把账号 provider 注册进 ZCode Provider Registry（`src/harness/zcode/credentials.ts`、`options.ts`、`client.ts`）。已知边界：① `enc:v2` 主密钥只实现 Windows 凭据管理器（`CredRead`），macOS / Linux 返回空、凭证桥与注册随之跳过；② 注册目标只覆盖 `start-plan`（individual / team coding-plan 需 ZCode 签发的可签名 API key，headless 拿不到）；③ `states.entitled` 乐观填 `true`；④ 真实 ZCode 登录账号的端到端会话（注册 → 模型调用跑通）**未验证**。
- 本地预览验证（浏览器截图）会在仓库根生成 `.playwright-mcp/` 临时日志，属**未被允许的改动范围**；每轮验证结束必须删除该目录，否则 `git_diff` 门禁会以「改动超出允许范围」失败。
- 全量 `npx vitest run --exclude "tests/live/**"` 已全绿（147 文件 / 1446 通过 + 1 跳过，2026-12-09）；`tests/live/*` 需真实飞书 / Copilot / ZCode 凭据，离线环境跑不了，默认排除。
