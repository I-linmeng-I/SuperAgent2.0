/**
 * 项目编辑弹层模型下拉「回填已保存模型」（`src/panel/assets.ts`）。
 *
 * 回归背景：下拉从文本框换成 `select` 后，首次刷新拿的是空下拉的 `value`，
 * `fillModelSelect` 便回退到登记表里第一个模型 —— 打开弹层永远显示第一个，
 * 看着像「换模型不生效」（重开/重启面板也是第一个）。修法是把已保存的模型
 * 作为 `initial` 传进去，空下拉时回退到它。
 *
 * 浏览器 JS 是内联字符串，没有 DOM 环境，这里只把纯函数 `pickModelValue`
 * 抽出来做行为断言，外加断言编辑弹层确实把 `cfg.model` 接了进来。
 */

import { describe, expect, it } from 'vitest'

import { PANEL_JS } from '../../src/panel/assets.js'

function loadPickModelValue(): (selectValue: unknown, initial?: unknown) => string {
  const src = PANEL_JS.match(/function pickModelValue\([\s\S]*?\n\}/)?.[0]
  if (!src) throw new Error('PANEL_JS 里找不到 pickModelValue')
  // PANEL_JS 是仓库自带代码，且该函数无外部依赖，抽出来直接跑
  return new Function(`${src}\nreturn pickModelValue;`)() as (
    selectValue: unknown,
    initial?: unknown,
  ) => string
}

describe('面板模型下拉回填', () => {
  it('空下拉（刚建出来）回退到已保存模型，不落到登记表第一个', () => {
    const pickModelValue = loadPickModelValue()
    expect(pickModelValue('', 'deepseek-flash')).toBe('deepseek-flash')
  })

  it('用户当下选中的值优先于已保存模型', () => {
    const pickModelValue = loadPickModelValue()
    expect(pickModelValue('user-picked', 'deepseek-flash')).toBe('user-picked')
  })

  it('已保存值为空或缺失时保持空，交由 fillModelSelect 取候选首个', () => {
    const pickModelValue = loadPickModelValue()
    expect(pickModelValue('', '')).toBe('')
    expect(pickModelValue('', undefined)).toBe('')
  })

  it('刷新用 pickModelValue(select.value, initial)，编辑弹层传入 cfg.model', () => {
    expect(PANEL_JS).toMatch(/pickModelValue\(select\.value,\s*initial\)/)
    expect(PANEL_JS).toMatch(/initial:\s*cfg\.model\s*\|\|\s*''/)
  })
})
