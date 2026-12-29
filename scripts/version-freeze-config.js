'use strict';

/**
 * 版本保护配置模型与原子 I/O。
 *
 * 设计约定（见 .workbuddy/sop/architecture-freeze-update.md §3.2 / §8）：
 * - WorkDaddy 侧 SSOT 为 %APPDATA%\WorkDaddy\freeze-update.json（0o600）；
 * - 日志为 %APPDATA%\WorkDaddy\freeze-update.log（2MB 轮转，保留 .1）；
 * - L1 主锁为 ~/.workbuddy/app/app-config.json（AppConfigService 的 config:get/config:set
 *   权威文件），仅原子合并两个官方开关键，绝不整文件覆盖；旧字段 workbuddySettingsFile /
 *   workbuddySettingsBackup 保留兼容语义，实际指向主锁文件与原值；
 * - 任何日志/事件文本都必须先脱敏，禁止记录 token、auth 内容、UID 或会话正文。
 */

const fs = require('fs');
const path = require('path');
const plat = require('./platform.js');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const SCHEMA_VERSION = 1;
const FREEZE_CONFIG_FILE = 'freeze-update.json';
const FREEZE_LOG_FILE = 'freeze-update.log';
const MAX_EVENTS = 50;
const MAX_EVENT_MESSAGE = 300;
const LOG_ROTATE_BYTES = 2 * 1024 * 1024;
const FREEZE_SETTINGS_KEYS = Object.freeze([
  'startupForceAutoUpdate',
  'startupForceAutoUpdateSystemDefault',
]);

const SENSITIVE_PATTERNS = [
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(?:bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:token|auth|secret|password|passwd|cookie|authorization|uid|user_?id|wbSeedToken|accountSnapshot|session|conversation|prompt)\s*["'=:：]+\s*["']?[^\s,;}\])"']+/gi,
];

/** 脱敏文本：仅保留版本、路径、键名、布尔值与错误码。 */
function redactFreezeText(value) {
  let text = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value);
  for (const pattern of SENSITIVE_PATTERNS) text = text.replace(pattern, '[redacted]');
  return text.slice(0, MAX_EVENT_MESSAGE);
}

function nowIso() {
  return new Date().toISOString();
}

function defaultDataDir(options = {}) {
  return options.dataDir || process.env.WBSWITCH_DATA_DIR || path.join(plat.appSupport, 'WorkDaddy');
}

function defaultRootInstallDir(options = {}) {
  if (options.rootInstallDir) return options.rootInstallDir;
  if (process.platform === 'win32') {
    return process.env.WBSWITCH_WORKBUDDY_ROOT || 'D:\\software\\WorkBuddy';
  }
  return options.rootInstallDir || '';
}

function defaultWorkBuddySettingsFile(options = {}) {
  return options.workbuddySettingsFile || path.join(plat.home, '.workbuddy', 'settings.json');
}

/**
 * L1 权威配置文件：官方 5.13.2 AppConfigService 的 app-config.json。
 * 兼容既有测试/调用方：显式传入 workbuddySettingsFile 时以该路径为主锁，
 * 默认路径为 <workbuddyConfigDir>/app/app-config.json。
 */
function defaultWorkBuddyConfigFile(options = {}) {
  if (options.workbuddyConfigFile) return options.workbuddyConfigFile;
  if (options.workbuddySettingsFile) return options.workbuddySettingsFile;
  return path.join(plat.home, '.workbuddy', 'app', 'app-config.json');
}

function defaultQuarantineDir(dataDir, options = {}) {
  return options.quarantineDir || path.join(dataDir, 'freeze-quarantine');
}

/** 构造符合 schemaVersion=1 的默认配置。 */
function createDefault(options = {}) {
  const dataDir = defaultDataDir(options);
  const rootInstallDir = defaultRootInstallDir(options);
  const workbuddySettingsFile = defaultWorkBuddySettingsFile(options);
  const workbuddyConfigFile = defaultWorkBuddyConfigFile(options);
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: false,
    autoEnabledAt: null,
    lockedVersion: '',
    lockedBinary: '',
    rootInstallDir,
    workbuddyConfigFile,
    workbuddySettingsFile,
    workbuddyTargetFile: options.workbuddyTargetFile || path.join(dataDir, 'workbuddy-target.json'),
    workbuddySettingsBackup: {
      startupForceAutoUpdate: null,
      startupForceAutoUpdateSystemDefault: null,
      backedUpAt: null,
    },
    workbuddyTargetBackup: {
      filePresent: false,
      content: null,
      backedUpAt: null,
    },
    quarantineDir: defaultQuarantineDir(dataDir, options),
    lastAppliedAt: null,
    lastVerifiedAt: null,
    lastBreach: null,
    events: [],
  };
}

