/**
 * 面板静态资源（内联为 TS 字符串）。
 *
 * 理由：`tsconfig` 的 `rootDir` 是 `src`，`tsc` 不会把非 TS 资源复制到 `dist`。
 * 内联后 `dist/panel/assets.js` 自带页面，无需额外构建步骤或打包器。
 */

export const PANEL_CSS = `
:root {
  --bg: #0d1117;
  --bg-elev: #161b22;
  --bg-elev-2: #1c2129;
  --border: #30363d;
  --text: #e6edf3;
  --text-dim: #8b949e;
  --ok: #3fb950;
  --degraded: #d29922;
  --down: #f85149;
  --unknown: #6e7681;
  --accent: #58a6ff;
  --mono: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
}
* { box-sizing: border-box; }

/* ---------- 滚动条（全站统一：深色细条，不加白底） ---------- */
* { scrollbar-width: thin; scrollbar-color: #3d444d transparent; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: #3d444d; border-radius: 8px;
  border: 2px solid transparent; background-clip: content-box;
}
::-webkit-scrollbar-thumb:hover { background: #545d68; background-clip: content-box; }
::-webkit-scrollbar-thumb:active { background: #6e7681; background-clip: content-box; }
::-webkit-scrollbar-corner { background: transparent; }
/* [hidden] 的 UA 规则优先级最低，会被下面的 main{column-count:2} / .search-bar{display:block} 覆盖 */
[hidden] { display: none !important; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.5;
  padding: 24px;
}
header { max-width: 1180px; margin: 0 auto 20px; }
h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
.sub { color: var(--text-dim); font-size: 12px; display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
.dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.dot.live { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
.dot.poll { background: var(--degraded); }
.dot.off { background: var(--down); }

.search-bar { margin: 16px 0 0; }
.search-bar input {
  width: 100%; max-width: 360px; background: var(--bg-elev);
  border: 1px solid var(--border); border-radius: 8px;
  color: var(--text); font-family: inherit; font-size: 13px; padding: 7px 12px;
}
.search-bar input:focus { outline: none; border-color: var(--accent); }
.search-bar input::placeholder { color: var(--text-dim); }

/* 两列瀑布流：卡片按自身高度排列，不做行对齐；窄屏退回归单列 */
main { max-width: 1180px; margin: 0 auto; column-count: 2; column-gap: 14px; }
main > .empty { column-span: all; }
@media (max-width: 820px) { main { column-count: 1; } }
.card {
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 10px;
  padding: 16px 18px; border-left: 3px solid var(--unknown);
  margin-bottom: 14px; break-inside: avoid;
}
.card.ok { border-left-color: var(--ok); }
.card.degraded { border-left-color: var(--degraded); }
.card.down { border-left-color: var(--down); }

.card-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.card-name { font-size: 15px; font-weight: 600; }
.card-id { color: var(--text-dim); font-family: var(--mono); font-size: 12px; }
.badge {
  margin-left: auto; font-size: 11px; font-weight: 600; letter-spacing: .04em;
  padding: 3px 10px; border-radius: 999px; text-transform: uppercase;
  border: 1px solid currentColor;
}
.badge.ok { color: var(--ok); }
.badge.degraded { color: var(--degraded); }
.badge.down { color: var(--down); }
.badge.unknown { color: var(--unknown); }

.harness-bar {
  margin-top: 8px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.harness-bar label { font-size: 11px; color: var(--text-dim); }
.harness-bar select {
  background: var(--bg); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; padding: 3px 8px; font-size: 12px; font-family: var(--mono);
  cursor: pointer;
}
.harness-bar select:disabled { opacity: .55; cursor: not-allowed; }
.harness-bar .harness-note { font-size: 11px; color: var(--text-dim); }
.harness-bar .harness-note.err { color: #ffa198; }
.harness-bar .harness-note.ok { color: var(--ok); }

.grid { margin-top: 14px; }
.field { display: flex; justify-content: space-between; gap: 10px; padding: 3px 0; border-bottom: 1px dashed rgba(48,54,61,.55); }
.field:last-child { border-bottom: none; }
.k { color: var(--text-dim); font-size: 12px; }
.v { font-family: var(--mono); font-size: 12px; color: var(--text); text-align: right; }
.v.warn { color: var(--degraded); }
.v.bad { color: var(--down); }
.v.muted { color: var(--unknown); }

.alert {
  margin-top: 12px; padding: 9px 12px; border-radius: 8px; font-size: 12px;
  background: rgba(248,81,73,.09); border: 1px solid rgba(248,81,73,.35); color: #ffa198;
  font-family: var(--mono); word-break: break-word;
  display: flex; align-items: flex-start; gap: 10px;
}
.alert .alert-text { flex: 1 1 auto; }
.alert .btn { flex: none; margin-left: 0; }
.scopes { margin-top: 10px; font-size: 12px; color: var(--text-dim); }
.scopes code { background: var(--bg-elev-2); padding: 1px 6px; border-radius: 4px; color: var(--degraded); font-family: var(--mono); }
.scopes .scope-row { display: flex; gap: 6px; align-items: baseline; padding: 1px 0; }
.scopes .scope-row .flag { flex: none; width: 12px; }
.scopes .scope-row.granted .flag { color: var(--ok); }
.scopes .scope-row.granted code { color: var(--text-dim); }
.scopes .scope-row.missing .flag { color: var(--down); }
.scopes-box {
  margin-top: 10px; padding: 10px 12px; border-radius: 8px;
  border: 1px solid rgba(248,81,73,.35); background: rgba(248,81,73,.06);
}
.scopes-summary { font-size: 12px; font-weight: 700; color: #ffa198; margin-bottom: 8px; }
.scopes-group + .scopes-group {
  margin-top: 10px; padding-top: 9px; border-top: 1px dashed rgba(248,81,73,.28);
}
.scopes-title {
  display: inline-block; margin: 0 0 5px; padding: 2px 8px; border-radius: 4px;
  font-size: 12px; font-weight: 700; letter-spacing: .02em;
}
.scopes-group.scopes .scopes-title { color: #ffa198; background: rgba(248,81,73,.16); border: 1px solid rgba(248,81,73,.45); }
.scopes-group.events .scopes-title { color: #f0c674; background: rgba(210,153,34,.16); border: 1px solid rgba(210,153,34,.5); }
.scopes-group.callbacks .scopes-title { color: var(--accent); background: rgba(88,166,255,.14); border: 1px solid rgba(88,166,255,.45); }

.btn {
  margin-left: 8px; font: inherit; font-size: 12px; padding: 3px 12px; cursor: pointer;
  color: var(--accent); background: rgba(88,166,255,.1);
  border: 1px solid rgba(88,166,255,.45); border-radius: 6px;
}
.btn:hover:not(:disabled) { background: rgba(88,166,255,.18); }
.btn:disabled { opacity: .5; cursor: default; }
.btn.danger { color: var(--down); background: rgba(248,81,73,.08); border-color: rgba(248,81,73,.45); }
.btn.warn { color: var(--degraded); background: rgba(210,153,34,.1); border-color: rgba(210,153,34,.45); }
.tasks { margin-top: 14px; border-top: 1px solid var(--border); padding-top: 12px; }
.tasks-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.tasks-title { font-size: 12px; font-weight: 600; }
.task-list { display: grid; gap: 7px; }
.task-row { display: grid; gap: 4px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg-elev-2); }
.task-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.task-title { flex: 0 1 auto; min-width: 0; max-width: 55%; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-meta { margin-top: 3px; color: var(--text-dim); font: 11px var(--mono); overflow-wrap: anywhere; }
.task-head .task-meta { flex: none; margin-top: 0; white-space: nowrap; }
.task-path { display: block; max-width: 100%; color: var(--accent); font: 11px var(--mono); text-decoration: none; overflow-wrap: anywhere; }
a.task-path:hover { text-decoration: underline; }
.task-actions { display: flex; gap: 6px; flex: none; margin-left: auto; }
.task-actions .btn { margin-left: 0; }
.task-empty, .task-error { font-size: 12px; color: var(--text-dim); padding: 6px 0; }
.task-error { color: var(--down); display: flex; align-items: center; gap: 8px; }
.btn-note { font-size: 11px; color: var(--text-dim); margin-left: 8px; }
.btn-note.ok { color: var(--ok); }
.btn-note.bad { color: var(--down); }
.ops { margin-left: 6px; font-size: 10px; color: var(--unknown); letter-spacing: .04em; }

.empty { text-align: center; color: var(--text-dim); padding: 60px 0; }

.add-card {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  width: 100%; padding: 18px; font: inherit; font-size: 13px;
  color: var(--text-dim); background: transparent; cursor: pointer;
  border: 1px dashed var(--border); border-radius: 10px;
}
.add-card:hover { color: var(--text); border-color: var(--accent); background: rgba(88,166,255,.06); }
.add-card .add-plus { font-size: 16px; line-height: 1; }
.add-card.blocked { color: var(--degraded); border-color: rgba(210,153,34,.55); }
.add-card.blocked:hover { color: var(--degraded); border-color: var(--degraded); background: rgba(210,153,34,.08); }

/* ---------- 顶栏 ---------- */
.header-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.header-actions { display: flex; gap: 8px; flex: none; }
.gear {
  display: inline-flex; align-items: center; gap: 6px; flex: none;
  font-size: 12px; color: var(--text-dim); text-decoration: none;
  border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px;
  background: var(--bg-elev);
  transition: color .15s ease, border-color .15s ease, background-color .15s ease,
    box-shadow .15s ease, transform .08s ease;
}
.gear:hover {
  color: var(--text); border-color: var(--accent);
  background: rgba(88,166,255,.10); box-shadow: 0 0 0 1px rgba(88,166,255,.20);
}
/* 「↻ 重启」是 <button>，样式跟 gear 链接一致 */
button.gear { font: inherit; font-size: 12px; cursor: pointer; }
button.gear:disabled { cursor: default; opacity: .7; }
/* 按下的一瞬间给位移和更亮的底色：点击有回弹，不是「点了没反应」 */
button.gear:active:not(:disabled) {
  transform: translateY(1px) scale(.985);
  background: rgba(88,166,255,.20); border-color: var(--accent); color: var(--text);
}
button.gear:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
/* 「↑ 更新并重启」：有新版本 / 正在下载时给强调色，别让人找不到 */
button.gear.available { color: var(--accent); border-color: var(--accent); background: rgba(88,166,255,.08); }
button.gear.available:hover { background: rgba(88,166,255,.18); }
/* 「✓ 已是最新」：检查完成的 3 秒回执，用成功色收尾 */
button.gear.fresh {
  color: var(--ok); border-color: var(--ok); background: rgba(63,185,80,.10);
  box-shadow: 0 0 0 1px rgba(63,185,80,.20);
}
/* 「下载中」：顶栏下面一条细进度带，下载 / 暂停 / 安装都在这里给反馈 */
.update-progress {
  display: flex; align-items: center; gap: 10px; margin-top: 12px;
  font-size: 12px; color: var(--text-dim);
}
.update-progress-track {
  flex: 1; height: 6px; border-radius: 999px; overflow: hidden;
  background: var(--bg-elev-2); border: 1px solid var(--border);
}
.update-progress-fill {
  display: block; height: 100%; width: 0; border-radius: 999px;
  background: linear-gradient(90deg, var(--accent), #7ee787);
  transition: width .25s ease;
}
/* 源码归档不给总长度：用滑动的色块表示「还在往下走」，不假装知道百分比 */
.update-progress.indeterminate .update-progress-fill {
  width: 34%; animation: update-slide 1.1s ease-in-out infinite; transition: none;
}
.update-progress.paused .update-progress-fill { background: var(--degraded); }
.update-progress-text { white-space: nowrap; font-variant-numeric: tabular-nums; }
@keyframes update-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(330%); }
}

/* ---------- 指令页（/help） ---------- */
.help-panel {
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 10px;
  padding: 18px 20px; max-width: 1180px; margin: 0 auto;
}
.help-intro, .help-foot { color: var(--text-dim); font-size: 12px; margin: 0 0 14px; line-height: 1.6; }
.help-foot { margin: 14px 0 0; }
.help-intro code, .help-foot code, .help-table code {
  font-family: var(--mono); font-size: 12px; background: var(--bg-elev-2);
  padding: 1px 6px; border-radius: 4px; color: var(--accent);
}
.help-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.help-table th {
  text-align: left; font-size: 11px; font-weight: 600; letter-spacing: .04em;
  color: var(--text-dim); padding: 6px 10px; border-bottom: 1px solid var(--border);
}
.help-table td { padding: 9px 10px; border-bottom: 1px dashed rgba(48,54,61,.55); vertical-align: top; }
.help-table tr:last-child td { border-bottom: none; }
.help-table td:first-child { white-space: nowrap; }
.help-scope { color: var(--text-dim); font-size: 12px; white-space: nowrap; }
.help-alias { display: block; margin-top: 4px; color: var(--text-dim); font-size: 11px; }
.help-note { display: block; margin-top: 4px; color: var(--degraded); font-size: 11px; }

/* ---------- 设置页 ---------- */
.settings-layout {
  max-width: 1180px; margin: 0 auto;
  display: grid; grid-template-columns: 190px minmax(0, 1fr); gap: 20px;
  align-items: start;
}
@media (max-width: 780px) { .settings-layout { grid-template-columns: 1fr; } }
.settings-nav {
  position: sticky; top: 16px; display: flex; flex-direction: column; gap: 2px;
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 10px; padding: 8px;
}
.settings-nav button {
  font: inherit; font-size: 13px; text-align: left; cursor: pointer;
  color: var(--text-dim); background: transparent; border: 0; border-radius: 7px;
  padding: 8px 12px;
}
.settings-nav button:hover { color: var(--text); background: rgba(88,166,255,.08); }
.settings-nav button.active { color: var(--text); background: rgba(88,166,255,.16); font-weight: 600; }

.settings-body { display: flex; flex-direction: column; gap: 14px; }
.settings-panel {
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 10px; padding: 18px 20px;
}
.panel-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; }
.panel-head h2 { font-size: 15px; font-weight: 600; margin: 0; }
.panel-head .file { color: var(--text-dim); font-family: var(--mono); font-size: 11px; }
.panel-head .reset { margin-left: auto; }
.panel-head .reset .btn { margin-left: 0; }

.srow {
  display: grid; grid-template-columns: minmax(150px, 240px) minmax(140px, 300px) minmax(0, 1fr);
  gap: 14px; align-items: center; padding: 10px 0;
  border-bottom: 1px dashed rgba(48,54,61,.55);
}
.srow:last-child { border-bottom: none; }
@media (max-width: 900px) {
  .srow { grid-template-columns: 1fr; gap: 6px; }
}
.slabel { font-size: 13px; }
.slabel .path { display: block; color: var(--unknown); font-family: var(--mono); font-size: 10px; }
.smeta { color: var(--text-dim); font-size: 11px; line-height: 1.45; }
.smeta .def { font-family: var(--mono); color: var(--degraded); }
.smeta .unit { color: var(--text-dim); }
.srow.changed { border-left: 2px solid var(--accent); padding-left: 10px; margin-left: -12px; }

/* 进程重启后旧标签页仍在跑旧 JS：界面上完全看不出差异，只能主动提醒 */
.stale-bar {
  position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 50;
  display: flex; align-items: center; gap: 12px;
  padding: 9px 14px; border-radius: 10px; font-size: 12px;
  background: rgba(210,153,34,.12); border: 1px solid rgba(210,153,34,.45); color: #f0c674;
  box-shadow: 0 6px 20px rgba(0,0,0,.35);
}
.stale-bar .btn { margin: 0; }

input[type="text"], input[type="number"], select, textarea {
  font: inherit; font-size: 12px; color: var(--text);
  background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: 6px;
  padding: 6px 9px; width: 100%;
}
input:focus, select:focus, textarea:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
textarea { min-height: 60px; resize: vertical; font-family: var(--mono); }
/* 数字输入去掉浏览器自带的上下步进按钮：它按系统浅色控件绘制，会在深色输入框右侧露出一个白底小方块，风格不统一。
   去掉后数字框与文本框外观一致（键盘 ↑/↓ 仍可增减）。 */
input[type="number"] { -moz-appearance: textfield; appearance: textfield; }
input[type="number"]::-webkit-outer-spin-button,
input[type="number"]::-webkit-inner-spin-button { -webkit-appearance: none; appearance: none; margin: 0; }

.entity-head, .entity-row {
  display: grid; gap: 10px; align-items: center;
  grid-template-columns: 1.1fr 2fr 1fr 1.8fr 64px;
}
.entity-head { padding: 2px 0 6px; color: var(--text-dim); font-size: 11px; }
.entity-row { padding: 7px 0; border-top: 1px dashed rgba(48,54,61,.55); }
.entity-row input, .entity-row select { min-width: 0; }
.entity-row .col-actions { display: flex; justify-content: flex-end; }
.model-row { grid-template-columns: 1.6fr 1.6fr 1.1fr 1fr 64px; }
.entity-head.model-row { grid-template-columns: 1.6fr 1.6fr 1.1fr 1fr 64px; }
.btn.danger { color: var(--down); background: rgba(248,81,73,.1); border-color: rgba(248,81,73,.45); }
.btn.danger:hover:not(:disabled) { background: rgba(248,81,73,.2); }
.empty-small { color: var(--text-dim); font-size: 12px; padding: 10px 0; }
.empty-small.bad { color: #ffa198; }

/* MCP 多选清单 */
.mcp-picker { display: flex; flex-direction: column; gap: 8px; }
.mcp-toolbar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.mcp-status { font-size: 11px; color: var(--text-dim); }
.mcp-status.bad { color: var(--down); }
.mcp-grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 18px; max-height: 320px; overflow-y: auto; overflow-x: hidden;
  padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-elev-2);
  overscroll-behavior: contain;
}
@media (max-width: 780px) { .mcp-grid { grid-template-columns: 1fr; } }
.mcp-item { display: flex; align-items: baseline; gap: 7px; font-size: 12px; cursor: pointer; min-width: 0; }
.mcp-item input { margin: 0; flex: none; }
.mcp-name { font-weight: 500; font-family: var(--mono); overflow-wrap: anywhere; }
.mcp-meta { font-size: 11px; color: var(--text-dim); flex: none; }
.mcp-section { margin-top: 18px; }
.mcp-section h3 { font-size: 13px; font-weight: 600; margin: 0 0 4px; }
.mcp-section .sec-hint { color: var(--text-dim); font-size: 11px; margin-bottom: 8px; }
.role-section .sec-hint { color: var(--text-dim); font-size: 11px; margin-top: 8px; }
.sec-hint.bad { color: #ffa198; }
.btn.tiny { padding: 2px 9px; font-size: 11px; }
.provider-add { display: flex; gap: 8px; margin-top: 6px; }
.provider-add input { flex: 1; }

.savebar {
  position: sticky; bottom: 0; z-index: 5;
  max-width: 1180px; margin: 18px auto 0; padding: 12px 16px;
  display: flex; align-items: center; gap: 12px;
  background: rgba(22,27,34,.94); border: 1px solid var(--border); border-radius: 10px;
  backdrop-filter: blur(6px);
}
.savebar .save-hint { font-size: 12px; color: var(--text-dim); }
.savebar .save-hint.ok { color: var(--ok); }
.savebar .save-hint.bad { color: var(--down); }
.savebar .spacer { flex: 1; }
.btn.primary { color: #fff; background: rgba(88,166,255,.28); border-color: var(--accent); }
.btn.primary:hover:not(:disabled) { background: rgba(88,166,255,.4); }

.notice {
  margin: 0 0 14px; padding: 9px 12px; border-radius: 8px; font-size: 12px;
  background: rgba(210,153,34,.1); border: 1px solid rgba(210,153,34,.4); color: #f0c674;
}

/* ---------- 项目编辑弹层 ---------- */
.card-actions { display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; }
.card-actions .btn { margin-left: 0; }
.modal-backdrop {
  position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center;
  padding: 48px 16px; overflow: auto; background: rgba(1,4,9,.72);
}
.modal {
  width: min(860px, 100%); background: var(--bg-elev); border: 1px solid var(--border);
  border-radius: 12px; padding: 20px 22px; box-shadow: 0 18px 48px rgba(0,0,0,.55);
}
.modal-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 8px; }
.modal-head h2 { font-size: 16px; font-weight: 600; margin: 0; }
.modal-head .modal-id { color: var(--text-dim); font-family: var(--mono); font-size: 12px; }
.modal-head .modal-close { margin-left: auto; }
.modal-head .btn, .modal-foot .btn { margin-left: 0; }
.form-row {
  display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 4px 14px; align-items: center;
  padding: 9px 0; border-bottom: 1px dashed rgba(48,54,61,.55);
}
.form-row .flabel { font-size: 13px; }
.form-row .flabel .path { display: block; color: var(--unknown); font-family: var(--mono); font-size: 10px; }
.form-row .fhint { grid-column: 2; color: var(--text-dim); font-size: 11px; }
/* 仓库路径：输入框 + 「选择…」（系统目录对话框） */
.path-pick { display: flex; align-items: center; gap: 8px; min-width: 0; }
.path-pick input { flex: 1; min-width: 0; }
/* 仓库状态与「初始化 git」动作（base 分支下拉也在这块里） */
.repo-status { font-size: 12px; color: var(--text-dim); margin: 2px 0 0; }
.repo-status.ok { color: var(--ok); }
.repo-status.warn { color: var(--degraded); }
.repo-status.bad { color: var(--down); }
.repo-action { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.repo-action:empty { display: none; }
.role-section { margin-top: 18px; }
.role-section h3 { font-size: 13px; font-weight: 600; margin: 0 0 4px; }
.role-row {
  display: grid; grid-template-columns: 78px 1.1fr 1.5fr 1fr; gap: 10px; align-items: center;
  padding: 7px 0; border-top: 1px dashed rgba(48,54,61,.55);
}
.role-row .role-name { font-family: var(--mono); font-size: 12px; color: var(--text); display: inline-flex; align-items: center; gap: 5px; }
.role-row .role-provider { font-family: var(--mono); font-size: 12px; color: var(--unknown); }
.role-row.role-head { color: var(--text-dim); font-size: 11px; }
.role-row.role-head .role-name { color: var(--text-dim); }
.modal-foot { display: flex; align-items: center; gap: 10px; margin-top: 18px; }
.modal-foot .spacer { flex: 1; }
.modal-error {
  margin-top: 12px; padding: 9px 12px; border-radius: 8px; font-size: 12px;
  background: rgba(248,81,73,.09); border: 1px solid rgba(248,81,73,.35); color: #ffa198;
}
.modal-warn {
  margin-top: 12px; padding: 9px 12px; border-radius: 8px; font-size: 12px;
  background: rgba(210,153,34,.1); border: 1px solid rgba(210,153,34,.4); color: #f0c674;
}
.modal-note { color: var(--text-dim); font-size: 11px; margin-top: 6px; }
.modal-note.ok { color: var(--ok); }
.modal-note.bad { color: var(--down); }
.modal-botrow { display: flex; align-items: center; gap: 10px; margin: 2px 0 4px; }
.combo-wrap { position: relative; display: flex; align-items: center; gap: 4px; }
.combo-toggle { flex: none; width: 24px; height: 26px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-elev-2); color: var(--text-dim); cursor: pointer; }
.combo-toggle:hover { border-color: var(--accent); color: var(--accent); }
.combo-list { position: absolute; left: 0; top: 100%; z-index: 5; max-height: 220px; overflow: auto; min-width: 200px; background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,.45); }
.combo-item { padding: 5px 10px; font-size: 12px; cursor: pointer; }
.combo-item:hover { background: rgba(88,166,255,.18); color: var(--accent); }
.combo-item.dim { color: var(--text-dim); cursor: default; }
.modal-error .fix-hint { margin-top: 8px; font-size: 11px; color: #ffb3ab; }
.modal-error pre.fix-cmds {
  margin: 6px 0 8px; padding: 8px 10px; border-radius: 6px; overflow-x: auto;
  background: rgba(0,0,0,.38); border: 1px solid rgba(248,81,73,.28);
  color: #ffd7d3; font-family: var(--mono); font-size: 11px; line-height: 1.7; white-space: pre;
}
`;

