# `/status` 卡片化测试清单

改动：`/status` 从纯文本改为 CardKit 2.0 卡片（正文 markdown + `open-worktree` 按钮），`Notifier.sendStatusCard` 与 `sendText` 同口径按 `sourceId` 去重并保留 @ 发送者。

执行命令：`npx vitest run tests/flows/notify-delivery.test.ts tests/flows/worktree-notice.test.ts tests/flows/stop-rewind.test.ts`

| 编号 | 测试项 | 断言 | 状态 |
| --- | --- | --- | --- |
| `NOTIFY-STATUS-01` | `Notifier.sendStatusCard` 构造状态卡 | 标题「任务状态」；正文保留 markdown 并置顶 `<at id=u1></at>`；按钮为单个 `open-worktree`（📂 打开工作目录）；带 `sourceId`；同一 `sourceId` 第二次返回 `duplicate` 且不重复发送 | 已验证（`tests/flows/notify-delivery.test.ts` 17/17） |
| `WTN-04` | `/status` 走状态卡而非纯文本 | `sendStatusCard` 收到正文且末尾含 `临时工作目录：<path>`、不含旧提示；`sendText` 未被调用 | 已验证（`tests/flows/worktree-notice.test.ts` 8/8） |
| `ORC-STOP-08` | `/status` 状态卡 @ 发送者 | `sendStatusCard` 调用带 `sourceId: status:<messageId>` 与发送者 `mention` | 已验证（`tests/flows/stop-rewind.test.ts` 21/21） |
