/**
 * 面板项目卡片：权限不足时把「缺失权限 / 缺失事件 / 缺失卡片回调」分区展示（happy-dom）。
 *
 * 回归背景：此前三者混在同一个「缺失权限（N 项）」清单里，只在行尾标「（必检）/（事件）/（回调）」，
 * 用户分不清哪些是缺的权限、哪些是缺的事件。现在必须用独立分区和醒目标题隔开。
 */

// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { PANEL_JS } from '../../src/panel/assets.js'

interface FakeEs {
  listeners: Map<string, (evt: { data: string }) => void>
  close(): void
}

function installPanel(snapshot: unknown): void {
  const instances: FakeEs[] = []
  class FakeEventSource implements FakeEs {
    listeners = new Map<string, (evt: { data: string }) => void>()
    constructor(_url: string) {
      instances.push(this)
    }
    addEventListener(type: string, fn: (evt: { data: string }) => void): void {
      this.listeners.set(type, fn)
    }
    close(): void {}
  }
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ availableProviders: [], availableModels: [] }),
    })),
  )
  document.body.innerHTML =
    '<span id="link-dot"></span><span id="link-text"></span><span id="generated"></span><main id="projects"></main>'
  new Function(PANEL_JS)()
  const es = instances[instances.length - 1]
  if (!es) throw new Error('面板没有建立状态推送连接')
  const onSnapshot = es.listeners.get('snapshot')
  if (!onSnapshot) throw new Error('面板没有监听 snapshot 事件')
  onSnapshot({ data: JSON.stringify(snapshot) })
}

function snapshotWithPermissions(permissions: Record<string, unknown>): unknown {
  return {
    generatedAt: 1700000000000,
    capabilities: {
      reconnect: false,
      editProjects: false,
      createProject: false,
      manageTasks: false,
      restart: false,
      openPath: false,
      switchHarness: false,
    },
    projects: [
      {
        id: 'p1',
        name: '项目一',
        repoPath: 'D:/repo',
        baseBranch: 'main',
        channel: {
          projectId: 'p1',
          appId: 'cli_x',
          status: 'connected',
          health: 'ok',
          pendingOutboxCount: 0,
          reconnectAttempts: 0,
          updatedAt: 1700000000000,
          permissions,
        },
      },
    ],
  }
}

const BASE_PERMISSIONS = {
  projectId: 'p1',
  appId: 'cli_x',
  ok: false,
  checkedAt: 1700000000000,
  grantedScopes: [],
  missingOptional: [],
  scopes: [],
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('面板项目卡片：缺失权限与缺失事件分区展示', () => {
  it('权限、事件、卡片回调各有独立分区与醒目标题，不再混在一个清单里', () => {
    installPanel(
      snapshotWithPermissions({
        ...BASE_PERMISSIONS,
        missingRequired: [{ scope: 'im:message.send_as_bot', description: '以应用身份发消息', required: true }],
        missingEvents: [{ event: 'im.message.recalled_v1', description: '消息撤回（用户撤回首条消息 = 回滚本任务）', required: true }],
        missingCallbacks: [{ event: 'card.action.trigger', description: '卡片回传交互（批准/打回、重试等按钮点击）', required: true }],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    )

    expect(document.querySelector('.scopes-summary')?.textContent).toBe(
      '权限预检未通过：缺 1 项权限、1 项事件、1 项卡片回调',
    )
    const groups = Array.from(document.querySelectorAll('.scopes-group'))
    expect(groups).toHaveLength(3)
    expect(groups.map((g) => g.querySelector('.scopes-title')?.textContent)).toEqual([
      '缺失权限（1 项）',
      '缺失事件（1 项）',
      '缺失卡片回调（1 项）',
    ])

    const scopes = document.querySelector('.scopes-group.scopes')?.textContent ?? ''
    const events = document.querySelector('.scopes-group.events')?.textContent ?? ''
    const callbacks = document.querySelector('.scopes-group.callbacks')?.textContent ?? ''
    expect(scopes).toContain('im:message.send_as_bot')
    expect(scopes).toContain('以应用身份发消息')
    expect(scopes).not.toContain('im.message.recalled_v1')
    expect(events).toContain('im.message.recalled_v1')
    expect(events).toContain('消息撤回')
    expect(events).not.toContain('im:message.send_as_bot')
    expect(callbacks).toContain('card.action.trigger')
    expect(callbacks).toContain('卡片回传交互')

    const text = document.body.textContent ?? ''
    expect(text).not.toContain('缺失权限（3 项）')
    expect(text).not.toContain('（必检）')
    expect(text).not.toContain('（事件）')
    expect(text).not.toContain('（回调）')
  })

  it('只缺事件时只出「缺失事件」分区，汇总计数也照实写', () => {
    installPanel(
      snapshotWithPermissions({
        ...BASE_PERMISSIONS,
        missingRequired: [],
        missingEvents: [
          { event: 'im.message.receive_v1', description: '接收消息（机器人对话的基础）', required: true },
          { event: 'im.chat.member.bot.added_v1', description: '机器人进群（首次绑定项目群依赖它）', required: true },
        ],
        missingCallbacks: [],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    )

    expect(document.querySelector('.scopes-summary')?.textContent).toBe('权限预检未通过：缺 2 项事件')
    expect(document.querySelectorAll('.scopes-group')).toHaveLength(1)
    expect(document.querySelector('.scopes-group.events .scopes-title')?.textContent).toBe('缺失事件（2 项）')
    expect(document.querySelector('.scopes-group.scopes')).toBeNull()
  })

  it('都齐全时仍然只显示通过，不铺分区', () => {
    installPanel(
      snapshotWithPermissions({
        ...BASE_PERMISSIONS,
        ok: true,
        grantedScopes: ['im:message'],
        missingRequired: [],
        missingEvents: [],
        missingCallbacks: [],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    )

    expect(document.body.textContent).toContain('权限预检通过（1 项已开通）')
    expect(document.querySelector('.scopes-box')).toBeNull()
  })
})