export const PANEL_JS = `
const HEALTH_TEXT = { ok: '正常', degraded: '降级', down: '中断', unknown: '未上报' };
const PROJECT_ROLES = ['router', 'planner', 'worker', 'memory'];
const SUBSCRIPTION_PROVIDER = '软件订阅';
const HARNESS_OPTIONS = [
  ['copilot', 'Copilot'],
  ['zcode', 'ZCode'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['dsh', 'DSH'],
];
const HARNESS_LABELS = { copilot: 'Copilot', zcode: 'ZCode', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH' };
const REASONING_OPTIONS = [
  ['', '（未设）'],
  ['none', 'none（不思考）'],
  ['minimal', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
];

let lastSnapshot = null;
let searchTerm = '';
let capabilities = { reconnect: false, editProjects: false, createProject: false, manageTasks: false, restart: false, openPath: false, switchHarness: false };
const harnessMessages = new Map();
// 服务商 / 模型登记情况；null = 还没问到（按「可添加」处理，读不到不误挡）
let modelRegistry = null;
const flash = new Map();
// 点「重连」后先藏掉旧的权限结果，等新一次检查（checkedAt 变新）再显示，用户才看得出刷新了
const reconnectPending = new Map();
const tasksByProject = new Map();
const taskErrors = new Map();
const tasksLoading = new Set();
const pendingTaskActions = new Set();
const taskMessages = new Map();

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const fmtTime = (ts) => {
  if (ts === undefined || ts === null) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
};

const field = (k, v, cls) => {
  const row = el('div', 'field');
  row.append(el('span', 'k', k), el('span', 'v' + (cls ? ' ' + cls : ''), v));
  return row;
};

function reconnectControls(row) {
  const btn = el('button', 'btn', '重连');
  btn.title = '触发该项目的飞书长连接重连（运维操作，面板唯一写入口）';
  const note = el('span', 'btn-note', '');

  const previous = flash.get(row.id);
  if (previous) {
    note.className = 'btn-note ' + (previous.ok ? 'ok' : 'bad');
    note.textContent = previous.text;
  }

  btn.addEventListener('click', () => {
    btn.disabled = true;
    note.className = 'btn-note';
    note.textContent = '重连中…';
    // 立刻把旧的「缺失权限」藏掉：不然用户不知道到底刷新没有
    const startedAt = Date.now();
    reconnectPending.set(row.id, startedAt);
    if (lastSnapshot) render(lastSnapshot);
    setTimeout(() => {
      // 连不上 / 一直没回来复查：20 秒后恢复显示最后一次结果，别永远卡在「重连中」
      if (reconnectPending.get(row.id) === startedAt) {
        reconnectPending.delete(row.id);
        if (lastSnapshot) render(lastSnapshot);
      }
    }, 20000);
    fetch('/api/channels/' + encodeURIComponent(row.id) + '/reconnect', { method: 'POST' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.message || body.error || ('HTTP ' + res.status));
        return body;
      })
      .then(() => {
        flash.set(row.id, { text: '已触发重连，等待状态更新', ok: true });
        note.className = 'btn-note ok';
        note.textContent = '已触发重连，等待状态更新';
      })
      .catch((err) => {
        reconnectPending.delete(row.id);
        flash.set(row.id, { text: '失败：' + err.message, ok: false });
        note.className = 'btn-note bad';
        note.textContent = '失败：' + err.message;
        if (lastSnapshot) render(lastSnapshot);
      })
      .finally(() => {
        btn.disabled = false;
        setTimeout(() => {
          flash.delete(row.id);
          if (lastSnapshot) render(lastSnapshot);
        }, 4000);
      });
  });

  const wrap = el('span');
  wrap.append(btn, note);
  return wrap;
}

/* ---------- 一键重启（顶栏，全局动作） ---------- */

const RESTART_LABEL = '↻ 重启';
const RESTART_TITLE =
  '重启后端服务：重新读 data/*.json 与角色提示词。改了面板 JS/CSS 或 .ts 代码仍需手动重跑 npm start。';
let restarting = false;

/** 重启后等面板自己回来：先避开关停窗口，再要求连续两次探通 */
async function waitRestartDone() {
  // 关停要断会话、关库，几秒内这条连接可能还命中旧进程，先等过这个窗口
  await new Promise((resolve) => setTimeout(resolve, 3000));
  let alive = 0;
  for (let i = 0; i < 37; i++) {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      alive = res.ok ? alive + 1 : 0;
      if (alive >= 2) return true;
    } catch {
      /* 关停期间连接会断，继续等 */
      alive = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

function restartControls() {
  const btn = document.getElementById('restart');
  if (!btn) return;
  btn.hidden = !capabilities.restart;
  if (btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.title = RESTART_TITLE;

  btn.addEventListener('click', () => {
    if (restarting) return;
    if (!window.confirm('重启后端服务？会先断开飞书连接，再重新拉起。只重读配置与角色提示词；改了面板 JS/CSS 或 .ts 代码仍需手动重跑 npm start。')) {
      return;
    }
    restarting = true;
    btn.disabled = true;
    btn.textContent = '重启中…';
    fetch('/api/restart', { method: 'POST' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.message || body.error || ('HTTP ' + res.status));
        return body;
      })
      .then(waitRestartDone)
      .then((done) => {
        if (done) {
          btn.textContent = '已重启，正在刷新页面…';
          btn.title = '服务已重新拉起';
          // 不刷新的话用户会继续在旧页面上点，还以为重启没生效
          setTimeout(() => window.location.reload(), 800);
          return;
        }
        btn.textContent = '重启超时';
        btn.title = '40 秒内未等到面板恢复，请看 data/logs/app.log';
        setTimeout(() => {
          btn.textContent = RESTART_LABEL;
          btn.title = RESTART_TITLE;
        }, 4000);
      })
      .catch((err) => {
        btn.textContent = '重启失败';
        btn.title = '失败：' + err.message;
        setTimeout(() => {
          btn.textContent = RESTART_LABEL;
          btn.title = RESTART_TITLE;
        }, 6000);
      })
      .finally(() => {
        restarting = false;
        btn.disabled = false;
      });
  });
}

/* ---------- 一键更新（顶栏，全局动作） ----------
 *
 * 一个按钮管完整条链路：检测 → 下载（再点一次暂停，再点继续）→ 下载完自动安装并重启。
 * 安装由独立更新进程在旧进程退出后完成，所以这里只负责轮询状态、等服务回来再刷新页面。
 */
const UPDATE_IDLE_LABEL = '↑ 检查更新';
const UPDATE_IDLE_TITLE = '检测服务器上的版本清单；有新版本时下载、安装并重启';
/** 检查完成的回执：停留 3 秒再恢复，让用户确认「点到了、也查过了」 */
const UPDATE_FRESH_LABEL = '✓ 已是最新';
const UPDATE_FRESH_MS = 3000;
let updateView = null;
let updatePollTimer = null;
let updateWatching = false;
let updateFresh = false;
let updateFreshTimer = null;

function mb(bytes) {
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function updatePercent(view) {
  if (!view) return '';
  if (view.total) {
    return Math.max(0, Math.min(100, Math.floor((view.received / view.total) * 100))) + '%';
  }
  // 源码归档常常是 chunked、没有总长度：显示已下载多少 MB
  if (view.received > 0) return mb(view.received);
  return '';
}

/** 进度条的填色与文字（纯函数，单测单独抽出来跑） */
function updateProgress(view) {
  if (!view) return null;
  const version = view.latest ? 'v' + view.latest : '新版本';
  if (view.phase === 'downloading') {
    if (!view.total) {
      return {
        visible: true,
        indeterminate: true,
        paused: false,
        percent: null,
        text: '正在下载 ' + version + ' · 已下载 ' + mb(view.received),
      };
    }
    const percent = Math.max(0, Math.min(100, Math.floor((view.received / view.total) * 100)));
    return {
      visible: true,
      indeterminate: false,
      paused: false,
      percent,
      text: '正在下载 ' + version + ' · ' + percent + '%（' + mb(view.received) + ' / ' + mb(view.total) + '）',
    };
  }
  if (view.phase === 'paused') {
    const percent = view.total ? Math.max(0, Math.min(100, Math.floor((view.received / view.total) * 100))) : null;
    return {
      visible: true,
      indeterminate: percent === null,
      paused: true,
      percent,
      text:
        (percent === null
          ? '已暂停 · 已下载 ' + mb(view.received)
          : '已暂停 · ' + percent + '%（' + mb(view.received) + ' / ' + mb(view.total) + '）') +
        '，点按钮继续',
    };
  }
  if (view.phase === 'applying') {
    return {
      visible: true,
      indeterminate: false,
      paused: false,
      percent: 100,
      text: '下载完成，正在安装 ' + version + '，完成后自动重启',
    };
  }
  return null;
}

/** 按钮文案与提示（纯函数：面板 JS 是字符串，单测只能把函数抽出来跑） */
function updateLabel(view, fresh) {
  if (!view || !view.configured) return null;
  if (view.phase === 'downloading') {
    const progress = updatePercent(view);
    return {
      text: '下载中' + (progress ? '（' + progress + '）' : '') + '（点击暂停）',
      title: '按已写入的字节实时更新；再点一次暂停（源码归档不支持断点，继续时从头下载）',
      disabled: false,
    };
  }
  if (view.phase === 'paused') {
    const progress = updatePercent(view);
    return {
      text: '已暂停' + (progress ? '（' + progress + '）' : '') + '（点击继续）',
      title: '点击继续下载；下载完自动安装并重启',
      disabled: false,
    };
  }
  if (view.phase === 'applying') {
    return {
      text: '安装中，即将重启…',
      title: '正在覆盖文件并重启服务，完成后页面会自动刷新',
      disabled: true,
    };
  }
  if (view.phase === 'checking') {
    return { text: '检查更新…', title: UPDATE_IDLE_TITLE, disabled: false };
  }
  if (view.phase === 'error') {
    return {
      text: (view.errorStage === 'check' ? '检查失败' : '更新失败') + ' · 点击重试',
      title: view.error || '未知错误',
      disabled: false,
    };
  }
  // 回执要盖住「有新版本」的情况：否则手动点了检查、只是有新版时按钮毫无变化，
  // 看起来就像「点了没反应」。
  if (fresh && view.available) {
    return {
      text: '✓ 发现新版 v' + (view.latest || '?'),
      title: '当前 v' + view.current + ' → v' + (view.latest || '?') + '（3 秒后变回「更新并重启」）',
      disabled: false,
    };
  }
  if (fresh) {
    return {
      text: UPDATE_FRESH_LABEL,
      title: '当前 v' + view.current + '，已经是最新版本（3 秒后恢复）',
      disabled: false,
    };
  }
  if (view.available) {
    return {
      text: '↑ 更新并重启',
      title:
        '当前 v' + view.current + ' → v' + (view.latest || '?') + (view.notes ? '：' + view.notes : ''),
      disabled: false,
    };
  }
  return { text: UPDATE_IDLE_LABEL, title: '当前 v' + view.current + '，已是最新', disabled: false };
}

function clearUpdateFresh() {
  updateFresh = false;
  if (updateFreshTimer) {
    clearTimeout(updateFreshTimer);
    updateFreshTimer = null;
  }
}

/** 手动检查完成：按钮亮 3 秒回执（已是最新 / 发现新版），然后自己退回原样 */
function armUpdateFresh() {
  updateFresh = true;
  if (updateFreshTimer) clearTimeout(updateFreshTimer);
  updateFreshTimer = setTimeout(() => {
    updateFreshTimer = null;
    updateFresh = false;
    paintUpdate(updateView);
    void refreshUpdate();
  }, UPDATE_FRESH_MS);
}

function paintUpdateProgress(view) {
  const wrap = document.getElementById('update-progress');
  const fill = document.getElementById('update-progress-fill');
  const text = document.getElementById('update-progress-text');
  if (!wrap || !fill || !text) return;
  const info = updateProgress(view);
  if (!info) {
    wrap.hidden = true;
    wrap.classList.remove('indeterminate', 'paused');
    fill.style.width = '0%';
    text.textContent = '';
    return;
  }
  wrap.hidden = false;
  wrap.classList.toggle('indeterminate', info.indeterminate);
  wrap.classList.toggle('paused', info.paused);
  fill.style.width = info.indeterminate ? '34%' : (info.percent ?? 0) + '%';
  text.textContent = info.text;
}

/** 点「更新并重启」到真正开始收字节之间有探测源，先给个「准备下载…」 */
function showUpdatePreparing() {
  const btn = document.getElementById('update');
  if (btn) {
    btn.textContent = '准备下载…';
    btn.title = '正在确认更新源，稍后开始下载';
  }
  const wrap = document.getElementById('update-progress');
  const fill = document.getElementById('update-progress-fill');
  const text = document.getElementById('update-progress-text');
  if (!wrap || !fill || !text) return;
  wrap.hidden = false;
  wrap.classList.add('indeterminate');
  wrap.classList.remove('paused');
  fill.style.width = '34%';
  text.textContent = '正在确认更新源…';
}

function paintUpdate(view) {
  updateView = view;
  const btn = document.getElementById('update');
  if (!btn) return;
  if (!view || !view.configured) {
    btn.hidden = true;
    paintUpdateProgress(null);
    return;
  }
  const fresh = updateFresh && view.phase === 'idle';
  // 状态往前走了（开始下载 / 安装 / 出错）：回执让位，别盖住真正要点的文案
  if (updateFresh && !fresh) clearUpdateFresh();
  btn.hidden = false;
  btn.disabled = false;
  btn.classList.toggle(
    'available',
    Boolean(view.available) || view.phase === 'downloading' || view.phase === 'paused',
  );
  btn.classList.toggle('fresh', fresh);
  const label = updateLabel(view, fresh);
  if (label) {
    btn.textContent = label.text;
    btn.title = label.title;
    btn.disabled = label.disabled;
  }
  paintUpdateProgress(view);
  if (view.phase === 'applying' && !updateWatching) void watchUpdateRestart();
}

async function postUpdate(action, options = {}) {
  // 手动点「检查更新」：先把文案换成「检查中…」，别让用户以为没点上
  if (options.fresh) {
    clearUpdateFresh();
    const btn = document.getElementById('update');
    if (btn) {
      btn.classList.remove('fresh');
      btn.textContent = '检查更新…';
      btn.title = '正在检测服务器上的版本清单…';
    }
  }
  // 点「更新并重启」：探测源要几秒，先给可见的「准备下载…」
  if (options.start) {
    clearUpdateFresh();
    showUpdatePreparing();
  }
  try {
    const res = await fetch(action, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (body.update) {
      if (options.fresh && body.update.phase === 'idle') armUpdateFresh();
      paintUpdate(body.update);
    }
    scheduleUpdatePoll(400);
  } catch (err) {
    const btn = document.getElementById('update');
    if (btn) btn.title = '请求失败：' + err.message;
  }
}

async function refreshUpdate() {
  try {
    const res = await fetch('/api/update', { cache: 'no-store' });
    if (res.status === 501) {
      const btn = document.getElementById('update');
      if (btn) btn.hidden = true;
      return null;
    }
    if (!res.ok) return null;
    const body = await res.json();
    if (!body.update) return null;
    paintUpdate(body.update);
    return body.update;
  } catch {
    return null;
  }
}

function scheduleUpdatePoll(delay) {
  if (updatePollTimer) clearTimeout(updatePollTimer);
  updatePollTimer = setTimeout(async () => {
    const view = await refreshUpdate();
    const fast =
      view && (view.phase === 'downloading' || view.phase === 'checking' || view.phase === 'applying');
    scheduleUpdatePoll(fast ? 700 : 15000);
  }, delay);
}

/** 更新会真的换进程：先等面板断一次，再等它连续两次探通 */
async function watchUpdateRestart() {
  updateWatching = true;
  const deadline = Date.now() + 10 * 60 * 1000;
  let sawDown = false;
  let alive = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('down');
      if (!sawDown) {
        const info = await refreshUpdate();
        if (info && info.phase === 'error') {
          updateWatching = false;
          return;
        }
      } else {
        alive += 1;
        if (alive >= 2) {
          const btn = document.getElementById('update');
          if (btn) btn.textContent = '更新完成，正在刷新页面…';
          setTimeout(() => window.location.reload(), 600);
          return;
        }
      }
    } catch {
      sawDown = true;
      alive = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  updateWatching = false;
  const btn = document.getElementById('update');
  if (btn) {
    btn.textContent = '更新超时';
    btn.title = '10 分钟内没等到面板恢复，请看 data/update/apply-*.log';
  }
}

function updateControls() {
  const btn = document.getElementById('update');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const view = updateView;
    if (view && view.phase === 'applying') return;
    if (view && view.phase === 'downloading') return postUpdate('/api/update/pause');
    if (view && view.phase === 'error' && view.errorStage === 'check')
      return postUpdate('/api/update/check?force=1', { fresh: true });
    if (view && view.available) return postUpdate('/api/update/start', { start: true });
    return postUpdate('/api/update/check?force=1', { fresh: true });
  });
  void refreshUpdate().then((view) => {
    if (view && view.phase === 'applying' && !updateWatching) void watchUpdateRestart();
  });
  // 每次打开面板都异步检测一次；失败只影响按钮提示，不影响页面
  setTimeout(() => {
    void postUpdate('/api/update/check');
  }, 300);
  scheduleUpdatePoll(2000);
}

/* ---------- 项目编辑 / 删除 ---------- */

async function refreshSnapshot() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return;
    render(await res.json());
  } catch {
    /* 忽略：下一次推送或轮询会补上 */
  }
}

function openModal(title, idText) {
  const backdrop = el('div', 'modal-backdrop');
  const modal = el('div', 'modal');
  const head = el('div', 'modal-head');
  head.append(el('h2', null, title));
  if (idText) head.append(el('span', 'modal-id', idText));
  const closeWrap = el('span', 'modal-close');
  const close = el('button', 'btn', '关闭');
  closeWrap.append(close);
  head.append(closeWrap);
  modal.append(head);
  backdrop.append(modal);
  document.body.append(backdrop);

  const destroy = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (evt) => {
    if (evt.key === 'Escape') destroy();
  };
  close.addEventListener('click', destroy);
  backdrop.addEventListener('click', (evt) => {
    if (evt.target === backdrop) destroy();
  });
  document.addEventListener('keydown', onKey);

  return { modal, destroy };
}

function textInput(value, placeholder) {
  const input = el('input');
  input.type = 'text';
  input.value = value === undefined || value === null ? '' : String(value);
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function setModelOptions(select, models, selected) {
  const options = [...new Set(models || [])];
  if (!options.includes(selected)) options.unshift(selected);
  select.replaceChildren();
  for (const modelId of options) {
    const option = el('option', null, modelId || '（未设置）');
    option.value = modelId;
    select.append(option);
  }
  select.value = selected;
}

// 把错误写进弹层提示框；fix 是非空数组时再渲染成可复制的命令块。
// 服务端返回的 fix 原本就是给用户照着敲的，原样展示、不做改写。
function showFormError(errorBox, prefix, message, fix) {
  errorBox.replaceChildren();
  errorBox.append(el('div', '', prefix + message));
  if (Array.isArray(fix) && fix.length) {
    errorBox.append(el('div', 'fix-hint', '按顺序执行下面的命令修复，然后重新提交：'));
    errorBox.append(el('pre', 'fix-cmds', fix.join('\\n')));
    const copy = el('button', 'btn', '复制命令');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(fix.join('\\n'));
        copy.textContent = '已复制';
      } catch (e) {
        copy.textContent = '复制失败，请手动选中';
      }
      setTimeout(() => { copy.textContent = '复制命令'; }, 1600);
    });
    errorBox.append(copy);
  }
  errorBox.hidden = false;
}

function formRow(label, path, control, hint) {
  const row = el('div', 'form-row');
  const lb = el('div', 'flabel', label);
  if (path) lb.append(el('span', 'path', path));
  const wrap = el('div');
  wrap.append(control);
  row.append(lb, wrap);
  if (hint) row.append(el('div', 'fhint', hint));
  return row;
}

/* ---------- 系统目录选择（仓库路径） ---------- */

const dirPicker = { available: null, reason: '' };
let dirPickerProbe = null;

/** 探测一次并缓存：GET 无副作用，只用来决定按钮是否可点 */
function checkDirPicker() {
  if (!dirPickerProbe) {
    dirPickerProbe = fetch('/api/pick-dir', { cache: 'no-store' })
      .then((res) => res.json())
      .then((data) => {
        dirPicker.available = !!data.available;
        dirPicker.reason = data.reason || '';
      })
      .catch(() => {
        dirPicker.available = false;
        dirPicker.reason = '无法探测系统目录选择，请手动填写路径';
      });
  }
  return dirPickerProbe;
}

async function pickIntoDir(input, btn, note, onPicked) {
  btn.disabled = true;
  note.className = 'btn-note';
  note.textContent = '等待选择…';
  try {
    const initialDir = input.value.trim();
    const res = await fetch('/api/pick-dir', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(initialDir ? { initialDir } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
    if (data.ok) {
      input.value = data.path;
      note.className = 'btn-note ok';
      note.textContent = '已选择';
      setTimeout(() => {
        note.textContent = '';
      }, 3000);
      if (onPicked) onPicked();
    } else {
      // 用户取消：静默，保留原来的输入值
      note.textContent = '';
    }
  } catch (err) {
    note.className = 'btn-note bad';
    note.textContent = '失败：' + err.message;
  } finally {
    btn.disabled = false;
  }
}

/*
 * 仓库路径 + base 分支（一整块）。
 *
 * base 分支不是让用户手填的字符串：先定下路径，再问 git 有哪些本地分支，
 * 下拉里选一个；不是仓库 / 没有提交时，直接在这里补 git init 与初始提交 ——
 * 否则用户填完路径点保存，只会拿到「不是 git 仓库」四个字。
 */
function repoSection(initial, onValid) {
  const initialBranch = (initial && initial.baseBranch) || '';
  /** 仓库校验结果回调：给「校验通过才展开下面设置」这类用法用（缺省无操作） */
  const report = (ok) => {
    if (typeof onValid !== 'function') return;
    try {
      onValid(ok === true);
    } catch (err) {
      /* 回调出错不影响主流程 */
    }
  };

  const input = textInput((initial && initial.repoPath) || '', '仓库绝对路径，例如 D:/SourceCode/foo');
  const pickNote = el('span', 'btn-note', '');
  const pickBtn = el('button', 'btn', '选择…');
  pickBtn.type = 'button';
  pickBtn.addEventListener('click', () => void pickIntoDir(input, pickBtn, pickNote, () => void inspect()));
  void checkDirPicker().then(() => {
    if (dirPicker.available === false) {
      pickBtn.disabled = true;
      pickBtn.title = dirPicker.reason || '当前系统不支持系统目录选择，请手动填写路径';
    }
  });
  const pathBox = el('span', 'path-pick');
  pathBox.append(input, pickBtn, pickNote);
  const pathRow = formRow(
    '仓库路径',
    'repoPath',
    pathBox,
    '必须是 git 仓库根目录（不能是别的仓库的子目录）；不是仓库可以直接在这里初始化',
  );

  const branchSelect = el('select');
  branchSelect.disabled = true;
  const branchRow = formRow(
    'base 分支',
    'baseBranch',
    branchSelect,
    '新建任务从这个本地分支切出；默认选中仓库当前分支',
  );
  branchRow.hidden = true;

  const status = el('div', 'repo-status', '');
  const actions = el('div', 'repo-action');

  const setStatus = (text, tone) => {
    status.className = 'repo-status' + (tone ? ' ' + tone : '');
    status.textContent = text;
  };

  const fillBranches = (info) => {
    if (!info.isRoot || !info.hasCommit || !info.branches.length) {
      branchRow.hidden = true;
      branchSelect.replaceChildren();
      branchSelect.disabled = true;
      return;
    }
    const previous = branchSelect.value || initialBranch;
    branchSelect.replaceChildren();
    for (const name of info.branches) {
      const opt = el('option', null, name);
      opt.value = name;
      branchSelect.append(opt);
    }
    const target = info.branches.includes(previous) ? previous : info.defaultBranch;
    if (target) branchSelect.value = target;
    branchSelect.disabled = false;
    branchRow.hidden = false;
  };

  const doInit = (btn, note) => {
    const path = input.value.trim();
    if (!path) return;
    if (!window.confirm('在 ' + path + ' 执行 git init（如需）与初始提交？会把该目录当前的全部文件提交到本地仓库（不推送远端）。')) {
      return;
    }
    btn.disabled = true;
    note.className = 'btn-note';
    note.textContent = '初始化中…';
    fetch('/api/repo-init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
        return data;
      })
      .then((data) => {
        const steps = data.steps && data.steps.length ? data.steps.join(' → ') : '无需改动';
        if (data.inspection) apply(data.inspection);
        setStatus('已初始化：' + steps, 'ok');
      })
      .catch((err) => {
        note.className = 'btn-note bad';
        note.textContent = '失败：' + err.message;
        btn.disabled = false;
      });
  };

  /** 不是仓库/没有提交时，给一个「补好它」的按钮 */
  const showFix = (label) => {
    branchRow.hidden = true;
    const btn = el('button', 'btn', label);
    btn.type = 'button';
    const note = el('span', 'btn-note', '');
    btn.addEventListener('click', () => doInit(btn, note));
    actions.replaceChildren(btn, note);
  };

  const apply = (info) => {
    actions.replaceChildren();
    if (!info.exists) {
      report(false);
      setStatus('目录不存在，请重新选择', 'bad');
      branchRow.hidden = true;
      return;
    }
    if (!info.gitAvailable) {
      report(false);
      setStatus('找不到可用的 git（git --version 执行失败），任务隔离依赖 git', 'bad');
      branchRow.hidden = true;
      return;
    }
    if (!info.isGit) {
      report(false);
      setStatus('这个目录还不是 git 仓库', 'warn');
      showFix('初始化 git 仓库并做初始提交');
      return;
    }
    if (!info.isRoot) {
      report(false);
      setStatus('该目录在另一个 git 仓库内（外层：' + (info.outerRoot || '未知') + '），请改选仓库根目录', 'bad');
      branchRow.hidden = true;
      return;
    }
    if (!info.hasCommit) {
      report(false);
      setStatus('仓库还没有任何提交，补一个初始提交后才能切出任务分支', 'warn');
      showFix('创建初始提交');
      return;
    }
    report(true);
    setStatus('git 仓库 · 本地分支 ' + info.branches.length + ' 个', 'ok');
    fillBranches(info);
  };

  let seq = 0;
  function inspect() {
    const path = input.value.trim();
    const mine = ++seq;
    if (!path) {
      actions.replaceChildren();
      branchRow.hidden = true;
      setStatus('', '');
      report(false);
      return Promise.resolve();
    }
    setStatus('读取仓库信息…', '');
    return fetch('/api/repo-info?path=' + encodeURIComponent(path), { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
        return data;
      })
      .then((data) => {
        // 输入变化很快时丢弃旧响应，避免旧仓库的分支盖掉新仓库的
        if (mine === seq) apply(data.repo);
      })
      .catch((err) => {
        if (mine !== seq) return;
        setStatus('读取失败：' + err.message, 'bad');
        branchRow.hidden = true;
        actions.replaceChildren();
        report(false);
      });
  }

  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void inspect(), 450);
  });
  input.addEventListener('blur', () => {
    clearTimeout(timer);
    void inspect();
  });

  const node = el('div');
  node.append(pathRow, branchRow, status, actions);
  void inspect();

  return {
    node,
    getRepoPath: () => input.value.trim(),
    // 分支行没出现时退回原值：编辑场景里用户没动过仓库路径，不该丢掉已配的 base 分支
    getBaseBranch: () => (branchRow.hidden ? initialBranch : branchSelect.value),
    inspect,
  };
}

async function fetchProjectView(projectId) {
  const res = await fetch('/api/projects/' + encodeURIComponent(projectId), { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
  return data;
}

  // 角色名 -> 一句话介绍，后端随项目视图下发（与引导页同一份文案）
  function agentExplains(agents) {
    const map = {};
    for (const a of agents || []) map[a.name] = a.explain;
    return map;
  }

function projectControls(row) {
  const wrap = el('span', 'card-actions');

  const edit = el('button', 'btn', '编辑');
  edit.title = '编辑机器人 appId / appSecret 与各 agent 的模型、思考强度';
  edit.addEventListener('click', () => void openProjectEditor(row));

  const del = el('button', 'btn danger', '删除');
  del.title = '删除该项目的配置目录（不删仓库）';
  del.addEventListener('click', () => void openProjectDelete(row));

  wrap.append(edit, del);
  return wrap;
}

const subscriptionModelsCache = new Map();
const subscriptionModelsPending = new Map();

async function loadSubscriptionModels(harness) {
  if (subscriptionModelsCache.has(harness)) return subscriptionModelsCache.get(harness);
  if (subscriptionModelsPending.has(harness)) return subscriptionModelsPending.get(harness);
  const pending = (async () => {
    const res = await fetch('/api/harness-models?harness=' + encodeURIComponent(harness), {
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.message || data.error || ('HTTP ' + res.status));
    }
    const models = Array.isArray(data.models) ? data.models : [];
    subscriptionModelsCache.set(harness, models);
    return models;
  })().finally(() => subscriptionModelsPending.delete(harness));
  subscriptionModelsPending.set(harness, pending);
  return pending;
}

function fillModelSelect(select, models, current, keepMissing) {
  const list = [...models];
  if (keepMissing && current && !list.some((model) => model.id === current)) {
    list.unshift({ id: current, name: current });
  }
  select.replaceChildren();
  if (list.length === 0) {
    const opt = el('option', null, '（无可用模型）');
    opt.value = '';
    select.append(opt);
    return;
  }
  for (const model of list) {
    const caseOnly = model.name && model.name.toLowerCase() === model.id.toLowerCase();
    const label = !model.name || caseOnly
      ? (model.name || model.id)
      : model.name + ' · ' + model.id;
    const opt = el('option', null, label);
    opt.value = model.id;
    select.append(opt);
  }
  select.value = list.some((model) => model.id === current) ? current : list[0].id;
}

// 刚建出来的空下拉没有 value：首次刷新时回退到已保存的模型，
// 否则会默认选中登记表里第一个，看着像「换模型不生效」。
function pickModelValue(selectValue, initial) {
  return selectValue || initial || '';
}

/** 按「供应商 + harness」刷新模型下拉，并在订阅拉取失败时如实提示。 */
function wireModelPicker(options) {
  const { select, providerSelect, harnessSelect, view, note, initial } = options;
  // harness 已改为项目级统一（观察页项目信息里换），这里没有 per-角色下拉时就取项目当前值
  const harnessKind = () => (harnessSelect ? harnessSelect.value : (view.harness || 'copilot'));
  let loading = false;
  let queued = null;

  const registryModels = () => {
    const provider = providerSelect.value;
    const entries = view.modelEntries || [];
    const mine = entries.filter((entry) => entry.provider === provider);
    if (mine.length > 0) {
      return mine.map((entry) => ({ id: entry.id, name: entry.displayName || entry.id }));
    }
    // 该供应商没登记模型时退回「本 harness 的登记表」，避免下拉空白
    const fallback = (view.availableModelsByHarness || {})[harnessKind()] || [];
    return fallback.map((id) => ({ id }));
  };

  const refresh = async (keepMissing = true) => {
    if (loading) {
      queued = keepMissing;
      return;
    }
    const current = pickModelValue(select.value, initial);
    if (providerSelect.value !== SUBSCRIPTION_PROVIDER) {
      fillModelSelect(select, registryModels(), current, keepMissing);
      if (note) {
        note.textContent = '';
        note.className = 'sec-hint';
      }
      return;
    }
    loading = true;
    select.disabled = true;
    if (note) {
      note.textContent = '正在读取订阅模型…';
      note.className = 'sec-hint';
    }
    try {
      const models = await loadSubscriptionModels(harnessKind());
      fillModelSelect(select, models, current, keepMissing);
      if (note) {
        note.textContent = models.length > 0 ? '' : '该 harness 当前没有返回订阅模型';
        note.className = 'sec-hint';
      }
    } catch (err) {
      fillModelSelect(select, [], current, true);
      if (note) {
        note.textContent = '订阅模型读取失败：' + (err.message || String(err));
        note.className = 'sec-hint bad';
      }
    } finally {
      select.disabled = false;
      loading = false;
      if (queued !== null) {
        const nextKeep = queued;
        queued = null;
        void refresh(nextKeep);
      }
    }
  };

  select.addEventListener('focus', () => void refresh(true));
  select.addEventListener('mousedown', () => void refresh(true));
  providerSelect.addEventListener('change', () => void refresh(false));
  if (harnessSelect) harnessSelect.addEventListener('change', () => void refresh(false));
  void refresh(true);
  return refresh;
}

// 「有轮次在跑」才锁供应商/模型：轮次跑完停在 waiting_user、或空闲等用户回话时都能换。
// 问的是后端每条任务上的 running（项目级事实），不是「有没有活跃任务」。
async function projectHasRunningRound(projectId) {
  if (!capabilities.manageTasks) return false;
  try {
    const res = await fetch('/api/tasks?projectId=' + encodeURIComponent(projectId), {
      cache: 'no-store',
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data.tasks) && data.tasks.some((task) => task && task.running === true);
  } catch {
    return false;
  }
}

/** 当前值不在可选供应商里（已从设置页删除）时返回它，否则返回空串。 */
function unknownProvider(provider, availableProviders) {
  if (!provider) return '';
  const known = [SUBSCRIPTION_PROVIDER].concat(availableProviders || []);
  return known.indexOf(provider) === -1 ? provider : '';
}

function fillProviderSelect(sel, current, availableProviders, subscriptionOnly, byokOnly) {
  sel.replaceChildren();
  if (subscriptionOnly) {
    // Antigravity 只允许软件订阅：自定义模型在 Antigravity 内添加到订阅模型列表，不允许自带运营商 / API key
    const opt = el('option', null, SUBSCRIPTION_PROVIDER);
    opt.value = SUBSCRIPTION_PROVIDER;
    opt.selected = true;
    sel.append(opt);
    sel.disabled = true;
    sel.title = 'Antigravity 只允许软件订阅：自定义模型请在 Antigravity 内添加到订阅模型列表';
    return;
  }
  sel.disabled = false;
  sel.title = '';
  const names = [];
  for (const name of [SUBSCRIPTION_PROVIDER].concat(availableProviders || [])) {
    if (byokOnly && name === SUBSCRIPTION_PROVIDER) continue;
    if (name && names.indexOf(name) === -1) names.push(name);
  }
  // 供应商已被删除：不把死值补回下拉（否则保存时原样写回），退到「软件订阅」
  const selected = unknownProvider(current, availableProviders) ? SUBSCRIPTION_PROVIDER : current;
  for (const name of names) {
    const opt = el('option', null, name);
    opt.value = name;
    if (name === selected) opt.selected = true;
    sel.append(opt);
  }
}

function providerSelectFor(current, availableProviders, subscriptionOnly, byokOnly) {
  const sel = el('select');
  fillProviderSelect(sel, current, availableProviders, subscriptionOnly === true, byokOnly);
  return sel;
}

async function openProjectEditor(row) {
  const handle = openModal('编辑项目', row.id);
  const holder = el('div');
  holder.append(el('div', 'modal-note', '加载中…'));
  handle.modal.append(holder);

  let view;
  try {
    view = await fetchProjectView(row.id);
  } catch (err) {
    holder.replaceChildren(el('div', 'modal-error', '读取失败：' + err.message));
    return;
  }

  const hasRunningRound = await projectHasRunningRound(row.id);

  const nameInput = textInput(view.name, '项目名称');
  const repo = repoSection({ repoPath: view.repoPath, baseBranch: view.baseBranch });
  const appInput = textInput(view.appId, 'cli_xxx');
  const secretInput = textInput(
    '',
    view.hasSecret ? '已设置（' + view.appSecret + '），留空不修改' : '未设置，填写后保存',
  );
  secretInput.autocomplete = 'off';

  const form = el('div');
  form.append(
    formRow('项目名称', 'name', nameInput),
    repo.node,
    formRow('机器人 appId', 'appId', appInput, '同一 appId 不能绑定两个项目'),
    formRow('机器人 appSecret', 'appSecret', secretInput, '留空 = 保持原值'),
  );

  const harnessSel = el('select');
  for (const pair of HARNESS_OPTIONS) {
    const opt = el('option', null, pair[1]);
    opt.value = pair[0];
    harnessSel.append(opt);
  }
  harnessSel.value = view.harness || 'copilot';
  if (hasRunningRound) {
    harnessSel.disabled = true;
    harnessSel.title = '当前有轮次在跑，等这一轮跑完或先发 /stop 停止本轮输出再切换工具';
  }
  form.append(
    formRow('工具', 'harness', harnessSel, '四个角色统一用它；切换后会按所选工具重拉模型'),
  );

  const roleSection = el('section', 'role-section');
  roleSection.append(el('h3', null, '各 agent 的模型与思考强度'));
  roleSection.append(
    el('div', 'sec-hint', '四个角色统一用同一个工具（harness），也可在观察页「项目信息」里换；这里调工具与每个角色的模型 / 思考强度。'),
  );
  const roleHead = el('div', 'role-row role-head');
  roleHead.append(
    el('span', 'role-name', 'agent'),
    el('span', null, 'provider'),
    el('span', null, '模型'),
    el('span', null, '思考强度'),
  );
  roleSection.append(roleHead);
  if (hasRunningRound) {
    roleSection.append(
      el('div', 'sec-hint', '当前有轮次正在执行：供应商暂时锁定，等这一轮跑完或先发 /stop 停止本轮输出再切换。'),
    );
  }
  // 供应商被删掉的角色：提示已退化（列表里已改为「软件订阅」，直接保存即写回盘）
  const missingProviders = {};
  for (const role of PROJECT_ROLES) {
    const cfg = view.models && view.models[role];
    const unknown = unknownProvider(cfg && cfg.provider, view.availableProviders);
    if (unknown) missingProviders[role] = unknown;
  }
  const missingRoles = Object.keys(missingProviders);
  if (missingRoles.length > 0) {
    const names = [...new Set(missingRoles.map((role) => missingProviders[role]))].join('、');
    roleSection.append(
      el(
        'div',
        'sec-hint bad',
        '供应商「' + names + '」已从设置页删除，' + missingRoles.join('、') +
          ' 已退化为「软件订阅」，直接保存即写回。',
      ),
    );
  }

  const providerSelects = {};
  const modelInputs = {};
  const reasoningSelects = {};
  const modelRefreshes = [];
  const roleNote = el('div', 'sec-hint', '');
  const explains = agentExplains(view.agents);
  const isAntigravityHarness = () => harnessSel.value === 'antigravity';
  for (const role of PROJECT_ROLES) {
    const cfg = (view.models && view.models[role]) || {
      provider: SUBSCRIPTION_PROVIDER,
      model: (view.harness || 'copilot') === 'copilot' ? 'auto' : '',
      harness: view.harness || 'copilot',
      reasoning: '',
    };
    const roleRow = el('div', 'role-row');
    const nameCell = el('span', 'role-name', role);
    // 名字右侧一个问号，介绍收在 hover 里，别把表格撑乱
    if (explains[role]) {
      const q = el('span', 'onb-q', '?');
      q.title = explains[role];
      nameCell.append(q);
    }
    roleRow.append(nameCell);

    const antigravityHarness = isAntigravityHarness();
    const providerSel = providerSelectFor(
      antigravityHarness ? SUBSCRIPTION_PROVIDER : (cfg.provider || SUBSCRIPTION_PROVIDER),
      view.availableProviders,
      antigravityHarness,
      harnessSel.value === 'dsh',
    );
    providerSel.disabled = hasRunningRound || antigravityHarness;
    if (providerSel.dataset.invalidProvider) {
      missingProviders[role] = providerSel.dataset.invalidProvider;
    }
    if (hasRunningRound) providerSel.title = '当前有轮次在跑，等这一轮跑完或先发 /stop 停止本轮输出再切换供应商';

    const modelInput = el('select');
    modelRefreshes.push(
      wireModelPicker({
        select: modelInput,
        providerSelect: providerSel,
        view,
        note: roleNote,
        initial: cfg.model || '',
      }),
    );

    const sel = el('select');
    for (const pair of REASONING_OPTIONS) {
      const opt = el('option', null, pair[1]);
      opt.value = pair[0];
      if (pair[0] === (cfg.reasoning || '')) opt.selected = true;
      sel.append(opt);
    }

    providerSelects[role] = providerSel;
    modelInputs[role] = modelInput;
    reasoningSelects[role] = sel;
    roleRow.append(providerSel, modelInput, sel);
    roleSection.append(roleRow);
  }
  roleSection.append(roleNote);
  form.append(roleSection);

  const syncHarnessUi = () => {
    const subscriptionOnly = isAntigravityHarness();
    for (const role of PROJECT_ROLES) {
      const pSel = providerSelects[role];
      if (!pSel) continue;
      fillProviderSelect(
        pSel,
        subscriptionOnly ? SUBSCRIPTION_PROVIDER : pSel.value,
        view.availableProviders,
        subscriptionOnly,
        harnessSel.value === 'dsh',
      );
      if (hasRunningRound) {
        pSel.disabled = true;
        pSel.title = '当前有轮次在跑，等这一轮跑完或先发 /stop 停止本轮输出再切换供应商';
      }
    }
  };
  harnessSel.addEventListener('change', () => {
    view.harness = harnessSel.value;
    syncHarnessUi();
    for (const refresh of modelRefreshes) void refresh(false);
  });

  // 工人 MCP 工具：按项目配置（unity 项目不需要 blender，C++ 项目可能全都不要）
  const mcpSection = el('section', 'mcp-section');
  mcpSection.append(el('h3', null, '工人可用的 MCP 工具'));
  mcpSection.append(
    el(
      'div',
      'sec-hint',
      '只影响本项目的工人会话；包工头与记忆归纳恒为全禁。清单来自 harness，与其它项目共用同一份 server 配置。',
    ),
  );
  let mcpValue = Array.isArray(view.workerMcpServers) ? [...view.workerMcpServers] : null;
  mcpSection.append(
    buildMcpControl({}, mcpValue, (next) => {
      mcpValue = next;
    }),
  );
  form.append(mcpSection);

  form.append(
    el(
      'div',
      'modal-warn',
      '供应商/模型/思考强度/工人 MCP 在没有轮次在跑时保存即生效；名称、仓库、appId/密钥等连接相关改动需重启进程生效。' + (view.isDefault ? ' 该项目是默认项目（defaultProjectId），配置不可删除。' : ''),
    ),
  );

  const errorBox = el('div', 'modal-error');
  errorBox.hidden = true;

  const foot = el('div', 'modal-foot');
  const note = el('span', 'modal-note', '');
  const spacer = el('span', 'spacer');
  const saveBtn = el('button', 'btn primary', '保存');
  foot.append(note, spacer, saveBtn);

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    errorBox.hidden = true;
    note.className = 'modal-note';
    note.textContent = '保存中…';

    const patch = {
      name: nameInput.value,
      repoPath: repo.getRepoPath(),
      baseBranch: repo.getBaseBranch(),
      appId: appInput.value,
      harness: harnessSel.value || view.harness || 'copilot',
      workerMcpServers: mcpValue,
      models: {},
    };
    const secret = secretInput.value.trim();
    if (secret) patch.appSecret = secret;
    for (const role of PROJECT_ROLES) {
      patch.models[role] = {
        // harness 统一：跟项目级走，四角色不再各存一份
        harness: harnessSel.value || view.harness || 'copilot',
        provider: providerSelects[role].value,
        model: modelInputs[role].value,
        reasoning: reasoningSelects[role].value,
      };
    }

    try {
      const res = await fetch('/api/projects/' + encodeURIComponent(view.id), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const failure = new Error(data.message || data.error || ('HTTP ' + res.status));
        failure.fix = data.fix;
        throw failure;
      }
      note.className = 'modal-note ok';
      // 只有连接相关字段（名称/仓库/appId/密钥）真变了才值得提重启；模型类改动已热生效
      const after = data.project || {};
      const connectionChanged =
        after.name !== view.name ||
        after.repoPath !== view.repoPath ||
        after.baseBranch !== view.baseBranch ||
        after.appId !== view.appId ||
        !!secret;
      note.textContent = connectionChanged
        ? '已保存 · 连接相关字段需重启进程生效'
        : '已保存 · 已生效';
      await refreshSnapshot();
      setTimeout(handle.destroy, 900);
    } catch (err) {
      showFormError(errorBox, '保存失败：', err.message, err.fix);
      note.textContent = '';
      saveBtn.disabled = false;
    }
  });

  holder.replaceChildren(form, errorBox, foot);
}

async function openProjectDelete(row) {
  const handle = openModal('删除项目', row.id);
  const holder = el('div');
  holder.append(el('div', 'modal-note', '加载中…'));
  handle.modal.append(holder);

  let view;
  try {
    view = await fetchProjectView(row.id);
  } catch (err) {
    holder.replaceChildren(el('div', 'modal-error', '读取失败：' + err.message));
    return;
  }

  const box = el('div');
  box.append(
    el('div', 'modal-warn', '将删除配置目录 data/projects/' + view.id + ' 下的 project.json 等文件。'),
    el('div', 'modal-note', '仓库目录 ' + (view.repoPath || '—') + ' 不会被删除。'),
    el('div', 'modal-note', '当前正在运行的飞书连接需重启进程后才会断开。'),
  );
  if (view.isDefault) {
    box.append(
      el(
        'div',
        'modal-error',
        '这是默认项目（defaultProjectId），不能删除。请先到设置页把默认项目改到别处。',
      ),
    );
  }

  const errorBox = el('div', 'modal-error');
  errorBox.hidden = true;

  const foot = el('div', 'modal-foot');
  const note = el('span', 'modal-note', '');
  const spacer = el('span', 'spacer');
  const cancel = el('button', 'btn', '取消');
  const confirmBtn = el('button', 'btn danger', '确认删除');
  if (view.isDefault) confirmBtn.disabled = true;
  foot.append(note, spacer, cancel, confirmBtn);

  cancel.addEventListener('click', handle.destroy);
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    errorBox.hidden = true;
    note.className = 'modal-note';
    note.textContent = '删除中…';
    try {
      const res = await fetch('/api/projects/' + encodeURIComponent(view.id), { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
      note.className = 'modal-note ok';
      note.textContent = '已删除 · 重启进程后生效';
      await refreshSnapshot();
      setTimeout(handle.destroy, 900);
    } catch (err) {
      errorBox.hidden = false;
      errorBox.textContent = '删除失败：' + err.message;
      note.textContent = '';
      confirmBtn.disabled = false;
    }
  });

  holder.replaceChildren(box, errorBox, foot);
}

async function loadActiveTasks(projectId) {
  if (!capabilities.manageTasks || tasksLoading.has(projectId)) return;
  tasksLoading.add(projectId);
  try {
    const res = await fetch('/api/tasks?projectId=' + encodeURIComponent(projectId), { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.message || data.error || ('HTTP ' + res.status));
    tasksByProject.set(projectId, Array.isArray(data.tasks) ? data.tasks : []);
    taskErrors.delete(projectId);
  } catch (err) {
    taskErrors.set(projectId, err.message || String(err));
  } finally {
    tasksLoading.delete(projectId);
    if (lastSnapshot) render(lastSnapshot);
  }
}

async function openTaskPath(target) {
  try {
    const res = await fetch('/api/open-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.message || data.error || ('HTTP ' + res.status));
    }
  } catch (err) {
    alert('打开文件夹失败：' + (err.message || String(err)));
  }
}

/** 任务 worktree 路径：可点则渲染成链接（系统文件管理器打开），否则退化为纯文本 */
function taskPathNode(target) {
  if (!capabilities.openPath) {
    const plain = el('div', 'task-path', target);
    plain.title = target;
    return plain;
  }
  const link = el('a', 'task-path', target);
  link.href = '#';
  link.title = '在文件管理器中打开：' + target;
  link.addEventListener('click', (event) => {
    event.preventDefault();
    void openTaskPath(target);
  });
  return link;
}

async function settleTask(projectId, taskId, action) {
  const pendingKey = projectId + '/' + taskId + '/' + action;
  if (pendingTaskActions.has(pendingKey)) return;
  pendingTaskActions.add(pendingKey);
  taskMessages.delete(projectId);
  if (lastSnapshot) render(lastSnapshot);
  try {
    const res = await fetch('/api/tasks/' + encodeURIComponent(taskId) + '/settle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, action }),
    });
    const data = await res.json().catch(() => ({}));
    const result = data.result;
    if (!res.ok || data.ok === false || (result && result.status === 'failed')) {
      throw new Error((result && result.message) || data.message || data.error || ('HTTP ' + res.status));
    }
    taskMessages.set(projectId, {
      ok: true,
      text:
        (result && result.message) ||
        (action === 'approve'
          ? '已合并修改内容，临时工作区保留，仍然可继续对话。'
          : action === 'restart'
            ? '已重开会话。'
            : '已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。'),
    });
  } catch (err) {
    taskMessages.set(projectId, { ok: false, text: '操作失败：' + (err.message || String(err)) });
  }
  tasksByProject.delete(projectId);
  await loadActiveTasks(projectId);
  pendingTaskActions.delete(pendingKey);
  if (lastSnapshot) render(lastSnapshot);
}

function taskControls(projectId) {
  const wrap = el('section', 'tasks');
  const head = el('div', 'tasks-head');
  head.append(el('span', 'tasks-title', 'Active 任务'));
  const tasks = tasksByProject.get(projectId);
  const right = el('span', 'task-meta', String(tasks ? tasks.length : 0) + ' 项');
  const reload = el('button', 'btn', '刷新');
  reload.disabled = tasksLoading.has(projectId);
  reload.addEventListener('click', () => {
    tasksByProject.delete(projectId);
    taskErrors.delete(projectId);
    taskMessages.delete(projectId);
    void loadActiveTasks(projectId);
  });
  right.append(reload);
  head.append(right);
  wrap.append(head);

  const error = taskErrors.get(projectId);
  if (error) {
    const line = el('div', 'task-error');
    line.append(el('span', null, '任务加载失败：' + error + ' '));
    const dismiss = el('button', 'btn', '清除');
    dismiss.addEventListener('click', () => {
      taskErrors.delete(projectId);
      if (lastSnapshot) render(lastSnapshot);
    });
    line.append(dismiss);
    wrap.append(line);
  } else if (tasksLoading.has(projectId) && !tasks) {
    wrap.append(el('div', 'task-empty', '正在加载任务…'));
  } else if (!tasks) {
    wrap.append(el('div', 'task-empty', '等待加载任务…'));
  } else if (tasks.length === 0) {
    wrap.append(el('div', 'task-empty', '当前没有 active 任务'));
  } else {
    const list = el('div', 'task-list');
    for (const task of tasks) {
      const row = el('div', 'task-row');
      const head = el('div', 'task-head');
      const title = el('div', 'task-title', task.title || task.taskId);
      title.title = task.title || task.taskId;
      head.append(title, el('div', 'task-meta',
        task.taskId + ' · ' + task.phase + ' · ' + (task.currentAgent || '—')));
      const actions = el('div', 'task-actions');
      const approvePending = pendingTaskActions.has(projectId + '/' + task.taskId + '/approve');
      const deletePending = pendingTaskActions.has(projectId + '/' + task.taskId + '/delete');
      const restartPending = pendingTaskActions.has(projectId + '/' + task.taskId + '/restart');
      const busy = approvePending || deletePending || restartPending;
      const restart = el('button', 'btn warn', restartPending ? '重开中…' : '重开');
      const approve = el('button', 'btn', approvePending ? '合并中…' : '合并');
      const del = el('button', 'btn danger', deletePending ? '删除中…' : '删除');
      restart.disabled = busy;
      approve.disabled = busy;
      del.disabled = busy;
      restart.title = '销毁当前会话、撤销本轮改动，从入口角色重来。不可撤销。';
      restart.addEventListener('click', () => {
        if (!window.confirm('重开会销毁当前会话并撤销本轮改动，不可撤销。继续？')) return;
        void settleTask(projectId, task.taskId, 'restart');
      });
      approve.addEventListener('click', () => {
        if (!window.confirm('合并会把本任务改动合并进主线；临时工作区会保留，任务仍可继续对话修改。确认合并？')) return;
        void settleTask(projectId, task.taskId, 'approve');
      });
      del.addEventListener('click', () => {
        if (!window.confirm('删除会删除本任务并清理临时工作区，任务彻底结束、无法继续对话，不可撤销。继续？')) return;
        void settleTask(projectId, task.taskId, 'delete');
      });
      actions.append(approve, restart, del);
      head.append(actions);
      row.append(head);
      if (task.worktreePath) row.append(taskPathNode(task.worktreePath));
      list.append(row);
    }
    wrap.append(list);
  }
  const message = taskMessages.get(projectId);
  if (message) wrap.append(el('div', 'task-' + (message.ok ? 'empty' : 'error'), message.text));
  return wrap;
}

function harnessControls(row) {
  const bar = el('div', 'harness-bar');
  const label = el('label', null, '绑定 Harness');
  const sel = el('select');
  const current = HARNESS_LABELS[row.harness] ? row.harness : 'copilot';
  for (const pair of HARNESS_OPTIONS) {
    const opt = el('option', null, pair[1]);
    opt.value = pair[0];
    if (pair[0] === current) opt.selected = true;
    sel.append(opt);
  }

  const activeTasks = tasksByProject.get(row.id) || [];
  const hasActive = activeTasks.length > 0;
  sel.disabled = !capabilities.switchHarness || hasActive;
  if (hasActive) {
    sel.title = '当前有活跃任务，完成后才能切换 Harness';
  } else if (!capabilities.switchHarness) {
    sel.title = '当前运行模式不支持切换 Harness';
  }

  const note = el('span', 'harness-note', '');
  const savedMsg = harnessMessages.get(row.id);
  if (hasActive) {
    note.textContent = '有活跃任务时不可切换';
  } else if (savedMsg) {
    note.textContent = savedMsg.text;
    note.className = 'harness-note ' + (savedMsg.ok ? 'ok' : 'err');
  }

  sel.addEventListener('change', async () => {
    const next = sel.value;
    sel.disabled = true;
    note.className = 'harness-note';
    note.textContent = '切换中…';
    try {
      const res = await fetch('/api/projects/' + encodeURIComponent(row.id) + '/harness', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ harness: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.message || data.error || ('HTTP ' + res.status));
      }
      row.harness = next;
      harnessMessages.set(row.id, { ok: true, text: '已切换到 ' + (HARNESS_LABELS[next] || next) });
      if (lastSnapshot) render(lastSnapshot);
    } catch (err) {
      sel.value = current;
      harnessMessages.set(row.id, { ok: false, text: '切换失败：' + (err.message || String(err)) });
      if (lastSnapshot) render(lastSnapshot);
    }
  });

  bar.append(label, sel, note);
  return bar;
}

function renderCard(row) {
  const channel = row.channel;
  const health = channel ? (channel.health || 'unknown') : 'unknown';
  const card = el('section', 'card ' + health);

  const head = el('div', 'card-head');
  head.append(el('span', 'card-name', row.name || row.id));
  if (row.id) head.append(el('span', 'card-id', row.id));
  head.append(el('span', 'badge ' + health, HEALTH_TEXT[health] || health));
  if (capabilities.reconnect) head.append(reconnectControls(row));
  if (capabilities.editProjects) head.append(projectControls(row));
  card.append(head);
  if (row.id) card.append(harnessControls(row));

  if (!channel) {
    card.append(el('div', 'scopes', '通信层尚未上报该项目状态（未启动或启动中）。'));
    if (capabilities.manageTasks) {
      card.append(taskControls(row.id));
      if (!tasksByProject.has(row.id) && !taskErrors.has(row.id)) void loadActiveTasks(row.id);
    }
    return card;
  }

  const grid = el('div', 'grid');
  grid.append(field('仓库', row.repoPath || '—'));
  grid.append(field('base 分支', row.baseBranch || '—'));
  grid.append(field('机器人名称', channel.botName || '—'));
  card.append(grid);

  if (channel.lastError) {
    const alert = el('div', 'alert');
    alert.append(
      el(
        'span',
        'alert-text',
        '[' + (channel.lastError.code || 'error') + '] ' + channel.lastError.message +
          '  ·  ' + fmtTime(channel.lastError.at),
      ),
    );
    if (capabilities.clearError) {
      const clear = el('button', 'btn', '清除');
      clear.title = '清掉这条报错（不影响连接与补发）';
      clear.addEventListener('click', () => {
        clear.disabled = true;
        fetch('/api/channels/' + encodeURIComponent(row.id) + '/clear-error', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) {
              throw new Error(data.message || data.error || 'HTTP ' + res.status);
            }
          })
          .catch((err) => {
            alert('清除失败：' + (err.message || String(err)));
          })
          .finally(() => {
            clear.disabled = false;
          });
      });
      alert.append(clear);
    }
    card.append(alert);
  }

  const perms = channel && channel.permissions;
  // 点过「重连」但还没拿到新一次检查结果时，旧结果先不显示，避免用户以为没刷新
  const pendingAt = reconnectPending.get(row.id);
  const waitingRecheck = pendingAt !== undefined && !(perms && perms.checkedAt > pendingAt);
  if (waitingRecheck) {
    card.append(el('div', 'scopes', '重连中，正在重新检测权限…'));
  } else if (pendingAt !== undefined) {
    reconnectPending.delete(row.id);
  }
  if (!waitingRecheck && perms) {
    if (perms.error) {
      card.append(el('div', 'scopes', '权限预检失败：' + perms.error + '（修好凭据/网络后点「重连」或刷新）'));
    } else {
      // 只列确实缺的项：权限齐全时不再把 10 几行全铺出来占地方。
      // 权限、事件、卡片回调分区并加醒目标题，避免混在一个「缺失权限」清单里分不清。
      const missingGroups = [];
      const missingRequired = perms.missingRequired || [];
      const missingEvents = perms.missingEvents || [];
      const missingCallbacks = perms.missingCallbacks || [];
      if (missingRequired.length > 0) {
        missingGroups.push({
          kind: 'scopes',
          title: '缺失权限',
          items: missingRequired.map((spec) => ({ key: spec.scope, description: spec.description })),
        });
      }
      if (missingEvents.length > 0) {
        missingGroups.push({
          kind: 'events',
          title: '缺失事件',
          items: missingEvents.map((spec) => ({ key: spec.event, description: spec.description })),
        });
      }
      if (missingCallbacks.length > 0) {
        missingGroups.push({
          kind: 'callbacks',
          title: '缺失卡片回调',
          items: missingCallbacks.map((spec) => ({ key: spec.event, description: spec.description })),
        });
      }
      if (missingGroups.length > 0) {
        const summary = [];
        if (missingRequired.length > 0) summary.push(missingRequired.length + ' 项权限');
        if (missingEvents.length > 0) summary.push(missingEvents.length + ' 项事件');
        if (missingCallbacks.length > 0) summary.push(missingCallbacks.length + ' 项卡片回调');
        const box = el('div', 'scopes scopes-box');
        box.append(el('div', 'scopes-summary', '权限预检未通过：缺 ' + summary.join('、')));
        for (const group of missingGroups) {
          const section = el('div', 'scopes-group ' + group.kind);
          section.append(el('div', 'scopes-title', group.title + '（' + group.items.length + ' 项）'));
          for (const item of group.items) {
            const scopeRow = el('div', 'scope-row missing');
            scopeRow.append(el('span', 'flag', '✗'));
            scopeRow.append(el('code', null, item.key));
            scopeRow.append(document.createTextNode(' ' + (item.description || '')));
            section.append(scopeRow);
          }
          box.append(section);
        }
        card.append(box);
      } else if (perms.ok) {
        card.append(el('div', 'scopes', '权限预检通过（' + (perms.grantedScopes || []).length + ' 项已开通）'));
      } else {
        card.append(el('div', 'scopes', '权限预检未通过，但没拿到缺失清单，请点「重连」或刷新重试。'));
      }

      const optional = perms.missingOptional || [];
      if (optional.length > 0) {
        card.append(el('div', 'scopes', '可选权限未开通：' + optional.map((s) => s.scope).join('、')));
      }
    }
  }

  if (capabilities.manageTasks) {
    card.append(taskControls(row.id));
    if (!tasksByProject.has(row.id) && !taskErrors.has(row.id)) void loadActiveTasks(row.id);
  }
  return card;
}

function modelRegistryReady() {
  // 「软件订阅」是内建供应商，模型按 harness 动态拉取，不要求先登记 models[]
  return !modelRegistry || modelRegistry.providers > 0;
}

async function loadModelRegistry() {
  try {
    const res = await fetch('/api/project-defaults', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    modelRegistry = {
      providers: (data.availableProviders || []).length,
      models: (data.availableModels || []).length,
    };
    if (lastSnapshot) render(lastSnapshot);
  } catch {
    /* 读不到就退回「可点」，让创建接口报具体错误 */
  }
}

const SETTINGS_PROVIDERS = '/settings?tab=providers';

function renderAddCard() {
  if (!modelRegistryReady()) {
    const blocked = el('button', 'add-card blocked');
    blocked.type = 'button';
    blocked.title = '还没有配置服务商或模型：先去设置页填「服务商」与「模型」';
    blocked.append(
      el('span', 'add-plus', '⚙'),
      el('span', null, '先设置服务商与模型，再添加仓库'),
    );
    blocked.addEventListener('click', () => { location.href = SETTINGS_PROVIDERS; });
    return blocked;
  }

  const card = el('button', 'add-card');
  card.type = 'button';
  card.append(el('span', 'add-plus', '＋'), el('span', null, '添加仓库（新建项目配置）'));
  card.addEventListener('click', () => void openProjectCreator());
  return card;
}

async function openProjectCreator() {
  const handle = openModal('添加仓库');
  const holder = el('div');
  holder.append(el('div', 'modal-note', '加载中…'));
  handle.modal.append(holder);

  let defaults;
  try {
    const res = await fetch('/api/project-defaults', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
    defaults = data;
  } catch (err) {
    holder.replaceChildren(el('div', 'modal-error', '读取配置失败：' + err.message));
    return;
  }

  if (!(defaults.availableProviders || []).length) {
    const go = el('button', 'btn primary', '去设置服务商与模型');
    go.addEventListener('click', () => { location.href = SETTINGS_PROVIDERS; });
    const note = el('div', 'modal-note', '还没有可用的服务商。请先在设置页添加，或直接使用「软件订阅」。');
    holder.replaceChildren(note, go);
    return;
  }

  const idInput = textInput('', '英文 / 数字 / . _ -，作为目录名');
  const nameInput = textInput('', '项目名称');
  const appInput = textInput('', 'cli_xxx');
  const secretInput = textInput('', '飞书应用 appSecret');
  secretInput.autocomplete = 'off';

  // 校验门（2026-12-13）：机器人检测 + 仓库 git 校验都过了，才展开下面的 harness 与各 agent 设置
  let botOk = false;
  let repoOk = false;
  let roleSection = null;
  const roleGate = el(
    'div',
    'modal-note',
    '把项目 id / 名称 / 仓库路径 / 机器人信息填好，机器人检测与仓库 git 校验都通过之后，下面这里才会展开。',
  );
  const gateRole = () => {
    const ready = botOk && repoOk;
    if (roleSection) roleSection.hidden = !ready;
    roleGate.hidden = ready;
  };
  const repo = repoSection({}, (ok) => {
    repoOk = ok;
    gateRole();
  });

  // 「检测机器人信息」：先在浏览器这侧确认凭据有效、这个机器人没被别的项目用过（2026-12-13 用户要求）
  const botRow = el('div', 'modal-botrow');
  const botBtn = el('button', 'btn', '检测机器人信息');
  const botNote = el('span', 'modal-note', '');
  botRow.append(botBtn, botNote);
  botBtn.addEventListener('click', async () => {
    const appId = appInput.value.trim();
    const appSecret = secretInput.value.trim();
    if (!appId || !appSecret) {
      botNote.className = 'modal-note bad';
      botNote.textContent = 'App ID 与 appSecret 都要填。';
      return;
    }
    botBtn.disabled = true;
    botNote.className = 'modal-note';
    botNote.textContent = '正在检测…';
    try {
      const res = await fetch('/api/onboard/bot-info', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId, appSecret, projectId: idInput.value.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) {
        botNote.className = 'modal-note bad';
        botNote.textContent = data.message || '没检测到，请核对 App ID 与 appSecret。';
        return;
      }
      if (data.duplicate) {
        botNote.className = 'modal-note bad';
        botNote.textContent = '这个机器人已经用在项目「' + data.duplicate + '」上了，换一个吧。';
        return;
      }
      botNote.className = 'modal-note ok';
      botNote.textContent = '✓ 机器人：' + (data.name || '（没拿到名字）');
      botOk = true;
      gateRole();
    } catch (err) {
      botNote.className = 'modal-note bad';
      botNote.textContent = '检测失败：' + err.message;
    } finally {
      botBtn.disabled = false;
    }
  });

  const form = el('div');
  form.append(
    formRow('项目 id', 'id', idInput, '创建后不可改；决定 data/projects/<id> 目录名'),
    formRow('项目名称', 'name', nameInput),
    repo.node,
    formRow('机器人 appId', 'appId', appInput, '同一 appId 不能绑定两个项目'),
    formRow('机器人 appSecret', 'appSecret', secretInput, '启动时要能连上飞书；仅测试可填占位值'),
    botRow,
    roleGate,
  );

  roleSection = el('section', 'role-section');
  roleSection.hidden = true;
  const harnessPick = el('select');
  for (const pair of HARNESS_OPTIONS) {
    const opt = el('option', null, pair[1]);
    opt.value = pair[0];
    harnessPick.append(opt);
  }
  harnessPick.value = defaults.harness || 'copilot';
  roleSection.append(
    formRow('工具', 'harness', harnessPick, '先把它装好并登录；四个角色统一用它，以后在观察页「项目信息」里换'),
  );
  roleSection.append(el('h3', null, '各 agent 的模型与思考强度'));
  const roleHead = el('div', 'role-row role-head');
  roleHead.append(
    el('span', 'role-name', 'agent'),
    el('span', null, 'provider'),
    el('span', null, '模型'),
    el('span', null, '思考强度'),
  );
  roleSection.append(roleHead);

  const pickerView = {
    harness: harnessPick.value,
    availableModels: defaults.availableModels || [],
    modelEntries: defaults.modelEntries || [],
    availableModelsByHarness: defaults.availableModelsByHarness || {
      copilot: defaults.availableModels || [],
      zcode: defaults.availableModels || [],
      codex: defaults.availableModels || [],
      antigravity: [],
      dsh: [],
    },
  };
  const modelRefreshes = [];

  const providerSelects = {};
  const modelInputs = {};
  const reasoningSelects = {};
  const roleNote = el('div', 'sec-hint', '');
  const explains = agentExplains(defaults.agents);
  for (const role of PROJECT_ROLES) {
    const roleRow = el('div', 'role-row');
    const nameCell = el('span', 'role-name', role);
    // 名字右侧一个问号，介绍收在 hover 里，别把表格撑乱
    if (explains[role]) {
      const q = el('span', 'onb-q', '?');
      q.title = explains[role];
      nameCell.append(q);
    }
    roleRow.append(nameCell);

    const providerSel = providerSelectFor(
      SUBSCRIPTION_PROVIDER,
      defaults.availableProviders,
      harnessPick.value === 'antigravity',
      harnessPick.value === 'dsh',
    );
    const modelInput = el('select');
    modelRefreshes.push(wireModelPicker({
      select: modelInput,
      providerSelect: providerSel,
      view: pickerView,
      note: roleNote,
    }));

    const sel = el('select');
    for (const pair of REASONING_OPTIONS) {
      const opt = el('option', null, pair[1]);
      opt.value = pair[0];
      if (pair[0] === '') opt.selected = true;
      sel.append(opt);
    }

    providerSelects[role] = providerSel;
    modelInputs[role] = modelInput;
    reasoningSelects[role] = sel;
    roleRow.append(providerSel, modelInput, sel);
    roleSection.append(roleRow);
  }
  roleSection.append(roleNote);
  form.append(roleSection);

  // Antigravity 只允许软件订阅：切到它时把各角色 provider 锁到「软件订阅」并重新拉订阅模型
  const syncHarnessProviders = () => {
    const subscriptionOnly = harnessPick.value === 'antigravity';
    for (const role of PROJECT_ROLES) {
      const sel = providerSelects[role];
      if (sel) fillProviderSelect(sel, sel.value, defaults.availableProviders, subscriptionOnly, harnessPick.value === 'dsh');
    }
  };
  harnessPick.addEventListener('change', () => {
    pickerView.harness = harnessPick.value;
    syncHarnessProviders();
    for (const refresh of modelRefreshes) void refresh(false);
  });
  syncHarnessProviders();

  // 工人 MCP 工具：按项目配置，新建时默认「全部」（= 不限制）
  const mcpSection = el('section', 'mcp-section');
  mcpSection.append(el('h3', null, '工人可用的 MCP 工具'));
  mcpSection.append(
    el('div', 'sec-hint', '只影响本项目的工人会话；包工头与记忆归纳恒为全禁。'),
  );
  let mcpValue = null;
  mcpSection.append(
    buildMcpControl({}, null, (next) => {
      mcpValue = next;
    }),
  );
  form.append(mcpSection);

  form.append(el('div', 'modal-warn', '创建后需重启进程才会生效。首个项目会自动设为默认项目。仓库本身不会被改动。'));

  const errorBox = el('div', 'modal-error');
  errorBox.hidden = true;

  const foot = el('div', 'modal-foot');
  const note = el('span', 'modal-note', '');
  const spacer = el('span', 'spacer');
  const cancel = el('button', 'btn', '取消');
  const saveBtn = el('button', 'btn primary', '创建');
  foot.append(note, spacer, cancel, saveBtn);

  cancel.addEventListener('click', handle.destroy);
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    errorBox.hidden = true;
    note.className = 'modal-note';
    note.textContent = '创建中…';

    const payload = {
      id: idInput.value.trim(),
      name: nameInput.value.trim(),
      repoPath: repo.getRepoPath(),
      baseBranch: repo.getBaseBranch(),
      appId: appInput.value.trim(),
      appSecret: secretInput.value.trim(),
      harness: harnessPick.value,
      ...(mcpValue === null ? {} : { workerMcpServers: mcpValue }),
      models: {},
    };
    for (const role of PROJECT_ROLES) {
      payload.models[role] = {
        harness: harnessPick.value,
        provider: providerSelects[role].value,
        model: modelInputs[role].value.trim(),
        reasoning: reasoningSelects[role].value,
      };
    }

    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const failure = new Error(data.message || data.error || ('HTTP ' + res.status));
        failure.fix = data.fix;
        throw failure;
      }
      note.className = 'modal-note ok';
      note.textContent = data.project && data.project.isDefault
        ? '已创建并设为默认项目 · 需重启进程生效'
        : '已创建 · 需重启进程生效';
      await refreshSnapshot();
      setTimeout(handle.destroy, 900);
    } catch (err) {
      showFormError(errorBox, '创建失败：', err.message, err.fix);
      note.textContent = '';
      saveBtn.disabled = false;
    }
  });

  holder.replaceChildren(form, errorBox, foot);
}

function render(snapshot) {
  lastSnapshot = snapshot;
  capabilities = snapshot.capabilities || { reconnect: false, editProjects: false, createProject: false, manageTasks: false, restart: false, openPath: false };
  document.getElementById('generated').textContent = '更新于 ' + fmtTime(snapshot.generatedAt);
  restartControls();
  const main = document.getElementById('projects');
  main.replaceChildren();
  const rows = searchTerm
    ? snapshot.projects.filter((row) =>
        [row.name, row.id, row.repoPath].some((value) =>
          String(value || '').toLowerCase().includes(searchTerm),
        ),
      )
    : snapshot.projects;
  if (!rows.length) {
    main.append(el('div', 'empty', searchTerm ? '没有匹配的项目。' : '没有加载到任何项目。'));
  } else {
    for (const row of rows) main.append(renderCard(row));
  }
  if (capabilities.createProject && !searchTerm) main.append(renderAddCard());
}

function setLink(state) {
  const dot = document.getElementById('link-dot');
  const text = document.getElementById('link-text');
  dot.className = 'dot ' + state;
  text.textContent = state === 'live' ? '实时推送' : state === 'poll' ? '轮询回退' : '离线';
}

let pollTimer;
function startPolling() {
  setLink('poll');
  const tick = async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      render(await res.json());
    } catch {
      setLink('off');
    }
  };
  void tick();
  pollTimer = setInterval(tick, 5000);
}

function connect() {
  void loadModelRegistry();
  if (typeof EventSource === 'undefined') {
    startPolling();
    return;
  }
  const es = new EventSource('/api/events');
  let opened = false;
  es.addEventListener('snapshot', (evt) => {
    opened = true;
    setLink('live');
    try { render(JSON.parse(evt.data)); } catch { /* 忽略坏帧，等下一帧 */ }
  });
  es.onerror = () => {
    // 交给 EventSource 自动重连；长时间未恢复则退回轮询
    setLink('off');
    if (!opened) {
      es.close();
      startPolling();
    }
  };
}

/* ---------- 资源版本自检 ----------
 *
 * 进程重启后面板 JS 换了，但已经打开的标签页还在跑旧脚本：界面上看不出任何差异
 * （「下拉里少一项」这种最难发现）。所以拿自身 script 的 ?v= 与首页当前的 ?v= 比对，
 * 不一致就提示刷新。不带 ?v= 的旧服务端直接跳过，不报错。
 */
const ownAssetVersion = (() => {
  const script = [...document.querySelectorAll('script[src]')]
    .map((node) => node.getAttribute('src') || '')
    .find((src) => src.indexOf('/app.js') === 0);
  const matched = script ? /[?&]v=([0-9a-z]+)/.exec(script) : null;
  return matched ? matched[1] : '';
})();

let staleBarShown = false;
function showStaleBar() {
  if (staleBarShown) return;
  staleBarShown = true;
  const bar = el('div', 'stale-bar');
  bar.append(el('span', null, '面板已更新（后台进程重启过），当前页面仍是旧版。'));
  const reload = el('button', 'btn primary', '刷新');
  reload.addEventListener('click', () => location.reload());
  bar.append(reload);
  document.body.append(bar);
}

function watchAssetVersion() {
  if (!ownAssetVersion) return;
  const check = async () => {
    try {
      const res = await fetch('/', { cache: 'no-store' });
      if (!res.ok) return;
      const matched = /app\.js\?v=([0-9a-z]+)/.exec(await res.text());
      if (matched && matched[1] !== ownAssetVersion) showStaleBar();
    } catch { /* 离线时静默，不刷提示 */ }
  };
  void check();
  setInterval(check, 15000);
}

/* ---------- 设置页 ---------- */

const fileLabel = (file) => (file === 'config' ? 'data/config.json' : 'data/' + file + '.json');

function fmtDefaultOf(field) {
  const d = field.defaultValue;
  if (d === undefined || d === null) return '（未设）';
  return String(d);
}

/*
 * MCP server 多选清单。
 *
 * 打开设置页就向 harness 要一次清单（GET /api/mcp-servers → rpc.mcp.discover）：
 * ~/.copilot/mcp-config.json 只是来源之一，插件与内建 server 不在那个文件里。
 *
 * 语义：「全部」= 删掉配置键（回到默认全开，onChange(null)）；「无」= 显式空数组（全禁）。
 */
function buildMcpControl(field, value, onChange) {
  const wrap = el('div', 'mcp-picker');
  const toolbar = el('div', 'mcp-toolbar');
  const allBtn = el('button', 'btn tiny', '全部');
  const noneBtn = el('button', 'btn tiny', '无');
  const reloadBtn = el('button', 'btn tiny', '刷新清单');
  const status = el('span', 'mcp-status', '加载中…');
  toolbar.append(allBtn, noneBtn, reloadBtn, status);
  const grid = el('div', 'mcp-grid');
  wrap.append(toolbar, grid);

  let servers = [];
  let selected = Array.isArray(value) ? new Set(value) : null;

  const chosen = () => (selected === null ? new Set(servers.map((s) => s.name)) : selected);

  const paint = () => {
    grid.replaceChildren();
    if (servers.length === 0) {
      grid.append(el('div', 'empty-small', '没有可用的 MCP server。'));
      return;
    }
    const picked = chosen();
    for (const server of servers) {
      const row = el('label', 'mcp-item');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = picked.has(server.name);
      box.addEventListener('change', () => {
        const next = chosen();
        if (box.checked) next.add(server.name);
        else next.delete(server.name);
        selected = next;
        onChange([...next].sort());
      });
      row.append(box, el('span', 'mcp-name', server.name));
      const meta = [server.type, server.source].filter(Boolean).join(' · ');
      if (meta) row.append(el('span', 'mcp-meta', meta));
      grid.append(row);
    }
  };

  const load = async () => {
    status.className = 'mcp-status';
    status.textContent = '加载中…';
    try {
      const res = await fetch('/api/mcp-servers', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || 'HTTP ' + res.status);
      servers = data.servers || [];
      status.textContent = servers.length ? '共 ' + servers.length + ' 个' : '没有可用的 server';
    } catch (err) {
      servers = [];
      status.className = 'mcp-status bad';
      status.textContent = '清单读取失败：' + err.message;
    }
    paint();
  };

  allBtn.addEventListener('click', () => {
    selected = null;
    onChange(null);
    paint();
  });
  noneBtn.addEventListener('click', () => {
    selected = new Set();
    onChange([]);
    paint();
  });
  reloadBtn.addEventListener('click', () => void load());

  void load();
  return wrap;
}

function buildControl(field, value, onChange, projectOptions) {
  if (field.kind === 'mcpServers') {
    return buildMcpControl(field, value, onChange);
  }
  if (field.kind === 'project') {
    const projects = projectOptions || [];
    const current = value === undefined || value === null ? '' : String(value);
    // 还没有任何项目时退回手填，否则连默认项目都设不了
    if (projects.length === 0) {
      const input = el('input');
      input.type = 'text';
      input.value = current;
      input.placeholder = 'data/projects 下暂无项目，可直接填 id';
      input.addEventListener('input', () => onChange(input.value));
      return input;
    }
    const sel = el('select');
    if (!current) {
      const o = el('option', null, '（未设）');
      o.value = '';
      o.disabled = true;
      o.selected = true;
      sel.append(o);
    } else if (!projects.some((p) => p.id === current)) {
      // 当前值对应的项目已不在 data/projects 里：保留可见，不改写配置
      const o = el('option', null, current + '（未找到该项目）');
      o.value = current;
      o.selected = true;
      sel.append(o);
    }
    for (const p of projects) {
      const o = el('option', null, p.name === p.id ? p.id : p.name + '（' + p.id + '）');
      o.value = p.id;
      if (p.id === current) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }
  if (field.kind === 'enum') {
    const sel = el('select');
    for (const opt of field.options || []) {
      const o = el('option', null, opt);
      o.value = opt;
      if (opt === value) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }
  if (field.kind === 'stringList') {
    const ta = el('textarea');
    ta.value = Array.isArray(value) ? value.join('\\n') : '';
    ta.placeholder = '每行一个';
    ta.addEventListener('input', () =>
      onChange(ta.value.split('\\n').map((s) => s.trim()).filter(Boolean)),
    );
    return ta;
  }
  const input = el('input');
  input.type = field.kind === 'int' ? 'number' : 'text';
  if (field.kind === 'int') {
    if (field.min !== undefined) input.min = String(field.min);
    if (field.max !== undefined) input.max = String(field.max);
  }
  input.value = value === undefined || value === null ? '' : String(value);
  if (field.hint) input.placeholder = field.hint;
  input.addEventListener('input', () => {
    if (field.kind === 'int') {
      if (input.value === '') {
        onChange(null);
        return;
      }
      const n = Number(input.value);
      onChange(Number.isNaN(n) ? input.value : n);
    } else {
      onChange(input.value);
    }
  });
  return input;
}

function bootSettings() {
  document.title = 'SuperAgent 设置';
  const h1 = document.querySelector('header h1');
  if (h1) h1.textContent = 'SuperAgent 设置';
  const sub = document.querySelector('header .sub');
  if (sub) sub.textContent = '写入 data/*.json · 服务商与模型保存即生效，运行参数需重启进程生效';
  const searchBar = document.getElementById('search-bar');
  if (searchBar) searchBar.hidden = true;
  const projects = document.getElementById('projects');
  if (projects) projects.hidden = true;
  const gear = document.getElementById('gear');
  if (gear) {
    gear.href = '/';
    gear.textContent = '← 观察面';
  }

  const root = document.getElementById('settings-root');
  root.hidden = false;

  const nav = el('nav', 'settings-nav');
  const body = el('div', 'settings-body');
  const layout = el('div', 'settings-layout');
  layout.append(nav, body);
  const savebar = el('div', 'savebar');
  root.append(layout, savebar);

  const hint = el('span', 'save-hint', '加载中…');
  const spacer = el('span', 'spacer');
  const revertBtn = el('button', 'btn', '撤销更改');
  const saveBtn = el('button', 'btn primary', '保存');
  savebar.append(hint, spacer, revertBtn, saveBtn);

  const dirty = new Map();
  let providerDraft = [];
  let modelDraft = [];
  let entityTouched = false;
  let view = null;
  // 观察面的「先设置服务商与模型」直接落到服务商面板
  let active = new URLSearchParams(location.search).get('tab') === 'providers' ? 'providers' : 'global';

  const setDirty = (sectionId, path, value) => {
    const key = sectionId + '|' + path;
    dirty.set(key, value);
    const row = body.querySelector('[data-key="' + key + '"]');
    if (row) row.classList.add('changed');
    updateSavebar();
  };

  const resetDrafts = () => {
    entityTouched = false;
    providerDraft = (view.providers || []).map((p) => ({
      originalName: p.name,
      name: p.name,
      baseUrl: p.baseUrl,
      type: p.type,
      apiKey: p.apiKey,
      builtIn: !!p.builtIn,
    }));
    modelDraft = (view.models || []).map((m) => ({
      id: m.id,
      displayName: m.displayName,
      provider: m.provider,
      contextLength: m.contextLength === undefined ? '' : m.contextLength,
    }));
  };

  const updateSavebar = () => {
    const n = dirty.size + (entityTouched ? 1 : 0);
    saveBtn.disabled = n === 0;
    revertBtn.disabled = n === 0;
    if (n > 0) {
      hint.className = 'save-hint';
      hint.textContent = n + ' 项待保存';
    } else if (hint.className === 'save-hint' && /项待保存/.test(hint.textContent)) {
      hint.textContent = '';
    }
  };

  const labelOf = (id) => {
    if (id === 'providers') return '服务商';
    const section = (view.sections || []).find((s) => s.id === id);
    return section ? section.label : id;
  };

  const renderSectionPanel = (section) => {
    const panel = el('section', 'settings-panel');
    const head = el('div', 'panel-head');
    head.append(el('h2', null, section.label), el('span', 'file', fileLabel(section.file)));
    const resetWrap = el('span', 'reset');
    const resetBtn = el('button', 'btn', '恢复默认');
    resetBtn.title = '删除该组在文件中的显式值，回到代码默认';
    resetBtn.addEventListener('click', () => {
      for (const field of section.fields) dirty.set(section.id + '|' + field.path, null);
      render();
    });
    resetWrap.append(resetBtn);
    head.append(resetWrap);
    panel.append(head);

    for (const field of section.fields) {
      const key = section.id + '|' + field.path;
      const row = el('div', 'srow');
      row.dataset.key = key;
      if (dirty.has(key)) row.classList.add('changed');

      const label = el('div', 'slabel');
      label.append(document.createTextNode(field.label));
      label.append(el('span', 'path', (section.prefix ? section.prefix + '.' : '') + field.path));

      const ctlWrap = el('div');
      const current = dirty.has(key) ? dirty.get(key) : field.value;
      ctlWrap.append(
        buildControl(field, current, (v) => setDirty(section.id, field.path, v), view.projects || []),
      );

      const meta = el('div', 'smeta');
      if (field.kind === 'mcpServers') {
        meta.append(el('span', 'def', '默认 全部启用'));
      } else {
        meta.append(el('span', 'def', '默认 ' + fmtDefaultOf(field)));
      }
      if (field.unit) meta.append(document.createTextNode(' ' + field.unit));
      if (field.hint) meta.append(document.createTextNode(' · ' + field.hint));

      row.append(label, ctlWrap, meta);
      panel.append(row);
    }
    return panel;
  };

  const entityHead = (labels, className) => {
    const head = el('div', className ? 'entity-head ' + className : 'entity-head');
    for (const label of labels) head.append(el('span', null, label));
    head.append(el('span', null, '操作'));
    return head;
  };

  const renderProviderRow = (index) => {
    const draft = providerDraft[index];
    const row = el('div', 'entity-row');

    const nameInput = el('input');
    nameInput.type = 'text';
    nameInput.value = draft.name;
    nameInput.placeholder = '服务商名称';
    nameInput.addEventListener('input', () => {
      draft.name = nameInput.value;
      entityTouched = true;
      updateSavebar();
    });

    const urlInput = el('input');
    urlInput.type = 'text';
    urlInput.value = draft.baseUrl;
    urlInput.placeholder = 'https://api.example.com/v1';
    urlInput.addEventListener('input', () => {
      draft.baseUrl = urlInput.value;
      entityTouched = true;
      updateSavebar();
    });

    const typeSel = el('select');
    const types = ['openai', 'azure', 'anthropic', 'google'];
    if (draft.type && types.indexOf(draft.type) === -1) types.unshift(draft.type);
    for (const opt of types) {
      const o = el('option', null, opt);
      o.value = opt;
      if (opt === draft.type) o.selected = true;
      typeSel.append(o);
    }
    typeSel.addEventListener('change', () => {
      draft.type = typeSel.value;
      entityTouched = true;
      updateSavebar();
    });

    const keyInput = el('input');
    keyInput.type = 'text';
    keyInput.value = draft.apiKey;
    keyInput.placeholder = 'API Key';
    keyInput.addEventListener('input', () => {
      draft.apiKey = keyInput.value;
      entityTouched = true;
      updateSavebar();
    });

    const actions = el('div', 'col-actions');
    if (draft.builtIn) {
      // 内建「软件订阅」不落盘：接口地址/密钥由 harness 自己的登录态决定
      nameInput.readOnly = true;
      urlInput.disabled = true;
      urlInput.value = '';
      urlInput.placeholder = '内建：使用 harness 自己登录的订阅';
      typeSel.disabled = true;
      typeSel.replaceChildren(el('option', null, 'subscription'));
      keyInput.disabled = true;
      keyInput.value = '';
      keyInput.placeholder = '无需填写';
      row.classList.add('builtin');
      actions.append(el('span', 'role-provider', '内建'));
    } else {
      const del = el('button', 'btn danger', '删除');
      del.addEventListener('click', () => {
        providerDraft.splice(index, 1);
        entityTouched = true;
        render();
      });
      actions.append(del);
    }

    row.append(nameInput, urlInput, typeSel, keyInput, actions);
    return row;
  };

  const renderModelRow = (index) => {
    const draft = modelDraft[index];
    const row = el('div', 'entity-row model-row');

    // 既可手输也可下拉（2026-12-13）：文本框 + 右侧一个小箭头，点开的列表来自该服务商的 /models
    const idInput = el('input');
    idInput.type = 'text';
    idInput.value = draft.id;
    idInput.placeholder = '输入或点右边选一个';
    idInput.addEventListener('input', () => {
      draft.id = idInput.value;
      entityTouched = true;
      updateSavebar();
    });
    const idList = el('div', 'combo-list');
    idList.hidden = true;
    const idToggle = el('button', 'combo-toggle', '▾');
    idToggle.type = 'button';
    idToggle.title = '从服务商的模型清单里选一个';
    idToggle.addEventListener('click', () => {
      idList.hidden = !idList.hidden;
    });
    const idWrap = el('span', 'combo-wrap');
    idWrap.append(idInput, idToggle, idList);
    document.addEventListener('click', (ev) => {
      if (!idWrap.contains(ev.target)) idList.hidden = true;
    });

    const nameInput = el('input');
    nameInput.type = 'text';
    nameInput.value = draft.displayName;
    nameInput.placeholder = '显示名称';
    nameInput.addEventListener('input', () => {
      draft.displayName = nameInput.value;
      entityTouched = true;
      updateSavebar();
    });

    const providerSel = el('select');
    const names = providerDraft
      .map((p) => p.name.trim())
      .filter((name) => name && name !== SUBSCRIPTION_PROVIDER);
    if (draft.provider && draft.provider !== SUBSCRIPTION_PROVIDER && names.indexOf(draft.provider) === -1) {
      names.unshift(draft.provider);
    }
    if (names.length === 0) {
      const o = el('option', null, '（请先添加非订阅服务商）');
      o.value = '';
      providerSel.append(o);
    }
    for (const name of names) {
      const o = el('option', null, name);
      o.value = name;
      if (name === draft.provider) o.selected = true;
      providerSel.append(o);
    }
    providerSel.addEventListener('change', () => {
      draft.provider = providerSel.value;
      entityTouched = true;
      updateSavebar();
    });

    let loadedFor = '';
    const loadProviderModels = async () => {
      const provider = providerSel.value;
      if (!provider || provider === loadedFor) return;
      loadedFor = provider;
      try {
        const res = await fetch('/api/provider-models?provider=' + encodeURIComponent(provider), {
          cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (loadedFor !== provider) return;
        const list = Array.isArray(data.models) ? data.models : [];
        idList.replaceChildren();
        for (const id of list) {
          const item = el('div', 'combo-item', id);
          item.addEventListener('click', () => {
            idInput.value = id;
            draft.id = id;
            idList.hidden = true;
            entityTouched = true;
            updateSavebar();
          });
          idList.append(item);
        }
        if (!idList.children.length) idList.append(el('div', 'combo-item dim', '（这个服务商没给模型清单，直接手输吧）'));
      } catch {
        loadedFor = '';
      }
    };
    providerSel.addEventListener('change', () => {
      loadedFor = '';
      void loadProviderModels();
    });
    // 一进设置页就把清单拉好（2026-12-13）：下拉框要有选项才点得开
    void loadProviderModels();

    const tokensInput = el('input');
    tokensInput.type = 'number';
    tokensInput.min = '0';
    tokensInput.value = draft.contextLength === '' ? '' : String(draft.contextLength);
    tokensInput.placeholder = '可选';
    tokensInput.addEventListener('input', () => {
      draft.contextLength = tokensInput.value;
      entityTouched = true;
      updateSavebar();
    });

    const actions = el('div', 'col-actions');
    const del = el('button', 'btn danger', '删除');
    del.addEventListener('click', () => {
      modelDraft.splice(index, 1);
      entityTouched = true;
      render();
    });
    actions.append(del);

    row.append(idWrap, nameInput, providerSel, tokensInput, actions);
    return row;
  };

  const renderProvidersPanel = () => {
    const panel = el('section', 'settings-panel');
    const head = el('div', 'panel-head');
    head.append(el('h2', null, '服务商'), el('span', 'file', 'data/config.json · providers'));
    const addWrap = el('span', 'reset');
    const addBtn = el('button', 'btn', '添加服务商');
    addBtn.addEventListener('click', () => {
      providerDraft.push({ originalName: '', name: '', baseUrl: '', type: 'openai', apiKey: '' });
      entityTouched = true;
      render();
    });
    addWrap.append(addBtn);
    head.append(addWrap);
    panel.append(head);
    panel.append(entityHead(['名称', '接口地址', '协议类型', 'API Key'], null));
    if (providerDraft.length === 0) {
      panel.append(el('div', 'empty-small', '尚未配置服务商。'));
    }
    providerDraft.forEach((_, index) => panel.append(renderProviderRow(index)));
    return panel;
  };

  const renderModelsPanel = () => {
    const panel = el('section', 'settings-panel');
    const head = el('div', 'panel-head');
    head.append(el('h2', null, '模型'), el('span', 'file', 'data/config.json · models'));
    const nonSubProviders = providerDraft
      .map((p) => p.name.trim())
      .filter((name) => name && name !== SUBSCRIPTION_PROVIDER);
    const addWrap = el('span', 'reset');
    const addBtn = el('button', 'btn', '添加模型');
    addBtn.disabled = nonSubProviders.length === 0;
    if (addBtn.disabled) {
      addBtn.title = '只有「软件订阅」时不能添加模型：订阅模型在项目弹层直接选，请先添加一个非订阅服务商';
    }
    addBtn.addEventListener('click', () => {
      if (nonSubProviders.length === 0) return;
      modelDraft.push({
        id: '',
        displayName: '',
        provider: nonSubProviders[0],
        contextLength: '',
      });
      entityTouched = true;
      render();
    });
    addWrap.append(addBtn);
    head.append(addWrap);
    panel.append(head);
    if (nonSubProviders.length === 0) {
      panel.append(
        el(
          'div',
          'empty-small bad',
          '当前只有内建「软件订阅」。订阅模型在项目弹层里直接读取选择，不在这张模型登记表里；要在这里添加模型，请先添加一个非订阅服务商（如 teamrouter）。',
        ),
      );
    }
    panel.append(entityHead(['模型 ID', '显示名称', '供应商', '上下文窗口'], 'model-row'));
    if (modelDraft.length === 0) {
      panel.append(el('div', 'empty-small', '尚未配置模型。'));
    }
    modelDraft.forEach((_, index) => panel.append(renderModelRow(index)));
    return panel;
  };

  const render = () => {
    nav.replaceChildren();
    body.replaceChildren();

    const ids = ['global', 'providers'].concat(
      (view.sections || []).map((s) => s.id).filter((id) => id !== 'global'),
    );
    for (const id of ids) {
      const btn = el('button', id === active ? 'active' : null, labelOf(id));
      btn.addEventListener('click', () => {
        active = id;
        render();
      });
      nav.append(btn);
    }

    for (const id of ids) {
      const panels =
        id === 'providers'
          ? [renderProvidersPanel(), renderModelsPanel()]
          : [renderSectionPanel((view.sections || []).find((s) => s.id === id))];
      for (const panel of panels) {
        if (id !== active) panel.hidden = true;
        body.append(panel);
      }
    }
    updateSavebar();
  };

  const load = async () => {
    hint.className = 'save-hint';
    hint.textContent = '加载中…';
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      view = await res.json();
      dirty.clear();
      resetDrafts();
      render();
      hint.textContent =
        view.errors && view.errors.length ? '部分文件读取失败：' + view.errors.join('；') : '';
    } catch (err) {
      hint.className = 'save-hint bad';
      hint.textContent = '加载失败：' + err.message;
    }
  };

  const doSave = async () => {
    // 服务商改名时让引用它的模型跟着走（否则后端会判「指向不存在的服务商」）
    for (const p of providerDraft) {
      const next = p.name.trim();
      if (p.originalName && next && p.originalName !== next) {
        for (const m of modelDraft) {
          if (m.provider === p.originalName) m.provider = next;
        }
      }
    }

    const sections = {};
    for (const [key, value] of dirty) {
      const idx = key.indexOf('|');
      const sid = key.slice(0, idx);
      const path = key.slice(idx + 1);
      (sections[sid] = sections[sid] || {})[path] = value;
    }
    const payload = {};
    if (dirty.size) payload.sections = sections;
    if (entityTouched) {
      payload.providers = providerDraft.map((p) => ({
        name: p.name,
        originalName: p.originalName || p.name,
        baseUrl: p.baseUrl,
        type: p.type,
        apiKey: p.apiKey,
      }));
      payload.models = modelDraft.map((m) => ({
        id: m.id,
        displayName: m.displayName,
        provider: m.provider,
        contextLength: m.contextLength === '' ? undefined : m.contextLength,
      }));
    }
    if (!payload.sections && !payload.providers) return;

    saveBtn.disabled = true;
    revertBtn.disabled = true;
    hint.className = 'save-hint';
    hint.textContent = '保存中…';
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || 'HTTP ' + res.status);
      await load();
      hint.className = 'save-hint ok';
      // 服务商与模型是进程内现读的，保存即生效；其它运行参数在启动时就读进了内存
      hint.textContent =
        '已保存 · ' +
        [payload.providers ? '服务商与模型已生效' : '', payload.sections ? '运行参数需重启进程生效' : '']
          .filter(Boolean)
          .join('，');
    } catch (err) {
      hint.className = 'save-hint bad';
      hint.textContent = '保存失败：' + err.message;
      updateSavebar();
    }
  };

  revertBtn.addEventListener('click', () => {
    dirty.clear();
    resetDrafts();
    render();
    hint.className = 'save-hint';
    hint.textContent = '已撤销未保存的更改';
  });
  saveBtn.addEventListener('click', () => void doSave());

  void load();
}

function bootHelp() {
  document.title = 'SuperAgent 指令';
  const h1 = document.querySelector('header h1');
  if (h1) h1.textContent = 'SuperAgent 指令';
  const sub = document.querySelector('header .sub');
  if (sub) sub.hidden = true;
  const searchBar = document.getElementById('search-bar');
  if (searchBar) searchBar.hidden = true;
  const projects = document.getElementById('projects');
  if (projects) projects.style.columnCount = '1';
  const loader = document.querySelector('#projects > .empty');
  if (loader) loader.remove();
  const helpLink = document.getElementById('help');
  if (helpLink) {
    helpLink.href = '/';
    helpLink.textContent = '← 观察面';
  }
}

const normalizedPath = location.pathname.replace(/\\/+$/, '');
if (normalizedPath === '/settings') {
  bootSettings();
} else if (normalizedPath === '/help') {
  bootHelp();
} else {
  connect();
}
// 「🧭 引导」按钮：在观察面上随时起引导（引导浮层由 guide.js 提供）
const onboardBtn = document.getElementById('onboard');
if (onboardBtn) {
  onboardBtn.addEventListener('click', () => {
    if (window.__onboardGuide) window.__onboardGuide.start();
  });
}
const searchInput = document.getElementById('project-search');
if (searchInput) {
  searchInput.addEventListener('input', () => {
    searchTerm = searchInput.value.trim().toLowerCase();
    if (lastSnapshot) render(lastSnapshot);
  });
}
watchAssetVersion();
updateControls();
`;

