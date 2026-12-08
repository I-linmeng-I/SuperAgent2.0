import { describe, it, expect } from 'vitest'
import type { ChannelStateSnapshot } from '../../src/domain/channel-status.js'
import { createPanelDataSource, toPanelProjectInfo } from '../../src/panel/index.js'
import { buildSnapshot, deriveHealth, summarize, toChannelView } from '../../src/panel/snapshot.js'
import type { PanelDataSource, PanelProjectInfo } from '../../src/panel/types.js'

const NOW = 1_700_000_000_000

function channel(patch: Partial<ChannelStateSnapshot> & { projectId: string }): ChannelStateSnapshot {
  return {
    appId: `app-${patch.projectId}`,
    status: 'connected',
    health: 'ok',
    pendingOutboxCount: 0,
    reconnectAttempts: 0,
    updatedAt: NOW,
    ...patch,
  }
}

function sourceOf(
  projects: PanelProjectInfo[],
  states: ChannelStateSnapshot[],
): PanelDataSource {
  return {
    listProjects: () => projects,
    getChannelStates: () => states,
    onChannelStateChange: () => () => {},
  }
}

describe('panel/snapshot', () => {
  it('derives health from status', () => {
    expect(deriveHealth('connected')).toBe('ok')
    expect(deriveHealth('starting')).toBe('degraded')
    expect(deriveHealth('reconnecting')).toBe('degraded')
    expect(deriveHealth('disconnected')).toBe('down')
    expect(deriveHealth('error')).toBe('down')
  })

  it('adds relative ages and clamps negatives', () => {
    const view = toChannelView(
      channel({ projectId: 'p1', lastInboundAt: NOW - 5000, lastConnectedAt: NOW + 9999 }),
      NOW,
    )
    expect(view.inboundAgeMs).toBe(5000)
    expect(view.connectedAgeMs).toBe(0)

    const bare = toChannelView(channel({ projectId: 'p2' }), NOW)
    expect(bare.inboundAgeMs).toBeUndefined()
    expect(bare.connectedAgeMs).toBeUndefined()
  })

  it('summarizes health buckets, outbox and permission alerts', () => {
    const projects: PanelProjectInfo[] = [
      { id: 'a', name: 'A', repoPath: 'r', baseBranch: 'main' },
      { id: 'b', name: 'B', repoPath: 'r', baseBranch: 'main' },
      { id: 'c', name: 'C', repoPath: 'r', baseBranch: 'main' },
    ]
    const states = [
      channel({ projectId: 'a', pendingOutboxCount: 2 }),
      channel({ projectId: 'b', status: 'reconnecting', health: 'degraded', pendingOutboxCount: 1 }),
      channel({
        projectId: 'c',
        status: 'error',
        health: 'down',
        pendingOutboxCount: 4,
        permissions: {
          projectId: 'c',
          appId: 'app-c',
          ok: false,
          checkedAt: NOW,
          grantedScopes: [],
          missingRequired: [{ scope: 'im:message', description: '', required: true }],
          missingOptional: [],
          scopes: [{ scope: 'im:message', description: '', required: true, granted: false }],
        },
      }),
    ]

    expect(summarize(projects, states)).toEqual({
      projects: 3,
      ok: 1,
      degraded: 1,
      down: 1,
      pendingOutbox: 7,
      permissionAlerts: 1,
    })
  })

  it('joins projects with channel state and marks missing ones', () => {
    const projects: PanelProjectInfo[] = [
      { id: 'a', name: 'A', repoPath: '/a', baseBranch: 'main' },
      { id: 'silent', name: 'Silent', repoPath: '/s', baseBranch: 'main' },
    ]
    const snapshot = buildSnapshot(sourceOf(projects, [channel({ projectId: 'a' })]), NOW)

    expect(snapshot.generatedAt).toBe(NOW)
    expect(snapshot.projects).toHaveLength(2)
    const a = snapshot.projects.find((p) => p.id === 'a')
    expect(a?.channel?.health).toBe('ok')
    expect(a?.repoPath).toBe('/a')
    const silent = snapshot.projects.find((p) => p.id === 'silent')
    expect(silent).toBeDefined()
    expect(silent?.channel).toBeUndefined()
  })

  it('权限条目原样进快照：面板一次列全，不用逐项刷新', () => {
    const state = channel({
      projectId: 'a',
      permissions: {
        projectId: 'a',
        appId: 'x',
        ok: false,
        checkedAt: NOW,
        grantedScopes: ['s2'],
        missingRequired: [{ scope: 's1', description: 'd1', required: true }],
        missingOptional: [],
        scopes: [
          { scope: 's1', description: 'd1', required: true, granted: false },
          { scope: 's2', description: 'd2', required: true, granted: true },
        ],
      },
    })
    const snapshot = buildSnapshot(
      sourceOf([{ id: 'a', name: 'A', repoPath: '', baseBranch: '' }], [state]),
      NOW,
    )
    expect(snapshot.projects[0]?.channel?.permissions?.scopes).toHaveLength(2)
  })

  it('appends orphan channels instead of dropping them', () => {
    const snapshot = buildSnapshot(sourceOf([], [channel({ projectId: 'ghost', status: 'disconnected', health: 'down' })]), NOW)
    expect(snapshot.projects).toHaveLength(1)
    expect(snapshot.projects[0]?.id).toBe('ghost')
    expect(snapshot.projects[0]?.name).toBe('ghost')
    expect(snapshot.summary.down).toBe(1)
  })

  it('falls back to status when health is absent', () => {
    const state = channel({ projectId: 'a' })
    delete (state as { health?: string }).health
    const snapshot = buildSnapshot(sourceOf([{ id: 'a', name: 'A', repoPath: '', baseBranch: '' }], [state]), NOW)
    expect(snapshot.summary.ok).toBe(1)
  })

  it('declares restart / openPath only when the source provides them', () => {
    const base = sourceOf([], [])
    expect(buildSnapshot(base, NOW).capabilities.restart).toBe(false)
    expect(buildSnapshot(base, NOW).capabilities.openPath).toBe(false)
    expect(buildSnapshot(base, NOW).capabilities.clearError).toBe(false)
    const withRestart: PanelDataSource = {
      ...base,
      restartService: async () => {},
      openPath: async () => ({ ok: true }),
      clearChannelError: () => {},
    }
    expect(buildSnapshot(withRestart, NOW).capabilities.restart).toBe(true)
    expect(buildSnapshot(withRestart, NOW).capabilities.openPath).toBe(true)
    expect(buildSnapshot(withRestart, NOW).capabilities.clearError).toBe(true)
  })
})

