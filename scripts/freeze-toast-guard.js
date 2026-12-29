/**
 * 官方更新弹窗封禁守卫（fail-closed）。
 *
 * 由 daemon.js 拼入 inject.js 的 build() 闭包执行，用于封禁官方 5.13.2 渲染进程的
 * 更新提示 UI，覆盖两类实测组件：
 * - `.update-toast` 系列（底部更新提示，含「开始更新」/quit-and-install 按钮）；
 * - `.sidebar-update-card`（左下角头像上方「新版本已就绪 V5.14.1」侧边栏更新卡片，
 *   含「查看详情」「开始更新」按钮）与 `.sidebar-update-entry`（侧边栏更新入口/红点）。
 *
 * 双模约定：
 * - 浏览器拼入模式：全部符号以 var/function 直接声明在 build() 作用域，无 IIFE 包装，
 *   因此 inject.js 在 build() 顶部即可直接调用 createUpdateToastGuard；
 * - Node 单测模式：末尾通过 module.exports 导出，可用轻量 mock DOM 独立验证。
 *
 * 设计要点：
 * - 注入即生效（默认开启），只有 /api/freeze-status 明确返回 enabled===false 才解除；
 * - CSS 隐藏 + 捕获阶段事件阻断 + MutationObserver 移除三层防御；
 * - CSS 规则作用域限定 html[data-wbs-update-toast-guard="on"]，并用 !important 压过
 *   官方 `.user-menu-floating-stack>.sidebar-update-card{pointer-events:auto}`；
 * - 不误伤 `.daily-checkin`、`.wb-enterprise-carousel`、`.entitlement-upgrade-card*`、
 *   `.account-upgrade-*` 与 WorkDaddy 面板 `#wbs-update-card`；
 * - setActive(false) 立即释放 style / 监听器 / observer，setActive(true) 重新挂载；
 * - destroy() 幂等清理，确保卸载无残留。
 */

var TOAST_GUARD_STYLE_ID = 'wbs-update-toast-guard-style';
var TOAST_GUARD_ATTR = 'data-wbs-update-toast-guard';
var TOAST_BLOCKED_ATTR = 'data-wbs-update-toast-blocked';
var UPDATE_TOAST_SELECTOR = '.update-toast, [class*="update-toast"]';
var SIDEBAR_UPDATE_CARD_SELECTOR = '.sidebar-update-card, .sidebar-update-card--stacked, .sidebar-update-card--closing, .sidebar-update-card--collapse, [class*="sidebar-update-card"]';
var SIDEBAR_UPDATE_ENTRY_SELECTOR = '.sidebar-update-entry, .sidebar-update-entry__badge, [class*="sidebar-update-entry"]';
var SIDEBAR_UPDATE_SELECTOR = SIDEBAR_UPDATE_CARD_SELECTOR + ', ' + SIDEBAR_UPDATE_ENTRY_SELECTOR;
var UPDATE_GUARD_SELECTOR = UPDATE_TOAST_SELECTOR + ', ' + SIDEBAR_UPDATE_SELECTOR;
var UPDATE_TOAST_BUTTON_SELECTOR = '.update-toast-btn-solid, .update-toast-btn-outline, .update-toast-btn-text, .sidebar-update-card__restart, .sidebar-update-card__close, .sidebar-update-entry__badge';
var UPDATE_BADGE_SELECTOR = '.user-menu-floating-stack--has-update [class*="update-badge"], .user-menu-floating-stack--has-update [class*="update-dot"]';
var TOAST_GUARD_EVENTS = ['click', 'pointerdown', 'keydown'];

