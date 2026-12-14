# 一键更新（面板右上角「更新并重启」）

本篇是**分发侧**的说明书：服务器上放什么、清单怎么写、用户端怎么配、更新时动了哪些文件。
实现见 `src/update/`（`index.ts` 检测与下载、`apply.mjs` 覆盖与回滚）。

## 为什么是版本号，不是 git

- 不少用户是解压安装的，目录里根本没有 `.git`。
- 就算有 `.git`，国内拉 GitHub 经常超时，检测会时灵时不灵。
- 用户可能改过安装目录里的文件，commit 比对分不清「有新版本」和「本地有改动」。

所以**检测只看版本号**，安装**只用整包 zip**（一份包跨平台，不维护增量）。
git 的提交信息只作为发版时的追溯，不参与客户端判断。

## 服务器上放什么

一个目录、两个文件，放在一起：

```
/你的目录/
├─ latest.json                    # 版本清单（客户端只读它）
└─ superagent-0.13.0.zip          # 整包（清单里用相对地址引用）
```

用静态文件服务即可（nginx / Caddy / 对象存储都行），要求：

| 要求 | 说明 |
| --- | --- |
| `GET` 返回 200 | 清单 `content-type` 建议 `application/json` |
| 支持 `Range`（可选） | 支持就能断点续传；不支持也能用，暂停后继续会从头下 |
| HTTPS（建议） | 客户端按 Node 默认校验证书，不要用自签证书 |

> 不要给下载地址加需要交互的鉴权（登录页、验证码）：客户端是程序在拉取。
> 想控制访问就换一个不好猜的文件名，或放在内网 / 带 token 的固定路径里。

## 版本清单（`latest.json`）

```json
{
  "version": "0.13.0",
  "publishedAt": "2026-12-15T10:00:00.000Z",
  "notes": "修了什么（纯文本，会显示在按钮提示和飞书推送里）",
  "package": {
    "url": "superagent-0.13.0.zip",
    "sha256": "整包 zip 的 sha256（64 位十六进制，必填）",
    "size": 1234567
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `version` | 是 | 与 `package.json` 的 `version` 同格式；客户端做三段数字比较 |
| `package.url` | 是 | 可写相对地址（相对清单地址），也可写完整 `http(s)://` |
| `package.sha256` | 是 | 下载后校验；不一致直接删包并报错，不会装半个 |
| `package.size` | 否 | 有它进度条更准 |
| `notes` / `publishedAt` | 否 | 只用于展示 / 推送 |

## 发版

```bash
# 1. 先改 package.json 的 version（客户端只认这个）
# 2. 打包含清单
npm run release -- "这版改了什么"
```

> 更新说明也可以写成 `npm run release -- --notes="这版改了什么"`；位置参数最稳，
> 因为 npm 会把不认识的 `--xxx` 当成自己的配置吞掉。

产出在 `release/`：

```
release/superagent-0.13.0.zip
release/latest.json
```

把这两个文件**一起**传到服务器同一目录，覆盖旧的 `latest.json` 即可。
打包范围与运行时解压白名单共用 `src/update/paths.ts`，不会出现「打包了却被客户端忽略」。

## 用户端配置

设置页「全局 → 更新清单地址」填完整 URL，或直接改 `data/config.json`：

```json
{
  "update": {
    "manifestUrl": "https://dl.example.com/superagent/latest.json"
  }
}
```

留空 = 关闭更新检测，面板不显示更新按钮。改完立即生效，不需要重启进程。

## 检测时机

- **每次打开面板**：页面加载后异步查一次。
- **每次开新任务**：建单成功后异步查一次（不拖住建单）。
- **手动**：点按钮再查一次。

有新版时推一条飞书给**默认项目的群**（没配群就不推）；同一个版本只推一次
（记录在 `data/update/state.json`）。

## 更新流程（点一次按钮走完）

1. 点「↑ 更新并重启」→ 下载到 `data/update/download/`。
2. 再点一次 = 暂停；暂停后再点 = 从断点续传。
3. 下载完成 → 校验 `sha256` → 解压到 `data/update/staged/`（**只放白名单内的文件**）。
4. 把当前要覆盖的文件备份到 `data/update/backup/<旧版本>-<新版本>-<时间>/`。
5. 写出 `data/update/plan.json`，关停服务并**退出当前进程**。
6. 独立更新进程（`data/update/apply-<版本>.mjs`）接管：
   等旧进程退出 → 覆盖文件 → `package.json` / `package-lock.json` 变了才跑 `npm install`
   → 拉起新版本 → 探活 `/api/state`。
7. 探活成功：清理暂存与备份；页面自动刷新。
   失败：回滚旧文件、必要时重装依赖、把旧版本拉起来，结果写进
   `data/update/result.json`。

用户数据全程不动：`data/`、`node_modules/`、`.git/` 以及用户自己放进去的文件都不在覆盖范围。

## 覆盖范围

`UPDATE_MANAGED_PATHS`（`src/update/paths.ts`）—— 只有这些会被替换：

```
src/  tests/  docs/  scripts/
package.json  package-lock.json  tsconfig.json  vitest.config.ts
start.bat  start.sh  start.command  README.md  LICENSE  AGENTS.md
```

`docs/private/` 即使在这些目录下也不打包、不覆盖。

更新只做**覆盖与新增**，不删除旧文件：新版本不再引用的文件会留在原地（不影响运行，
手工清理即可）。

## 排错

| 位置 | 看什么 |
| --- | --- |
| `data/update/apply-<版本>.log` | 覆盖 / 安装 / 启动 / 探活的每一步 |
| `data/update/result.json` | 最近一次结果：`ok` / `rolled-back` / `failed` |
| `data/update/app.log` | 更新后新进程的 stdout / stderr |
| `data/logs/app.log` | 程序自己的结构化日志 |

常见情况：

- **按钮不出现**：`manifestUrl` 没配或不是 `http(s)`。
- **一直「更新失败」**：清单拉不到（域名 / 证书 / 路径 404）或 `sha256` 对不上。
- **更新后窗口关了、服务还在**：这是预期行为 —— 更新器在后台把新版本拉起来，
  日志在 `data/update/app.log`。要停就在任务管理器里结束 node，或重启机器后再用
  `start.bat` 启动。
- **git clone 的安装目录**：有未提交改动时面板会拒绝更新（避免覆盖）。开发机请用
  `git pull`；走面板更新会把工作区变成「一堆未提交改动」。
- **依赖装不上**：`npm install` 失败会自动回滚到旧版本并写日志；检查 npm registry
  连通性后再试。
