/**
 * 任务级进度文件 `progress.json`：把工人每轮在 `status.json` 里写的 `done`
 * **累积**起来，跨轮保留「这个任务一共完成了什么」。
 *
 * 存放位置是 `data/projects/<pid>/<tid>/`（**worktree 之外**），所以：
 * - 不进 git ⇒ 不会被 `git add -A` 带进任务分支，也**不用**登记进
 *   `ORCHESTRATION_FILE_NAMES`；
 * - 活到任务结束，由 `settle` 在结单时删掉。
 *
 * 条目累积超过 `PROGRESS_LIMITS.mergeTrigger` 时，用**一次裸 HTTP**
 * （OpenAI 兼容 `/chat/completions`，见 `ChatCompletion`）把已完成条目
 * 合并同类项。这只是「把几条中文压一压」：
 * - 不动用任何 agent / 会话 / 工具面；
 * - 提示词由本文件自己写（下面 `MERGE_SYSTEM_PROMPT`），**不借用任何角色
 *   （更不是 memory）的提示词**；
 * - 不传 `reasoning` / `temperature` —— 开着思考只会更贵更慢，还更容易把
 *   JSON 写歪。
 *
 * 与 `status-file.ts` / `changes-file.ts` 同一套取舍：**任何一步失败都降级
 * 而不阻塞** —— 合并失败就截断保留最近若干条并记一条问题，绝不因为格式化
 * 失败重开或卡住任务。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import {
  PROGRESS_FILE_NAME,
  PROGRESS_LIMITS,
  emptyProgress,
  type ProgressSnapshot,
} from '../domain/progress.js'
import { STATUS_FILE_LIMITS } from '../domain/status.js'
import { normalizeStatusText } from './status-file.js'

export { PROGRESS_FILE_NAME }

/** 一条聊天消息（只有合并请求用得到） */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * 裸 HTTP 一次性补全：**不是** agent、**没有**会话、**没有**工具面，也不
 * 携带任何角色专属提示词。由 `index.ts` 注入（取项目默认角色的
 * provider + model，`POST {baseUrl}/chat/completions`）。
 *
 * 失败请直接 `throw`：调用方会降级，不会阻塞任务。
 */
export type ChatCompletion = (input: {
  readonly projectId: string
  readonly messages: readonly ChatMessage[]
  readonly timeoutMs: number
}) => Promise<string>

/** `progress.json` 的读写口（任务级） */
export interface ProgressStore {
  /** 不存在时返回 `emptyProgress()`，**不抛错** */
  read(projectId: string, taskId: string): Promise<ProgressSnapshot>
  /** 目录不存在时自行创建 */
  write(projectId: string, taskId: string, snapshot: ProgressSnapshot): Promise<void>
  /** 结单时清理；不存在也算成功 */
  remove(projectId: string, taskId: string): Promise<void>
}

export interface ProgressReadResult extends ProgressSnapshot {
  /** 被丢弃条目的原因（人读，进 `handoff_logs`） */
  problems: string[]
}

/** 读盘时的防御上限：正常流程远达不到，只用来挡住被手改坏的文件 */
const PROGRESS_READ_MAX_DONE =
  PROGRESS_LIMITS.mergeTrigger + STATUS_FILE_LIMITS.maxDone + PROGRESS_LIMITS.mergedMax

/**
 * 合并提示词（system 部分）。
 *
 * 刻意只讲「怎么压」，不评价任务内容 —— 我们只要一张更短的清单。
 */
const MERGE_SYSTEM_PROMPT = [
  '你在做文本压缩：把「已完成事项」列表合并同类项，输出一张更短的清单。',
  '',
  '要求：',
  `1. 语义相同的步骤合并成一条；只保留对后续工作有用的信息（做出的决定、定下的取值、改了哪个文件），丢掉过程性描述。`,
  `2. 最多输出 ${PROGRESS_LIMITS.mergedMax} 条，越少越好。`,
  `3. 每条不超过 ${STATUS_FILE_LIMITS.maxTextChars} 个字符，一句话说清「做完了什么」；不要编号，不要「已完成」之类前缀。`,
  '4. 按时间顺序排列，越近的越靠后。',
  '5. 只输出 JSON：{"done":["第一条","第二条"]}。不要代码围栏，不要解释，不要其他字段。',
].join('\n')

/** 格式不对时补一次纠正说明（只补一次） */
const MERGE_RETRY_PROMPT =
  '你上一次的输出无法解析成 {"done":["..."]} 形式的 JSON。请只输出那个 JSON 对象，不要代码围栏、不要解释、不要其他字段。'

