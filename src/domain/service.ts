/**
 * `service.json` 的纯类型与机械上限（零 IO）—— 「一键启动本地服务」卡片。
 *
 * 动机（2026-12-08 用户提出）：工人这一棒起了网页 / API 之类的端口服务，验收时
 * 会被门禁或 planner 杀掉；用户想自己再看一眼，得先找到 worktree、开终端、猜命令。
 * 于是让工人在 worktree 里**声明本棒的可运行服务**，代码机械校验后由编排层在播报卡
 * 之后附一张「启动服务」卡片，点一下就能关掉旧进程、按声明的命令重新起。
 *
 * 边界与 `gates.json` / `artifacts.json` 一致：
 * - 工人**只声明**（`service.json`），不自己发消息；
 * - 代码只做**机械**校验；声明不合法就不发这张卡，任务照常推进，绝不因此重开；
 * - **只服务端口类产出**：没有分配端口（`web_port`）的任务不发卡 —— 没有端口就
 *   既没法确认起没起来，结单时也没法回收进程。
 *
 * 卡片回调载荷也在这里校验：按钮回调来自飞书，等于一条外部输入，字段必须逐个
 * 验类型（与 `domain/retry.ts` 同一套口径）。
 */

/** 工人声明服务的文件名（worktree 根）；`git_diff` 判定时恒排除它 */
export const SERVICE_FILE_NAME = 'service.json'

/** 机械上限（防工人乱写）。越界只丢声明，不影响任务流程。 */
export const SERVICE_FILE_LIMITS = {
  /** 单个命令最多几个参数 */
  maxArgs: 20,
  /** 单个参数 / 命令的字符上限 */
  maxArgChars: 500,
  /** 展示地址的字符上限 */
  maxUrlChars: 300,
  /** 服务名的字符上限（卡片标题一行放得下） */
  maxLabelChars: 60,
  /** 「打开后要做什么」说明的字符上限 */
  maxNextStepsChars: 300,
  /** 记问题的条数上限 */
  maxProblems: 12,
} as const

/** 本棒声明的可运行服务（端口由章程 `web_port` 提供，不写进文件） */
export interface ServiceSpec {
  /** 卡片上的服务名（缺省「本地服务」） */
  label: string
  /** 可执行程序（与 `gates.json` 的 `cmd` 同一口径：不带参数、不含 shell 元字符） */
  command: string
  /** 参数逐项给出，不经 shell 解释 */
  args: string[]
  /** 给用户打开的相对完整地址（缺省由端口拼 `http://127.0.0.1:<port>`） */
  url?: string
  /**
   * 工人写给用户的「打开页面后要做什么」（卡片正文展示）。
   *
   * 卡片不展示启动命令 —— 懂的人不需要看，不懂的人看了也没用；用户真正需要的是
   * 「点开之后先点哪、看哪里才能判断这次做得对不对」。
   */
  nextSteps?: string
}

/** 文件解析结果；`present` = 文件存在（用于每棒读完就清空） */
export interface ServiceFileResult {
  present: boolean
  service?: ServiceSpec
  /** 被丢弃 / 修正条目的原因（人读，进 `handoff_logs`） */
  problems: string[]
}

/** 卡片回调载荷（按钮点击时由飞书带回） */
export interface ServiceStartPayload {
  action: 'start-service'
  projectId: string
  taskId: string
  command: string
  args: string[]
  /** 建卡时章程里的 `web_port`；点击时用来确认卡片没过期 */
  port?: number
  /** 展示 / 回执用的地址 */
  url?: string
  label?: string
}

export type ServicePayloadResult =
  | { ok: true; payload: ServiceStartPayload }
  | { ok: false; reason: string }

