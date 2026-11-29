/**
 * 任务章程的代码侧写入与事实校验（docs/orchestration.md §13.S2 `ORC-CHARTER-*`）。
 *
 * 两件事：
 * 1. `validateConfirmedFacts`：`confirmed_facts` 只认**用户轮次**，且 `source_turn` 必须
 *    在 `raw_turns` 真实存在（memory.md §6.1.1 / 2026-06-04329 记忆投毒）。
 * 2. `buildFlowCharterMerge`：`flows/` 以 `caller: 'flow'` 独占维护 `phase` / `counters` /
 *    `worker_session_id` 等字段（分权校验在 `memory/apply.ts`）。
 *
 * 边界：纯函数，零 IO；不读库、不写库。
 */

import type {
  ActiveTaskExtra,
  ConfirmedFact,
  MemoryOp,
  SourceRef,
} from '../memory/index.js'
import type { RawTurnRecord } from '../session/transcript.js'

export type CharterFactCheck = { ok: true } | { ok: false; reason: string }

/**
 * 校验 `confirmed_facts` 的来源。
 *
 * 规则（任一不满足即整条失败）：
 * - `id` 非空且同批唯一；
 * - 每条事实的 `source_turn` 在该任务的 `raw_turns` 中存在；
 * - 该轮的 `speaker_role` 必须是 `user` —— 工人自述永不得成为已确认事实。
 */
export function validateConfirmedFacts(input: {
  facts: readonly ConfirmedFact[]
  turns: readonly RawTurnRecord[]
}): CharterFactCheck {
  const seenIds = new Set<string>()
  const bySeq = new Map<number, RawTurnRecord>()
  for (const turn of input.turns) {
    bySeq.set(turn.turnSeq, turn)
  }

  for (const fact of input.facts) {
    if (!fact.id || !fact.id.trim()) {
      return { ok: false, reason: 'confirmed fact requires non-empty id' }
    }
    if (seenIds.has(fact.id)) {
      return { ok: false, reason: `duplicate confirmed fact id "${fact.id}"` }
    }
    seenIds.add(fact.id)

    if (!Number.isInteger(fact.source_turn) || fact.source_turn < 1) {
      return {
        ok: false,
        reason: `confirmed fact "${fact.id}" requires positive integer source_turn`,
      }
    }

    const turn = bySeq.get(fact.source_turn)
    if (!turn) {
      return {
        ok: false,
        reason: `confirmed fact "${fact.id}" references missing turn #t${fact.source_turn}`,
      }
    }
    if (turn.speakerRole !== 'user') {
      return {
        ok: false,
        reason: `confirmed fact "${fact.id}" is sourced from a ${turn.speakerRole} turn; only user turns are allowed`,
      }
    }
  }

  return { ok: true }
}

/**
 * 组一条 `active-tasks` 的 `merge` op，由 `flows/` 以 `caller: 'flow'` 提交。
 *
 * 用 `merge` 而不是 `supersede`：同一任务同一槽位（`entryKey = taskId`），
 * `merge` 保留既有 `source_refs` 与 `proof_count`，`supersede` 会另起一版并把历史推走。
 */
export function buildFlowCharterMerge(input: {
  entryKey: string
  body: string
  extra: ActiveTaskExtra
  sourceRef: SourceRef
}): MemoryOp {
  return {
    op: 'merge',
    bucket: 'active-tasks',
    entry_key: input.entryKey,
    body: input.body,
    extra: { ...input.extra },
    source_ref: input.sourceRef,
  }
}
