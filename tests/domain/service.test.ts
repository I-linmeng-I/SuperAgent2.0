/**
 * `service.json` 的机械校验与「启动服务」回调载荷校验。
 *
 * 核心不变量：声明不合法就不发卡片，任务照常推进；回调载荷来自飞书，
 * 必须逐字段验类型后再拿去起进程。
 */

import { describe, expect, it } from 'vitest'

import {
  isSafeCommand,
  parseServiceContent,
  parseServicePayload,
  SERVICE_FILE_LIMITS,
} from '../../src/domain/service.js'

describe('SVC-FILE parseServiceContent', () => {
  it('SVC-FILE-01 完整声明解析成 command + args + label + url', () => {
    const result = parseServiceContent(
      JSON.stringify({
        service: {
          label: '网页预览',
          command: 'npm',
          args: ['run', 'dev', '--', '--port', '4402'],
          url: 'http://127.0.0.1:4402/app',
        },
      }),
    )
    expect(result.present).toBe(true)
    expect(result.problems).toEqual([])
    expect(result.service).toEqual({
      label: '网页预览',
      command: 'npm',
      args: ['run', 'dev', '--', '--port', '4402'],
      url: 'http://127.0.0.1:4402/app',
    })
  })

  it('SVC-FILE-02 裸对象也收，label 缺省「本地服务」', () => {
    const result = parseServiceContent(JSON.stringify({ command: 'node', args: ['server.js'] }))
    expect(result.service).toEqual({ label: '本地服务', command: 'node', args: ['server.js'] })
  })

  it('SVC-FILE-03 `service: null` 与空文件同义（本棒没有服务）', () => {
    expect(parseServiceContent('{"service": null}')).toEqual({ present: true, problems: [] })
    expect(parseServiceContent('')).toEqual({ present: false, problems: [] })
    expect(parseServiceContent(undefined)).toEqual({ present: false, problems: [] })
  })

  it('SVC-FILE-04 坏 JSON / 非对象 / 缺 command 都按无服务处理并记问题', () => {
    expect(parseServiceContent('{not json').service).toBeUndefined()
    expect(parseServiceContent('[]').service).toBeUndefined()
    expect(parseServiceContent('{"service": {"args": []}}').problems.join()).toContain('command')
  })

  it('SVC-FILE-05 command 含空格或 shell 元字符一律拒绝（参数必须分开写）', () => {
    for (const command of ['npm run dev', 'npm && rm -rf /', 'a|b', 'x>y', '$(id)']) {
      expect(parseServiceContent(JSON.stringify({ command })).service).toBeUndefined()
    }
  })

  it('SVC-FILE-06 args 里的非字符串 / 换行被逐条丢掉，其余照用', () => {
    const result = parseServiceContent(
      JSON.stringify({ command: 'node', args: ['ok', 42, 'bad\nline'] }),
    )
    expect(result.service?.args).toEqual(['ok'])
    expect(result.problems.length).toBeGreaterThanOrEqual(2)
  })

  it('SVC-FILE-07 args 超上限只保留前 N 个', () => {
    const many = Array.from({ length: SERVICE_FILE_LIMITS.maxArgs + 3 }, (_, i) => String(i))
    const result = parseServiceContent(JSON.stringify({ command: 'node', args: many }))
    expect(result.service?.args).toHaveLength(SERVICE_FILE_LIMITS.maxArgs)
  })

  it('SVC-FILE-08 非 http(s) 的 url 被忽略，但服务仍可用', () => {
    const result = parseServiceContent(
      JSON.stringify({ command: 'node', url: 'file:///etc/passwd' }),
    )
    expect(result.service?.url).toBeUndefined()
    expect(result.problems.join()).toContain('url')
  })

  it('SVC-FILE-08b nextSteps 保留换行、去首尾空白，超长截断', () => {
    const result = parseServiceContent(
      JSON.stringify({
        command: 'node',
        nextSteps: '  先点「开始」\r\n再看结果区  ',
      }),
    )
    expect(result.service?.nextSteps).toBe('先点「开始」\n再看结果区')

    const long = parseServiceContent(
      JSON.stringify({ command: 'node', nextSteps: 'x'.repeat(SERVICE_FILE_LIMITS.maxNextStepsChars + 20) }),
    )
    expect(long.service?.nextSteps?.length).toBe(SERVICE_FILE_LIMITS.maxNextStepsChars)
  })

  it('SVC-FILE-08c nextSteps 不是字符串 / 空白 → 不设置该字段', () => {
    expect(parseServiceContent(JSON.stringify({ command: 'node', nextSteps: 42 })).service?.nextSteps).toBeUndefined()
    expect(parseServiceContent(JSON.stringify({ command: 'node', nextSteps: '   ' })).service?.nextSteps).toBeUndefined()
  })

  it('SVC-FILE-09 isSafeCommand 与 gates.json 的命令同口径', () => {
    expect(isSafeCommand('npm')).toBe(true)
    expect(isSafeCommand('C:\\tools\\serve.cmd')).toBe(true)
    expect(isSafeCommand('npm run dev')).toBe(false)
    expect(isSafeCommand('')).toBe(false)
  })
})

describe('SVC-PAYLOAD parseServicePayload', () => {
  const valid = {
    action: 'start-service',
    projectId: 'p1',
    taskId: 't1',
    command: 'npm',
    args: ['run', 'dev'],
    port: 4402,
    url: 'http://127.0.0.1:4402',
    label: '网页预览',
  }

  it('SVC-PAYLOAD-01 合法载荷逐字段还原', () => {
    const result = parseServicePayload(valid)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.payload).toEqual(valid)
  })

  it('SVC-PAYLOAD-02 action 不对 / 缺字段一律拒绝', () => {
    expect(parseServicePayload({ ...valid, action: 'retry' }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, taskId: '  ' }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, command: '' }).ok).toBe(false)
    expect(parseServicePayload(null).ok).toBe(false)
  })

  it('SVC-PAYLOAD-03 command 含 shell 元字符 / port 越界 / url 非 http 都拒绝', () => {
    expect(parseServicePayload({ ...valid, command: 'npm && calc' }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, port: 70000 }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, port: 0 }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, url: 'javascript:alert(1)' }).ok).toBe(false)
  })

  it('SVC-PAYLOAD-04 args 含非字符串 / 换行一律拒绝', () => {
    expect(parseServicePayload({ ...valid, args: ['ok', 1] }).ok).toBe(false)
    expect(parseServicePayload({ ...valid, args: ['a\nb'] }).ok).toBe(false)
  })
})
