'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const {
  TOAST_GUARD_ATTR,
  TOAST_GUARD_CSS,
  TOAST_GUARD_STYLE_ID,
  UPDATE_GUARD_SELECTOR,
  isUpdateToastTarget,
  shouldBlockUpdateToastEvent,
  createUpdateToastGuard,
} = require('../freeze-toast-guard.js');

const ROOT = path.resolve(__dirname, '..', '..');
const INJECT = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');
const DAEMON = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');
const GUARD_CODE = fs.readFileSync(path.join(ROOT, 'scripts', 'freeze-toast-guard.js'), 'utf8');

// ---------- 轻量 DOM 抽象（仅用于单测，不引入第三方依赖） ----------

class FakeElement {
  constructor(tagName, className = '', parent = null, id = '') {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = 1;
    this.className = className;
    this.id = id;
    this.attributes = Object.create(null);
    this.children = [];
    this.parentNode = parent;
    this.parentElement = parent;
    this.textContent = '';
    if (parent) parent.children.push(this);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  matches(selector) {
    const parts = String(selector || '').split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => {
      if (part.startsWith('[class*="') && part.includes('"]')) {
        const needle = part.slice(9, part.indexOf('"]'));
        return this.className.indexOf(needle) >= 0;
      }
      if (part.startsWith('.')) {
        return this.className.split(/\s+/).includes(part.slice(1));
      }
      return false;
    });
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  appendChild(node) {
    node.parentNode = this;
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    node.parentNode = null;
    node.parentElement = null;
    return node;
  }
  walk(out = []) {
    out.push(this);
    for (const child of this.children) child.walk(out);
    return out;
  }
  ancestors() {
    const out = [];
    let node = this.parentElement;
    while (node && node.nodeType === 1) {
      out.push(node);
      node = node.parentElement;
    }
    return out;
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }
  observe() {}
  disconnect() { this.disconnected = true; }
  trigger() { if (!this.disconnected) this.callback([{ type: 'childList' }], this); }
}
FakeMutationObserver.instances = [];

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html');
    this.head = new FakeElement('head', '', this.documentElement);
    this.body = new FakeElement('body', '', this.documentElement);
    this.listeners = Object.create(null);
    this.defaultView = { MutationObserver: FakeMutationObserver };
  }
  createElement(tag) { return new FakeElement(tag); }
  addEventListener(type, fn, capture) {
    const key = `${type}:${!!capture}`;
    (this.listeners[key] || (this.listeners[key] = [])).push(fn);
  }
  removeEventListener(type, fn, capture) {
    const key = `${type}:${!!capture}`;
    const list = this.listeners[key] || [];
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type, event) {
    for (const fn of (this.listeners[`${type}:true`] || []).slice()) fn(event);
    for (const fn of (this.listeners[`${type}:false`] || []).slice()) fn(event);
  }
  querySelectorAll(selector) {
    const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
    return this.documentElement.walk().filter((el) => parts.some((p) => el.matches(p)));
  }
  captureListenerCount(type) {
    return (this.listeners[`${type}:true`] || []).length;
  }
  totalCaptureListeners() {
    return ['click', 'pointerdown', 'keydown'].reduce((n, t) => n + this.captureListenerCount(t), 0);
  }
}

function makeEvent(target) {
  return {
    target,
    defaultPrevented: false,
    stoppedImmediate: false,
    stoppedPropagation: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stoppedImmediate = true; },
    stopPropagation() { this.stoppedPropagation = true; },
  };
}

/** 构造 CDP 实测的真实侧边栏更新卡片及相邻的非更新 UI。 */
function makeRealSidebarDom(doc) {
  const wrapper = new FakeElement('div', 'user-menu-trigger-wrapper', doc.body);
  const stack = new FakeElement('div', 'user-menu-floating-stack user-menu-floating-stack--has-update', wrapper);
  const card = new FakeElement('div', 'sidebar-update-card', stack);
  const surface = new FakeElement('div', 'wb-card wb-card--raised wb-card--padding-none sidebar-update-card__surface', card);
  const title = new FakeElement('div', 'sidebar-update-card__title', surface);
  const titleText = new FakeElement('span', 'sidebar-update-card__title-text', title);
  titleText.textContent = '新版本已就绪 V5.14.1';
  titleText.setAttribute('title', '5.14.1.47406142');
  new FakeElement('button', 'sidebar-update-card__close', title);
  const actions = new FakeElement('div', 'sidebar-update-card__actions', surface);
  const detailsBtn = new FakeElement('button', 'wb-button wb-button--secondary wb-button--small', actions);
  detailsBtn.textContent = '查看详情';
  const restartBtn = new FakeElement('button', 'wb-button wb-button--primary wb-button--small sidebar-update-card__restart', actions);
  restartBtn.textContent = '开始更新';

  // 同一 floating stack 内的非更新组件，绝不能被误伤
  const checkin = new FakeElement('div', 'daily-checkin', stack);
  const checkinBtn = new FakeElement('button', 'daily-checkin__btn', checkin);
  const carousel = new FakeElement('div', 'wb-enterprise-carousel', stack);

  const entry = new FakeElement('div', 'sidebar-update-entry sidebar-update-entry__badge', wrapper);
  const wbsCard = new FakeElement('div', 'wbs-update-card', doc.body, 'wbs-update-card');
  const entitlement = new FakeElement('div', 'entitlement-upgrade-card', doc.body);
  const accountUpgrade = new FakeElement('div', 'account-upgrade-banner', doc.body);
  const toast = new FakeElement('div', 'update-toast update-toast--visible', doc.body);
  const toastBtn = new FakeElement('button', 'update-toast-btn-solid', toast);

  return {
    wrapper, stack, card, surface, title, titleText, actions, detailsBtn, restartBtn,
    checkin, checkinBtn, carousel, entry, wbsCard, entitlement, accountUpgrade, toast, toastBtn,
  };
}

