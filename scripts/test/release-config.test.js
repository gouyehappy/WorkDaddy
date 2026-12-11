'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { checkReleaseConfig, VERSION_PATTERN } = require('../check-release-config.js');

test('VERSION_PATTERN accepts semver', () => {
  assert.equal(VERSION_PATTERN.test('1.2.22'), true);
  assert.equal(VERSION_PATTERN.test('1.2'), false);
});

test('checkReleaseConfig passes for this repository', () => {
  const result = checkReleaseConfig({ root: path.join(__dirname, '../..') });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.match(result.version, VERSION_PATTERN);
  assert.match(result.buildId, new RegExp(`^release-${result.version}`));
});
