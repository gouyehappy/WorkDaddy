'use strict';

/**
 * 版本保护纯函数探测层。
 *
 * 约定：
 * - 本模块只做只读观测与纯计算，不写任何官方文件或用户配置；
 * - 对官方安装目录只允许只读观测，以及严格白名单内的暂存更新路径判定；
 * - 严禁写/删 WorkBuddy.exe、WorkBuddyUpdateService.exe、.stub-schema.json、
 *   activation.record、WorkBuddy.exe.wb-preupdate.bak。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { redactFreezeText } = require('./version-freeze-config.js');

const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}$/;
// WorkBuddy 品牌版本优先于 Chrome/Electron 引擎版本（真实 /json/version 的 User-Agent 形如
// "WorkBuddy/5.13.2 Chrome/138.0.7204.251 Electron/37.10.3"）。
const WORKBUDDY_BRANDED_PATTERN = /(?:^|[\s/])workbuddy\/(\d+(?:\.\d+){1,3})\b/i;
const SEMVER_PATTERN = /\b(\d+\.\d+\.\d+(?:\.\d+)?)\b/;
const NON_WORKBUDDY_ENGINE_PATTERN = /\b(?:chrome|chromium|electron|node|webkit|blink|v8)\s*\//i;
// Q3：仅 5.13.x 自动开启冻结；5.14.1+ 需用户手动确认并指定锁定版本
const AUTO_ENABLE_PATTERN = /^5\.13(?:\.\d+){1,2}$/;
const STAGED_ZIP_PATTERN = /^WorkBuddy-Versioned[-_](\d+(?:\.\d+){1,3})\.zip$/i;
const PROTECTED_OFFICIAL_FILES = new Set([
  'workbuddy.exe',
  'workbuddyupdateservice.exe',
  '.stub-schema.json',
  'activation.record',
  'workbuddy.exe.wb-preupdate.bak',
  'workbuddy-app.exe',
]);

const UPDATE_LOG_KEYWORDS = Object.freeze({
  'checkStartupForceAutoUpdate: HIT': 'alert',
  'Versioned update staged on disk': 'alert',
  'silently flipping pointer locally': 'alert',
  'Startup force auto-update: enabled=false source=user-setting': 'expected',
});

function isValidVersion(value) {
  return typeof value === 'string' && VERSION_PATTERN.test(value.trim());
}

/** 5.13.x 自动启用判定（非 5.13.x 需手动确认）。 */
function isSupportedVersion(value) {
  return typeof value === 'string' && AUTO_ENABLE_PATTERN.test(value.trim());
}

function compareVersions(a, b) {
  const left = String(a || '0').trim().split('.').map((n) => parseInt(n, 10) || 0);
  const right = String(b || '0').trim().split('.').map((n) => parseInt(n, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function isProtectedOfficialFile(filePath) {
  return PROTECTED_OFFICIAL_FILES.has(String(path.basename(String(filePath || ''))).toLowerCase());
}

function isInsideRoot(target, root) {
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 严格路径白名单校验（fail-closed）。
 * 仅允许 target 位于 allowedRoots 之下、无 `..` 段、非符号链接逃逸、非官方签名文件、
 * 且不是 lockedVersion / runningVersion 目录本身。
 */
function assertSafeQuarantinePath(target, allowedRoots, options = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return false;
  const normalized = path.normalize(target);
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) return false;
  if (isProtectedOfficialFile(normalized)) return false;
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : []).filter((r) => typeof r === 'string' && path.isAbsolute(r));
  if (!roots.length) return false;
  const fileSystem = options.fs || fs;
  const lockedVersion = options.lockedVersion || '';
  const runningVersion = options.runningVersion || '';
  const runningBinary = options.runningBinary || '';
  const versionsBase = options.versionsRoot
    || (options.rootInstallDir ? path.join(options.rootInstallDir, 'versions') : '');

  for (const root of roots) {
    const normalizedRoot = path.normalize(root);
    if (!isInsideRoot(normalized, normalizedRoot)) continue;
    const lower = normalized.toLowerCase();
    // 排除锁定版本与当前运行版本目录：versions\<semver> 及其子路径
    if (versionsBase) {
      for (const version of [lockedVersion, runningVersion]) {
        if (!isValidVersion(version)) continue;
        const versionDir = path.join(versionsBase, version).toLowerCase();
        if (lower.startsWith(versionDir + '\\') || lower.startsWith(versionDir + '/') || lower === versionDir) return false;
      }
    }
    if (runningBinary && lower === path.normalize(runningBinary).toLowerCase()) return false;

    // 符号链接逃逸检查：对已存在路径用 realpath 校验仍落在 root 的 realpath 内
    try {
      const realRoot = fileSystem.realpathSync(normalizedRoot);
      const realTarget = fileSystem.realpathSync(normalized);
      if (!isInsideRoot(realTarget, realRoot) && realTarget !== realRoot) return false;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        // 目标或根目录尚不存在时，只依据词法白名单判定；其它错误 fail-closed
        if (error && error.code !== 'ENOTDIR') return false;
      }
    }
    return true;
  }
  return false;
}

/** 强制白名单校验，失败时抛错（供 quarantineStaged 二次校验）。 */
function assertSafeQuarantinePathOrThrow(target, allowedRoots, options = {}) {
  if (!assertSafeQuarantinePath(target, allowedRoots, options)) {
    throw new Error(`拒绝隔离非白名单路径: ${redactFreezeText(target)}`);
  }
  return true;
}

/** 递归收集载荷中所有字符串字段（含嵌套的 User-Agent 等）。 */
function collectCdpStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectCdpStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectCdpStrings(value[key], out);
  }
  return out;
}

