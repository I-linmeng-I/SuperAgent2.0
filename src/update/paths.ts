/**
 * 更新包的覆盖范围（运行时解压过滤的唯一来源）。
 *
 * 只覆盖程序自身的文件；`data/`（项目配置、记忆、任务）、`node_modules/`、`.git/`
 * 和用户自己放进去的东西一律不动 —— 更新失败也不该弄丢用户数据。
 *
 * 注意：Release 的源码归档里没有 `node_modules/` 和 `data/`（都被 gitignore），
 * 所以这里只列仓库里的程序路径。
 */

/** 允许被更新包覆盖的顶层路径 */
export const UPDATE_MANAGED_PATHS = [
  'src',
  'tests',
  'docs',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vitest.config.ts',
  'start(windows用户点击这个运行).bat',
  'start.sh',
  'start(MacOS用户点击这个运行).command',
  // 旧的英文名保留：旧安装里若还留着它们，仍能被备份、清理
  'start.bat',
  'start.command',
  'README.md',
  'LICENSE',
  'AGENTS.md',
  'update-manifest.json',
] as const

/** 在被管路径里也不打包的子路径（私人草稿等） */
export const UPDATE_IGNORED_SUBPATHS = ['docs/private'] as const

/** 判断一个 zip 内相对路径（`/` 分隔）是否允许覆盖 */
export function isUpdatablePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false
  if (normalized.split('/').includes('..')) return false
  if (UPDATE_IGNORED_SUBPATHS.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
    return false
  }
  const top = normalized.split('/')[0] ?? ''
  return (UPDATE_MANAGED_PATHS as readonly string[]).includes(top)
}
