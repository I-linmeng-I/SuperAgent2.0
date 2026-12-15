/**
 * 面板 `/help` 页与飞书 `/help` 共用 `flows/commands.ts` 的注册表。
 *
 * 用户最初的疑问是「help 和面板里是不是漏写了回退」：这里断言两个入口都能
 * 看到 `/undo` 的撤回语义与 `/回退`、`/撤回` 别名，以及 `/stop` 的停止本轮输出语义，
 * 防止注册表更新后面板漏渲染。
 */

import { describe, expect, it } from 'vitest'

import { helpText } from '../../src/flows/commands.js'
import { renderCommandsHelp } from '../../src/panel/help.js'

describe('PANEL-HELP 指令面板', () => {
  it('面板同步渲染停止本轮输出、撤回输出、别名与颜色说明', () => {
    const html = renderCommandsHelp()
    expect(html).toContain('/stop')
    expect(html).toContain('停止本轮输出')
    expect(html).toContain('蓝色按钮')
    expect(html).toContain('/undo')
    expect(html).toContain('撤回输出')
    expect(html).toContain('红色按钮')
    expect(html).toContain('/回退')
    expect(html).toContain('/撤回')
    expect(html).toContain('撤回本轮飞书消息')
  })

  it('飞书 /help 与面板口径一致（同一注册表）', () => {
    const text = helpText()
    expect(text).toContain('/undo（别名 /回退、/撤回）')
    expect(text).toContain('/undo（别名 /回退、/撤回） — 撤回输出')
    expect(text).toContain('/stop — 停止本轮输出')
    expect(renderCommandsHelp()).toContain('/undo')
  })
})
