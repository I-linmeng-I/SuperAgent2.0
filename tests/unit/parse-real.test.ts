/**
 * 真实样本回放测试。
 *
 * fixtures 来自 2026-11-19 用 copilot 1.0.112 + BYOK (deepseek-flash) 的真实运行，
 * 只删除了 MCP / skills 等与解析无关的事件。CLI 升级后重跑 scripts/sample-copilot.mjs 刷新。
 *
 * 本文件同时充当「缺陷登记表」：DEFECT 前缀的用例当前必然失败，
 * 修好 parse.ts 后会转绿，这就是验收标准。
 */

import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { parseOutput, ParseError } from '../../src/cli/parse.js'

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures')

function fixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8')
}

const basic = fixture('real-basic.jsonl')
const tool = fixture('real-tool.jsonl')

describe('real-basic.jsonl（一次成功的最小对话）', () => {
  it('事件条数稳定', () => {
    expect(parseOutput(basic).raw).toHaveLength(17)
  })

  it('DEFECT P0-1: 助手文本必须是模型回答 ok，而不是 model.call_final_result.result', () => {
    const r = parseOutput(basic)
    expect(r.text).toBe('ok')
  })

  it('DEFECT P1-3: 中途失败但已重试成功，errors 必须清空', () => {
    // 样本里 model.call_failure 之后紧跟 assistant.turn_retry + 成功回答
    const r = parseOutput(basic)
    expect(r.errors).toEqual([])
  })

  it('DEFECT P3: 首行带 BOM 时不得整行丢弃', () => {
    // PowerShell Out-File -Encoding utf8 会写 BOM，这是真实存在的输出形态
    expect(basic.charCodeAt(0)).toBe(0xfeff)
    expect(parseOutput(basic).unparsed).toEqual([])
  })

  it('真实样本不应产生工具调用', () => {
    expect(parseOutput(basic).toolCalls).toEqual([])
  })
})

describe('real-tool.jsonl（一次 shell 工具调用）', () => {
  const r = parseOutput(tool)

  it('助手最终文本是 DONE', () => {
    expect(r.text).toBe('DONE')
  })

  it('DEFECT P0-2: 一次工具调用只能记一条，且必须带完整入参', () => {
    expect(r.toolCalls).toHaveLength(1)
    expect(r.toolCalls[0]?.name).toBe('powershell')
    expect(r.toolCalls[0]?.input).toEqual({ command: 'echo hello', description: 'Run echo hello' })
  })

  it('工具调用 id 只出现一次', () => {
    const ids = r.toolCalls.map((c) => c.id)
    expect(new Set(ids).size).toBe(1)
  })

  it('DEFECT P1-3: 已重试成功的中间失败不进入 errors', () => {
    expect(r.errors).toEqual([])
  })

  it('raw 保留全部事件，便于事后核对', () => {
    expect(r.raw).toHaveLength(38)
  })
})

describe('失败样本（错误 key / 401）', () => {
  const bad = JSON.stringify({
    type: 'model.call_failure',
    data: {
      model: 'deepseek-flash',
      errorMessage: JSON.stringify({ message: 'invalid bearer token', type: 'invalid_bearer_token', code: 401 }),
    },
  })
  const err = JSON.stringify({ type: 'session.error', data: { message: 'invalid bearer token' } })

  it('终止性失败必须进 errors，且带上可读原因', () => {
    const out = parseOutput([bad, err].join('\n') + '\n', { exitCode: 1, lenient: true })
    expect(out.errors.length).toBeGreaterThan(0)
    expect(out.errors.join(' ')).toContain('invalid bearer token')
  })

  it('DEFECT P1-4: ParseError 必须携带 stderr 片段，否则运维看不到真实原因', () => {
    const onlyNoise = JSON.stringify({ type: 'session.mcp_servers_loaded', data: { servers: [] } })
    expect(() =>
      parseOutput(onlyNoise + '\n', {
        exitCode: 1,
        stderr: 'Error: Model "deepseek-flash" does not support reasoning effort configuration',
      }),
    ).toThrowError(/does not support reasoning effort/)
  })
})