// ---------- CSS 规则解析与匹配（验证隐藏范围与误伤边界） ----------

function parseHideRules(css) {
  const rules = [];
  const re = /([^{]+)\{([^}]*)\}/g;
  let match;
  while ((match = re.exec(css))) {
    const declarations = match[2];
    if (!/display:none\s*!important/.test(declarations) ||
        !/visibility:hidden\s*!important/.test(declarations) ||
        !/pointer-events:none\s*!important/.test(declarations)) continue;
    for (const selector of match[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      rules.push(selector);
    }
  }
  return rules;
}

function cssHidesElement(css, el) {
  const prefix = `html[${TOAST_GUARD_ATTR}="on"] `;
  return parseHideRules(css).some((selector) => {
    if (!selector.startsWith(prefix)) return false;
    let rest = selector.slice(prefix.length);
    if (rest.includes('::')) return false; // 伪元素不对应真实 DOM 节点
    const parts = rest.split(/\s+/);
    const last = parts[parts.length - 1];
    let hit = false;
    if (last.startsWith('[class*="')) {
      const needle = last.slice(9, last.indexOf('"]'));
      hit = el.className.indexOf(needle) >= 0;
    } else if (last.startsWith('.')) {
      hit = el.className.split(/\s+/).includes(last.slice(1));
    } else if (last.startsWith('#')) {
      hit = el.id === last.slice(1);
    }
    if (!hit) return false;
    if (parts.length > 1) {
      const ancestorCls = parts[0].replace(/^\./, '');
      return el.ancestors().some((a) => a.className.split(/\s+/).includes(ancestorCls));
    }
    return true;
  });
}

test('真实 .sidebar-update-card DOM：CSS 命中卡片与入口，且不误伤签到/企业轮播/面板/会员升级', () => {
  const doc = new FakeDocument();
  const dom = makeRealSidebarDom(doc);

  assert.match(TOAST_GUARD_CSS, /html\[data-wbs-update-toast-guard="on"\]/);
  assert.match(TOAST_GUARD_CSS, /display:none !important;visibility:hidden !important;pointer-events:none !important/);
  assert.match(TOAST_GUARD_CSS, /\.sidebar-update-card--stacked/);
  assert.match(TOAST_GUARD_CSS, /\.sidebar-update-card--closing/);
  assert.match(TOAST_GUARD_CSS, /\[class\*="sidebar-update-card"\]/);
  assert.match(TOAST_GUARD_CSS, /\[class\*="sidebar-update-entry"\]/);
  assert.match(TOAST_GUARD_CSS, /\.user-menu-floating-stack--has-update::after/);
  assert.match(TOAST_GUARD_CSS, /\.user-menu-floating-stack--has-update \[class\*="update-badge"\]/);

  // 官方 pointer-events:auto 规则必须被 !important 覆盖（CSS 声明层面已断言）
  // 「查看详情」按钮自身无专属类名，随祖先 .sidebar-update-card 一并 display:none
  for (const el of [dom.card, dom.surface, dom.titleText, dom.actions, dom.restartBtn, dom.entry, dom.toast, dom.toastBtn]) {
    assert.equal(cssHidesElement(TOAST_GUARD_CSS, el), true, `${el.className} 应被 CSS 隐藏`);
  }
  assert.equal(cssHidesElement(TOAST_GUARD_CSS, dom.detailsBtn), false, '按钮无更新类名，由祖先卡片隐藏');
  for (const el of [dom.stack, dom.checkin, dom.checkinBtn, dom.carousel, dom.wbsCard, dom.entitlement, dom.accountUpgrade]) {
    assert.equal(cssHidesElement(TOAST_GUARD_CSS, el), false, `${el.className || '#' + el.id} 不得被误伤`);
  }
});

test('真实 .sidebar-update-card：挂载即清除，MutationObserver 移除新增卡片与入口', () => {
  FakeMutationObserver.instances = [];
  const doc = new FakeDocument();
  const dom = makeRealSidebarDom(doc);
  const guard = createUpdateToastGuard({ document: doc });

  assert.equal(guard.isActive(), true);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), 'on');
  assert.ok(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID));
  assert.equal(doc.querySelectorAll('.sidebar-update-card').length, 0, '已存在侧边栏更新卡片应立即移除');
  assert.equal(doc.querySelectorAll('.sidebar-update-entry').length, 0, '已存在侧边栏更新入口应立即移除');
  assert.equal(doc.querySelectorAll('.update-toast').length, 0);
  assert.equal(doc.querySelectorAll('.daily-checkin').length, 1, '签到气泡必须保留');
  assert.equal(doc.querySelectorAll('.wb-enterprise-carousel').length, 1, '企业轮播必须保留');
  assert.equal(doc.querySelectorAll('.user-menu-floating-stack--has-update').length, 1, '父容器必须保留');
  assert.equal(dom.wbsCard.parentNode, doc.body, 'WorkDaddy 面板卡片必须保留');
  assert.equal(dom.entitlement.parentNode, doc.body, '会员权益升级卡片必须保留');
  assert.equal(dom.accountUpgrade.parentNode, doc.body, '账号升级横幅必须保留');
  assert.ok(FakeMutationObserver.instances.length === 1);

  // 动态插入各类变体 + 更新入口，触发 observer 后必须全部移除
  const stacked = new FakeElement('div', 'sidebar-update-card sidebar-update-card--stacked', dom.stack);
  const closing = new FakeElement('div', 'sidebar-update-card sidebar-update-card--closing', dom.stack);
  const collapse = new FakeElement('div', 'sidebar-update-card--collapse', dom.stack);
  const lateEntry = new FakeElement('div', 'sidebar-update-entry__badge', dom.wrapper);
  const lateToast = new FakeElement('div', 'update-toast', doc.body);
  assert.equal(stacked.parentNode, dom.stack);
  FakeMutationObserver.instances[0].trigger();
  for (const node of [stacked, closing, collapse, lateEntry, lateToast]) {
    assert.equal(node.parentNode, null, `${node.className} 应被 MutationObserver 移除`);
  }
  assert.equal(dom.checkin.parentNode, dom.stack, 'observer 不得误删签到气泡');
  assert.equal(dom.carousel.parentNode, dom.stack, 'observer 不得误删企业轮播');

  guard.destroy();
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), null);
  assert.equal(doc.totalCaptureListeners(), 0);
  assert.equal(FakeMutationObserver.instances[0].disconnected, true);
});

