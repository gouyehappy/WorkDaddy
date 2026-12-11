'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  checkBuildMatrix,
  EXPECTED_PROFILES,
  EXPECTED_ASSET_COUNT,
} = require('../check-build-matrix.js');

test('build matrix matches four products and eight assets', () => {
  const result = checkBuildMatrix();
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.deepEqual([...result.profiles].sort(), [...EXPECTED_PROFILES].sort());
  assert.equal(result.assets.length, EXPECTED_ASSET_COUNT);
});
