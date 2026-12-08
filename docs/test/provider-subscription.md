# 软件订阅与模型下拉（验证记录）

范围：内建供应商「软件订阅」、添加模型默认选中、按 harness 动态拉取订阅模型（Copilot 含 `auto`）、项目/各 agent 切换供应商且仅限无活跃任务。

## 用例

| 编号 | 目标 | 证据 |
| --- | --- | --- |
| SUB-01 | `buildInference` 对 `provider: "软件订阅"` 不要求 BYOK provider，产出 `subscription.model` / `reasoningEffort` | `tests/config/resolve.test.ts`：`buildInference 软件订阅`（2 例） |
| SUB-02 | 订阅模型不进入 `listUnregisteredModels` 告警 | `tests/config/resolve.test.ts`：`「软件订阅」模型不当作未登记` |
| SUB-03 | Copilot 订阅模式保留 CAPI、不注入 `inference.providers/models`，只选模型与思考强度 | `tests/harness/options.test.ts`：`软件订阅：保留 CAPI…` |
| SUB-04 | ZCode 订阅只列账号套餐模型、解析回 `account:*` provider、personal provider 配置为空 | `tests/harness/zcode/options.test.ts`：`软件订阅：只列账号套餐模型…` |
| SUB-05 | 项目视图/创建默认值恒带「软件订阅」；保存可把某个 agent 切到订阅；切到不存在的 BYOK provider 整体拒绝 | `tests/panel/projects.test.ts`：`把某个 agent 切到「软件订阅」并保存`、`切到不存在的服务商整体拒绝且不写盘`、`readProjectCreateDefaults…` |
| SUB-06 | 没有 BYOK 服务商/模型时仍可用「软件订阅」创建项目 | `tests/panel/projects.test.ts`：`未配置 BYOK 服务商时仍可用「软件订阅」创建` |
| SUB-07 | 设置页恒展示内建「软件订阅」且不落盘；模型可指向它 | `tests/panel/settings.test.ts`：`内建「软件订阅」不落盘，模型可以指向它` |
| SUB-08 | `/api/harness-models` 按 harness 返回模型；未注入 501、非法 harness 400、失败 502 | `tests/panel/harness-models-route.test.ts`（5 例） |

## 命令与结果

```text
npx tsc --noEmit
EXIT=0

npx vitest run tests/config/resolve.test.ts tests/panel/projects.test.ts tests/panel/settings.test.ts tests/panel/harness-models-route.test.ts tests/harness/options.test.ts tests/harness/zcode/options.test.ts
Test Files  6 passed (6)
     Tests  112 passed (112)
```

前端冒烟（`npx tsx src/panel/dev-preview.ts`，`PANEL_PORT=4401`，地址 `http://127.0.0.1:4401`）：

- 设置页「服务商」首行显示内建「软件订阅」，接口地址/密钥/类型只读且无删除按钮。
- 点「添加模型」后，供应商下拉默认选中「软件订阅」。
- 观察面编辑弹层四个 agent 都有 provider 下拉，默认保留原值；选项含「软件订阅」。
- 无活跃任务时下拉可操作；有活跃任务时前端禁用，后端保存时再次校验。

## 说明

- Copilot 订阅清单来自 SDK `listModels()`，未登录时返回 502 并在下拉处提示原因；本机当前未登录 Copilot，未做真实账号清单验证（**未验证**）。
- ZCode 订阅清单读取已安装的 `zcode-builtin.json` 里账号套餐的 `builtinModelIds`，按 `~/.zcode/v2/setting.json` 的 `providerFamilyDomain` 过滤厂商家族；未做真实登录账号的端到端会话验证（**未验证**）。
- 全量 `npx vitest run` 中 `tests/live/*`（需真实飞书/Copilot/ZCode 凭据）与 `tests/flows/merge-card-body.test.ts`、`tests/flows/worktree-notice.test.ts` 的既有文案断言失败，与本次改动无关，未修改。
