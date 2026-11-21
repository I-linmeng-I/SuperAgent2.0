/**
 * parse.ts 结构性行为测试（不依赖真实 CLI）。
 *
 * 事件形状依据 2026-11-19 实测采样：`{type, data, ...}` 信封。
 */

import { describe, expect, it } from 'vitest'

import { createJsonlParser, parseOutput, ParseError } from '../../src/cli/parse.js'
import {
  delta,
  event,
  finalResult,
  instructionUpdate,
  jsonl,
  message,
  resultEvent,
  toolCallDelta,
  toolExecutionStart,
  userMessage,
} from '../helpers/events.js'

const meta = { exitCode: 0, signal: null } as const

describe('行缓冲', () => {
  it('增量分片拼成完整文本', () => {
    const r = parseOutput(jsonl(delta('he'), delta('llo')))
    expect(r.text).toBe('hello')
  })

  it('整段消息覆盖此前的增量', () => {
    const r = parseOutput(jsonl(delta('a'), message('b')))
    expect(r.text).toBe('b')
  })

  it('整段消息之后的增量继续追加', () => {
    const r = parseOutput(jsonl(message('b'), delta('c')))
    expect(r.text).toBe('bc')
  })

  it('任意切分位置结果一致', () => {
    const whole = jsonl(delta('你'), delta('好'), message('世界'))
    const expected = parseOutput(whole).text

    // 逐字符喂入
    const parser = createJsonlParser()
    for (const ch of whole) parser.push(ch)
    expect(parser.finish(meta).text).toBe(expected)

    // 只切在两个 chunk 的非换行边界
    const parser2 = createJsonlParser()
    parser2.push(whole.slice(0, 7))
    parser2.push(whole.slice(7, 20))
    parser2.push(whole.slice(20))
    expect(parser2.finish(meta).text).toBe(expected)
  })

  it('末尾没有换行的残留行也要处理', () => {
    const noTrailing = jsonl(message('tail')).trimEnd()
    expect(parseOutput(noTrailing).text).toBe('tail')
  })

  it('CRLF 换行可用', () => {
    expect(parseOutput(jsonl(delta('a')).replace(/\n/g, '\r\n')).text).toBe('a')
  })

  it('空行被忽略', () => {
    const r = parseOutput('\n\n' + delta('x') + '\n\n\n')
    expect(r.text).toBe('x')
    expect(r.unparsed).toEqual([])
  })
})

describe('脏数据', () => {
  it('ANSI 转义被剥离后仍能解析', () => {
    const r = parseOutput('\u001b[31m' + delta('红色') + '\u001b[0m\n')
    expect(r.text).toBe('红色')
    expect(r.unparsed).toEqual([])
  })

  it('非 JSON 行进入 unparsed 且不污染文本', () => {
    const r = parseOutput(jsonl('Warning: something', delta('ok')))
    expect(r.text).toBe('ok')
    expect(r.unparsed).toEqual(['Warning: something'])
  })

  it('裸字符串行当作整段消息', () => {
    const r = parseOutput(jsonl(JSON.stringify('plain string')))
    expect(r.text).toBe('plain string')
  })
})

describe('信封与嵌套', () => {
  it('data 信封里的 content 被识别', () => {
    expect(parseOutput(jsonl(message('hello'))).text).toBe('hello')
  })

  it('两层嵌套 data.message.content 可解析', () => {
    const nested = JSON.stringify({
      type: 'assistant.message',
      data: { message: { content: 'deep' } },
    })
    expect(parseOutput(jsonl(nested)).text).toBe('deep')
  })

  it('工具事件带完整入参时记录一条调用', () => {
    const r = parseOutput(jsonl(event('tool.call', { toolName: 'read', arguments: { path: 'a.txt' } })), {
      lenient: true,
    })
    expect(r.toolCalls).toHaveLength(1)
    expect(r.toolCalls[0]?.name).toBe('read')
    expect(r.toolCalls[0]?.input).toEqual({ path: 'a.txt' })
  })

  it('工具执行事件本身不算助手文本', () => {
    const r = parseOutput(jsonl(toolExecutionStart('c1', 'powershell', { command: 'echo hi' })), { lenient: true })
    expect(r.text).toBe('')
  })
})

describe('元信息透传', () => {
  it('exitCode / signal / timedOut / stderr 原样带入', () => {
    const r = parseOutput(jsonl(delta('ok')), {
      exitCode: 7,
      signal: 'SIGKILL' as NodeJS.Signals,
      timedOut: true,
      stderr: 'boom',
    })
    expect(r.exitCode).toBe(7)
    expect(r.signal).toBe('SIGKILL')
    expect(r.timedOut).toBe(true)
    expect(r.stderr).toBe('boom')
  })

  it('默认 exitCode 为 0，stderr 为空串', () => {
    const r = parseOutput(jsonl(delta('ok')))
    expect(r.exitCode).toBe(0)
    expect(r.stderr).toBe('')
    expect(r.timedOut).toBe(false)
  })
})

describe('硬断言', () => {
  it('完全空输出不抛错', () => {
    const r = parseOutput('')
    expect(r.text).toBe('')
    expect(r.raw).toEqual([])
  })

  it('有事件但无文本无错误时抛 ParseError', () => {
    const parser = createJsonlParser()
    parser.push(jsonl(event('session.start', { sessionId: 'x' })))
    expect(() => parser.finish(meta)).toThrow(ParseError)
  })

  it('ParseError 带可诊断的 detail', () => {
    const parser = createJsonlParser()
    parser.push(jsonl(event('session.start', { sessionId: 'x' })))
    try {
      parser.finish(meta)
      expect.unreachable('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(ParseError)
      const detail = (error as ParseError).detail
      expect(detail.rawCount).toBe(1)
      expect(detail.sample.length).toBeGreaterThan(0)
    }
  })

  it('lenient 跳过断言，只回放', () => {
    const r = parseOutput(jsonl(event('session.start', {})), { lenient: true })
    expect(r.text).toBe('')
    expect(r.raw).toHaveLength(1)
  })
})

describe('已记录缺陷（DEFECT）', () => {
  it('DEFECT P0-1: 控制事件不得改写助手文本（model.call_final_result.result）', () => {
    // 真实序列：assistant.message "ok" 之后到达 model.call_final_result{result:"success"}
    const r = parseOutput(jsonl(message('ok'), finalResult('success'), resultEvent(0)))
    expect(r.text).toBe('ok')
  })

  it('DEFECT P0-2: 流式工具调用分片只应记录一条', () => {
    // 真实形状：assistant.tool_call_delta 每个分片一条事件
    const lines = ['{', '"', 'command', '"', ': ', '"', 'echo', ' ', 'hello', '"', '}'].map((d) =>
      toolCallDelta('c1', 'powershell', d),
    )
    const r = parseOutput(jsonl(...lines), { lenient: true })
    expect(r.toolCalls).toHaveLength(1)
    expect(r.toolCalls[0]?.input).toEqual({ command: 'echo hello' })
  })

  it('DEFECT P1-4: 只有用户消息与指令文件时不得当成助手回答', () => {
    const parser = createJsonlParser()
    parser.push(jsonl(userMessage('用户的原始指令'), instructionUpdate('AGENTS.md', '仓库规范全文')))
    expect(() => parser.finish(meta)).toThrow(ParseError)
  })
})
