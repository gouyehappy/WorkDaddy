'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyFreezeBeforeLaunch } = require('../version-freeze-core.js');
const realDetector = require('../version-freeze-detector.js');

function fixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-e2e-'));
}

function setupEnvironment(base) {
  const dataDir = path.join(base, 'data');
  const rootInstallDir = path.join(base, 'WorkBuddy');
  const settingsFile = path.join(base, '.workbuddy', 'settings.json');
  const tempDir = path.join(base, 'temp');
  const zipDir = path.join(tempDir, 'workbuddy-update-x64-workbuddy', 'versioned-x64');
  fs.mkdirSync(dataDir, { recursive: true });
  const version5132 = path.join(rootInstallDir, 'versions', '5.13.2');
  const version5141 = path.join(rootInstallDir, 'versions', '5.14.1');
  fs.mkdirSync(path.join(version5132, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(version5141, 'resources'), { recursive: true });
  fs.mkdirSync(zipDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(path.join(version5132, 'WorkBuddy-app.exe'), 'v5.13.2-binary');
  fs.writeFileSync(path.join(version5132, '.versioned-layout-complete.json'), '{}');
  fs.writeFileSync(path.join(version5132, 'resources', 'app.asar'), 'asar');
  fs.writeFileSync(path.join(version5141, 'WorkBuddy-app.exe'), 'v5.14.1-binary');
  fs.writeFileSync(path.join(version5141, '.versioned-layout-complete.json'), '{}');
  fs.writeFileSync(path.join(rootInstallDir, 'WorkBuddy.exe'), 'signed-stub');
  fs.writeFileSync(path.join(rootInstallDir, 'WorkBuddyUpdateService.exe'), 'signed-updater');
  fs.writeFileSync(path.join(rootInstallDir, '.stub-schema.json'), JSON.stringify({ targetVersion: '5.13.2', status: 'ready' }));
  fs.writeFileSync(path.join(rootInstallDir, 'activation.record'), 'WB-ACTIVATION-1 / 2 / ready / 5.13.2 / 5.13.2 / 0');
  fs.writeFileSync(settingsFile, JSON.stringify({
    sandbox: { enabled: true },
    autoLaunchDefaultApplied: true,
    claw: {},
    officeMarkdownDefaultClaimAttempted: 1,
    officeFileAssociationsRepairMarker: 'v2',
    enabledPlugins: ['p1'],
    wbs: {},
    pluginConfigs: {},
    startupForceAutoUpdate: true,
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'workbuddy-target.json'), JSON.stringify({
    schemaVersion: 1,
    clientType: 'official',
    profileId: 'workbuddy-cn',
    binary: path.join(rootInstallDir, 'WorkBuddy.exe'),
    version: '5.13.2',
    lockVersion: false,
    processNames: ['WorkBuddy.exe'],
    targetHints: [],
    cdp: { mode: 'argument', port: 9222 },
    capabilities: {},
  }, null, 2), 'utf8');
  return { dataDir, rootInstallDir, settingsFile, tempDir, zipDir, version5132, version5141 };
}

const detectorWithCdp5132 = {
  ...realDetector,
  detectRunningWorkBuddy: async () => ({
    version: '5.13.2',
    binary: '',
    commandLine: '',
    cdpPort: 9222,
    cdpAvailable: true,
  }),
};

test('端到端链路：首次自动启用 → 暂存检测/手动隔离 → 根指针翻转告警 → 重新应用 → 关闭还原', async () => {
  const base = fixtureRoot();
  try {
    const env = setupEnvironment(base);
    const options = {
      dataDir: env.dataDir,
      rootInstallDir: env.rootInstallDir,
      workbuddySettingsFile: env.settingsFile,
      tempDir: env.tempDir,
      updateLogRoot: path.join(base, 'logs', 'update'),
      detector: detectorWithCdp5132,
    };
    const hook = await applyFreezeBeforeLaunch(options);
    assert.equal(hook.enabled, true);
    assert.equal(hook.lockedVersion, '5.13.2');
    assert.equal(hook.settingsOk, true);
    assert.match(hook.message, /版本保护已生效/);

    const core = require('../version-freeze-core.js').createFreezeCore(options);
    let status = core.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.status, 'active');
    assert.equal(status.settings.startupForceAutoUpdate, false);
    assert.equal(status.settings.startupForceAutoUpdateSystemDefault, false);
    assert.equal(JSON.parse(fs.readFileSync(env.settingsFile, 'utf8')).sandbox.enabled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'workbuddy-target.json'), 'utf8')).binary,
      path.join(env.version5132, 'WorkBuddy-app.exe'));
    assert.equal(core.store.read().autoEnabledAt !== null, true);

    // 1) 检测暂存更新（zip + 已解压新版本目录）→ degraded
    const zipFile = path.join(env.zipDir, 'WorkBuddy-Versioned-5.14.1.zip');
    fs.writeFileSync(zipFile, 'zip-content');
    status = core.patrol();
    assert.equal(status.status, 'degraded');
    assert.equal(status.lastBreach.code, 'staged-update-found');
    assert.equal(status.stagedUpdates.length, 2);
    assert.ok(status.recommendedActions.includes('清理暂存更新'));

    // 2) 手动隔离（仅 move，不 delete）
    assert.throws(() => core.quarantineStaged(false), (e) => e.code === 'FREEZE_CONFIRM_REQUIRED');
    const quarantined = core.quarantineStaged(true);
    assert.equal(quarantined.moved.length, 2);
    assert.equal(quarantined.failed.length, 0);
    assert.equal(fs.existsSync(zipFile), false);
    assert.equal(fs.existsSync(env.version5141), false);
    assert.ok(fs.existsSync(quarantined.quarantineDir));
    assert.ok(fs.readdirSync(quarantined.quarantineDir).length >= 2);

    // 3) 根指针翻转（激活 pending 5.14.1）→ breached，但 L2 仍锁定 5.13.2
    fs.writeFileSync(path.join(env.rootInstallDir, '.stub-schema.json'), JSON.stringify({ targetVersion: '5.14.1', status: 'pending' }));
    fs.writeFileSync(path.join(env.rootInstallDir, 'activation.record'), 'WB-ACTIVATION-1 / 2 / pending / 5.14.1 / 5.13.2 / 0');
    status = core.patrol();
    assert.equal(status.status, 'breached');
    assert.equal(status.lastBreach.code, 'root-pointer-flipped');
    assert.ok(status.recommendedActions.includes('重新应用冻结'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.dataDir, 'workbuddy-target.json'), 'utf8')).binary,
      path.join(env.version5132, 'WorkBuddy-app.exe'));
    assert.equal(fs.readFileSync(path.join(env.rootInstallDir, 'WorkBuddy.exe'), 'utf8'), 'signed-stub');
    assert.equal(fs.readFileSync(path.join(env.rootInstallDir, 'WorkBuddyUpdateService.exe'), 'utf8'), 'signed-updater');

    // 4) 重新应用冻结
    status = core.applyFreeze({ lockedVersion: '5.13.2' });
    assert.equal(status.status, 'active');
    assert.equal(status.lastBreach, null);

    // 5) 关闭还原：settings 两键按备份还原（不存在的 delete），target 恢复原文件
    status = await core.restoreFreeze({ verifyAfterMs: 0 });
    assert.equal(status.enabled, false);
    assert.equal(status.status, 'disabled');
    const restoredSettings = JSON.parse(fs.readFileSync(env.settingsFile, 'utf8'));
    assert.equal(restoredSettings.startupForceAutoUpdate, true);
    assert.equal(Object.prototype.hasOwnProperty.call(restoredSettings, 'startupForceAutoUpdateSystemDefault'), false);
    assert.equal(restoredSettings.sandbox.enabled, true);
    const restoredTarget = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'workbuddy-target.json'), 'utf8'));
    assert.equal(restoredTarget.binary, path.join(env.rootInstallDir, 'WorkBuddy.exe'));
    const config = core.store.read();
    assert.ok(config.events.some((e) => e.stage === 'apply' && e.result === 'ok'));
    assert.ok(config.events.some((e) => e.stage === 'quarantine' && e.result === 'ok'));
    assert.ok(config.events.some((e) => e.stage === 'restore' && e.result === 'ok'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
