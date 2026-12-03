/**
 * 手写结构化输出 schema（orchestration.md §6.1）。
 *
 * SDK 只要求 `toJSONSchema()` + `parse()`，不引 zod：
 * 依赖越少，schema 与解析的偏差越容易在一处看全。
 *
 * 边界：纯类型与纯函数，零 IO。
 */

import type { StructuredOutputSchema } from '../harness/types.js'
import { HarnessError } from '../domain/errors.js'

export interface ObjectSchemaInput<T> {
  /** 属性的 JSON Schema 片段（不含 `type: object` 外壳） */
  properties: Record<string, unknown>
  required: readonly string[]
  parse: (value: Record<string, unknown>) => T
  additionalProperties?: boolean
}

/**
 * 对象型 schema。
 *
 * `parse` 里做业务校验并抛 `HarnessError('invalid-options')`；
 * 调用方据此走「带错重试 1 次 → R2」的路径（§9.3）。
 */
export function objectSchema<T>(input: ObjectSchemaInput<T>): StructuredOutputSchema<T> {
  return {
    toJSONSchema() {
      return {
        type: 'object',
        properties: input.properties,
        required: [...input.required],
        additionalProperties: input.additionalProperties ?? false,
      }
    },
    parse(value: unknown): T {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new HarnessError('invalid-options', 'schema: expected a JSON object')
      }
      return input.parse(value as Record<string, unknown>)
    },
  }
}

export function str(
  value: unknown,
  field: string,
  opts: { maxChars?: number; allowEmpty?: boolean } = {},
): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid-options', `schema: "${field}" must be a string`)
  }
  const text = value.trim()
  if (!opts.allowEmpty && !text) {
    throw new HarnessError('invalid-options', `schema: "${field}" must be non-empty`)
  }
  if (opts.maxChars !== undefined && [...text].length > opts.maxChars) {
    // 代码层必须截断：schema 的 maxLength 未被强制（SP-07 未确认）
    return [...text].slice(0, opts.maxChars).join('')
  }
  return text
}

export function optionalStr(value: unknown, field: string, maxChars?: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  return str(value, field, { maxChars })
}

export function enumValue<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new HarnessError(
      'invalid-options',
      `schema: "${field}" must be one of ${allowed.join(' | ')}`,
    )
  }
  return value as T
}

export function strArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new HarnessError('invalid-options', `schema: "${field}" must be a string array`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}
