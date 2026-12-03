/**
 * `artifacts.json` 的纯类型与机械上限（零 IO）—— 产物回传通道。
 *
 * 与 `gates.json` 同一套分工：
 * - 工人（唯一看得见 worktree 的角色）只**声明**这一棒交付了哪些文件；
 * - 代码做机械校验（路径、大小、类型）；
 * - 编排层在**每一棒结束**时就发送到飞书 —— 工人自己不发消息。
 *
 * 为什么每棒就发、不等合并：用户要靠截图随时确认工人干到哪了，等到结单
 * 就只能看到结果。安全边界靠机械校验（worktree 内相对路径 + 大小上限），
 * 工人推不出仓库里的任意文件，也推不出 worktree 之外的东西。
 */

/** 工人写产物清单的文件名（worktree 根）；`git_diff` 判定时恒排除它 */
export const ARTIFACTS_FILE_NAME = 'artifacts.json'

/** 交付通道：`image` 走飞书图片（内联预览），`file` 走飞书文件 */
export type ArtifactKind = 'file' | 'image'

/**
 * 机械上限（防呆）。
 *
 * `maxFileBytes` 取飞书 `im/v1/files` 单次上传上限（30MB）：
 * 超了必然发送失败，与其发到一半报错，不如在读取阶段就丢掉并记问题。
 */
export const ARTIFACTS_FILE_LIMITS = {
  /** 单个任务最多回传几个产物 */
  maxItems: 8,
  /** 单个文件上限（字节） */
  maxFileBytes: 30 * 1024 * 1024,
  /** 记问题的条数上限，防止一个大文件刷爆流水 */
  maxProblems: 12,
} as const

/** 走飞书图片通道的扩展名（小写，含点） */
export const IMAGE_EXTENSIONS: readonly string[] = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
]
