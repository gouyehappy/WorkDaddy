'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFreezeCore } = require('../version-freeze-core.js');
const { checkReleaseConfig } = require('../check-release-config.js');

const ROOT = path.resolve(__dirname, '..', '..');
const DAEMON = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');

function fixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wf-api-'));
}

function makeCore(base, options = {}) {
  const dataDir = path.join(base, 'data');
  const rootInstallDir = path.join(base, 'WorkBuddy');
  const settingsFile = path.join(base, 'settings.json');
  const versionDir = path.join(rootInstallDir, 'versions', '5.13.2');
  fs.mkdirSync(path.join(versionDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(versionDir, 'WorkBuddy-app.exe'), 'stub');
  fs.writeFileSync(path.join(versionDir, '.versioned-layout-complete.json'), '{}');
  fs.writeFileSync(settingsFile, JSON.stringify({ sandbox: {}, startupForceAutoUpdate: true }), 'utf8');
  return createFreezeCore({
    dataDir,
    rootInstallDir,
    workbuddySettingsFile: settingsFile,
    updateLogRoot: path.join(base, 'logs', 'update'),
    tempDir: path.join(base, 'temp'),
    ...options,
  });
}

test('5 个 /api/freeze-* 路由存在且全部需要 token（不加入 PUBLIC_API_PATHS）', () => {
  const routes = [
    '/api/freeze-status',
    '/api/freeze-toggle',
    '/api/freeze-reapply',
    '/api/freeze-quarantine',
    '/api/freeze-diagnostics',
  ];
  const publicBlock = DAEMON.slice(DAEMON.indexOf('const PUBLIC_API_PATHS'), DAEMON.indexOf('function isAllowedApiOrigin'));
  const freezeBlock = DAEMON.slice(DAEMON.indexOf("if (p.startsWith('/api/freeze-'))"), DAEMON.indexOf('// 自动更新：检查'));
  for (const route of routes) {
    assert.ok(freezeBlock.includes(`'${route}'`), `缺少路由 ${route}`);
    assert.equal(publicBlock.includes(`'${route}'`), false, `${route} 不得加入 PUBLIC_API_PATHS`);
  }
  assert.ok(freezeBlock.includes('process.platform !== \'win32\''));
  assert.ok(freezeBlock.includes('FREEZE_NOT_SUPPORTED'));
  assert.ok(DAEMON.includes("headers['x-workdaddy-token']") || DAEMON.includes("req.headers['x-workdaddy-token']"));
});

test('API 契约错误码与统一响应结构齐全', () => {
  const requiredCodes = [
    'FREEZE_CONFIRM_REQUIRED',
    'FREEZE_TARGET_MISSING',
    'FREEZE_INVALID_VERSION',
    'FREEZE_SETTINGS_WRITE_FAILED',
    'FREEZE_TARGET_WRITE_FAILED',
    'FREEZE_RESTORE_CONFLICT',
    'FREEZE_QUARANTINE_FAILED',
    'FREEZE_PERMISSION_DENIED',
    'FREEZE_ACTIVE',
    'FREEZE_NOT_SUPPORTED',
    'OK',
  ];
  for (const code of requiredCodes) assert.ok(DAEMON.includes(code), `daemon.js 缺少错误码 ${code}`);
  for (const shape of ['{ ok: true, code: \'OK\'', '{ ok: false, code, error: message', 'frozen: true', 'confirmOverride === true']) {
    assert.ok(DAEMON.includes(shape), `缺少响应契约 ${shape}`);
  }
});

test('自身更新门控：checkUpdate / updateTimer / update-download / update-apply', () => {
  assert.match(DAEMON, /function checkUpdate\(force\) \{[\s\S]{0,400}if \(gateOwnUpdateCheck\(\)\)/);
  assert.match(DAEMON, /updateTimer = setInterval\([\s\S]{0,200}if \(gateOwnUpdateCheck\(\)\)/);
  assert.match(DAEMON, /updateDebug\('freeze-skip'/);
  assert.equal((DAEMON.match(/gateOwnUpdateCheck\(\)/g) || []).length >= 5, true);
  assert.equal((DAEMON.match(/PATROL_INTERVAL_MS/g) || []).length >= 2, true);
  assert.match(DAEMON, /const PATROL_INTERVAL_MS = 60 \* 1000;|PATROL_INTERVAL_MS,/);
});

test('版本常量与 README 三处一致（1.2.26）', () => {
  const result = checkReleaseConfig();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.version, '1.2.26');
  assert.equal(result.buildId, 'release-1.2.26-20261226-sidebar-update-guard');
});

test('核心服务：toggle 确认、目标缺失、还原冲突错误码', async () => {
  const base = fixtureRoot();
  try {
    const core = makeCore(base);
    assert.throws(() => core.applyFreeze({ lockedVersion: '5.14.1' }), (e) => e.code === 'FREEZE_TARGET_MISSING');
    assert.throws(() => core.applyFreeze({ lockedVersion: 'x.y.z' }), (e) => e.code === 'FREEZE_INVALID_VERSION');
    assert.throws(() => core.quarantineStaged(false), (e) => e.code === 'FREEZE_CONFIRM_REQUIRED');

    const status = core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
    assert.equal(status.enabled, true);
    assert.equal(status.status, 'active');
    assert.equal(status.settingsOk, true);

    // 模拟关闭后验证窗口内 daemon 覆盖还原值 → FREEZE_RESTORE_CONFLICT
    const expected = core.store.read().workbuddySettingsBackup;
    const override = setTimeout(() => {
      core.store.mergeWorkBuddySettings({
        startupForceAutoUpdate: expected.startupForceAutoUpdate === null ? false : !expected.startupForceAutoUpdate,
        startupForceAutoUpdateSystemDefault: expected.startupForceAutoUpdateSystemDefault === null
          ? false : !expected.startupForceAutoUpdateSystemDefault,
      });
    }, 10);
    try {
      await assert.rejects(
        () => core.restoreFreeze({ verifyAfterMs: 60 }),
        (error) => error.code === 'FREEZE_RESTORE_CONFLICT' && error.httpStatus === 409
      );
    } finally { clearTimeout(override); }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('诊断输出脱敏且不含 token / auth / UID', () => {
  const base = fixtureRoot();
  try {
    const core = makeCore(base);
    core.applyFreeze({ lockedVersion: '5.13.2', runningVersion: '5.13.2' });
    core.log('apply ok', 'token=eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiIxMjMifQ.abcdefghij uid=999888777');
    const diagnostics = core.getDiagnostics();
    const serialized = JSON.stringify(diagnostics);
    assert.ok(diagnostics.logFile.endsWith('freeze-update.log'));
    assert.ok(Array.isArray(diagnostics.logTail));
    assert.ok(Array.isArray(diagnostics.updateLogHits));
    assert.equal(diagnostics.status.enabled, true);
    assert.doesNotMatch(serialized, /eyJhbGciOi/);
    assert.doesNotMatch(serialized, /999888777/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
