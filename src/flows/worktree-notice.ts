/**
 * 建单开场（含初始化任务）与 `/reset` 的目录 + 常用操作说明（单一实现）。
 *
 * 开场句（`[planner] 收到…` / `已重开…`）作为卡片标题另传，不再拼进正文；
 * 纯文本降级没有标题栏，仍由调用方把开场句拼在正文前。
 *
 * 其它播报不再追加目录提示句（2026-12-13 起）：目录只留在 `/status` 末尾与合并冲突卡里。
 * 建单开场的纯文本降级文案走 `msg_type: 'text'`，反引号会原样露出来 —— 传 `{ markdown: false }`。
 */

export interface WorktreeNoticeOptions {
  /** 缺省 true：路径包在反引号里（markdown 消息） */
  markdown?: boolean
}

/** 建单开场与 `/reset` 卡片的目录 + 常用操作说明。 */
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
          '结单(/force-settle)：发送一张合并卡片，可以用来结算本次任务。点击卡片内的「批准合并」后，修改才会合并回原仓库；结单后临时工作区与 worktree 会保留，可继续对话修改。',
          '删除(/delete)：删除本次任务的 worktree 并清理临时工作区（不可撤销），任务彻底结束、无法再回复消息。',
          '重开(/reset)：重开这次任务，清空会话上下文。AI会重新简述本次任务的内容与需求',
          '以上操作也都可以在 web 面板上操作（按钮：提交 / 重开 / 删除）。',
        ].join('\n')
      : [
          '### 为了保证独立安全性，本次任务的实际目录：',
          '',
          `\`${worktreePath}\``,
          '',
          '**后续请在本话题内发送消息，向AI继续发送消息。**',
          '',
          '### 其他常用操作（在话题内发送对应括号内指令触发）：',
          '',
          '- **结单(`/force-settle`)**：发送一张合并卡片，可以用来结算本次任务。点击卡片内的「批准合并」后，修改才会**合并回原仓库**；结单后临时工作区与 worktree 会保留，可继续对话修改。',
          '- **删除(`/delete`)**：删除本次任务的 worktree 并清理临时工作区（不可撤销），任务彻底结束、无法再回复消息。',
          '- **重开(`/reset`)**：重开这次任务，**清空会话上下文**。AI会重新简述本次任务的内容与需求',
          '> 以上操作也都可以在 web 面板上操作（按钮：提交 / 重开 / 删除）。',
        ].join('\n')
  const body = text.trim()
  return body === '' ? notice : `${body}\n\n${notice}`
}
