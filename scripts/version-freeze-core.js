'use strict';

/**
 * 版本保护核心服务（L1 主锁 + L2 二进制锁定 + L3 手动隔离 + 巡检状态机）。
 *
 * 关键不变量：
 * - L1 主锁只写 ~/.workbuddy/app/app-config.json 的两个官方开关键（官方 AppConfigService
 *   的 config:get/config:set 权威文件），以及 %APPDATA%\WorkDaddy\ 下的文件；
 * - 官方安装目录签名文件永远只读观测；
 * - 暂存更新仅 rename/move 到隔离目录，绝不 delete；
 * - 任何日志、状态与诊断输出均经过脱敏。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const plat = require('./platform.js');
const {
  FreezeConfigStore,
  FREEZE_SETTINGS_KEYS,
  makeFreezeError,
  redactFreezeText,
  nowIso,
} = require('./version-freeze-config.js');
const detector = require('./version-freeze-detector.js');
const { buildPinnedOfficialTarget, writeWorkBuddyTarget, removeWorkBuddyTarget } = require('./workbuddy-target.js');

const PATROL_INTERVAL_MS = 60 * 1000;
const RESTORE_CONFLICT_CHECK_MS = 5000;
const DEFAULT_CDP_PORT = 9222;

function readCdpPort(dataDir, fileSystem = fs) {
  try {
    const parsed = JSON.parse(fileSystem.readFileSync(path.join(dataDir, 'cdp-port.json'), 'utf8'));
    const port = Number(parsed && parsed.port);
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
  } catch (_) {}
  return DEFAULT_CDP_PORT;
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function copyDirectoryRecursive(source, destination, fileSystem) {
  fileSystem.mkdirSync(destination, { recursive: true });
  for (const entry of fileSystem.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyDirectoryRecursive(from, to, fileSystem);
    else if (entry.isFile()) fileSystem.copyFileSync(from, to);
    else if (entry.isSymbolicLink()) {
      try { fileSystem.symlinkSync(fileSystem.readlinkSync(from), to); } catch (_) {}
    }
  }
}

function moveWithFallback(source, destination, fileSystem) {
  fileSystem.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fileSystem.renameSync(source, destination);
    return;
  } catch (error) {
    if (!error || !['EXDEV', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    const stat = fileSystem.lstatSync(source);
    if (stat.isDirectory()) copyDirectoryRecursive(source, destination, fileSystem);
    else fileSystem.copyFileSync(source, destination);
    fileSystem.rmSync(source, { recursive: true, force: true });
  }
}

function breachForCode(code, detail = '') {
  const table = {
    'settings-drift': {
      message: '启动强制更新开关被外部覆盖或重放失败',
      actions: ['重新应用冻结', '查看诊断'],
    },
    'target-drift': {
      message: '锁定目标写入失败或仍与期望不一致',
      actions: ['重新应用冻结', '查看诊断'],
    },
    'root-pointer-flipped': {
      message: '官方安装根指针已翻转到新版本',
      actions: ['重新应用冻结', '清理暂存更新', '查看诊断'],
    },
    'staged-update-found': {
      message: '检测到已下载或已解压的暂存更新',
      actions: ['清理暂存更新', '查看诊断'],
    },
    'version-mismatch': {
      message: '当前运行版本与锁定版本不一致',
      actions: ['重新应用冻结', '查看诊断'],
    },
    'update-log-hit': {
      message: '官方更新日志出现强制更新命中记录',
      actions: ['重新应用冻结', '清理暂存更新', '查看诊断'],
    },
    'FREEZE_RESTORE_CONFLICT': {
      message: '关闭版本保护后配置被外部重新覆盖',
      actions: ['重新应用冻结', '查看诊断'],
    },
  };
  const entry = table[code] || { message: '版本保护状态异常', actions: ['重新应用冻结', '查看诊断'] };
  return {
    code,
    message: entry.message,
    at: nowIso(),
    detail: redactFreezeText(detail),
    actions: [...entry.actions],
  };
}

/** 核心服务：负责原子 I/O、备份/还原、巡检状态机与隔离。 */
class FreezeCore {
  constructor(options = {}) {
    this.fs = options.fs || fs;
    this.platform = options.platform || process.platform;
    this.profileId = options.profileId || 'workbuddy-cn';
    this.store = options.store || new FreezeConfigStore({
      ...options,
      fs: this.fs,
      platform: this.platform,
    });
    this.dataDir = this.store.dataDir;
    this.rootInstallDir = options.rootInstallDir || this.store.rootInstallDir;
    this.cdpPort = Number(options.cdpPort) || readCdpPort(this.dataDir, this.fs);
    this.tempDir = options.tempDir || (this.platform === 'win32'
      ? (process.env.TEMP || path.join(plat.home, 'AppData', 'Local', 'Temp'))
      : os.tmpdir());
    this.updateLogRoot = options.updateLogRoot || path.join(plat.home, '.workbuddy', 'logs', 'update');
    this.detector = options.detector || detector;
    this.apiFetch = options.apiFetch || null;
    this.lastObserved = { runningVersion: '', runningBinary: '', cdpAvailable: false, at: 0 };
    this.lastStatus = 'disabled';
  }

