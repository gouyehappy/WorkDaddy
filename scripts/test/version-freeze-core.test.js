'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  FreezeConfigStore,
  FREEZE_SETTINGS_KEYS,
  createDefault,
  normalizeConfig,
  redactFreezeText,
  MAX_EVENTS,
} = require('../version-freeze-config.js');
const {
  compareVersions,
  isSupportedVersion,
  assertSafeQuarantinePath,
  isProtectedOfficialFile,
  parseCdpVersion,
} = require('../version-freeze-detector.js');
const { createFreezeCore } = require('../version-freeze-core.js');

function fixtureRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-core-'));
  return base;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

test('配置默认值与 schema 校验', () => {
  const config = createDefault({ dataDir: '/tmp/wf-data', rootInstallDir: '/tmp/wb' });
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.enabled, false);
  assert.equal(config.workbuddySettingsBackup.startupForceAutoUpdate, null);
  assert.equal(config.workbuddyTargetBackup.filePresent, false);
  assert.deepEqual(config.events, []);
  const normalized = normalizeConfig({ schemaVersion: 99, enabled: 'yes', events: [{ stage: 'apply', message: 'ok' }] });
  assert.equal(normalized.schemaVersion, 1);
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.events.length, 1);
});

test('配置原子写 0o600 与事件环形缓冲上限 50', () => {
  const base = fixtureRoot();
  try {
    const store = new FreezeConfigStore({ dataDir: base });
    let config = store.createDefault();
    config.enabled = true;
    for (let i = 0; i < 65; i += 1) config.events.push({ at: new Date().toISOString(), stage: 'apply', result: 'ok', message: `事件 ${i}` });
    store.write(config);
    const read = store.read();
    assert.equal(read.enabled, true);
    assert.equal(read.events.length, MAX_EVENTS);
    assert.equal(read.events[read.events.length - 1].message, '事件 64');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(store.configFile).mode & 0o777, 0o600);
    }
  } finally { cleanup(base); }
});

test('settings.json 合并写保留全部其它顶层键并回读校验', () => {
  const base = fixtureRoot();
  try {
    const settingsFile = path.join(base, '.workbuddy', 'settings.json');
    const otherKeys = {
      sandbox: { enabled: true },
      autoLaunchDefaultApplied: true,
      claw: { channel: 'wechat' },
      officeMarkdownDefaultClaimAttempted: 1,
      officeFileAssociationsRepairMarker: 'v2',
      enabledPlugins: ['a', 'b'],
      wbs: { theme: 'dark' },
      pluginConfigs: { foo: { bar: 3 } },
    };
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ ...otherKeys, startupForceAutoUpdate: true }, null, 2), 'utf8');
    const store = new FreezeConfigStore({ dataDir: path.join(base, 'data'), workbuddySettingsFile: settingsFile });
    const backup = store.backupWorkBuddySettings();
    assert.equal(backup.startupForceAutoUpdate, true);
    assert.equal(backup.startupForceAutoUpdateSystemDefault, null);

    const merged = store.mergeWorkBuddySettings({
      startupForceAutoUpdate: false,
      startupForceAutoUpdateSystemDefault: false,
    });
    assert.equal(merged.startupForceAutoUpdate, false);
    assert.equal(merged.startupForceAutoUpdateSystemDefault, false);
    for (const [key, value] of Object.entries(otherKeys)) {
      assert.deepEqual(merged[key], value, `顶层键 ${key} 必须保留`);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), merged);

    store.restoreWorkBuddySettings(backup);
    const restored = store.readWorkBuddySettings();
    assert.equal(restored.startupForceAutoUpdate, true);
    assert.equal(Object.prototype.hasOwnProperty.call(restored, 'startupForceAutoUpdateSystemDefault'), false, 'null 备份必须 delete 键');
    for (const [key, value] of Object.entries(otherKeys)) assert.deepEqual(restored[key], value);
  } finally { cleanup(base); }
});

