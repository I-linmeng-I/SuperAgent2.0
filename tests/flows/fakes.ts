/**
 * 编排层测试共用 fake（docs/orchestration.md §13.S0）。
 *
 * 只放纯 fake，不 mock 联网结果。真实环境探针见 `tests/live/`。
 */

import { HarnessError } from '../../src/domain/errors.js'
import type {
  HarnessClient,
  HarnessEvent,
  HarnessEventHandler,
  InferenceSpec,
  RewindMode,
  RewindPoints,
  RewindPreview,
  RewindResult,
  SessionHandle,
  SessionSpec,
  TruncateResult,
  TurnOptions,
  TurnResult,
} from '../../src/harness/types.js'
import type { SessionIdRegistry } from '../../src/harness/router.js'
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRuntimePort,
} from '../../src/agents/runtime.js'

/** 单 provider 单模型的 BYOK 推理配置（离线用例只校验形状） */
export const fakeInference: InferenceSpec = {
  providers: [
    { name: 'p', type: 'openai', baseUrl: 'https://example.invalid/v1', apiKey: 'k-test' },
  ],
  models: [{ id: 'm', provider: 'p' }],
  defaultProvider: 'p',
}

export interface FakeHandleOptions {
  /** 共享事件日志：用于断言「先落盘再发 prompt」这类顺序 */
  log?: string[]
  text?: string
  points?: RewindPoints
  rewindResult?: RewindResult
  onSend?: () => void
}

export class FakeHandle implements SessionHandle {
  readonly sessionId: string
  readonly sent: string[] = []
  aborted = 0
  disconnected = 0
  private readonly handlers = new Set<HarnessEventHandler>()
  private readonly opts: FakeHandleOptions

  constructor(sessionId: string, opts: FakeHandleOptions = {}) {
    this.sessionId = sessionId
    this.opts = opts
  }

  async send(prompt: string, _options?: TurnOptions): Promise<TurnResult> {
    this.opts.log?.push(`send:${this.sessionId}`)
    this.opts.onSend?.()
    this.sent.push(prompt)
    this.emit({ type: 'tool-call', name: 'read_file' })
    return {
      text: this.opts.text ?? 'done',
      timedOut: false,
      elapsedMs: 1,
      toolCallCount: 1,
    }
  }

  private emit(event: HarnessEvent): void {
    for (const handler of this.handlers) handler(event)
  }

  async abort(): Promise<void> {
    this.aborted += 1
  }

  on(handler: HarnessEventHandler): () => void {
    this.handlers.add(handler)
    return () => {
      this.handlers.delete(handler)
    }
  }

  async listRewindPoints(): Promise<RewindPoints> {
    return this.opts.points ?? { fileChangeTrackingEnabled: true, points: [] }
  }

  async previewRewind(_eventId: string): Promise<RewindPreview> {
    return { available: true, fileCount: 0, files: [] }
  }

  async rewind(_eventId: string, _mode?: RewindMode): Promise<RewindResult> {
    return (
      this.opts.rewindResult ?? { outcome: 'success', restoredFiles: [], skippedFiles: [] }
    )
  }

  async truncate(_eventId: string): Promise<TruncateResult> {
    return { eventsRemoved: 0 }
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1
  }
}

export interface FakeClientHarness {
  client: HarnessClient
  created: SessionSpec[]
  resumed: string[]
  handles: FakeHandle[]
  /** 让指定 sessionId 的 resume 失败（模拟磁盘会话已删） */
  failResume(ids: readonly string[]): void
}

export function makeFakeClient(options: FakeHandleOptions = {}): FakeClientHarness {
  const created: SessionSpec[] = []
  const resumed: string[] = []
  const handles: FakeHandle[] = []
  const broken = new Set<string>()

  const client: HarnessClient = {
    async createSession(spec: SessionSpec, _inference: InferenceSpec): Promise<SessionHandle> {
      created.push(spec)
      const handle = new FakeHandle(spec.sessionId ?? `auto-${created.length}`, options)
      handles.push(handle)
      return handle
    },
    async resumeSession(
      sessionId: string,
      _spec: SessionSpec,
      _inference: InferenceSpec,
    ): Promise<SessionHandle> {
      if (broken.has(sessionId)) {
        throw new HarnessError('invalid-options', `session "${sessionId}" not found on disk`)
      }
      resumed.push(sessionId)
      const handle = new FakeHandle(sessionId, options)
      handles.push(handle)
      return handle
    },
    async deleteSession(_sessionId: string): Promise<void> {
      // no-op
    },
    async stop(): Promise<Error[]> {
      return []
    },
  }

  return {
    client,
    created,
    resumed,
    handles,
    failResume(ids: readonly string[]) {
      for (const id of ids) broken.add(id)
    },
  }
}

/** 记录 save/find 调用的内存版会话登记（顺序断言用） */
export class FakeRegistry implements SessionIdRegistry {
  private readonly byKey = new Map<string, string[]>()
  constructor(private readonly log: string[] = []) {}

  find(projectId: string, sessionKey: string): string | undefined {
    const list = this.byKey.get(`${projectId}::${sessionKey}`)
    return list?.at(-1)
  }

  save(projectId: string, sessionKey: string, sessionId: string): { ordinal: number } {
    const key = `${projectId}::${sessionKey}`
    const list = this.byKey.get(key) ?? []
    list.push(sessionId)
    this.byKey.set(key, list)
    this.log.push(`save:${sessionId}`)
    return { ordinal: list.length }
  }

  history(projectId: string, sessionKey: string): string[] {
    return [...(this.byKey.get(`${projectId}::${sessionKey}`) ?? [])]
  }
}

/** 单次 `run` 的可覆盖返回值（缺省字段用下面的 base 补齐） */
export type FakeRuntimeTurn = Partial<AgentRunResult>

export interface FakeRuntime extends AgentRuntimePort {
  /** 按调用顺序记录入参（断言 prompt / watchdog 用） */
  requests: AgentRunRequest[]
}

/**
 * 按脚本依次返回结果的 runtime fake。
 *
 * 脚本用尽后**重复最后一项**（方便测「一直 nudged」这类恒定行为）。
 */
export function makeFakeRuntime(script: readonly FakeRuntimeTurn[] = []): FakeRuntime {
  const requests: AgentRunRequest[] = []
  const base: AgentRunResult = {
    text: 'done',
    sessionId: 's-1',
    toolCalls: 1,
    elapsedMs: 10,
    timedOut: false,
  }

  return {
    requests,
    async run(req: AgentRunRequest): Promise<AgentRunResult> {
      requests.push(req)
      const index = Math.min(requests.length - 1, Math.max(script.length - 1, 0))
      return { ...base, ...script[index] }
    },
    async abort(): Promise<void> {
      // no-op
    },
    async release(): Promise<void> {
      // no-op
    },
    async listRewindPoints(): Promise<RewindPoints> {
      return { fileChangeTrackingEnabled: false, points: [] }
    },
    async rewind(): Promise<RewindResult> {
      return { outcome: 'success', restoredFiles: [], skippedFiles: [] }
    },
    async restart(): Promise<{ sessionId: string }> {
      return { sessionId: 's-restarted' }
    },
    progress() {
      return undefined
    },
  }
}
