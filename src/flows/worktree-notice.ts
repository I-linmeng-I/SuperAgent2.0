/**
 * 「本次任务的实际目录」提示句（单一实现）。
 *
 * 用户要能在 worker 跑着的时候直接进 worktree 看 / 改 —— 与直接用某个 harness
 * 的体验保持一致：工具不替用户做风险判断，只把目录明确摆出来。所以凡是
 * 「建目录 / 重开会话 / 回退了文件 / 要人去处理冲突」的播报，都在**原有文案尾部**
 * 追加同一句话（不另发一条消息，避免刷屏）。
 *
 * 注意两种投递格式：
 * - `sendText` / 卡片正文是 markdown，可以给路径加反引号（缺省）；
 * - 建单开场的**纯文本降级文案**（卡片被飞书拒后 `openTaskTopic` 用它重发）走
 *   `msg_type: 'text'`，反引号会原样露出来 —— 传 `{ markdown: false }`。
 */

export interface WorktreeNoticeOptions {
  /** 缺省 true：路径包在反引号里（markdown 消息） */
  markdown?: boolean
}

/** 纯文本形态的一句（不含前导空行） */
export function worktreeNotice(
  worktreePath: string,
  options: WorktreeNoticeOptions = {},
): string {
  const shown = options.markdown === false ? worktreePath : `\`${worktreePath}\``
  return [
    '为了保证安全性，本次任务的实际目录：',
    shown,
    '可直接进入查看 / 修改。任务完成后会写回原仓库目录或抛弃；',
  ].join('\n')
}

/** 在原文案尾部追加这句（已有内容空行分隔；空文案时只返回这句） */
export function withWorktreeNotice(
  text: string,
  worktreePath: string,
  options: WorktreeNoticeOptions = {},
): string {
  const notice = worktreeNotice(worktreePath, options)
  const body = text.trim()
  return body === '' ? notice : `${body}\n\n${notice}`
}

/**
 * 建单开场专用的目录 + 常用操作说明。只用在建单开场（含初始化任务），
 * 其它播报继续用 `worktreeNotice`，避免每轮刷一大段使用说明。
 */
export function withOpeningNotice(
  text: string,
  worktreePath: string,
  options: WorktreeNoticeOptions = {},
): string {
  const notice =
    options.markdown === false
      ? [
          '为了保证独立安全性，本次任务的实际目录：',
          '',
          worktreePath,
          '',
          '后续请在本话题内发送消息，向AI继续发送消息。',
          '',
          '其他常用操作（在话题内发送对应括号内指令触发）：',
          '',
          '结单(/force-settle)：发送一张合并卡片，可以用来结算本次任务。点击卡片内的「批准合并」后，修改才会合并回原仓库。',
          '驳回(/reject)：本次任务所有修改会自动抛弃并清理（不可撤销）。并且话题会关闭，无法再回复消息。',
          '重开(/reset)：重开这次任务，清空会话上下文。AI会重新简述本次任务的内容与需求',
          '以上操作也都可以在 web 面板上操作（按钮：提交 / 重开 / 驳回）。',
        ].join('\n')
      : [
          '### 为了保证独立安全性，本次任务的实际目录：',
          '',
          `\`${worktreePath}\``,
          '',
          '**后续请在本话题内发送消息，向AI继续发送消息。**',
          '',
          '### 其他常用操作`在话题内发送对应括号内指令触发`：',
          '',
          '- **结单(/force-settle)**：发送一张合并卡片，可以用来结算本次任务。点击卡片内的`批准合并`后，修改才会**合并回原仓库**。',
          '- **驳回(/reject)**：本次任务所有修改会**自动抛弃并清理（不可撤销）**。并且话题会关闭，无法再回复消息。',
          '- **重开(/reset)**：重开这次任务，**清空会话上下文**。AI会重新简述本次任务的内容与需求',
          '- 以上操作也都可以在 web 面板上操作（按钮：提交 / 重开 / 驳回）。',
        ].join('\n')
  const body = text.trim()
  return body === '' ? notice : `${body}\n\n${notice}`
}
