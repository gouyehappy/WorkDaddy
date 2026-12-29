'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const INJECT = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8');
const FIXTURE = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'scripts', 'test', 'fixtures', 'freeze-status.sample.json'), 'utf8'
));

test('卡片落点：data-pane="about" 顶部且位于 #wbs-update-card 之前', () => {
  const aboutStart = INJECT.indexOf('function buildAboutPane()');
  assert.ok(aboutStart >= 0);
  const htmlStart = INJECT.indexOf('aboutPane.innerHTML =', aboutStart);
  const htmlEnd = INJECT.indexOf("'';\n\n      // 回拉 /api/about", htmlStart);
  const html = INJECT.slice(htmlStart, htmlEnd > 0 ? htmlEnd : htmlStart + 20000);
  const freezePos = html.indexOf('id="wbs-freeze-card"');
  const updatePos = html.indexOf('id="wbs-update-card"');
  assert.ok(freezePos >= 0, '关于页必须包含版本保护卡片');
  assert.ok(updatePos >= 0, '关于页必须保留既有更新卡片');
  assert.ok(freezePos < updatePos, '版本保护卡片必须位于 #wbs-update-card 之前');
  assert.match(html.slice(0, freezePos), /aboutPane\.innerHTML =/);
  const panePos = INJECT.indexOf('data-pane="about"');
  assert.ok(panePos >= 0);
  assert.match(INJECT.slice(panePos - 100, panePos + 80), /wbs-pane" data-pane="about"/);
  assert.ok(INJECT.includes('var aboutPane = root.querySelector(\'[data-pane="about"]\');'));
});

test('卡片复用既有样式类与开关，不新增 pane/tab', () => {
  const cardBlock = INJECT.slice(INJECT.indexOf('id="wbs-freeze-card"') - 120, INJECT.indexOf('id="wbs-update-card"'));
  for (const cls of ['wbs-pcard', 'wbs-settings-card', 'wbs-settings-row', 'wbs-switch', 'wbs-switch-slider']) {
    assert.ok(cardBlock.includes(cls), `卡片必须复用 ${cls}`);
  }
  for (const id of ['wbs-freeze-badge', 'wbs-freeze-switch', 'wbs-freeze-info', 'wbs-freeze-warning',
    'wbs-freeze-reapply', 'wbs-freeze-quarantine', 'wbs-freeze-diagnostics']) {
    assert.ok(cardBlock.includes(`id="${id}"`), `缺少控件 ${id}`);
  }
  const panes = [...new Set([...INJECT.matchAll(/data-pane="([^"]+)"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(panes, ['about', 'account', 'automations', 'enhance', 'models', 'pc', 'sessions', 'theme']);
  assert.equal((INJECT.match(/data-tab="settings"/g) || []).length, 0);
});

test('三态徽章 + 关闭二次确认文案含「错误码 3」风险', () => {
  for (const text of ['已冻结', '保护异常', '未开启']) assert.ok(INJECT.includes(`'${text}'`), `缺少徽章文案 ${text}`);
  assert.ok(INJECT.includes("status === 'active' ? '已冻结'"));
  const riskStart = INJECT.indexOf('var riskText =');
  const risk = INJECT.slice(riskStart, riskStart + 400);
  assert.match(risk, /错误码 3/);
  assert.match(risk, /--remote-debugging-port/);
  assert.match(risk, /5\.14\.1/);
  assert.ok(INJECT.includes("wbsFreezeConfirm('关闭版本保护'"));
});

test('交互路由与 frozen 尊重：checkForUpdate 不弹窗', () => {
  for (const route of ['/api/freeze-status', '/api/freeze-toggle', '/api/freeze-reapply',
    '/api/freeze-quarantine', '/api/freeze-diagnostics']) {
    assert.ok(INJECT.includes(`'${route}'`), `缺少前端路由 ${route}`);
  }
  const checkUpdate = INJECT.slice(INJECT.indexOf('function checkForUpdate()'), INJECT.indexOf('function updateLogTimestamp()'));
  assert.match(checkUpdate, /d\.frozen \|\| WBS_FREEZE_ACTIVE/);
  assert.match(checkUpdate, /tab\.classList\.remove\('wbs-tab-dot'\)/);
  assert.match(checkUpdate, /card\.style\.display = 'none'/);
  assert.ok(INJECT.includes("body: JSON.stringify({ enabled: false, confirmRisk: true })"));
  assert.ok(INJECT.includes("body: JSON.stringify({ confirm: true })"));
});

test('fixture 覆盖 active / degraded / breached / disabled 四种状态契约', () => {
  assert.deepEqual(Object.keys(FIXTURE).sort(), ['active', 'breached', 'degraded', 'disabled']);
  assert.equal(FIXTURE.active.status, 'active');
  assert.equal(FIXTURE.active.settings.startupForceAutoUpdate, false);
  assert.equal(FIXTURE.active.settings.startupForceAutoUpdateSystemDefault, false);
  assert.equal(FIXTURE.active.lastBreach, null);
  assert.equal(FIXTURE.degraded.status, 'degraded');
  assert.ok(FIXTURE.degraded.stagedUpdates.length > 0);
  assert.equal(FIXTURE.degraded.stagedUpdates[0].safeToQuarantine, true);
  assert.equal(FIXTURE.breached.status, 'breached');
  assert.equal(FIXTURE.breached.lastBreach.code, 'root-pointer-flipped');
  assert.ok(FIXTURE.breached.recommendedActions.includes('重新应用冻结'));
  assert.equal(FIXTURE.disabled.enabled, false);
});
