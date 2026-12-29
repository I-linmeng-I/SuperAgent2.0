/**
 * 新手引导：**挂在面板上的浮层引导**（`docs/onboarding.md` §4.2）。
 *
 * 形态（2026-12-12 定）：
 * - 引导是面板上的一层浮层，**不是另开一个页面**；面板始终在背后可见；
 * - 遮罩只**压暗**、**不模糊**；目标控件处留一个「洞」，那块保持原样且可正常点击；
 * - 手写风格：抖动描边的方框 + 弯箭头 + 轻微倾斜的深色卡片（配色沿用面板变量，深色面板上不放白卡）；
 * - 随时可复开（面板顶栏「🧭 引导」按钮，或 URL 带 `?guide=1`），新增项目也能再走一遍。
 *
 * 数据仍走 `/api/onboard/*`（状态、记账、截图）与既有的 `/api/settings`、`/api/projects`、
 * `/api/pick-dir`、`/api/repo-info`、`/api/repo-init`、`/api/restart`。
 * 正文里不出现反引号与 `${`，避免与最外层模板字符串冲突。
 */

export const GUIDE_CSS = `
.onb-layer { position: fixed; inset: 0; z-index: 90; }
.onb-tip-layer { z-index: 96; pointer-events: none; }
.onb-tip-layer .onb-tip { pointer-events: auto; }
.onb-veil { position: absolute; inset: 0; width: 100%; height: 100%; }
.onb-veil-hit { position: absolute; inset: 0; }
.onb-doodle { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.onb-stroke { fill: none; stroke: #e6edf3; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
.onb-stroke.dim2 { opacity: .5; stroke-width: 1.6; }
.onb-label { fill: #e6edf3; font-size: 13.5px; font-weight: 600; font-family: inherit; }
.onb-label-bg { fill: rgba(3,6,12,.94); stroke: rgba(230,237,243,.28); stroke-width: 1; }

.onb-tip {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%) rotate(-.35deg);
  width: min(680px, calc(100vw - 32px)); max-height: 80vh; overflow: auto;
  background: var(--bg-elev); color: var(--text); border: 1.5px solid var(--border);
  border-radius: 16px 11px 18px 10px / 11px 17px 10px 18px;
  box-shadow: 0 18px 48px rgba(0,0,0,.55);
  padding: 16px 20px 0;
}
.onb-tip-top { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.onb-brand { font-size: 12px; color: var(--text-dim); }
.onb-count { margin-left: auto; font-size: 12px; color: var(--text-dim); }
.onb-x {
  background: transparent; border: 1px solid var(--border); color: var(--text-dim);
  border-radius: 8px; padding: 3px 9px; font-size: 12px; font-family: inherit; cursor: pointer;
}
.onb-x:hover { color: var(--text); border-color: var(--accent); }
.onb-tip h2 { font-size: 19px; font-weight: 600; margin: 0 0 4px; }
.onb-goal { color: var(--text-dim); font-size: 13px; margin: 0 0 12px; }
.onb-red-strong { color: #ff6b6b; font-weight: 700; }
.onb-body { font-size: 13.5px; }
.onb-body p { margin: 0 0 8px; }
.onb-body ul { margin: 6px 0 10px; padding-left: 20px; }
.onb-body li { margin: 3px 0; }
.onb-note { color: var(--text-dim); font-size: 12.5px; margin: 8px 0; }
.onb-note-blue { color: var(--accent); }
.onb-note.ok { color: var(--ok); }
.onb-note.bad { color: var(--down); }
.onb-warn {
  background: rgba(210,153,34,.12); border: 1px solid rgba(210,153,34,.5); color: #f0d38a;
  border-radius: 10px; padding: 9px 12px; font-size: 12.5px; margin: 8px 0;
}
.onb-opts { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin: 4px 0 10px; }
.onb-opt { background: var(--bg-elev-2); border: 1.5px solid transparent; border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 12px 14px; cursor: pointer; }
.onb-opt:hover { border-color: var(--border); }
.onb-opt.on { border-color: var(--accent); background: rgba(88,166,255,.12); }
.onb-opt .t { font-weight: 600; font-size: 13.5px; }
.onb-opt .h { color: var(--text-dim); font-size: 12px; margin-top: 3px; }
.onb-opt-row { display: flex; align-items: stretch; gap: 8px; }
.onb-opt-row .onb-opt { flex: 1; min-width: 0; display: flex; align-items: center; }
.onb-dl {
  flex: none; align-self: center; display: inline-flex; align-items: center; gap: 4px;
  border: 1px dashed var(--border); border-radius: 999px; padding: 6px 11px;
  font-size: 12px; color: var(--text-dim); text-decoration: none; white-space: nowrap;
}
.onb-dl:hover { color: var(--text); border-color: var(--accent); }
.onb-field { margin: 9px 0; }
.onb-field > label { display: block; font-size: 12px; color: var(--text-dim); margin-bottom: 4px; }
input.onb-in, select.onb-in {
  width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 9px;
  color: var(--text); font-family: inherit; font-size: 13px; padding: 8px 11px;
}
input.onb-in:focus, select.onb-in:focus { outline: none; border-color: var(--accent); }
input.onb-in:disabled { background: var(--bg-elev-2); color: var(--text-dim); }
.onb-row { display: flex; gap: 8px; align-items: center; }
.onb-row input.onb-in { flex: 1; }
.onb-agent { border: 1px solid var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 11px 13px; margin: 8px 0; }
.onb-agent-head { display: flex; align-items: center; gap: 7px; }
.onb-agent-name { font-family: var(--mono); font-weight: 600; }
.onb-agent-expl { display: none; }
.onb-q {
  display: inline-flex; align-items: center; justify-content: center;
  width: 15px; height: 15px; border-radius: 50%; border: 1px solid var(--accent);
  color: var(--accent); font-size: 10.5px; line-height: 1; cursor: help; user-select: none;
}
.onb-hint { display: none; }
.onb-hint.on {
  display: flex; align-items: center; gap: 8px;
  background: rgba(88,166,255,.10); border: 1px solid rgba(88,166,255,.45);
  border-radius: 10px; padding: 8px 10px; margin: 6px 0 10px;
}
.onb-hint-txt { font-size: 12.5px; color: var(--accent); line-height: 1.5; }
.onb-refresh {
  flex: none; width: 26px; height: 26px; border-radius: 50%;
  border: 1px solid var(--accent); background: rgba(88,166,255,.20);
  color: var(--accent); font-size: 14px; line-height: 1; cursor: pointer;
}
.onb-refresh:hover:not(:disabled) { background: rgba(88,166,255,.38); }
.onb-refresh:disabled { opacity: .5; cursor: default; }
.onb-robot { font-size: 12.5px; }
.onb-robot .ok-text { color: var(--ok); font-weight: 600; }
.onb-agents-ctl { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 9px; }
.onb-agents-ctl label { display: block; font-size: 11px; color: var(--text-dim); margin-bottom: 3px; }
.onb-shots { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.onb-shots.col { grid-template-columns: 1fr; }
.onb-point a { color: var(--accent); }
.onb-shot { border: 1.5px dashed var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 9px; background: var(--bg-elev-2); }
.onb-shot img { width: 100%; border-radius: 8px; display: block; }
.onb-shot .cap { color: var(--text-dim); font-size: 12px; margin-bottom: 7px; }
.onb-shot .miss { color: var(--text-dim); font-size: 12px; text-align: center; padding: 18px 8px; background: var(--bg); border-radius: 8px; }
.onb-list { border: 1px solid var(--border); border-radius: 12px; background: var(--bg-elev-2); padding: 10px 12px; margin: 9px 0; max-height: 200px; overflow: auto; }
.onb-list .k { color: var(--text-dim); font-size: 12px; margin: 5px 0 2px; }
.onb-list-warn { border-color: rgba(210,153,34,.55); background: rgba(210,153,34,.10); }
.onb-list-warn .k { color: #e3b341; }
.onb-list-info { border-color: rgba(88,166,255,.5); background: rgba(88,166,255,.10); }
.onb-list-info .k { color: var(--accent); }
.onb-misshead { display: flex; align-items: center; gap: 8px; margin: 8px 0 2px; }
.onb-misshead-txt { font-size: 12.5px; font-weight: 600; color: #e3b341; }
.onb-ok-line { color: var(--ok); font-weight: 600; font-size: 13px; margin: 8px 0; }
.onb-tips-strong { font-size: 13.5px; color: var(--text); margin: 7px 0; line-height: 1.6; }
.onb-tips-dim { color: var(--text-dim); font-size: 12.5px; }
.onb-tips-dim li { color: var(--text-dim); }
.onb-saved { display: flex; align-items: center; gap: 10px; background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 10px 13px; margin: 4px 0 10px; }
.onb-saved-name { font-weight: 600; color: var(--ok); }
.onb-saved-hint { color: var(--text-dim); font-size: 12px; }
.onb-saved .onb-btn { margin-left: auto; }
.onb-models { display: flex; flex-direction: column; gap: 8px; }
.onb-model-row { background: var(--bg-elev-2); border: 1.5px solid var(--accent); border-radius: 12px; padding: 14px 16px; font-family: var(--mono); font-size: 15px; font-weight: 600; color: var(--text); }
.onb-add { display: flex; align-items: center; justify-content: center; gap: 6px; border: 1px dashed var(--border); border-radius: 10px; padding: 7px 10px; color: var(--text-dim); background: transparent; font-size: 12.5px; cursor: pointer; }
.onb-add:hover { background: rgba(88,166,255,.10); color: var(--accent); border-color: var(--accent); }
.onb-add-plus { font-size: 14px; line-height: 1; font-weight: 700; }
.onb-model-form { border: 1px solid var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 10px 12px; }
.onb-foot { display: flex; align-items: center; gap: 10px; margin-top: 14px; position: sticky; bottom: 0; z-index: 1; background: var(--bg-elev); padding: 10px 0 14px; border-top: 1px solid var(--border); }
.onb-fleft, .onb-fright { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.onb-fright { justify-content: flex-end; }
.onb-dots { display: flex; gap: 6px; }
.onb-dot { width: 7px; height: 7px; border-radius: 50%; border: none; padding: 0; background: var(--border); cursor: pointer; }
.onb-dot.done { background: #e6edf3; }
.onb-dot.cur { background: var(--accent); box-shadow: 0 0 0 2px rgba(88,166,255,.35); }
.onb-btn {
  background: var(--bg-elev-2); border: 1px solid var(--border); color: var(--text);
  border-radius: 9px; padding: 7px 13px; font-size: 13px; font-family: inherit; cursor: pointer;
}
.onb-btn:hover:not(:disabled) { border-color: var(--accent); }
.onb-btn:disabled { opacity: .5; cursor: default; }
.onb-btn.pill { background: rgba(88,166,255,.28); border-color: var(--accent); color: #fff; border-radius: 999px; padding: 8px 18px; font-weight: 600; }
.onb-btn.ghost { background: transparent; border-color: transparent; color: var(--text-dim); }
.onb-btn.ghost:hover:not(:disabled) { background: var(--bg-elev-2); color: var(--text); }
.onb-msg { font-size: 12px; color: var(--text-dim); }
.onb-msg.ok { color: var(--ok); }
.onb-msg.bad { color: var(--down); }
.onb-point { font-size: 13px; color: var(--accent); margin: 2px 0 8px; line-height: 1.5; }
.onb-prov { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0 4px; }
.onb-prov-row { display: flex; align-items: center; border: 2px solid var(--border); border-radius: 999px; padding: 9px 18px; cursor: pointer; background: var(--bg); color: var(--text); font-size: 14px; font-weight: 600; }
.onb-prov-row:hover { border-color: var(--accent); color: var(--text); }
.onb-prov-row.sel { border-color: var(--accent); background: rgba(88,166,255,.22); color: #fff; font-weight: 700; box-shadow: 0 0 0 3px rgba(88,166,255,.28); }
.onb-prov-row.sel::after { content: '✓ 用它'; font-weight: 400; font-size: 11px; margin-left: 6px; color: var(--accent); }
.onb-prov-row:not(.sel)::after { content: '· 点一下选用'; font-weight: 400; font-size: 11px; margin-left: 6px; color: var(--text-dim); }
.onb-prov-row.adding { opacity: .9; border-style: dashed; }
.onb-add-prov { width: 28px; height: 28px; border-radius: 50%; border: 1px dashed var(--accent); background: transparent; color: var(--accent); font-size: 15px; line-height: 1; cursor: pointer; padding: 0; }
.onb-add-prov:hover { background: rgba(88,166,255,.14); }
`

