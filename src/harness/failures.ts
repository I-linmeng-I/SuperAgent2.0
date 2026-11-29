/**
 * 执行层失败分类。
 * 设计见 docs/test/harness-boundaries.md §一（BND-01..07）。
 *
 * 边界：只做「失败分类 + 字段承载」，不发卡片、不重试、不记日志。
 * - 卡片渲染 → src/lark/failure-card.ts
 * - 重试幂等 → src/domain/retry.ts
 *
 * 本文件不 import 任何 SDK 类型，可离线单元测试。
 */

import { classifyError } from './copilot/errors.js'
import { HarnessError, type HarnessErrorCode } from './types.js'

/**
 * 失败类别，与 docs/test/harness-boundaries.md §一 的 BND-01..07 一一对应：
 * timeout / aborted / runtime / provider / permission-denied / construction / lifecycle
 */
export type FailureKind =
  | 'timeout'
  | 'aborted'
  | 'runtime'
  | 'provider'
  | 'permission-denied'
  | 'construction'
  | 'lifecycle'

/** 失败上下文。全部可选，卡片按字段存在与否渲染。 */
export interface FailureMeta {
  taskId?: string
  projectId?: string
  sessionId?: string
  /** 触发角色名。 */
  role?: string
  /** 第几次尝试，从 1 开始。 */
  attemptNo?: number
}

/**
 * 失败基类。所有执行层失败都是 `HarnessError` 的子类，额外携带 `kind` 与 `meta`。
 *
 * 继承 `HarnessError` 是为了让既有 `catch (e) { if (e instanceof HarnessError) }`
 * 的调用方继续生效，不必改判断。
 *
 * **`code` 与 `kind` 一一对齐**（`runtime` / `permission-denied` / `construction` /
 * `lifecycle` 各有独立错误码），因此按 `code` 分流与按 `kind` 分流结论一致。
 * 对齐前这四类共用 `unknown` / `invalid-options` / `connection`，上层无法区分
 * 「参数写错」「工具被拒」「生命周期失败」。
 */
export abstract class HarnessFailure extends HarnessError {
  abstract readonly kind: FailureKind
  readonly meta: FailureMeta

  protected constructor(
    code: HarnessErrorCode,
    message: string,
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super(code, message, cause)
    this.name = new.target.name
    this.meta = meta
  }
}

/** BND-01 超时。`elapsedMs` / `timeoutMs` 必填，供卡片展示耗时。 */
export class HarnessTimeoutError extends HarnessFailure {
  readonly kind = 'timeout' as const
  readonly elapsedMs: number
  readonly timeoutMs: number

  constructor(
    message: string,
    detail: { elapsedMs: number; timeoutMs: number },
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('timeout', message, meta, cause)
    this.elapsedMs = detail.elapsedMs
    this.timeoutMs = detail.timeoutMs
  }
}

/** BND-02 主动中止。`abortReason` 透传 SDK 的中止原因。 */
export class HarnessAbortedError extends HarnessFailure {
  readonly kind = 'aborted' as const
  readonly abortReason?: string
  readonly elapsedMs?: number

  constructor(
    message: string,
    detail: { abortReason?: string; elapsedMs?: number } = {},
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('aborted', message, meta, cause)
    this.abortReason = detail.abortReason
    this.elapsedMs = detail.elapsedMs
  }
}

/** BND-03 运行时错误（`session.error`）。透传上游 provider 的细粒度字段。 */
export class HarnessRuntimeError extends HarnessFailure {
  readonly kind = 'runtime' as const
  readonly errorType?: string
  readonly errorCode?: string
  readonly statusCode?: number
  readonly url?: string

  constructor(
    message: string,
    detail: {
      errorType?: string
      errorCode?: string
      statusCode?: number
      url?: string
    } = {},
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('runtime', message, meta, cause)
    this.errorType = detail.errorType
    this.errorCode = detail.errorCode
    this.statusCode = detail.statusCode
    this.url = detail.url
  }
}

/** BND-04 provider 缺失 / 不可达 / 凭据失效。 */
export class HarnessProviderError extends HarnessFailure {
  readonly kind = 'provider' as const
  readonly providerName?: string
  readonly baseUrl?: string
  readonly errorCode?: string

  constructor(
    code: HarnessErrorCode,
    message: string,
    detail: { providerName?: string; baseUrl?: string; errorCode?: string } = {},
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super(code, message, meta, cause)
    this.providerName = detail.providerName
    this.baseUrl = detail.baseUrl
    this.errorCode = detail.errorCode
  }
}

/** BND-05 越权工具请求被拒。 */
export class HarnessPermissionDeniedError extends HarnessFailure {
  readonly kind = 'permission-denied' as const
  readonly toolName?: string
  readonly decisionKind?: string
  readonly feedback?: string

  constructor(
    message: string,
    detail: { toolName?: string; decisionKind?: string; feedback?: string } = {},
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('permission-denied', message, meta, cause)
    this.toolName = detail.toolName
    this.decisionKind = detail.decisionKind
    this.feedback = detail.feedback
  }
}

/** BND-06 构造期失败（`createSession` / `resumeSession` 抛错）。 */
export class HarnessConstructionError extends HarnessFailure {
  readonly kind = 'construction' as const
  /** 失败阶段标识，如 `createSession` / `resumeSession`。 */
  readonly stage: string

  constructor(
    stage: string,
    message: string,
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('construction', message, meta, cause)
    this.stage = stage
  }
}

