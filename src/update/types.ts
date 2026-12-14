/**
 * 一键更新的契约（只放类型，零 IO）。
 *
 * 检测 = 读 Release 的最新 tag（GitHub 优先，Gitee 回退）；安装 = 下它的源码归档 zip。
 * 不自己打包、不算 sha256、不做三段版本比较 —— tag 不同就是有新版本。
 */

/** 解析后的更新目标（一个 Release） */
export interface UpdateManifest {
  /** Release 原始 tag，例如 `v0.13.0` */
  tag: string
  /** 去掉 `v` 的版本，用来和「已安装 tag」做字符串比较 */
  version: string
  /** Release 正文（这版改了什么） */
  notes?: string
  /** 源码归档下载地址（GitHub zipball / Gitee 归档） */
  zipUrl: string
  /** 主源下载失败时试一次另一个源的同一 tag（Gitee 没同步 tag 就会 404） */
  fallbackZipUrl?: string
  /** 这次是从哪个源解析出来的 */
  source: 'github' | 'gitee'
}

export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'paused' | 'applying' | 'error'

/** 出错发生在哪一段：面板据此区分「检查失败」和「更新失败」 */
export type UpdateErrorStage = 'check' | 'download' | 'apply'

/** 面板右上角按钮与 `/api/update` 共用的一份视图 */
export interface UpdateView {
  /** 更新能力是否可用（当前恒为 true：更新源写在 `src/update/source.ts`，不由用户配置） */
  configured: boolean
  /** 本机版本（`package.json` 的 `version`；没有更新记录时用它当已安装 tag） */
  current: string
  /** 最新 Release 的版本（去 `v`） */
  latest?: string
  available: boolean
  notes?: string
  phase: UpdatePhase
  /** 已接收字节数；源码归档不给总长度时界面显示 MB */
  received: number
  total?: number
  error?: string
  /** 出错发生在哪一段（`phase === 'error'` 时才有意义） */
  errorStage?: UpdateErrorStage
  /** 最近一次检测完成的时间戳 */
  checkedAt?: number
}

/** 交给外部更新进程的落盘计划（`data/update/plan.json`） */
export interface ApplyPlan {
  /** 数据目录（日志、结果文件写在这里） */
  dataDir: string
  /** 安装目录（源码树根） */
  installDir: string
  /** 已解压、已按白名单过滤的新版本 */
  stagedDir: string
  /** 覆盖前的旧文件备份（回滚用） */
  backupDir: string
  /** 下载好的 zip（成功后删除） */
  zipPath: string
  fromVersion: string
  toVersion: string
  /** 目标 Release 的原始 tag；成功后写进 `state.json` 的 `installedTag` */
  toTag: string
  /** 面板端口：更新器用它探活 */
  port: number
  /** 当前进程 PID：更新器等它退出后再覆盖文件 */
  pid: number
  /** `package-lock.json` 变了才跑 npm install */
  needsInstall: boolean
  /** 新版本已经删掉的旧托管文件（相对路径）：复制新文件后删除，回滚时从备份恢复 */
  removedPaths: string[]
}

/** 面板依赖的最小更新能力（`UpdateService` 结构上满足它） */
export interface PanelUpdateController {
  view(): UpdateView
  /** `force` = 手动点按钮，绕过自动检查的 60 秒地板 */
  check(options?: { force?: boolean }): Promise<UpdateView>
  /** 开始 / 继续下载；下载完成后自动安装并重启 */
  start(): Promise<UpdateView>
  pause(): UpdateView
}
