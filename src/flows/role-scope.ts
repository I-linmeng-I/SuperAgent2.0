/**
 * 多角色工作流的「本棒角色边界」（docs/orchestration.md §3 / §6）。
 *
 * 为什么需要：工作流里的自定义角色大多没有专属 `.md` 角色文件，执行轮会退回通用
 * 工人提示词——而工人提示词的本能是「按用户要求把活干完」。于是设计角色被用户一句
 * 「直接改代码」就一路把实现、测试全做了，下游 `coder` / `reviewer` 永远轮不到。
 *
 * 这里用第一人称 + 因果引导把角色在**本项目工作流里的位置**摊开：为什么分棒、
 * 本棒交付什么、做完交给谁、何时不写等待确认标记以让编排层顺利交接。
 * 纯函数、零 IO；工作流只有单角色时返回空串（通用默认流程不需要这层说明）。
 */

import type { WorkflowRole } from './lifecycle.js'

export interface RoleScopeInput {
  workflow: readonly WorkflowRole[]
  /** 本棒角色名（`charter.current_agent` 或入口角色） */
  role: string
  /** 初始化任务用固定剧本，不叠加工作流边界 */
  bootstrap?: boolean
}

function positionLabel(role: WorkflowRole): string {
  if (role.isEntry) return '入口角色（最先接手用户消息）'
  if (role.handsOffTo.length === 0) return '收尾角色（最后一棒）'
  return '中间角色'
}

/**
 * 渲染本棒角色边界；不适用时返回空串。
 *
 * 依据全部来自已有数据（`role` / `expectedOutput` / `handsOffTo`），不引入新配置。
 */
export function renderRoleScope(input: RoleScopeInput): string {
  if (input.bootstrap === true) return ''
  if (input.workflow.length <= 1) return ''

  const self = input.workflow.find((item) => item.role === input.role)
  if (!self) return ''

  const next = self.handsOffTo.filter((name) => name !== self.role)
  const duty = self.expectedOutput.trim() || '完成本角色对应的那一段产出'

  const lines = [
    '[本项目工作流 · 我在这一棒的位置]',
    `这个项目定好了多角色分工，让方案、实现、审查等阶段各司其职、彼此把关。我这一棒扮演「${self.role}」（${positionLabel(self)}），本棒的目标是：${duty}。`,
  ]

  if (next.length > 0) {
    lines.push(
      `本棒完成后，编排层会把任务交给下游角色「${next.join(' / ')}」继续。如果我顺手把下游的活也全干了，后面的实现与审查分工就会形同虚设，也容易在分工未对齐时把改动做乱。`,
      `因此我专注把「${self.role}」该交付的内容理清：若还有必须用户拍板的岔路，就把「在等用户确认什么」讲明白、停下来问；若用户已经拍板或直接要求推进到下游（如让方案角色直接改代码），我就把本角色该定死的要点整理清楚交出去，说明接下来交由「${next.join(' / ')}」接手 —— 用户已经拍板的事不必再问一遍，否则 planner 会按「清单里还有活等用户拍板」把棒停在我这里，下游角色接不到。`,
    )
  } else {
    lines.push(
      '我是这条工作流的最后一棒，没有下游角色；把本角色该做的审查或收尾工作做完、把结论对用户讲清即可。',
    )
  }

  return lines.join('\n')
}
