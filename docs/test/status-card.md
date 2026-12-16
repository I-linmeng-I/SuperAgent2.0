# `/status` 卡片化测试清单

改动：`/status` 从纯文本改为 CardKit 2.0 卡片（正文 markdown + `open-worktree` 按钮），`Notifier.sendStatusCard` 与 `sendText` 同口径按 `sourceId` 去重并保留 @ 发送者。

执行命令：`npx vitest run tests/flows/notify-delivery.test.ts tests/flows/worktree-notice.test.ts tests/flows/stop-rewind.test.ts`

| 编号 | 测试项 | 断言 | 状态 |
| --- | --- | --- | --- |
| `NOTIFY-STATUS-01` | `Notifier.sendStatusCard` 构造状态卡 | 标题「任务状态」；正文保留 markdown 并置顶 `<at id=u1></at>`；按钮为单个 `open-worktree`（📂 打开工作目录）；带 `sourceId`；同一 `sourceId` 第二次返回 `duplicate` 且不重复发送 | 已验证（`tests/flows/notify-delivery.test.ts` 17/17） |
| `WTN-04` | `/status` 走状态卡、逐项列表排版、状态值蓝色加粗 | `sendStatusCard` 收到 `## [planner] 当前角色 …` 标题与 `* **运行状态**：**<font color='blue'>空闲</font>**`、`* **最近一轮**：**<font color='blue'>第 3 轮</font>**` 列表项；末尾含 `临时工作目录：<path>`、不含旧提示；`sendText` 未被调用 | 已验证（`tests/flows/worktree-notice.test.ts` 8/8） |
| `ORC-STOP-08` | `/status` 状态卡 @ 发送者 | `sendStatusCard` 调用带 `sourceId: status:<messageId>` 与发送者 `mention` | 已验证（`tests/flows/stop-rewind.test.ts` 21/21） |
| `LIVE-STATUS-01` | 真实飞书群/任务话题渲染一张 Status 卡片 | 使用生产同款 `buildMergeCard`（标题「任务状态」、Markdown 正文、`open-worktree` 按钮）发到 `SuperAgent` 项目测试群任务话题（主题 `t-mxpjozqw-006`） | 已验证（`message_id=om_x100b7d14540bf0acde33361b230ccb4`） |
| `LIVE-STATUS-02` | 排版改为标题 + 逐项列表后再次发群预览 | 同一通道再发一张：`## [planner] 当前角色 …` 标题、运行状态 / 最近一轮 / 最近交接 / 下一步列表项、末尾工作目录、`open-worktree` 按钮 | 已验证（`message_id=om_x100b7d1461ad04a0c4f0e7789d177d8`） |
| `LIVE-STATUS-03` | 状态值改蓝色后再次发群预览 | 同一通道再发一张：空闲 / 第 3 轮 / 第 2 次 / 提议合并 使用 `<font color='blue'>` 标蓝 | 已验证（`message_id=om_x100b7d1476d8acb8dfb4524a0f25ce4`） |
| `LIVE-STATUS-04` | 状态值蓝色加粗后再次发群预览 | 同一通道再发一张：空闲 / 第 3 轮 / 第 2 次 / 提议合并 使用 `**<font color='blue'>…</font>**` | 已验证（`message_id=om_x100b7d140f9ef0a4c4aee5a54702770`） |
