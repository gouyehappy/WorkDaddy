'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseCdpVersion,
  detectRunningWorkBuddy,
} = require('../version-freeze-detector.js');
const {
  FreezeConfigStore,
  defaultWorkBuddyConfigFile,
} = require('../version-freeze-config.js');
const { createFreezeCore } = require('../version-freeze-core.js');
const {
  TOAST_GUARD_CSS,
  TOAST_GUARD_STYLE_ID,
  TOAST_GUARD_ATTR,
  isUpdateToastTarget,
  shouldBlockUpdateToastEvent,
  createUpdateToastGuard,
} = require('../freeze-toast-guard.js');

const ROOT = path.resolve(__dirname, '..', '..');
const INJECT = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');
const DAEMON = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');

function fixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-regression-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// 真实 CDP /json/version 载荷（来自本机 127.0.0.1:9222）
const REAL_CDP_PAYLOAD = {
  Browser: 'Chrome/138.0.7204.251',
  'Protocol-Version': '1.3',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/5.13.2 Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36',
  'V8-Version': '13.8.172.18',
  'WebKit-Version': '537.36 (@4d67a4e10b0a1b6b3fe0e2c3e05f4b2a0d3b70dd)',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc',
};

test('parseCdpVersion 真实 CDP 载荷优先取 WorkBuddy/5.13.2，绝不误取 Chrome 138', () => {
  assert.equal(parseCdpVersion(REAL_CDP_PAYLOAD), '5.13.2');
  assert.equal(parseCdpVersion({ Browser: 'WorkBuddy/5.13.2 Chrome/132.0.0.0' }), '5.13.2');
  assert.equal(parseCdpVersion({ product: 'WorkBuddy', version: '5.13.2', 'User-Agent': 'WorkBuddy/5.13.2 Chrome/138.0.7204.251' }), '5.13.2');
  // 仅含引擎版本时返回空串，交给 inferLocalVersion 走可信来源
  assert.equal(parseCdpVersion({ Browser: 'Chrome/138.0.7204.251', 'User-Agent': 'Mozilla/5.0 Chrome/138.0.7204.251 Electron/37.10.3' }), '');
  assert.equal(parseCdpVersion({ 'User-Agent': 'Electron/37.10.3' }), '');
  assert.equal(parseCdpVersion(null), '');
  assert.equal(parseCdpVersion({ product: 'WorkBuddy', version: '5.13.2' }), '5.13.2');
});

test('detectRunningWorkBuddy 基于真实 CDP 载荷上报 5.13.2，不触发假 version-mismatch', async () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const configFile = path.join(base, 'app', 'app-config.json');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    fs.writeFileSync(path.join(rootInstallDir, '.stub-schema.json'), JSON.stringify({ targetVersion: '5.13.2' }));
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ locale: 'zh-CN', startupForceAutoUpdate: true }), 'utf8');

    const observed = await detectRunningWorkBuddy({}, { cdpFetch: async () => REAL_CDP_PAYLOAD });
    assert.equal(observed.version, '5.13.2');
    const core = createFreezeCore({
      dataDir,
      rootInstallDir,
      workbuddyConfigFile: configFile,
      updateLogRoot: path.join(base, 'logs', 'update'),
      tempDir: path.join(base, 'temp'),
      detector: {
        ...require('../version-freeze-detector.js'),
        detectRunningWorkBuddy: async () => observed,
      },
    });
    core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
    await core.refreshObservation();
    const status = core.patrol();
    assert.equal(status.status, 'active');
    assert.equal(status.lastBreach, null);
    assert.equal(status.runningVersion, '5.13.2');
  } finally { cleanup(base); }
});