export const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SuperAgent 观察面</title>
<link rel="stylesheet" href="/app.css" />
<link rel="stylesheet" href="/guide.css" />
</head>
<body>
<header>
  <div class="header-bar">
    <div>
      <h1>SuperAgent 观察面</h1>
      <div class="sub">
        <span><span id="link-dot" class="dot off"></span> <span id="link-text">连接中</span></span>
        <span id="generated">—</span>
      </div>
    </div>
    <div class="header-actions">
      <button class="gear" id="update" type="button">↑ 检查更新</button>
      <button class="gear" id="restart" type="button" hidden>↻ 重启</button>
      <button class="gear" id="onboard" type="button">🧭 引导</button>
      <a class="gear" id="help" href="/help">? 指令</a>
      <a class="gear" id="gear" href="/settings">⚙ 设置</a>
    </div>
  </div>
  <div class="update-progress" id="update-progress" hidden>
    <div class="update-progress-track"><span class="update-progress-fill" id="update-progress-fill"></span></div>
    <span class="update-progress-text" id="update-progress-text"></span>
  </div>
  <div class="search-bar" id="search-bar">
    <input id="project-search" type="search" placeholder="搜索项目 / 仓库路径" autocomplete="off" />
  </div>
</header>
<main id="projects">
  <!--COMMANDS_HELP-->
  <div class="empty">加载中…</div>
</main>
<div id="settings-root" hidden></div>
<script src="/app.js"></script>
<script src="/guide.js"></script>
</body>
</html>
`;
