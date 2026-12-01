# 01 · 完整播报卡（full · 每棒必发）

> **何时出现**：任意一轮工人产出交回时。`/verbose on` 或项目默认档。
> **谁产出**：`src/flows/render-card.ts` → `renderHandoffCard`，经 `Notifier.sendHandoff` 以
> `format: 'markdown'` 发出（飞书侧是 **post + md 元素**，不是卡片）。
> **结构**：工人正文 → `本轮修改` → `文件验证` / `命令验证` → `待办` → `风险` → `planner 判定`。
> **注意**：`<font color>` 在 post 里**不生效**（实测），只有 CardKit 卡片吃。
> 所以下文样例里那些 `<font color="#5fb862">` 标签在飞书上**看不到颜色**；
> 合并卡（`04-merge-card.md`）是真卡片，那里的同款标签才着色。两者共用 `render-card.ts` 同一批函数。

---

## [worker]

> 待你拍板：**Ping 走 A 还是 B？** 定了这条路，第 2 步才开得动。

先把 README 的「项目定位」补齐了，顺手把设置页的模型分组做出来当样例。工作流这步卡在一个岔口上：

| 路线 | 做法 | 代价 |
| --- | --- | --- |
| A | 每个任务用同一套固定工作流，planner 只在角色间派活 | 简单，但长任务会各走各的 |
| B | 按任务类型选工作流（新建／修改／排查），选错了才回退 | 灵活，得多维护一张映射表 |

我倾向 B，理由写进 README 了，但这条是产品取舍，我不替你定。

---

## 本轮修改

- **README.md** <font color="#5fb862">+31</font> <font color="#f78381">−8</font>

> 「项目定位」补了「不做什么」一节；「工作流」草稿写在文末，标了待确认。

- **assets.ts** `src/panel/` <font color="#5fb862">+120</font> <font color="#f78381">−8</font>

> 设置页新增「模型」分组，字段描述与默认值仍从 `src/config/defaults.ts` 取。

---

### 文件验证

- [X] `README.md`
- [X] `src/panel/assets.ts`

---

### 命令验证

**验证指令：`npm test`**

```cmd
 Test Files  91 passed (91)
      Tests  829 passed | 1 skipped (830)
   Duration  42.18s
```

- <font color="#5fb862">✔ 通过（exit 0）</font>

**验证指令：`npm run tsc`**

- <font color="#5fb862">✔ 通过（exit 0）</font>

---

## 待办

- [ ] **Ping 路线 A / B 未定** —— 阻塞第 2 步
- [ ] 工作流映射表还没建（等路线定了再做）
- [ ] 协作约定的第三条待你确认措辞
- [ ] 设置页「模型」分组还缺一次真机截图核对

## 风险

- ⚠️ 若最终选 B，现有的单工作流入口要改成分派器，改动面会比预期大。
- ⚠️ 本轮产出仅文档与设置页样例，没有业务功能，别按「已完工」理解。

---

**planner 判定：不确定** —— 工人产出在等用户在 A / B 间选择，下一棒须用户先回答。