describe('panel/data-source', () => {
  it('projects project config without exposing secrets', () => {
    const info = toPanelProjectInfo({
      id: 'p1',
      name: 'P1',
      repoPath: '/repo',
      appId: 'cli_x',
      appSecret: 'SUPER_SECRET',
      baseBranch: 'main',
      models: {} as never,
    })
    expect(info).toEqual({
      id: 'p1',
      name: 'P1',
      repoPath: '/repo',
      baseBranch: 'main',
      harness: 'copilot',
    })
    expect(JSON.stringify(info)).not.toContain('SUPER_SECRET')
  })

  it('delegates channel access to the source', () => {
    const states = [channel({ projectId: 'p1' })]
    const listeners = new Set<(e: never) => void>()
    let unsubscribed = false

    const ds = createPanelDataSource(
      {
        getChannelStates: () => states,
        onChannelStateChange: (listener) => {
          listeners.add(listener as (e: never) => void)
          return () => {
            unsubscribed = true
          }
        },
      },
      [{ id: 'p1', name: 'P1', repoPath: '/r', baseBranch: 'main' }],
    )

    expect(ds.listProjects()).toHaveLength(1)
    expect(ds.getChannelStates()).toBe(states)
    const off = ds.onChannelStateChange(() => {})
    expect(listeners.size).toBe(1)
    off()
    expect(unsubscribed).toBe(true)
  })

  // A5：Windows 上 SQLite 句柄不关，fs.rm 会因文件被占用失败，
  // 所以面板删项目前必须先调 closeProjectDb 释放 memory.db。
  it('deleteProject 先释放项目句柄再删配置', async () => {
    const order: string[] = []
    const ds = createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'P1', repoPath: '/r', baseBranch: 'main' }],
      {
        dataDir: '/definitely/not/a/real/dir',
        closeProjectDb: (projectId) => {
          order.push(`close:${projectId}`)
        },
      },
    )

    // 项目不存在会抛 not_found，但释放句柄必须发生在删除尝试之前。
    await expect(ds.deleteProject('p1')).rejects.toBeInstanceOf(Error)
    expect(order).toEqual(['close:p1'])
  })

  it('未提供 closeProjectDb 时 deleteProject 不崩', async () => {
    const ds = createPanelDataSource(
      { getChannelStates: () => [], onChannelStateChange: () => () => {} },
      [{ id: 'p1', name: 'P1', repoPath: '/r', baseBranch: 'main' }],
      { dataDir: '/definitely/not/a/real/dir' },
    )
    await expect(ds.deleteProject('p1')).rejects.toBeInstanceOf(Error)
  })
})
