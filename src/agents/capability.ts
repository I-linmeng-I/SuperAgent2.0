/**
 * 能力面 → 工具集。
 * 设计见 docs/framework.md §4.4。
 *
 * 边界：只做「声明式能力面 → ToolSet」的转换。不创建会话、不发消息、
 * 不碰 SDK 客户端生命周期、不做权限判断。
 *
 * fail closed：角色未声明能力面时产出空集，绝不默认放开。
 */

import { ToolSet } from '@microsoft/copilot-sdk'

import { HarnessError } from '../domain/errors.js'

/**
 * 角色能力面声明。
 *
 * 三类工具分别产出 `builtin:<name>` / `custom:<name>` / `mcp:<name>`，
 * 顺序固定为 builtIn → custom → mcp，与声明顺序无关。
 */
export interface CapabilitySpec {
  /** 内建工具名，或 `*` 匹配全部内建工具。 */
  builtIn?: readonly string[]
  /** 自定义工具名，或 `*` 匹配全部自定义工具。 */
  custom?: readonly string[]
  /** MCP 工具线名，或 `*` 匹配全部 MCP 工具。 */
  mcp?: readonly string[]
}

/** 把声明逐项写入 ToolSet。声明非法时统一转成 `HarnessError`。 */
function fill(tools: ToolSet, spec: CapabilitySpec): void {
  try {
    if (spec.builtIn !== undefined) {
      tools.addBuiltIn(spec.builtIn)
    }
    if (spec.custom !== undefined) {
      for (const name of spec.custom) {
        tools.addCustom(name)
      }
    }
    if (spec.mcp !== undefined) {
      for (const name of spec.mcp) {
        tools.addMcp(name)
      }
    }
  } catch (error) {
    throw new HarnessError('invalid-options', '能力面声明非法', error)
  }
}

/**
 * 能力面 → `ToolSet`。
 *
 * `spec` 缺省（角色未声明能力面）时返回空集，即 fail closed。
 */
export function toToolSet(spec?: CapabilitySpec): ToolSet {
  const tools = new ToolSet()
  if (spec === undefined) return tools
  fill(tools, spec)
  return tools
}

/**
 * 能力面 → 工具过滤字符串数组，可直接作为 `SessionSpec.availableTools`。
 *
 * `spec` 缺省时返回空数组，与 `toToolSet(spec).toArray()` 恒等。
 */
export function toToolArray(spec?: CapabilitySpec): string[] {
  return toToolSet(spec).toArray()
}
