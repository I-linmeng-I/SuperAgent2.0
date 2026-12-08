# 飞书通信层全量测试清单（feishu-IO）

状态：通信层已完成（真实飞书服务器自动化联调 **8/8 + 撤回 3/3 已验证**；纯逻辑单测 **19 文件 / 102 用例已验证**；需人工在飞书客户端点击/发送的交互项 LIVE-MANUAL-03..05 未验证）。

本清单覆盖 SuperAgent 2.0 飞书通信层（`src/config/`、`src/domain/`、`src/lark/`）的全部测试条目。凡涉及飞书服务器连接，均以真实服务器联调（`tests/live/lark-real.test.ts` 与 `tests/live/lark-probe.ts`）为准，每条发出消息均回拉飞书 `im.v1.message.get` 核对真实 `thread_id` 与 `sender.id`。

---

## 一、真实飞书服务器自动化联调（`tests/live/lark-real.test.ts`）

> 执行命令：`npx vitest run tests/live/lark-real.test.ts --reporter=verbose`（8/8 通过，最近一次实测耗时 119.98s）
> 真实环境：`data/config.json`（`defaultProjectId: "default-assistant"`）+ `html-tools`（`cli_aa73108a3078dc1b` / `ou_89ea4842a7e3873df3925192f026c1df` / 猪猪「原初的存在」）+ `default-assistant`（`cli_ab8b4f7cc6b8dd09` / `ou_1416d6836379855c553b1ad349eb4310` / 猪猪「飞行记录者」），测试群 `oc_f831fc6197d27b868554c46e515cc49b`。

