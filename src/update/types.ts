/**
 * 一键更新的契约（只放类型，零 IO）。
 *
 * 「检测」与「安装」解耦：检测只看服务器上的版本清单（`latest.json`），
 * 安装一律走整包 zip —— 解压安装的目录没有 `.git`，git 提交比对靠不住。
 */

/** 更新清单（服务器上的 `latest.json`） */
export interface UpdateManifest {
  /** 版本号，与 `package.json` 的 `version` 同格式（三段数字，可带 `v` 前缀） */
  version: string
  /** 更新说明，纯文本，面板上作为 tooltip / 飞书推送正文 */
  notes?: string
  /** 发布时间（ISO 8601），只用于展示 */
  publishedAt?: string
  /** 整包 zip。`url` 可相对清单地址；`sha256` 必填（防止半包 / CDN 串包） */
  package: {
    url: string
    sha256: string
    size?: number
  }
}

export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'paused' | 'applying' | 'error'

/** 出错发生在哪一段：面板据此区分「检查失败」和「更新失败」 */
export type UpdateErrorStage = 'check' | 'download' | 'apply'

/** 面板右上角按钮与 `/api/update` 共用的一份视图 */
export interface UpdateView {
  /** 有没有配置清单地址（没配 = 面板不显示更新按钮） */
  configured: boolean
  /** 本机版本（`package.json` 的 `version`） */
  current: string
  latest?: string
  available: boolean
  notes?: string
  publishedAt?: string
  phase: UpdatePhase
  /** 已接收字节数（暂停后保留，续传从它开始） */
  received: number
  /** 总字节数；服务器没给且清单没写时缺省 */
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
  /** 面板端口：更新器用它探活 */
  port: number
  /** 当前进程 PID：更新器等它退出后再覆盖文件 */
  pid: number
  /** `package.json` / `package-lock.json` 变了才跑 npm install */
  needsInstall: boolean
}

/** 面板依赖的最小更新能力（`UpdateService` 结构上满足它） */
export interface PanelUpdateController {
  view(): UpdateView
  check(): Promise<UpdateView>
  /** 开始 / 继续下载；下载完成后自动安装并重启 */
  start(): Promise<UpdateView>
  pause(): UpdateView
}
