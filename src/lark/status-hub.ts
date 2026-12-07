import type {
  ChannelStatusEvent,
  ChannelStatusEventType,
  ChannelStatusPatch,
  ProjectChannelStatus,
  PermissionCheckResult,
} from '../domain/channel-status.js'
import type { ChannelStatusHubPort } from '../domain/ports.js'

export class StatusHub implements ChannelStatusHubPort {
  private readonly statuses = new Map<string, ProjectChannelStatus>()
  private readonly listeners = new Set<(event: ChannelStatusEvent) => void>()

  getStatus(projectId: string): ProjectChannelStatus | undefined {
    return this.statuses.get(projectId)
  }

  getAllStatuses(): ProjectChannelStatus[] {
    return Array.from(this.statuses.values())
  }

  onStatusChange(listener: (event: ChannelStatusEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  updateStatus(projectId: string, patch: ChannelStatusPatch): void {
    const current = this.statuses.get(projectId)
    const statusChanged = patch.status !== undefined && patch.status !== current?.status
    const outboxChanged =
      patch.pendingOutboxCount !== undefined &&
      patch.pendingOutboxCount !== current?.pendingOutboxCount
    const permissionAlert = Boolean(patch.permissions && patch.permissions.ok === false)
    // null 表示显式清除；undefined 表示不动
    const nextLastError =
      patch.lastError === undefined ? current?.lastError : patch.lastError === null ? undefined : patch.lastError
    const errorChanged =
      patch.lastError !== undefined &&
      (nextLastError === undefined
        ? current?.lastError !== undefined
        : nextLastError.message !== current?.lastError?.message ||
          nextLastError.at !== current?.lastError?.at)
    const connectionDetailsChanged =
      patch.wsState !== undefined && patch.wsState !== current?.wsState

    const now = Date.now()
    const next: ProjectChannelStatus = {
      projectId,
      appId: patch.appId ?? current?.appId ?? '',
      botName: patch.botName !== undefined ? patch.botName : current?.botName,
      status: patch.status ?? current?.status ?? 'disconnected',
      wsState: patch.wsState !== undefined ? patch.wsState : current?.wsState,
      pendingOutboxCount: patch.pendingOutboxCount ?? current?.pendingOutboxCount ?? 0,
      reconnectAttempts: patch.reconnectAttempts ?? current?.reconnectAttempts ?? 0,
      lastConnectedAt: patch.lastConnectedAt ?? current?.lastConnectedAt,
      lastInboundAt: patch.lastInboundAt ?? current?.lastInboundAt,
      nextReconnectAt:
        patch.nextReconnectAt !== undefined ? patch.nextReconnectAt : current?.nextReconnectAt,
      lastError: nextLastError,
      permissions: patch.permissions !== undefined ? patch.permissions : current?.permissions,
      updatedAt: now,
    }

    this.statuses.set(projectId, next)

    if (
      !current ||
      statusChanged ||
      outboxChanged ||
      permissionAlert ||
      errorChanged ||
      connectionDetailsChanged
    ) {
      let eventType: ChannelStatusEventType = 'status_changed'
      if (outboxChanged && !statusChanged) {
        eventType = 'outbox_changed'
      }
      if (permissionAlert) {
        eventType = 'permission_alert'
      }
      if (statusChanged) {
        eventType = 'status_changed'
      }

      const event: ChannelStatusEvent = {
        type: eventType,
        projectId,
        previousStatus: current?.status,
        snapshot: next,
        timestamp: now,
      }

      for (const listener of this.listeners) {
        try {
          listener(event)
        } catch (err) {
          console.error(`[StatusHub] Error in listener for project ${projectId}:`, err)
        }
      }
    }
  }
}
