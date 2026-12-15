# 新手引导截图

把飞书那一段要展示的截图放进**本目录**（`docs/assets/onboarding/`），文件名必须是下面这些。向导页 `/onboard` 会按 `/onboard/asset/<文件名>` 自动取用；缺哪个就显示哪个的占位框（不影响其他步骤）。

| 文件名 | 用在哪一步 | 内容 |
| --- | --- | --- |
| `feishu-1-entry.png` | 创建机器人 | 打开飞书开放平台 → 开发者后台 → 创建「企业自建应用」 |
| `feishu-2-bot.png` | 创建机器人 | 「添加应用能力」勾上「机器人」 |
| `feishu-3-scopes.png` | 创建机器人 | 开发者后台 → 左侧「权限管理」→「开通权限」（把上面列出的权限一次全部开通） |
| `feishu-4-events.png` | 创建机器人 | 开发者后台 → 左侧「事件与回调」→「事件配置」→「添加事件」 |
| `feishu-5-publish.png` | 创建机器人 | 创建版本并发布上线 |
| `feishu-6-credentials.png` | 创建机器人 | 「凭证与基础信息」复制 App ID / App Secret |
| `feishu-7-group.png` | 拉进群 | 在飞书里新建一个群 |
| `feishu-8-addbot.png` | 拉进群 | 把机器人拉进这个群 |

建议 PNG。文件名清单的单一来源是 `src/panel/onboard.ts` 的 `ONBOARD_SCREENSHOTS`——改名要一并改那里，否则 `/onboard/asset/<file>` 会 404。详见 [../../onboarding.md](../../onboarding.md) §11。