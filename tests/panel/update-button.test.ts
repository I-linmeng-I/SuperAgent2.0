/**
 * 顶栏「检查更新」按钮的交互反馈（`src/panel/assets.ts`）。
 *
 * 回归背景：按钮此前只有 hover 变色，点一下到结果回来之间毫无变化，
 * 检查完也直接回到「↑ 检查更新」，用户根本分不清点没点上。
 * 现在点下去立刻变「检查更新…」，查完没有新版本时显示「✓ 已是最新」3 秒再恢复。
 *
 * 浏览器 JS 是内联字符串，这里按 model-picker 的做法把纯函数抽出来跑行为断言。
 */

import { describe, expect, it } from 'vitest'

import { PANEL_CSS, PANEL_JS } from '../../src/panel/assets.js'
import type { UpdateView } from '../../src/update/types.js'

interface UpdateLabel {
  text: string
  title: string
  disabled: boolean
}

function slice(re: RegExp, what: string): string {
  const src = PANEL_JS.match(re)?.[0]
  if (!src) throw new Error(`PANEL_JS 里找不到 ${what}`)
  return src
}

function loadUpdateLabel(): (view: Partial<UpdateView> | null, fresh: boolean) => UpdateLabel {
  const parts = [
    slice(/const UPDATE_IDLE_LABEL = '[^']*';/, 'UPDATE_IDLE_LABEL'),
    slice(/const UPDATE_IDLE_TITLE = '[^']*';/, 'UPDATE_IDLE_TITLE'),
    slice(/const UPDATE_FRESH_LABEL = '[^']*';/, 'UPDATE_FRESH_LABEL'),
    slice(/function updatePercent\([\s\S]*?\n\}/, 'updatePercent'),
    slice(/function updateLabel\([\s\S]*?\n\}/, 'updateLabel'),
  ]
  return new Function(`${parts.join('\n')}\nreturn updateLabel;`)() as (
    view: Partial<UpdateView> | null,
    fresh: boolean,
  ) => UpdateLabel
}

function view(patch: Partial<UpdateView> = {}): UpdateView {
  return {
    configured: true,
    current: '0.78.0',
    available: false,
    phase: 'idle',
    received: 0,
    ...patch,
  }
}

describe('检查更新按钮文案', () => {
  it('没点过时保持「↑ 检查更新」', () => {
    expect(loadUpdateLabel()(view(), false).text).toBe('↑ 检查更新')
  })

  it('检查完成且没有新版本时显示「✓ 已是最新」', () => {
    expect(loadUpdateLabel()(view(), true).text).toBe('✓ 已是最新')
  })

  it('检查中显示「检查更新…」，点下去的瞬间就能看到', () => {
    expect(loadUpdateLabel()(view({ phase: 'checking' }), false).text).toBe('检查更新…')
  })

  it('有新版本时回执让位，仍是「↑ 更新并重启」', () => {
    const label = loadUpdateLabel()(view({ available: true, latest: '0.79.0' }), true)
    expect(label.text).toBe('↑ 更新并重启')
    expect(label.title).toContain('0.79.0')
  })

  it('检查失败时给出可重试的文案，而不是假装已是最新', () => {
    const label = loadUpdateLabel()(view({ phase: 'error', errorStage: 'check' }), true)
    expect(label.text).toBe('检查失败 · 点击重试')
  })
})

describe('检查更新按钮的回执时长与样式', () => {
  it('回执只停留 3 秒', () => {
    expect(PANEL_JS).toMatch(/const UPDATE_FRESH_MS = 3000;/)
    expect(PANEL_JS).toMatch(/\}, UPDATE_FRESH_MS\);/)
  })

  it('手动检查会先落「检查中」并在完成后亮回执', () => {
    expect(PANEL_JS).toMatch(/postUpdate\('\/api\/update\/check\?force=1', \{ fresh: true \}\)/)
    expect(PANEL_JS).toMatch(/options\.fresh && body\.update\.phase === 'idle'/)
  })

  it('hover 与按下都有可见反馈', () => {
    expect(PANEL_CSS).toMatch(/\.gear:hover \{[^}]*background:/)
    expect(PANEL_CSS).toMatch(/button\.gear:active:not\(:disabled\) \{[^}]*transform:/)
    expect(PANEL_CSS).toMatch(/button\.gear\.fresh \{[^}]*color: var\(--ok\)/)
  })
})