| 编号 | 测试项 | 实测证据（真实飞书服务器返回） | 状态 |
| --- | --- | --- | --- |
| `LIVE-AUTO-01` | 双 Bot 真实连接飞书 WebSocket、解析真实身份并检查 10 项必检 + 2 项可选权限 | 双 Bot `status === 'connected'`，`missingRequired = []`，`missingOptional = []` | 已验证 |
| `LIVE-AUTO-02` | `openTaskTopic` 在测试群真实创建 3 个独立任务话题（A/B 属 `html-tools`，C 属 `default-assistant`），双向绑定落盘 L1 `active-tasks.md` 且重启可恢复 | 真实话题：`taskA = omt_186683e6e68f5a54`、`taskB = omt_186683f9098f5b9f`、`taskC = omt_186683f9a94f5be5`；回拉首回复 `thread_id` 与 `sender.id` 均精确匹配；重建 `TopicBindingFilePort` 双向查询均命中 | 已验证 |
| `LIVE-AUTO-03` | 多话题双向精准定位：出站按 `(projectId, taskId)` 落入 A/B/C 各自话题；入站 3 话题精准路由 + DSH 繁忙自动插话 `steer`；话题外真实 `@html-tools` 消息（`om_x100b7f12961834a4c01e7d0a8635ee6`）双视角不双回复 | 出站回拉：`om_x100b7f04fde414a4df2b0805067676f`→A、`om_x100b7f04fdfdb4a4c0c85b442c9e4f2`→B、`om_x100b7f04fdfb58a0df1a299581e328d`→C；入站 B 标 `steer`，A/C 标 `normal`；跨 App `@` 仅 `html-tools` 接管 1 次 | 已验证 |
| `LIVE-AUTO-04` | 话题外消息并入旧任务 A（`relayUserMessageToTask`）：不建新话题，对应 Bot 在旧任务 A 话题内复述 `[user] <原文>`，暂存附件原子迁入任务 A | 绑定数不变；复述消息 `om_x100b7f04fd8434a0c0b6af917663a9c` 回拉 `thread_id === omt_186683e6e68f5a54` 且正文含 `[user] ...`；`_staging` 附件已原子迁入并清理源目录 | 已验证 |
| `LIVE-AUTO-05` | 在任务 A 话题内发送全格式（Markdown / WorkerReport / askUser / CardKit 2.0 卡片+原地更新 / 文件 / 图片）+ 真实下载与 SHA-256 校验 + 越界 `../` `.zip` 回退 + 卡片回调真实 `lookupMessageThreadId` 反查话题 | 卡片 `om_x100b7f04fda170a4dfc1d9cd1cd338e`、文件 `om_x100b7f04fd431ca4c0cd97fad7ea7ae`、图片 `om_x100b7f04fd6cd4a4c3cf32235f94e32` 回拉 `thread_id` 均精确落在 `omt_186683e6e68f5a54`；文件重下 SHA-256 一致；`approve`/`rework`/`reject` 三按钮回调均反查命中 `taskA` | 已验证 |
| `LIVE-AUTO-06` | 多项目多任务断连离线队列（`outbox.jsonl`）：暂停双 Bot 队列并交叉写入 A/B/C 共 6 条，销毁并重建实例（模拟重启）连接真实飞书自动排空 | `html-tools` 按序补发 4 条（`om_x100b7f04fa78b4a8dd5343b2981e244`→A、`om_x100b7f04fa763ca4c49c7182ad42703`→B、`om_x100b7f04fa0e9ca4df0b717a4f434d1`→A、`om_x100b7f04fa04d8a4df8aeadcc200273`→B），`default-assistant` 按序补发 2 条（`om_x100b7f04fa51c0a0c05881647eab46d`→C、`om_x100b7f04fa6e9ca0df09a14559a8050`→C），回拉 `thread_id` 与 `sender.id` 100% 准确 | 已验证 |
| `LIVE-AUTO-07` | 真实长连接被断开后，`reconnectProject`（与自动重连共用 `recoverRuntime`）重建真实 WS；`lastConnectedAt` 刷新、`reconnectAttempts` 归零、`getChannelStates().health === 'ok'`，并真实出站回拉核对 | `html-tools` `lastConnectedAt=1795427785230`、`ws=connected`；重连后出站回拉 `sender.id === cli_aa73108a3078dc1b` 且正文含 `[LIVE-AUTO-07]` | 已验证 |
| `LIVE-AUTO-08` | 合并转发与引用回复的真实附件下载：真实 `im.v1.message.mergeForward` 合并 3 个真实文件消息（含两个同名文件），真实 `im.v1.message.reply` 引用其中一条；入站后逐个下载并校验 | 合并转发 `om_x100b7f7490d6bcb4c4e737cff618765`，`fetchRawMessage` 返回 4 项（容器 + 3 子消息）；落盘 3 个文件 `合并甲.txt \| 重名.txt \| 重名_2.txt`，`source === 'merge_forward'`，3 个 SHA-256 与本地一致；引用回复 `om_x100b7f7490e0d0b0dd14a1c80584f54` 落盘 1 个文件、`source === 'reply'`、SHA-256 一致 | 已验证 |
| `RECALL-LIVE-01..03` | 真实飞书撤回：发一条文本消息 → `recallMessage` → 回拉核对 → 重复撤回 | `om_x100b7e47e7c21ca0ce7b7a5fb3859f1`：撤回前 `deleted=false`；撤回返回 `{ok:true}`；回拉 `deleted=true`；重复撤回仍按成功处理。详见 [feishu-recall.md](feishu-recall.md) | 已验证 |

**附件来源已核实的平台行为（真实取证）：**

- 合并转发的子消息资源 `file_key` 是**转发时重新生成的拷贝**，与原始消息的 `file_key` 不同。
- 下载时必须用**合并转发容器消息的 `message_id`**：`GET /im/v1/messages/om_merge/resources/<文件_key>?type=file` 成功。
- 用子消息自身的 `message_id` 下载会返回 `234003 File not in msg`（log_id `20261123174334FB40E8EBBD87F2C74876`）。
- 群里的消息链接 `applink.feishu.cn/client/message/link/open?token=` **无法被开放平台解析**：token 是不透明二进制（未内嵌 `om_`），当 `message_id` 调 `im.v1.message.get` 返回 `99992354`，直接 HTTP GET 只得到 SPA 壳（`log_id 20261123155604DDB62499620D8BBF7BFA`）。因此用户想「贴一条消息链接让 Bot 自己找文件」做不到，必须用引用回复 / 合并转发 / 云空间链接。

