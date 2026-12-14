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

import { PANEL_CSS, PANEL_HTML, PANEL_JS } from '../../src/panel/assets.js'
import type { UpdateView } from '../../src/update/types.js'

interface UpdateLabel {
  text: string
  title: string
  disabled: boolean
}

interface UpdateProgress {
  visible: boolean
  indeterminate: boolean
  paused: boolean
  percent: number | null
  text: string
}

function slice(re: RegExp, what: string): string {
  const src = PANEL_JS.match(re)?.[0]
  if (!src) throw new Error(`PANEL_JS 里找不到 ${what}`)
  return src
}

const UPDATE_PARTS = [
  slice(/const UPDATE_IDLE_LABEL = '[^']*';/, 'UPDATE_IDLE_LABEL'),
  slice(/const UPDATE_IDLE_TITLE = '[^']*';/, 'UPDATE_IDLE_TITLE'),
  slice(/const UPDATE_FRESH_LABEL = '[^']*';/, 'UPDATE_FRESH_LABEL'),
  slice(/function mb\([\s\S]*?\n\}/, 'mb'),
  slice(/function updatePercent\([\s\S]*?\n\}/, 'updatePercent'),
  slice(/function updateProgress\([\s\S]*?\n\}/, 'updateProgress'),
  slice(/function updateLabel\([\s\S]*?\n\}/, 'updateLabel'),
]

function loadUpdateLabel(): (view: Partial<UpdateView> | null, fresh: boolean) => UpdateLabel {
  return new Function(`${UPDATE_PARTS.join('\n')}\nreturn updateLabel;`)() as (
    view: Partial<UpdateView> | null,
    fresh: boolean,
  ) => UpdateLabel
}

function loadUpdateProgress(): (view: Partial<UpdateView> | null) => UpdateProgress | null {
  return new Function(`${UPDATE_PARTS.join('\n')}\nreturn updateProgress;`)() as (
    view: Partial<UpdateView> | null,
  ) => UpdateProgress | null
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

  it('检查完成但发现新版本时也给回执，不会看起来像没反应', () => {
    const label = loadUpdateLabel()(view({ available: true, latest: '0.79.0' }), true)
    expect(label.text).toBe('✓ 发现新版 v0.79.0')
    expect(label.title).toContain('0.79.0')
  })

  it('回执过后回到「↑ 更新并重启」', () => {
    const label = loadUpdateLabel()(view({ available: true, latest: '0.79.0' }), false)
    expect(label.text).toBe('↑ 更新并重启')
    expect(label.title).toContain('0.79.0')
  })

  it('检查失败时给出可重试的文案，而不是假装已是最新', () => {
    const label = loadUpdateLabel()(view({ phase: 'error', errorStage: 'check' }), true)
    expect(label.text).toBe('检查失败 · 点击重试')
  })
})

describe('下载中的按钮文案', () => {
  it('有总长度时显示「下载中（百分比）」', () => {
    const label = loadUpdateLabel()(
      view({ phase: 'downloading', received: 10 * 1048576, total: 24 * 1048576, latest: '0.79.0' }),
      false,
    )
    expect(label.text).toBe('下载中（41%）（点击暂停）')
  })

  it('没有总长度时退回已下载的字节数，不编造百分比', () => {
    const label = loadUpdateLabel()(
      view({ phase: 'downloading', received: 12.5 * 1048576, latest: '0.79.0' }),
      false,
    )
    expect(label.text).toBe('下载中（12.5 MB）（点击暂停）')
  })

  it('暂停时保留已下载的进度并提示继续', () => {
    const label = loadUpdateLabel()(view({ phase: 'paused', received: 2097152, total: 4194304 }), false)
    expect(label.text).toBe('已暂停（50%）（点击继续）')
  })
})

describe('下载进度条', () => {
  it('下载中有总长度：给出百分比且不用不确定态', () => {
    const info = loadUpdateProgress()(
      view({ phase: 'downloading', received: 1048576, total: 4194304, latest: '0.79.0' }),
    )
    expect(info?.visible).toBe(true)
    expect(info?.indeterminate).toBe(false)
    expect(info?.percent).toBe(25)
    expect(info?.text).toContain('25%')
    expect(info?.text).toContain('0.79.0')
  })

  it('没有总长度：不确定态滚动，但已下载字节数照样在走', () => {
    const info = loadUpdateProgress()(view({ phase: 'downloading', received: 3145728 }))
    expect(info?.indeterminate).toBe(true)
    expect(info?.percent).toBeNull()
    expect(info?.text).toContain('3.0 MB')
  })

  it('暂停后进度条留住并改成暂停态', () => {
    const info = loadUpdateProgress()(view({ phase: 'paused', received: 1048576, total: 4194304 }))
    expect(info?.paused).toBe(true)
    expect(info?.percent).toBe(25)
    expect(info?.text).toContain('已暂停')
  })

  it('安装阶段进度条拉满并说明自动重启', () => {
    const info = loadUpdateProgress()(view({ phase: 'applying', latest: '0.79.0' }))
    expect(info?.visible).toBe(true)
    expect(info?.percent).toBe(100)
    expect(info?.text).toContain('自动重启')
  })

  it('空闲 / 出错时不占屏幕', () => {
    expect(loadUpdateProgress()(view())).toBeNull()
    expect(loadUpdateProgress()(view({ phase: 'error', errorStage: 'download' }))).toBeNull()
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

  it('点「更新并重启」当场落到「准备下载…」，不等探测源', () => {
    expect(PANEL_JS).toMatch(/postUpdate\('\/api\/update\/start', \{ start: true \}\)/)
    expect(PANEL_JS).toMatch(/textContent = '准备下载…'/)
  })

  it('顶栏有进度条容器，JS 会按状态更新它', () => {
    expect(PANEL_HTML).toContain('id="update-progress"')
    expect(PANEL_HTML).toContain('id="update-progress-fill"')
    expect(PANEL_JS).toMatch(/function paintUpdateProgress\(/)
    expect(PANEL_JS).toMatch(/paintUpdateProgress\(view\);/)
  })

  it('进度条有填充、不确定态与暂停态样式', () => {
    expect(PANEL_CSS).toMatch(/\.update-progress-track \{[^}]*height: 6px/)
    expect(PANEL_CSS).toMatch(/\.update-progress\.indeterminate \.update-progress-fill/)
    expect(PANEL_CSS).toMatch(/@keyframes update-slide/)
  })
})
