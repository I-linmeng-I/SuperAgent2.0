/**
 * MCP server 清单与「本会话禁用哪些」的确定性计算。
 *
 * 背景（`docs/test/harness-byok.md`）：`~/.copilot/mcp-config.json` 里任何一个
 * **握手卡住**的 stdio server 会让**每次建会话**多等约 60 秒。而 `mcp.servers = {}`
 * **拦不住**发现来的 server，只有 `mcp.disabledServers` 真的生效 —— 所以「启用白名单」
 * 一律翻译成「禁用补集」。
 *
 * 政策（2026-11-30 用户定）：
 * - `router` / `planner` / `memory`：**全禁**。它们的输入全部由交接包注入，不需要工具面。
 * - `worker`：按 `workerMcpServers` 白名单启用；`undefined` = 除全局禁用外全部启用。
 *
 * 边界：`listMcpServers` 是唯一 IO（一次 `rpc.mcp.discover`，不建会话、无副作用）；
 * 其余是纯函数。
 */

import { HarnessError } from '../domain/errors.js'
import type { HarnessClient } from './types.js'

/** 会话角色（与 `harness/router.ts` 的 `RuntimeRole` 一致；此处不 import 上层） */
export type McpRole = 'router' | 'planner' | 'worker' | 'memory'

/** 包工头与记忆归纳：MCP 恒为全禁 */
export const MCP_FORBIDDEN_ROLES: ReadonlySet<McpRole> = new Set<McpRole>([
  'router',
  'planner',
  'memory',
])

/**
 * 清单拿不到时，包工头的「全禁」退化为「只禁全局名单」—— 等于边界失效。
 * 这类角色宁可拒绝开工，也不静默放行。
 */
export function assertManagerMcpGuarded(input: {
  role: string
  degraded: boolean
  error?: string
}): void {
  if (!input.degraded) return
  if (!MCP_FORBIDDEN_ROLES.has(input.role as McpRole)) return
  throw new HarnessError(
    'runtime',
    `MCP 清单获取失败（${input.error ?? '未知原因'}），${input.role} 的 MCP 无法全禁，拒绝启动会话`,
  )
}

export interface McpServerEntry {
  /** 配置键（`~/.copilot/mcp-config.json` 里的名字） */
  name: string
  /** 配置来源：user / workspace / plugin / builtin / managed */
  source?: string
  type?: string
  enabled?: boolean
}

/** 读一次 MCP 清单（用户 + workspace + 插件 + 内建），不建会话、不启动 server */
export async function listMcpServers(client: HarnessClient): Promise<McpServerEntry[]> {
  const result = await client.listMcpServers()
  return result.map((entry) => ({ ...entry }))
}

/**
 * 算出本会话要禁用的 server 名。
 *
 * @param role          会话角色
 * @param all           发现到的全部 server 名（`router`/`planner`/`memory` 要全禁它们）
 * @param workerEnabled 工人白名单；`undefined` = 不清洗（只叠加全局禁用），`[]` = 全禁
 * @param globallyDisabled 所有会话统一禁用（握手卡死的那类）
 */
export function disabledServersFor(input: {
  role: McpRole
  all: readonly string[]
  workerEnabled?: readonly string[]
  globallyDisabled?: readonly string[]
}): string[] {
  const global = new Set((input.globallyDisabled ?? []).map((name) => name.trim()).filter(Boolean))

  if (MCP_FORBIDDEN_ROLES.has(input.role)) {
    // 包工头：发现到的全部 + 全局禁用。枚举不出来时至少保住全局禁用。
    const disabled = new Set(global)
    for (const name of input.all) {
      const trimmed = name.trim()
      if (trimmed) disabled.add(trimmed)
    }
    return [...disabled].sort()
  }

  // 工人：白名单外的全部禁用。`undefined` = 不按名字清洗，只叠加全局禁用。
  if (input.workerEnabled === undefined) return [...global].sort()

  const allowed = new Set(input.workerEnabled.map((name) => name.trim()).filter(Boolean))
  const disabled = new Set(global)
  for (const name of input.all) {
    const trimmed = name.trim()
    if (trimmed && !allowed.has(trimmed)) disabled.add(trimmed)
  }
  // 白名单里但发现不到的：也禁掉，免得名写错时静默全开
  for (const name of allowed) {
    if (!input.all.some((item) => item.trim() === name)) disabled.add(name)
  }
  return [...disabled].sort()
}