  log(stage, message) {
    this.store.log(stage, message);
  }

  /** 构建版本化锁定二进制路径并校验目录完整性/逃逸。 */
  buildPinnedBinary(version) {
    if (!detector.isValidVersion(version)) {
      throw makeFreezeError('FREEZE_INVALID_VERSION', 400, `锁定版本格式无效: ${version}`);
    }
    const versionsRoot = path.join(this.rootInstallDir, 'versions');
    const binary = path.join(versionsRoot, version, 'WorkBuddy-app.exe');
    const normalized = path.normalize(binary);
    const relative = path.relative(versionsRoot, normalized);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw makeFreezeError('FREEZE_TARGET_MISSING', 422, '锁定二进制路径逃逸版本目录');
    }
    if (normalized.split(/[\\/]+/).filter(Boolean).includes('..')) {
      throw makeFreezeError('FREEZE_TARGET_MISSING', 422, '锁定二进制路径包含非法段');
    }
    const versionDir = path.dirname(normalized);
    let stat = null;
    try { stat = this.fs.statSync(normalized); } catch (_) {}
    if (!stat || !stat.isFile()) {
      throw makeFreezeError('FREEZE_TARGET_MISSING', 422, `未找到锁定版本二进制: ${redactFreezeText(binary)}`);
    }
    const layoutComplete = path.join(versionDir, '.versioned-layout-complete.json');
    const appAsar = path.join(versionDir, 'resources', 'app.asar');
    let markerOk = false;
    try { markerOk = this.fs.existsSync(layoutComplete) || this.fs.existsSync(appAsar); } catch (_) {}
    if (!markerOk) {
      throw makeFreezeError('FREEZE_TARGET_MISSING', 422, `锁定版本目录资源不完整: ${version}`);
    }
    return normalized;
  }

  /** 按当前平台构造合法的官方锁定 target（clientType=official，lockVersion=false）。 */
  buildPinnedTarget(config) {
    const version = config.lockedVersion;
    const binary = config.lockedBinary || this.buildPinnedBinary(version);
    return buildPinnedOfficialTarget({
      binary,
      version,
      profileId: this.profileId,
      cdpPort: this.cdpPort,
      platform: this.platform,
    });
  }

  /** 从现有版本目录/root 指针推断当前实际可用版本（不硬编码 5.13.2）。 */
  inferLocalVersion(config = {}) {
    if (detector.isValidVersion(config.lockedVersion) && config.lockedBinary && this.fs.existsSync(config.lockedBinary)) {
      return config.lockedVersion;
    }
    const pointer = this.detector.detectRootPointer(this.rootInstallDir, { fs: this.fs });
    const versionsRoot = path.join(this.rootInstallDir, 'versions');
    let complete = [];
    try {
      complete = this.fs.readdirSync(versionsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && detector.isValidVersion(e.name))
        .map((e) => e.name)
        .filter((version) => {
          const dir = path.join(versionsRoot, version);
          return this.fs.existsSync(path.join(dir, 'WorkBuddy-app.exe')) &&
            (this.fs.existsSync(path.join(dir, '.versioned-layout-complete.json')) ||
              this.fs.existsSync(path.join(dir, 'resources', 'app.asar')));
        })
        .sort(detector.compareVersions);
    } catch (_) {}
    const supported = complete.filter((v) => detector.isSupportedVersion(v));
    if (supported.length) return supported[supported.length - 1];
    if (complete.length) return complete[complete.length - 1];
    if (detector.isSupportedVersion(pointer.previousVersion)) return pointer.previousVersion;
    if (detector.isSupportedVersion(pointer.version)) return pointer.version;
    return '';
  }

  _readRawTarget() {
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.store.workbuddyTargetFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  _backupTarget(config) {
    if (config.workbuddyTargetBackup && config.workbuddyTargetBackup.backedUpAt) return config;
    const content = this._readRawTarget();
    config.workbuddyTargetBackup = {
      filePresent: !!content,
      content,
      backedUpAt: nowIso(),
    };
    return config;
  }

  _writePinnedTarget(config) {
    try {
      const target = this.buildPinnedTarget(config);
      writeWorkBuddyTarget({
        dataDir: this.dataDir,
        profileId: this.profileId,
        target,
        platform: this.platform,
      });
    } catch (error) {
      throw makeFreezeError('FREEZE_TARGET_WRITE_FAILED', 500, `写入锁定目标失败: ${error.message}`);
    }
  }

  /** 回滚 L2 锁定目标到本次应用前的快照（失败仅记日志，不掩盖原始异常）。 */
  _rollbackTarget(config) {
    try {
      const backup = config.workbuddyTargetBackup || { filePresent: false, content: null };
      if (backup.filePresent && backup.content) {
        writeWorkBuddyTarget({
          dataDir: this.dataDir,
          profileId: this.profileId,
          target: backup.content,
          platform: this.platform,
        });
      } else {
        removeWorkBuddyTarget({ dataDir: this.dataDir });
      }
    } catch (error) {
      this.log('apply rollback failed', `target: ${error.message}`);
    }
  }

  /**
   * 应用冻结：L2 目标锁定 + L1 原子合并 + 备份。
   * fail-closed：先写决定性 L2，再写 L1，最后落盘 enabled=true；
   * 任一环节失败均回滚已完成副作用，绝不把 enabled=true 落盘或留下半冻结状态。
   */
  applyFreeze(options = {}) {
    const config = this.store.read();
    const version = options.lockedVersion || config.lockedVersion ||
      options.runningVersion || this.inferLocalVersion(config);
    if (!detector.isValidVersion(version)) {
      throw makeFreezeError('FREEZE_INVALID_VERSION', 400, `无法确定可锁定的运行版本: ${redactFreezeText(version || '(空)')}`);
    }
    const binary = this.buildPinnedBinary(version);
    // 1.2.25 迁移：旧 SSOT 的 workbuddySettingsBackup 来自 settings.json，而 L1 主锁
    // 已改为 app-config.json；首次写主锁前必须按 app-config.json 实际原值重建备份，
    // 避免关闭保护时把 settings.json 的旧值误写进 app-config.json。
    if (!config.workbuddyConfigFile || !config.workbuddySettingsBackup || !config.workbuddySettingsBackup.backedUpAt) {
      config.workbuddySettingsBackup = this.store.backupWorkBuddyConfig();
      config.workbuddyConfigFile = this.store.workbuddyConfigFile;
    }
    this._backupTarget(config);
    const settingsBackup = { ...config.workbuddySettingsBackup };

    config.lockedVersion = version;
    config.lockedBinary = binary;
    config.workbuddyConfigFile = this.store.workbuddyConfigFile;
    config.workbuddySettingsFile = this.store.workbuddySettingsFile;
    config.workbuddyTargetFile = this.store.workbuddyTargetFile;
    config.rootInstallDir = this.rootInstallDir;
    config.quarantineDir = this.store.quarantineDir;
    config.enabled = true;
    if (options.autoEnable && !config.autoEnabledAt) config.autoEnabledAt = nowIso();
    config.lastAppliedAt = nowIso();
    config.lastVerifiedAt = nowIso();
    config.lastBreach = null;

    // 1) L2 决定性强锁：失败时 L1/config 均未改动
    try {
      this._writePinnedTarget(config);
    } catch (error) {
      this.store.appendEvent('apply', 'failed', error.message);
      this.log('apply failed', `target pin failed: ${error.message}`);
      throw error;
    }
    // 2) L1 主锁：失败时回滚 L2，config 未落盘
    try {
      this.store.mergeWorkBuddySettings({
        startupForceAutoUpdate: false,
        startupForceAutoUpdateSystemDefault: false,
      });
    } catch (error) {
      this._rollbackTarget(config);
      this.store.appendEvent('apply', 'failed', error.message);
      this.log('apply failed', `settings merge failed: ${error.message}`);
      throw error;
    }
    // 3) SSOT 落盘：失败时回滚 L1 与 L2
    try {
      this.store.write(config);
    } catch (error) {
      this._rollbackTarget(config);
      try { this.store.restoreWorkBuddySettings(settingsBackup); } catch (_) {}
      this.log('apply failed', `config write failed: ${error.message}`);
      throw error;
    }
    this.store.appendEvent('apply', 'ok', `版本保护已生效：锁定 ${version}`);
    this.log('apply ok', `settings merge ok; target pinned ${binary}`);
    this.lastStatus = 'active';
    return this.getStatus();
  }

  /** 关闭冻结：按备份精确还原 L1/L2，并可选延迟 5s 校验还原冲突。 */
  async restoreFreeze(options = {}) {
    const config = this.store.read();
    const expected = {};
    for (const key of FREEZE_SETTINGS_KEYS) {
      const value = config.workbuddySettingsBackup && config.workbuddySettingsBackup[key];
      expected[key] = typeof value === 'boolean' ? value : null;
    }
    try {
      this.store.restoreWorkBuddySettings(config.workbuddySettingsBackup);
    } catch (error) {
      this.store.appendEvent('restore', 'failed', error.message);
      this.log('restore settings failed', error.message);
      throw error;
    }
    try {
      const backup = config.workbuddyTargetBackup || { filePresent: false, content: null };
      if (backup.filePresent && backup.content) {
        writeWorkBuddyTarget({
          dataDir: this.dataDir,
          profileId: this.profileId,
          target: backup.content,
          platform: this.platform,
        });
      } else {
        removeWorkBuddyTarget({ dataDir: this.dataDir });
      }
    } catch (error) {
      const wrapped = makeFreezeError('FREEZE_TARGET_WRITE_FAILED', 500, `还原锁定目标失败: ${error.message}`);
      this.store.appendEvent('restore', 'failed', wrapped.message);
      this.log('restore target failed', wrapped.message);
      throw wrapped;
    }
    config.enabled = false;
    config.lastBreach = null;
    config.lastVerifiedAt = nowIso();
    this.store.write(config);
    this.store.appendEvent('restore', 'ok', '版本保护已关闭，已还原原配置');
    this.log('restore ok', 'settings restored; target restored');

    if (options.verifyAfterMs !== 0) {
      const delay = Number.isFinite(Number(options.verifyAfterMs))
        ? Number(options.verifyAfterMs) : RESTORE_CONFLICT_CHECK_MS;
      await sleep(delay);
      const current = this.store.readWorkBuddySettings();
      const conflicted = FREEZE_SETTINGS_KEYS.some((key) =>
        expected[key] === null
          ? Object.prototype.hasOwnProperty.call(current, key)
          : current[key] !== expected[key]
      );
      if (conflicted) {
        const breach = breachForCode('FREEZE_RESTORE_CONFLICT', '关闭后 5s 内 WorkBuddy 重新写入了启动强制更新开关');
        const latest = this.store.read();
        latest.lastBreach = breach;
        this.store.write(latest);
        this.store.appendEvent('restore', 'conflict', breach.message);
        this.log('restore conflict', breach.detail);
        throw makeFreezeError('FREEZE_RESTORE_CONFLICT', 409, `${breach.message}：请重新应用冻结或手工检查 ~/.workbuddy/app/app-config.json`);
      }
    }
    this.lastStatus = 'disabled';
    return this.getStatus();
  }

  /** 60s 巡检：期望值 vs 实际值收敛，输出 active / degraded / breached。 */
  patrol(options = {}) {
    const config = this.store.read();
    if (!config.enabled) {
      this.lastStatus = 'disabled';
      return this.getStatus();
    }
    let replayedSettings = false;
    let replayedTarget = false;
    let settingsReplayFailed = false;
    let targetReplayFailed = false;
    const currentSettings = this.store.readWorkBuddySettings();
    if (currentSettings.startupForceAutoUpdate !== false ||
        currentSettings.startupForceAutoUpdateSystemDefault !== false) {
      try {
        this.store.mergeWorkBuddySettings({
          startupForceAutoUpdate: false,
          startupForceAutoUpdateSystemDefault: false,
        });
        replayedSettings = true;
        this.store.appendEvent('patrol', 'replay', '检测到启动强制更新开关漂移，已重放 L1 写入');
        this.log('patrol replay', 'settings-drift');
      } catch (error) {
        settingsReplayFailed = true;
        this.log('patrol replay failed', `settings-drift: ${error.message}`);
      }
    }
    const rawTarget = this._readRawTarget();
    if (!rawTarget || rawTarget.binary !== config.lockedBinary) {
      try {
        this._writePinnedTarget(config);
        replayedTarget = true;
        this.store.appendEvent('patrol', 'replay', '检测到锁定目标漂移，已重放 L2 写入');
        this.log('patrol replay', 'target-drift');
      } catch (error) {
        targetReplayFailed = true;
        this.log('patrol replay failed', `target-drift: ${error.message}`);
      }
    }

    // 重放后回读确认：失败或回读不一致都必须进入 breach，禁止静默报 active
    let settingsStillDrifted = settingsReplayFailed;
    if (!settingsStillDrifted) {
      try {
        const verified = this.store.readWorkBuddySettings();
        settingsStillDrifted = verified.startupForceAutoUpdate !== false ||
          verified.startupForceAutoUpdateSystemDefault !== false;
      } catch (_) {
        settingsStillDrifted = true;
      }
    }
    const verifiedTarget = this._readRawTarget();
    const targetStillDrifted = targetReplayFailed || !verifiedTarget || verifiedTarget.binary !== config.lockedBinary;

    const observed = options.runningVersion || this.lastObserved.runningVersion ||
      this.inferLocalVersion(config);
    const rootPointer = this.detector.detectRootPointer(this.rootInstallDir, { fs: this.fs });
    const staged = this.detector.detectStagedUpdates(this.rootInstallDir, this.tempDir, config.lockedVersion, {
      fs: this.fs,
      runningBinary: config.lockedBinary,
    });
    const since = config.lastAppliedAt ? (Date.parse(config.lastAppliedAt) - 5000) : 0;
    const logHits = this.detector.parseUpdateLog(this.updateLogRoot, since, { fs: this.fs });
    const alertHits = logHits.filter((hit) => hit.level === 'alert');

    let breach = null;
    let status = 'active';
    if (settingsStillDrifted) {
      breach = breachForCode('settings-drift', 'L1 开关重放失败或回读仍不一致，官方启动强制更新可能未被关闭');
      status = 'breached';
    } else if (targetStillDrifted) {
      breach = breachForCode('target-drift', 'L2 锁定目标写入失败或回读仍与期望二进制不一致');
      status = 'breached';
    } else if (observed && detector.isValidVersion(observed) && observed !== config.lockedVersion) {
      breach = breachForCode('version-mismatch', `运行版本 ${observed} != 锁定版本 ${config.lockedVersion}`);
      status = 'breached';
    } else if (rootPointer.version && detector.compareVersions(rootPointer.version, config.lockedVersion) > 0) {
      breach = breachForCode('root-pointer-flipped', `根指针 ${rootPointer.version} 高于锁定版本 ${config.lockedVersion}（L2 仍锁定运行版本）`);
      status = 'breached';
    } else if (alertHits.length) {
      breach = breachForCode('update-log-hit', `命中 ${alertHits[0].keyword}`);
      status = 'breached';
    } else if (staged.length) {
      breach = breachForCode('staged-update-found', `发现 ${staged.length} 项暂存更新（未自动删除）`);
      status = 'degraded';
    }

    // 重读再写：避免覆盖上面 appendEvent 已写入的重放事件
    const latest = this.store.read();
    latest.lastBreach = breach;
    if (status === 'active') latest.lastVerifiedAt = nowIso();
    this.store.write(latest);
    if (breach) {
      this.store.appendEvent('patrol', status, `${breach.code}: ${breach.message}`);
      this.log(`breach ${breach.code}`, breach.detail);
    } else if (replayedSettings || replayedTarget) {
      this.log('patrol replay ok', `settings=${replayedSettings} target=${replayedTarget}`);
    } else {
      this.log('patrol ok', `lock=${config.lockedVersion}`);
    }
    this.lastStatus = status;
    return this.getStatus({ runningVersion: observed });
  }

  /** 异步刷新 CDP 运行版本观测（不写任何文件）。 */
  async refreshObservation() {
    try {
      const observed = await this.detector.detectRunningWorkBuddy({ appPath: '', cdp: { port: this.cdpPort } }, {
        cdpPort: this.cdpPort,
      });
      this.lastObserved = {
        // CDP 不可用时清空旧观测，避免 patrol 用过期版本误报 version-mismatch
        runningVersion: observed.cdpAvailable ? (observed.version || '') : '',
        runningBinary: observed.cdpAvailable ? (observed.binary || '') : '',
        cdpAvailable: !!observed.cdpAvailable,
        at: Date.now(),
      };
    } catch (_) {
      this.lastObserved = { runningVersion: '', runningBinary: '', cdpAvailable: false, at: Date.now() };
    }
    return this.lastObserved;
  }

  /** 手动隔离暂存更新：仅 move，不 delete；需 confirm=true。 */
  quarantineStaged(confirm) {
    if (confirm !== true) {
      throw makeFreezeError('FREEZE_CONFIRM_REQUIRED', 409, '隔离暂存更新需要显式确认 confirm=true');
    }
    const config = this.store.read();
    const versionsRoot = path.join(this.rootInstallDir, 'versions');
    const zipRoot = path.join(this.tempDir, 'workbuddy-update-x64-workbuddy', 'versioned-x64');
    const allowedRoots = [versionsRoot, zipRoot];
    const staged = this.detector.detectStagedUpdates(this.rootInstallDir, this.tempDir, config.lockedVersion, {
      fs: this.fs,
      runningBinary: config.lockedBinary,
    }).filter((item) => item.safeToQuarantine);
    const stamp = nowIso().replace(/[:.]/g, '-');
    const quarantineDir = path.join(config.quarantineDir, stamp);
    const moved = [];
    const failed = [];
    let permissionDenied = false;

    for (const item of staged) {
      try {
        this.detector.assertSafeQuarantinePathOrThrow(item.path, allowedRoots, {
          fs: this.fs,
          rootInstallDir: this.rootInstallDir,
          versionsRoot,
          lockedVersion: config.lockedVersion,
          runningBinary: config.lockedBinary,
        });
        const rel = path.relative(allowedRoots[0], item.path).startsWith('..')
          ? path.relative(zipRoot, item.path) : path.relative(versionsRoot, item.path);
        const destination = path.join(quarantineDir, item.type === 'zip' ? 'versioned-x64' : 'versions', rel);
        moveWithFallback(item.path, destination, this.fs);
        moved.push(item.path);
        this.log('quarantine moved', `${item.type} ${item.version} -> ${destination}`);
      } catch (error) {
        const code = error && error.code;
        if (['EPERM', 'EACCES'].includes(code)) permissionDenied = true;
        const occupied = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EWINLOCK'].includes(code);
        const reason = occupied
          ? '文件被官方更新进程占用，重启 WorkBuddy 使冻结生效后可再次点击「清理暂存更新」重试（不会删除文件）'
          : redactFreezeText(error.message);
        failed.push({
          path: redactFreezeText(item.path),
          code: redactFreezeText(code || 'UNKNOWN'),
          error: redactFreezeText(error.message),
          reason,
        });
        this.log('quarantine failed', `${item.type} ${item.version}: ${error.message} (${code || 'UNKNOWN'})`);
      }
    }
    const failedSummary = failed.length
      ? '；失败明细：' + failed.map((f) => `${f.path}（${f.code}：${f.reason}）`).join(' | ')
      : '';
    this.store.appendEvent('quarantine', moved.length ? 'ok' : 'failed',
      `暂存更新隔离完成：moved=${moved.length} failed=${failed.length}${failedSummary}`);
    if (moved.length === 0 && failed.length > 0) {
      // 中文处置指引放在消息前部，避免 300 字脱敏截断丢失关键提示；
      // 同时在异常对象上携带结构化 failed 明细供 API 与面板展示。
      const first = failed[0];
      const hint = first.reason || '请检查文件占用后重试（不会删除文件）';
      const message = `暂存更新隔离失败（已隔离 0，失败 ${failed.length}）：${hint}；` +
        `失败项：${first.path}（${first.code}：${first.error}）`;
      throw makeFreezeError(
        permissionDenied ? 'FREEZE_PERMISSION_DENIED' : 'FREEZE_QUARANTINE_FAILED',
        permissionDenied ? 403 : 500,
        message,
        { failed, moved, quarantineDir }
      );
    }
    return { moved, failed, quarantineDir };
  }

  /** 组装面板状态（settings 仅包含两个布尔键，防止泄露其它配置项）。 */
  getStatus(options = {}) {
    const config = this.store.read();
    const rawSettings = this.store.readWorkBuddySettings();
    const settings = {
      startupForceAutoUpdate: rawSettings.startupForceAutoUpdate === true,
      startupForceAutoUpdateSystemDefault: rawSettings.startupForceAutoUpdateSystemDefault === true,
    };
    const settingsOk = !config.enabled || (settings.startupForceAutoUpdate === false &&
      settings.startupForceAutoUpdateSystemDefault === false);
    const rootPointer = this.detector.detectRootPointer(this.rootInstallDir, { fs: this.fs });
    const stagedUpdates = config.enabled
      ? this.detector.detectStagedUpdates(this.rootInstallDir, this.tempDir, config.lockedVersion, {
        fs: this.fs,
        runningBinary: config.lockedBinary,
      })
      : [];
    const runningVersion = options.runningVersion || this.lastObserved.runningVersion ||
      (config.lockedBinary && this.fs.existsSync(config.lockedBinary) ? config.lockedVersion : '');
    const status = config.enabled ? (this.lastStatus === 'disabled' ? 'active' : this.lastStatus) : 'disabled';
    const recommendedActions = config.enabled
      ? (config.lastBreach ? [...config.lastBreach.actions] :
        (stagedUpdates.length ? ['清理暂存更新', '查看诊断'] : []))
      : [];
    return {
      enabled: config.enabled,
      status,
      lockedVersion: config.lockedVersion,
      lockedBinary: config.lockedBinary,
      runningVersion,
      runningBinary: config.lockedBinary || '',
      rootPointerVersion: rootPointer.version,
      settingsOk,
      settings,
      stagedUpdates,
      lastBreach: config.lastBreach,
      lastAppliedAt: config.lastAppliedAt,
      lastVerifiedAt: config.lastVerifiedAt,
      logFile: this.store.logFile,
      recommendedActions,
    };
  }

  getDiagnostics() {
    const status = this.getStatus();
    return {
      logFile: this.store.logFile,
      logTail: this.store.readLogTail(40),
      updateLogHits: this.detector.parseUpdateLog(this.updateLogRoot, 0, { fs: this.fs }),
      status,
    };
  }

  isEnabled() {
    return this.store.read().enabled === true;
  }
}

