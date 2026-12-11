'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planRelease, EXPECTED_ASSETS } = require('../release-plan.js');

test('planRelease publishes when tag is missing', () => {
  const plan = planRelease({ version: '1.2.22', tagExists: false, assetCount: -1 });
  assert.equal(plan.release, true);
  assert.equal(plan.reason, 'version-changed');
});

test('planRelease skips when release is complete', () => {
  const plan = planRelease({
    version: '1.2.22',
    tagExists: true,
    assetCount: EXPECTED_ASSETS,
  });
  assert.equal(plan.release, false);
  assert.equal(plan.reason, 'already-released');
});

test('planRelease rebuilds incomplete assets', () => {
  const plan = planRelease({ version: '1.2.22', tagExists: true, assetCount: 2 });
  assert.equal(plan.release, true);
  assert.equal(plan.reason, 'incomplete-assets');
});
