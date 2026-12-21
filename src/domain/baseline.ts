/**
 * 基线分支有远端未拉取提交时的用户提示。
 *
 * 2026-12-21 定案：编排层不替用户拉取或解决远端基线，只把事实明确暴露出来，
 * 由用户自己在原始仓库处理。
 */
export function remoteUnpulledWarning(baseBranch: string, count: number): string {
  return `基线分支 \`${baseBranch}\` 有 ${count} 个远端未拉取提交（origin/${baseBranch}）。本次合并只基于本地 \`${baseBranch}\`，不会自动拉取或合并远端提交；请自行在原始仓库拉取并处理可能的冲突。`
}
