'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  buildPinnedOfficialTarget,
  buildOfficialTargetFromBinary,
  validateTarget,
} = require('../workbuddy-target.js');
const { applyFreezeBeforeLaunch, logFreezeState } = require('../version-freeze-core.js');

const ROOT = path.resolve(__dirname, '..', '..');
const PINNED_WIN = 'D:\\software\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe';

test('buildPinnedOfficialTarget 输出满足 validateTarget 与 Go configuredTarget 契约', () => {
  const target = buildPinnedOfficialTarget({
    binary: PINNED_WIN,
    version: '5.13.2',
    cdpPort: 9222,
    platform: 'win32',
  });
  assert.deepEqual(validateTarget(target, { platform: 'win32' }), target);
  assert.equal(target.clientType, 'official');
  assert.equal(target.profileId, 'workbuddy-cn');
  assert.equal(target.binary, PINNED_WIN);
  assert.equal(target.version, '5.13.2');
  assert.equal(target.lockVersion, false);
  assert.deepEqual(target.processNames, ['WorkBuddy-app.exe']);
  assert.deepEqual(target.cdp, { mode: 'argument', port: 9222 });
  assert.deepEqual(target.targetHints, []);
  assert.equal(target.configured, undefined);

  // 未修改的 Go 原生 configuredTarget 字段契约
  const goSource = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main.go'), 'utf8');
  for (const field of ['ProfileID', 'Binary', 'ProcessNames', 'configuredTarget(']) {
    assert.ok(goSource.includes(field), `Go configuredTarget 必须兼容字段 ${field}`);
  }
});

test('buildPinnedOfficialTarget 拒绝非版本化二进制与非法版本', () => {
  assert.throws(() => buildPinnedOfficialTarget({ binary: 'D:\\software\\WorkBuddy\\WorkBuddy.exe', version: '5.13.2', platform: 'win32' }),
    /WorkBuddy-app\.exe/);
  assert.throws(() => buildPinnedOfficialTarget({ binary: 'relative\\WorkBuddy-app.exe', version: '5.13.2', platform: 'win32' }),
    /绝对路径/);
  assert.throws(() => buildPinnedOfficialTarget({ binary: PINNED_WIN, version: 'abc', platform: 'win32' }),
    /数字版本号/);
});

test('安装器通用校验未放宽：buildOfficialTargetFromBinary 仍仅接受 WorkBuddy.exe', () => {
  assert.throws(() => buildOfficialTargetFromBinary({ binary: PINNED_WIN, version: '5.13.2', platform: 'win32' }),
    /WorkBuddy\.exe/);
  const official = buildOfficialTargetFromBinary({
    binary: 'D:\\software\\WorkBuddy\\WorkBuddy.exe',
    version: '5.13.2',
    platform: 'win32',
  });
  assert.equal(official.clientType, 'official');
  assert.deepEqual(official.processNames, ['WorkBuddy.exe']);
});

test('win-launcher 启动链最前面调用 applyFreezeBeforeLaunch，保留 CDP 9222 逻辑', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'win-launcher.js'), 'utf8');
  const nativeStart = source.indexOf('async function nativeStartupMain()');
  assert.ok(nativeStart >= 0);
  const nativeSlice = source.slice(nativeStart, nativeStart + 1200);
  const freezeCall = nativeSlice.indexOf('await applyFreezeBeforeLaunch(');
  const daemonCall = nativeSlice.indexOf('await ensureDaemonNative(');
  const findCall = nativeSlice.indexOf('findWorkBuddyNative()');
  assert.ok(freezeCall >= 0, 'nativeStartupMain 必须调用前置冻结');
  assert.ok(freezeCall < daemonCall && freezeCall < findCall, '前置冻结必须早于 daemon 与 WorkBuddy 探测');

  const legacyStart = source.indexOf('log(\'启动入口:');
  assert.ok(legacyStart >= 0);
  const legacySlice = source.slice(legacyStart, legacyStart + 1600);
  assert.ok(legacySlice.indexOf('await applyFreezeBeforeLaunch(') >= 0, 'legacy 入口必须调用前置冻结');
  assert.ok(legacySlice.indexOf('applyFreezeBeforeLaunch(') < legacySlice.indexOf('await configureCdpPort();'));
  assert.ok(source.includes("'--remote-debugging-port=' + CDP_PORT"), 'CDP 参数不得变更');
  assert.ok(source.includes('等待超时：未检测到调试端口'), 'CDP 等待逻辑不得移除');
});

test('applyFreezeBeforeLaunch 非 5.13.x 降级不抛错；logFreezeState 输出中文生效日志', async () => {
  const result = await applyFreezeBeforeLaunch({
    dataDir: 'Z:\\nonexistent-workdaddy-freeze-test',
    rootInstallDir: 'Z:\\nonexistent-workbuddy-root',
    cdpPort: 59999,
  });
  assert.equal(result.enabled, false);
  assert.equal(typeof result.message, 'string');
  const logs = [];
  logFreezeState({ enabled: true, lockedVersion: '5.13.2', lockedBinary: PINNED_WIN }, (m) => logs.push(m));
  assert.match(logs[0], /版本保护已生效/);
});
