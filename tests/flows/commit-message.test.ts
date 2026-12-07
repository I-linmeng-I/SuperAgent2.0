/**
 * 提交信息拼装：标题系统（章程 title / body）+ done 系统（任务级 `progress.json`）。
 *
 * 回归背景（2026-12-07）：合并提交原先只写 `Merge task/<taskId>`，工人分支只写
 * `task(<taskId>): 提议合并` —— 除了任务 ID 看不出干了什么。这里锁住新格式：
 * 标题作 subject、已完成事项逐条成列表、末尾留任务 ID 便于反查。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  buildCommitMessage,
  MERGE_COMMIT_SUBJECT_PREFIX,
  resolveTaskCommitMessage,
} from '../../src/flows/commit-message.js'
import { continueTask } from '../../src/flows/inbound.js'
import type { ProgressStore } from '../../src/flows/progress-file.js'
import type { InboundMessage } from '../../src/domain/message.js'
import { decisionFixture, makeInboundHarness, PROJECT, TASK } from './inbound-harness.js'

function fakeProgress(done: readonly string[]): ProgressStore {
  return {
    read: async () => ({ done: [...done], todos: [] }),
    write: async () => undefined,
    remove: async () => undefined,
  }
}

describe('COMMIT-MSG-01 buildCommitMessage', () => {
  it('标题作 subject，done 逐条成列表，末尾写任务 ID', () => {
    const message = buildCommitMessage({
      taskId: 't-1',
      title: '修复登录超时',
      done: ['补了超时重试', '更新了超时配置'],
    })
    expect(message).toBe(
      ['修复登录超时', '', '- 补了超时重试', '- 更新了超时配置', '', '任务：t-1'].join('\n'),
    )
  })

  it('合并提交带「合并：」前缀，与任务分支上的普通提交区分开', () => {
    const message = buildCommitMessage({
      taskId: 't-1',
      title: '修复登录超时',
      merge: true,
    })
    expect(message.split('\n')[0]).toBe(`${MERGE_COMMIT_SUBJECT_PREFIX}修复登录超时`)
  })

  it('没有标题退回任务目标（body 单行 ≤40 字）', () => {
    const body = '让登录在 30 秒内完成，超时后给用户可读的提示'
    const message = buildCommitMessage({ taskId: 't-1', body })
    expect(message.split('\n')[0]).toBe([...body].slice(0, 40).join(''))
  })

  it('标题与目标都没有时退回任务 ID', () => {
    expect(buildCommitMessage({ taskId: 't-9' }).split('\n')[0]).toBe('任务 t-9')
  })

  it('done 去重、压单行、丢掉空项', () => {
    const message = buildCommitMessage({
      taskId: 't-1',
      title: '整理',
      done: ['改 了  A', '改 了 A', '   ', '补了 B'],
    })
    expect(message).toContain('- 改 了 A')
    expect(message.match(/- 改 了 A/g)).toHaveLength(1)
    expect(message).toContain('- 补了 B')
    expect(message).not.toContain('-  -')
  })
})

describe('COMMIT-MSG-02 resolveTaskCommitMessage', () => {
  it('读到 done 就拼进正文，todos 不进提交信息', async () => {
    const message = await resolveTaskCommitMessage({
      projectId: 'p',
      taskId: 't-1',
      title: '修复登录超时',
      progress: fakeProgress(['补了超时重试']),
    })
    expect(message).toContain('- 补了超时重试')
    expect(message).toContain('任务：t-1')
  })

  it('progress 缺省或读失败只丢 done 列表，标题照常写', async () => {
    const noStore = await resolveTaskCommitMessage({
      projectId: 'p',
      taskId: 't-1',
      title: '修复登录超时',
    })
    expect(noStore.split('\n')[0]).toBe('修复登录超时')
    expect(noStore).toContain('任务：t-1')

    const broken: ProgressStore = {
      read: vi.fn(async () => {
        throw new Error('disk gone')
      }),
      write: async () => undefined,
      remove: async () => undefined,
    }
    const fromBroken = await resolveTaskCommitMessage({
      projectId: 'p',
      taskId: 't-1',
      title: '修复登录超时',
      progress: broken,
    })
    expect(fromBroken.split('\n')[0]).toBe('修复登录超时')
  })
})

describe('COMMIT-MSG-03 提议合并的落盘提交', () => {
  function msg(): InboundMessage {
    return {
      kind: 'message',
      projectId: PROJECT,
      isDefaultRoute: false,
      text: '开始',
      attachments: [],
      userId: 'u1',
      at: 0,
      chatId: 'oc_1',
      messageId: 'om_1',
      chatMode: 'group',
      mentionedBot: true,
      deliveryMode: 'normal',
      taskId: TASK,
    }
  }

  it('工人分支提交用标题 + done，不再只写任务 ID', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', action: '提议合并', to_agent: null })],
    })
    const originalSnapshot = h.deps.loadSnapshot
    h.deps.loadSnapshot = async (projectId, taskId) => ({
      ...(await originalSnapshot(projectId, taskId)),
      taskTitle: '合并提交可读性',
      taskBody: '让 git 历史看得出干了什么',
    })
    h.deps.progress = {
      read: async () => ({ done: ['接了标题系统'], todos: [] }),
      write: async () => undefined,
      remove: async () => undefined,
    }

    await continueTask(h.deps, msg(), TASK, '开始')

    expect(h.git.commitWorktree).toHaveBeenCalledWith(
      PROJECT,
      TASK,
      expect.stringContaining('- 接了标题系统'),
    )
    const message = h.git.commitWorktree.mock.calls[0]?.[2] as string
    expect(message.split('\n')[0]).toBe('合并提交可读性')
    expect(message).toContain(`任务：${TASK}`)
  })
})