test('备份还原 null→delete 与日志脱敏', () => {
  const base = fixtureRoot();
  try {
    const settingsFile = path.join(base, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ startupForceAutoUpdate: false, startupForceAutoUpdateSystemDefault: false }), 'utf8');
    const store = new FreezeConfigStore({ dataDir: path.join(base, 'data'), workbuddySettingsFile: settingsFile });
    store.restoreWorkBuddySettings({ startupForceAutoUpdate: null, startupForceAutoUpdateSystemDefault: null });
    assert.deepEqual(store.readWorkBuddySettings(), {});

    store.log('apply ok', 'token=eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiIxMjMifQ.abcdefghij uid=123456789 session=秘密正文');
    const tail = store.readLogTail(5).join('\n');
    assert.match(tail, /apply ok/);
    assert.doesNotMatch(tail, /eyJhbGciOi/);
    assert.doesNotMatch(tail, /123456789/);
    assert.doesNotMatch(tail, /秘密正文/);
    assert.doesNotMatch(redactFreezeText('Authorization: Bearer abcd1234efgh5678'), /abcd1234efgh5678/);
    for (const key of FREEZE_SETTINGS_KEYS) assert.ok(key.startsWith('startupForceAutoUpdate'));
  } finally { cleanup(base); }
});

test('版本比较与 5.13.x 自动启用判定', () => {
  assert.equal(compareVersions('5.13.2', '5.14.1'), -1);
  assert.equal(compareVersions('5.14.1', '5.13.2'), 1);
  assert.equal(compareVersions('5.13.2', '5.13.2'), 0);
  assert.equal(isSupportedVersion('5.13.2'), true);
  assert.equal(isSupportedVersion('5.14.1'), false);
  assert.equal(isSupportedVersion('5.12.1'), false);
  assert.equal(parseCdpVersion({ Browser: 'WorkBuddy/5.13.2 Chrome/132.0.0.0' }), '5.13.2');
});

test('隔离路径白名单拒绝 ..、符号链接逃逸与官方签名文件', () => {
  const base = fixtureRoot();
  try {
    const root = path.join(base, 'WorkBuddy');
    const versionsRoot = path.join(root, 'versions');
    const zipRoot = path.join(base, 'temp', 'workbuddy-update-x64-workbuddy', 'versioned-x64');
    fs.mkdirSync(path.join(versionsRoot, '5.13.2', 'resources'), { recursive: true });
    fs.mkdirSync(path.join(versionsRoot, '5.14.1'), { recursive: true });
    fs.mkdirSync(zipRoot, { recursive: true });
    fs.writeFileSync(path.join(root, 'activation.record'), 'WB-ACTIVATION-1');
    const allowedRoots = [versionsRoot, zipRoot];
    const opts = { rootInstallDir: root, versionsRoot, lockedVersion: '5.13.2', runningVersion: '5.13.2' };
    assert.equal(assertSafeQuarantinePath(path.join(versionsRoot, '5.14.1'), allowedRoots, opts), true);
    assert.equal(assertSafeQuarantinePath(path.join(zipRoot, 'WorkBuddy-Versioned-5.14.1.zip'), allowedRoots, opts), true);
    assert.equal(assertSafeQuarantinePath(path.join(versionsRoot, '5.13.2'), allowedRoots, opts), false, '锁定版本不可隔离');
    assert.equal(assertSafeQuarantinePath(path.join(root, 'activation.record'), allowedRoots, opts), false);
    assert.equal(isProtectedOfficialFile(path.join(root, 'WorkBuddyUpdateService.exe')), true);
    assert.equal(assertSafeQuarantinePath(path.join(versionsRoot, '..', '..', 'outside'), allowedRoots, opts), false);
    if (process.platform !== 'win32') {
      const escape = path.join(zipRoot, 'escape.zip');
      fs.symlinkSync(path.join(base, 'outside.zip'), escape);
      assert.equal(assertSafeQuarantinePath(escape, allowedRoots, opts), false, '符号链接逃逸必须拒绝');
    }
  } finally { cleanup(base); }
});

