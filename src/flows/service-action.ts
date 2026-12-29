/**
 * 「启动服务」卡片的回调处理。
 *
 * 用户点一次 = 关掉确认属于本任务的旧监听者（如果有）→ 按卡片里声明的命令在任务
 * worktree 里重新起一个 detached 进程 → 等端口可连后回一句结果。这样工人
 * 起了服务被验收杀掉、或者进程自己挂了，用户都不用进目录、开终端、猜命令。
 *
 * 边界：
 * - **只认任务发起人**（与合并卡同一口径）：卡片在话题里，旁人点也不生效；
 * - 命令来自卡片载荷（建卡时已机械校验来自 worktree 的 `service.json`），
 *   不经 shell；点击时再校验一遍，不假设回调一定是自己发的；
 * - 任务已结单 / worktree 已清理时如实回一句「没法再启动」，不报系统故障；
 * - 回执走旁路播报（不查账不记账）：重复点击就是重启，本来就是幂等的。
 */

import type { ServiceStartPayload } from '../domain/service.js'
import { parseServicePayload } from '../domain/service.js'
import type { Notifier } from './notify.js'
import type { MemoryPort } from './ports.js'
import { createServiceRunner, type ServiceRunnerPort } from './service-run.js'

export type ServiceCardOutcome =
  /** 已发起启动，且（有端口时）确认端口已可连 */
  | 'started'
  /** 命令发出去了但端口没起来，或根本没起来 */
  | 'start-failed'
  /** 任务已结单 / worktree 已清理 */
  | 'closed'
  /** 不是任务发起人点的 */
  | 'denied'
  /** 载荷不合法 / 卡片过期，什么都没做 */
  | 'ignored'

export interface ServiceActionDeps {
  memory: Pick<MemoryPort, 'readCharter'>
  worktreePathFor: (projectId: string, taskId: string) => string
  notify: Pick<Notifier, 'sendNotice'>
  /** 进程侧能力；缺省用真实现（测试注入 fake） */
  runner?: ServiceRunnerPort
  /** 起进程后等端口可连的最长时间（毫秒），缺省 10 s */
  waitMs?: number
}

const DEFAULT_WAIT_MS = 10_000

let defaultRunner: ServiceRunnerPort | undefined

function runnerOf(deps: ServiceActionDeps): ServiceRunnerPort {
  if (deps.runner) return deps.runner
  defaultRunner ??= createServiceRunner()
  return defaultRunner
}

function addressOf(payload: ServiceStartPayload, port: number | undefined): string | undefined {
  if (payload.url) return payload.url
  return port === undefined ? undefined : `http://127.0.0.1:${port}`
}

export async function handleServiceCardAction(
  deps: ServiceActionDeps,
  input: { projectId: string; value: unknown; operatorId?: string },
): Promise<ServiceCardOutcome> {
  const parsed = parseServicePayload(input.value)
  if (!parsed.ok) return 'ignored'
  const payload = parsed.payload
  if (payload.projectId !== input.projectId) return 'ignored'
  const { taskId } = payload

  const tell = (text: string): Promise<void> =>
    deps.notify.sendNotice({ projectId: input.projectId, taskId, text })

  const charter = await deps.memory.readCharter(input.projectId, taskId)
  if (!charter) {
    await tell('这个任务已经删除、工作目录也清理掉了，没法再在这个话题内回复了。请在群里重新发一句来开新任务。')
    return 'closed'
  }

  const initiator = charter.initiator_user_id
  if (initiator && input.operatorId && initiator !== input.operatorId) {
    await tell('这个「启动服务」按钮只对任务发起人生效。')
    return 'denied'
  }

  // 端口只在建卡时写进载荷；章程里的 `web_port` 是唯一真源，对不上说明卡片过期
  const port = charter.web_port
  if (port === undefined || payload.port !== port) {
    await tell(port === undefined
      ? '任务当前没有可用端口，这张卡片已经过期。'
      : `任务当前分配的端口是 ${port}，这张卡片已经过期，请用最新那张。`)
    return 'ignored'
  }

  const worktreePath = deps.worktreePathFor(input.projectId, taskId)
  const runner = runnerOf(deps)
  if (!runner.worktreeExists(worktreePath)) {
    await tell('任务的工作目录已经不在了（任务已删除或目录被手动清理），没法再启动服务。')
    return 'closed'
  }

  const address = addressOf(payload, port)
  const where = address ? `${address}\n` : ''

  try {
    if (await runner.isListening(port)) await runner.killOwner(port, worktreePath)
  } catch (error) {
    await tell(`未重启服务：${error instanceof Error ? error.message : String(error)}`)
    return 'start-failed'
  }

  const started = await runner.start({
    command: payload.command,
    args: payload.args,
    cwd: worktreePath,
    port,
  })
  if (!started.started) {
    await tell(`服务没能启动：${started.detail ?? '命令执行失败'}。可以稍后重试，或把这句话发给我看看怎么改。`)
    return 'start-failed'
  }

  const ready = await runner.waitListening(port, deps.waitMs ?? DEFAULT_WAIT_MS).catch(() => false)
  if (!ready) {
    await tell(
      `启动命令已经发出，但端口 ${port} 还没能连上。可能是服务还在编译，稍等几秒再打开${address ? ` ${address}` : ''}；如果一直打不开，说明启动时报错了，把这句话发给我我来排查。`,
    )
    return 'start-failed'
  }

  await tell(
    `服务已启动${address ? `：${where}` : '。'}\n再点一次这个按钮可以随时重开（会自动关掉旧进程）。`,
  )
  return 'started'
}
