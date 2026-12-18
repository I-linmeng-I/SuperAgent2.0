/**
 * 「重置初始化状态」的唯一实现（docs/orchestration.md §3.3）。
 *
 * 初始化状态的真源只有本项目 L1 库里的 `calibration.project-position`
 * （`data/projects/<projectId>/memory.db`，天然分项目、不跨项目共享）：`isProjectInitialized`
 * 只看这一条是否 active，**不看任何任务状态**。而这条是在初始化对话进行中由
 * `afterHandoff` 落盘的，早于任务结单 —— 所以「关单」不会把它带走。
 *
 * 于是凡是让本次初始化作废的出口，都必须显式把这条置为 invalidated：
 * - 用户 `/reinit` 主动推倒重来；
 * - 用户删除初始化任务（`flows/merge-decision.ts` delete 分支，旧 reject 兼容）。
 *
 * 边界：纯函数 / 常量，零 IO、零 LLM。
 */

import {
  PROJECT_POSITION_ENTRY_KEY,
  type MemoryEntry,
  type MemoryOp,
  type SourceRef,
} from '../memory/index.js'

/** 从 `project-memory` 桶的条目里挑出当前 active 的项目定位（有则唯一） */
export function pickProjectPosition(entries: readonly MemoryEntry[]): MemoryEntry | undefined {
  return entries.find(
    (entry) =>
      entry.bucket === 'project-memory' &&
      entry.status === 'active' &&
      entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
  )
}

/**
 * 构造「重置初始化状态」的 op。
 *
 * `source_ref` 是 `invalidate` 上唯一可选的字段（union 其余成员的 `source_ref` 必填），
 * 所以缺省时**不带这个键**，而不是赋值 undefined。
 */
export function buildResetProjectPositionOp(
  reason: string,
  sourceRef?: SourceRef,
): MemoryOp {
  return {
    op: 'invalidate',
    bucket: 'project-memory',
    entry_key: PROJECT_POSITION_ENTRY_KEY,
    reason,
    ...(sourceRef ? { source_ref: sourceRef } : {}),
  }
}