var TOAST_GUARD_CSS = [
  'html[' + TOAST_GUARD_ATTR + '="on"] .update-toast,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .update-toast--visible,',
  'html[' + TOAST_GUARD_ATTR + '="on"] [class*="update-toast"],',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-card,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-card--stacked,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-card--closing,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-card--collapse,',
  'html[' + TOAST_GUARD_ATTR + '="on"] [class*="sidebar-update-card"],',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-entry,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .sidebar-update-entry__badge,',
  'html[' + TOAST_GUARD_ATTR + '="on"] [class*="sidebar-update-entry"]{',
  'display:none !important;visibility:hidden !important;pointer-events:none !important}',
  'html[' + TOAST_GUARD_ATTR + '="on"] .user-menu-floating-stack--has-update::after,',
  'html[' + TOAST_GUARD_ATTR + '="on"] .user-menu-floating-stack--has-update::before,',
  'html[' + TOAST_GUARD_ATTR + '="on"] ' + UPDATE_BADGE_SELECTOR.split(', ').join(',' + '\nhtml[' + TOAST_GUARD_ATTR + '="on"] ') + '{',
  'display:none !important;visibility:hidden !important;pointer-events:none !important}',
].join('\n');

function toastGuardElementMatches(el, selector) {
  if (!el || typeof selector !== 'string') return false;
  try {
    if (typeof el.matches === 'function') return el.matches(selector);
    if (typeof el.msMatchesSelector === 'function') return el.msMatchesSelector(selector);
  } catch (_) {}
  var className = typeof el.className === 'string' ? el.className : '';
  var parts = selector.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  for (var i = 0; i < parts.length; i += 1) {
    var token = parts[i].replace(/^\./, '');
    if (token.indexOf('[class*="') === 0 && token.indexOf('"]') > 0) {
      var needle = token.slice(9, token.indexOf('"]'));
      if (className.indexOf(needle) >= 0) return true;
    } else if (className.split(/\s+/).indexOf(token) >= 0) {
      return true;
    }
  }
  return false;
}

function toastGuardClosestMatching(el, selector) {
  var node = el;
  while (node && node.nodeType === 1) {
    if (toastGuardElementMatches(node, selector)) return node;
    if (typeof node.closest === 'function') {
      try { return node.closest(selector); } catch (_) {}
    }
    node = node.parentElement || node.parentNode;
  }
  return null;
}

/** 判断事件目标是否位于官方更新 toast / 侧边栏更新卡片内（或其按钮本身）。 */
function isUpdateToastTarget(target) {
  if (!target) return false;
  var parts = [UPDATE_GUARD_SELECTOR, UPDATE_TOAST_BUTTON_SELECTOR].join(', ');
  return !!toastGuardClosestMatching(target, parts);
}

/** 纯函数：版本保护启用且目标属于官方更新 UI 时必须阻断事件。 */
function shouldBlockUpdateToastEvent(event, active) {
  if (active !== true) return false;
  return isUpdateToastTarget(event && event.target);
}

/**
 * 安装封禁守卫。
 * @param {Object} options
 * @param {Document} [options.document] DOM 文档（默认全局 document）
 * @param {Function} [options.MutationObserver] 可注入的观察者构造器（便于单测）
 * @param {boolean} [options.active] 初始启用状态，默认 true（fail-closed）
 * @returns {{setActive: Function, destroy: Function, isActive: Function, purge: Function, styleId: string}}
 */
