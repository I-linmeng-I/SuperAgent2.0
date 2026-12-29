/**
 * 新手引导（首装向导）的数据、判定与小状态文件（`docs/onboarding.md`）。
 *
 * 边界：
 * - `deriveOnboardState` 是**纯函数**：只吃「已经读好的事实」，不碰 IO，便于单测；
 * - `readOnboardAck` / `writeOnboardAck` 只读写 `data/onboard.json` 这一份小状态（记录
 *   无法从配置推导出来的「用户已经走过/选过」的布尔与选择），别的文件一概不动；
 * - 页面的 HTML / CSS / JS 在 `onboard-page.ts`，HTTP 路由在 `server.ts`。
 *
 * 设计取舍：向导进度**尽量从现有配置推导**（`config.json.defaultProjectId`、项目
 * `project.json` 的 `appId` / `appSecret` / `larkChatId`）——「还差哪件没做，哪件就是当前步」；
 * 只有推导不出来的（欢迎已看过、选了订阅还是 BYOK、完成已确认）才落 `onboard.json`。
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  OPTIONAL_SCOPES,
  REQUIRED_CALLBACKS,
  REQUIRED_EVENTS,
  REQUIRED_SCOPES,
} from '../lark/permissions.js'
import type { HarnessKind } from '../harness/types.js'
import { PANEL_ROLES, type PanelRole, type ReasoningLevel } from './projects.js'

/** 小状态文件名（放在 `data/` 下，不进 git） */
export const ONBOARD_ACK_FILE = 'onboard.json'

/** 向导步骤顺序（线性，从上到下）。
 *
 * **没有「准备运行环境」这一步**：没装 Node 时浏览器里根本打不开这个页面，
 * 安装只能由启动脚本承担（`start.bat` / `start.sh`）。见 `docs/onboarding.md`。
 */
export type OnboardStepId =
  | 'provider'
  | 'repo'
  | 'agents'
  | 'feishu'
  | 'permissions'
  | 'group'

export interface OnboardStepDef {
  id: OnboardStepId
  title: string
  /** 一句目的：这一步「为什么要做」 */
  goal: string
  /** 可跳过（可选步） */
  optional: boolean
}

export const ONBOARD_STEPS: readonly OnboardStepDef[] = [
  {
    id: 'provider',
    title: '配置服务商与模型',
    goal: '已在工具里订阅过计划的可以直接选择；如果选择填服务商的话，顺手也需要把要用的模型登记上。',
    optional: true,
  },
  {
    id: 'agents',
    title: '给本软件的角色配置模型',
    goal: '这套工具用四个角色分工干活，给它们各配一个模型和「想多久」。',
    optional: true,
  },
  { id: 'repo', title: '选一个工作仓库', goal: '仓库就是装着你工作的文件，数据，AI 在里面干活的地方。', optional: false },
  {
    id: 'feishu',
    title: '创建飞书机器人',
    goal: '这套工具在飞书里用，所以需要一个机器人。这一步需要你有一个企业级飞书账号，并去飞书自己的后台把它建出来。',
    optional: true,
  },
  {
    id: 'permissions',
    title: '给机器人开权限、订事件',
    goal: '机器人要能收发消息、点按钮、被拉进群，得给它开好对应的权限和事件。',
    optional: true,
  },
  {
    id: 'group',
    title: '把机器人拉进群',
    goal: '所有创建的机器人只需要拉进同一个群：群是你和 AI 团队待的地方。',
    optional: true,
  },
]

// ---------------------------------------------------------------------------
// 四个角色：**保留英文原名**，另附一段大白话解释
// ---------------------------------------------------------------------------

export interface AgentExplanation {
  /** 英文原名（面板、飞书播报里出现的也是它） */
  name: PanelRole
  /** 中文别称（只用在解释里，正式名字仍是英文） */
  alias: string
  /** 一段解释：它是干嘛的 */
  explain: string
}

