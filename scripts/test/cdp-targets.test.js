'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const targets = require('../cdp-targets.js');

test('cdp-targets 导出选择器', () => {
  assert.equal(typeof targets.selectPageTarget, 'function');
  assert.equal(typeof targets.isTargetForProfile, 'function');
  assert.equal(typeof targets.normalizeTargetUrl, 'function');
});
