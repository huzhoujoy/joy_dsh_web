/**
 * Browser half of dsh-human-status: 头像旁人类状态胶囊（正常 / YOLO / 疯狂）三态循环切换。
 *
 * 零构建 classic script（window.__ModuleLoader__.load，同 dsh-mini-board /
 * homeworkv2web 形态）。红线：
 *  - 严禁删除/搬移 React 原生节点：只在锚点之后幂等插入自己的兄弟节点，
 *    状态更新只改自己节点的 textContent / data-mode / title；
 *  - 锚点优先级：
 *    1) .bt-you-wrap（ds-bot YouAvatar 席位，client.js:82571；其外层是
 *       button.bt-settings-trigger，故取 closest('button') 为宿主，避免嵌套按钮）；
 *    2) 降级：侧栏容器 .bt-side 内 .bt-round 的父容器（优先 .bt-rail-top /
 *       .bt-side-top 顶容器，与 dsh-mini-board findSlot 同款链）；
 *    3) 都找不到 → 静默跳过，等 MutationObserver 重试；
 *  - 幂等标记 data-dsh-hs-entry="1"；window 级单例守卫防重复初始化；
 *  - 切换走同源 POST /plugins/dsh-human-status/api/status（带 DSH 登录态），
 *    请求中 disabled 防连点；**必须等服务端确认（2xx + 合法 mode 回包）后
 *    才更新显示**，请求失败保留上次确认态并临时红圈提示，无二次弹窗；
 *    2xx 但回包 JSON 无效/缺合法 mode 同等按失败处理；晚到的旧 GET 以
 *    writeSeq 序号守卫丢弃，绝不覆盖已确认的新写入；
 *  - 全程 try/catch，绝不向宿主抛错。
 * @module ui/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-human-status',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var API = '/plugins/dsh-human-status/api/status';
    var MARK = 'data-dsh-hs-entry';
    var STYLE_ID = 'dsh-hs-style';
    // 三态循环顺序：正常 → YOLO → 疯狂 → 正常（crazy 继承 yolo 全部托管授权）。
    var MODE_ORDER = ['normal', 'yolo', 'crazy'];
    var MODE_LABEL = { normal: '正常', yolo: 'YOLO', crazy: '疯狂' };

    // window 级单例：DSH web 为 SPA，模块可能随路由重入；已初始化则直接复用。
    if (window.__dshHumanStatus) return exports;

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return;
      var css = [
        '.dsh-hs-pill{display:inline-flex;align-items:center;justify-content:center;gap:4px;',
        'min-width:44px;height:22px;padding:0 10px;border:0;border-radius:999px;cursor:pointer;',
        'font:inherit;font-size:11px;font-weight:600;line-height:1;letter-spacing:.02em;',
        'transition:background-color .12s ease,color .12s ease,box-shadow .12s ease;user-select:none}',
        '.dsh-hs-pill[data-mode="normal"]{background:color-mix(in srgb,var(--bt-ink,#7a828c) 14%,transparent);',
        'color:var(--bt-ink-2,#5c646d);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--bt-line,#d0d4d9) 60%,transparent)}',
        '.dsh-hs-pill[data-mode="yolo"]{background:#f59e0b;color:#231a05;',
        'box-shadow:0 0 0 1px rgba(245,158,11,.55),0 0 10px rgba(245,158,11,.35)}',
        '.dsh-hs-pill[data-mode="crazy"]{background:#ef4444;color:#fff;',
        'box-shadow:0 0 0 1px rgba(239,68,68,.6),0 0 12px rgba(239,68,68,.5)}',
        '.dsh-hs-pill:hover:not(:disabled){filter:brightness(1.06)}',
        '.dsh-hs-pill:disabled{opacity:.55;cursor:default}',
        '.dsh-hs-pill.dsh-hs-err{box-shadow:0 0 0 2px #ef4444}',
        '@media (prefers-reduced-motion: reduce){.dsh-hs-pill{transition:none}}'
      ].join('');
      var style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css;
      document.head.appendChild(style);
    }

    /** 找插入槽位：返回 { parent, before }；只插入兄弟节点，绝不改动既有节点。 */
    function findSlot() {
      // 1) YouAvatar 席位：.bt-you-wrap 外层通常是 button.bt-settings-trigger，
      //    取 closest('button') 为宿主，避免把胶囊插进按钮内部形成嵌套交互元素。
      var you = document.querySelector('.bt-you-wrap');
      if (you && you.isConnected) {
        var host = (typeof you.closest === 'function' && you.closest('button')) || you;
        if (host.parentElement) return { parent: host.parentElement, before: host.nextSibling };
      }
      // 2) 安全降级：收紧限定在侧栏容器 .bt-side 内（窄栏 rail 模式为 .bt-side.bt-rail），
      //    优先与「看盘/更新」相同的顶容器；找不到返回 null 等下一次 observer 重试。
      var rail = document.querySelector('.bt-side');
      var round = rail && (rail.querySelector('.bt-rail-top .bt-round') ||
        rail.querySelector('.bt-side-top .bt-round') || rail.querySelector('.bt-round'));
      if (round && round.isConnected && round.parentElement) return { parent: round.parentElement, before: null };
      return null;
    }

    function modeTitle(mode) {
      if (mode === 'yolo') return '（YOLO：Bot 离线托管自主决策，点击切换为「疯狂」）';
      if (mode === 'crazy') return '（疯狂：继承 YOLO 托管，看板任务自动补位，点击恢复「正常」）';
      return '（点击切换为 YOLO 托管）';
    }

    function paint(btn, mode) {
      var label = MODE_LABEL[mode] || MODE_LABEL.normal;
      btn.setAttribute('data-mode', mode);
      btn.textContent = label;
      btn.setAttribute('aria-label', '人类状态：' + label + '（点击切换）');
      btn.setAttribute('title', '人类状态：' + label + modeTitle(mode));
    }

    var state = { mode: 'normal', busy: false, errTimer: 0, writeSeq: 0 };

    function setMode(mode) {
      var btn = document.querySelector('[' + MARK + '="1"]');
      if (!btn || !btn.isConnected) return;
      if (MODE_ORDER.indexOf(mode) === -1) return; // 防御：只接受三态枚举值
      if (state.busy) return;
      state.busy = true;
      btn.disabled = true;
      fetch(API, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: mode })
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json().catch(function () { return null; });
      }).then(function (data) {
        // 服务端确认后才更新显示：2xx 且回包 JSON 含合法 mode 才算确认；
        // JSON 无效/缺合法 mode 一律 throw 进下方失败分支（保留上次确认态
        // + 红圈），绝不把请求值当确认渲染。回包 mode 为权威（他处切换竞态）。
        if (!data || MODE_ORDER.indexOf(data.mode) === -1) {
          throw new Error('invalid server response');
        }
        state.mode = data.mode;
        state.writeSeq += 1; // 记录一次成功写入：晚到的旧 GET 据此自弃
        var b = document.querySelector('[' + MARK + '="1"]');
        if (b && b.isConnected) paint(b, state.mode);
      }).catch(function () {
        // 失败保留上次确认态（state.mode 不变、显示不回跳）：红圈 2.5s 后恢复，
        // 不弹二次弹窗。
        var b = document.querySelector('[' + MARK + '="1"]');
        if (b && b.isConnected) {
          b.classList.add('dsh-hs-err');
          b.setAttribute('title', '状态切换失败：请确认已登录 DSH web 后重试');
          if (state.errTimer) clearTimeout(state.errTimer);
          state.errTimer = setTimeout(function () {
            var b2 = document.querySelector('[' + MARK + '="1"]');
            if (b2 && b2.isConnected) {
              b2.classList.remove('dsh-hs-err');
              paint(b2, state.mode);
            }
          }, 2500);
        }
      }).finally(function () {
        state.busy = false;
        var b = document.querySelector('[' + MARK + '="1"]');
        if (b && b.isConnected) b.disabled = false;
      });
    }

    function refreshFromServer() {
      // 发起时快照写序号：响应在途期间若有写入成功确认，本次 GET 即过期，
      // 回包只作废弃处理，绝不覆盖已确认的新状态。
      var seq = state.writeSeq;
      fetch(API, { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }).then(function (data) {
        if (seq !== state.writeSeq) return; // 过期读取，丢弃
        if (data && MODE_ORDER.indexOf(data.mode) !== -1) {
          state.mode = data.mode;
          var b = document.querySelector('[' + MARK + '="1"]');
          if (b && b.isConnected) paint(b, state.mode);
        }
      }).catch(function () { /* 服务未就绪：保持默认「正常」显示，点击时再报错 */ });
    }

    function ensurePill() {
      var existing = document.querySelector('[' + MARK + '="1"]');
      if (existing && existing.isConnected) return; // 幂等：已注入且在 DOM 中
      var slot = findSlot();
      if (!slot) return; // 锚点未就绪：等下一次 MutationObserver 重试
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dsh-hs-pill';
      btn.setAttribute(MARK, '1');
      paint(btn, state.mode);
      btn.addEventListener('click', function () {
        // 三态循环：正常 → YOLO → 疯狂 → 正常；非法/未知态防御性归位到 normal。
        var idx = MODE_ORDER.indexOf(state.mode);
        setMode(MODE_ORDER[(idx + 1) % MODE_ORDER.length] || 'normal');
      });
      slot.parent.insertBefore(btn, slot.before);
    }

    function init() {
      ensureStyle();
      ensurePill();
      refreshFromServer();
      // MutationObserver 防 React 重渲染丢失节点：childList+subtree，
      // 200ms 合并节流；ensurePill 幂等，已存在则零操作。
      var pending = false;
      var observer = new MutationObserver(function () {
        if (pending) return;
        pending = true;
        setTimeout(function () {
          pending = false;
          try { ensurePill(); } catch (e) { /* 绝不向宿主抛错 */ }
        }, 200);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      // 兜底轮询（某些极端重渲染路径 observer 可能漏捕）：30s 一次幂等检查。
      var interval = setInterval(function () {
        try { ensurePill(); } catch (e) { /* noop */ }
      }, 30000);
      window.__dshHumanStatus = { observer: observer, interval: interval, state: state };
    }

    try {
      if (document.body) init();
      else document.addEventListener('DOMContentLoaded', function () { try { init(); } catch (e) { /* noop */ } }, { once: true });
    } catch (e) { /* 绝不向宿主抛错 */ }

    exports.init = init;
    return exports;
  },
});