export const AGENT_EXPLANATIONS: Record<PanelRole, AgentExplanation> = {
  router: {
    name: 'router',
    alias: '接待员',
    explain:
      '你每在群里@机器人发一句话，它先判断：这是一个新任务，还是接着旧任务继续聊。它只负责把话接到对的地方，不审计，不干活。',
  },
  planner: {
    name: 'planner',
    alias: '工头兼监理',
    explain:
      '接到任务以后，它把任务安排谁去做、盯着进度；每做完一步由它验收成果，决定是收口交付还是打回重做。但也不干活。',
  },
  worker: {
    name: 'worker',
    alias: '手艺人',
    explain: '真正动手干活的那个：改文件、写代码、跑命令，都在一个隔离的工作区里进行。',
  },
  memory: {
    name: 'memory',
    alias: '账房',
    explain: '专门负责记事：记住你的习惯、你的画像、这个项目的背景，下次不用你重新交代。它不参与干活。',
  },
}

/** 思考强度：只留四档 —— 别让用户读说明书（懂的人自己会调，不懂的人读多了只会被劝退） */
export const REASONING_INFO: readonly { value: ReasoningLevel; label: string; hint: string }[] = [
  { value: 'none', label: '不思考', hint: '' },
  { value: 'low', label: '低强度', hint: '' },
  { value: 'medium', label: '中强度', hint: '' },
  { value: 'high', label: '高强度', hint: '' },
]

/** 向导「用推荐配置」时给四个角色的默认思考强度（一份建议，后续可迭代） */
export const RECOMMENDED_REASONING: Record<PanelRole, ReasoningLevel> = {
  router: 'none',
  planner: 'low',
  worker: 'high',
  memory: 'none',
}

/**
 * 每个 AI 工具自己的下载页：引导里工具卡右侧那个「下载」按钮跳这里。
 * 选哪个工具 ≠ 装哪个工具 —— 没装的人得先去装，所以地址与选择分开。
 */
export const HARNESS_DOWNLOADS: Record<HarnessKind, string> = {
  copilot: 'https://code.visualstudio.com/download',
  zcode: 'https://zcode.z.ai/cn',
  codex: 'https://openai.com/codex/',
  antigravity: 'https://antigravity.google/download',
  dsh: '',
}

// ---------------------------------------------------------------------------
// 飞书那一段：权限清单（单一来源 = lark/permissions.ts，绝不手抄第二份）
// ---------------------------------------------------------------------------

export interface OnboardPermissionItem {
  key: string
  description: string
  required: boolean
}

export const ONBOARD_SCOPES: readonly OnboardPermissionItem[] = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].map(
  (spec) => ({ key: spec.scope, description: spec.description, required: spec.required }),
)
export const ONBOARD_EVENTS: readonly OnboardPermissionItem[] = REQUIRED_EVENTS.map((spec) => ({
  key: spec.event,
  description: spec.description,
  required: spec.required,
}))
export const ONBOARD_CALLBACKS: readonly OnboardPermissionItem[] = REQUIRED_CALLBACKS.map((spec) => ({
  key: spec.event,
  description: spec.description,
  required: spec.required,
}))

/** 权限管理页的跳转（深链会在飞书改版时失效，属「尽力而为」） */
export const FEISHU_OPEN_PLATFORM_URL = 'https://open.feishu.cn/app'

// ---------------------------------------------------------------------------
// 截图：文件名固定，用户把截图放进 `docs/assets/onboarding/` 即可自动出现在向导里
// ---------------------------------------------------------------------------

export interface OnboardScreenshot {
  id: string
  file: string
  caption: string
}

/** 截图存放目录（相对仓库根）：`docs/assets/onboarding/` */
export const ONBOARD_SCREENSHOT_DIR = path.join('docs', 'assets', 'onboarding')

