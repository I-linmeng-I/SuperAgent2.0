/** 打开浏览器的策略判定（`src/cli/browser.ts`，纯函数部分） */

import { describe, expect, it } from 'vitest'

import { shouldOpenBrowser } from '../../src/cli/browser.js'

describe('shouldOpenBrowser', () => {
  it('bootstrap：只在首次初始化时打开', () => {
    expect(shouldOpenBrowser('bootstrap', true)).toBe(true)
    expect(shouldOpenBrowser('bootstrap', false)).toBe(false)
  })

  it('always：每次启动都打开', () => {
    expect(shouldOpenBrowser('always', true)).toBe(true)
    expect(shouldOpenBrowser('always', false)).toBe(true)
  })

  it('never：都不打开', () => {
    expect(shouldOpenBrowser('never', true)).toBe(false)
    expect(shouldOpenBrowser('never', false)).toBe(false)
  })

  it('缺省等价于 bootstrap', () => {
    expect(shouldOpenBrowser(undefined, true)).toBe(true)
    expect(shouldOpenBrowser(undefined, false)).toBe(false)
  })
})
