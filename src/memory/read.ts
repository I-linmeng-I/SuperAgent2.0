/**
 * 记忆读通道：按强追溯指针下钻原始会话原文（docs/memory.md §4 / framework.md §4.7）。
 *
 * 边界：只读不写、不返回摘要、不引入向量库。
 */

import type { RawTurnRecord, TranscriptReadPort } from '../session/transcript.js'
import type { SqliteMemoryStore } from './store.js'
import type { MemoryEntry, SourceRef } from './types.js'

export interface DrillDownTurnResult {
  kind: 'task_turn'
  projectId: string
  taskId: string
  target: RawTurnRecord
  contextWindow: RawTurnRecord[]
}

export interface DrillDownL1EntryResult {
  kind: 'l1_entry'
  projectId: string
  entry: MemoryEntry
}

export type DrillDownResult = DrillDownTurnResult | DrillDownL1EntryResult

export class MemoryDrillDownError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MemoryDrillDownError'
  }
}

export class MemoryReadChannel {
  private readonly transcriptReader: TranscriptReadPort
  private readonly memoryStore?: SqliteMemoryStore

  constructor(transcriptReader: TranscriptReadPort, memoryStore?: SqliteMemoryStore) {
    this.transcriptReader = transcriptReader
    this.memoryStore = memoryStore
  }

  /**
   * 按 SourceRef 下钻原始证据。
   * - task_turn：直读 raw_turn.db 未压缩原话与上下文窗口；找不到显式抛错。
   * - l1_entry：查 L1 memory.db 对应条目；找不到显式抛错。
   */
  drillDown(ref: SourceRef, options?: { windowRadius?: number }): DrillDownResult {
    if (ref.kind === 'task_turn') {
      const target = this.transcriptReader.getTurn(ref.project_id, ref.task_id, ref.turn_seq)
      if (!target) {
        throw new MemoryDrillDownError(
          `raw turn not found: ${ref.project_id}/${ref.task_id}#t${ref.turn_seq}`,
        )
      }
      const radius = options?.windowRadius ?? 2
      const contextWindow = this.transcriptReader.getTurnWindow(
        ref.project_id,
        ref.task_id,
        ref.turn_seq,
        radius,
      )
      return {
        kind: 'task_turn',
        projectId: ref.project_id,
        taskId: ref.task_id,
        target,
        contextWindow,
      }
    }

    if (!this.memoryStore) {
      throw new MemoryDrillDownError('memoryStore is required to drill down l1_entry refs')
    }
    const entry = this.memoryStore.getEntryById('L1', ref.entry_id, ref.project_id)
    if (!entry) {
      throw new MemoryDrillDownError(
        `L1 memory entry not found: ${ref.project_id}/${ref.entry_id}`,
      )
    }
    return {
      kind: 'l1_entry',
      projectId: ref.project_id,
      entry,
    }
  }

  /**
   * 按关键词在指定任务 raw_turn.db 中检索未压缩原话（纯子串匹配，不上向量库）。
   */
  searchRawTurns(
    projectId: string,
    taskId: string,
    query?: string,
  ): RawTurnRecord[] {
    const all = this.transcriptReader.listTurns(projectId, taskId)
    if (!query || query.trim().length === 0) {
      return all
    }
    const needle = query.trim().toLowerCase()
    return all.filter((t) => t.content.toLowerCase().includes(needle))
  }
}