/**
 * 从 CDP /json/version 载荷中提取 WorkBuddy 品牌版本。
 *
 * 约定：
 * - 先扫描全部字符串字段（尤其 User-Agent），优先匹配 WorkBuddy/<semver>；
 * - 没有任何 WorkBuddy 品牌版本时，若出现 Chrome/Chromium/Electron 等引擎版本，
 *   说明该端点不是已确认的 WorkBuddy 进程，返回空串交给 inferLocalVersion 走可信来源，
 *   绝不把 138.0.7204.251 误判为运行版本而误报 version-mismatch；
 * - 仅当载荷完全不含引擎版本时，才退化从 product/version/browser 取语义版本。
 */
function parseCdpVersion(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const strings = collectCdpStrings(payload);
  for (const candidate of strings) {
    const branded = candidate.match(WORKBUDDY_BRANDED_PATTERN);
    if (branded) return branded[1];
  }
  if (strings.some((candidate) => NON_WORKBUDDY_ENGINE_PATTERN.test(candidate))) return '';
  for (const candidate of [payload.product, payload.version, payload.browser, payload.Browser]) {
    if (typeof candidate !== 'string') continue;
    const semver = candidate.match(SEMVER_PATTERN);
    if (semver) return semver[1];
  }
  return '';
}

function fetchCdpVersion(port, options = {}) {
  const timeout = Number(options.timeout) || 1500;
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk.slice(0, 4096); });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/**
 * 只读探测当前运行的 WorkBuddy 版本与二进制。
 * 默认通过 CDP /json/version；测试可注入 cdpFetch 与 processList。
 */
async function detectRunningWorkBuddy(profile = {}, options = {}) {
  const cdpPort = Number(options.cdpPort || (profile.cdp && profile.cdp.port) || 9222);
  const cdpFetch = options.cdpFetch || ((port) => fetchCdpVersion(port, options));
  const payload = await cdpFetch(cdpPort);
  const version = parseCdpVersion(payload);
  const commandLine = payload && typeof payload.commandLine === 'string' ? payload.commandLine : '';
  const binary = profile.appPath || profile.binary || '';
  return {
    version,
    binary,
    commandLine: redactFreezeText(commandLine),
    cdpPort,
    cdpAvailable: !!payload,
  };
}

/** 只读解析根指针版本（.stub-schema.json 与 activation.record，绝不写入）。 */
function detectRootPointer(rootInstallDir, options = {}) {
  const fileSystem = options.fs || fs;
  const result = {
    version: '',
    source: '',
    status: 'unknown',
    stubVersion: '',
    activationVersion: '',
    previousVersion: '',
    pending: false,
    availableVersions: [],
  };
  if (!rootInstallDir) return result;

  const versionsDir = path.join(rootInstallDir, 'versions');
  try {
    result.availableVersions = fileSystem.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isValidVersion(entry.name))
      .map((entry) => entry.name)
      .sort(compareVersions);
  } catch (_) {}

  const stubFile = path.join(rootInstallDir, '.stub-schema.json');
  try {
    const stub = JSON.parse(fileSystem.readFileSync(stubFile, 'utf8'));
    for (const key of ['targetVersion', 'installedVersion', 'version', 'currentVersion', 'activeVersion']) {
      if (isValidVersion(stub[key])) { result.stubVersion = String(stub[key]).trim(); break; }
    }
    if (typeof stub.status === 'string') result.status = stub.status;
    if (result.stubVersion) result.source = '.stub-schema.json';
  } catch (_) {}

  const activationFile = path.join(rootInstallDir, 'activation.record');
  try {
    const text = fileSystem.readFileSync(activationFile, 'utf8');
    const versions = text.match(/\b\d+(?:\.\d+){1,3}\b/g) || [];
    if (versions.length) result.activationVersion = versions[0];
    if (versions.length > 1) result.previousVersion = versions[1];
    result.pending = /\bpending\b/i.test(text);
    if (result.activationVersion && !result.stubVersion) result.source = 'activation.record';
  } catch (_) {}

  result.version = result.stubVersion || result.activationVersion || '';
  return result;
}

