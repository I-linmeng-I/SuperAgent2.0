/**
 * 更新源：**代码里的仓库坐标**，不落 `data/`、不进 `config`。
 *
 * 为什么放代码：`data/` 是 gitignore 的运行时目录，从 git 拉下来的人没有这一项；
 * 更新源是产品的分发属性，不是用户配置。
 *
 * 顺序固定：**先 GitHub，探测不通再 Gitee**。Gitee 只当回退源（可能忘了同步）。
 * 两个仓库都要公开；版本就是 Release 的 tag。
 */

export interface RepoRef {
  owner: string
  repo: string
}

export interface UpdateSource {
  github: RepoRef
  gitee: RepoRef
}

/** 当前发布仓。换仓库只改这里。 */
export const UPDATE_SOURCE: UpdateSource = {
  github: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
  gitee: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
}

export const GITHUB_API_BASE = 'https://api.github.com'
export const GITEE_API_BASE = 'https://gitee.com/api/v5'

export function githubLatestReleaseApiUrl(source: UpdateSource = UPDATE_SOURCE): string {
  return `${GITHUB_API_BASE}/repos/${encodeURIComponent(source.github.owner)}/${encodeURIComponent(source.github.repo)}/releases/latest`
}

export function giteeLatestReleaseApiUrl(source: UpdateSource = UPDATE_SOURCE): string {
  return `${GITEE_API_BASE}/repos/${encodeURIComponent(source.gitee.owner)}/${encodeURIComponent(source.gitee.repo)}/releases/latest`
}

/** Gitee 的源码归档（发 Release 时自动生成；tag 必须已经同步过去） */
export function giteeArchiveUrl(tag: string, source: UpdateSource = UPDATE_SOURCE): string {
  return `https://gitee.com/${encodeURIComponent(source.gitee.owner)}/${encodeURIComponent(source.gitee.repo)}/archive/refs/tags/${encodeURIComponent(tag)}.zip`
}

/** GitHub 的源码归档（zipball 接口挂掉时的直连地址） */
export function githubArchiveUrl(tag: string, source: UpdateSource = UPDATE_SOURCE): string {
  return `https://github.com/${encodeURIComponent(source.github.owner)}/${encodeURIComponent(source.github.repo)}/archive/refs/tags/${encodeURIComponent(tag)}.zip`
}