test('捕获阶段阻断「开始更新」/「查看详情」/侧边栏入口点击，确保触发不了 quit-and-install', () => {
  FakeMutationObserver.instances = [];
  const doc = new FakeDocument();
  const dom = makeRealSidebarDom(doc);
  const guard = createUpdateToastGuard({ document: doc });

  // 绕过 purge 模拟极端场景：卡片被 React 重新挂载或 CSS 被覆盖，捕获拦截仍兜底
  const card = new FakeElement('div', 'sidebar-update-card sidebar-update-card--stacked', dom.stack);
  const actions = new FakeElement('div', 'sidebar-update-card__actions', card);
  const restart = new FakeElement('button', 'wb-button wb-button--primary wb-button--small sidebar-update-card__restart', actions);
  const details = new FakeElement('button', 'wb-button wb-button--secondary wb-button--small', actions);
  const entry = new FakeElement('div', 'sidebar-update-entry', dom.wrapper);

  assert.equal(isUpdateToastTarget(restart), true);
  assert.equal(isUpdateToastTarget(details), true, '无专属类名的「查看详情」按钮应经祖先卡片匹配');
  assert.equal(isUpdateToastTarget(entry), true);
  assert.equal(isUpdateToastTarget(dom.toastBtn), true, '向后兼容旧 update-toast 按钮');
  assert.equal(isUpdateToastTarget(dom.checkinBtn), false);
  assert.equal(isUpdateToastTarget(dom.carousel), false);
  assert.equal(isUpdateToastTarget(dom.wbsCard), false);
  assert.equal(shouldBlockUpdateToastEvent(makeEvent(restart), true), true);
  assert.equal(shouldBlockUpdateToastEvent(makeEvent(restart), false), false);
  assert.equal(shouldBlockUpdateToastEvent(makeEvent(dom.checkinBtn), true), false);
  assert.ok(UPDATE_GUARD_SELECTOR.includes('[class*="sidebar-update-card"]'));

  for (const type of ['click', 'pointerdown', 'keydown']) {
    for (const target of [restart, details, entry, dom.toastBtn]) {
      const evt = makeEvent(target);
      doc.dispatch(type, evt);
      assert.equal(evt.defaultPrevented, true, `${type} on ${target.className} 应 preventDefault`);
      assert.equal(evt.stoppedImmediate, true, `${type} on ${target.className} 应 stopImmediatePropagation`);
      assert.equal(evt.stoppedPropagation, true, `${type} on ${target.className} 应 stopPropagation`);
    }
    const benign = makeEvent(dom.checkinBtn);
    doc.dispatch(type, benign);
    assert.equal(benign.defaultPrevented, false, `${type} on 签到按钮不得被拦截`);
  }

  // setActive(false) 完整释放，setActive(true) 重新挂载不累积，destroy() 幂等
  guard.setActive(false);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), null);
  assert.equal(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID), false);
  assert.equal(doc.totalCaptureListeners(), 0);
  assert.equal(FakeMutationObserver.instances[0].disconnected, true);
  const released = makeEvent(restart);
  doc.dispatch('click', released);
  assert.equal(released.defaultPrevented, false);

  guard.setActive(true);
  assert.equal(doc.totalCaptureListeners(), 3, '重新挂载不得累积监听器');
  assert.equal(FakeMutationObserver.instances.length, 2);
  const reblocked = makeEvent(restart);
  doc.dispatch('click', reblocked);
  assert.equal(reblocked.defaultPrevented, true);

  guard.destroy();
  guard.destroy();
  assert.equal(guard.isActive(), false);
  assert.equal(doc.totalCaptureListeners(), 0);
  assert.equal(FakeMutationObserver.instances[1].disconnected, true);
});