---

## 二、纯内部逻辑单元测试（`tests/lark/*.test.ts`，`npm run test:unit`）

> 仅用于验证不涉及飞书网络 IO 的纯函数/本地文件规则（配置强校验、状态机、权限判定函数、本地附件/ZIP 边界、本地队列文件原子读写）。

| 测试文件 | 覆盖范围 | 用例数 | 状态 |
| --- | --- | --- | --- |
| `tests/lark/config.test.ts` | 合法多项目加载、缺 `defaultProjectId`、目标项目不存在、重复 `appId` | 4 | 已验证 |
| `tests/lark/permissions.test.ts` | 缺必检权、必检齐备、查询异常容错 | 3 | 已验证 |
| `tests/lark/routing.test.ts` | 绑定命中、绑定优先于 `@`、绑定属他项目忽略、默认路由、非默认忽略、被 `@` 命中、默认 Bot 不抢答 `@` 他人、非默认 Bot 不抢答、双 Bot 缓存隔离与过期 | 10 | 已验证 |
| `tests/lark/status-hub.test.ts` | 快照读写、`status_changed` / `outbox_changed` / `permission_alert` 事件 | 2 | 已验证 |
| `tests/lark/busy-steer.test.ts` | `isBusy === true` 标 `steer` | 1 | 已验证 |
| `tests/lark/inbound-formats.test.ts` | 基础文本与 `cardAction` 归一化 | 1 | 已验证 |
| `tests/lark/attachments.test.ts` | 单文件落盘、合法 `.zip` 解压、损坏 `.zip` 回退、`_staging` 迁入 | 4 | 已验证 |
| `tests/lark/outbound-queue.test.ts` | FIFO 排空、失败暂停落盘后恢复 | 2 | 已验证 |
| `tests/lark/outbox-dead-letter.test.ts` | 连续失败达 `maxAttempts` 的毒消息移入 `<outbox>.dead.jsonl` 且不阻塞后续条目；死信写入失败不拖住队列；衰减窗口重置计数；`onDeadLetter` 回调 | 4 | 已验证 |
| `tests/lark/dedup-retry.test.ts` | `isSeen` 只读、`markSeen` 才记账（处理失败可重投）；`isDuplicate` 兼容语义；TTL 过期与落盘重建 | 5 | 已验证 |
| `tests/lark/reconnect.test.ts` | 首次连接失败后指数退避自动重连恢复、已连接后 `error` 事件自动重连、`reconnecting` 超时看门狗、手动 `reconnectProject`、`stop()` 后不再重连 | 5 | 已验证 |
| `tests/lark/merge-forward.test.ts` | 合并转发子消息资源必须用容器消息 ID 下载（错误场景：子消息 ID → 234003）；同名文件去重命名 | 1 | 已验证 |
| `tests/lark/bot-added.test.ts` | `botAdded` 首次绑定写入 `project.json.larkChatId` 并回调业务层；第二个群被拒绝并回消息；未注册回调时降级开场 | 3 | 已验证 |

连接可用性专项说明：

- 同一 App 在飞书侧只能保留一条长连接。启动第二个进程会顶掉前一个（表现为其中一方永远收不到事件）。
- SDK keepalive 半开连接自愈路径（网络静默断流 → 探活失败 → `forceReconnect`）依赖真实网络故障，未人为制造，**未验证**。
- 已知真实缺陷（已修）：路由重写前 `html-tools` 长连接静默失效且无自动重连；修复后由 keepalive + 指数退避重连 + `reconnecting` 超时看门狗三层保障。

---