test('L1 主锁默认指向 ~/.workbuddy/app/app-config.json 且保留 locale/localMemoryMigrations', () => {
  const base = fixtureRoot();
  try {
    const configFile = path.join(base, 'app', 'app-config.json');
    const settingsFile = path.join(base, 'settings.json');
    const original = {
      locale: 'zh-CN',
      localMemoryMigrations: { v1: { doneAt: '2026-12-25' } },
      startupForceAutoUpdate: true,
    };
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(original, null, 2), 'utf8');
    fs.writeFileSync(settingsFile, JSON.stringify({ wbs: { keep: 1 } }, null, 2), 'utf8');

    const store = new FreezeConfigStore({
      dataDir: path.join(base, 'data'),
      // 通过 plat.home 不可注入，故显式校验默认路径拼接规则 + 指定路径行为
    });
    assert.equal(defaultWorkBuddyConfigFile({}), path.join(os.homedir(), '.workbuddy', 'app', 'app-config.json'));
    assert.equal(store.workbuddyConfigFile, defaultWorkBuddyConfigFile({}));

    const scoped = new FreezeConfigStore({
      dataDir: path.join(base, 'data'),
      workbuddyConfigFile: configFile,
      workbuddySettingsFile: settingsFile,
    });
    const backup = scoped.backupWorkBuddyConfig();
    assert.equal(backup.startupForceAutoUpdate, true);
    assert.equal(backup.startupForceAutoUpdateSystemDefault, null);

    scoped.mergeWorkBuddyConfig({ startupForceAutoUpdate: false, startupForceAutoUpdateSystemDefault: false });
    const locked = scoped.readWorkBuddyConfig();
    assert.equal(locked.startupForceAutoUpdate, false);
    assert.equal(locked.startupForceAutoUpdateSystemDefault, false);
    assert.equal(locked.locale, 'zh-CN');
    assert.deepEqual(locked.localMemoryMigrations, original.localMemoryMigrations);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { wbs: { keep: 1 } }, '旧 settings.json 不应被 L1 主锁写入');

    scoped.restoreWorkBuddyConfig(backup);
    const restored = scoped.readWorkBuddyConfig();
    assert.equal(restored.startupForceAutoUpdate, true);
    assert.equal(Object.prototype.hasOwnProperty.call(restored, 'startupForceAutoUpdateSystemDefault'), false);
    assert.equal(restored.locale, 'zh-CN');
    assert.deepEqual(restored.localMemoryMigrations, original.localMemoryMigrations);
  } finally { cleanup(base); }
});

test('1.2.24 旧 SSOT 迁移：备份按 app-config.json 原值重建，还原不误写 settings.json 旧值', async () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    const configFile = path.join(base, 'app', 'app-config.json');
    const legacySettingsFile = path.join(base, 'settings.json');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ locale: 'zh-CN', localMemoryMigrations: { v1: 1 } }), 'utf8');
    fs.writeFileSync(legacySettingsFile, JSON.stringify({ startupForceAutoUpdate: true }), 'utf8');
    // 模拟 1.2.24 已落盘的 freeze-update.json（无 workbuddyConfigFile，备份取自 settings.json）
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'freeze-update.json'), JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      lockedVersion: '5.13.2',
      lockedBinary: path.join(versionDir, 'WorkBuddy-app.exe'),
      rootInstallDir,
      workbuddySettingsFile: legacySettingsFile,
      workbuddySettingsBackup: {
        startupForceAutoUpdate: true,
        startupForceAutoUpdateSystemDefault: true,
        backedUpAt: '2026-12-25T09:33:15.000Z',
      },
      events: [],
    }, null, 2), 'utf8');

    const core = createFreezeCore({
      dataDir,
      rootInstallDir,
      workbuddyConfigFile: configFile,
      workbuddySettingsFile: legacySettingsFile,
      updateLogRoot: path.join(base, 'logs', 'update'),
      tempDir: path.join(base, 'temp'),
    });
    core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
    const persisted = core.store.read();
    assert.equal(persisted.workbuddyConfigFile, configFile);
    assert.equal(persisted.workbuddySettingsBackup.startupForceAutoUpdate, null, 'app-config.json 原本无此键');
    assert.equal(persisted.workbuddySettingsBackup.startupForceAutoUpdateSystemDefault, null);

    await core.restoreFreeze({ verifyAfterMs: 0 });
    const restored = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(restored, 'startupForceAutoUpdate'), false, '关闭保护不得误写 true');
    assert.equal(Object.prototype.hasOwnProperty.call(restored, 'startupForceAutoUpdateSystemDefault'), false);
    assert.equal(restored.locale, 'zh-CN');
    assert.deepEqual(restored.localMemoryMigrations, { v1: 1 });
  } finally { cleanup(base); }
});

// ---------- 轻量 DOM 抽象，独立验证封禁守卫的 CSS / 事件 / MutationObserver ----------

class FakeElement {
  constructor(tagName, className = '', parent = null) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = 1;
    this.className = className;
    this.attributes = Object.create(null);
    this.children = [];
    this.parentNode = parent;
    this.parentElement = parent;
    this.textContent = '';
    this.id = '';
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
      if (part.startsWith('[class*="')) {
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
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  walk(out = []) {
    out.push(this);
    for (const child of this.children) child.walk(out);
    return out;
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.observed = null;
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }
  observe(target, options) { this.observed = target; this.options = options; }
  disconnect() { this.disconnected = true; }
  trigger() { if (!this.disconnected) this.callback([{ type: 'childList' }], this); }
}
FakeMutationObserver.instances = [];

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html');
    this.head = new FakeElement('head', this.documentElement);
    this.body = new FakeElement('body', this.documentElement);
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
  hasCaptureListeners() {
    return ['click', 'pointerdown', 'keydown'].some((t) => (this.listeners[`${t}:true`] || []).length > 0);
  }
}

