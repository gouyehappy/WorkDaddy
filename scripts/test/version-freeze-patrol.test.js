'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFreezeCore } = require('../version-freeze-core.js');
const { PATROL_INTERVAL_MS } = require('../version-freeze-core.js');
const DAEMON = fs.readFileSync(path.resolve(__dirname, '..', 'daemon.js'), 'utf8');

function fixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-patrol-'));
}

function setupCore(base) {
  const dataDir = path.join(base, 'data');
  const rootInstallDir = path.join(base, 'WorkBuddy');
  const settingsFile = path.join(base, 'settings.json');
  const updateLogRoot = path.join(base, 'logs', 'update');
  const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
  fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
  fs.mkdirSync(updateLogRoot, { recursive: true });
  fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'binary');
  fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
  fs.writeFileSync(path.join(rootInstallDir, '.stub-schema.json'), JSON.stringify({ targetVersion: '5.13.2' }));
  fs.writeFileSync(settingsFile, JSON.stringify({ sandbox: {}, startupForceAutoUpdate: true }, 'utf8'));
  const core = createFreezeCore({
    dataDir,
    rootInstallDir,
    workbuddySettingsFile: settingsFile,
    updateLogRoot,
    tempDir: path.join(base, 'temp'),
  });
  core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
  return { core, dataDir, rootInstallDir, settingsFile, updateLogRoot, versionDir };
}

test('巡检周期 60s 且 daemon 启动即巡检', () => {
  assert.equal(PATROL_INTERVAL_MS, 60 * 1000);
  assert.match(DAEMON, /freezeCore\.patrol\(\)/);
  assert.match(DAEMON, /\}, PATROL_INTERVAL_MS\);/);
});