function parseStringList(
  raw: unknown,
  field: string,
  max: number,
  problems: string[],
): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    problems.push(`progress.json 的 ${field} 不是数组，按空处理`)
    return []
  }
  const out: string[] = []
  for (const [index, item] of raw.entries()) {
    if (out.length >= max) {
      problems.push(`${field} 超过 ${max} 条，其余已忽略`)
      break
    }
    const text = normalizeStatusText(item)
    if (text === undefined) {
      problems.push(`${field}[${index}] 不是非空字符串`)
      continue
    }
    out.push(text)
  }
  return out
}

/** 解析 `progress.json` 文本；非法一律按空处理并记一条问题 */
export function parseProgressFile(raw: string | undefined): ProgressReadResult {
  if (raw === undefined || raw.trim() === '') return { ...emptyProgress(), problems: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...emptyProgress(), problems: ['progress.json 不是合法 JSON，按空处理'] }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...emptyProgress(), problems: ['progress.json 不是对象，按空处理'] }
  }

  const record = parsed as Record<string, unknown>
  const problems: string[] = []
  const done = parseStringList(record['done'], 'done', PROGRESS_READ_MAX_DONE, problems)
  const todos = parseStringList(record['todos'], 'todos', STATUS_FILE_LIMITS.maxTodos, problems)
  return { done, todos, problems }
}