export const ONBOARD_SCREENSHOTS: readonly OnboardScreenshot[] = [
  { id: 'feishu-entry', file: 'feishu-1-entry.png', caption: '第一步：登录企业级账号，进「开发者后台」' },
  { id: 'feishu-bot', file: 'feishu-2-bot.png', caption: '第二步：创建飞书「智能体」应用' },
  { id: 'feishu-scopes', file: 'feishu-3-scopes.png', caption: '进入「权限管理」，把上面列出的权限一次全部开通' },
  { id: 'feishu-events', file: 'feishu-4-events.png', caption: '进入「事件与回调」，订阅下面列出的事件与回调' },
  { id: 'feishu-publish', file: 'feishu-5-publish.png', caption: '创建版本并发布上线' },
  { id: 'feishu-credentials', file: 'feishu-6-credentials.png', caption: '第三步：复制 App ID 与 App Secret' },
  { id: 'feishu-group', file: 'feishu-7-group.png', caption: '在飞书里新建一个群' },
  { id: 'feishu-addbot', file: 'feishu-8-addbot.png', caption: '把刚才那个机器人拉进这个群' },
]

// ---------------------------------------------------------------------------
// 状态判定（纯函数）
// ---------------------------------------------------------------------------

/** 向导状态文件：只记推导不出来的部分 */
export interface OnboardAck {
  /** 引导浮层是不是「开着」：开着才在回到面板时自动接着走（收起就置 false） */
  guideOpen?: boolean
  welcome?: boolean
  /** 服务商这一步选了什么：`subscription` = 用现成订阅；`byok` = 自己填接口与钥匙 */
  provider?: 'subscription' | 'byok'
  models?: boolean
  finish?: boolean
  /** 权限那一步：用户点过「检测」且已通过（不可从配置推导，只能落这份小状态） */
  permissionsOk?: boolean
  /** 建群那一步：用户点过「我拉好了，开始初始化任务吧」（群绑定要重启后才确认得到） */
  groupAck?: boolean
  /** 上次停留的步骤（用于「接着上次继续」） */
  lastStep?: OnboardStepId
  /**
   * 这一遍引导正在配置的项目 id。
   *
   * 多项目时**必须**靠它定位「当前机器人」：用户后来加的仓库不是默认项目，
   * 权限检测若查默认项目就会一边误报缺权限、一边把旧机器人当成齐全。
   * 由 `POST /api/projects` 成功后自动写入；项目被删掉时读取端会自动退回默认项目。
   */
  projectId?: string
}

/** 判定的输入：全部由服务端读好配置后喂进来，本函数不碰 IO */
export interface OnboardSignals {
  ack: OnboardAck
  /** `config.json.providers` 里的服务商数量（不含内建「软件订阅」） */
  providers: number
  /** `config.json.models[]` 已登记模型数量 */
  models: number
  /** `data/projects/*` 里带 `project.json` 的项目数 */
  projects: number
  /** `config.json.defaultProjectId` */
  defaultProjectId: string
  /** 默认项目的关键字段（没有默认项目时为 `undefined`） */
  project?: {
    appId: string
    /** 是否已写了 appSecret（**只传布尔，不把密钥带出服务端**） */
    hasSecret: boolean
    /** 机器人已绑定的群（`larkChatId`） */
    larkChatId?: string
  }
  /**
   * 权限那一步是否已完成：用户点过「检测」且通过（ack），或通道侧实时检查已通过。
   * 由服务端在调用前算好（ack 与服务端状态二者取或），本函数不碰 IO。
   */
  permissionsOk?: boolean
}

export interface OnboardStepState {
  id: OnboardStepId
  title: string
  goal: string
  optional: boolean
  done: boolean
}

export interface OnboardStateView {
  steps: OnboardStepState[]
  /** 第一个没做完的步骤；全部做完为 `null` */
  next: OnboardStepId | null
  doneCount: number
}

/**
 * 「还差哪件没做」的推导。
 *
 * 规则（尽量只用现有配置，少用 ack）：
 * - welcome：ack；
 * - provider（**服务商与模型同一步**）：选了订阅即完成；自填服务商要求「已登记服务商 + 已登记模型」；
 * - repo / agents：`config.json.defaultProjectId` 指向一个真实项目即完成；
 * - feishu：默认项目有 `appId` 且写了 `appSecret`；
 * - group：默认项目有 `larkChatId`；
 * - finish：ack。
 */
