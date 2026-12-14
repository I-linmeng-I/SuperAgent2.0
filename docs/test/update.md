# 一键更新 · 测试清单与证据

实现：[`src/update/`](../src/update/)；分发侧说明：[docs/update.md](../update.md)。

## 自动化用例

命令：

```bash
npx vitest run tests/update tests/panel/update-route.test.ts
```

| 编号 | 用例 | 位置 | 验的是什么 |
| :--- | :--- | :--- | :--- |
| UPD-01 | 三段版本比较 / `v` 前缀 / 不可解析版本不误报 | `tests/update/manifest.test.ts` | 检测只在新版本更大时成立 |
| UPD-02 | 清单解析：缺 `version` / `url` / `sha256` 都拒绝 | 同上 | 半截清单不会被当成更新 |
| UPD-03 | 相对包地址按清单地址解析，非 http(s) 拒绝 | 同上 | 分发目录可整体搬家 |
| UPD-04 | 覆盖白名单：`data/`、`node_modules/`、`.git/`、`../`、`docs/private` 全拒绝 | 同上 | 更新不会碰用户数据 |
| UPD-05 | 检测到新版、视图可用、同一版本只推一次飞书（落 `state.json`） | `tests/update/service.test.ts` | 检测 + 防刷屏 |
| UPD-06 | 版本相同 / 更旧时 `available=false` | 同上 | 不误报 |
| UPD-07 | 没配清单地址时 `configured=false` | 同上 | 面板隐藏按钮 |
| UPD-08 | 下载 → 校验 → 解压（只留白名单）→ 备份 → 写 plan → 拉起更新器 → 退出 | 同上 | 一键更新的完整前半程 |
| UPD-09 | 下载中途暂停，字节数停在断点；再点继续走 `Range` 续传 | 同上 | 「再点一次暂停」 |
| UPD-10 | `sha256` 不一致：删包、报错、不安装 | 同上 | 坏包不会装进安装目录 |
| UPD-11 | 更新器覆盖成功：新文件生效、`data/` 不动、临时文件清理、结果写 `result.json` | `tests/update/apply.test.ts` | 安装后半程 |
| UPD-12 | 新版本探活失败 → 还原备份、删掉新增文件、把旧版本拉起来 | 同上 | 回滚 |
| UPD-13 | 旧进程 60 秒没退出 → 拒绝覆盖任何文件 | 同上 | 不在文件被占用时硬写 |
| UPD-14 | `/api/update` 读视图；`check/start/pause` 各走各的 | `tests/panel/update-route.test.ts` | 面板接口 |
| UPD-15 | 错误方法 405；数据源没接更新能力 501 | 同上 | 缺能力时前端可降级 |
| UPD-16 | 页面含更新按钮；`PANEL_JS` 能被真正解析 | 同上 | 面板脚本是一整段字符串，坏引号只有解析时才暴露 |
| UPD-17 | 清单拉取失败标成「检查失败」（`errorStage=check`），不冒充更新失败 | `tests/update/service.test.ts` | 按钮文案与重试动作对得上 |

## 实跑证据

**目标用例（2026-12-14）**

```
✓ tests/update/manifest.test.ts (7 tests)
✓ tests/update/apply.test.ts (3 tests)
✓ tests/panel/update-route.test.ts (4 tests)
✓ tests/update/service.test.ts (7 tests)
Test Files  4 passed (4)
     Tests  21 passed (21)
```

**离线全量（排除 `tests/live`）**

```
npx vitest run --exclude "tests/live/**"
Test Files  169 passed (169)
     Tests  1632 passed | 1 skipped (1633)
```

**类型检查**

```
npm run typecheck   # 退出码 0
```

**发版脚本**

```
npm run release -- "验证发版脚本"
版本：0.12.13（529 个文件，4553.5 KB）
release/superagent-0.12.13.zip
release/latest.json   # version / sha256 / size / notes 齐全
```

zip 实测不含 `data/`、`node_modules/`、`docs/private/`、`release/`；含 `src/update/*`。

**启动命令**

```
node --import tsx -e "import('./src/update/index.ts').then(...)"
tsx loader ok: function
```

更新器用 `node --import tsx src/index.ts` 拉起新版本，这条已单独验证 loader 可用。

## 未验证 / 环境限制

- **真实换机更新没跑**：`npm test` 会带上 `tests/live`，其中 3 个文件要读 `data/config.json`；
  worktree 里没有这份配置，报 `ConfigNotInitializedError`。与本改动无关，离线全量已单独跑绿。
- **真实服务器下载没跑**：测试用的是假 `fetch`（含 `Range` 分支）。真实 nginx / 对象存储的
  `Range` 行为需上线前实测一次。
- **Windows 上覆盖运行中文件**：单元测试走的是假进程退出；真实场景由更新器等 PID 消失后
  再复制（带 `EBUSY` 重试），需在一次真机更新里确认。
