#!/usr/bin/env node
'use strict';

// 构建矩阵守卫（适配本仓二次开发版）：
// 四个产品 → 8 个发布资产（Setup + Portable，无旧名别名复制）。
// Validates against this repo build-win-*.ps1/sh behavior.
//
// 用法：
//   node scripts/check-build-matrix.js [--version x.y.z[.w]] [--json]
//
// 退出码：0 通过；1 校验失败；2 参数错误。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const EXPECTED_PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const EXPECTED_ASSET_COUNT = 8;
const OPTIONAL_RUNTIME_FILES = new Set(['package.json.js', 'plist-reader.js']);

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function daemonVersion() {
  const match = read('scripts/daemon.js').match(/^const DAEMON_VERSION = '([^']+)';$/m);
  return match ? match[1] : null;
}

function buildAssetNames(products, version) {
  const names = [];
  for (const id of EXPECTED_PROFILES) {
    const product = products[id];
    if (!product) continue;
    for (const kind of ['Setup', 'Portable']) {
      names.push(`${product.packageName}-${kind}-${version}.${kind === 'Setup' ? 'exe' : 'zip'}`);
    }
  }
  return names;
}

function collectRuntimeRequires(entry) {
  const seen = new Set();
  const missing = new Set();
  const list = new Set(require('./profiles.js').BUILD_RUNTIME_FILES);
  const visit = (file) => {
    if (seen.has(file) || !fs.existsSync(path.join(ROOT, 'scripts', file))) return;
    seen.add(file);
    const source = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8');
    for (const match of source.matchAll(/require\('(\.[^']+)'\)/g)) {
      let target = match[1].replace(/^\.\//, '');
      if (!target.endsWith('.js')) target += '.js';
      if (!list.has(target) && !OPTIONAL_RUNTIME_FILES.has(target)) missing.add(target);
      visit(target);
    }
  };
  visit(entry);
  return { visited: seen, missing: [...missing] };
}

function checkBuildMatrix(options = {}) {
  const profiles = require('./profiles.js');
  const products = profiles.BUILD_PRODUCTS || {};
  const version = options.version || daemonVersion();
  const errors = [];

  if (!version || !VERSION_PATTERN.test(version)) {
    errors.push(`版本号无效: ${version || '(缺失)'}`);
  }

  const ids = Object.keys(products);
  if (ids.length !== EXPECTED_PROFILES.length) {
    errors.push(`构建矩阵必须是 ${EXPECTED_PROFILES.length} 个产品，实际 ${ids.length}: ${ids.join(', ') || '(空)'}`);
  }
  for (const id of EXPECTED_PROFILES) {
    if (!products[id]) errors.push(`缺少产品: ${id}`);
  }
  for (const id of ids) {
    if (EXPECTED_PROFILES.indexOf(id) < 0) errors.push(`出现未登记的产品: ${id}`);
    const product = products[id] || {};
    if (!product.productName) errors.push(`${id}: 缺少 productName`);
    if (!product.packageName) errors.push(`${id}: 缺少 packageName`);
    // 本仓包名是 WorkDaddy / WorkDaddy-AI / CodeDaddy-CN 等标题式，不是纯小写标识。
    if (product.packageName && !/^[A-Za-z][A-Za-z0-9-]*$/.test(product.packageName)) {
      errors.push(`${id}: 包名格式无效（得到 ${product.packageName}）`);
    }
    if (typeof profiles.packageNameFor === 'function' && product.packageName && profiles.packageNameFor(id) !== product.packageName) {
      errors.push(`${id}: packageNameFor() 与 BUILD_PRODUCTS 不一致`);
    }
  }

  const packageNames = ids.map((id) => products[id] && products[id].packageName).filter(Boolean);
  if (new Set(packageNames).size !== packageNames.length) errors.push('包名必须唯一');

  const assets = version && VERSION_PATTERN.test(version) ? buildAssetNames(products, version) : [];
  if (assets.length && assets.length !== EXPECTED_ASSET_COUNT) {
    errors.push(`发布资产必须是 ${EXPECTED_ASSET_COUNT} 个，实际 ${assets.length}`);
  }
  if (new Set(assets).size !== assets.length) errors.push('发布资产名重复');

  const runtimeFiles = new Set(profiles.BUILD_RUNTIME_FILES || []);
  for (const required of ['daemon.js', 'inject.js', 'profiles.js', 'renderer-api-bridge.js', 'session-sync.js']) {
    if (!runtimeFiles.has(required)) errors.push(`BUILD_RUNTIME_FILES 缺少 ${required}`);
    if (!fs.existsSync(path.join(ROOT, 'scripts', required))) errors.push(`缺少运行时文件: scripts/${required}`);
  }
  for (const entry of ['daemon.js', 'inject.js']) {
    const result = collectRuntimeRequires(entry);
    if (result.missing.length) errors.push(`${entry} 的传递依赖不在构建清单: ${result.missing.join(', ')}`);
  }

  const installer = read('scripts/build-win-installer.ps1');
  const releaseScript = read('scripts/build-win-release.ps1');
  const workflow = read('.github/workflows/release-windows.yml');
  if (!/WorkDaddy-AI/.test(installer) || !/CodeDaddy-CN/.test(installer)) {
    errors.push('build-win-installer.ps1 必须包含 WorkDaddy-AI / CodeDaddy-CN 产品包名');
  }
  if (!/workbuddy-cn/.test(releaseScript) || !/codebuddy-intl/.test(releaseScript)) {
    errors.push('build-win-release.ps1 必须覆盖四个 profile');
  }
  if (!/expected\.Count\s*-ne\s*8/.test(workflow) || !/packages\.Count\s*-ne\s*8/.test(workflow)) {
    errors.push('发布流程必须校验 8 个安装包（本仓无旧名别名）');
  }
  if (!/\*-Setup-\*\.exe/.test(workflow) || !/\*-Portable-\*\.zip/.test(workflow)) {
    errors.push('发布流程必须按通配符上传全部 Setup/Portable');
  }

  return {
    ok: errors.length === 0,
    version: version || null,
    profiles: ids,
    assets,
    aliases: {},
    expectedAssetCount: EXPECTED_ASSET_COUNT,
    errors,
  };
}

function main(argv = process.argv.slice(2)) {
  const options = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === '--json') json = true;
    else {
      console.error(`未知参数: ${argv[i]}`);
      return 2;
    }
  }
  let result;
  try {
    result = checkBuildMatrix(options);
  } catch (error) {
    console.error(`构建矩阵检查失败: ${error.message}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`构建矩阵 OK: ${result.profiles.length} 个产品，版本 ${result.version}，资产 ${result.assets.length}`);
    result.assets.forEach((name) => console.log(`  ${name}`));
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`构建矩阵检查失败: ${error}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  checkBuildMatrix,
  buildAssetNames,
  EXPECTED_PROFILES,
  EXPECTED_ASSET_COUNT,
  OPTIONAL_RUNTIME_FILES,
};