/** 与 `gates.json` 的命令同一口径：出现这些字符说明它被当成了 shell 片段 */
const SHELL_METACHARS = /[\s&|;<>^"'`$(){}[\]*?!~]/
/** 只认 http(s)，挡住 `file://` / `javascript:` 之类 */
const HTTP_URL = /^https?:\/\/\S+$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 命令必须可执行且不能是 shell 片段（参数另放 `args`） */
export function isSafeCommand(value: string): boolean {  const trimmed = value.trim()
  if (!trimmed || trimmed.length > SERVICE_FILE_LIMITS.maxArgChars) return false
  return !SHELL_METACHARS.test(trimmed)
}

export function isHttpUrl(value: string): boolean {
  return value.length <= SERVICE_FILE_LIMITS.maxUrlChars && HTTP_URL.test(value)
}

/**
 * 卡片动作是否**允许同一个人反复点同一张卡**。
 *
 * 普通卡片（合并审批 / 失败重试）按「同一个人 + 同一张卡 + 同一载荷」去重，防止连点；
 * 但「启动服务」点击 = 重开（先杀旧进程再起），本来就是幂等的，而且用户就是想随时
 * 重开 —— 所以这类动作必须绕过入站去重，否则第一次点完卡片就永久失效。
 */
export function isRepeatableCardAction(value: unknown): boolean {
  return isRecord(value) && value['action'] === 'start-service'
}

/** 把字符串 / 字符串数组统一成数组（与 `gates-file.ts` 的 `asStringArray` 同口径） */
export function asStringArray(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

/**
 * 解析 `service.json` 正文（纯函数，不碰磁盘）。
 *
 * 形态宽松：`{ "service": {...} }` 或裸对象都收；`{"service": null}` 表示
 * 「本棒没有可运行服务」，与空文件同义，不记问题。
 */
export function parseServiceContent(raw: string | undefined): ServiceFileResult {
  if (raw === undefined || raw.trim() === '') return { present: false, problems: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      present: true,
      problems: ['service.json 不是合法 JSON，按无服务处理'],
    }
  }

  if (!isRecord(parsed)) {
    return { present: true, problems: ['service.json 不是对象，按无服务处理'] }
  }

  const nested = parsed['service']
  const candidate = nested === undefined ? parsed : nested
  if (candidate === null) return { present: true, problems: [] }
  if (!isRecord(candidate)) {
    return { present: true, problems: ['service.json 的 service 不是对象，按无服务处理'] }
  }

  const problems: string[] = []
  const command = nonEmptyString(candidate['command'])
  if (!command) {
    return { present: true, problems: ['service.json 缺 command，按无服务处理'] }
  }
  if (!isSafeCommand(command)) {
    return {
      present: true,
      problems: [`service.json 的 command 含空格或 shell 元字符（"${command}"）；命令与参数必须分开写`],
    }
  }

  const args: string[] = []
  const rawArgs = candidate['args']
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) {
      problems.push('service.json 的 args 不是数组，按空参数处理')
    } else {
      for (let index = 0; index < rawArgs.length; index += 1) {
        if (args.length >= SERVICE_FILE_LIMITS.maxArgs) {
          problems.push(`args 超过 ${SERVICE_FILE_LIMITS.maxArgs} 个，其余已忽略`)
          break
        }
        const value = rawArgs[index]
        if (typeof value !== 'string') {
          problems.push(`args[${index}] 不是字符串`)
          continue
        }
        if (value.includes('\n') || value.includes('\r')) {
          problems.push(`args[${index}] 含换行`)
          continue
        }
        args.push(
          value.length > SERVICE_FILE_LIMITS.maxArgChars
            ? value.slice(0, SERVICE_FILE_LIMITS.maxArgChars)
            : value,
        )
      }
    }
  }

  const labelRaw = nonEmptyString(candidate['label'])
  const label = labelRaw
    ? labelRaw.length > SERVICE_FILE_LIMITS.maxLabelChars
      ? `${labelRaw.slice(0, SERVICE_FILE_LIMITS.maxLabelChars - 1)}…`
      : labelRaw
    : '本地服务'

  let url: string | undefined
  const urlRaw = nonEmptyString(candidate['url'])
  if (urlRaw !== undefined) {
    if (isHttpUrl(urlRaw)) url = urlRaw
    else problems.push(`service.json 的 url 不是 http(s) 地址（"${urlRaw}"），已忽略`)
  }

  // 「打开后要做什么」：工人写给用户的说明，保留换行（卡片里按行渲染），超长截断
  let nextSteps: string | undefined
  const nextRaw = typeof candidate['nextSteps'] === 'string' ? candidate['nextSteps'] : undefined
  if (nextRaw !== undefined) {
    const normalized = nextRaw.replace(/\r\n/g, '\n').trim()
    if (normalized) {
      nextSteps =
        normalized.length > SERVICE_FILE_LIMITS.maxNextStepsChars
          ? `${normalized.slice(0, SERVICE_FILE_LIMITS.maxNextStepsChars - 1)}…`
          : normalized
    }
  }

  return {
    present: true,
    service: {
      label,
      command,
      args,
      ...(url === undefined ? {} : { url }),
      ...(nextSteps === undefined ? {} : { nextSteps }),
    },
    problems,
  }
}

/**
 * 解析「启动服务」按钮的回调载荷。
 *
 * 字段全部逐个校验：回调来自飞书，不能假设它是自己发的就放松。
 */
export function parseServicePayload(value: unknown): ServicePayloadResult {
  if (!isRecord(value)) return { ok: false, reason: '回调载荷不是对象' }

  const action = nonEmptyString(value['action'])
  if (action !== 'start-service') return { ok: false, reason: `未知 action: ${action ?? '(空)'}` }

  const projectId = nonEmptyString(value['projectId'])
  if (projectId === undefined) return { ok: false, reason: '缺少 projectId' }

  const taskId = nonEmptyString(value['taskId'])
  if (taskId === undefined) return { ok: false, reason: '缺少 taskId' }

  const command = nonEmptyString(value['command'])
  if (command === undefined) return { ok: false, reason: '缺少 command' }
  if (!isSafeCommand(command)) return { ok: false, reason: 'command 含空格或 shell 元字符' }

  const args: string[] = []
  const rawArgs = value['args']
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) return { ok: false, reason: 'args 不是数组' }
    for (const item of rawArgs) {
      if (typeof item !== 'string' || item.includes('\n') || item.includes('\r')) {
        return { ok: false, reason: 'args 含非字符串或换行' }
      }
      if (item.length > SERVICE_FILE_LIMITS.maxArgChars) return { ok: false, reason: 'args 单条过长' }
      args.push(item)
      if (args.length > SERVICE_FILE_LIMITS.maxArgs) return { ok: false, reason: 'args 条数过多' }
    }
  }

  let port: number | undefined
  const rawPort = value['port']
  if (rawPort !== undefined) {
    if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      return { ok: false, reason: 'port 非法' }
    }
    port = rawPort
  }

  let url: string | undefined
  const rawUrl = nonEmptyString(value['url'])
  if (rawUrl !== undefined) {
    if (!isHttpUrl(rawUrl)) return { ok: false, reason: 'url 不是 http(s) 地址' }
    url = rawUrl
  }

  const label = nonEmptyString(value['label'])

  return {
    ok: true,
    payload: {
      action: 'start-service',
      projectId,
      taskId,
      command,
      args,
      ...(port === undefined ? {} : { port }),
      ...(url === undefined ? {} : { url }),
      ...(label === undefined ? {} : { label }),
    },
  }
}