export function deriveOnboardState(signals: OnboardSignals): OnboardStateView {
  const repoDone = signals.projects > 0 && signals.defaultProjectId.trim() !== ''
  const project = signals.project
  const steps: OnboardStepState[] = ONBOARD_STEPS.map((step) => {
    let done = false
    switch (step.id) {
      case 'provider':
        // 服务商与模型是同一步（`t19`）：选了订阅就算完成；自填服务商要「服务商 + 模型」都齐
        done =
          signals.ack.provider === 'subscription' ||
          (signals.providers > 0 && signals.models > 0)
        break
      case 'repo':
      case 'agents':
        done = repoDone
        break
      case 'feishu':
        done = !!project && project.appId.trim() !== '' && project.hasSecret
        break
      case 'permissions':
        // 权限与事件无法从项目配置推导：靠「检测通过」的 ack（或通道侧实时检查）
        done = signals.permissionsOk === true
        break
      case 'group':
        // 群绑定（`larkChatId`）要重启后通信层才会写；用户点过「我拉好了」也算过
        done =
          (!!project && typeof project.larkChatId === 'string' && project.larkChatId.trim() !== '') ||
          signals.ack.groupAck === true
        break
    }
    return { id: step.id, title: step.title, goal: step.goal, optional: step.optional, done }
  })

  const firstOpen = steps.find((step) => !step.done)
  return {
    steps,
    next: firstOpen ? firstOpen.id : null,
    doneCount: steps.filter((step) => step.done).length,
  }
}

/** 下一步到一个真实存在的步骤 id（容错：越界/未知一律退回 `undefined`） */
export function normalizeStepId(value: unknown): OnboardStepId | undefined {
  return typeof value === 'string' && (ONBOARD_STEPS as readonly { id: string }[]).some((s) => s.id === value)
    ? (value as OnboardStepId)
    : undefined
}

// ---------------------------------------------------------------------------
// 小状态文件 IO
// ---------------------------------------------------------------------------

function onboardFilePath(dataDir: string): string {
  return path.join(dataDir, ONBOARD_ACK_FILE)
}

function sanitizeAck(raw: unknown): OnboardAck {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const ack: OnboardAck = {}
  if (source.guideOpen === true) ack.guideOpen = true
  if (source.guideOpen === false) ack.guideOpen = false
  if (source.welcome === true) ack.welcome = true
  if (source.models === true) ack.models = true
  if (source.finish === true) ack.finish = true
  if (source.permissionsOk === true) ack.permissionsOk = true
  if (source.groupAck === true) ack.groupAck = true
  if (typeof source.projectId === 'string' && source.projectId.trim()) {
    ack.projectId = source.projectId.trim()
  }
  if (source.provider === 'subscription' || source.provider === 'byok') ack.provider = source.provider
  const lastStep = normalizeStepId(source.lastStep)
  if (lastStep) ack.lastStep = lastStep
  return ack
}

/** 读向导小状态；文件不存在或坏了都退回空对象（首装向导不该因一个坏文件打不开） */
export async function readOnboardAck(dataDir: string): Promise<OnboardAck> {
  try {
    const text = await fs.readFile(onboardFilePath(dataDir), 'utf8')
    return sanitizeAck(JSON.parse(text.replace(/^\uFEFF/, '')) as unknown)
  } catch {
    return {}
  }
}

/** 合并写入向导小状态（原子写，与其他配置文件同口径） */
export async function writeOnboardAck(dataDir: string, patch: Partial<OnboardAck>): Promise<OnboardAck> {
  const current = await readOnboardAck(dataDir)
  const next: OnboardAck = { ...current, ...sanitizeAck(patch) }
  // `sanitizeAck` 会忽略非法值：未提交 / 提交 `null` 时都不会带上 provider，
  // 所以「清空选择」要在这里单独处理（其余字段同理，目前只有 provider 需要清空）
  if ((patch as { provider?: unknown }).provider === null) delete next.provider
  const filePath = onboardFilePath(dataDir)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await fs.rename(temp, filePath)
  return next
}

/** 四个角色（顺序与面板一致，供页面逐行渲染） */
export const ONBOARD_ROLES: readonly PanelRole[] = PANEL_ROLES