test('非 CommonJS 闭包作用域可直接调用 createUpdateToastGuard，且 daemon 拼接后语法有效', () => {
  assert.doesNotMatch(GUARD_CODE, /^return\b/m, '守卫脚本不得含顶层 return');
  assert.doesNotMatch(GUARD_CODE, /\(\s*function\s*\(\s*\)\s*\{[\s\S]*\}\s*\)\(\s*\)/, '守卫脚本不得整体包在 IIFE 中');
  assert.match(GUARD_CODE, /^var TOAST_GUARD_CSS = /m);
  assert.match(GUARD_CODE, /^function createUpdateToastGuard\(options\)/m);

  const ctx = { module: undefined };
  vm.runInNewContext(
    GUARD_CODE +
    ';globalThis.__guardType = typeof createUpdateToastGuard;' +
    'globalThis.__targetType = typeof isUpdateToastTarget;' +
    'globalThis.__shouldType = typeof shouldBlockUpdateToastEvent;' +
    'globalThis.__g = createUpdateToastGuard({ document: null });',
    ctx
  );
  assert.equal(ctx.__guardType, 'function');
  assert.equal(ctx.__targetType, 'function');
  assert.equal(ctx.__shouldType, 'function');
  assert.equal(ctx.__g.isActive(), true);
  assert.equal(ctx.__g.styleId, TOAST_GUARD_STYLE_ID);
  ctx.__g.destroy();

  // 与 daemon.buildInjectScript() 完全一致的拼接锚点，且在无 module 的 build() 作用域内可调用
  const guardAnchor = '    var registerDisposer = lifecycle.registerDisposer;';
  const callAnchor = 'var updateToastGuard = createUpdateToastGuard({ document: document });';
  const guardPos = INJECT.indexOf(guardAnchor);
  const callPos = INJECT.indexOf(callAnchor);
  assert.ok(guardPos >= 0 && callPos > guardPos);
  const stitched = INJECT.slice(0, guardPos + guardAnchor.length) + '\n' + GUARD_CODE +
    INJECT.slice(guardPos + guardAnchor.length);
  assert.doesNotThrow(() => new vm.Script(stitched), '拼接后的 inject.js 必须语法有效');
  assert.ok(DAEMON.includes("fs.readFileSync(path.join(__dirname, 'freeze-toast-guard.js'), 'utf8')"));
});

test('1.2.26 面板文案与 renderFreezeStatus 联动同步封禁范围', () => {
  assert.match(DAEMON, /^const DAEMON_VERSION = '1\.2\.26';$/m);
  assert.match(DAEMON, /^const DAEMON_BUILD_ID = 'release-1\.2\.26-20261226-sidebar-update-guard';$/m);
  assert.ok(INJECT.includes('if (updateToastGuard) updateToastGuard.setActive(enabled);'));
  assert.ok(INJECT.includes('已封禁官方更新弹窗/侧边栏更新卡片'));
  assert.ok(INJECT.includes('if (updateToastGuard) { updateToastGuard.destroy(); updateToastGuard = null; }'));
});
