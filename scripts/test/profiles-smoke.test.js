'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BUILD_PRODUCTS, BUILD_RUNTIME_FILES, packageNameFor } = require('../profiles.js');

test('BUILD_PRODUCTS covers the four Windows profiles', () => {
  assert.equal(packageNameFor('workbuddy-cn'), 'WorkDaddy');
  assert.equal(packageNameFor('workbuddy-ai'), 'WorkDaddy-AI');
  assert.equal(packageNameFor('codebuddy-cn'), 'CodeDaddy-CN');
  assert.equal(packageNameFor('codebuddy-intl'), 'CodeDaddy');
  assert.equal(Object.keys(BUILD_PRODUCTS).length, 4);
});

test('BUILD_RUNTIME_FILES lists core modules', () => {
  for (const name of ['daemon.js', 'inject.js', 'profiles.js', 'renderer-api-bridge.js']) {
    assert.ok(BUILD_RUNTIME_FILES.includes(name), name);
  }
});
