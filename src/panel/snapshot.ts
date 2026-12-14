/**
 * 快照装配（纯函数，零 IO）。
 *
 * 只做投影与派生：把通道快照 + 项目身份拼成前端可直接渲染的结构。
 */

import type { ChannelHealth, ChannelStateSnapshot } from '../domain/channel-status.js'
import type {
  PanelChannelView,
  PanelDataSource,
  PanelProjectInfo,
  PanelSnapshot,
  PanelSummary,
} from './types.js'

export function deriveHealth(status: string): ChannelHealth {
  if (status === 'connected') return 'ok'
  if (status === 'error' || status === 'disconnected') return 'down'
  return 'degraded'
}

export function toChannelView(snapshot: ChannelStateSnapshot, now: number): PanelChannelView {
  const view: PanelChannelView = { ...snapshot }
  if (snapshot.lastInboundAt !== undefined) {
    view.inboundAgeMs = Math.max(0, now - snapshot.lastInboundAt)
  }
  if (snapshot.lastConnectedAt !== undefined) {
    view.connectedAgeMs = Math.max(0, now - snapshot.lastConnectedAt)
  }
  return view
}

export function summarize(projects: readonly PanelProjectInfo[], channels: readonly ChannelStateSnapshot[]): PanelSummary {
  let ok = 0
  let degraded = 0
  let down = 0
  let pendingOutbox = 0
  let permissionAlerts = 0

  for (const channel of channels) {
    const health = channel.health ?? deriveHealth(channel.status)
    if (health === 'ok') ok += 1
    else if (health === 'down') down += 1
    else degraded += 1

    pendingOutbox += channel.pendingOutboxCount
    if (channel.permissions && channel.permissions.ok === false) permissionAlerts += 1
  }

  return {
    projects: projects.length,
    ok,
    degraded,
    down,
    pendingOutbox,
    permissionAlerts,
  }
}

/**
 * 组装首屏快照。
 *
 * 未上报状态的项目保留在列表中（`channel` 缺省），前端按「未上报」渲染，
 * 而不是让项目从面板上静默消失。
 */
export function buildSnapshot(source: PanelDataSource, now: number = Date.now()): PanelSnapshot {
  const projects = source.listProjects()
  const channels = source.getChannelStates()
  const byProject = new Map<string, ChannelStateSnapshot>()
  for (const channel of channels) {
    byProject.set(channel.projectId, channel)
  }

  const rows = projects.map((project) => {
    const channel = byProject.get(project.id)
    const row: PanelProjectInfo & { channel?: PanelChannelView } = { ...project }
    if (channel) row.channel = toChannelView(channel, now)
    byProject.delete(project.id)
    return row
  })

  // 有状态但不在项目清单里的通道不静默丢弃：单独补一行，避免「连着什么但看不见」。 
  for (const orphan of byProject.values()) {
    rows.push({
      id: orphan.projectId,
      name: orphan.projectId,
      repoPath: '',
      baseBranch: '',
      channel: toChannelView(orphan, now),
    })
  }

  return {
    generatedAt: now,
    projects: rows,
    summary: summarize(projects, channels),
    capabilities: {
      reconnect: typeof source.reconnect === 'function',
      editProjects:
        typeof source.readProject === 'function' &&
        typeof source.saveProject === 'function' &&
        typeof source.deleteProject === 'function',
      createProject:
        typeof source.createProject === 'function' &&
        typeof source.readProjectDefaults === 'function',
      manageTasks:
        typeof source.listActiveTasks === 'function' &&
        typeof source.settleTask === 'function',
      restart: typeof source.restartService === 'function',
      openPath: typeof source.openPath === 'function',
      clearError: typeof source.clearChannelError === 'function',
      switchHarness: typeof source.switchProjectHarness === 'function',
      update: typeof source.update === 'object' && source.update !== null,
    },
  }
}