test('settings.json 漂移与锁定目标漂移由 patrol 自动重放并记录事件', () => {
  const base = fixtureRoot();
  try {
    const { core, dataDir, settingsFile, versionDir } = setupCore(base);
    fs.writeFileSync(settingsFile, JSON.stringify({
      sandbox: {}, startupForceAutoUpdate: true, startupForceAutoUpdateSystemDefault: true,
    }), 'utf8');
    const targetFile = path.join(dataDir, 'workbuddy-target.json');
    const target = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    target.binary = path.join(path.dirname(path.dirname(versionDir)), 'WorkBuddy.exe');
    fs.writeFileSync(targetFile, JSON.stringify(target, null, 2), 'utf8');

    const status = core.patrol();
    assert.equal(status.status, 'active');
    assert.equal(status.settingsOk, true);
    assert.equal(status.settings.startupForceAutoUpdate, false);
    assert.equal(status.settings.startupForceAutoUpdateSystemDefault, false);
    assert.equal(JSON.parse(fs.readFileSync(targetFile, 'utf8')).binary, path.join(versionDir, 'WorkBuddy-app.exe'));
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).sandbox !== undefined, true);
    const events = core.store.read().events;
    assert.ok(events.some((e) => e.stage === 'patrol' && e.result === 'replay' && e.message.includes('L1')));
    assert.ok(events.some((e) => e.stage === 'patrol' && e.result === 'replay' && e.message.includes('L2')));
    assert.ok(core.store.readLogTail(20).some((l) => l.includes('patrol replay')));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('版本漂移与官方更新日志命中产生明确 breached 告警与动作', () => {
  const base = fixtureRoot();
  try {
    const { core, updateLogRoot } = setupCore(base);
    core.lastObserved.runningVersion = '5.14.1';
    const mismatch = core.patrol();
    assert.equal(mismatch.status, 'breached');
    assert.equal(mismatch.lastBreach.code, 'version-mismatch');
    assert.ok(mismatch.recommendedActions.includes('重新应用冻结'));
    assert.ok(core.store.readLogTail(20).some((l) => l.includes('breach version-mismatch')));

    core.lastObserved.runningVersion = '5.13.2';
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(updateLogRoot, 'update-current.log'),
      `${now} checkStartupForceAutoUpdate: HIT branch=downloading\n` +
      `${now} silently flipping pointer locally\n`, 'utf8');
    const hit = core.patrol();
    assert.equal(hit.status, 'breached');
    assert.equal(hit.lastBreach.code, 'update-log-hit');
    assert.ok(hit.lastBreach.actions.includes('重新应用冻结'));
    assert.ok(hit.lastBreach.actions.includes('清理暂存更新'));
    const diagnostics = core.getDiagnostics();
    assert.ok(diagnostics.updateLogHits.length >= 2);
    assert.ok(diagnostics.updateLogHits.some((h) => h.level === 'alert'));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('关闭还原冲突写入 restore conflict 日志与 FREEZE_RESTORE_CONFLICT 告警', async () => {
  const base = fixtureRoot();
  try {
    const { core } = setupCore(base);
    const backup = core.store.read().workbuddySettingsBackup;
    const timer = setTimeout(() => {
      core.store.mergeWorkBuddySettings({
        startupForceAutoUpdate: backup.startupForceAutoUpdate === null ? false : !backup.startupForceAutoUpdate,
        startupForceAutoUpdateSystemDefault: backup.startupForceAutoUpdateSystemDefault === null
          ? false : !backup.startupForceAutoUpdateSystemDefault,
      });
    }, 10);
    try {
      await assert.rejects(
        () => core.restoreFreeze({ verifyAfterMs: 60 }),
        (error) => error.code === 'FREEZE_RESTORE_CONFLICT' && error.httpStatus === 409
      );
    } finally { clearTimeout(timer); }
    assert.equal(core.store.read().lastBreach.code, 'FREEZE_RESTORE_CONFLICT');
    assert.ok(core.store.read().events.some((e) => e.stage === 'restore' && e.result === 'conflict'));
    assert.ok(core.store.readLogTail(20).some((l) => l.includes('restore conflict')));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('patrol L2 重放失败时返回 breached + 中文动作且不记 patrol ok', () => {
  const base = fixtureRoot();
  try {
    const { core, dataDir } = setupCore(base);
    const targetFile = path.join(dataDir, 'workbuddy-target.json');
    fs.rmSync(targetFile, { force: true });
    fs.mkdirSync(targetFile);
    const status = core.patrol();
    assert.equal(status.status, 'breached');
    assert.equal(status.lastBreach.code, 'target-drift');
    assert.match(status.lastBreach.message, /锁定目标/);
    assert.ok(status.recommendedActions.includes('重新应用冻结'));
    assert.ok(status.recommendedActions.includes('查看诊断'));
    assert.equal(core.store.read().lastBreach.code, 'target-drift');
    const tail = core.store.readLogTail(30);
    assert.ok(tail.some((l) => l.includes('patrol replay failed')));
    assert.ok(tail.some((l) => l.includes('breach target-drift')));
    assert.equal(tail.some((l) => l.includes('"stage":"patrol ok"')), false);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('patrol L1 重放失败时返回 breached settings-drift 且不记 patrol ok', () => {
  const base = fixtureRoot();
  try {
    const { core, settingsFile } = setupCore(base);
    fs.writeFileSync(settingsFile, JSON.stringify({
      sandbox: {}, startupForceAutoUpdate: true, startupForceAutoUpdateSystemDefault: true,
    }), 'utf8');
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
    const status = core.patrol();
    assert.equal(status.status, 'breached');
    assert.equal(status.lastBreach.code, 'settings-drift');
    assert.ok(status.recommendedActions.includes('重新应用冻结'));
    assert.ok(status.recommendedActions.includes('查看诊断'));
    assert.equal(core.store.read().lastBreach.code, 'settings-drift');
    const tail = core.store.readLogTail(30);
    assert.ok(tail.some((l) => l.includes('patrol replay failed')));
    assert.ok(tail.some((l) => l.includes('breach settings-drift')));
    assert.equal(tail.some((l) => l.includes('"stage":"patrol ok"')), false);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
