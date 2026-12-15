# 一键更新（面板右上角「更新并重启」）

分发侧说明书：更新从哪来、怎么发版、点下去发生什么。实现见 `src/update/`
（`source.ts` 定仓库、`index.ts` 检测与下载、`release-manifest.ts` 版本清单、
`apply.mjs` 覆盖、删除与回滚）。

## 更新源：GitHub 主，Gitee 回退

写在代码里：`src/update/source.ts`

```ts
export const UPDATE_SOURCE = {
  github: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
  gitee: { owner: 'I-linmeng-I', repo: 'SuperAgent2.0' },
}
```

- 随 git 走：**不落 `data/`，不进 `config`**（`data/` 是 gitignore 的运行时目录，
  从 git 拉下来的人没有那一项；更新源是分发属性，不是用户配置）。
- 顺序固定：**先探测 GitHub，探测不通再 Gitee**（Gitee 可能忘了同步，只当回退）。
- 换发布仓只改这里；两个仓库都要**公开**。

## 不区分安装方式

面板更新只有压缩包覆盖这一套，**不认 `.git`**：

- 安装目录是 clone 下来的、工作区还有未提交改动 —— 点更新照样下载归档、覆盖托管文件。
  不跑 `git pull`，不合并，不处理冲突，也不检查或提示用户提交 / 还原。
- 会用 git 的开发者自己用 git 更新，不走面板。
- `.git/` 不在覆盖白名单里，更新不会动它；白名单内的文件（`src/`、`README.md` 等）
  按新版覆盖，和解压安装一视同仁。

## 发版：只发 Release，不用自己打包

更新包就是 Release **自动生成的源码归档**（GitHub 的 zipball / Gitee 的
`archive/refs/tags/<tag>.zip`），代码从仓库里直接取，不需要 zip、不需要 `.sha256`、
不需要往 Release 传附件。

版本清单 `update-manifest.json`（仓库根，路径 → sha256）由 `npm run release` 生成，
提交进 git，随源码归档一起下发 —— 客户端靠它算出「这一版删了哪些旧文件」。
**忘了跑 `npm run release` 就别发版**，清单过期会导致该删的旧文件残留。

1. 改 `package.json` 的 `version`（推荐和 tag 对齐，例如 `0.13.0`）。
2. 跑 `npm run release`，生成 `update-manifest.json`，一起提交。
3. 打 tag：`git tag v0.13.0 && git push origin v0.13.0`。
4. GitHub → Releases → **Draft a new release** → 选这个 tag → 正文写「这版改了什么」
   → 发布。**不用上传任何附件。**
5. （可选，回退用）把同一个 tag 推到 Gitee，并在 Gitee 也发一个 Release
   （正文可留空）。不同步的话，GitHub 不通时就没有回退源。

更新说明只写在 Release 正文里，不再作为打包命令的参数。

## 客户端怎么判断

| 步骤 | 行为 |
| --- | --- |
| 探测 | 先 `GET https://api.github.com/repos/.../releases/latest` |
| GitHub 不通 | 网络错误 / 超时 / 5xx / 403（限流）→ 改用 Gitee 的 latest |
| GitHub 返回 404 | 当作「还没发 Release」= 没有更新，**不回退**（避免拿 Gitee 旧版本冒充） |
| 版本判断 | tag 去掉 `v` 与已安装 tag 做**字符串比较**，不同就是有更新；不做三段版本比较 |
| 已安装 tag | `data/update/state.json` 的 `installedTag`；没有就用 `package.json` 的 `version` |
| Gitee 落后 | GitHub 正常时记下最新 tag（`knownLatestTag`）；GitHub 连不上而 Gitee 的 tag 与它不一致 → 不提供更新，**不降级** |
| 安装前 | **再探测一次**源；下载失败再用另一个源的同一 tag 归档重试 |

## 按钮的交互反馈

- **hover**：描边和底色变强调色，`transition` 淡入；按下时下沉 1px 并加亮（`.gear:hover` / `button.gear:active`）。
- **点击「↑ 检查更新」**：当场变成「检查更新…」；查完不论结果都给 3 秒回执 ——
  没有新版本是绿字 **「✓ 已是最新」**，有新版本是 **「✓ 发现新版 v0.79.0」**，3 秒后各自恢复
  （「↑ 检查更新」/「↑ 更新并重启」）。检查失败变「检查失败 · 点击重试」。
  - 回执**必须覆盖「有新版」这一支**：只给「已是最新」做回执的话，绝大多数时候（本机永远落后于
    Release）按钮从「检查更新…」直接跳到「↑ 更新并重启」，用户会以为点了没反应。
- 回执只在**手动点按钮**时出现；打开面板的自动检查不弹回执，避免每次进来都闪一下。
- **点击「↑ 更新并重启」**：按钮立刻变「准备下载…」（探测更新源要几秒），
  顶栏下方同时出现流动的进度条；真正开始收字节后变 **「下载中（42%）（点击暂停）」**。
