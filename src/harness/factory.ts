/**
 * 执行层客户端工厂：按 `HarnessKind` 构造对应的 `HarnessClient`。
 */

import { HarnessError, type HarnessClient, type HarnessClientOptions, type HarnessKind } from './types.js'
import { createHarnessClient as createCopilotClient } from './copilot/index.js'
import { createZCodeClient } from './zcode/index.js'
import { createCodexClient } from './codex/index.js'
import { createAntigravityClient } from './antigravity/index.js'

export const SUPPORTED_HARNESSES: readonly HarnessKind[] = ['copilot', 'zcode', 'codex', 'antigravity']

export function isHarnessKind(value: unknown): value is HarnessKind {
  return value === 'copilot' || value === 'zcode' || value === 'codex' || value === 'antigravity'
}

export function createHarnessClientByKind(
  kind: HarnessKind,
  options: HarnessClientOptions,
): HarnessClient {
  if (kind === 'copilot') return createCopilotClient(options)
  if (kind === 'zcode') return createZCodeClient(options)
  if (kind === 'codex') return createCodexClient(options)
  if (kind === 'antigravity') return createAntigravityClient(options)
  throw new HarnessError('invalid-options', `不支持的 harness 类型: ${String(kind)}`)
}
