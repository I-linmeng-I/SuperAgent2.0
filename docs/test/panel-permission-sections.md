# 面板项目卡片权限不足分区（测试记录）

被测对象：面板项目卡片（`src/panel/assets.ts` `renderCard`）里权限预检未通过时的缺失清单。

原先「缺失权限 / 缺失事件 / 缺失卡片回调」混在同一个 `缺失权限（N 项）` 清单里，只在行尾标 `（必检）/（事件）/（回调）`，用户分不清哪个是缺的权限、哪个是缺的事件。现在按类别分成独立分区，各自带醒目标题（`.scopes-title`：红色「缺失权限」、黄色「缺失事件」、蓝色「缺失卡片回调」），顶部汇总各类缺失数量。

## 离线验证

| 条目 | 内容 | 状态 |
| --- | --- | --- |
| 自动化：分区标题与归属 | `tests/panel/permission-card.test.ts`：三类缺失各成一段，标题为 `缺失权限（N 项）` / `缺失事件（N 项）` / `缺失卡片回调（N 项）`，条目各回各段，旧的 `缺失权限（N 项）` 合并清单与行尾 `（必检）/（事件）/（回调）` 标签不再出现 | 已验证 |
| 自动化：只缺事件 | `tests/panel/permission-card.test.ts`：只出「缺失事件」分区，汇总写 `缺 2 项事件` | 已验证 |
| 自动化：齐全 | `tests/panel/permission-card.test.ts`：只显「权限预检通过」，不铺分区 | 已验证 |
| 回归：面板套件 | `npx vitest run tests/panel` | 已验证 |
| 类型检查 | `npx tsc --noEmit` | 已验证 |

真实运行结果（2026-12-25）：

```text
npx vitest run tests/panel/permission-card.test.ts
Test Files  1 passed (1)
Tests       3 passed (3)

npx vitest run tests/panel
Test Files  22 passed (22)
Tests       269 passed (269)

npx tsc --noEmit   (exit 0)
```

全量离线回归（`npx vitest run --exclude "tests/live/**"`，合入基线后重跑）：183 个文件、1831 例（2 例跳过），1828 例通过；`tests/harness/antigravity/locate.test.ts` 有 1 例因本机已装 Antigravity CLI 而环境相关失败，与本轮改动无关。

## 浏览器预览验证

在任务分配端口 4401 起 `src/panel/dev-preview.ts`（`PORT=4401 npx tsx src/panel/dev-preview.ts`），打开 `http://127.0.0.1:4401/`：`HTML 工具` 项目卡片显示「权限预检未通过：缺 1 项权限、2 项事件、1 项卡片回调」，下面依次为红色标题「缺失权限（1 项）」、黄色标题「缺失事件（2 项）」、蓝色标题「缺失卡片回调（1 项）」，条目分别归属对应分区；`默认助手` 仍显示「权限预检通过（3 项已开通）」。
