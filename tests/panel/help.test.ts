/**
 * 面板 `/help` 页与飞书 `/help` 共用 `flows/commands.ts` 的注册表。
 *
 * 用户最初的疑问是「help 和面板里是不是漏写了回退」：这里断言两个入口都能
 * 看到 `/stop` 的回退语义与 `/undo`、`/回退` 别名，防止注册表更新后面板漏渲染。
 */

import { describe, expect, it } from 'vitest'

import { helpText } from '../../src/flows/commands.js'
import { renderCommandsHelp } from '../../src/panel/help.js'

describe('PANEL-HELP 指令面板', () => {
  it('面板同步渲染回退指令与别名', () => {
    const html = renderCommandsHelp()
    expect(html).toContain('/stop')
    expect(html).toContain('/undo')
    expect(html).toContain('/回退')
    expect(html).toContain('撤回本轮飞书消息')
  })

  it('飞书 /help 与面板口径一致（同一注册表）', () => {
    const text = helpText()
    expect(text).toContain('/stop（别名 /undo、/回退）')
    expect(renderCommandsHelp()).toContain('/stop')
  })
})
