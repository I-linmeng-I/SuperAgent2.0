/**
 * 初始化任务（bootstrap）：判定、固定剧本与开场文案。
 *
 * 设计（docs/orchestration.md §3.3）：
 * - **判定零 LLM**：`calibration` 里存在 active 的 `project-position` 即视为已初始化；
 * - **剧本固定**：用户在初始化期间说什么都不改变流程，原话只作为 `<user_message>` 数据投递；
 * - **文档是产出**（2026-11-30 修正）：现有文档是基线 —— 读进来、保留有用内容、
 *   补充缺失、修正错误；**不推倒重来、不删既有事实**。原先「不覆盖、不重写、
 *   不新建文档」把初始化变成了纯口头问答，仓库里留不下任何东西。
 *
 * 边界：纯函数 / 常量，零 IO、零 LLM。
 */

import { PROJECT_POSITION_ENTRY_KEY, type MemoryEntry } from '../memory/index.js'

/**
 * 初始化剧本（本棒产出要求）。
 *
 * 放在 bootstrap 工作流条目的 `expected_output` 里：每轮由交接包原样注入，
 * 与用户说什么无关，因此「用户乱写」不会改变流程。
 */
export const BOOTSTRAP_SCRIPT = [
  '这是新项目的初始化任务，没有门禁。按下面**两步**推进：**每轮只做一步**，每步把结论落盘成文档，再把问题抛给用户并停下。不跳步、不合并、不提前干业务活。',
  '',
  '**文档是初始化的正式产出，不是业务内容。** 两步走完，仓库里应当留下能直接交给下一个任务用的定位与分工。现有文档（README、AGENTS.md、CLAUDE.md、.github/agents/*.md、包清单等）是你的**基线**：先读，保留有用的内容，补充缺失、修正错误；**不推倒重来、不删除既有事实**。用户已经明确交代的结论（例如「这个仓库改为做网页版 X」）直接采用，不要再让用户重复一遍。',
  '',
  '第 1 步 · 项目定位（第一轮只做这一步）：先把仓库里的既有文档读完，当作事实基线（不是待重写的草稿）。然后用一段话讲清「这个项目是什么、给谁用、走什么路线」。**用户已经给出的定位以用户为准**，你只负责复述与补齐。确认后把定位落盘：优先补充现有的 README 项目简介段（没有就新建一份简短的项目定位说明），保留与该段无关的内容。最后问用户「这样理解对吗？需要补充或纠正吗？」。本轮到此结束。',
  '第 2 步 · 工作流（用户确认或纠正项目定位后的下一轮）：用一段话讲清「谁做什么、怎么交接」；用户没明确要求就沿用现状（单角色自交接：可多轮继续，也可随时结单），不要为了填空编造角色。确认后把它写进 AGENTS.md（已有就补充/修正对应段落；没有就新建，只写已确认的分工，不写空架子）。然后问用户「这个分工对吗？」。本轮到此结束。',
  '**协作约定不单独成步、不主动问**：用户在初始化期间自己提到协作习惯（回复语言、是否先给方案再动手、验证与汇报要求等），就顺手写进 AGENTS.md 的协作约定段（与第 2 步同一份文件，不另起新文档）；用户没提就**不写、不问**，不要为了填空专门发一轮问题。',
  '',
  '约束：',
  '- 两项确认完成前不写业务代码、不产出业务功能；写文档**不算**业务内容，且每一步确认后都应当落盘。',
  '- **用户在初始化期间顺带提出的具体业务请求一律搁置**（新建某个文件、改代码、跑构建、修 bug 等）：不执行、**不提及、不复述、不评价、也不承诺「确认完就做」**。回复里只说明还差哪一项没确认、下一步要问什么；那些请求等初始化完成后再由后续任务处理。',
  '- 即使用户一上来就要求干具体活或催你开工，也**先**把两步走完，不要跳步、不要先干活。',
  '- 只改与当前步骤相关的段落，不整篇重写；写不进去的（用户没说、仓库也没有）就留白，不编。',
  '- 正文**不要复述卡片已经渲染的内容**：不写验证、不复述进度总结或「几项状态」、不列改动文件清单 —— 「本轮修改」「验证」「任务进度」「判定」都由编排层生成，重复即浪费。',
].join('\n')

/** 初始化任务开场消息（`[初始化]` 前缀专用，不借用 `[planner]`） */
export const BOOTSTRAP_OPENING =
  '[初始化] 开始默认的初始化流程：没有门禁，先定两件事 —— 项目定位 → 工作流。即帮助AI理解当前项目是做什么的,用户该如何和AI协作。任务完成前不做任何实际项目修改和验收。'

