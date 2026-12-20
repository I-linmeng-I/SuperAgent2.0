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
  '这是新项目的初始化阶段，没有验收检查。我们刚接手这个仓库，还不清楚项目是做什么的、用户希望怎么一起配合；如果摸着黑直接干活，很容易理解跑偏、反复返工。',
  '',
  '初始化主要帮用户把两件事理清楚，好让后面的每次任务都能接上上下文：',
  '1. **项目定位**：先读一遍仓库里已有的文档（README、AGENTS.md、CLAUDE.md、.github/agents/*.md、包清单等）当作事实基线，用一段大白话讲清「这个项目是什么、给谁用、打算怎么推进」，向用户确认。用户已经明说的以用户为准，不必再让用户重复一遍。',
  '2. **工作流**：只聊清「分哪几个步骤、哪些人员（角色）与你协作、谁先接手以及谁交给谁」即可，不需要规定繁琐的每步产出格式。向用户确认时，直接问他想分哪几个步骤、安排哪些角色一起配合；如果用户没有特别的分工要求，沿用单人接手、多轮继续的默认方式（`worker`）就好，不用为了填空编造角色。如果用户顺带提到了自己的协作习惯（比如回复语言、是否先看方案再动手），就一起记下来；用户没提也不用专门追问。',
  '',
  '节奏与沟通方式：',
  '- 默认先对清楚项目定位，再对工作流，每步把现状说透并给简单好选的确认方式，让用户回一句「差不多」「行」就能推进。',
  '- 这套流程是为了帮用户省心，不是为了卡人。即使用户一上来就催着干具体活，也先结合仓库现状和他的性格习惯灵活应对：通常先简短说明「我刚接手这个仓库，还不清楚它的定位和你的协作习惯，先花一两句对一下方向」，再自然推进；如果记忆里记着的用户习惯或当轮语气表明他追求高效、讨厌繁琐问答，且仓库信息已经比较明确，也可以一边把定位说清楚、一边顺着他的节奏往前走，不必生硬拒绝或说教。',
  '- 文档是给后续任务留下的参考基线，但**不需要为了显得干活而强行改文件**：如果现有 README 或 AGENTS.md 里对应内容已经准确，直接沿用即可；需要补充或修正时，同一主题（项目定位、工作流、协作约定）在文档里只保留最准确的一份，**原地更新、合并或替换**，绝不在旧段落旁边重复追加同义段落。',
  '- 卡片会自动渲染改动文件、任务进度和风险，正文里专心和用户把事情说清，不用重复列文件清单或进度总结。',
].join('\n')

/** 初始化任务开场消息（`[初始化]` 前缀专用，不借用 `[planner]`） */
export const BOOTSTRAP_OPENING =
  '[初始化] 刚接手这个项目，先花一两轮和你对齐两件事——项目是做什么的、你希望分哪几个步骤和哪些角色与你协作——方便后面直接上手不跑偏。'

/** 初始化任务的章程「目标」：**不含用户原话**，避免业务请求经章程渗进审计提示词 */
export const BOOTSTRAP_TASK_BODY = '初始化：对齐项目定位与工作流'

/**
 * 初始化任务**第一轮**投递给工人的引导前缀。
 *
 * 与用户首条原话一并投递：工人既知道当前处于初始化阶段，也能看见用户的真实诉求与语气，
 * 从而结合用户画像灵活沟通，而不是盲目截断用户原话。
 */
export const BOOTSTRAP_FIRST_INPUT = '开始新项目初始化：请先了解仓库现状，和用户对齐项目定位，以及希望分哪几个步骤、哪些角色来协作。'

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
    '1. 请进入该初始化话题，确认「项目定位」以及「希望分哪几个步骤、哪些人员与你协作」；',
    '2. 确认后点击合并卡片上的「批准合并」完成合并，即可正常发起业务任务（合并后临时工作区会保留，可继续对话；彻底清理请用 /delete）。',
  ].join('\n')
}

/** 「没有初始化任务，但消息落在别的话题里」的提示 */
export const BOOTSTRAP_START_OUTSIDE_NOTICE = [
  '[未初始化] 本项目尚未完成初始化，且当前没有进行中的初始化任务，这条消息**未被处理，也未记录**。',
  '请回到群主聊天窗口 @我 发送任意消息，我会为你开启初始化话题（确认「项目定位」以及「希望分哪几个步骤、哪些人员与你协作」后即可正常使用）。',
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
