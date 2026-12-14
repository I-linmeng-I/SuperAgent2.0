/**
 * F. ROLE —— 角色块注入（4 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 ROLE-01..ROLE-04。
 * 本文件测的是 `buildRoleBlock` 这条出口：当轮 prompt 末尾的祈使块。
 * 生产装配改走 `buildRolePrompt` → 会话 system（`append` 模式）；
 * 「角色块绝不进 systemMessage」的旧约束只对同一会话内轮换角色成立，
 * 本项目角色与会话一一绑定，前提不成立。
 */

import { describe, expect, it } from 'vitest'

import {
  ROLE_BLOCK_MARKER,
  ROLE_BLOCK_TAG,
  buildRoleBlock,
  executorRoleBlock,
  injectRoleBlock,
  roleBlockNonce,
  stripFrontmatter,
  stripNameHeading,
} from '../../src/agents/role-block.js'

import { expectHarnessError } from './helpers.js'

const WITH_FRONTMATTER = `---
name: coder
description: 写代码
---

# coder

你是 coder，负责实现与修 bug。
`

describe('ROLE 角色块构建', () => {
  it('ROLE-01 剥离 YAML frontmatter → 输出不含 --- 包围块', () => {
    const stripped = stripFrontmatter(WITH_FRONTMATTER)
    expect(stripped).not.toContain('name: coder')
    expect(stripped).not.toContain('description: 写代码')
    expect(stripped.startsWith('---')).toBe(false)

    const block = buildRoleBlock(WITH_FRONTMATTER)
    expect(block).not.toContain('---')
    expect(block).not.toContain('name: coder')
    expect(block).not.toContain('description: 写代码')
  })

  it('ROLE-02 剥离名字行 → 输出不含 agent 名标题', () => {
    const stripped = stripNameHeading(stripFrontmatter(WITH_FRONTMATTER), 'coder')
    expect(stripped).not.toContain('# coder')

    const block = buildRoleBlock(WITH_FRONTMATTER, { name: 'coder' })
    expect(block).not.toContain('# coder')
    expect(block).toContain('你是 coder')
  })

  it('ROLE-03 身份陈述改祈使句 → 原文「你是 X」保留，整体转为祈使语气标记', () => {
    const block = buildRoleBlock(WITH_FRONTMATTER, { name: 'coder' })

    // 身份陈述原文逐字保留
    expect(block).toContain('你是 coder，负责实现与修 bug。')
    // 整体以祈使语气标记开头
    expect(block.startsWith(ROLE_BLOCK_MARKER)).toBe(true)
    expect(block).toBe(`${ROLE_BLOCK_MARKER}\n\n你是 coder，负责实现与修 bug。`)
  })

  it('ROLE-04 空输入 → 抛 HarnessError，code=invalid-options', () => {
    expectHarnessError(() => buildRoleBlock(''), 'invalid-options')
    expectHarnessError(() => buildRoleBlock('   \n\t '), 'invalid-options')
    expectHarnessError(() => buildRoleBlock(undefined as unknown as string), 'invalid-options')
    // 只有 frontmatter + 标题，剥离后正文为空
    expectHarnessError(
      () => buildRoleBlock('---\nname: x\n---\n\n# x\n'),
      'invalid-options',
    )
  })
})

describe('ROLE 注入位置', () => {
  it('角色块追加到当轮 prompt 末尾', () => {
    const block = buildRoleBlock(WITH_FRONTMATTER, { name: 'coder' })
    const merged = injectRoleBlock('帮我修这个 bug', block)

    expect(merged.startsWith('帮我修这个 bug')).toBe(true)
    expect(merged.endsWith(block)).toBe(true)
    expect(merged).toBe(`帮我修这个 bug\n\n${block}`)
  })

  it('空 prompt 或空角色块 → invalid-options', () => {
    const block = buildRoleBlock('你是 coder。')
    expectHarnessError(() => injectRoleBlock('', block), 'invalid-options')
    expectHarnessError(() => injectRoleBlock('   ', block), 'invalid-options')
    expectHarnessError(() => injectRoleBlock('prompt', ''), 'invalid-options')
    expectHarnessError(() => injectRoleBlock('prompt', '  '), 'invalid-options')
  })
})

describe('ROLE nonce 包裹', () => {
  it('传 nonce → 用 <role_block nonce="..."> 包裹并声明只认该 nonce', () => {
    const block = buildRoleBlock('你是 coder。')
    const merged = injectRoleBlock('帮我修这个 bug', block, { nonce: 'abcd1234' })

    expect(merged.startsWith('帮我修这个 bug\n\n')).toBe(true)
    expect(merged).toContain(`<${ROLE_BLOCK_TAG} nonce="abcd1234">`)
    expect(merged).toContain(`</${ROLE_BLOCK_TAG}>`)
    expect(merged).toContain(block)
    expect(merged.endsWith(`</${ROLE_BLOCK_TAG}>`)).toBe(true)
    // 声明行必须点明 nonce，否则模型无从区分伪造标签
    expect(merged).toContain('abcd1234')
  })

  it('不传 nonce / 传空串 → 保持旧行为（裸追加）', () => {
    const block = buildRoleBlock('你是 coder。')
    expect(injectRoleBlock('帮我修这个 bug', block)).toBe(`帮我修这个 bug\n\n${block}`)
    expect(injectRoleBlock('帮我修这个 bug', block, { nonce: '' })).toBe(
      `帮我修这个 bug\n\n${block}`,
    )
  })

  it('roleBlockNonce 进程内稳定且为 8 位 hex', () => {
    expect(roleBlockNonce()).toBe(roleBlockNonce())
    expect(roleBlockNonce()).toMatch(/^[0-9a-f]{8}$/)
  })
})

describe('ROLE 执行角色取块（ROLE-05）', () => {
  const blocks = new Map<string, string>([
    ['router', 'ROUTER'],
    ['planner', 'PLANNER'],
    ['charter', 'CHARTER'],
    ['worker', 'WORKER'],
    ['coder', 'CODER'],
  ])

  it('工作流角色撞上管理角色名 → 退回 worker 提示词，不戴审计员帽子', () => {
    // 真实事故：入口角色被命名为 planner，执行轮一直「只出方案等确认」
    expect(executorRoleBlock(blocks, 'planner')).toBe('WORKER')
    expect(executorRoleBlock(blocks, 'router')).toBe('WORKER')
    expect(executorRoleBlock(blocks, 'charter')).toBe('WORKER')
  })

  it('普通工作流角色取自己的块；没有则退回 worker', () => {
    expect(executorRoleBlock(blocks, 'coder')).toBe('CODER')
    expect(executorRoleBlock(blocks, 'reviewer')).toBe('WORKER')
    expect(executorRoleBlock(blocks, 'worker')).toBe('WORKER')
  })
})