function normalizeConfig(raw, options = {}) {
  const base = createDefault(options);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const backup = raw.workbuddySettingsBackup && typeof raw.workbuddySettingsBackup === 'object'
    ? raw.workbuddySettingsBackup : {};
  const targetBackup = raw.workbuddyTargetBackup && typeof raw.workbuddyTargetBackup === 'object'
    ? raw.workbuddyTargetBackup : {};
  const events = Array.isArray(raw.events)
    ? raw.events.filter((e) => e && typeof e === 'object').slice(-MAX_EVENTS).map((e) => ({
      at: typeof e.at === 'string' ? e.at : nowIso(),
      stage: redactFreezeText(e.stage || 'unknown'),
      result: redactFreezeText(e.result || 'ok'),
      message: redactFreezeText(e.message || ''),
    }))
    : [];
  const lastBreach = raw.lastBreach && typeof raw.lastBreach === 'object' ? {
    code: redactFreezeText(raw.lastBreach.code || 'unknown'),
    message: redactFreezeText(raw.lastBreach.message || ''),
    at: typeof raw.lastBreach.at === 'string' ? raw.lastBreach.at : nowIso(),
    detail: redactFreezeText(raw.lastBreach.detail || ''),
    actions: Array.isArray(raw.lastBreach.actions)
      ? raw.lastBreach.actions.slice(0, 8).map((a) => redactFreezeText(a))
      : [],
  } : null;
  return {
    ...base,
    schemaVersion: SCHEMA_VERSION,
    enabled: raw.enabled === true,
    autoEnabledAt: typeof raw.autoEnabledAt === 'string' ? raw.autoEnabledAt : null,
    lockedVersion: typeof raw.lockedVersion === 'string' ? redactFreezeText(raw.lockedVersion) : '',
    lockedBinary: typeof raw.lockedBinary === 'string' ? redactFreezeText(raw.lockedBinary) : '',
    rootInstallDir: typeof raw.rootInstallDir === 'string' && raw.rootInstallDir ? raw.rootInstallDir : base.rootInstallDir,
    // 空串表示 1.2.24 旧格式（备份取自 settings.json，而非 app-config.json），
    // 由 FreezeCore.applyFreeze 在首次写主锁前按 app-config.json 实际原值重建备份。
    workbuddyConfigFile: typeof raw.workbuddyConfigFile === 'string' && raw.workbuddyConfigFile
      ? raw.workbuddyConfigFile : '',
    workbuddySettingsFile: typeof raw.workbuddySettingsFile === 'string' && raw.workbuddySettingsFile
      ? raw.workbuddySettingsFile : base.workbuddySettingsFile,
    workbuddyTargetFile: typeof raw.workbuddyTargetFile === 'string' && raw.workbuddyTargetFile
      ? raw.workbuddyTargetFile : base.workbuddyTargetFile,
    workbuddySettingsBackup: {
      startupForceAutoUpdate: typeof backup.startupForceAutoUpdate === 'boolean' ? backup.startupForceAutoUpdate : null,
      startupForceAutoUpdateSystemDefault: typeof backup.startupForceAutoUpdateSystemDefault === 'boolean'
        ? backup.startupForceAutoUpdateSystemDefault : null,
      backedUpAt: typeof backup.backedUpAt === 'string' ? backup.backedUpAt : null,
    },
    workbuddyTargetBackup: {
      filePresent: targetBackup.filePresent === true,
      content: targetBackup.content && typeof targetBackup.content === 'object' && !Array.isArray(targetBackup.content)
        ? targetBackup.content : null,
      backedUpAt: typeof targetBackup.backedUpAt === 'string' ? targetBackup.backedUpAt : null,
    },
    quarantineDir: typeof raw.quarantineDir === 'string' && raw.quarantineDir
      ? raw.quarantineDir : base.quarantineDir,
    lastAppliedAt: typeof raw.lastAppliedAt === 'string' ? raw.lastAppliedAt : null,
    lastVerifiedAt: typeof raw.lastVerifiedAt === 'string' ? raw.lastVerifiedAt : null,
    lastBreach,
    events,
  };
}

function makeFreezeError(code, httpStatus, message, extra = {}) {
  const error = new Error(redactFreezeText(message));
  error.code = code;
  error.httpStatus = httpStatus;
  Object.assign(error, extra);
  return error;
}