test('核心服务：应用冻结 L1+L2、非法版本/目标缺失错误码', () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const settingsFile = path.join(base, 'settings.json');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    fs.writeFileSync(settingsFile, JSON.stringify({ sandbox: { a: 1 }, startupForceAutoUpdate: true }), 'utf8');
    const core = createFreezeCore({ dataDir, rootInstallDir, workbuddySettingsFile: settingsFile });

    assert.throws(() => core.applyFreeze({ lockedVersion: 'bad-version' }), (e) => e.code === 'FREEZE_INVALID_VERSION');
    assert.throws(() => core.applyFreeze({ lockedVersion: '5.14.1' }), (e) => e.code === 'FREEZE_TARGET_MISSING');

    const status = core.applyFreeze({ lockedVersion: '5.13.2', autoEnable: true });
    assert.equal(status.enabled, true);
    assert.equal(status.status, 'active');
    assert.equal(status.lockedVersion, '5.13.2');
    assert.equal(status.settingsOk, true);
    assert.equal(status.settings.startupForceAutoUpdate, false);
    assert.equal(status.settings.startupForceAutoUpdateSystemDefault, false);
    const target = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
    assert.equal(target.clientType, 'official');
    assert.equal(target.lockVersion, false);
    assert.equal(target.binary, path.join(versionDir, 'WorkBuddy-app.exe'));
    assert.deepEqual(target.processNames, ['WorkBuddy-app.exe']);
    assert.equal(target.cdp.mode, 'argument');
    assert.equal(target.cdp.port, 9222);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).sandbox.a, 1);
    assert.equal(core.store.read().autoEnabledAt !== null, true);
  } finally { cleanup(base); }
});

test('applyFreeze L2 写入失败 fail-closed：enabled 不落盘且 L1 settings 未被污染', () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const settingsFile = path.join(base, 'settings.json');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    const initialSettings = { sandbox: { a: 1 }, startupForceAutoUpdate: true };
    fs.writeFileSync(settingsFile, JSON.stringify(initialSettings, null, 2), 'utf8');
    // 将目标文件位置占为目录，稳定触发 L2 写入失败
    fs.mkdirSync(path.join(dataDir, 'workbuddy-target.json'));
    const core = createFreezeCore({ dataDir, rootInstallDir, workbuddySettingsFile: settingsFile });
    assert.throws(() => core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' }),
      (error) => error.code === 'FREEZE_TARGET_WRITE_FAILED');
    const config = core.store.read();
    assert.equal(config.enabled, false);
    assert.equal(config.lockedVersion, '');
    assert.equal(config.lastAppliedAt, null);
    assert.equal(config.lastBreach, null);
    assert.equal(core.getStatus().status, 'disabled');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), initialSettings);
    assert.ok(core.store.readLogTail(10).some((line) => line.includes('target pin failed')));
  } finally { cleanup(base); }
});

test('applyFreeze L1 合并失败时回滚 L2 且不落盘 enabled=true', () => {
  const base = fixtureRoot();
  try {
    const dataDir = path.join(base, 'data');
    const rootInstallDir = path.join(base, 'WorkBuddy');
    const settingsFile = path.join(base, 'settings.json');
    const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
    fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
    fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
    fs.writeFileSync(settingsFile, JSON.stringify({ sandbox: {}, startupForceAutoUpdate: true }), 'utf8');
    const originalTarget = path.join(dataDir, 'workbuddy-target.json');
    const originalContent = { schemaVersion: 1, clientType: 'official', profileId: 'workbuddy-cn',
      binary: path.join(rootInstallDir, 'WorkBuddy.exe'), version: '5.13.2', lockVersion: false,
      processNames: ['WorkBuddy.exe'], targetHints: [], cdp: { mode: 'argument', port: 9222 }, capabilities: {} };
    fs.writeFileSync(originalTarget, JSON.stringify(originalContent, null, 2), 'utf8');
    const core = createFreezeCore({ dataDir, rootInstallDir, workbuddySettingsFile: settingsFile });
    const realFs = core.store.fs;
    const proxyFs = Object.create(realFs);
    proxyFs.renameSync = (src, dst) => {
      if (String(dst).includes('settings.json')) {
        const error = new Error('磁盘空间不足'); error.code = 'ENOSPC'; throw error;
      }
      return realFs.renameSync(src, dst);
    };
    core.store.fs = proxyFs;
    core.store.sleep = () => {};
    assert.throws(() => core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' }),
      (error) => error.code === 'FREEZE_SETTINGS_WRITE_FAILED');
    assert.equal(core.store.read().enabled, false);
    assert.equal(core.getStatus().status, 'disabled');
    assert.deepEqual(JSON.parse(fs.readFileSync(originalTarget, 'utf8')), originalContent);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).startupForceAutoUpdate, true);
  } finally { cleanup(base); }
});
