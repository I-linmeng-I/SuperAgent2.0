/**
 * 项目包工头：新开任务 vs 并入已有任务（docs/architecture.md §2.1）。
 *
 * 只在「话题外、无 taskId」时被调用；有 topicId 时编排层直接 attach，不问模型。
 * 边界：只判定归属，不建任务、不发消息、不写记忆。
 */

import { HarnessError } from '../harness/types.js'
import { extractJsonCandidate } from '../harness/json-repair.js'
import type { StructuredOutputSchema } from '../harness/types.js'
import type { ProjectDecision } from './decision.js'
import type { AgentRuntimePort } from './runtime.js'
import { enumValue, objectSchema, optionalStr } from './schema.js'

export const PROJECT_DECISION_SCHEMA: StructuredOutputSchema<ProjectDecision> =
  objectSchema<ProjectDecision>({
    required: ['decision'],
    properties: {
      decision: { type: 'string', enum: ['attach', 'create'] },
      task_id: { type: ['string', 'null'] },
      title: { type: ['string', 'null'], maxLength: 40 },
    },
    parse(value) {
      const decision = enumValue(value.decision, 'decision', ['attach', 'create'] as const)
      const taskId = optionalStr(value.task_id, 'task_id', 64)
      const title = optionalStr(value.title, 'title', 40)
      return {
        decision,
        ...(taskId ? { task_id: taskId } : {}),
        ...(title ? { title } : {}),
      }
    },
  })

export interface RouterCallInput {
  projectId: string
  prompt: string
  tools?: readonly string[]
  timeoutMs?: number
}

export function projectSessionKey(projectId: string): string {
  return `project:${projectId}`
}

export async function decideProject(
  runtime: AgentRuntimePort,
  input: RouterCallInput,
): Promise<ProjectDecision> {
  const result = await runtime.run({
    role: 'router',
    projectId: input.projectId,
    sessionKey: projectSessionKey(input.projectId),
    prompt: input.prompt,
    responseSchema: PROJECT_DECISION_SCHEMA,
    ...(input.tools ? { tools: input.tools } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  })
  try {
    return PROJECT_DECISION_SCHEMA.parse(JSON.parse(extractJsonCandidate(result.text)) as unknown)
  } catch (error) {
    // 同 planner：非 JSON 产出必须是 HarnessError，否则重试门禁直接跳过。
    throw new HarnessError(
      'invalid-options',
      `project decision parse failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
