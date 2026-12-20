/**
 * ORC-CMD-* / ORC-CIRCUIT-*：控制面解析与熔断（纯函数）。
 */

import { describe, expect, it } from 'vitest'

import { helpText, parseCommand, parseResetArgs, resolveCommand } from '../../src/flows/commands.js'
import { describeOutbox, describePermissions } from '../../src/flows/inbound.js'
import {
  CIRCUIT_LIMITS,
  classifySituation,
  emptyCounters,
  evaluateCircuit,
  nextCounters,
  resetCounters,
} from '../../src/flows/circuit.js'

describe('ORC-CMD 指令解析', () => {
  it('CMD-01 /stop → { cmd: stop, scope: task, args: [] }', () => {
    const resolved = resolveCommand('/stop', { hasTask: true })
    expect(resolved?.kind).toBe('ok')
    if (resolved?.kind === 'ok') {
      expect(resolved.cmd.name).toBe('stop')
      expect(resolved.cmd.args).toEqual([])
      expect(resolved.spec.scope).toBe('task')
    }
  })

  it('CMD-02 /reset 三档解析正确（默认 plain）', () => {
    expect(parseResetArgs([])).toEqual({ tier: 'plain', purgeDeviationPatterns: false })
    expect(parseResetArgs(['hard']).tier).toBe('hard')
    expect(parseResetArgs(['all']).tier).toBe('all')
    expect(parseResetArgs(['all', 'purge'])).toEqual({
      tier: 'all',
      purgeDeviationPatterns: true,
    })
  })

  it('CMD-03 未知指令返回 unknown 而不抛错', () => {
    const resolved = resolveCommand('/nope', { hasTask: true })
    expect(resolved?.kind).toBe('unknown')
  })

  it('CMD-04 话题外 /stop 报作用域违规', () => {
    const resolved = resolveCommand('/stop', { hasTask: false })
    expect(resolved?.kind).toBe('scope-violation')
  })

  it('CMD-05 /stop@bot 带 @ 后缀也能识别', () => {
    expect(parseCommand('/stop@mybot')?.name).toBe('stop')
    expect(parseCommand('/reset@mybot hard')?.args).toEqual(['hard'])
  })

  it('CMD-06 非 / 开头一律不进控制面', () => {
    expect(parseCommand('你好 /stop')).toBeUndefined()
    expect(parseCommand('')).toBeUndefined()
    expect(resolveCommand('普通消息', { hasTask: true })).toBeUndefined()
  })

  it('CMD-08 /default 保留指令后的原文（内部空格不折叠）', () => {
    const parsed = parseCommand('/default 请算   1 + 1')
    expect(parsed?.name).toBe('default')
    expect(parsed?.rest).toBe('请算   1 + 1')
    expect(parsed?.args).toEqual(['请算', '1', '+', '1'])
  })

  it('CMD-09 /default 可带 @ 后缀，话题内外都能用', () => {
    const parsed = parseCommand('/default@mybot 你好')
    expect(parsed?.name).toBe('default')
    expect(parsed?.rest).toBe('你好')
    expect(resolveCommand('/default 你好', { hasTask: false })?.kind).toBe('ok')
  })

  it('CMD-11 /delete /删除（旧 /reject /驳回 兼容）是任务级独立指令，与重开分开', () => {
    for (const text of ['/delete', '/删除', '/reject', '/驳回']) {
      const resolved = resolveCommand(text, { hasTask: true })
      expect(resolved?.kind).toBe('ok')
      if (resolved?.kind === 'ok') {
        expect(resolved.spec.name).toBe('delete')
        expect(resolved.spec.scope).toBe('task')
      }
    }
    expect(resolveCommand('/delete', { hasTask: false })?.kind).toBe('scope-violation')
    // 与重开是两条指令，不能共用一个名字
    const reset = resolveCommand('/reset', { hasTask: true })
    expect(reset?.kind === 'ok' ? reset.spec.name : '').not.toBe('delete')
  })

  it('CMD-13 /submit（旧 /force-settle 兼容）是任务级合并指令，帮助页显示合并与删除新口径', () => {
    for (const text of ['/submit', '/force-settle']) {
      const resolved = resolveCommand(text, { hasTask: true })
      expect(resolved?.kind).toBe('ok')
      if (resolved?.kind === 'ok') {
        expect(resolved.spec.name).toBe('submit')
        expect(resolved.spec.scope).toBe('task')
      }
    }
    expect(resolveCommand('/submit', { hasTask: false })?.kind).toBe('scope-violation')

    const help = helpText()
    expect(help).toContain('/submit')
    expect(help).toContain('发送合并卡片；点卡片上的「批准合并」后，改动合并回原仓库。合并后临时工作区会保留，任务仍可继续对话。')
    expect(help).toContain('/delete')
    expect(help).toContain('删除并清理临时工作区（不可撤销）。任务彻底结束、无法继续对话。')
    expect(help).not.toContain('/force-settle')
    expect(help).not.toContain('驳回')
  })
})

