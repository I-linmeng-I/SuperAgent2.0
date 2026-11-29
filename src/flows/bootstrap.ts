/**
 * 初始化任务（bootstrap）：判定、固定剧本与开场文案。
 *
 * 设计（docs/orchestration.md §3.3）：
 * - **判定零 LLM**：`calibration` 里存在 active 的 `project-position` 即视为已初始化；
 * - **剧本固定**：用户在初始化期间说什么都不改变流程，原话只作为 `<user_message>` 数据投递；
 * - **文档为辅**：不强制产出任何文件，仓库里已有的指令文件视为既成事实。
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
  '这是新项目的初始化任务，没有门禁。按下面顺序推进，每轮只推进一小步并等用户回答，不要一次问完：',
  '',
  '1. 先看仓库：读 AGENTS.md、.github/agents/*.md、CLAUDE.md、README 等已存在的指令与说明文件，把它们当作既成事实，不覆盖、不重写。',
  '2. 项目定位：这个项目是什么、给谁用、走什么路线。一段话内讲清。',
  '3. 工作流：谁做什么、怎么交接。用户没明确要求就沿用现状（单角色自交接：可多轮继续，也可随时结单），不要为了填空编造角色。',
  '4. 协作约定：回复语言、是否先给方案再动手、验证与汇报要求。',
  '',
  '约束：',
  '- 三项确认完成前不产出业务内容，不改业务代码。',
  '- 文档只是辅助：只有用户明确要求、或仓库已有约定时才写文件，不要新建一堆文档。',
  '- 用户如果直接要求干具体活：先用一句话给出最小工作流（至少一个角色，默认单角色即可），然后照常干，别拿初始化当借口拒绝。',
  '- 每轮结尾用一两句话复述三项各到哪一步、还缺哪项。三项都有结论时明确说「初始化完成」。',
].join('\n')

/** 初始化任务开场消息（`[初始化]` 前缀专用，不借用 `[planner]`） */
export const BOOTSTRAP_OPENING =
  '[初始化] 这是初始化任务：没有门禁，先定三件事 —— 项目定位 → 工作流 → 协作约定。确认完成前不产出业务内容。'

/** 初始化任务标题 */
export const BOOTSTRAP_TASK_TITLE = '初始化：项目定位 / 工作流 / 协作约定'

/**
 * 项目是否已初始化。
 *
 * 判据唯一：`calibration` 中存在 active 的 `project-position`
 * （`memory.md` 契约：全项目只保留一条，口径变化走 `supersede`）。
 */
export function isProjectInitialized(entries: readonly MemoryEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.bucket === 'calibration' &&
      entry.status === 'active' &&
      entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
  )
}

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