/** 只列举白名单内的暂存更新项，返回固定 StagedItem 结构。 */
function detectStagedUpdates(rootInstallDir, tempDir, lockedVersion, options = {}) {
  const fileSystem = options.fs || fs;
  const items = [];
  if (!rootInstallDir || !tempDir) return items;
  const versionsRoot = path.join(rootInstallDir, 'versions');
  const zipRoot = path.join(tempDir, 'workbuddy-update-x64-workbuddy', 'versioned-x64');
  const allowedRoots = [versionsRoot, zipRoot];
  const common = {
    lockedVersion: lockedVersion || '',
    runningVersion: options.runningVersion || '',
    runningBinary: options.runningBinary || '',
    rootInstallDir,
    versionsRoot,
    fs: fileSystem,
  };

  try {
    for (const entry of fileSystem.readdirSync(zipRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(STAGED_ZIP_PATTERN);
      if (!match) continue;
      const full = path.join(zipRoot, entry.name);
      let sizeBytes = 0;
      try { sizeBytes = Number(fileSystem.statSync(full).size) || 0; } catch (_) {}
      const safe = isValidVersion(match[1]) && match[1] !== lockedVersion &&
        assertSafeQuarantinePath(full, allowedRoots, common);
      items.push({
        path: full,
        type: 'zip',
        version: match[1],
        sizeBytes,
        safeToQuarantine: safe,
        reason: safe ? '官方更新暂存压缩包，可移入隔离目录' : (match[1] === lockedVersion ? '与锁定版本相同，保留' : '不在安全白名单内'),
      });
    }
  } catch (_) {}

  try {
    for (const entry of fileSystem.readdirSync(versionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidVersion(entry.name)) continue;
      if (entry.name === lockedVersion) continue;
      const full = path.join(versionsRoot, entry.name);
      let sizeBytes = 0;
      try { sizeBytes = Number(fileSystem.statSync(full).size) || 0; } catch (_) {}
      const safe = assertSafeQuarantinePath(full, allowedRoots, common);
      items.push({
        path: full,
        type: 'version-dir',
        version: entry.name,
        sizeBytes,
        safeToQuarantine: safe,
        reason: safe ? '已解压的非锁定版本目录，可移入隔离目录' : '与运行中目录或白名单冲突，保留',
      });
    }
  } catch (_) {}

  return items.sort((a, b) => compareVersions(b.version, a.version)).slice(0, 20);
}

/** 解析官方更新日志中的关键事件（只读，脱敏）。 */
function parseUpdateLog(logFile, sinceMs = 0, options = {}) {
  const fileSystem = options.fs || fs;
  let files = [];
  try {
    const stat = fileSystem.statSync(logFile);
    files = stat.isDirectory()
      ? fileSystem.readdirSync(logFile).filter((name) => /^update-.*\.log$/i.test(name))
        .sort().reverse().slice(0, 10).map((name) => path.join(logFile, name))
      : [logFile];
  } catch (_) {
    return [];
  }
  const hits = [];
  for (const file of files) {
    let text = '';
    try { text = fileSystem.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      let matchedKeyword = '';
      for (const keyword of Object.keys(UPDATE_LOG_KEYWORDS)) {
        if (line.includes(keyword)) { matchedKeyword = keyword; break; }
      }
      if (!matchedKeyword) continue;
      let at = '';
      const stamp = line.match(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/);
      if (stamp) {
        at = stamp[1].replace(' ', 'T');
        if (sinceMs > 0) {
          const parsed = Date.parse(at);
          if (Number.isFinite(parsed) && parsed < sinceMs) continue;
        }
      }
      hits.push({
        at,
        file: path.basename(file),
        keyword: matchedKeyword,
        level: UPDATE_LOG_KEYWORDS[matchedKeyword],
        line: redactFreezeText(line).slice(0, 300),
      });
    }
  }
  return hits.slice(0, 50);
}

module.exports = {
  VERSION_PATTERN,
  AUTO_ENABLE_PATTERN,
  STAGED_ZIP_PATTERN,
  PROTECTED_OFFICIAL_FILES,
  UPDATE_LOG_KEYWORDS,
  isValidVersion,
  isSupportedVersion,
  compareVersions,
  isProtectedOfficialFile,
  isInsideRoot,
  assertSafeQuarantinePath,
  assertSafeQuarantinePathOrThrow,
  parseCdpVersion,
  fetchCdpVersion,
  detectRunningWorkBuddy,
  detectRootPointer,
  detectStagedUpdates,
  parseUpdateLog,
};
