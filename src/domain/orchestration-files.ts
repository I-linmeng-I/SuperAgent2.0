/**
 * 编排层自己的中间文件清单（零 IO、零依赖业务概念）。
 *
 * **为什么单独抽出来**：`gates.json` / `artifacts.json` / `changes.json` /
 * `status.json` / `service.json` / `conflict-resolution.md` 是工人按约定写在
 * worktree 根的通信文件，它们不是「本轮修改」。
 * 原来只有 `git_diff` 门禁记得排除它们（否则工人一写就自己撞自己的门禁），而
 * **播报卡与合并卡的 `## 本轮修改` 没有排除** —— 用户看到的是：
 *
 * ```
 * - **changes.json**  +8 −0
 * - **gates.json**  +14 −0
 * - **status.json**  +11 −0
 * - **service.json**  +6 −0
 * - **src/panel/assets.ts**  +42 −3
 * ```
 *
 * 这几个文件是编排噪声，真正被改的代码被挤到最下面。判定口径必须**一处定义、
 * 多处引用**，否则下次再加一种中间文件又得挨个补 —— `status.json` 就是这么
 * 漏掉一次、又在真实卡片上露出来的。
 */

import { ARTIFACTS_FILE_NAME } from './artifacts.js'
import { CHANGES_FILE_NAME } from './changes.js'
import { CONFLICT_RESOLUTION_FILE_NAME } from './conflict-resolution.js'
import { GATES_FILE_NAME } from './gates.js'
import { SERVICE_FILE_NAME } from './service.js'
import { STATUS_FILE_NAME } from './status.js'

/** worktree 根上的编排中间文件名（恒为根级，不含目录） */
export const ORCHESTRATION_FILE_NAMES: readonly string[] = [
  GATES_FILE_NAME,
  ARTIFACTS_FILE_NAME,
  CHANGES_FILE_NAME,
  STATUS_FILE_NAME,
  SERVICE_FILE_NAME,
  CONFLICT_RESOLUTION_FILE_NAME,
]

/**
 * 该路径是否是编排中间文件。
 *
 * 只认 worktree **根级**同名文件 —— 与 `git_diff` 门禁的原判定保持一致：工人如果
 * 把 `changes.json` 放进子目录，那是他真在写的业务文件，不该被吞掉。
 */
export function isOrchestrationFile(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return ORCHESTRATION_FILE_NAMES.includes(normalized)
}