function makeEvent(target) {
  const event = {
    target,
    defaultPrevented: false,
    stoppedImmediate: false,
    stoppedPropagation: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stoppedImmediate = true; },
    stopPropagation() { this.stoppedPropagation = true; },
  };
  return event;
}

test('更新 toast 封禁守卫：CSS 隐藏、捕获阶段拦截点击、MutationObserver 移除、setActive/destroy 清理', () => {
  FakeMutationObserver.instances = [];
  const doc = new FakeDocument();
  const toast = new FakeElement('div', 'update-toast update-toast--visible', doc.body);
  const card = new FakeElement('div', 'update-toast-card', toast);
  const solidBtn = new FakeElement('button', 'update-toast-btn-solid', card);
  const outlineBtn = new FakeElement('button', 'update-toast-btn-outline', card);
  const normalBtn = new FakeElement('button', 'wbs-action-btn', doc.body);

  assert.equal(isUpdateToastTarget(solidBtn), true);
  assert.equal(isUpdateToastTarget(outlineBtn), true);
  assert.equal(isUpdateToastTarget(normalBtn), false);
  assert.equal(shouldBlockUpdateToastEvent(makeEvent(solidBtn), true), true);
  assert.equal(shouldBlockUpdateToastEvent(makeEvent(solidBtn), false), false);
  assert.match(TOAST_GUARD_CSS, /display:none !important/);
  assert.match(TOAST_GUARD_CSS, /visibility:hidden !important/);
  assert.match(TOAST_GUARD_CSS, /pointer-events:none !important/);
  assert.match(TOAST_GUARD_CSS, /\.update-toast--visible/);

  // fail-closed：默认 active=true，注入即隐藏已存在 toast
  const guard = createUpdateToastGuard({ document: doc });
  assert.equal(guard.isActive(), true);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), 'on');
  assert.equal(doc.querySelectorAll('.update-toast').length, 0, '已挂载 toast 应立即移除');
  assert.equal(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID), true);
  assert.ok(FakeMutationObserver.instances.length >= 1, '应挂载独立 MutationObserver');

  // 动态插入 toast 并触发 observer
  const lateToast = new FakeElement('div', 'update-toast update-toast--visible', doc.body);
  const lateBtn = new FakeElement('button', 'update-toast-btn-solid', lateToast);
  FakeMutationObserver.instances[0].trigger();
  assert.equal(doc.querySelectorAll('.update-toast').length, 0, '新增 toast 应被立即移除');

  // 即使脱离 DOM / 样式被覆盖，捕获阶段仍阻断官方按钮点击（quit-and-install）
  const evt = makeEvent(lateBtn);
  doc.dispatch('click', evt);
  assert.equal(evt.defaultPrevented, true);
  assert.equal(evt.stoppedImmediate, true);
  assert.equal(evt.stoppedPropagation, true);

  const keyEvt = makeEvent(lateBtn);
  doc.dispatch('keydown', keyEvt);
  assert.equal(keyEvt.defaultPrevented, true);

  const normalEvt = makeEvent(normalBtn);
  doc.dispatch('pointerdown', normalEvt);
  assert.equal(normalEvt.defaultPrevented, false);

  // 仅明确关闭时解除封禁并释放全部资源（style / 监听器 / observer）
  guard.setActive(false);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), null);
  assert.equal(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID), false);
  assert.equal(doc.hasCaptureListeners(), false);
  assert.equal(FakeMutationObserver.instances[0].disconnected, true);
  const releasedBtn = makeEvent(lateBtn);
  doc.dispatch('click', releasedBtn);
  assert.equal(releasedBtn.defaultPrevented, false);

  guard.setActive(true);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), 'on');
  assert.equal(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID), true);
  assert.equal(doc.hasCaptureListeners(), true);
  assert.equal(FakeMutationObserver.instances.length, 2, '重新启用应挂载新 observer，且无重复累积');
  const reblockedBtn = makeEvent(lateBtn);
  doc.dispatch('click', reblockedBtn);
  assert.equal(reblockedBtn.defaultPrevented, true);

  guard.destroy();
  assert.equal(guard.isActive(), false);
  assert.equal(doc.documentElement.getAttribute(TOAST_GUARD_ATTR), null);
  assert.equal(doc.hasCaptureListeners(), false);
  assert.equal(doc.head.children.some((n) => n.id === TOAST_GUARD_STYLE_ID), false);
  assert.equal(FakeMutationObserver.instances[0].disconnected, true);
  assert.equal(FakeMutationObserver.instances[1].disconnected, true);
  guard.destroy(); // 幂等
  assert.equal(guard.isActive(), false);
});