export const GUIDE_JS = `
(function () {
  if (window.__onboardGuide) return;

  var STEPS = ['provider', 'agents', 'repo', 'feishu', 'permissions', 'group'];
  // 每一步的箭头指到面板上的哪个控件（第 3 步指「＋ 添加仓库」）
  var TARGETS = { provider: '#gear', repo: '.add-card', group: '#help' };
  // 重启完的最后一步改指顶栏「🧭 引导」，并在箭头旁写上这句话（想再看一遍随时回来）
  var FINAL_POINTER = '想再看一遍引导？随时回来';
  // 指路的那句话：直接显示在卡片里（不再浮在面板上，免得压住卡片本身）
  var POINTERS = {
    provider: '👉 服务商与模型，也可以在面板右上「⚙ 设置」里改。',
    repo: '👉 以后加新项目：面板点「＋ 添加仓库」，这个引导会再走一遍。',
    group: '👉 忘了指令？就点面板右上「? 指令」。'
  };
  // 「下一步」要到什么程度才放行：不满足就禁用（一步都不给跳过 —— 想退出就点右上「取消」）
  var READY_HINTS = {
    provider: '添加好服务商和模型才能继续。',
    repo: '先选好一个大模型干活的目录才能继续。',
    agents: '先选一个工具才能继续。',
    feishu: '先点「检测机器人信息」确认机器人无误了才能继续。',
    permissions: '把缺少的权限补齐（或点「重新检测」确认已经齐了）才能继续。'
  };
  var NEXT = null;
  /** 离开本步时要顺手做的事（目前只有「四个角色」：点下一步即保存） */
  var LEAVE_HOOK = null;

  var S = null;
  var CUR = null;
  /** 一遍引导里用户填过的东西；点「🧭 引导」重新开始时整份换掉（F72） */
  function freshDraft() {
    return { id: '', name: '', repoPath: '', baseBranch: '', models: {}, harness: 'copilot', harnessPicked: false, botAppId: '', botName: '', permsOk: false, projectReady: false, providerName: '', addingProvider: false, restarted: false };
  }
  var DRAFT = freshDraft();

  /** 服务商这一步选的是「自己填的服务商」吗（自填的没有 auto 模型） */
  function useByokProvider() { return DRAFT.harness !== 'antigravity' && !!(S && S.ack && S.ack.provider === 'byok' && (S.providers || []).length > 0); }
  /** 当前选中的服务商（第一步选的；它同时就是四个角色用的那个） */
  function selectedProvider() {
    var names = (S && S.providers) || [];
    return DRAFT.providerName && names.indexOf(DRAFT.providerName) >= 0 ? DRAFT.providerName : (names[0] || '');
  }
  /** 所选服务商下已登记的模型（自填服务商时只列它自己的） */
  function byokModels() {
    var byProvider = (S && S.modelsByProvider) || {};
    return byProvider[selectedProvider()] || [];
  }
  var bumped = null;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'content-type': 'application/json' }, opts.headers || {});
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.message || data.error || ('HTTP ' + res.status));
          err.fix = data.fix;
          err.kind = data.kind;
          throw err;
        }
        return data;
      });
    });
  }
  function basename(p) {
    var parts = String(p || '').replace(/[\\\\/]+$/, '').split(/[\\\\/]/);
    return parts[parts.length - 1] || '';
  }
  function slug(name) {
    return String(name || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-project';
  }
  function input(placeholder) {
    var node = el('input', 'onb-in');
    node.placeholder = placeholder || '';
    return node;
  }
  function field(label, node) {
    var wrap = el('div', 'onb-field');
    wrap.append(el('label', null, label), node);
    return wrap;
  }

  /**
   * 带搜索的模型输入：input[list] + datalist，浏览器原生按输入筛选
   * （敲 dee 就只剩 DeepSeek 那些），也允许直接手输。
   */
  function modelPicker(placeholder) {
    var listId = 'onb-ml-' + Math.random().toString(36).slice(2, 8);
    var node = el('input', 'onb-in');
    node.placeholder = placeholder || '输入几个字母筛，或直接敲全名';
    node.setAttribute('list', listId);
    var datalist = document.createElement('datalist');
    datalist.id = listId;
    // datalist 只是数据源、不渲染；挂到 body 上最稳（挂在 input 里是 void 元素的非法子节点）
    document.body.append(datalist);
    return {
      input: node,
      fill: function (ids) {
        datalist.replaceChildren();
        ids.forEach(function (id) {
          var o = document.createElement('option');
          o.value = id;
          datalist.append(o);
        });
      }
    };
  }

  // ---- 手写风格：抖动描边 ----
  function rnd(seed) {
    var s = seed * 7919 + 104729;
    return function () { s = (s * 9301 + 49297) % 233280; return (s / 233280) - 0.5; };
  }
  function wobblyRect(x, y, w, h, seed) {
    var r = rnd(seed);
    var d = 2.4;
    var p = [[x + r() * d, y + r() * d], [x + w + r() * d, y + r() * d], [x + w + r() * d, y + h + r() * d], [x + r() * d, y + h + r() * d]];
    var path = 'M' + p[0][0].toFixed(1) + ' ' + p[0][1].toFixed(1);
    for (var i = 0; i < 4; i++) {
      var a = p[i], b = p[(i + 1) % 4];
      var mx = (a[0] + b[0]) / 2 + r() * d, my = (a[1] + b[1]) / 2 + r() * d;
      path += ' Q' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + b[0].toFixed(1) + ' ' + b[1].toFixed(1);
    }
    return path + ' Z';
  }
  function curve(fromX, fromY, toX, toY, seed) {
    var r = rnd(seed);
    var nx = toX - fromX, ny = toY - fromY;
    var mx = fromX + nx * 0.5 - ny * 0.18 + r() * 8;
    var my = fromY + ny * 0.5 + nx * 0.18 + r() * 8;
    return 'M' + fromX.toFixed(1) + ' ' + fromY.toFixed(1) + ' Q' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + toX.toFixed(1) + ' ' + toY.toFixed(1);
  }
  function head(fromX, fromY, toX, toY) {
    var a = Math.atan2(toY - fromY, toX - fromX);
    var len = 13;
    var p1 = [toX - len * Math.cos(a - 0.5), toY - len * Math.sin(a - 0.5)];
    var p2 = [toX - len * Math.cos(a + 0.5), toY - len * Math.sin(a + 0.5)];
    return 'M' + p1[0].toFixed(1) + ' ' + p1[1].toFixed(1) + ' L' + toX.toFixed(1) + ' ' + toY.toFixed(1) + ' L' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
  }

  // ---- 浮层 ----
  var layer = el('div', 'onb-layer');
  layer.hidden = true;
  var veil = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  veil.setAttribute('class', 'onb-veil');
  veil.innerHTML = '<defs><mask id="onb-mask"><rect id="onb-mask-all" fill="#fff"></rect><rect id="onb-hole" rx="16" fill="#000"></rect></mask></defs>' +
    '<rect id="onb-veil-rect" fill="rgba(3,6,12,.78)" mask="url(#onb-mask)"></rect>' +
    '<rect id="onb-hit" class="onb-veil-hit" fill="transparent"></rect>';
  var doodle = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  doodle.setAttribute('class', 'onb-doodle');
  doodle.innerHTML = '<path id="onb-box" class="onb-stroke"></path><path id="onb-box2" class="onb-stroke dim2"></path>' +
    '<path id="onb-arrow" class="onb-stroke"></path><path id="onb-head" class="onb-stroke"></path>' +
    '<rect id="onb-pointer-bg" class="onb-label-bg" rx="7" width="0" height="0"></rect>' +
    '<text id="onb-pointer" class="onb-label"></text>';
  var tip = el('div', 'onb-tip');
  tip.id = 'onb-tip';
  tip.innerHTML = '<div class="onb-tip-top"><span class="onb-brand">🧭 新手引导</span><span class="onb-count" id="onb-count"></span><button class="onb-x" id="onb-x" type="button">取消</button></div>' +
    '<h2 id="onb-title"></h2><p class="onb-goal" id="onb-goal"></p><div class="onb-body" id="onb-body"></div><div class="onb-foot" id="onb-foot"></div>';
  // 卡片单独占一层、压在「被挖洞的目标控件」上面：目标为了能点会临时提到 95，卡片在 96 才不会被它盖住
  var tipLayer = el('div', 'onb-layer onb-tip-layer');
  tipLayer.hidden = true;
  tipLayer.append(tip);
  layer.append(veil, doodle);
  document.body.append(layer, tipLayer);

  function show() { layer.hidden = false; tipLayer.hidden = false; }
  function hide() { layer.hidden = true; tipLayer.hidden = true; }

  document.getElementById('onb-x').addEventListener('click', function () { stop(); });

  /** 重启完的最后一张卡：箭头改指顶栏「🧭 引导」，让人知道随时能再看一遍 */
  function isFinalHop(step) { return step === 'group' && DRAFT.restarted === true; }
  function selectorOf(step) { return isFinalHop(step) ? '#onboard' : TARGETS[step]; }
  function arrowLabelOf(step) { return isFinalHop(step) ? FINAL_POINTER : ''; }
  // 最后一步的话写在箭头旁，卡片里不再重复（卡片里已经列了「忘了指令」那几条）
  function pointerTextOf(step) { return isFinalHop(step) ? '' : (POINTERS[step] || ''); }

  function targetOf(step) {
    var sel = selectorOf(step);
    if (!sel) return null;
    var found = document.querySelector(sel);
    if (!found) return null;
    var rect = found.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return null;
    return found;
  }

  function restoreBump() {
    if (!bumped) return;
    bumped.style.zIndex = bumped.dataset.onbZ || '';
    delete bumped.dataset.onbZ;
    bumped = null;
  }

  var suspended = false;

  /** 点高亮处：先收起引导（保留「开着」的标记），让用户去那一页 / 那个弹窗干活 */
  function suspend() {
    suspended = true;
    hide();
    restoreBump();
  }

  /** 干完活回来：按**当前状态**重新落步（做成了才进下一步），再接着引导 */
  function resumeIfNeeded() {
    if (!suspended) return;
    suspended = false;
    api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
      CUR = null;
      open(data, null);
    }).catch(function () { /* 拿不到状态就先不弹 */ });
  }

  function onTargetClick(ev) {
    if (layer.hidden) return;
    // 最后一步指的就是「🧭 引导」本身：点它就是要再走一遍，交给顶栏按钮自己的处理，别把引导收起来
    if (isFinalHop(CUR)) return;
    if (CUR === 'provider') {
      // 服务商与模型这一步：直接落到设置页的「服务商」那一节，不用用户再去左边栏点一次
      ev.preventDefault();
      location.href = '/settings?tab=providers';
      return;
    }
    suspend();
  }

  function bindTarget(node) {
    if (node.dataset.onbBound === '1') return;
    node.dataset.onbBound = '1';
    node.addEventListener('click', onTargetClick);
  }

  function layout() {
    var w = window.innerWidth, h = window.innerHeight;
    document.getElementById('onb-mask-all').setAttribute('x', 0);
    document.getElementById('onb-mask-all').setAttribute('y', 0);
    document.getElementById('onb-mask-all').setAttribute('width', w);
    document.getElementById('onb-mask-all').setAttribute('height', h);
    document.getElementById('onb-veil-rect').setAttribute('x', 0);
    document.getElementById('onb-veil-rect').setAttribute('y', 0);
    document.getElementById('onb-veil-rect').setAttribute('width', w);
    document.getElementById('onb-veil-rect').setAttribute('height', h);
    document.getElementById('onb-hit').setAttribute('x', 0);
    document.getElementById('onb-hit').setAttribute('y', 0);
    document.getElementById('onb-hit').setAttribute('width', w);
    document.getElementById('onb-hit').setAttribute('height', h);

    var hole = document.getElementById('onb-hole');
    var box = document.getElementById('onb-box');
    var box2 = document.getElementById('onb-box2');
    var arrow = document.getElementById('onb-arrow');
    var headEl = document.getElementById('onb-head');
    var pointer = document.getElementById('onb-pointer');

    var target = targetOf(CUR);
    // 上一步 / 下一步都要重算：先还原上一处的高亮，再按当前步重新算
    if (bumped && bumped !== target) restoreBump();
    if (!target) {
      hole.setAttribute('x', w / 2);
      hole.setAttribute('y', h / 2);
      hole.setAttribute('width', 0);
      hole.setAttribute('height', 0);
      box.setAttribute('d', '');
      box2.setAttribute('d', '');
      arrow.setAttribute('d', '');
      headEl.setAttribute('d', '');
      pointer.textContent = '';
      tip.style.marginLeft = '';
      return;
    }
    if (bumped !== target) {
      target.dataset.onbZ = target.style.zIndex || '';
      if (!target.style.position || target.style.position === 'static') target.style.position = 'relative';
      target.style.zIndex = '95';
      bumped = target;
    }
    bindTarget(target);
    var r = target.getBoundingClientRect();
    var pad = 7;
    hole.setAttribute('x', r.left - pad);
    hole.setAttribute('y', r.top - pad);
    hole.setAttribute('width', r.width + pad * 2);
    hole.setAttribute('height', r.height + pad * 2);
    var bx = r.left - pad, by = r.top - pad, bw = r.width + pad * 2, bh = r.height + pad * 2;
    box.setAttribute('d', wobblyRect(bx, by, bw, bh, 11));
    box2.setAttribute('d', wobblyRect(bx + 1, by + 1, bw - 2, bh - 2, 23));
    // 提示语已移到卡片里（见 render()）；这里只留抖动框 + 箭头指向目标
    pointer.textContent = '';
    // 目标压在卡片底下（例如第 3 步的「＋ 添加仓库」）时，箭头会倒插回卡片里、看起来像「没有箭头」。
    // 这时把卡片横着挪到另一边，留出一段能看见的箭头。每次都从原位量起，免得挪动结果自我累加。
    tip.style.marginLeft = '';
    var tipRect = tip.getBoundingClientRect();
    if (r.left < tipRect.right && r.right > tipRect.left && r.top < tipRect.bottom && r.bottom > tipRect.top) {
      var gap = 90;
      var shift = (r.left + r.width / 2) > (tipRect.left + tipRect.width / 2)
        ? r.left - gap - tipRect.right
        : r.right + gap - tipRect.left;
      shift = Math.min(Math.max(shift, 12 - tipRect.left), w - 12 - tipRect.right);
      tip.style.marginLeft = shift.toFixed(1) + 'px';
      tipRect = tip.getBoundingClientRect();
    }
    // 箭头：从卡片边框「朝目标那一侧」出发，指向目标边框
    var cx = tipRect.left + tipRect.width / 2, cy = tipRect.top + tipRect.height / 2;
    var tx = r.left + r.width / 2, ty = r.top + r.height / 2;
    var dx = tx - cx, dy = ty - cy;
    var eps = 0.001;
    var sCard = Math.min(
      Math.max(tipRect.width / 2 - 8, 4) / Math.max(Math.abs(dx), eps),
      Math.max(tipRect.height / 2 - 8, 4) / Math.max(Math.abs(dy), eps)
    );
    var sTarget = Math.min(
      (r.width / 2 + pad) / Math.max(Math.abs(dx), eps),
      (r.height / 2 + pad) / Math.max(Math.abs(dy), eps)
    );
    // 兜底：目标贴得比卡片边缘还近时，别让起点跑到终点外面去（箭头会朝反方向）
    if (sCard >= sTarget) sCard = Math.max(sTarget * 0.5, 0);
    var fromX = cx + dx * sCard, fromY = cy + dy * sCard;
    var toX = tx - dx * sTarget, toY = ty - dy * sTarget;
    arrow.setAttribute('d', curve(fromX, fromY, toX, toY, 31));
    headEl.setAttribute('d', head(fromX, fromY, toX, toY));

    // 只有最后一步在箭头旁留一句话（见 arrowLabelOf）；其余步骤的指路语在卡片里
    var label = arrowLabelOf(CUR);
    var labelBg = document.getElementById('onb-pointer-bg');
    pointer.textContent = label;
    labelBg.setAttribute('width', 0);
    labelBg.setAttribute('height', 0);
    if (!label) return;
    var labW = label.length * 13.5;
    try { labW = pointer.getComputedTextLength() || labW; } catch (e) { /* 量不到就按字数估 */ }
    // 这句话写在按钮边上（箭头落点旁），放在箭头中段会跟面板上的字搅在一起
    var labY = toY + 26 > h - 12 ? toY - 16 : toY + 26;
    pointer.setAttribute('text-anchor', 'start');
    pointer.setAttribute('x', Math.min(toX + 12, w - labW - 12).toFixed(1));
    pointer.setAttribute('y', labY.toFixed(1));
    // 箭头会从面板内容上穿过：给这行字垫一块深色底，免得跟背后的字搅在一起
    try {
      var tb = pointer.getBBox();
      labelBg.setAttribute('x', (tb.x - 9).toFixed(1));
      labelBg.setAttribute('y', (tb.y - 5).toFixed(1));
      labelBg.setAttribute('width', (tb.width + 18).toFixed(1));
      labelBg.setAttribute('height', (tb.height + 10).toFixed(1));
    } catch (e) { /* 量不到就不画底 */ }
  }

  window.addEventListener('resize', function () { if (!layer.hidden) layout(); });
  window.addEventListener('scroll', function () { if (!layer.hidden) layout(); }, true);

  // ---- 状态 ----
  function ack(patch) {
    return api('/api/onboard/ack', { method: 'POST', body: JSON.stringify(patch) });
  }
  function reload() {
    return api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
      S = data;
      if (!CUR) CUR = data.next || 'welcome';
      render();
      return data;
    });
  }
  function go(step) { CUR = step; render(); }

  /**
   * 这一步的「必填设置」做完了吗 —— 没做完就禁用「下一步」，把它拦在卡片上
   * （一步都不给跳过）。group / finish / welcome 没有可当场校验的必填项，不拦。
   */
  function stepReady(step) {
    switch (step.id) {
      case 'provider': return step.done === true;
      case 'repo': return !!(DRAFT.repoPath && DRAFT.baseBranch);
      case 'agents': return !!DRAFT.harnessPicked && (!useByokProvider() || byokModels().length > 0);
      // 只认「这一遍引导里当场检测成功并建好项目」：step.done 是拿默认项目推导的，
      // 上次建的项目会让重开引导时第 4 步什么都没填就能点下一步。
      case 'feishu': return DRAFT.projectReady === true;
      // 同理：只认这一遍当场查过且通过（DRAFT.permsOk 由 showResult 置位）
      case 'permissions': return DRAFT.permsOk === true;
      default: return true;
    }
  }

  /** 「下一步」的禁用状态；这一步里任何设置变了都调它 */
  function syncNext(step) {
    if (!NEXT) return;
    // 已经翻页了就别改当前这张卡的按钮（异步校验回来时可能人已经走了）
    if (step && step.id !== CUR) return;
    var ready = stepReady(step);
    NEXT.disabled = !ready;
    if (ready) NEXT.removeAttribute('title');
    else NEXT.title = READY_HINTS[step.id] || '这一步还没完成';
  }

  /** 目的句里的关键词标红：个人飞书账号建出来的机器人用不了，必须提醒到位 */
  function setGoal(text) {
    var node = document.getElementById('onb-goal');
    var source = String(text || '');
    var keyword = '企业级飞书账号';
    var idx = source.indexOf(keyword);
    node.replaceChildren();
    if (idx < 0) { node.textContent = source; return; }
    node.append(document.createTextNode(source.slice(0, idx)));
    node.append(el('span', 'onb-red-strong', keyword));
    node.append(document.createTextNode(source.slice(idx + keyword.length)));
  }

  function render() {
    if (!S) return;
    var idx = STEPS.indexOf(CUR) >= 0 ? STEPS.indexOf(CUR) : 0;
    var stateById = {};
    S.steps.forEach(function (s) { stateById[s.id] = s; });
    var step = stateById[STEPS[idx]] || { id: STEPS[idx], title: STEPS[idx], goal: '', optional: false, done: false };

    document.getElementById('onb-count').textContent = '第 ' + (idx + 1) + ' / ' + STEPS.length + ' 步';
    document.getElementById('onb-title').textContent = step.title;
    setGoal(step.goal);

    var body = document.getElementById('onb-body');
    body.replaceChildren();
    var foot = document.getElementById('onb-foot');
    foot.replaceChildren();
    var msg = el('span', 'onb-msg');
    var ctx = { body: body, msg: msg, step: step };

    var renderers = {
      provider: renderProvider, repo: renderRepo, agents: renderAgents,
      feishu: renderFeishu, permissions: renderPermissions, group: renderGroup
    };
    LEAVE_HOOK = null;
    (renderers[step.id] || function () {})(ctx);
    // 指路的那句话直接放卡片里（不再浮在面板上，免得压住卡片本身）
    var pointText = pointerTextOf(step.id);
    if (pointText) body.prepend(el('div', 'onb-point', pointText));

    var nextId = STEPS[idx + 1] || 'welcome';
    var left = el('div', 'onb-fleft');
    if (idx > 0) {
      var back = el('button', 'onb-btn ghost', '← 上一步');
      back.type = 'button';
      back.addEventListener('click', function () { go(STEPS[idx - 1]); });
      left.append(back);
    }
    // 一步都不给跳过（跳过去就完蛋）——想中途退出就点右上「取消」
    var dots = el('div', 'onb-dots');
    STEPS.forEach(function (id) {
      var st = stateById[id] || { done: false };
      var d = el('button', 'onb-dot' + (id === CUR ? ' cur' : (st.done ? ' done' : '')));
      d.type = 'button';
      d.title = st.title || id;
      d.addEventListener('click', function () { go(id); });
      dots.append(d);
    });
    var right = el('div', 'onb-fright');
    right.append(msg);
    if (idx < STEPS.length - 1) {
      var next = el('button', 'onb-btn pill', '下一步 →');
      next.type = 'button';
      next.addEventListener('click', function () {
        if (next.disabled) return;
        // 有的步骤「点下一步」本身就是保存（例如四个角色：不动即推荐，点下一步即保存）
        if (LEAVE_HOOK) { try { LEAVE_HOOK(); } catch (e) { /* 保存失败不挡路 */ } }
        var pre = (step.id === 'welcome') ? ack({ welcome: true }) : Promise.resolve();
        pre.then(function () { go(nextId); });
      });
      NEXT = next;
      right.append(next);
    } else {
      NEXT = null;
    }
    foot.append(left, dots, right);
    syncNext(step);

    var target = targetOf(step.id);
    if (target) {
      try { target.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { /* 老浏览器忽略 */ }
    }
    layout();
  }

  // ---- 各步内容 ----
  function renderWelcome(ctx) {
    ctx.body.append(el('p', null, '这套工具帮你把一个「项目」交给一支 AI 团队：你只说想要什么，它自己拆解、干活、验收、交付。'));
    ctx.body.append(el('p', null, '所有项目的机器人都待在你一个飞书群里：@ 哪个机器人，就是跟哪个项目说话；一个「话题」＝ 一次任务。'));
    ctx.body.append(el('p', null, '以后这些事都回面板做：'));
    var ul = el('ul');
    ['改设置（服务商 / 模型 / 项目）：面板右上「⚙ 设置」。',
     '加新项目：面板点「＋ 添加仓库」，这个引导也会再出来一次。',
     '忘了指令：面板右上「? 指令」。'].forEach(function (t) { ul.append(el('li', null, t)); });
    ctx.body.append(ul);
  }

  function renderProvider(ctx) {
    var chosen = S.ack.provider || '';
    var opts = el('div', 'onb-opts');
    [
      { id: 'subscription', t: '用我工具里已有的订阅计划（推荐）', h: '电脑上装过 copilot(vs code) / zcode / codex / antigravity 并订阅过计划，直接用它们的额度。' },
      { id: 'byok', t: '我自己填一个大模型的服务商', h: '有接口地址和 API Key 的话选这个，比如中转站。' }
    ].forEach(function (o) {
      var card = el('div', 'onb-opt' + (chosen === o.id ? ' on' : ''));
      card.append(el('div', 't', o.t), el('div', 'h', o.h));
      card.addEventListener('click', function () { ack({ provider: o.id }).then(function () { reload(); }); });
      opts.append(card);
    });
    ctx.body.append(opts);

    if (chosen === 'subscription') {
      ctx.body.append(el('div', 'onb-note', '已选用工具的订阅计划：这一步就完成了，项目会直接用你的订阅额度。'));
      return;
    }
    if (chosen !== 'byok') return;

    var names = S.providers || [];
    // 选中的服务商：默认第一个；它同时就是第二步（四个角色）用的那个
    if (!DRAFT.providerName || names.indexOf(DRAFT.providerName) < 0) DRAFT.providerName = names[0] || '';

    if (names.length > 0) {
      var bar = el('div', 'onb-prov');
      names.forEach(function (name) {
        // 正在加新服务商时，一个都不高亮（免得用户以为「测试」还是当前选中的那个）
        var on = !DRAFT.addingProvider && name === DRAFT.providerName;
        var row = el('div', 'onb-prov-row' + (on ? ' sel' : '') + (DRAFT.addingProvider ? ' adding' : ''));
        row.title = on ? '第二步就用这个服务商' : '点一下，第二步就用它';
        row.append(el('span', 'onb-prov-name', name));
        row.addEventListener('click', function () {
          DRAFT.providerName = name;
          DRAFT.addingProvider = false;
          render();
        });
        bar.append(row);
      });
      // 小加号：在引导里再加一个服务商（不必跑去设置页）
      var addProv = el('button', 'onb-add-prov', '＋');
      addProv.type = 'button';
      addProv.title = '再加一个服务商';
      addProv.addEventListener('click', function () {
        DRAFT.addingProvider = true;
        render();
      });
      bar.append(addProv);
      ctx.body.append(bar);
      if (DRAFT.addingProvider) {
        ctx.body.append(el('div', 'onb-note', '正在加一个新服务商 —— 想回去用已经设好的那个，点上面写着「点一下选用」的「' + selectedProvider() + '」那一块。'));
      } else {
        ctx.body.append(el('div', 'onb-note', '要修改请去右上「⚙ 设置」→「服务商」。'));
      }
    }

    if (names.length === 0 || DRAFT.addingProvider) renderProviderForm(ctx);
    else renderProviderModels(ctx, DRAFT.providerName);
  }

  function renderProviderForm(ctx) {
    var name = input('给它起个名字，比如 我的服务商');
    var url = input('接口地址，比如 https://api.example.com/v1');
    var key = input('API Key（密钥，别外传）');
    key.autocomplete = 'off';
    ctx.body.append(field('服务商名称', name), field('接口地址', url), field('API Key', key));

    var save = el('button', 'onb-btn pill', '保存');
    save.type = 'button';
    save.addEventListener('click', function () {
      if (!name.value.trim() || !url.value.trim()) {
        ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '服务商名称和接口地址都要填。';
        return;
      }
      var providerName = name.value.trim();
      save.disabled = true;
      ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '保存中…';
      api('/api/settings', { cache: 'no-store' }).then(function (view) {
        var providers = (view.providers || []).filter(function (p) { return !p.builtIn; }).map(function (p) {
          return { name: p.name, baseUrl: p.baseUrl, type: p.type, apiKey: p.apiKey };
        });
        providers.push({ name: providerName, baseUrl: url.value.trim(), type: 'openai', apiKey: key.value.trim() });
        return api('/api/settings', { method: 'PUT', body: JSON.stringify({ providers: providers }) });
      }).then(function () {
        return api('/api/onboard/test-provider', { method: 'POST', body: JSON.stringify({ name: providerName }) });
      }).then(function (r) {
        ctx.msg.className = r.ok ? 'onb-msg ok' : 'onb-msg bad';
        ctx.msg.textContent = r.ok ? '✓ 服务商已保存' : ('服务商已保存，但没能成功连接：' + (r.message || '未知原因'));
        save.disabled = false;
        DRAFT.providerName = providerName;
        DRAFT.addingProvider = false;
        return reload();
      }).catch(function (e) {
        ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '保存失败：' + e.message;
        save.disabled = false;
      });
    });
    ctx.body.append(save);
  }

  function renderProviderModels(ctx, providerName) {
    ctx.body.append(el('div', 'onb-note', '请添加一个模型'));
    var head = el('div', 'onb-saved');
    head.append(
      el('span', 'onb-saved-name', '✓ ' + providerName),
      el('span', 'onb-saved-hint', '服务商已保存；要改去面板右上「⚙ 设置」→「服务商」，这里只管加模型。'),
    );
    ctx.body.append(head);

    var list = el('div', 'onb-models');
    S.models.forEach(function (id) {
      var row = el('div', 'onb-model-row');
      row.append(el('span', 'onb-model-id', id));
      list.append(row);
    });
    var addBox = el('div', 'onb-add');
    addBox.append(el('span', 'onb-add-plus', '＋'), el('span', null, '添加一个模型'));
    addBox.addEventListener('click', openModelForm);
    list.append(addBox);
    ctx.body.append(list);

    function openModelForm() {
      if (list.querySelector('.onb-model-form')) return;
      var form = el('div', 'onb-model-form');
      var picker = modelPicker('请输入模型ID');
      var disp = input('显示名称（可留空）');
      var save = el('button', 'onb-btn pill', '保存');
      save.type = 'button';
      var hint = el('div', 'onb-note', '正在检索可用清单…');
      form.append(field('模型 ID', picker.input), hint, field('显示名称', disp), save);
      list.insertBefore(form, addBox);
      picker.input.focus();

      // 顺带验证服务商连不连得上：拉到清单就填进可搜索下拉
      api('/api/provider-models?provider=' + encodeURIComponent(providerName), { cache: 'no-store' })
        .then(function (d) {
          if (d.ok && d.models && d.models.length > 0) {
            picker.fill(d.models);
            hint.className = 'onb-note ok';
            hint.textContent = '✓ 连上了，已拉到 ' + d.models.length + ' 个模型';
          } else {
            hint.className = 'onb-msg bad';
            hint.textContent = '没拉到清单（' + (d.message || '原因未知') + '）—— 直接手输模型 ID 也行';
          }
        })
        .catch(function () {
          hint.className = 'onb-msg bad';
          hint.textContent = '没拉到清单 —— 直接手输模型 ID 也行';
        });

      save.addEventListener('click', function () {
        if (!picker.input.value.trim()) {
          ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '模型 ID 要填。';
          return;
        }
        var newId = picker.input.value.trim();
        save.disabled = true;
        ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '保存中…';
        api('/api/settings', { cache: 'no-store' }).then(function (view) {
          var models = (view.models || []).map(function (m) {
            return { id: m.id, displayName: m.displayName, provider: m.provider, contextLength: m.contextLength };
          });
          models.push({ id: newId, displayName: disp.value.trim() || newId, provider: providerName });
          return api('/api/settings', { method: 'PUT', body: JSON.stringify({ models: models }) });
        }).then(function () {
          ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 已加上 ' + newId;
          return reload();
        }).catch(function (e) {
          ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '保存失败：' + e.message;
          save.disabled = false;
        });
      });
    }
  }



  function renderRepo(ctx) {
    ctx.body.append(el('div', 'onb-note', '请选择 AI 要工作的文件夹'));
    var pathInput = input('点右边按钮选一个文件夹');
    pathInput.value = DRAFT.repoPath;
    var pickBtn = el('button', 'onb-btn', '选择文件夹');
    pickBtn.type = 'button';
    var rowEl = el('div', 'onb-row');
    rowEl.append(pathInput, pickBtn);
    var pf = el('div', 'onb-field');
    pf.append(el('label', null, '工作仓库'), rowEl);
    ctx.body.append(pf);
    var idInput = input('英文 / 数字 / . _ -');
    idInput.value = DRAFT.id;
    var nameInput = input('项目名称');
    nameInput.value = DRAFT.name;
    ctx.body.append(field('项目 id（全局唯一）', idInput), field('项目名称', nameInput));
    var info = el('div');
    ctx.body.append(info);

    function fillFromPath(p) {
      DRAFT.repoPath = p;
      DRAFT.baseBranch = '';
      syncNext(ctx.step);
      pathInput.value = p;
      var base = basename(p);
      if (!DRAFT.id) { DRAFT.id = slug(base); idInput.value = DRAFT.id; }
      if (!DRAFT.name) { DRAFT.name = base; nameInput.value = DRAFT.name; }
      DRAFT.repoIsSelf = !!(S.selfPath && p.replace(/[\\\\/]+$/, '') === S.selfPath.replace(/[\\\\/]+$/, ''));
      inspect(p);
    }
    function inspect(p) {
      api('/api/repo-info?path=' + encodeURIComponent(p), { cache: 'no-store' }).then(function (d) {
        var repo = d.repo || {};
        if (!repo.exists) { info.replaceChildren(el('div', 'onb-warn', '这个文件夹不存在。')); return; }
        // 已被别的项目占用的文件夹不许重复添加（DRAFT.baseBranch 保持空 → 「下一步」自然是灰的）
        if (repo.occupiedBy) {
          info.replaceChildren(el('div', 'onb-warn', '这个文件夹已经作为项目「' + (repo.occupiedBy.name || repo.occupiedBy.id) + '」添加过了，换一个吧。'));
          syncNext(ctx.step);
          return;
        }
        if (!repo.isGit) {
          var init = el('button', 'onb-btn', '帮我把它初始化成仓库');
          init.type = 'button';
          init.addEventListener('click', function () {
            init.disabled = true;
            api('/api/repo-init', { method: 'POST', body: JSON.stringify({ path: p }) })
              .then(function (r) { info.replaceChildren(el('div', 'onb-note', (r.steps || []).join('；') || '完成')); inspect(p); })
              .catch(function (e) { info.replaceChildren(el('div', 'onb-warn', '初始化失败：' + e.message)); init.disabled = false; });
          });
          info.replaceChildren(el('div', 'onb-note', '这个文件夹还不是 Git 仓库。'), init);
          return;
        }
        if (!repo.isRoot) {
          // 子目录（不是子模块）：git 的「隔离工作区」是整仓级别的，所以只能用仓库根目录
          info.replaceChildren(el('div', 'onb-note', '这个文件夹在一个更大的 git 仓库里，请改选那个仓库的根目录' + (repo.outerRoot ? '：' + repo.outerRoot : '。') + '（子模块目录本身就是仓库根，直接选它就行。）'));
          return;
        }
        if (!repo.hasCommit) {
          info.replaceChildren(el('div', 'onb-warn', '这个仓库还没有任何提交，无法作为工作仓库。请先在里面提交一次。'));
          return;
        }
        DRAFT.baseBranch = repo.defaultBranch || DRAFT.baseBranch || '';
        // 「本工具自己那个文件夹」的提示要一直挂着（从前被这句 ✓ 覆盖掉，只闪了一下）
        var doneNodes = [];
        if (DRAFT.repoIsSelf) {
          doneNodes.push(el('div', 'onb-warn', '⚠ 这是 SuperAgent 这套工具自己的文件夹，你确定是你想要让 AI 工作的、有你数据的文件夹吗？（要接着开发它本身，就继续用这个。）'));
        }
        doneNodes.push(el('div', 'onb-note ok', '✓ 可用仓库。仓库分支：' + DRAFT.baseBranch));
        info.replaceChildren.apply(info, doneNodes);
        syncNext(ctx.step);
      }).catch(function (e) { info.replaceChildren(el('div', 'onb-warn', '检测失败：' + e.message)); });
    }
    pickBtn.addEventListener('click', function () {
      pickBtn.disabled = true;
      api('/api/pick-dir', { method: 'POST', body: JSON.stringify({}) })
        .then(function (d) { if (d.path) fillFromPath(d.path); })
        .catch(function (e) { ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '选择失败：' + e.message; })
        .then(function () { pickBtn.disabled = false; });
    });
    pathInput.addEventListener('change', function () { if (pathInput.value.trim()) fillFromPath(pathInput.value.trim()); });
    idInput.addEventListener('input', function () { DRAFT.id = idInput.value.trim(); });
    nameInput.addEventListener('input', function () { DRAFT.name = nameInput.value.trim(); });
    if (DRAFT.repoPath) fillFromPath(DRAFT.repoPath);
  }

  function renderAgents(ctx) {
    // 推荐句单独放上面一行：以后接 DSH / 豆包，换的是这一句，不用动每个工具卡
    var note = el('div', 'onb-note');
    note.append(el('span', null, '目前支持的工具：codex、copilot(vs code)、zcode、antigravity、DSH（自定义服务商）。'));
    note.append(el('span', 'onb-note-blue', '国内用户推荐使用zcode。'));
    ctx.body.append(note);

    var picked = DRAFT.harnessPicked ? DRAFT.harness : '';
    // 还没选工具时标题是「请先选择一个AI工具」，选定工具、进到配模型了才换回本步原标题
    applyTitle();
    var opts = el('div', 'onb-opts');
    opts.id = 'onb-harness-opts';
    var zone = el('div');
    ctx.body.append(opts, zone);

    var selects = null;        // { role: {model, reasoning} }；非空表示下面的面板已经画出来了
    var panelHarness = '';     // 面板当前是按哪个工具画的
    var hintEl = null;         // 订阅模型读不到时那条高亮提示（含刷新标）

    ['copilot', 'zcode', 'codex', 'antigravity', 'dsh'].forEach(function (h) {
      if (h === 'dsh' && !(S.ack && S.ack.provider === 'byok')) return;
      var row = el('div', 'onb-opt-row');
      var card = el('div', 'onb-opt' + (picked === h ? ' on' : ''));
      // 工具卡上只留名字：上面那句已经交代过「四个角色统一」，卡片里再逐张重复反而糊
      card.append(el('div', 't', harnessLabel(h)));
      card.addEventListener('click', function () {
        DRAFT.harness = h;
        DRAFT.harnessPicked = true;
        applyTitle();
        syncNext(ctx.step);
        Array.prototype.forEach.call(opts.querySelectorAll('.onb-opt'), function (node) { node.classList.remove('on'); });
        card.classList.add('on');
        check(h);
      });
      if (h !== 'dsh') row.append(downloadLink(h));
      row.append(card);
      opts.append(row);
    });

    if (picked) check(picked);
    else zone.append(el('div', 'onb-note', '选好你要用的AI工具。'));

    function applyTitle() {
      var node = document.getElementById('onb-title');
      if (node) node.textContent = DRAFT.harnessPicked ? ctx.step.title : '请先选择一个AI工具';
    }
    /** 工具卡右边的「下载」：跟「选用」是两个动作，形状、颜色都和卡片分开 */
    function downloadLink(h) {
      var url = (S.harnessDownloads || {})[h] || '';
      var a = document.createElement('a');
      a.className = 'onb-dl';
      a.textContent = '⤓ 下载';
      a.href = url || '#';
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.title = '还没装 ' + harnessLabel(h) + ' 的话，点这里去下载（装好、登录后再回来选它）';
      a.addEventListener('click', function (ev) { ev.stopPropagation(); });
      return a;
    }

    function harnessLabel(h) { return h === 'copilot' ? 'copilot(vs code)' : h === 'antigravity' ? 'Antigravity' : h === 'dsh' ? 'DSH' : h; }
    function withAuto(list, harness) {
      // 只有 copilot 认 auto：自填服务商和 zcode / codex 的模型表里都没有 auto，
      // 带着它去建项目会被打回（这就是「检测成功却建不出项目、下一步点不动」的根因）
      if (harness !== 'copilot' || useByokProvider()) return list.slice();
      return list.indexOf('auto') < 0 ? ['auto'].concat(list) : list.slice();
    }
    function providerLabel() { return useByokProvider() ? (selectedProvider() || '自定义服务商') : '软件订阅'; }
    function noModelsHint(harness) {
      return '没读到 ' + harnessLabel(harness) + ' 的订阅模型 ——  ' + harnessLabel(harness) + ' 得启动并登录才读得到模型，请登录后重试。';
    }

    /**
     * 拉一次该工具的订阅模型。
     *
     * 已经画好面板时**只重填清单**，不推倒重来 —— 原来那套每次换工具都先清空再重建，
     * 看起来就是「屏闪」；重新拉一遍订阅模型列表就够了。
     */
    function check(harness) {
      var hasPanel = !!selects;
      if (harness === 'dsh') {
        return api('/api/harness-models?harness=dsh', { cache: 'no-store' }).then(function () {
          if (DRAFT.harness !== harness) return;
          if (hasPanel) { setHint(''); refill([], harness); }
          else buildPanel(harness, [], '');
        }).catch(function () {
          if (DRAFT.harness !== harness) return;
          DRAFT.harnessPicked = false;
          syncNext(ctx.step);
          selects = null;
          zone.replaceChildren(el('div', 'onb-note', 'DSH 依赖检测失败，请在项目目录运行 npm install 后重试。'));
        });
      }
      if (!hasPanel) zone.replaceChildren(el('div', 'onb-note', '正在看这个工具能不能读到订阅模型…'));
      return api('/api/harness-models?harness=' + encodeURIComponent(harness), { cache: 'no-store' })
        .then(function (d) {
          var ids = ((d && d.models) || []).map(function (x) { return x.id || x.name; }).filter(Boolean);
          if (hasPanel) { setHint(ids.length ? '' : noModelsHint(harness)); refill(ids, harness); }
          else buildPanel(harness, ids, ids.length ? '' : noModelsHint(harness));
        })
        .catch(function () {
          // 读不到就是没有：不当作「工具没装」，给一句高亮提示 + 一个刷新标
          if (hasPanel) { setHint(noModelsHint(harness)); refill([], harness); }
          else buildPanel(harness, [], noModelsHint(harness));
        });
    }

    function setHint(text) {
      if (!hintEl) return;
      hintEl.className = text ? 'onb-hint on' : 'onb-hint';
      hintEl.replaceChildren();
      if (!text) return;
      hintEl.append(el('span', 'onb-hint-txt', text));
      var re = el('button', 'onb-refresh', '↻');
      re.type = 'button';
      re.title = '重新检测订阅模型';
      re.addEventListener('click', function () {
        re.disabled = true;
        var p = check(DRAFT.harness || panelHarness);
        if (p && p.then) p.then(function () { re.disabled = false; }, function () { re.disabled = false; });
        else re.disabled = false;
      });
      hintEl.append(re);
    }

    function refill(ids, harness) {
      if (!selects) return;
      var list = withAuto(useByokProvider() ? byokModels() : ids, harness);
      var empty = harness === 'copilot' ? 'auto' : (list[0] || '');
      S.agents.forEach(function (a) {
        var sel = selects[a.name] && selects[a.name].model;
        if (!sel) return;
        var keep = sel.value;
        sel.replaceChildren();
        list.forEach(function (id) { sel.append(opt(id)); });
        sel.value = list.indexOf(keep) >= 0 ? keep : empty;
      });
    }

    function buildPanel(harness, ids, hint) {
      selects = {};
      panelHarness = harness;
      hintEl = el('div', 'onb-hint');
      setHint(hint);
      var wrap = el('div');
      zone.replaceChildren(hintEl, wrap);
      var list = withAuto(useByokProvider() ? byokModels() : ids, harness);
      S.agents.forEach(function (a) {
        var card = el('div', 'onb-agent');
        var head = el('div', 'onb-agent-head');
        head.append(el('span', 'onb-agent-name', a.name));
        // 名字右边一个蓝色问号：介绍默认收起来，hover 才展开（信息密度别把人劝退）
        var q = el('span', 'onb-q', '?');
        q.title = a.explain;
        head.append(q);
        card.append(head);

        var ctl = el('div', 'onb-agents-ctl');
        var m = el('select', 'onb-in');
        list.forEach(function (id) { m.append(opt(id)); });
        var r = el('select', 'onb-in');
        S.reasoning.forEach(function (lv) { r.append(opt(lv.value, lv.hint ? lv.label + ' · ' + lv.hint : lv.label)); });
        r.value = a.recommendedReasoning;
        // 服务商不在这里选：第一步已经选好了，这里只配模型与思考强度
        [['模型', m], ['思考强度', r]].forEach(function (pair) {
          var box = el('div');
          box.append(el('label', null, pair[0]), pair[1]);
          ctl.append(box);
        });
        card.append(ctl);
        wrap.append(card);
        selects[a.name] = { model: m, reasoning: r };
      });

      // 不放「推荐 / 保存」两个按钮：打开就已是推荐值，点「下一步」就是保存
      LEAVE_HOOK = function () { saveFromSelects(harness); };
    }

    function saveFromSelects(harness) {
      if (!selects) return;
      var label = providerLabel();
      S.agents.forEach(function (a) {
        var sel = selects[a.name];
        if (!sel) return;
        DRAFT.models[a.name] = {
          harness: harness,
          provider: label,
          model: sel.model.value || (harness === 'copilot' ? 'auto' : ''),
          reasoning: sel.reasoning.value
        };
      });
      DRAFT.harness = harness;
    }
  }

  function renderFeishu(ctx) {
    // 步骤图（三步从上到下）：点开发者后台 → 创建企业自建智能体 → 复制凭证（链接放最上面）
    var linkRow = el('div', 'onb-point');
    var link = el('a', null, S.feishuUrl || 'https://open.feishu.cn/app');
    link.href = S.feishuUrl || 'https://open.feishu.cn/app';
    link.target = '_blank';
    link.rel = 'noreferrer';
    linkRow.append(el('span', null, '👉 先打开飞书开放平台：'), link);
    ctx.body.append(linkRow);
    // 先让用户知道这一步要填什么、能当场检测，再看图照着做
    var appId = input('cli_ 开头的 App ID');
    appId.value = DRAFT.botAppId || '';
    var appSecret = input('App Secret');
    appSecret.autocomplete = 'off';
    ctx.body.append(field('App ID', appId), field('App Secret', appSecret));

    var detect = el('button', 'onb-btn pill', '检测机器人信息');
    detect.type = 'button';
    var row = el('div', 'onb-row');
    row.append(detect);
    var result = el('div', 'onb-robot');
    ctx.body.append(row, result);
    ctx.body.append(shotGrid(shotsById('feishu-entry', 'feishu-bot', 'feishu-credentials'), true));

    if (DRAFT.botName) showBot(DRAFT.botName);
    function showBot(name) { result.replaceChildren(el('span', 'ok-text', '✓ 机器人：' + name)); }
    function showMsg(text, bad) {
      result.replaceChildren(el('span', bad ? 'onb-msg bad' : 'onb-msg', text));
    }

    detect.addEventListener('click', function () {
      if (!DRAFT.repoPath || !DRAFT.baseBranch) { showMsg('还没选好仓库，先回到「选一个仓库」。', true); return; }
      if (!appId.value.trim() || !appSecret.value.trim()) { showMsg('App ID 与 App Secret 都要填。', true); return; }
      var id = appId.value.trim();
      var secret = appSecret.value.trim();
      DRAFT.botAppId = id;
      detect.disabled = true;
      showMsg('正在向飞书确认这个机器人…', false);
      // 只跟别的项目查重：这一遍正在配置的项目（DRAFT.id）自己不算重复
      var projectId = DRAFT.id || (S && S.guideProjectId) || '';
      api('/api/onboard/bot-info', { method: 'POST', body: JSON.stringify({ appId: id, appSecret: secret, projectId: projectId }) })
        .then(function (r) {
          if (!r.ok) { showMsg(r.message || '没检测到，请核对 App ID 与 App Secret。并确认是否为企业级账号。', true); return; }
          if (r.duplicate) { showMsg('这个机器人已经用在项目「' + r.duplicate + '」上了，换一个吧。', true); return; }
          DRAFT.botName = r.name || '（没拿到名字）';
          showBot(DRAFT.botName);
          ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '正在写入项目…';
          return createProject(id, secret).then(function () {
            ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 好了，点「下一步」继续。';
          });
        })
        .catch(function (e) { showMsg(e && e.message ? e.message : '检测失败', true); })
        .then(function () { detect.disabled = false; });
    });

    function createProject(id, secret) {
      // 这个项目已经在上一轮点击里建好了（或重开引导时指向当前项目）：
      // 不重复建，改为把新填的 appId / appSecret 写回去 —— 密码填错了也能改
      var targetId = DRAFT.id || (S && S.guideProjectId) || '';
      var alreadyBuilt = DRAFT.projectReady || !!(S && S.guideProjectId && targetId === S.guideProjectId);
      if (alreadyBuilt && targetId && (S.projects || []).indexOf(targetId) >= 0) {
        return updateProject(targetId, id, secret);
      }
      return api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          id: DRAFT.id, name: DRAFT.name || DRAFT.id, repoPath: DRAFT.repoPath, baseBranch: DRAFT.baseBranch,
          appId: id, appSecret: secret, harness: DRAFT.harness, models: DRAFT.models
        })
      }).then(function () {
        DRAFT.projectReady = true;
        return reload();
      }).catch(function (e) {
        // 同名项目已建过：改为更新它，不算失败
        if (/已存在/.test(e.message || '') && targetId) return updateProject(targetId, id, secret);
        // 别的失败必须抛出去 —— 从前这里吞掉，外层照样打「✓ 好了」，用户就卡在点不了下一步
        throw new Error('建项目失败：' + e.message + (e.fix ? '（可试：' + e.fix.join(' / ') + '）' : ''));
      });
    }

    function updateProject(projectId, id, secret) {
      return api('/api/projects/' + encodeURIComponent(projectId), {
        method: 'PUT',
        body: JSON.stringify({ appId: id, appSecret: secret })
      }).then(function () {
        DRAFT.projectReady = true;
        return reload();
      }).catch(function (e) {
        throw new Error('保存机器人信息失败：' + e.message + (e.fix ? '（可试：' + e.fix.join(' / ') + '）' : ''));
      });
    }
  }

  // 「补权限」单独成步：进这一步就自动查一遍，只列还缺的（权限只给中文名，事件与回调只能列出来）
  function renderPermissions(ctx) {
    // 权限与事件都在飞书开发者后台：这一步再给一次入口，用户不用回上一步找链接
    var consoleRow = el('div', 'onb-point');
    var consoleLink = el('a', null, S.feishuUrl || 'https://open.feishu.cn/app');
    consoleLink.href = S.feishuUrl || 'https://open.feishu.cn/app';
    consoleLink.target = '_blank';
    consoleLink.rel = 'noreferrer';
    consoleRow.append(el('span', null, '👉 先打开飞书开发者后台（权限管理 / 事件与回调）：'), consoleLink);
    ctx.body.append(consoleRow);
    ctx.body.append(el('div', 'onb-note', '下面列的是它现在缺的能力 —— 去飞书后台补上。开通 / 订阅后点右侧的 ↻ 重新检测；如果还提示缺，去「版本管理与发布」创建版本并发布，再点一次 ↻。'));
    var out = el('div');
    ctx.body.append(out);
    // 截图一行一张（F60）
    ctx.body.append(shotGrid(shotsById('feishu-scopes', 'feishu-events', 'feishu-publish'), true));

    // 只认这一遍当场查过的结果：S.ack.permissionsOk 是上一遍的记账，
    // 拿它放行会让重开引导一进这一步就显示「✓ 权限都齐了」而根本没查。
    if (DRAFT.permsOk) { renderDone(); return; }
    rerun();

    function retryBar() {
      var bar = el('div', 'onb-row');
      var btn = el('button', 'onb-btn', '重新检测');
      btn.type = 'button';
      btn.addEventListener('click', function () { btn.disabled = true; rerun(); });
      bar.append(btn);
      return bar;
    }

    /** 检测对象：这一遍刚填的机器人优先，其次当前项目的机器人（服务端会核对其凭据） */
    function checkBody() {
      var appId = DRAFT.botAppId || (S.project && S.project.appId) || '';
      return JSON.stringify(appId ? { appId: appId } : {});
    }

    function specList(specs, cls) {
      var wrap = el('div', 'onb-list ' + (cls || 'onb-list-info'));
      (specs || []).forEach(function (p) { wrap.append(el('div', 'k', '· ' + p.description)); });
      return wrap;
    }

    /** 事件 / 回调：能检测就只列缺的；接口查不到才退回「按清单人工确认」 */
    function appendSubscriptions(nodes, result) {
      var missingEvents = (result && result.eventsChecked) ? (result.missingEvents || []) : [];
      var missingCallbacks = (result && result.callbacksChecked) ? (result.missingCallbacks || []) : [];
      if (result && result.eventsChecked) {
        if (missingEvents.length) {
          nodes.push(headRow('还缺这些事件订阅，请先去订阅：', false));
          nodes.push(specList(missingEvents, 'onb-list-warn'));
        } else {
          nodes.push(headRow('✓ 事件订阅都齐了。', true));
        }
      } else {
        nodes.push(el('div', 'onb-note', '另外确认一下已经订阅这些（在「事件与回调」）：'));
        nodes.push(specList(S.permissions.events));
      }
      if (result && result.callbacksChecked) {
        if (missingCallbacks.length) {
          nodes.push(headRow('还缺这个卡片回调，请先去订阅：', false));
          nodes.push(specList(missingCallbacks, 'onb-list-warn'));
        } else {
          nodes.push(headRow('✓ 卡片回调订阅齐了。', true));
        }
      } else {
        nodes.push(el('div', 'onb-note', '另外确认一下已经订阅这个回调（「事件与回调 → 回调配置」）：'));
        nodes.push(specList(S.permissions.callbacks));
      }
    }

    function renderDone() {
      var nodes = [headRow('✓ 权限都齐了。', true)];
      appendSubscriptions(nodes, DRAFT.permResult);
      out.replaceChildren.apply(out, nodes);
      ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 已通过检测';
    }

    /** 一行：说明文字（黄/绿）+ 右边的蓝色刷新键 */
    function headRow(text, ok) {
      var head = el('div', 'onb-misshead');
      head.append(el('span', ok ? 'onb-note ok' : 'onb-misshead-txt', text), refreshBtn());
      return head;
    }

    function rerun() {
      out.replaceChildren(el('div', 'onb-note', '正在向飞书确认还缺什么…'));
      api('/api/onboard/check-permissions', { method: 'POST', body: checkBody() })
        .then(function (r) {
          if (!r.ok || !r.result) {
            out.replaceChildren(el('div', 'onb-warn', '没查成：' + (r.message || '未知原因')), retryBar());
            return;
          }
          showResult(r.result);
        })
        .catch(function (e) {
          out.replaceChildren(el('div', 'onb-warn', '没查成：' + e.message), retryBar());
        });
    }

    function showResult(result) {
      // 查询失败 = 状态未知：绝不能当成「都齐了」，否则用户以为通过了、实际一用就卡住
      if (result.error) {
        out.replaceChildren(
          el('div', 'onb-warn', '没查成：' + result.error),
          retryBar()
        );
        ctx.msg.className = 'onb-msg bad';
        ctx.msg.textContent = '没查成，请点「重新检测」';
        return;
      }
      var miss = (result.scopes || []).filter(function (s) { return s.required && !s.granted; });
      var missEvents = result.eventsChecked ? (result.missingEvents || []) : [];
      var missCallbacks = result.callbacksChecked ? (result.missingCallbacks || []) : [];
      var missingTotal = miss.length + missEvents.length + missCallbacks.length;
      var nodes = [];
      if (miss.length) {
        nodes.push(headRow('还缺这些权限，请先去开通：', false));
        nodes.push(specList(miss, 'onb-list-warn'));
      } else {
        nodes.push(headRow('✓ 权限都齐了。', true));
      }
      appendSubscriptions(nodes, result);
      if (missingTotal) {
        nodes.push(el('div', 'onb-note', '开通 / 订阅后点右侧的 ↻ 重新检测；还提示缺就去「版本管理与发布」创建版本并发布，再检测一次。'));
      }
      out.replaceChildren.apply(out, nodes);
      DRAFT.permResult = result;

      if (missingTotal) {
        ctx.msg.className = 'onb-msg bad';
        ctx.msg.textContent = '还缺 ' + missingTotal + ' 项';
        return;
      }
      ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 已通过检测';
      DRAFT.permsOk = true;
      syncNext(ctx.step);
      ack({ permissionsOk: true }).then(function () { reload(); });
    }

    /** 蓝色高亮刷新键（与「重新检测 harness 模型」同一个样式） */
    function refreshBtn() {
      var re = el('button', 'onb-refresh', '↻');
      re.type = 'button';
      re.title = '重新检测权限';
      re.addEventListener('click', function () {
        re.disabled = true;
        out.replaceChildren(el('div', 'onb-note', '正在向飞书确认还缺什么…'));
        api('/api/onboard/check-permissions', { method: 'POST', body: checkBody() })
          .then(function (r) {
            if (!r.ok || !r.result) { out.replaceChildren(el('div', 'onb-warn', '没查成：' + (r.message || '未知原因')), refreshBarOnly()); return; }
            showResult(r.result);
          })
          .catch(function (e) { out.replaceChildren(el('div', 'onb-warn', '没查成：' + e.message), refreshBarOnly()); });
      });
      return re;
    }

    function refreshBarOnly() {
      var bar = el('div', 'onb-row');
      bar.append(refreshBtn());
      return bar;
    }
  }

  function renderGroup(ctx) {
    // 点了「重启并开始使用」之后，才显示详细教程（F66/F67/F68）
    if (DRAFT.restarted) {
      ctx.body.append(el('div', 'onb-ok-line', '在群里 @ 你的机器人发一句话让他开始了解你的项目。'));
      ctx.body.append(el('div', 'onb-tips-strong', '我们帮你把一个「项目」交给一个对应机器人，你在群内@哪个机器人发消息，就是跟哪个项目说话。'));
      ctx.body.append(el('div', 'onb-tips-strong', '一个「话题」就是一个任务会话，在话题内发消息，就等于在这个任务会话里发消息。'));
      ctx.body.append(el('div', 'onb-note', '以后这些事都回面板做：'));
      var tipsDone = el('ul', 'onb-tips-dim');
      ['改设置（服务商 / 模型 ）：面板右上「⚙ 设置」。',
       '加新项目：面板点「＋ 添加仓库」，这个引导也会再出来一次。',
       '忘了指令：面板右上「? 指令」。'].forEach(function (t) { tipsDone.append(el('li', null, t)); });
      ctx.body.append(tipsDone);
      return;
    }
    ctx.body.append(el('p', null, '在飞书群里@ 哪个机器人就是跟哪个项目说话。'));
    var ul = el('ul');
    ['在飞书里新建一个群。', '把机器人拉进这个群。'].forEach(function (t) { ul.append(el('li', null, t)); });
    ctx.body.append(ul);
    ctx.body.append(shotGrid(shotsById('feishu-group', 'feishu-addbot'), true));
    ctx.body.append(el('div', 'onb-note', '点下面的按钮后。在群里 @ 你的机器人随便发一句话就能开始初始化任务了。'));
    var goBtn = el('button', 'onb-btn pill', '重启并开始使用');
    goBtn.type = 'button';
    goBtn.addEventListener('click', function () {
      goBtn.disabled = true;
      ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '重启中…面板恢复后自动跳转。';
      ack({ groupAck: true, finish: true })
        .then(function () { return api('/api/restart', { method: 'POST', body: JSON.stringify({}) }); })
        .then(function () {
          var tries = 0;
          var timer = setInterval(function () {
            tries += 1;
            fetch('/api/state', { cache: 'no-store' })
              .then(function () { clearInterval(timer); DRAFT.restarted = true; render(); })
              .catch(function () {
                if (tries > 40) { clearInterval(timer); ctx.msg.textContent = '重启后没等到面板，请手动刷新。'; goBtn.disabled = false; }
              });
          }, 1000);
        })
        .catch(function (e) {
          ctx.msg.className = 'onb-msg bad';
          ctx.msg.textContent = '重启失败：' + e.message;
          goBtn.disabled = false;
        });
    });
    ctx.body.append(goBtn);
  }

  function renderFinish(ctx) {
    ctx.body.append(el('div', 'onb-note', '点下面的按钮重启服务。之后回到飞书，在群里 @ 你的机器人发一句话就能开工。'));
    var pending = S.steps.filter(function (s) { return !s.done && s.id !== 'finish'; });
    if (pending.length) ctx.body.append(el('div', 'onb-note', '还有没做完的：' + pending.map(function (s) { return s.title; }).join('、') + '（可稍后回来补）'));
    var restart = el('button', 'onb-btn pill', '重启并开始使用');
    restart.type = 'button';
    restart.addEventListener('click', function () {
      restart.disabled = true;
      ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '重启中…面板恢复后自动跳转。';
      ack({ finish: true }).then(function () {
        return api('/api/restart', { method: 'POST', body: JSON.stringify({}) });
      }).then(function () {
        var tries = 0;
        var timer = setInterval(function () {
          tries += 1;
          fetch('/api/state', { cache: 'no-store' }).then(function () { clearInterval(timer); location.href = '/'; })
            .catch(function () { if (tries > 40) { clearInterval(timer); ctx.msg.textContent = '重启后没等到面板，请手动刷新。'; restart.disabled = false; } });
        }, 1000);
      }).catch(function (e) { ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '重启失败：' + e.message; restart.disabled = false; });
    });
    ctx.body.append(restart);
  }

  function shotsById() {
    var want = Array.prototype.slice.call(arguments);
    return (S.screenshots || []).filter(function (shot) { return want.indexOf(shot.id) >= 0; });
  }

  function shotGrid(list, column) {
    var grid = el('div', 'onb-shots' + (column ? ' col' : ''));
    list.forEach(function (shot) {
      var box = el('div', 'onb-shot');
      // 每张图都配一句说明（图片补上之后也照样显示，不再只是「这里需要一张截图」）
      var cap = el('div', 'cap', shot.caption);
      box.append(cap);
      var img = el('img');
      img.src = '/onboard/asset/' + shot.file;
      img.alt = shot.caption;
      img.addEventListener('error', function () {
        cap.textContent = '📷 这里需要一张截图：' + shot.caption;
        img.replaceWith(el('div', 'miss', '（还没放这张图；文件名：' + shot.file + '）'));
      });
      box.append(img);
      grid.append(box);
    });
    return grid;
  }

  function opt(value, label) {
    var o = el('option', null, label === undefined ? value : label);
    o.value = value;
    return o;
  }

  function onPanel() { return location.pathname.replace(/[\\\\/]+$/, '') === ''; }

  /**
   * 打开引导。回到面板时**按当前进度落步**：没做完的那一步接着做，做完的自动跳过。
   * 所以「点了设置去加服务商，回来就该在选仓库；没加成就还停在服务商」是状态驱动的。
   *
   * 兜底用**第一步**而不是最后一步：next 为 null 表示「该做的都做完了」，
   * 这时再有人把引导打开（点了按钮 / 老书签带 ?guide=1），落在第 6 步毫无意义（F73）。
   */
  function open(data, step) {
    show();
    S = data;
    if (step && STEPS.indexOf(step) >= 0) CUR = step;
    else if (!CUR) CUR = data.next || STEPS[0];
    render();
  }

  function start(step) {
    // 点「🧭 引导」= 重新走一遍（通常是再建一个项目）：把上一遍填过的东西清掉，从第一步开始（F72）
    if (!step) DRAFT = freshDraft();
    return api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
      open(data, step || STEPS[0]);
      return ack({ guideOpen: true });
    }).catch(function (e) {
      if (typeof console !== 'undefined' && console.error) console.error('[guide] render failed', e)
      show();
      document.getElementById('onb-body').replaceChildren(el('div', 'onb-warn', '加载状态失败：' + e.message));
    });
  }

  function stop() {
    hide();
    restoreBump();
    void ack({ guideOpen: false });
  }

  window.__onboardGuide = {
    start: start,
    stop: stop,
    toggle: function () { if (layer.hidden) return start(); stop(); }
  };

  if (!onPanel()) {
    // 设置页 / 指令页：隐藏入口，也不自动起；回到面板再接着走
    var entry = document.getElementById('onboard');
    if (entry) entry.hidden = true;
    return;
  }

  // 面板上的弹窗（比如「添加仓库」）关掉后，把引导接回来
  new MutationObserver(function () {
    if (!suspended) return;
    if (!document.querySelector('.modal-backdrop')) resumeIfNeeded();
  }).observe(document.body, { childList: true, subtree: true });

  // 回到面板时的自动弹（F70/F71/F73）：
  // - URL 带 ?guide=1 = 有人明说要起引导（老书签、旧的 /onboard 跳转都可能是它）——
  //   和点顶栏「🧭 引导」同一个意思：**从第 1 步重新走一遍**，不是「接着上次那一步」；
  // - 没带参数时，**只有「这台机器上还没有任何项目」**才自动弹：已经有项目还弹开场卡，
  //   就是在人家干活时突然盖一层；想再建一个项目，点顶栏「🧭 引导」即可。
  api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
    S = data;
    // 带具体步骤 id（如 ?guide=permissions）时直接落到那一步：只给预览/排障用
    var want = /[?&]guide=([^&]*)/.exec(location.search);
    if (want) {
      var target = decodeURIComponent(want[1]);
      void start(target && target !== '1' ? target : undefined);
      return;
    }
    var dismissed = data.ack.guideOpen === false;
    var unfinished = data.next !== null;
    // 「有项目」只看项目列表本身：配置没就绪（bootstrap）时 defaultProjectId 可能还是空，
    // 但项目已经建好了 —— 那就够了，不该再弹
    var noProject = !(data.projects || []).length;
    if (!dismissed && noProject && unfinished) {
      open(data, null);
      void ack({ guideOpen: true });
    }
  }).catch(function () { /* 拿不到状态就先不弹 */ });
})();
`