function createFreezeCore(options = {}) {
  return new FreezeCore(options);
}

/**
 * 启动前置钩子：早于 ensureDaemonNative / findWorkBuddyNative / findWorkBuddy 调用。
 * 任何异常都被降级为日志 + 返回对象，绝不阻断 WorkDaddy 启动。
 */
async function applyFreezeBeforeLaunch(options = {}) {
  const core = createFreezeCore(options);
  try {
    await core.refreshObservation();
    const pointer = core.detector.detectRootPointer(core.rootInstallDir, { fs: core.fs });
    const config = core.store.read();
    if (!config.enabled && !config.autoEnabledAt) {
      const candidate = core.lastObserved.runningVersion || pointer.version || '';
      const autoVersion = detector.isSupportedVersion(candidate) ? candidate
        : (detector.isSupportedVersion(pointer.previousVersion) ? pointer.previousVersion : '');
      if (autoVersion) {
        const status = core.applyFreeze({
          lockedVersion: autoVersion,
          runningVersion: core.lastObserved.runningVersion,
          autoEnable: true,
        });
        return {
          enabled: true,
          lockedVersion: status.lockedVersion,
          lockedBinary: status.lockedBinary,
          settingsOk: status.settingsOk,
          message: '版本保护已生效',
        };
      }
      core.store.log('auto-enable skip', `当前版本 ${candidate || '未知'} 不属于 5.13.x，默认不自动开启`);
      return { enabled: false, reason: 'unsupported-version', message: '版本保护未自动开启' };
    }
    if (config.enabled) {
      const status = core.applyFreeze({
        lockedVersion: config.lockedVersion,
        runningVersion: core.lastObserved.runningVersion,
      });
      return {
        enabled: true,
        lockedVersion: status.lockedVersion,
        lockedBinary: status.lockedBinary,
        settingsOk: status.settingsOk,
        message: '版本保护已生效',
      };
    }
    return { enabled: false, reason: 'disabled', message: '版本保护未开启' };
  } catch (error) {
    core.store.log('apply failed', redactFreezeText(error.message));
    return { enabled: false, error: redactFreezeText(error.message), message: '版本保护应用失败，已降级继续启动' };
  }
}

function logFreezeState(state, log = () => {}) {
  if (!state) return;
  if (state.enabled) {
    log(`版本保护已生效：锁定 ${state.lockedVersion}，binary=${state.lockedBinary}`);
  } else if (state.error) {
    log(`版本保护前置应用失败（已降级继续启动）: ${redactFreezeText(state.error)}`);
  } else if (state.reason === 'unsupported-version') {
    log('版本保护未自动开启：当前版本不属于 5.13.x，可在关于页手动开启');
  }
}

module.exports = {
  PATROL_INTERVAL_MS,
  RESTORE_CONFLICT_CHECK_MS,
  DEFAULT_CDP_PORT,
  FreezeCore,
  createFreezeCore,
  applyFreezeBeforeLaunch,
  logFreezeState,
  breachForCode,
  readCdpPort,
};