function createUpdateToastGuard(options) {
  var opts = options || {};
  var doc = opts.document || (typeof document !== 'undefined' ? document : null);
  var activeState = opts.active !== false; // fail-closed：注入即开启
  var destroyed = false;
  var installed = false;
  var style = null;
  var observer = null;
  var html = doc && doc.documentElement;

  function isActive() {
    return !destroyed && activeState;
  }

  function setHtmlAttr(value) {
    if (!html || typeof html.setAttribute !== 'function') return;
    if (value === null) {
      if (typeof html.removeAttribute === 'function') html.removeAttribute(TOAST_GUARD_ATTR);
    } else {
      html.setAttribute(TOAST_GUARD_ATTR, value);
    }
  }

  /** 立即移除已存在或刚插入的官方更新 UI（不删除任何官方安装文件，不动父容器与签到/企业轮播）。 */
  function purge() {
    if (!isActive() || !doc || typeof doc.querySelectorAll !== 'function') return 0;
    var nodes;
    try { nodes = doc.querySelectorAll(UPDATE_GUARD_SELECTOR); } catch (_) { return 0; }
    var removed = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node || node.getAttribute && node.getAttribute(TOAST_BLOCKED_ATTR) === '1') continue;
      try {
        if (node.setAttribute) node.setAttribute(TOAST_BLOCKED_ATTR, '1');
        if (node.parentNode) node.parentNode.removeChild(node);
        removed += 1;
      } catch (_) {}
    }
    return removed;
  }

  function onCapture(event) {
    if (!isActive()) return;
    if (!isUpdateToastTarget(event && event.target)) return;
    try { if (typeof event.preventDefault === 'function') event.preventDefault(); } catch (_) {}
    try { if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation(); } catch (_) {}
    try { if (typeof event.stopPropagation === 'function') event.stopPropagation(); } catch (_) {}
  }

  /** 挂载 style、捕获监听器与 MutationObserver（幂等，重复调用不累积）。 */
  function install() {
    if (installed || destroyed || !doc) return;
    installed = true;
    try {
      style = doc.createElement('style');
      style.id = TOAST_GUARD_STYLE_ID;
      style.textContent = TOAST_GUARD_CSS;
      var head = doc.head || doc.documentElement;
      if (head && typeof head.appendChild === 'function') head.appendChild(style);
    } catch (_) {
      style = null;
    }
    setHtmlAttr('on');
    for (var e = 0; e < TOAST_GUARD_EVENTS.length; e += 1) {
      try { doc.addEventListener(TOAST_GUARD_EVENTS[e], onCapture, true); } catch (_) {}
    }
    var Observer = opts.MutationObserver ||
      (doc.defaultView && doc.defaultView.MutationObserver) ||
      (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    var body = doc.body;
    if (Observer && body) {
      try {
        observer = new Observer(function () { purge(); });
        if (typeof observer.observe === 'function') {
          observer.observe(body, { childList: true, subtree: true });
        }
      } catch (_) {
        observer = null;
      }
    }
    purge();
  }

  /** 释放全部守卫资源（style / 监听器 / observer / html 属性），幂等。 */
  function teardown() {
    if (!installed) return;
    installed = false;
    setHtmlAttr(null);
    if (observer && typeof observer.disconnect === 'function') {
      try { observer.disconnect(); } catch (_) {}
    }
    observer = null;
    if (doc) {
      for (var i = 0; i < TOAST_GUARD_EVENTS.length; i += 1) {
        try { doc.removeEventListener(TOAST_GUARD_EVENTS[i], onCapture, true); } catch (_) {}
      }
    }
    if (style && style.parentNode) {
      try { style.parentNode.removeChild(style); } catch (_) {}
    }
    style = null;
  }

  function setActive(enabled) {
    if (destroyed) return;
    activeState = !!enabled;
    if (activeState) install();
    else teardown();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    activeState = false;
    teardown();
  }

  if (activeState) install();

  return {
    setActive: setActive,
    destroy: destroy,
    isActive: isActive,
    purge: purge,
    styleId: TOAST_GUARD_STYLE_ID,
  };
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    TOAST_GUARD_STYLE_ID: TOAST_GUARD_STYLE_ID,
    TOAST_GUARD_ATTR: TOAST_GUARD_ATTR,
    TOAST_GUARD_CSS: TOAST_GUARD_CSS,
    UPDATE_TOAST_SELECTOR: UPDATE_TOAST_SELECTOR,
    SIDEBAR_UPDATE_CARD_SELECTOR: SIDEBAR_UPDATE_CARD_SELECTOR,
    SIDEBAR_UPDATE_ENTRY_SELECTOR: SIDEBAR_UPDATE_ENTRY_SELECTOR,
    SIDEBAR_UPDATE_SELECTOR: SIDEBAR_UPDATE_SELECTOR,
    UPDATE_GUARD_SELECTOR: UPDATE_GUARD_SELECTOR,
    UPDATE_TOAST_BUTTON_SELECTOR: UPDATE_TOAST_BUTTON_SELECTOR,
    UPDATE_BADGE_SELECTOR: UPDATE_BADGE_SELECTOR,
    isUpdateToastTarget: isUpdateToastTarget,
    shouldBlockUpdateToastEvent: shouldBlockUpdateToastEvent,
    createUpdateToastGuard: createUpdateToastGuard,
  };
}