/** BND-07 进程级失败（`start()` 失败 / `stop()` 返回非空错误数组）。 */
export class HarnessLifecycleError extends HarnessFailure {
  readonly kind = 'lifecycle' as const
  readonly cleanupErrors: readonly Error[]

  constructor(
    message: string,
    cleanupErrors: readonly Error[] = [],
    meta: FailureMeta = {},
    cause?: unknown,
  ) {
    super('lifecycle', message, meta, cause)
    this.cleanupErrors = cleanupErrors
  }
}

/**
 * 分类提示：仅靠错误本身无法区分阶段时由调用方补充。
 *
 * 典型场景：`invalid-options` 既可能是构造期失败也可能是工具名非法，
 * 靠 `stage` 区分；`unknown` 既可能是运行时错误也可能是别的。
 */
export interface FailureHint {
  /** 失败发生在哪个阶段。优先级最高。 */
  stage?: 'construction' | 'turn' | 'lifecycle'
  /** 构造期失败的阶段标识，默认取 `stage`。 */
  stageName?: string
  providerName?: string
  baseUrl?: string
  toolName?: string
  decisionKind?: string
  feedback?: string
  errorType?: string
  errorCode?: string
  statusCode?: number
  url?: string
  elapsedMs?: number
  timeoutMs?: number
  cleanupErrors?: readonly Error[]
}

/** 从任意错误里取消息。与 `src/harness/copilot/errors.ts` 的 `messageOf` 同义。 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error === null) return 'null'
  if (error === undefined) return 'undefined'
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * 把任意错误归入 7 个领域失败类之一。
 *
 * 判定顺序（严格，先命中先返回）：
 * 1. 已是 `HarnessFailure` → 原样返回
 * 2. `hint.stage === 'construction'` → `HarnessConstructionError`
 * 3. `hint.stage === 'lifecycle'` → `HarnessLifecycleError`
 * 4. `code === 'timeout'` → `HarnessTimeoutError`
 * 5. `code === 'aborted'` → `HarnessAbortedError`
 * 6. `code` 属于 `auth` / `connection` / `model-not-found` → `HarnessProviderError`。
 *    自身分类为 `unknown` 时，用 `hint.errorType` / `hint.errorCode` / `hint.statusCode`
 *    重新分类一次（上游状态码只在 `session.error` 事件里，`send()` 抛出的错误没有）。
 *    `hint.statusCode` 只有 4xx 参与重判；5xx 视为「上游暂时不可用」不改变归属。
 * 7. `hint.toolName` 存在 → `HarnessPermissionDeniedError`
 * 8. 其余 → `HarnessRuntimeError`
 */
export function toFailure(
  error: unknown,
  meta: FailureMeta = {},
  hint: FailureHint = {},
): HarnessFailure {
  if (error instanceof HarnessFailure) return error

  const ownCode: HarnessErrorCode = error instanceof HarnessError ? error.code : 'unknown'
  const message = messageOf(error)
  const cause = error
  // 自身字段分不出类时，用 hint 携带的上游线索再判一次（缺陷 B 的落点）。
  // 5xx 不参与：它只说明「上游暂时不可用」，不足断定是 provider 侧的语义失败，
  // 仍应落到 runtime 并保留 errorType / statusCode 供排查。
  const code: HarnessErrorCode =
    ownCode === 'unknown'
      ? classifyError(error, {
          errorType: hint.errorType,
          errorCode: hint.errorCode,
          statusCode:
            hint.statusCode !== undefined && hint.statusCode < 500 ? hint.statusCode : undefined,
        })
      : ownCode

  if (hint.stage === 'construction') {
    return new HarnessConstructionError(
      hint.stageName ?? 'construction',
      message,
      meta,
      cause,
    )
  }

  if (hint.stage === 'lifecycle') {
    return new HarnessLifecycleError(message, hint.cleanupErrors ?? [], meta, cause)
  }

  if (code === 'timeout') {
    return new HarnessTimeoutError(
      message,
      { elapsedMs: hint.elapsedMs ?? 0, timeoutMs: hint.timeoutMs ?? 0 },
      meta,
      cause,
    )
  }

  if (code === 'aborted') {
    return new HarnessAbortedError(
      message,
      { abortReason: hint.errorCode, elapsedMs: hint.elapsedMs },
      meta,
      cause,
    )
  }

  if (code === 'auth' || code === 'connection' || code === 'model-not-found') {
    return new HarnessProviderError(
      code,
      message,
      {
        providerName: hint.providerName,
        baseUrl: hint.baseUrl,
        errorCode: hint.errorCode,
      },
      meta,
      cause,
    )
  }

  if (hint.toolName !== undefined) {
    return new HarnessPermissionDeniedError(
      message,
      {
        toolName: hint.toolName,
        decisionKind: hint.decisionKind,
        feedback: hint.feedback,
      },
      meta,
      cause,
    )
  }

  return new HarnessRuntimeError(
    message,
    {
      errorType: hint.errorType,
      errorCode: hint.errorCode,
      statusCode: hint.statusCode,
      url: hint.url,
    },
    meta,
    cause,
  )
}

/** 失败类别 → 中文名。卡片标题用。 */
export const FAILURE_KIND_LABELS: Readonly<Record<FailureKind, string>> = {
  timeout: '执行超时',
  aborted: '执行被中止',
  runtime: '运行时错误',
  provider: '模型服务不可用',
  'permission-denied': '工具请求被拒',
  construction: '会话创建失败',
  lifecycle: '运行时生命周期失败',
}
