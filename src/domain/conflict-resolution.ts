/**
 * `conflict-resolution.md` 的纯类型与机械上限（零 IO）—— docs/orchestration.md §7.1。
 *
 * **工人在 worktree 里解决合并冲突后，自述「为了能提交动了哪些地方」。**
 * 用户点「批准合并」之前必须看到这段说明：否则工人为了消除冲突而乱改代码，
 * 用户无从发现，也就谈不上及时止损。
 */

/** 工人写冲突说明的文件名（worktree 根）；提交前删除，不进任务分支 */
export const CONFLICT_RESOLUTION_FILE_NAME = 'conflict-resolution.md'

/** 卡片里显示的字符上限：超长截断，避免把卡片撑爆 */
export const CONFLICT_RESOLUTION_MAX_CHARS = 2000