/** 版本保护配置与官方 app-config.json（L1 主锁）的原子访问层。 */
class FreezeConfigStore {
  constructor(options = {}) {
    this.fs = options.fs || fs;
    this.platform = options.platform || process.platform;
    this.sleep = options.sleep;
    this.suffix = options.suffix;
    this.dataDir = defaultDataDir(options);
    this.configFile = options.configFile || path.join(this.dataDir, FREEZE_CONFIG_FILE);
    this.logFile = options.logFile || path.join(this.dataDir, FREEZE_LOG_FILE);
    this.workbuddyConfigFile = defaultWorkBuddyConfigFile(options);
    this.workbuddySettingsFile = defaultWorkBuddySettingsFile(options);
    this.workbuddyTargetFile = options.workbuddyTargetFile || path.join(this.dataDir, 'workbuddy-target.json');
    this.rootInstallDir = defaultRootInstallDir(options);
    this.quarantineDir = defaultQuarantineDir(this.dataDir, options);
  }

  _writeOptions() {
    const opts = { fs: this.fs, platform: this.platform };
    if (this.sleep) opts.sleep = this.sleep;
    if (this.suffix) opts.suffix = this.suffix;
    return opts;
  }

  createDefault(overrides = {}) {
    return createDefault({
      dataDir: this.dataDir,
      rootInstallDir: this.rootInstallDir,
      workbuddyConfigFile: this.workbuddyConfigFile,
      workbuddySettingsFile: this.workbuddySettingsFile,
      workbuddyTargetFile: this.workbuddyTargetFile,
      quarantineDir: this.quarantineDir,
      ...overrides,
    });
  }

