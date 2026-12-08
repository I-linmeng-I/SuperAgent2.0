/**
 * Copilot 执行层公开入口。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只做「把 client / session 拼成一个 HarnessClient」。
 * 不创建会话、不发消息、不解析事件、不感知角色 —— 那些在各自文件。
 */

import type {
  HarnessClient,
  HarnessClientOptions,
  InferenceSpec,
  SessionHandle,
  SessionSpec,
} from '../types.js'
import { createClient, type CopilotClientHandle } from './client.js'
import { createSession, resumeSession } from './session.js'

/**
 * 构造执行层客户端。
 *
 * 客户端不在构造时启动；首次 `createSession` 会自动启动。
 * 需要显式启动时用 `createClient` 直接拿 `CopilotClientHandle`。
 */
export function createHarnessClient(options: HarnessClientOptions): HarnessClient {
  const client: CopilotClientHandle = createClient(options)

  return {
    createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle> {
      return createSession(client, spec, inference)
    },

    resumeSession(
      sessionId: string,
      spec: SessionSpec,
      inference: InferenceSpec,
    ): Promise<SessionHandle> {
      return resumeSession(client, sessionId, spec, inference)
    },

    deleteSession(sessionId: string): Promise<void> {
      return client.deleteSession(sessionId)
    },

    listMcpServers(options?: { workingDirectory?: string }) {
      return client.listMcpServers(options)
    },

    listSubscriptionModels() {
      return client.listSubscriptionModels()
    },

    stop(): Promise<Error[]> {
      return client.stop()
    },
  }
}

export { createClient, type CopilotClientHandle } from './client.js'
export { createSession, resumeSession } from './session.js'
export { buildSessionOptions, validateInference, validateSessionName } from './options.js'
export { validateHomePath } from './home.js'
export { toHarnessError } from './errors.js'