describe('ORC-CMD-07 /perms 与 /outbox 不再静默', () => {
  it('未接入通信层时如实说明，不假装成功', async () => {
    expect(await describePermissions({}, 'p1')).toContain('未接入')
    expect(describeOutbox({}, 'p1')).toContain('未接入')
  })

  it('权限齐全 / 缺必检权限两种口径（只列缺失项）', async () => {
    const ok = await describePermissions(
      {
        channel: {
          permissions: async () => ({
            projectId: 'p1',
            appId: 'a',
            ok: true,
            checkedAt: 0,
            grantedScopes: ['im:message', 'im:chat'],
            missingRequired: [],
            missingOptional: [{ scope: 'contact:user', description: '通讯录', required: false }],
            scopes: [
              { scope: 'im:message', description: '消息', required: true, granted: true },
              { scope: 'im:chat', description: '群信息', required: true, granted: true },
              { scope: 'contact:user', description: '通讯录', required: false, granted: false },
            ],
          }),
          status: () => undefined,
        },
      },
      'p1',
    )
    expect(ok).toContain('权限齐全：已开通 2 项必检权限')
    expect(ok).toContain('contact:user')

    const missing = await describePermissions(
      {
        channel: {
          permissions: async () => ({
            projectId: 'p1',
            appId: 'a',
            ok: false,
            checkedAt: 0,
            grantedScopes: ['im:message'],
            missingRequired: [{ scope: 'im:chat', description: '群信息', required: true }],
            missingOptional: [],
            scopes: [
              { scope: 'im:message', description: '消息', required: true, granted: true },
              { scope: 'im:chat', description: '群信息', required: true, granted: false },
            ],
          }),
          status: () => undefined,
        },
      },
      'p1',
    )
    expect(missing).toContain('未处理、未建任务')
    expect(missing).toContain('- [ ] `im:chat`')
    // 已开通项不再铺进正文
    expect(missing).not.toContain('im:message')
  })

  it('权限查询抛错也按「未通过」如实返回', async () => {
    const text = await describePermissions(
      {
        channel: {
          permissions: async () => {
            throw new Error('boom')
          },
          status: () => undefined,
        },
      },
      'p1',
    )
    expect(text).toContain('boom')
    expect(text).toContain('未处理、未建任务')
  })

  it('/outbox 报连接状态与积压条数', () => {
    const text = describeOutbox(
      {
        channel: {
          permissions: async () => {
            throw new Error('unused')
          },
          status: () => ({
            projectId: 'p1',
            appId: 'a',
            status: 'reconnecting',
            pendingOutboxCount: 3,
            reconnectAttempts: 2,
            updatedAt: 0,
          }),
        },
      },
      'p1',
    )
    expect(text).toContain('reconnecting')
    expect(text).toContain('待补发 3 条')
    expect(text).toContain('连续重连 2 次')
  })
})

