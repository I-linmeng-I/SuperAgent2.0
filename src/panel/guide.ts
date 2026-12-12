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
.onb-veil { position: absolute; inset: 0; width: 100%; height: 100%; }
.onb-veil-hit { position: absolute; inset: 0; }
.onb-doodle { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.onb-stroke { fill: none; stroke: #e6edf3; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
.onb-stroke.dim2 { opacity: .5; stroke-width: 1.6; }
.onb-label { fill: #e6edf3; font-size: 13.5px; font-weight: 600; font-family: inherit; }

.onb-tip {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%) rotate(-.35deg);
  width: min(680px, calc(100vw - 32px)); max-height: 80vh; overflow: auto;
  background: var(--bg-elev); color: var(--text); border: 1.5px solid var(--border);
  border-radius: 16px 11px 18px 10px / 11px 17px 10px 18px;
  box-shadow: 0 18px 48px rgba(0,0,0,.55);
  padding: 16px 20px 14px;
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
.onb-body { font-size: 13.5px; }
.onb-body p { margin: 0 0 8px; }
.onb-body ul { margin: 6px 0 10px; padding-left: 20px; }
.onb-body li { margin: 3px 0; }
.onb-note { color: var(--text-dim); font-size: 12.5px; margin: 8px 0; }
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
.onb-agent-head { display: flex; align-items: baseline; gap: 7px; }
.onb-agent-name { font-family: var(--mono); font-weight: 600; }
.onb-agent-alias { color: var(--text-dim); font-size: 12px; }
.onb-agent-expl { color: var(--text-dim); font-size: 12px; margin: 5px 0 9px; }
.onb-agents-ctl { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 9px; }
.onb-agents-ctl label { display: block; font-size: 11px; color: var(--text-dim); margin-bottom: 3px; }
.onb-shots { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.onb-shot { border: 1.5px dashed var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 9px; background: var(--bg-elev-2); }
.onb-shot img { width: 100%; border-radius: 8px; display: block; }
.onb-shot .cap { color: var(--text-dim); font-size: 12px; margin-bottom: 7px; }
.onb-shot .miss { color: var(--text-dim); font-size: 12px; text-align: center; padding: 18px 8px; background: var(--bg); border-radius: 8px; }
.onb-list { border: 1px solid var(--border); border-radius: 12px; background: var(--bg-elev-2); padding: 10px 12px; margin: 9px 0; max-height: 200px; overflow: auto; }
.onb-list .k { color: var(--text-dim); font-size: 12px; margin: 5px 0 2px; }
.onb-saved { display: flex; align-items: center; gap: 10px; background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 10px 13px; margin: 4px 0 10px; }
.onb-saved-name { font-weight: 600; color: var(--ok); }
.onb-saved-hint { color: var(--text-dim); font-size: 12px; }
.onb-saved .onb-btn { margin-left: auto; }
.onb-models { display: flex; flex-direction: column; gap: 8px; }
.onb-model-row { background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: 10px; padding: 9px 12px; font-family: var(--mono); font-size: 12.5px; }
.onb-add { display: flex; align-items: center; justify-content: center; gap: 10px; border: 2px dashed var(--accent); border-radius: 12px; padding: 15px; color: var(--accent); background: rgba(88,166,255,.07); font-size: 14px; font-weight: 600; cursor: pointer; }
.onb-add:hover { background: rgba(88,166,255,.16); color: var(--text); }
.onb-add-plus { font-size: 21px; line-height: 1; font-weight: 700; }
.onb-model-form { border: 1px solid var(--border); border-radius: 12px 9px 13px 8px / 9px 12px 8px 13px; padding: 10px 12px; }
.onb-foot { display: flex; align-items: center; gap: 10px; margin-top: 14px; position: sticky; bottom: -1px; background: var(--bg-elev); padding-top: 10px; border-top: 1px solid var(--border); }
.onb-fleft, .onb-fright { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.onb-fright { justify-content: flex-end; }
.onb-dots { display: flex; gap: 6px; }
.onb-dot { width: 7px; height: 7px; border-radius: 50%; border: none; padding: 0; background: var(--border); cursor: pointer; }
.onb-dot.done { background: var(--text-dim); }
.onb-dot.cur { background: var(--accent); }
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
`

export const GUIDE_JS = `
(function () {
  if (window.__onboardGuide) return;

  var STEPS = ['provider', 'repo', 'agents', 'feishu', 'group', 'finish', 'welcome'];
  var TARGETS = { provider: '#gear', repo: '.add-card', agents: '.card', finish: '#help' };
  var POINTERS = { provider: '服务商与模型在设置里', repo: '在这里加仓库', agents: '项目在这里', finish: '指令在这里' };

  var S = null;
  var CUR = null;
  var DRAFT = { id: '', name: '', repoPath: '', baseBranch: '', models: {}, harness: 'copilot', harnessPicked: false };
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
    '<rect id="onb-veil-rect" fill="rgba(3,6,12,.66)" mask="url(#onb-mask)"></rect>' +
    '<rect id="onb-hit" class="onb-veil-hit" fill="transparent"></rect>';
  var doodle = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  doodle.setAttribute('class', 'onb-doodle');
  doodle.innerHTML = '<path id="onb-box" class="onb-stroke"></path><path id="onb-box2" class="onb-stroke dim2"></path>' +
    '<path id="onb-arrow" class="onb-stroke"></path><path id="onb-head" class="onb-stroke"></path>' +
    '<text id="onb-pointer" class="onb-label"></text>';
  var tip = el('div', 'onb-tip');
  tip.id = 'onb-tip';
  tip.innerHTML = '<div class="onb-tip-top"><span class="onb-brand">🧭 新手引导</span><span class="onb-count" id="onb-count"></span><button class="onb-x" id="onb-x" type="button">收起</button></div>' +
    '<h2 id="onb-title"></h2><p class="onb-goal" id="onb-goal"></p><div class="onb-body" id="onb-body"></div><div class="onb-foot" id="onb-foot"></div>';
  layer.append(veil, doodle, tip);
  document.body.append(layer);

  document.getElementById('onb-x').addEventListener('click', function () { stop(); });

  function targetOf(step) {
    var sel = TARGETS[step];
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
    layer.hidden = true;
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
    pointer.textContent = POINTERS[CUR] || '';
    // 标签放框上方；贴边时夹回视口内（按真实文字宽度算），避免被裁掉
    var labelW = 120;
    try { labelW = pointer.getComputedTextLength(); } catch (e) { labelW = pointer.textContent.length * 14; }
    pointer.setAttribute('x', Math.min(Math.max(bx, 12), Math.max(12, w - labelW - 14)));
    pointer.setAttribute('y', by > 30 ? by - 10 : by + bh + 20);

    // 箭头：从卡片边框「朝目标那一侧」出发，指向目标边框
    var tipRect = tip.getBoundingClientRect();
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
    var fromX = cx + dx * sCard, fromY = cy + dy * sCard;
    var toX = tx - dx * sTarget, toY = ty - dy * sTarget;
    arrow.setAttribute('d', curve(fromX, fromY, toX, toY, 31));
    headEl.setAttribute('d', head(fromX, fromY, toX, toY));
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

  function render() {
    if (!S) return;
    var idx = STEPS.indexOf(CUR) >= 0 ? STEPS.indexOf(CUR) : 0;
    var stateById = {};
    S.steps.forEach(function (s) { stateById[s.id] = s; });
    var step = stateById[STEPS[idx]] || { id: STEPS[idx], title: STEPS[idx], goal: '', optional: false, done: false };

    document.getElementById('onb-count').textContent = '第 ' + (idx + 1) + ' / ' + STEPS.length + ' 步';
    document.getElementById('onb-title').textContent = step.title;
    document.getElementById('onb-goal').textContent = step.goal;

    var body = document.getElementById('onb-body');
    body.replaceChildren();
    var foot = document.getElementById('onb-foot');
    foot.replaceChildren();
    var msg = el('span', 'onb-msg');
    var ctx = { body: body, msg: msg, step: step };

    var renderers = {
      provider: renderProvider, repo: renderRepo, agents: renderAgents,
      feishu: renderFeishu, group: renderGroup, finish: renderFinish, welcome: renderWelcome
    };
    (renderers[step.id] || function () {})(ctx);

    var nextId = STEPS[idx + 1] || 'finish';
    var left = el('div', 'onb-fleft');
    if (idx > 0) {
      var back = el('button', 'onb-btn ghost', '← 上一步');
      back.type = 'button';
      back.addEventListener('click', function () { go(STEPS[idx - 1]); });
      left.append(back);
    }
    if (step.optional && !step.done) {
      var skip = el('button', 'onb-btn ghost', '跳过这一步');
      skip.type = 'button';
      skip.addEventListener('click', function () { ack({ lastStep: nextId }).then(function () { go(nextId); }); });
      left.append(skip);
    }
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
      // 服务商与模型这一步：没把服务商和至少一个模型弄好，不给过（想跳过就用「跳过这一步」）
      if (step.id === 'provider' && !step.done) {
        next.disabled = true;
        next.title = '先把服务商和一个模型加上才能继续；不想配就点「跳过这一步」';
      }
      next.addEventListener('click', function () {
        var pre = (step.id === 'welcome') ? ack({ welcome: true }) : Promise.resolve();
        pre.then(function () { go(nextId); });
      });
      right.append(next);
    }
    foot.append(left, dots, right);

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
      { id: 'subscription', t: '用我已有的订阅（推荐）', h: '电脑上装过 copilot(vs code) / zcode / codex 并登录过，直接用它们的额度。' },
      { id: 'byok', t: '我自己填一个服务商', h: '有接口地址和 API Key 的话选这个，比如中转商；保存完再顺手加要用的模型。' }
    ].forEach(function (o) {
      var card = el('div', 'onb-opt' + (chosen === o.id ? ' on' : ''));
      card.append(el('div', 't', o.t), el('div', 'h', o.h));
      card.addEventListener('click', function () { ack({ provider: o.id }).then(function () { reload(); }); });
      opts.append(card);
    });
    ctx.body.append(opts);

    if (chosen === 'subscription') {
      ctx.body.append(el('div', 'onb-note', '已选订阅：服务商这一步就完成了，项目会直接用你已登录的那个。'));
      return;
    }
    if (chosen !== 'byok') return;

    // 第一步先填服务商；保存后这一块折叠，再出现「顺便添加一个模型」
    if (S.providers.length > 0) renderProviderSaved(ctx, S.providers[0]);
    else renderProviderForm(ctx);
  }

  function renderProviderForm(ctx) {
    var name = input('给它起个名字，比如 my-relay');
    var url = input('接口地址，比如 https://api.example.com/v1');
    var key = input('API Key（密钥，别外传）');
    key.autocomplete = 'off';
    ctx.body.append(field('服务商名称', name), field('接口地址', url), field('API Key', key));

    var save = el('button', 'onb-btn', '保存');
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
        ctx.msg.textContent = r.ok ? '✓ 服务商已保存' : ('服务商已保存，但没测通：' + (r.message || '未知原因'));
        save.disabled = false;
        return reload();
      }).catch(function (e) {
        ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '保存失败：' + e.message;
        save.disabled = false;
      });
    });
    ctx.body.append(save);
  }

  function renderProviderSaved(ctx, providerName) {
    var head = el('div', 'onb-saved');
    head.append(el('span', 'onb-saved-name', '✓ ' + providerName), el('span', 'onb-saved-hint', '服务商已保存'));
    var edit = el('button', 'onb-btn ghost', '要改去设置页');
    edit.type = 'button';
    edit.addEventListener('click', function () {
      ctx.msg.className = 'onb-msg';
      ctx.msg.textContent = '改服务商请到「设置 → 服务商」，这里只管加模型。';
    });
    head.append(edit);
    ctx.body.append(head);
    ctx.body.append(el('div', 'onb-note', '顺便添加一个模型 —— 加几个都行，至少加一个才能继续：'));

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
      var picker = modelPicker('输入几个字母筛，或直接敲全名');
      var disp = input('显示名称（可留空）');
      var save = el('button', 'onb-btn', '保存这个模型');
      save.type = 'button';
      var hint = el('div', 'onb-note', '正在向该服务商要模型清单…');
      form.append(field('模型 ID', picker.input), hint, field('显示名称', disp), save);
      list.insertBefore(form, addBox);
      picker.input.focus();

      // 顺带验证服务商连不连得上：拉到清单就填进可搜索下拉
      api('/api/provider-models?provider=' + encodeURIComponent(providerName), { cache: 'no-store' })
        .then(function (d) {
          if (d.ok && d.models && d.models.length > 0) {
            picker.fill(d.models);
            hint.className = 'onb-note ok';
            hint.textContent = '✓ 服务商连得上，已拉到 ' + d.models.length + ' 个模型（输入几个字母就能筛）';
          } else {
            hint.className = 'onb-msg bad';
            hint.textContent = '没拉到模型清单（' + (d.message || '原因未知') + '）—— 直接手输模型 ID 也行';
          }
        })
        .catch(function () {
          hint.className = 'onb-msg bad';
          hint.textContent = '没拉到模型清单 —— 直接手输模型 ID 也行';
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
    ctx.body.append(el('div', 'onb-note', '点下面的按钮选一个文件夹；选好后，以后想再加项目，还是从这里点。'));
    var pathInput = input('点右边按钮选一个文件夹');
    pathInput.value = DRAFT.repoPath;
    var pickBtn = el('button', 'onb-btn', '选择文件夹');
    pickBtn.type = 'button';
    var rowEl = el('div', 'onb-row');
    rowEl.append(pathInput, pickBtn);
    var pf = el('div', 'onb-field');
    pf.append(el('label', null, '仓库文件夹'), rowEl);
    ctx.body.append(pf);
    var idInput = input('英文 / 数字 / . _ -');
    idInput.value = DRAFT.id;
    var nameInput = input('项目名称');
    nameInput.value = DRAFT.name;
    ctx.body.append(field('项目 id（决定目录名，创建后不可改）', idInput), field('项目名称', nameInput));
    var info = el('div');
    ctx.body.append(info);

    function fillFromPath(p) {
      DRAFT.repoPath = p;
      pathInput.value = p;
      var base = basename(p);
      if (!DRAFT.id) { DRAFT.id = slug(base); idInput.value = DRAFT.id; }
      if (!DRAFT.name) { DRAFT.name = base; nameInput.value = DRAFT.name; }
      if (S.selfPath && p.replace(/[\\\\/]+$/, '') === S.selfPath.replace(/[\\\\/]+$/, '')) {
        info.replaceChildren(el('div', 'onb-warn', '⚠ 这是 SuperAgent 这套工具自己的文件夹，不是你要开发的项目。请另选一个。'));
      }
      inspect(p);
    }
    function inspect(p) {
      api('/api/repo-info?path=' + encodeURIComponent(p), { cache: 'no-store' }).then(function (d) {
        var repo = d.repo || {};
        if (!repo.exists) { info.replaceChildren(el('div', 'onb-warn', '这个文件夹不存在。')); return; }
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
          info.replaceChildren(el('div', 'onb-warn', '这个文件夹在别的仓库里面。请选那个仓库的根目录' + (repo.outerRoot ? '：' + repo.outerRoot : '。')));
          return;
        }
        if (!repo.hasCommit) {
          info.replaceChildren(el('div', 'onb-warn', '这个仓库还没有任何提交，无法作为基线。请先在里面提交一次。'));
          return;
        }
        DRAFT.baseBranch = repo.defaultBranch || DRAFT.baseBranch || '';
        info.replaceChildren(el('div', 'onb-note ok', '✓ 可用仓库。基线分支：' + DRAFT.baseBranch));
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
    ctx.body.append(el('div', 'onb-note', '目前支持的工具：codex、copilot(vs code)、zcode。四个角色统一用同一个工具，先选一个（选好我会先确认它装没装）：'));

    // 没亲手选过就不算「选好了」：先只让用户挑工具，选完确认存在才展开下面的设置
    var picked = DRAFT.harnessPicked ? DRAFT.harness : '';
    var opts = el('div', 'onb-opts');
    opts.id = 'onb-harness-opts';
    var zone = el('div');
    ['copilot', 'zcode', 'codex'].forEach(function (h) {
      var card = el('div', 'onb-opt' + (picked === h ? ' on' : ''));
      // 工具卡上只留名字：上面那句已经交代过「四个角色统一」，卡片里再逐张重复反而糊
      card.append(el('div', 't', h === 'copilot' ? 'copilot(vs code)' : h));
      card.addEventListener('click', function () {
        DRAFT.harness = h;
        DRAFT.harnessPicked = true;
        Array.prototype.forEach.call(opts.children, function (node) { node.classList.remove('on'); });
        card.classList.add('on');
        check(h);
      });
      opts.append(card);
    });
    ctx.body.append(opts, zone);

    if (picked) check(picked);
    else zone.append(el('div', 'onb-note', '选好上面那个，我再把四个角色的设置展开。'));

    function check(harness) {
      zone.replaceChildren(el('div', 'onb-note', '正在确认这个工具装没装…'));
      api('/api/harness-models?harness=' + encodeURIComponent(harness), { cache: 'no-store' })
        .then(function (d) {
          var ids = ((d && d.models) || []).map(function (x) { return x.id || x.name; }).filter(Boolean);
          detail(harness, ids, '');
        })
        .catch(function (err) {
          if (err.kind === 'not-installed') {
            // 确实没装：停在这一步，等他装好再选
            zone.replaceChildren(el('div', 'onb-warn', '没检测到 ' + harness + '：请先把它装好并登录，再回来重新选一次。'));
            DRAFT.harness = '';
            DRAFT.harnessPicked = false;
            return;
          }
          // 装是装了，只是没登录 / 读不到订阅模型 —— 也算「确实有这个工具」
          detail(harness, [], '没读到订阅模型（可能还没登录）；下面照样可以选模型。');
        });
    }

    function detail(harness, subModels, note) {
      zone.replaceChildren();
      if (note) zone.append(el('div', 'onb-note', note));
      var useByok = S.ack.provider === 'byok' && S.models.length > 0;
      var providerLabel = useByok ? (S.providers[0] || '自定义服务商') : '软件订阅';
      var list = useByok ? S.models.slice() : subModels.slice();
      if (list.indexOf('auto') < 0) list.unshift('auto');
      var selects = {};
      S.agents.forEach(function (a) {
        var card = el('div', 'onb-agent');
        var head = el('div', 'onb-agent-head');
        head.append(el('span', 'onb-agent-name', a.name), el('span', 'onb-agent-alias', a.alias));
        card.append(head, el('div', 'onb-agent-expl', a.explain));
        var ctl = el('div', 'onb-agents-ctl');
        var p = el('input', 'onb-in');
        p.value = providerLabel;
        p.disabled = true;
        var m = el('select', 'onb-in');
        list.forEach(function (id) { m.append(opt(id)); });
        var r = el('select', 'onb-in');
        S.reasoning.forEach(function (lv) { r.append(opt(lv.value, lv.label + ' · ' + lv.hint)); });
        r.value = a.recommendedReasoning;
        [['服务商', p], ['模型', m], ['思考强度', r]].forEach(function (pair) {
          var box = el('div');
          box.append(el('label', null, pair[0]), pair[1]);
          ctl.append(box);
        });
        card.append(ctl);
        zone.append(card);
        selects[a.name] = { model: m, reasoning: r };
      });
      var bar = el('div', 'onb-row');
      var rec = el('button', 'onb-btn', '用推荐配置');
      rec.type = 'button';
      rec.addEventListener('click', function () {
        S.agents.forEach(function (a) { selects[a.name].reasoning.value = a.recommendedReasoning; });
        ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 已套用推荐配置';
      });
      var save = el('button', 'onb-btn', '保存这组配置');
      save.type = 'button';
      save.addEventListener('click', function () {
        DRAFT.harness = harness;
        S.agents.forEach(function (a) {
          DRAFT.models[a.name] = {
            harness: harness,
            provider: providerLabel,
            model: selects[a.name].model.value || 'auto',
            reasoning: selects[a.name].reasoning.value
          };
        });
        ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 已记住（创建项目时写入）';
      });
      bar.append(rec, save);
      zone.append(bar);
    }
  }

  function renderFeishu(ctx) {
    ctx.body.append(el('div', 'onb-note', '这一步在飞书自己的后台做。按下面图解一步步来，做完把 App ID 和 App Secret 填进来。'));
    ctx.body.append(shotGrid(S.screenshots.slice(0, 6)));
    var list = el('div', 'onb-list');
    list.append(el('div', 'k', '需要开通的权限（在「权限管理」一次全部勾上）：'));
    S.permissions.scopes.forEach(function (p) { list.append(el('div', 'k', '· ' + p.key + ' —— ' + p.description + (p.required ? '' : '（可选）'))); });
    list.append(el('div', 'k', '需要订阅的事件（在「事件与回调」）：'));
    S.permissions.events.forEach(function (p) { list.append(el('div', 'k', '· ' + p.key + ' —— ' + p.description)); });
    S.permissions.callbacks.forEach(function (p) { list.append(el('div', 'k', '· ' + p.key + ' —— ' + p.description)); });
    ctx.body.append(list);
    var appId = input('cli_ 开头的 App ID');
    var appSecret = input('App Secret');
    appSecret.autocomplete = 'off';
    ctx.body.append(field('App ID', appId), field('App Secret', appSecret));
    var save = el('button', 'onb-btn pill', '创建项目');
    save.type = 'button';
    save.addEventListener('click', function () {
      if (!DRAFT.repoPath || !DRAFT.baseBranch) { ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = '还没选好仓库，先回到「选一个仓库」。'; return; }
      if (!appId.value.trim() || !appSecret.value.trim()) { ctx.msg.className = 'onb-msg bad'; ctx.msg.textContent = 'App ID 与 App Secret 都要填；想稍后再配就点「跳过这一步」。'; return; }
      save.disabled = true;
      ctx.msg.className = 'onb-msg'; ctx.msg.textContent = '创建中…';
      api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          id: DRAFT.id, name: DRAFT.name || DRAFT.id, repoPath: DRAFT.repoPath, baseBranch: DRAFT.baseBranch,
          appId: appId.value.trim(), appSecret: appSecret.value.trim(), harness: DRAFT.harness, models: DRAFT.models
        })
      }).then(function () {
        ctx.msg.className = 'onb-msg ok'; ctx.msg.textContent = '✓ 项目已创建';
        save.disabled = false;
        return reload().then(function () { go('group'); });
      }).catch(function (e) {
        ctx.msg.className = 'onb-msg bad';
        ctx.msg.textContent = '创建失败：' + e.message + (e.fix ? '（可试：' + e.fix.join(' / ') + '）' : '');
        save.disabled = false;
      });
    });
    ctx.body.append(save);
  }

  function renderGroup(ctx) {
    ctx.body.append(el('p', null, '所有项目的机器人都待在你一个飞书群里：@ 哪个机器人就是跟哪个项目说话。'));
    var ul = el('ul');
    ['在飞书里新建一个群。', '把刚才那个机器人拉进这个群。'].forEach(function (t) { ul.append(el('li', null, t)); });
    ctx.body.append(ul);
    ctx.body.append(shotGrid(S.screenshots.slice(6)));
    if (S.project && S.project.larkChatId) ctx.body.append(el('div', 'onb-note ok', '✓ 已绑定群：' + S.project.larkChatId));
    else ctx.body.append(el('div', 'onb-note', '还没绑定群。先去最后一步重启，再把机器人拉进群。'));
    var check = el('button', 'onb-btn', '我拉好了，检测一下');
    check.type = 'button';
    check.addEventListener('click', function () { reload(); });
    ctx.body.append(check);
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

  function shotGrid(list) {
    var grid = el('div', 'onb-shots');
    list.forEach(function (shot) {
      var box = el('div', 'onb-shot');
      box.append(el('div', 'cap', '📷 这里需要一张截图：' + shot.caption));
      var img = el('img');
      img.src = '/onboard/asset/' + shot.file;
      img.alt = shot.caption;
      img.addEventListener('error', function () { img.replaceWith(el('div', 'miss', '（还没放这张图；文件名：' + shot.file + '）')); });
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
   */
  function open(data, step) {
    layer.hidden = false;
    S = data;
    if (step && STEPS.indexOf(step) >= 0) CUR = step;
    else if (!CUR) CUR = data.next || STEPS[STEPS.length - 1];
    render();
  }

  function start(step) {
    return api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
      open(data, step);
      return ack({ guideOpen: true });
    }).catch(function (e) {
      layer.hidden = false;
      document.getElementById('onb-body').replaceChildren(el('div', 'onb-warn', '加载状态失败：' + e.message));
    });
  }

  function stop() {
    layer.hidden = true;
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

  // 回到面板：新手任务没做完、且用户没主动「收起」，就接着当前步骤继续
  // （不只看 guideOpen：用户点完设置就跳走时，那次标记可能还没写完）
  api('/api/onboard/state', { cache: 'no-store' }).then(function (data) {
    S = data;
    var dismissed = data.ack.guideOpen === false;
    var unfinished = data.next !== null;
    if (/[?&]guide=1/.test(location.search) || (!dismissed && unfinished)) {
      open(data, null);
      void ack({ guideOpen: true });
    }
  }).catch(function () { /* 拿不到状态就先不弹 */ });
})();
`
