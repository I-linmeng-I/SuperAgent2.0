/**
 * strict schema 归一（docs/orchestration.md §6.1）。
 *
 * Codex 的 `response_format` 要求每个 object 的 properties 键全部列入 required，
 * 缺一个键就整轮 400 `invalid_json_schema`（真实报错：`Missing 'deviation_pattern'`）。
 */

import { describe, expect, it } from 'vitest'

import { CHARTER_UPDATE_SCHEMA, TASK_DECISION_SCHEMA } from '../../src/agents/planner.js'
import { PROJECT_DECISION_SCHEMA } from '../../src/agents/router.js'

type JsonSchema = Record<string, unknown>

function expectStrict(node: unknown, path: string): void {
  if (!node || typeof node !== 'object') return
  const schema = node as JsonSchema
  if (Array.isArray(schema.items)) {
    schema.items.forEach((item, index) => expectStrict(item, `${path}.items[${index}]`))
  } else {
    expectStrict(schema.items, `${path}.items`)
  }
  if (schema.properties && typeof schema.properties === 'object') {
    const properties = schema.properties as Record<string, unknown>
    expect([...(schema.required as string[])].sort(), path).toEqual(Object.keys(properties).sort())
    expect(schema.additionalProperties, path).toBe(false)
    for (const [key, value] of Object.entries(properties)) expectStrict(value, `${path}.${key}`)
  }
}

describe('strict schema', () => {
  it('TASK_DECISION_SCHEMA 的 required 含 deviation_pattern / rewind_event_id', () => {
    const schema = TASK_DECISION_SCHEMA.toJSONSchema() as JsonSchema
    expect(schema.required).toEqual(
      expect.arrayContaining(['deviation_pattern', 'rewind_event_id']),
    )
    expectStrict(schema, 'task')
  })

  it('CHARTER_UPDATE_SCHEMA 的嵌套 object（confirmed_facts items）同样严格', () => {
    expectStrict(CHARTER_UPDATE_SCHEMA.toJSONSchema(), 'charter')
  })

  it('PROJECT_DECISION_SCHEMA 的 required 覆盖全部 properties', () => {
    expectStrict(PROJECT_DECISION_SCHEMA.toJSONSchema(), 'project')
  })

  it('可选项给 null 时 parse 仍通过', () => {
    const parsed = TASK_DECISION_SCHEMA.parse({
      verdict: 'PASS',
      action: '正常流转',
      to_agent: null,
      cited_fact_ids: [],
      reason: 'ok',
      deviation_pattern: null,
      rewind_event_id: null,
    })
    expect(parsed.deviation_pattern).toBeUndefined()
    expect(parsed.rewind_event_id).toBeUndefined()
  })
})
