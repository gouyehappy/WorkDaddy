'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkTestInventory } = require('../check-test-inventory.js');

test('测试清单守卫通过', () => {
  const result = checkTestInventory();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.ok(result.count >= 1);
});