describe('ORC-CIRCUIT 熔断计数器', () => {
  it('CIRCUIT-01 auto_restart 允许 1 次重开，第 2 次才 halt', () => {
    // 计数器在判定之前自增（auditRound 先 nextCounters 再 evaluateCircuit），
    // 所以 auto_restart 用 `>`：上限 1 表示「允许 1 次」。
    let counters = nextCounters(emptyCounters(), 'restart')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 }).halt).toBe(false)

    counters = nextCounters(counters, 'restart')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 })).toEqual({
      halt: true,
      reason: `auto_restart 超过上限 ${CIRCUIT_LIMITS.auto_restart} 次`,
    })
  })

  it('CIRCUIT-02 reject_streak 达 3 → halt（2026-12-14 由 2 调到 3）', () => {
    // 取 3 是实测结论：很多打回是历史遗留的门禁没修干净，第一遍修一部分、
    // 第二遍才收敛，卡在 2 会把本来再修一次就好的活推给人。
    let counters = emptyCounters()
    counters = nextCounters(counters, 'reject')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 }).halt).toBe(false)
    counters = nextCounters(counters, 'reject')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 }).halt).toBe(false)
    counters = nextCounters(counters, 'reject')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 }).halt).toBe(true)
  })

  it('CIRCUIT-03 gate_fail_streak 达 2 → halt', () => {
    let counters = emptyCounters()
    counters = nextCounters(counters, 'gate-fail')
    counters = nextCounters(counters, 'gate-fail')
    expect(evaluateCircuit({ counters, nudgeCount: 0, restateRound: 0 }).halt).toBe(true)
  })

  it('CIRCUIT-04 nudge 达上限 → halt（与 worker.nudgeLimit 同步为 3）', () => {
    const limit = CIRCUIT_LIMITS.nudge_count
    expect(
      evaluateCircuit({ counters: emptyCounters(), nudgeCount: limit - 1, restateRound: 0 }).halt,
    ).toBe(false)
    expect(
      evaluateCircuit({ counters: emptyCounters(), nudgeCount: limit, restateRound: 0 }).halt,
    ).toBe(true)
  })

  it('CIRCUIT-04b restate_round 达上限 → halt（自增在判定之后，用 >=）', () => {
    const limit = CIRCUIT_LIMITS.restate_round
    expect(
      evaluateCircuit({ counters: emptyCounters(), nudgeCount: 0, restateRound: limit - 1 })
        .halt,
    ).toBe(false)
    expect(
      evaluateCircuit({ counters: emptyCounters(), nudgeCount: 0, restateRound: limit }),
    ).toEqual({
      halt: true,
      reason: `复述轮已用尽（上限 ${limit} 次）`,
    })
  })

  it('CIRCUIT-05 三情况分流', () => {
    expect(classifySituation({ userComplains: true })).toBe(1)
    expect(classifySituation({ userComplains: false, auditVerdict: 'REJECT' })).toBe(2)
    expect(classifySituation({ userComplains: true, auditVerdict: 'PASS' })).toBe(3)
    expect(classifySituation({ userComplains: false, auditVerdict: 'PASS' })).toBeUndefined()
  })

  it('CIRCUIT-06 三个计数器互不影响；pass 只清 reject/gate', () => {
    const afterRestart = nextCounters(emptyCounters(), 'restart')
    expect(afterRestart).toEqual({ auto_restart: 1, reject_streak: 0, gate_fail_streak: 0 })

    const afterPass = nextCounters(
      { auto_restart: 1, reject_streak: 2, gate_fail_streak: 1 },
      'pass',
    )
    expect(afterPass).toEqual({ auto_restart: 1, reject_streak: 0, gate_fail_streak: 0 })

    expect(resetCounters()).toEqual({ auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 })
  })
})