## 三、需人工在飞书客户端交互验证的条目（`tests/live/lark-probe.ts`）

> 启动命令：`npx tsx tests/live/lark-probe.ts`（以下条目需用户在飞书客户端真实发消息/点按钮，自动化无法代点客户端 UI）。

| 编号 | 操作步骤 | 预期结果 | 状态 |
| --- | --- | --- | --- |
| `LIVE-MANUAL-01` | 在测试群发送 `@猪猪「原初的存在」 在吗` | **仅** `html-tools` 自动建话题并在该话题内回复；`default-assistant` 不回复 | 已验证（`task-mwsugvr`，用户截图确认） |
| `LIVE-MANUAL-02` | 在测试群直接发送 `帮我装个app`（不 `@` 任何 Bot） | **仅** `default-assistant` 自动建话题并在该话题内回复；`html-tools` 不回复 | 已验证（`task-mwss5gkb`，用户截图确认） |
| `LIVE-MANUAL-03` | 在话题外发送 `/attach <已有taskId> 补充一句` | **不建新话题**，对应 Bot 在 `<已有taskId>` 的旧话题内复述 `[user] 补充一句` | 未验证 |
| `LIVE-MANUAL-04` | 在任意任务话题内发送 `/card`，再点击卡片按钮（批准 / 打回 / 驳回） | 卡片落在当前话题内；点击后终端打印操作者 `openId`、`action.value`、`topicId`、`taskId` | 未验证 |
| `LIVE-MANUAL-05` | 在测试群连发文件/图片/合法 `.zip`/加密 `.zip` 再发指令；在话题内发 `/file` 验证回发 | 附件完整落盘至 `attachfile/<hash>/` 且文件名无乱码，合法 `.zip` 解压、加密 `.zip` 保留原样；`/file` 发出的文件出现在该话题内 | 未验证 |

---

## 四、覆盖范围与已知限制

### 已覆盖（真实取证）

| 能力 | 对应条目 |
| --- | --- |
| 双 Bot 真实连接、身份解析、权限预检 | `LIVE-AUTO-01` |
| 话题创建 + 双向绑定落盘 L1 + 重启恢复 | `LIVE-AUTO-02` |
| 多话题出/入站精准路由、繁忙 interject、跨 App `@` 不双回复 | `LIVE-AUTO-03` |
| 话题外消息并入旧任务（不建新话题） | `LIVE-AUTO-04` |
| 全格式出站 + 真实下载 + SHA-256 + ZIP 边界 + 卡片回调反查 | `LIVE-AUTO-05` |
| 断连离线队列持久化与重启排空 | `LIVE-AUTO-06` |
| 真实断链后的重连恢复与状态刷新 | `LIVE-AUTO-07` |
| 合并转发 / 引用回复的附件下载（含同名文件） | `LIVE-AUTO-08` |

### 已实现但**未验证**

| 项 | 原因 |
| --- | --- |
| SDK keepalive 半开连接自愈（静默断流 → 探活失败 → 强制重连） | 需要真实网络故障，未人为制造 |
| `LIVE-MANUAL-03`（话题外 `/attach` 并入旧任务） | 需在飞书客户端手动发送 |
| `LIVE-MANUAL-04`（话题内卡片按钮点击） | 需在飞书客户端手动点击 |
| `LIVE-MANUAL-05`（密码/合法 zip、`/file` 回发） | 需在飞书客户端手动操作 |

### 平台限制（不可绕过）

| 限制 | 实证 |
| --- | --- |
| 飞书消息链接无法解析 | token 不透明；当 `message_id` 调 `im.v1.message.get` 返回 `99992354`；HTTP GET 只得 SPA 壳 |
| 同一 App 只能一条长连接 | 第二个进程顶掉第一个，表现为一方永久收不到事件 |
| 合并转发子消息 `file_key` 是拷贝 | 用子消息 ID 下载返回 `234003 File not in msg`，必须用容器消息 ID |