/** 初始化任务的章程「目标」：**不含用户原话**，避免业务请求经章程渗进审计提示词 */
export const BOOTSTRAP_TASK_BODY = '初始化：项目定位 → 工作流（不含任何业务内容）'

/**
 * 初始化任务**第一轮**投递给工人的输入（替代用户原话）。
 *
 * 为什么不是用户原话：触发初始化的那条消息里往往夹着具体业务请求
 * （「顺便建个 hello.txt」）。用户 2026-11-30 明确要求这类文本**完全不出现**在
 * 工人 prompt 里 —— 初始化任务只做两步，业务请求等初始化完成后再由正式任务处理。
 * 让工人看见的后果是它会复述、甚至暗示「确认完就做」，用户会以为已经在干活了。
 *
 * 代价：用户若在首条消息里顺带写了项目定位，需要重说一遍。
 * 原话仍逐字落 `raw_turn.db`，记忆归纳照常能读到。
 */
export const BOOTSTRAP_FIRST_INPUT = '开始初始化。本轮只做第 1 步：项目定位。'

/** 初始化任务标题 */
export const BOOTSTRAP_TASK_TITLE = '初始化：项目定位 / 工作流'

/**
 * 初始化占位的 workflow 条目标题。
 *
 * 比「`expected_output` 等于当前剧本」稳定得多：剧本本身会被修改，
 * 改一次旧库里存着的条目就识别不出来了。
 */
export const BOOTSTRAP_WORKFLOW_TITLE = '初始化流程（临时定义）'

/**
 * 项目是否已初始化。
 *
 * 判据唯一：`calibration` 中存在 active 的 `project-position`
 * （`memory.md` 契约：全项目只保留一条，口径变化走 `supersede`）。
 */
export function isProjectInitialized(entries: readonly MemoryEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.bucket === 'project-memory' &&
      entry.status === 'active' &&
      entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
  )
}

/**
 * 找出项目**当前唯一的**初始化任务（`active-tasks` 里带 `bootstrap` 标记的条目）。
 *
 * 项目未初始化期间只允许存在一个初始化任务：找到就沿用它，找不到才新建。
 * 多个命中时取最新（`updatedAt` 最大），避免一次异常多开之后永久卡死。
 */
export function findBootstrapTask(entries: readonly MemoryEntry[]): MemoryEntry | undefined {
  let latest: MemoryEntry | undefined
  for (const entry of entries) {
    if (entry.bucket !== 'active-tasks') continue
    if (entry.status !== 'active') continue
    if (entry.extra['bootstrap'] !== true) continue
    if (!latest || entry.updatedAt > latest.updatedAt) latest = entry
  }
  return latest
}

/**
 * 「项目还没初始化完，这条消息不处理」的唯一文案。
 *
 * 两种落点共用：群里发的（无任务话题）与在别的话题里发的（有 taskId）。
 * 明确写出「没有记录」，否则用户会以为原文进了记忆。
 */
export function bootstrapBusyNotice(currentTask: MemoryEntry | undefined): string {
  const title = currentTask?.title?.trim() || BOOTSTRAP_TASK_TITLE
  return [
    '[未初始化] 本项目尚未完成初始化，这条消息**未被处理，也未记录**。',
    `当前已有一个初始化任务（标题：\`${title}\`）正在进行中：`,
    '1. 请进入该初始化话题，依次确认「项目定位」和「工作流」；',
    '2. 确认后点击合并审批卡片完成结单，即可正常发起业务任务。',
  ].join('\n')
}

/** 「没有初始化任务，但消息落在别的话题里」的提示 */
export const BOOTSTRAP_START_OUTSIDE_NOTICE = [
  '[未初始化] 本项目尚未完成初始化，且当前没有进行中的初始化任务，这条消息**未被处理，也未记录**。',
  '请回到群主聊天窗口 @我 发送任意消息，我会为你开启初始化话题（确认「项目定位」和「工作流」后即可正常使用）。',
].join('\n')

export interface BotAddedMessageInput {
  projectName: string
  /** 仓库目录名（`basename(repoPath)`） */
  repoName: string
  /** 仓库可用：目录存在且是 git 仓库 */
  repoReady: boolean
}

/**
 * `botAdded` 的唯一一条回复文案。
 *
 * 不在通信层写死：仓库就绪判定与项目名由编排层注入，便于测试。
 */
export function buildBotAddedMessage(input: BotAddedMessageInput): string {
  return input.repoReady
    ? `[已加群] 本项目「${input.projectName}」已绑定仓库 ${input.repoName}。发送任意消息开始初始化。`
    : `[已加群] 本项目「${input.projectName}」尚未绑定可用仓库（repoPath 不存在或不是 git 仓库）。请先在面板设置仓库路径，之后再发消息。`
}