/** 从任务目录读 `progress.json`；不存在 / 读失败都按「还没记录」处理，**不抛错** */
export async function readProgressFile(dirPath: string): Promise<ProgressReadResult> {
  const file = path.join(dirPath, PROGRESS_FILE_NAME)
  if (!existsSync(file)) return { ...emptyProgress(), problems: [] }
  try {
    return parseProgressFile(await fs.readFile(file, 'utf8'))
  } catch (error) {
    return {
      ...emptyProgress(),
      problems: [
        `读 progress.json 失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    }
  }
}

/** 写 `progress.json`（目录不存在时创建） */
export async function writeProgressFile(
  dirPath: string,
  snapshot: ProgressSnapshot,
): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true })
  const body = `${JSON.stringify({ done: snapshot.done, todos: snapshot.todos }, null, 2)}\n`
  await fs.writeFile(path.join(dirPath, PROGRESS_FILE_NAME), body, 'utf8')
}

/** 删 `progress.json`；不存在也算成功 */
export async function removeProgressFile(dirPath: string): Promise<void> {
  await fs.rm(path.join(dirPath, PROGRESS_FILE_NAME), { force: true })
}

/** 用「任务目录」的位置函数拼一个 `ProgressStore` */
export function createProgressStore(
  dirFor: (projectId: string, taskId: string) => string,
): ProgressStore {
  return {
    async read(projectId, taskId) {
      // 只交出快照本身：`problems` 是给人读的，不属于累积状态的形状
      const result = await readProgressFile(dirFor(projectId, taskId))
      return { done: result.done, todos: result.todos }
    },
    async write(projectId, taskId, snapshot) {
      await writeProgressFile(dirFor(projectId, taskId), snapshot)
    },
    async remove(projectId, taskId) {
      await removeProgressFile(dirFor(projectId, taskId))
    },
  }
}

/**
 * 累积一轮：本轮 `done` 追加到已有 `done`（按原文精确去重），
 * `todos` 直接取本轮快照（待办只关心「现在还剩什么」）。
 *
 * 纯函数，不碰磁盘。
 */
export function accumulateProgress(
  prev: ProgressSnapshot,
  roundDone: readonly string[],
  roundTodos: readonly string[],
): ProgressSnapshot {
  const seen = new Set(prev.done)
  const done = [...prev.done]
  for (const item of roundDone) {
    const text = normalizeStatusText(item)
    if (text === undefined || seen.has(text)) continue
    seen.add(text)
    done.push(text)
  }
  const todos: string[] = []
  for (const item of roundTodos) {
    const text = normalizeStatusText(item)
    if (text !== undefined) todos.push(text)
  }
  return { done, todos }
}

/** 剥掉模型可能加的 ``` 围栏 */
function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  return (fenced?.[1] ?? trimmed).trim()
}

/**
 * 解析合并结果（纯函数，便于单测）：剥围栏 → `JSON.parse` → 接受
 * `{"done": [...]}` 或裸数组 → 逐条校验。
 *
 * 以下情况返回 `undefined`（调用方按「格式不对」处理，补一次重试）：
 * - 不是 JSON、或不是对象 / 数组；
 * - 找不到数组、或数组为空；
 * - 有效条目为 0；
 * - 条数超过 `maxItems`（说明模型没真的压缩，重试比截断更保信息）。
 *
 * 条目本身沿用 `normalizeStatusText`：压单行 + 超长截断，所以「≤160 字」
 * 天然满足，不会因为一条太长而整体失败。
 */
export function parseMergedDone(text: string, maxItems: number): string[] | undefined {
  const body = stripCodeFence(text)
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }

  let raw: unknown
  if (Array.isArray(parsed)) {
    raw = parsed
  } else if (parsed && typeof parsed === 'object') {
    raw = (parsed as Record<string, unknown>)['done']
  }
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  if (raw.length > maxItems) return undefined

  const out: string[] = []
  for (const item of raw) {
    const entry = normalizeStatusText(item)
    if (entry !== undefined) out.push(entry)
  }
  return out.length === 0 ? undefined : out
}

/**
 * 把已完成条目压到 `maxItems` 条以内。
 *
 * 依次尝试：无通道 → 直接截断；请求失败 → 直接截断；格式不对 → **补一次**
 * 重试；仍不对 → 截断。截断一律保留**最近**的若干条（`done` 按时间顺序，
 * 越近越靠后），因为旧的已完成条目信息量更低。
 */
async function compactDone(input: {
  done: readonly string[]
  chat?: ChatCompletion
  projectId: string
  maxItems: number
}): Promise<{ done: string[]; problem?: string }> {
  const fallback = input.done.slice(-input.maxItems)
  const overLimit = `已完成条目已累积 ${input.done.length} 条，超过 ${PROGRESS_LIMITS.mergeTrigger} 条`

  if (!input.chat) {
    return {
      done: fallback,
      problem: `${overLimit}，但没有可用的补全通道，已截断保留最近 ${input.maxItems} 条`,
    }
  }

  const user = [
    `已完成事项（共 ${input.done.length} 条，按时间顺序）：`,
    ...input.done.map((item, index) => `${index + 1}. ${item}`),
  ].join('\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: MERGE_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let text: string
    try {
      text = await input.chat({
        projectId: input.projectId,
        messages,
        timeoutMs: PROGRESS_LIMITS.mergeTimeoutMs,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        done: fallback,
        problem: `${overLimit}，合并请求失败（${reason}），已截断保留最近 ${input.maxItems} 条`,
      }
    }

    const merged = parseMergedDone(text, input.maxItems)
    if (merged !== undefined) return { done: merged }

    if (attempt === 0) {
      messages.push({ role: 'assistant', content: text.slice(0, 2000) })
      messages.push({ role: 'user', content: MERGE_RETRY_PROMPT })
    }
  }

  return {
    done: fallback,
    problem: `${overLimit}，合并两次都拿不到 {"done":[...]}，已截断保留最近 ${input.maxItems} 条`,
  }
}

/**
 * 记录一轮进度：读既有 → 累积本轮 `done` → 超限则合并 → 落盘。
 *
 * **任何一步失败都不抛错**：最差的结局是「已有进度原样保留」或「已完成条目
 * 被截断」，卡片照常播报，只在 `problems` 里留一句原因。
 */
export async function recordProgress(input: {
  store: ProgressStore
  projectId: string
  taskId: string
  roundDone: readonly string[]
  roundTodos: readonly string[]
  chat?: ChatCompletion
}): Promise<{ snapshot: ProgressSnapshot; problems: string[] }> {
  let base = emptyProgress()
  try {
    base = await input.store.read(input.projectId, input.taskId)
  } catch {
    // 读失败按空处理：宁可这一轮少显历史，也不能卡住播报
  }

  const accumulated = accumulateProgress(base, input.roundDone, input.roundTodos)

  let snapshot: ProgressSnapshot = accumulated
  const problems: string[] = []

  if (accumulated.done.length > PROGRESS_LIMITS.mergeTrigger) {
    const compacted = await compactDone({
      done: accumulated.done,
      chat: input.chat,
      projectId: input.projectId,
      maxItems: PROGRESS_LIMITS.mergedMax,
    })
    snapshot = { done: compacted.done, todos: accumulated.todos }
    if (compacted.problem !== undefined) problems.push(compacted.problem)
  }

  try {
    await input.store.write(input.projectId, input.taskId, snapshot)
  } catch (error) {
    problems.push(
      `写 progress.json 失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return { snapshot, problems }
}
