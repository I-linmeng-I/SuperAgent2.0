/**
 * 面板 `/help` 页的内容渲染（`docs/orchestration.md` §4）。
 *
 * 单一来源：直接读 `flows/commands.ts` 的 `COMMANDS` 注册表，**不手抄第二份清单**。
 * 服务端渲染成 HTML（面板静态资源是内联字符串，前端拿不到注册表）。
 */

import { COMMANDS, COMMAND_SCOPE_LABELS } from '../flows/commands.js'

/** `PANEL_HTML` 里留给本页内容的占位注释（只在 `/help` 路由替换） */
export const COMMANDS_HELP_MARKER = '<!--COMMANDS_HELP-->'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 指令页正文（表格 + 使用说明），已转义 */
export function renderCommandsHelp(): string {
  const rows = COMMANDS.map((command) => {
    const signature = command.usage ? `/${command.name} ${command.usage}` : `/${command.name}`
    const alias = command.aliases?.length
      ? `<br><span class="help-alias">别名 ${command.aliases
          .map((item) => escapeHtml(`/${item}`))
          .join('、')}</span>`
      : ''
    const note = command.note
      ? `<span class="help-note">${escapeHtml(command.note)}</span>`
      : ''
    return [
      '      <tr>',
      `        <td><code>${escapeHtml(signature)}</code>${alias}</td>`,
      `        <td class="help-scope">${escapeHtml(COMMAND_SCOPE_LABELS[command.scope])}</td>`,
      `        <td>${escapeHtml(command.description)}${note}</td>`,
      '      </tr>',
    ].join('\n')
  }).join('\n')

  return [
    '<section class="help-panel">',
    '  <p class="help-intro">',
    '    指令只在<strong>飞书</strong>里发：<code>@机器人 /指令</code>。',
    '    停止本轮输出用 <code>/stop</code>（蓝色按钮），撤回输出用 <code>/undo</code>（红色按钮）；两者是独立操作。',
    '    单个任务的长相由它的工作流决定，这套指令就是给用户改判、重开、查看状态的入口；面板本身只读。',
    '    合并用 <code>/submit</code>（合并后保留工作区，可继续对话）；彻底清理并结束任务用 <code>/delete</code>。',
    '  </p>',
    '  <table class="help-table">',
    '    <thead>',
    '      <tr><th>指令</th><th>作用域</th><th>说明</th></tr>',
    '    </thead>',
    '    <tbody>',
    rows,
    '    </tbody>',
    '  </table>',
    '  <p class="help-foot">',
    '    作用域「任务内」的指令必须在任务话题里发；话题外发会收到一行提示，不会猜目标任务。',
    '    指令不经过模型，命中即短路。本页随 <code>src/flows/commands.ts</code> 现算，改注册表即更新。',
    '  </p>',
    '</section>',
  ].join('\n')
}