  read() {
    let text = '';
    try {
      text = this.fs.readFileSync(this.configFile, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return this.createDefault();
      throw makeFreezeError('FREEZE_CONFIG_READ_FAILED', 500, `读取版本保护配置失败: ${error.message}`);
    }
    try {
      return normalizeConfig(JSON.parse(text), {
        dataDir: this.dataDir,
        rootInstallDir: this.rootInstallDir,
        workbuddyConfigFile: this.workbuddyConfigFile,
        workbuddySettingsFile: this.workbuddySettingsFile,
        workbuddyTargetFile: this.workbuddyTargetFile,
        quarantineDir: this.quarantineDir,
      });
    } catch (error) {
      throw makeFreezeError('FREEZE_CONFIG_READ_FAILED', 500, `版本保护配置格式无效: ${error.message}`);
    }
  }

  write(config) {
    const normalized = normalizeConfig(config, {
      dataDir: this.dataDir,
      rootInstallDir: this.rootInstallDir,
      workbuddyConfigFile: this.workbuddyConfigFile,
      workbuddySettingsFile: this.workbuddySettingsFile,
      workbuddyTargetFile: this.workbuddyTargetFile,
      quarantineDir: this.quarantineDir,
    });
    try {
      this.fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      replaceFileWithRetry(
        this.configFile,
        JSON.stringify(normalized, null, 2) + '\n',
        0o600,
        this._writeOptions()
      );
    } catch (error) {
      throw makeFreezeError('FREEZE_CONFIG_WRITE_FAILED', 500, `写入版本保护配置失败: ${error.message}`);
    }
    return normalized;
  }

  /** 读取 L1 主锁 app-config.json 最新全文；不存在时返回空对象。 */
  readWorkBuddySettings() {
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.workbuddyConfigFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error && error.code === 'ENOENT') return {};
      throw makeFreezeError('FREEZE_SETTINGS_WRITE_FAILED', 500, `读取 WorkBuddy 配置失败: ${error.message}`);
    }
  }

  /** 原子写 app-config.json 的公共实现：读最新全文 → 浅合并 → 原子替换 → 回读校验。 */
  _applySettingsMutation(mutate, expected) {
    try {
      const dir = path.dirname(this.workbuddyConfigFile);
      this.fs.mkdirSync(dir, { recursive: true });
      const current = this.readWorkBuddySettings();
      const next = { ...current };
      mutate(next);
      // 不修改 app-config.json 的文件权限，沿用 WorkBuddy 自身权限策略
      replaceFileWithRetry(
        this.workbuddyConfigFile,
        JSON.stringify(next, null, 2) + '\n',
        undefined,
        this._writeOptions()
      );
      const verify = this.readWorkBuddySettings();
      for (const key of Object.keys(expected)) {
        if (expected[key] === null || expected[key] === undefined) {
          if (Object.prototype.hasOwnProperty.call(verify, key)) {
            throw makeFreezeError('FREEZE_SETTINGS_WRITE_FAILED', 500, `WorkBuddy 配置回读校验失败：键 ${key} 未删除`);
          }
        } else if (verify[key] !== expected[key]) {
          throw makeFreezeError('FREEZE_SETTINGS_WRITE_FAILED', 500, `WorkBuddy 配置回读校验失败：键 ${key} 值不一致`);
        }
      }
      return verify;
    } catch (error) {
      if (error && error.code && String(error.code).startsWith('FREEZE_')) throw error;
      throw makeFreezeError('FREEZE_SETTINGS_WRITE_FAILED', 500, `写入 WorkBuddy 配置失败: ${error.message}`);
    }
  }

  /** 仅合并白名单键（默认两个官方启动强制更新开关），保留所有其它顶层键。 */
  mergeWorkBuddySettings(values = {}) {
    const allowed = {};
    for (const key of FREEZE_SETTINGS_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(values, key)) continue;
      if (typeof values[key] !== 'boolean') {
        throw makeFreezeError('FREEZE_SETTINGS_WRITE_FAILED', 500, `WorkBuddy 配置键 ${key} 必须是布尔值`);
      }
      allowed[key] = values[key];
    }
    if (!Object.keys(allowed).length) return this.readWorkBuddySettings();
    return this._applySettingsMutation((next) => Object.assign(next, allowed), allowed);
  }

  /** 按备份精确还原：null 表示原键不存在，必须 delete 而非写 true。 */
  restoreWorkBuddySettings(backup) {
    const source = backup && typeof backup === 'object' ? backup : {};
    const expected = {};
    for (const key of FREEZE_SETTINGS_KEYS) {
      const value = source[key];
      expected[key] = typeof value === 'boolean' ? value : null;
    }
    return this._applySettingsMutation((next) => {
      for (const key of FREEZE_SETTINGS_KEYS) {
        if (expected[key] === null) delete next[key];
        else next[key] = expected[key];
      }
    }, expected);
  }

  /** 首次开启前备份两个键的原值（null 表示原键不存在）。 */
  backupWorkBuddySettings() {
    const current = this.readWorkBuddySettings();
    return {
      startupForceAutoUpdate: typeof current.startupForceAutoUpdate === 'boolean'
        ? current.startupForceAutoUpdate : null,
      startupForceAutoUpdateSystemDefault: typeof current.startupForceAutoUpdateSystemDefault === 'boolean'
        ? current.startupForceAutoUpdateSystemDefault : null,
      backedUpAt: nowIso(),
    };
  }

  /** 语义别名：L1 主锁为官方 AppConfigService 的 app-config.json。 */
  readWorkBuddyConfig() { return this.readWorkBuddySettings(); }
  mergeWorkBuddyConfig(values = {}) { return this.mergeWorkBuddySettings(values); }
  restoreWorkBuddyConfig(backup) { return this.restoreWorkBuddySettings(backup); }
  backupWorkBuddyConfig() { return this.backupWorkBuddySettings(); }

  appendEvent(stage, result, message) {
    const config = this.read();
    const event = {
      at: nowIso(),
      stage: redactFreezeText(stage),
      result: redactFreezeText(result),
      message: redactFreezeText(message),
    };
    config.events = [...config.events, event].slice(-MAX_EVENTS);
    this.write(config);
    return event;
  }

  /** 写脱敏日志（2MB 轮转，模式 0o600）。 */
  log(stage, message) {
    const entry = {
      at: nowIso(),
      stage: redactFreezeText(stage),
      message: redactFreezeText(message),
    };
    try {
      this.fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      try {
        if (this.fs.statSync(this.logFile).size > LOG_ROTATE_BYTES) {
          this.fs.renameSync(this.logFile, this.logFile + '.1');
        }
      } catch (_) {}
      this.fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}
    return entry;
  }

  readLogTail(count = 40) {
    try {
      const lines = this.fs.readFileSync(this.logFile, 'utf8').split(/\r?\n/).filter(Boolean);
      return lines.slice(-Math.max(1, Math.min(200, count))).map((line) => redactFreezeText(line));
    } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      return [redactFreezeText(`读取日志失败: ${error.message}`)];
    }
  }
}

module.exports = {
  SCHEMA_VERSION,
  FREEZE_CONFIG_FILE,
  FREEZE_LOG_FILE,
  MAX_EVENTS,
  MAX_EVENT_MESSAGE,
  LOG_ROTATE_BYTES,
  FREEZE_SETTINGS_KEYS,
  FreezeConfigStore,
  createDefault,
  normalizeConfig,
  makeFreezeError,
  redactFreezeText,
  nowIso,
  defaultDataDir,
  defaultRootInstallDir,
  defaultWorkBuddySettingsFile,
  defaultWorkBuddyConfigFile,
  defaultQuarantineDir,
};
