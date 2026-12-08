# 项目模型选择框错位（测试记录）

被测对象：项目编辑与新建弹窗中，各 agent 的模型选择。

原先使用 `<input list>` / `datalist` 显示原生建议弹层；弹层在弹窗滚动布局中可能与输入框脱离。模型 ID 必须已登记，改为原生 `<select>` 与现有服务端校验保持一致。按 Harness 切换选项时保留当前值；编辑时遇到不在可选清单中的旧值，也不会自动覆盖。

## 离线验证

| 文件 | 覆盖 | 状态 |
| --- | --- | --- |
| `tests/panel/server.test.ts` | `/app.js` 提供模型选项构建逻辑，且不再生成 `datalist` | 已验证 |
| `tests/panel/` | 面板完整回归套件 | 已验证 |

运行：

```powershell
npm test -- tests/panel
npm run typecheck
```

真实运行结果（2026-12-08）：

```text
Test Files  14 passed (14)
Tests       165 passed (165)

npm run typecheck
tsc --noEmit  （exit 0）
```

## 浏览器预览验证

使用 `npx tsx src/panel/dev-preview.ts` 打开编辑与新建弹窗：模型栏均渲染为与模型列对齐的选择框；选择模型后值更新；页面中 `datalist` 数量为 0。仅使用预览假数据，没有保存或改动项目配置。