test('BUG-1 非 CommonJS 上下文：守卫符号在顶层作用域可达且可真实调用', () => {
  const vm = require('node:vm');
  const code = fs.readFileSync(path.join(ROOT, 'scripts', 'freeze-toast-guard.js'), 'utf8');
  const ctx = { module: undefined };
  vm.runInNewContext(code + ';globalThis.__p = typeof createUpdateToastGuard;globalThis.__g = createUpdateToastGuard({ document: null });', ctx);
  assert.equal(ctx.__p, 'function', 'Electron 渲染进程无 module 时 createUpdateToastGuard 必须可见');
  assert.equal(ctx.__g.isActive(), true);
  assert.equal(ctx.__g.styleId, 'wbs-update-toast-guard-style');
  ctx.__g.destroy();

  // 模拟 daemon.buildInjectScript() 的拼接：守卫声明位于 build() 内且在调用前可达
  const guardAnchor = '    var registerDisposer = lifecycle.registerDisposer;';
  const callAnchor = 'var updateToastGuard = createUpdateToastGuard({ document: document });';
  const guardPos = INJECT.indexOf(guardAnchor);
  const callPos = INJECT.indexOf(callAnchor);
  assert.ok(guardPos >= 0 && callPos > guardPos, '守卫拼入锚点必须位于调用之前');
  const buildPos = INJECT.indexOf('  function build() {');
  assert.ok(buildPos >= 0 && buildPos < guardPos && guardPos < callPos, '守卫声明与调用同处 build() 作用域');
  const stitched = INJECT.slice(0, guardPos + guardAnchor.length) + '\n' + code +
    INJECT.slice(guardPos + guardAnchor.length);
  assert.doesNotThrow(() => new vm.Script(stitched), '拼接后的 inject 脚本必须语法有效');
});

test('BUG-2 全失败隔离：异常消息与结构化 failed 明细含中文处置指引', () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const configFile = path.join(base, 'app', 'app-config.json');
    const tempDir = path.join(base, 'temp');
    const zipDir = path.join(tempDir, 'workbuddy-update-x64-workbuddy', 'versioned-x64');
    const zipFile = path.join(zipDir, 'WorkBuddy-Versioned-5.14.1.47406142.zip');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.mkdirSync(zipDir, { recursive: true });
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    fs.writeFileSync(zipFile, 'occupied-zip');
    fs.writeFileSync(configFile, JSON.stringify({ locale: 'zh-CN' }), 'utf8');
    fs.writeFileSync(path.join(rootInstallDir, '.stub-schema.json'), JSON.stringify({ targetVersion: '5.13.2' }));

    const core = createFreezeCore({
      dataDir, rootInstallDir, workbuddyConfigFile: configFile, tempDir,
      updateLogRoot: path.join(base, 'logs', 'update'),
    });
    core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
    const realFs = core.fs;
    const proxyFs = Object.create(realFs);
    proxyFs.renameSync = (src, dst) => {
      if (String(src).includes('WorkBuddy-Versioned-5.14.1')) {
        const err = new Error('EBUSY: resource busy or locked, rename'); err.code = 'EBUSY'; throw err;
      }
      return realFs.renameSync(src, dst);
    };
    core.fs = proxyFs;
    core.detector = { ...core.detector, assertSafeQuarantinePathOrThrow: core.detector.assertSafeQuarantinePathOrThrow };

    assert.throws(() => core.quarantineStaged(true), (error) => {
      assert.equal(error.code, 'FREEZE_QUARANTINE_FAILED');
      assert.match(error.message, /文件被官方更新进程占用/);
      assert.match(error.message, /重启 WorkBuddy 使冻结生效后可再次点击「清理暂存更新」重试/);
      assert.equal(error.failed.length, 1);
      assert.equal(error.failed[0].code, 'EBUSY');
      assert.equal(error.failed[0].path, zipFile);
      assert.match(error.failed[0].reason, /重启 WorkBuddy/);
      return true;
    });
    assert.equal(fs.existsSync(zipFile), true, '严禁删除官方暂存文件');
    assert.match(DAEMON, /failed: \(error && error\.failed\) \|\| \[\]/);
    assert.match(INJECT, /payload\.failed/);
  } finally { cleanup(base); }
});

test('inject.js 与 daemon.js 已联动封禁守卫且禁用状态严格解绑', () => {
  assert.ok(INJECT.includes('var updateToastGuard = createUpdateToastGuard({ document: document });'));
  assert.ok(INJECT.includes('if (updateToastGuard) updateToastGuard.setActive(enabled);'));
  assert.ok(INJECT.includes('已封禁官方更新弹窗'));
  assert.ok(INJECT.includes('if (updateToastGuard) { updateToastGuard.destroy(); updateToastGuard = null; }'));
  assert.ok(DAEMON.includes("fs.readFileSync(path.join(__dirname, 'freeze-toast-guard.js'), 'utf8')"));
});