- **进度条**（顶栏下方，下载 / 暂停 / 安装时出现）：
  - 有总长度 → 按字节算百分比，条按比例填充，右侧写「正在下载 v0.79.0 · 42%（10.2 MB / 24.0 MB）」。
  - 没有总长度（GitHub / Gitee 的源码归档都是 chunked）→ 条以流动的不确定态滚动，右侧写已下载字节数，
    按钮写「下载中（10.2 MB）（点击暂停）」。**不编造百分比。**
  - 暂停 → 条变黄并停住，按钮「已暂停（42%）（点击继续）」；安装 → 条拉满，按钮「安装中，即将重启…」。

## 更新流程（点一次按钮走完）

1. 点「↑ 更新并重启」→ 按钮变「准备下载…」，先探测源；然后下载源码归档到 `data/update/download/`。
   顶栏下方进度条随字节推进（有总长度给百分比，没有给已下载 MB），按钮写「下载中（…）」。
2. 再点一次 = 暂停；继续时从头下载（GitHub / Gitee 的归档都**不支持 Range**）。
3. 下载完 → 解压到 `data/update/staged/`（**剥掉归档外层目录**，只留白名单文件）。
4. 比对安装目录的旧 `update-manifest.json` 与解压出的新清单，算出 `removedPaths`
   （旧清单有、新清单没有、安装目录里的文件 sha256 仍与旧清单一致、且不在本次 staged 里）。
   任一清单缺失就不删（首次更新、或发版忘了跑 `npm run release`）。
5. 备份当前文件到 `data/update/backup/<旧>-<新>-<时间>/`（含旧清单，回滚靠它恢复被删文件）。
6. 写 `data/update/plan.json`，关停服务并**退出当前进程**。
7. 独立更新进程（`data/update/apply-<版本>.mjs`）：等旧进程退出 → 覆盖文件 →
   删除 `removedPaths` 里的旧文件（并收走空目录）→ `package-lock.json` 变了才 `npm install` →
   拉起新版本 → 探活 `/api/state`。
8. 成功：写 `installedTag`、清理临时文件，页面自动刷新；失败：整套回滚（含把被删的旧文件从备份恢复）并拉起旧版本。

用户数据全程不动：`data/`、`node_modules/`、`.git/` 以及用户自己放进去的文件都不在覆盖范围。

## 覆盖范围

`UPDATE_MANAGED_PATHS`（`src/update/paths.ts`）—— 只有这些会被替换：

```
src/  tests/  docs/
package.json  package-lock.json  tsconfig.json  vitest.config.ts
start(windows用户点击这个运行).bat  start.sh  start(MacOS用户点击这个运行).command
start.bat  start.command  README.md  LICENSE  AGENTS.md
update-manifest.json
```

`start.bat` / `start.command` 是改名前的旧名，仍留在白名单里，只为清理旧安装的残留文件。

`docs/private/` 即使在这些目录下也不打包、不覆盖。
更新做**覆盖、新增，以及按清单删除**：旧清单里有、新清单里没有、且本地内容仍与旧清单
sha256 一致（用户没改过）的托管文件会被删掉；用户改过的、`data/` 下的、白名单外的都不动。

## 检测时机与限流

- 每次打开面板、每次开新任务、手动点按钮各查一次。
- 自动检查有 **60 秒地板**（手动点带 `force`，不受限）。
- GitHub / Gitee 未登录接口都是 **60 次/小时**；GitHub 被限流（403）会自动回退 Gitee。
- 有新版推一条飞书到**默认项目的群**，同一个 tag 只推一次。

## 排错

| 现象 | 原因 |
| --- | --- |
| 一直「已是最新」 | GitHub 上没有 Release（404 被当作没有更新）；或 tag 和已安装 tag 相同 |
| 「检查失败」两个源都连不上 | 网络问题；GitHub 被墙且 Gitee 也没配 Release |
| 「更新源在检测后换了一个版本」 | 检查后 GitHub 掉线、Gitee 是另一个版本；重新检查即可 |
| 「Gitee 上的版本落后于已知最新」 | Gitee 忘了同步；GitHub 恢复后会自动恢复正常，不会给你降级 |
| 下载失败换备用源 | GitHub 的 codeload 不通时会自动试 Gitee 的同 tag 归档 |
| 「源码归档里没有可覆盖的文件」 | tag 指错了分支/仓库，或 Release 不是这个仓库的 |
| 更新后窗口关了、服务还在 | 预期行为：更新器在后台拉起新版本，日志在 `data/update/app.log` |
| 新版本起不来 | 自动回滚到旧版本；看 `data/update/apply-<版本>.log` |
| 更新后仓库里删掉的旧文件还在 | 发版忘了跑 `npm run release` 提交 `update-manifest.json`，或旧安装里没有旧清单（首次更新不删） |
| 更新后用户改过的托管文件被删了？ | 不会：本地内容与旧清单 sha256 不一致的文件不删 |

## 你要提供什么

1. GitHub 仓库公开、能发 Release（已有）。
2. （回退用）Gitee 仓库公开、同步 tag 并发 Release（已有仓库，按需同步）。
3. 每次发版：bump 版本 → `npm run release` 并提交 `update-manifest.json` → 打 tag →
   在 Release 正文写更新说明。
