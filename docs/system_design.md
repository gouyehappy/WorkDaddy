# 系统架构设计 + 任务分解：WorkDaddy「版本保护 / 关闭更新推送」

| 项 | 内容 |
|---|---|
| 文档版本 | 1.0（基于已验证运行时事实，不含臆造开关） |
| 适用仓库 | `E:/phenixanworkspaces/gitprojects/WorkDaddy`（WorkDaddy 1.2.23） |
| 上游 PRD | `.workbuddy/sop/prd-freeze-update.md` |
| 架构师 | 高见远（Gao）· Architect |
| 技术栈 | Node.js（`scripts/daemon.js` / `scripts/win-launcher.js` / `scripts/workbuddy-target.js`）+ CDP 注入原生 DOM UI（`scripts/inject.js`）+ Go 原生（`scripts/windows-native/main.go`）；**0 新增第三方依赖** |
| 输出语言 | 简体中文 |

---

## Part A：系统设计

### 1. Implementation Approach（实现方案与关键决策）

#### 1.1 核心技术难点

1. **官方更新链路有两条独立触发路径，且只有一条受 `startupForceAutoUpdate` 控制**
   - 实测 5.13.2 `app.asar`：`resolveStartupForceAutoPreference` 优先级为 `userSetting > remoteFeature > cachedSystemDefault > productBase > hardcoded true`。写入 `userSetting=false` 可确定性地使 `runStartupForceAutoUpdate` 走 `startup-auto-update-disabled` 早退，**挡住 `checkStartupForceAutoUpdate`**（即 2026-12-25 16:42 / 16:53 两次 `HIT branch=downloading` 的根因）。
   - 但 `runEarlyForceUpgradeCheck`（启动 10s 后 `checkForceUpgrade()`）与每小时 `checkForUpdates()` + `checkForceUpgrade()` **不受该开关门控**：其直接请求 `buildUpdateFeedUrl()`（`https://copilot.tencent.com/v2/update?...`），命中 force-upgrade 后自动静默下载 → `WorkBuddyUpdateService.exe` 解压至 `versions/5.14.1` → `silently flipping pointer locally`。
   - 结论：**仅写 `settings.json`（PRD Q1 选项 a）不足以可靠冻结，必须叠加启动二进制隔离层。**

2. **安装根指针已翻转，用户下次启动前必须先解耦**
   - 当前机器实测：`D:\software\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe` 正在运行且 CDP 9222 可用；但根 `WorkBuddy.exe` stub、`.stub-schema.json`（`sha256=72a21587…`）、`activation.record`（`WB-ACTIVATION-1 / 2 / pending / 5.14.1 / 5.13.2 / 0`）均已指向 5.14.1；`versions\5.14.1` 已解压完成（8571 文件），`%TEMP%\workbuddy-update-x64-workbuddy\versioned-x64\WorkBuddy-Versioned-5.14.1.47406142.zip`（630MB）仍在，`~/.workbuddy/app/update-attempt.json` 标记 `extract_done`。
   - **不可修改官方签名文件**（stub / `.stub-schema.json` / `activation.record` / `WorkBuddyUpdateService.exe`，R1）。唯一安全且确定性的解法是：**让 WorkDaddy 绕开根 stub，直接启动 `versions\5.13.2\WorkBuddy-app.exe`**。

3. **`~/.workbuddy/settings.json` 的并发写冲突**
   - 实测该文件 44,322 字节、顶层 8 个键（`sandbox` / `autoLaunchDefaultApplied` / `claw` / `officeMarkdownDefaultClaimAttempted` / `officeFileAssociationsRepairMarker` / `enabledPlugins` / `wbs` / `pluginConfigs`），mtime 由 WorkBuddy daemon 在 `product-config-change` 时刷新（2026-12-25 09:01:47Z 与日志 09:01:48Z 相差 1s）。
   - 必须采用「读-合并-原子写-回读校验」，只改两个目标键，绝不整文件覆盖；并在启动前置 + daemon 定时重放。

4. **不引入新框架、不破坏现有门禁**
   - 所有新增逻辑以 `scripts/*.js` CommonJS 模块接入现有链路；`check-build-matrix.js:43-60` 会沿 `daemon.js` / `inject.js` 的 `require()` 递归校验所有传递依赖均登记在 `profiles.js:219-237` 的 `BUILD_RUNTIME_FILES`；`check-release-config.js` 要求 `DAEMON_VERSION` / `DAEMON_BUILD_ID` / `README.md` 三处一致；`check-test-inventory.js` 要求测试文件只能在 `scripts/test/` 顶层。

#### 1.2 Q1 / Q5：分层方案逐层评估与明确结论

| 层 | 手段 | 能否挡住 | 可行性 / 风险 | 结论 |
|---|---|---|---|---|
| **L1** | 原子写 `~/.workbuddy/settings.json` 的 `startupForceAutoUpdate=false` + `startupForceAutoUpdateSystemDefault=false` | ✅ 启动强制更新 `runStartupForceAutoUpdate` / `checkStartupForceAutoUpdate`；❌ 10s `runEarlyForceUpgradeCheck` 与每小时 `checkForceUpgrade` / `checkForUpdates` | 官方配置键、`userSetting` 优先级最高，无需管理员权限；风险：daemon 刷新配置可能覆盖、运行中内存缓存不一定立即重载 | **采用（主锁之一）**，前置生效 + 60s 巡检重放 |
| **L2** | `workbuddy-target.json` 锁定 `binary` 到 `versions\5.13.2\WorkBuddy-app.exe` | ✅ 无论根 stub 指针如何翻转，WorkDaddy 启动/重启/进程边界始终指向 5.13.2，CDP 9222 恒可用 | 已验证全链路兼容（见 1.3）；不触碰任何签名文件；缺陷：用户直接双击官方图标启动仍可能进 5.14.1（由巡检告警覆盖，R4） | **采用（决定性兜底）** |
| **L3** | 检测并手动隔离暂存更新（zip / `versions\5.14.1`） | ⚠️ 不阻止下载，但消除「本地 ready 更新在下次启动被激活」的隐患 | 自动删除 630MB zip 与 8571 文件风险高且不可审计；`activation.record` 为官方签名状态文件不可改 | **采用检测 + 手动移入隔离目录（move，不 delete）**，不自动清理 |
| **L4** | CDP/DOM 侧屏蔽更新弹窗与 WorkDaddy 自身更新推送 | ✅ WorkDaddy 面板红点/更新卡片；⚠️ 官方主进程弹窗仅尽力而为 | 主进程原生弹窗超出 DOM 可达范围，不能作为阻断下载/激活的手段 | **采用（UX 层）**：冻结期间关闭 WorkDaddy 6h 定时更新检查与面板推送，保留显式手动检查 |
| **L5** | Windows 防火墙封 `copilot.tencent.com` / `www.workbuddy.cn` 或安装目录只读 ACL | ✅ 粗暴阻断 | 与登录、积分、签到、模型 API 共用域名；需管理员权限；破坏官方自修复与签名校验；违反 R1 | **明确不采用** |

> **推荐主方案 = L1 + L2 双主锁 + L3 检测/手动隔离 + L4 推送屏蔽 + 兜底巡检告警（Q6）**。
> 核心设计哲学：**L1 减少触发概率，L2 保证结果确定性**——即使官方服务端下发 forceUpgrade 并成功翻转根 stub（R2），WorkDaddy 仍通过 L2 启动 5.13.2 并给出明确告警，而不是静默失效或假装成功。

#### 1.3 关键评估：`workbuddy-target.json` 指向 `versions\5.13.2\WorkBuddy-app.exe` 的安全性

| 组件 | 现有实现 | 结论 |
|---|---|---|
| `scripts/workbuddy-target.js:70-125` `validateTarget()` | 仅要求 `binary` 绝对路径、`processNames` 包含 `basename(binary)`、版本号数字格式；`lockVersion` 恒被强制为 `false`（不阻塞启动） | ✅ 天然接受 `WorkBuddy-app.exe`；但 `:303-325 buildOfficialTargetFromBinary()` 与 `:424-435 configureFromInstaller()` 硬要求 `WorkBuddy.exe`，需新增专用 `buildPinnedOfficialTarget()`，**不放宽安装器通用校验** |
| `scripts/profiles.js:119-150` `applyWorkBuddyTarget()` | `official` 分支设置 `appPath=target.binary`、`binaryNames=target.processNames`、`configuredTarget=true`、`customTarget=false`、`targetVersion=target.version` | ✅ 自动生效，无需改动；`customTarget` 保持 `false`，`cdp-targets.js:34` `APP_CN_WIN` 正则 `/WorkBuddy\/(?:versions\/|resources\/)/i` 仍命中 |
| `scripts/win-launcher.js:1357-1455` `findWorkBuddyNative()` | `add(PROFILE.appPath,'explicit')` 首位；`PROFILE_BINARY_NAMES` 变为 `{'workbuddy-app.exe'}`；`PROFILE.configuredTarget` 把候选限制在 `dirname(PROFILE.appPath)` 同目录 | ✅ 兼容；`:587-689 findWorkBuddy()` 与 `:1144 launchWorkBuddy()` 同样走 `PROFILE.appPath` / `PROFILE_BINARY_NAMES`，`cwd=dirname(wb)` 即 `versions\5.13.2`，资源定位正确 |
| `scripts/windows-native/main.go:541-582` `configuredTarget()` + `:624-638` `workBuddyImage()` | 接受任意 `.exe` 文件名（需在 `ProcessNames` 中），`workBuddyImage` 返回 `ProcessNames[0]`；`--target-info` / `--check-workbuddy` / `--list-workbuddy` / `--terminate-workbuddy` 均基于该结构 | ✅ **Go 侧无需改动、无需重编原生 EXE**；进程边界自动隔离到 `WorkBuddy-app.exe`，不会误杀其他版本进程 |
| 官方签名文件 | stub / `.stub-schema.json` / `activation.record` / `WorkBuddyUpdateService.exe` | ✅ 全程只读观测，绝不写入或删除 |

**启动前一次性处置（当前机器，交付时执行）**：开启版本保护后，`version-freeze-core` 自动探测 `versions\5.13.2\WorkBuddy-app.exe` 存在且其 `.versioned-layout-complete.json` 与 `resources\app.asar` 完整，写入 `workbuddy-target.json` 指向该二进制；同时原子写 L1 两个键。**在该状态生效前，不要通过根 `WorkBuddy.exe` stub 启动 WorkBuddy。**

#### 1.4 Q2–Q7 默认策略裁定

| 问题 | 裁定 |
|---|---|
| **Q1** 冻结范围 | **全局关闭更新推送**：同时关闭 5.13.2 的启动强制更新（L1）与 WorkDaddy 自身 6h 定时更新检查/面板红点（L4）；保留 `/api/update-check?force=1` 显式手动检查（结果仅作诊断展示，不弹更新卡片） |
| **Q2** 是否允许手动升级 | **允许**。关闭开关需二次确认，文案明确「升级至 5.14.1 会因 `--remote-debugging-port` 被剥离导致错误码 3」；关闭即还原 L1/L2 备份原值 |
| **Q3** 锁定范围 | **锁定当前实际可用的运行版本，而非硬编码 5.13.2**。默认策略：检测到 `5.13.x`（含 5.13.2）自动开启并锁定该版本；检测到 `5.14.1+` 不自动开启，仅提示并允许手动指定锁定版本（附 CDP 不可用警告） |
| **Q4** 暂存更新处理 | **仅检测 + 告警 + 手动「清理暂存更新」按钮**（移入 `%APPDATA%\WorkDaddy\freeze-quarantine\<ts>\`，可审计可回退）；**不自动删除用户目录文件**；P2 再评估自动隔离开关 |
| **Q5** 挂钩点 | **不需新增预处理进程**：在 `win-launcher.js:1671 nativeStartupMain()` 与 `:1766 legacy 入口` 的最前面（早于 `ensureDaemonNative` / `findWorkBuddyNative` / `findWorkBuddy`）同步调用 `applyFreezeBeforeLaunch()`；daemon 启动与 60s 巡检负责重放与校验 |
| **Q6** 强制升级失效策略 | **明确告警，不静默假装成功，也不阻止 WorkDaddy 启动**（L2 已保证可用性）。面板在 5s 内显示 `保护异常` 徽章 + 具体环节（设置写入 / 根指针翻转 / 暂存待激活 / 版本漂移）+「重新应用冻结」「清理暂存更新」「查看诊断」 |
| **Q7** 默认开关 | **对 5.13.x 回退用户自动开启**（写 `autoEnabledAt` 与日志）；非 5.13.x 环境默认关闭并提示，不弹窗打断 |

#### 1.5 架构模式

- **纯函数探测层 + 有副作用执行层分离**：`version-freeze-detector.js` 全部纯函数（版本比较、路径白名单、日志关键字解析），便于单元测试；`version-freeze-core.js` 负责原子 I/O、备份/还原、巡检状态机。
- **单一事实源（SSOT）**：`%APPDATA%\WorkDaddy\freeze-update.json` 为 WorkDaddy 侧配置 SSOT；`~/.workbuddy/settings.json` 与 `workbuddy-target.json` 为下游派生状态，每次巡检做「期望值 vs 实际值」收敛。
- **Fail-closed 路径校验**：任何对官方目录的写/移动操作须通过严格路径白名单（安装根下的 `versions\<semver>`、`%TEMP%\workbuddy-update-x64-workbuddy\versioned-x64`），并排除锁定版本与正在运行的进程目录。

---

### 2. File List（按实现顺序排列）

| # | 相对路径 | 新增/修改 | 职责 |
|---|---|---|---|
| 1 | `scripts/version-freeze-config.js` | 新增 | 配置 schema、默认值、原子读写（`replaceFileWithRetry`）、备份/还原、`~/.workbuddy/settings.json` 读-合并-原子写-回读校验 |
| 2 | `scripts/version-freeze-detector.js` | 新增 | 纯函数：运行版本/根指针版本读取、暂存更新探测、官方更新日志关键字解析、白名单校验、版本号比较 |
| 3 | `scripts/version-freeze-core.js` | 新增 | 核心服务：`applyFreeze()` / `restoreFreeze()` / `patrol()` / `quarantineStaged()` / `diagnostics()` / 日志与事件环形缓冲 |
| 4 | `scripts/profiles.js` | 修改 | `BUILD_RUNTIME_FILES` 登记上述 3 个新模块（`:219-237`），满足 `check-build-matrix.js` 传递依赖门禁 |
| 5 | `scripts/test/version-freeze-core.test.js` | 新增 | 配置原子写、备份/还原、settings.json 合并写、版本比较单元测试 |
| 6 | `scripts/workbuddy-target.js` | 修改 | 新增并导出 `buildPinnedOfficialTarget()`，支持 `WorkBuddy-app.exe` 版本化锁定目标；保持 `configureFromInstaller()` 原校验不变 |
| 7 | `scripts/win-launcher.js` | 修改 | `nativeStartupMain()`（`:1671`）与 legacy 入口（`:1766`）最前面调用 `applyFreezeBeforeLaunch()`；保留 `findWorkBuddyNative()` / `launchWorkBuddy()` 原逻辑，仅补日志与降级提示 |
| 8 | `scripts/test/version-freeze-launcher.test.js` | 新增 | 锁定目标校验、启动链前置调用点、Go `configuredTarget` 兼容性断言 |
| 9 | `scripts/daemon.js` | 修改 | `DAEMON_VERSION` → `1.2.24`、`DAEMON_BUILD_ID` → `release-1.2.24-20261225-version-freeze` + 版本注释；注册 5 个 `/api/freeze-*` 路由；60s 巡检定时器；`checkUpdate()`/`updateTimer` 与 `update-download`/`update-apply` 的冻结门控 |
| 10 | `README.md` | 修改 | 同步当前版本与 `DAEMON_BUILD_ID`（`:166-167`、`:124`），补充「版本保护」使用与排障说明 |
| 11 | `scripts/test/version-freeze-api.test.js` | 新增 | API 契约、错误码、鉴权与冻结门控单元测试 |
| 12 | `scripts/inject.js` | 修改 | `buildAboutPane()`（`:10607`）顶部新增「版本保护」卡片（位于 `wbs-update-card` 之前）；绑定开关/二次确认/隔离/诊断；`checkForUpdate()`（`:10755`）尊重 `frozen` |
| 13 | `scripts/test/fixtures/freeze-status.sample.json` | 新增 | UI 单测固定数据（active / degraded / breached / disabled 四种状态） |
| 14 | `scripts/test/version-freeze-ui.test.js` | 新增 | 卡片位置、路由字符串、文案与状态徽章契约测试 |
| 15 | `scripts/test/version-freeze-e2e.test.js` | 新增 | 冻结应用→巡检漂移→手动隔离→关闭还原完整链路集成测试 |

> **UI 落点裁定（修正 PRD 错误）**：`scripts/inject.js:3612-3630` 实际 pane 为 `account|theme|sessions|models|enhance|automations|pc|about`，**不存在** `data-tab="settings"` / `settingsPane`（`:8199` 仅残留无实现的死代码）。语言设置卡片在 `:10638`、诊断开关在 `:10644`、WorkDaddy 更新卡片在 `:10611`，**全部位于 `data-pane="about"`**。因此「版本保护」卡片落到 **`data-pane="about"` 顶部第一张卡片**，理由：① 与语言/诊断/更新同属设置类卡片，零新增 tab/pane、零 CSS 结构风险；② 与既有 `#wbs-update-card` 相邻，可直接联动隐藏更新推送；③ 不触碰 `account`/`sessions` 等高频业务 pane，满足 P0-5 无回归。

---

### 3. Data Structures and Interfaces

#### 3.1 Class Diagram

```mermaid
classDiagram
    class FreezeConfig {
        +Number schemaVersion
        +Boolean enabled
        +String autoEnabledAt
        +String lockedVersion
        +String lockedBinary
        +String rootInstallDir
        +String workbuddySettingsFile
        +String workbuddyTargetFile
        +SettingsBackup workbuddySettingsBackup
        +TargetBackup workbuddyTargetBackup
        +String quarantineDir
        +String lastAppliedAt
        +String lastVerifiedAt
        +Breach lastBreach
        +Event[] events
    }

    class SettingsBackup {
        +Boolean|null startupForceAutoUpdate
        +Boolean|null startupForceAutoUpdateSystemDefault
        +String backedUpAt
    }

    class TargetBackup {
        +Boolean filePresent
        +Object content
        +String backedUpAt
    }

    class Breach {
        +String code
        +String message
        +String at
        +String detail
        +String[] actions
    }

    class FreezeEvent {
        +String at
        +String stage
        +String result
        +String message
    }

    class FreezeConfigStore {
        +String dataDir
        +String configFile
        +String logFile
        +read() FreezeConfig
        +write(config) void
        +createDefault() FreezeConfig
        +readWorkBuddySettings() Object
        +mergeWorkBuddySettings(keys) Object
        +restoreWorkBuddySettings(backup) void
        +appendEvent(stage, result, message) void
    }

    class FreezeDetector {
        +detectRunningWorkBuddy(profile) RunningInfo
        +detectRootPointer(rootInstallDir) PointerInfo
        +detectStagedUpdates(rootInstallDir, tempDir, lockedVersion) StagedItem[]
        +parseUpdateLog(logFile, sinceMs) LogHit[]
        +isSupportedVersion(version) Boolean
        +compareVersions(a, b) Number
        +assertSafeQuarantinePath(target, allowedRoots) Boolean
    }

    class FreezeCore {
        +FreezeConfigStore store
        +FreezeDetector detector
        +Object apiFetch
        +applyFreeze(options) FreezeStatus
        +restoreFreeze(options) FreezeStatus
        +patrol() FreezeStatus
        +quarantineStaged(confirm) QuarantineResult
        +getStatus() FreezeStatus
        +getDiagnostics() Diagnostics
        +buildPinnedTarget(config) Object
        +log(stage, message) void
    }

    class FreezeStatus {
        +Boolean enabled
        +String status
        +String lockedVersion
        +String lockedBinary
        +String runningVersion
        +String runningBinary
        +String rootPointerVersion
        +Boolean settingsOk
        +Object settings
        +StagedItem[] stagedUpdates
        +Breach lastBreach
        +String lastAppliedAt
        +String lastVerifiedAt
        +String logFile
        +String[] recommendedActions
    }

    class StagedItem {
        +String path
        +String type
        +String version
        +Number sizeBytes
        +Boolean safeToQuarantine
        +String reason
    }

    class DaemonFreezeRouter {
        +handleFreezeStatus(req, res) void
        +handleFreezeToggle(req, res) void
        +handleFreezeReapply(req, res) void
        +handleFreezeQuarantine(req, res) void
        +handleFreezeDiagnostics(req, res) void
        +gateOwnUpdateCheck() Boolean
    }

    class LauncherFreezeHook {
        +applyFreezeBeforeLaunch() Object
        +logFreezeState(state) void
    }

    class PanelFreezeCard {
        +String paneName
        +renderCard(status) String
        +bindToggle() void
        +bindQuarantine() void
        +bindDiagnostics() void
        +syncUpdateCard(frozen) void
    }

    FreezeConfig "1" *-- "1" SettingsBackup
    FreezeConfig "1" *-- "1" TargetBackup
    FreezeConfig "1" *-- "0..1" Breach
    FreezeConfig "1" *-- "0..50" FreezeEvent
    FreezeCore --> FreezeConfigStore : uses
    FreezeCore --> FreezeDetector : uses
    FreezeCore --> FreezeConfig : manages
    FreezeCore --> FreezeStatus : produces
    FreezeStatus "1" *-- "0..1" Breach
    FreezeStatus "1" *-- "0..20" StagedItem
    DaemonFreezeRouter --> FreezeCore : delegates
    LauncherFreezeHook --> FreezeCore : delegates
    PanelFreezeCard --> DaemonFreezeRouter : HTTP /api/freeze-*
```

#### 3.2 WorkDaddy 侧配置 Schema（`%APPDATA%\WorkDaddy\freeze-update.json`）

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "autoEnabledAt": "2026-12-25T09:10:00.000Z",
  "lockedVersion": "5.13.2",
  "lockedBinary": "D:\\software\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe",
  "rootInstallDir": "D:\\software\\WorkBuddy",
  "workbuddySettingsFile": "C:\\Users\\phenixan\\.workbuddy\\settings.json",
  "workbuddyTargetFile": "C:\\Users\\phenixan\\AppData\\Roaming\\WorkDaddy\\workbuddy-target.json",
  "workbuddySettingsBackup": {
    "startupForceAutoUpdate": null,
    "startupForceAutoUpdateSystemDefault": null,
    "backedUpAt": "2026-12-25T09:10:00.000Z"
  },
  "workbuddyTargetBackup": {
    "filePresent": true,
    "content": {
      "schemaVersion": 1,
      "clientType": "official",
      "profileId": "workbuddy-cn",
      "binary": "D:\\software\\WorkBuddy\\WorkBuddy.exe",
      "version": "5.12.1.0",
      "lockVersion": false,
      "processNames": ["WorkBuddy.exe"],
      "targetHints": [],
      "cdp": { "mode": "argument", "port": 9222 },
      "capabilities": {}
    },
    "backedUpAt": "2026-12-25T09:10:00.000Z"
  },
  "quarantineDir": "C:\\Users\\phenixan\\AppData\\Roaming\\WorkDaddy\\freeze-quarantine",
  "lastAppliedAt": "2026-12-25T09:10:00.000Z",
  "lastVerifiedAt": "2026-12-25T09:12:30.000Z",
  "lastBreach": null,
  "events": [
    { "at": "2026-12-25T09:10:00.000Z", "stage": "apply", "result": "ok", "message": "版本保护已生效：锁定 5.13.2" }
  ]
}
```

**字段约定**

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | 首次检测到 `5.13.x` 时 `true`，否则 `false` | 主开关 |
| `lockedVersion` | string | 当前实际运行版本（如 `5.13.2`） | 不硬编码；须匹配 `/^\d+(?:\.\d+){1,3}$/` |
| `lockedBinary` | string | `<rootInstallDir>\versions\<lockedVersion>\WorkBuddy-app.exe` | 必须存在且非符号链接逃逸 |
| `workbuddySettingsBackup.*` | boolean \| null | `null` 表示原键不存在 | **关闭时必须删除不存在的键**，而非写 `true`（否则会比官方默认更激进） |
| `workbuddyTargetBackup` | object | 原始文件快照 | 关闭时按字节等价还原；`filePresent=false` 则删除 pin 文件 |
| `events` | array | `[]` | 保留最近 50 条，单条 message ≤ 300 字，禁止记录 token |

**文件权限与写策略**：配置文件与 `freeze-update.log` 均 `0o600`；复用 `scripts/atomic-file-write.js` 的 `replaceFileWithRetry()`（Windows 80 次退避重试）；`~/.workbuddy/settings.json` 采用「读最新全文 → 浅合并仅两个键 → 同目录 `.wbs-tmp-*` → rename → 回读校验」；绝不把 WorkBuddy daemon 的其它键从旧缓存写回。

#### 3.3 下游写入值

| 目标文件 | 开启冻结写入 | 关闭冻结动作 |
|---|---|---|
| `~/.workbuddy/settings.json` | `startupForceAutoUpdate: false`、`startupForceAutoUpdateSystemDefault: false` | 按 `workbuddySettingsBackup` 还原；`null` 则 `delete` 对应键；回读校验，若 5s 内被 WorkBuddy daemon 覆盖则报 `FREEZE_RESTORE_CONFLICT` |
| `%APPDATA%\WorkDaddy\workbuddy-target.json` | `{schemaVersion:1, clientType:"official", profileId:"workbuddy-cn", binary:"D:\\software\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe", version:"5.13.2", lockVersion:false, processNames:["WorkBuddy-app.exe"], targetHints:[], cdp:{mode:"argument",port:<cdp-port.json>}, capabilities:{}}` | 还原 `workbuddyTargetBackup.content`；若原文件不存在则 `removeWorkBuddyTarget()` |
| `activation.record` / `.stub-schema.json` / 根 `WorkBuddy.exe` / `WorkBuddyUpdateService.exe` | **只读观测** | **只读观测** |

#### 3.4 daemon API 契约

- **鉴权**：全部 5 个路由需 `X-WorkDaddy-Token`（走现有本地 token 校验），**不加入 `PUBLIC_API_PATHS`**。
- **统一响应**：`{ ok: boolean, code: string, data?: object, error?: string, message?: string }`。`ok` 字段兼容 `inject.js:2465 api()` 的错误抛出约定；`code` 为稳定机读错误码。

| 方法 / 路由 | 请求体 | 成功响应（200） | 主要错误码 |
|---|---|---|---|
| `GET /api/freeze-status` | — | `{ok:true, code:"OK", data: FreezeStatus}` | `FREEZE_NOT_SUPPORTED` |
| `POST /api/freeze-toggle` | `{enabled: boolean, confirmRisk?: boolean, lockedVersion?: string}` | `{ok:true, code:"OK", data: FreezeStatus, message: string}` | `FREEZE_CONFIRM_REQUIRED`(409)、`FREEZE_TARGET_MISSING`(422)、`FREEZE_INVALID_VERSION`(400)、`FREEZE_SETTINGS_WRITE_FAILED`(500)、`FREEZE_TARGET_WRITE_FAILED`(500)、`FREEZE_RESTORE_CONFLICT`(409) |
| `POST /api/freeze-reapply` | — | `{ok:true, code:"OK", data: FreezeStatus, message: string}` | 同上 |
| `POST /api/freeze-quarantine` | `{confirm: true}` | `{ok:true, code:"OK", data:{moved:string[], failed:{path,error}[], quarantineDir:string}}` | `FREEZE_QUARANTINE_FAILED`(500)、`FREEZE_PERMISSION_DENIED`(403) |
| `GET /api/freeze-diagnostics` | — | `{ok:true, code:"OK", data:{logFile, logTail:string[], updateLogHits:LogHit[], status:FreezeStatus}}` | `FREEZE_NOT_SUPPORTED` |

**与既有更新 API 的联动**

| 路由 | 冻结开启时行为 |
|---|---|
| `GET /api/update-check`（含 `?force=1`） | 返回 `{ok:true, frozen:true, hasUpdate:false, current:"1.2.24", message:"版本保护已开启，已暂停更新推送"}`，不触发 GitHub/Gitee 请求、不显示红点 |
| `POST /api/update-download` / `/api/update-apply` | 默认 `409 {ok:false, code:"FREEZE_ACTIVE", error:"版本保护已开启，需先关闭版本保护或确认临时解除"}`；显式 `{confirmOverride:true}` 时先执行 `restoreFreeze()` 再继续 |
| `updateTimer`（6h，`:12728`）与启动 `checkUpdate(true)` | `gateOwnUpdateCheck()` 返回 `true` 时直接早退并在 `updateDebug()` 记 `stage="freeze-skip"` |

---

### 4. Program Call Flow（程序调用时序）

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant Launcher as win-launcher.js
    participant Core as version-freeze-core.js
    participant Store as version-freeze-config.js
    participant Det as version-freeze-detector.js
    participant Target as workbuddy-target.json
    participant Settings as ~/.workbuddy/settings.json
    participant Native as windows-native/main.go
    participant WB as WorkBuddy 5.13.2
    participant Daemon as daemon.js
    participant UI as inject.js (about pane)

    Note over Launcher,Settings: 阶段一：WorkDaddy 启动 → 前置冻结生效（早于 ensureDaemon / findWorkBuddyNative）
    User->>Launcher: 启动 WorkDaddy
    Launcher->>Core: applyFreezeBeforeLaunch()
    Core->>Store: read() FreezeConfig
    alt 首次启用且检测到 5.13.x
        Core->>Det: detectRunningWorkBuddy() / detectRootPointer()
        Det-->>Core: running=5.13.2, rootPointer=5.14.1(pending)
        Core->>Det: assertSafeQuarantinePath + 校验 versions/5.13.2/WorkBuddy-app.exe
        Det-->>Core: supported=true
        Core->>Store: createDefault(enabled=true, lockedVersion=5.13.2)
        Core->>Store: backupWorkBuddySettings() + backupWorkBuddyTarget()
        Store-->>Core: 原值(null/null)与原 target 快照
    end
    Core->>Store: mergeWorkBuddySettings(false, false) 原子写 + 回读
    Store->>Settings: rename(.wbs-tmp-*, settings.json)
    Core->>Det: buildPinnedOfficialTarget(5.13.2, cdpPort)
    Core->>Target: 原子写锁定二进制 WorkBuddy-app.exe
    Core->>Store: appendEvent("apply","ok") + log("版本保护已生效")
    Core-->>Launcher: {enabled:true, lockedBinary, settingsOk:true}

    Note over Launcher,WB: 阶段二：启动/连接 WorkBuddy（绕过根 stub）
    Launcher->>Native: --list-workbuddy / --terminate-workbuddy (configuredTarget)
    Native-->>Launcher: WorkBuddy-app.exe 进程列表 / 精确退出
    Launcher->>WB: launchWorkBuddy(pinned) --remote-debugging-port=9222
    Launcher->>Daemon: ensureDaemonNative(nodeBin)
    Daemon->>Core: patrol() 启动即巡检
    Core->>Det: detectRunningWorkBuddy + detectRootPointer + detectStagedUpdates + parseUpdateLog
    Det-->>Core: 版本/指针/暂存/日志命中
    Core-->>Daemon: FreezeStatus(status=active|degraded|breached)
    Launcher->>Daemon: injectNowOrPending() → CDP 注入
    WB-->>UI: 面板渲染 about pane

    Note over Daemon,UI: 阶段三：运行时巡检（60s，≤5min 要求）
    loop 每 60 秒
        Daemon->>Core: patrol()
        Core->>Store: 读 settings.json 校验两个键
        alt 键被覆盖
            Core->>Store: 重放原子写 + 回读校验
        end
        Core->>Det: 检查运行版本/根指针/待激活 zip/更新日志 HIT
        alt 发现漂移或暂存更新
            Core->>Store: lastBreach + appendEvent + log
            Core-->>Daemon: status=breached/degraded + 中文原因与动作
            Daemon-->>UI: GET /api/freeze-status 返回告警
        else 一切一致
            Core->>Store: lastVerifiedAt=now
        end
    end
    Daemon->>Daemon: checkUpdate() 冻结时早退，updateTimer 不推送

    Note over User,Settings: 阶段四：面板开关切换（开启 / 关闭恢复）
    UI->>Daemon: GET /api/freeze-status
    UI->>UI: 渲染「版本保护」卡片（徽章/版本/提示条）
    User->>UI: 点击关闭开关
    UI->>UI: 弹出二次确认（错误码 3 风险提示）
    User->>UI: 确认关闭
    UI->>Daemon: POST /api/freeze-toggle {enabled:false, confirmRisk:true}
    Daemon->>Core: restoreFreeze()
    Core->>Store: 还原 settings.json 原值(null 则 delete) + 回读
    Core->>Target: 还原 workbuddy-target.json 原文件
    Core->>Store: enabled=false, lastBreach=null, appendEvent("restore","ok")
    Core-->>Daemon: FreezeStatus(status=disabled)
    Daemon-->>UI: {ok:true, code:"OK", data, message}
    UI->>UI: 徽章变灰、解除更新卡片屏蔽
    Note over User,Daemon: 若还原后 5s 内 settings.json 被再次覆盖 → FREEZE_RESTORE_CONFLICT 明确报错

    Note over User,Core: 阶段五：手动清理暂存更新（仅移动，不删除）
    User->>UI: 点击「清理暂存更新」
    UI->>Daemon: POST /api/freeze-quarantine {confirm:true}
    Daemon->>Core: quarantineStaged(true)
    Core->>Det: 白名单校验 zip / versions/<新版本>（排除锁定版本与运行中目录）
    Core->>Core: move 至 %APPDATA%/WorkDaddy/freeze-quarantine/<ts>/ + 写审计日志
    Core-->>Daemon: {moved, failed, quarantineDir}
    Daemon-->>UI: 展示结果并刷新状态
```

---

### 5. Anything UNCLEAR（待明确事项与假设）

| # | 事项 | 当前假设 / 处理方式 | 需谁确认 |
|---|---|---|---|
| U1 | 官方服务端若通过 `daemon-state` 下发新的 `productFeatures` 并改写 `settings.json` 中的 `startupForceAutoUpdate` | 以 60s 巡检重放 + L2 二进制锁定兜底；不承诺 100% 对抗服务端强制升级（PRD R2） | 用户知悉即可 |
| U2 | `versions\5.14.1` 与 `activation.record` 中 `pending` 状态的最终处置 | WorkDaddy 仅移动 `versions\<非锁定版本>` 与 `%TEMP%` zip 到隔离目录，**绝不改 `activation.record`**；根 stub 仍指向 5.14.1，但 L2 已绕过 | 用户：是否接受「根指针保持 5.14.1、WorkDaddy 独立锁定 5.13.2」 |
| U3 | 用户从桌面快捷方式直接双击官方 `WorkBuddy.exe`（绕过 WorkDaddy） | 按 R4 处理：不拦截，WorkDaddy 下次启动巡检发现版本漂移即告警并提示重新应用冻结 | 用户 |
| U4 | 5.13.2 渲染进程内官方更新弹窗的实际 DOM 选择器 | 需实机抓一次弹窗 DOM 才能做精确隐藏；v1 仅保证 WorkDaddy 自身更新卡片/红点屏蔽，官方主进程弹窗列为观察项 | 工程师实机验证 |
| U5 | `WorkBuddy.exe.wb-preupdate.bak` 是否为可安全用于恢复根 stub 的 5.13.2 备份 | 本设计**不自动使用它恢复根 stub**（避免破坏签名校验）；仅提示用户可手工咨询官方回退流程 | 用户 / 官方支持 |
| U6 | 非 Windows 平台（macOS / Linux）是否支持版本保护 | v1 仅在 `process.platform === 'win32'` 且存在 `versions\<semver>\WorkBuddy-app.exe` 时启用；其他平台 `GET /api/freeze-status` 返回 `FREEZE_NOT_SUPPORTED`，UI 隐藏卡片 | 用户（当前诉求为 Windows） |
| U7 | `DAEMON_VERSION` 是否升为 `1.2.24` | 建议升级：改动 `daemon.js` + `inject.js` 后必须递增，否则 launcher 认为运行中的旧 daemon 同版本而不重启，导致新路由/新面板不可用（`daemon.js:229-233` 注释已明确该约束） | 主理人确认发版号 |

---

## Part B：任务分解

### 6. Required Packages

**0 新增第三方依赖**。全部复用 Node.js 内置模块（`fs` / `path` / `os` / `crypto`）与仓库现有模块：

```
- 无新增 npm 包
- 复用 scripts/atomic-file-write.js: replaceFileWithRetry（Windows 原子写 + 重试）
- 复用 scripts/workbuddy-target.js: readWorkBuddyTarget / writeWorkBuddyTarget / removeWorkBuddyTarget
- 复用 scripts/profiles.js: getProfile / profileDataDir
- 复用 scripts/ui-port.js: 或 DATA_DIR/cdp-port.json 读取 CDP 端口
- 复用 scripts/daemon.js 现有本地 token 鉴权与 json() 响应工具
- Go 原生（scripts/windows-native/main.go）无需改动、无需重新编译
```

---

### 7. Task List（按依赖顺序，≤5 个任务，每任务 ≥3 文件）

#### T01：项目基础设施 —— 配置模型、纯函数探测器与核心服务（P0）

| 项 | 内容 |
|---|---|
| **Task ID** | T01 |
| **Dependencies** | 无 |
| **Source Files** | `scripts/version-freeze-config.js`（新增）、`scripts/version-freeze-detector.js`（新增）、`scripts/version-freeze-core.js`（新增）、`scripts/profiles.js`（修改 `BUILD_RUNTIME_FILES`）、`scripts/test/version-freeze-core.test.js`（新增） |
| **验收** | 配置读写 0o600 原子化；`settings.json` 合并写保留其他 8 个顶层键；备份还原 `null→delete`；纯函数探测与路径白名单单测通过；`node scripts/check-build-matrix.js` 通过 |

#### T02：启动前置冻结与目标锁定（P0）

| 项 | 内容 |
|---|---|
| **Task ID** | T02 |
| **Dependencies** | T01 |
| **Source Files** | `scripts/workbuddy-target.js`（新增 `buildPinnedOfficialTarget` 并导出）、`scripts/win-launcher.js`（`nativeStartupMain` 与 legacy 入口前置调用 + 日志）、`scripts/test/version-freeze-launcher.test.js`（新增） |
| **验收** | 启动日志出现「版本保护已生效」；`workbuddy-target.json` 指向 `versions\5.13.2\WorkBuddy-app.exe`；`findWorkBuddyNative()` 选中锁定二进制；Go `configuredTarget()` 无需改动即可解析该 JSON（单测断言字段契约）；`--remote-debugging-port=9222` 参数不变 |

#### T03：daemon 运行时巡检、更新门控与 API 契约（P0）

| 项 | 内容 |
|---|---|
| **Task ID** | T03 |
| **Dependencies** | T01（可与 T02 并行） |
| **Source Files** | `scripts/daemon.js`（版本/构建号升级、5 个 `/api/freeze-*` 路由、60s 巡检、`checkUpdate`/`updateTimer`/`update-download`/`update-apply` 冻结门控）、`README.md`（同步版本与 `DAEMON_BUILD_ID`、补充功能说明）、`scripts/test/version-freeze-api.test.js`（新增） |
| **验收** | `DAEMON_VERSION=1.2.24`、`DAEMON_BUILD_ID=release-1.2.24-20261225-version-freeze` 与 README 三处一致；`node scripts/check-release-config.js` 通过；全部路由需 token；冻结状态错误码与响应结构符合 3.4；巡检周期 60s |

#### T04：面板「版本保护」卡片（关于页，P0）

| 项 | 内容 |
|---|---|
| **Task ID** | T04 |
| **Dependencies** | T03（依赖 API 契约；可与 T02 并行开发） |
| **Source Files** | `scripts/inject.js`（`buildAboutPane()` 顶部新增卡片、开关/确认/隔离/诊断交互、`checkForUpdate()` 尊重 `frozen`）、`scripts/test/fixtures/freeze-status.sample.json`（新增）、`scripts/test/version-freeze-ui.test.js`（新增） |
| **验收** | 卡片位于 `data-pane="about"` 且在 `#wbs-update-card` 之前；复用 `wbs-pcard / wbs-settings-card / wbs-switch`；徽章三态齐全；关闭二次确认文案含「错误码 3」；`data-tab`/`data-pane` 集合不变 |

#### T05：门禁对齐、集成测试与可观测性验收（P1）

| 项 | 内容 |
|---|---|
| **Task ID** | T05 |
| **Dependencies** | T02, T03, T04 |
| **Source Files** | `scripts/test/version-freeze-e2e.test.js`（新增）、`scripts/test/version-freeze-patrol.test.js`（新增）、`README.md`（排障与 24h 观察指引补充） |
| **验收** | 全量 `node --test scripts/test/*.test.js` 通过；`check-test-inventory.js` / `check-build-matrix.js` / `check-release-config.js` 全通过；模拟漂移/暂存/还原冲突均有明确日志与界面提示 |

---

### 8. Shared Knowledge（跨文件约定）

1. **响应格式**：既有路由保持 `{ok:boolean, ...}`；新增 `/api/freeze-*` 统一 `{ok, code, data?, error?, message?}`，`ok===false` 时 `inject.js api()` 抛 `Error(payload.error)`，UI 以 `code` 映射中文排查动作。
2. **鉴权**：新增路由全部要求 `X-WorkDaddy-Token`，**不加入 `PUBLIC_API_PATHS`**（`daemon.js:6827`）；前端通过 `api()` 自动附加令牌（`inject.js:2472`）。
3. **配置路径**：WorkDaddy 侧统一 `DATA_DIR = %APPDATA%\WorkDaddy`（`workbuddy-cn`）；日志 `%APPDATA%\WorkDaddy\freeze-update.log`（轮转阈值 2MB，保留 `.1`）；隔离目录 `%APPDATA%\WorkDaddy\freeze-quarantine\<ISO-timestamp>\`。
4. **原子写**：任何配置文件写入使用 `scripts/atomic-file-write.js: replaceFileWithRetry(file, content, 0o600)`；`~/.workbuddy/settings.json` 必须先读最新内容、只合并 `startupForceAutoUpdate` 与 `startupForceAutoUpdateSystemDefault` 两键、写入后回读校验。
5. **路径安全**：对官方安装目录只允许「只读观测」和「`versions\<semver>` 且 `semver != lockedVersion` 且非运行中目录」的 `rename/move`；**严禁写/删** `WorkBuddy.exe`、`WorkBuddyUpdateService.exe`、`.stub-schema.json`、`activation.record`、`WorkBuddy.exe.wb-preupdate.bak`。
6. **版本常量门禁**：修改 `daemon.js` 或 `inject.js` 必须同步递增 `DAEMON_VERSION` 与 `DAEMON_BUILD_ID`，并同步 `README.md:166-167` 与 `:124`；否则 launcher 不重启旧 daemon、门禁失败。
7. **构建清单门禁**：`daemon.js` / `inject.js` 的任何新 `require('./xxx.js')` 传递依赖必须登记到 `profiles.js:219-237 BUILD_RUNTIME_FILES`。
8. **测试清单门禁**：新增测试一律放 `scripts/test/*.test.js` 顶层（fixture 放 `scripts/test/fixtures/`），不得在其他目录创建 `*.test.js`。
9. **日志脱敏**：`freeze-update.log` 与 `/api/freeze-diagnostics` 一律不得输出 token、auth 文件内容、账号 UID 或会话正文；只记版本、路径、键名、布尔值、错误码。
10. **无新框架 / 无 Go 重编**：不引入 Vite/React/MUI/Tailwind；`windows-native/main.go` 已兼容锁定目标，无需修改与重新编译。
11. **时间格式**：所有配置/日志时间戳 ISO 8601 UTC（`new Date().toISOString()`）。
12. **UI 文案**：全中文；异常提示必须包含「具体环节 + 原因 + 可执行动作」，禁止只显示「操作失败」。

---

### 9. Task Dependency Graph

```mermaid
graph TD
    T01["T01 项目基础设施<br/>配置模型 + 探测器 + 核心服务<br/>P0"]
    T02["T02 启动前置冻结与目标锁定<br/>workbuddy-target + win-launcher<br/>P0"]
    T03["T03 daemon 巡检与 API 契约<br/>daemon.js + README + 路由<br/>P0"]
    T04["T04 面板版本保护卡片<br/>inject.js about pane<br/>P0"]
    T05["T05 门禁对齐与集成验收<br/>e2e/patrol 测试 + 排障文档<br/>P1"]

    T01 --> T02
    T01 --> T03
    T03 --> T04
    T02 --> T05
    T03 --> T05
    T04 --> T05
```

---

### 10. 验收与可观测性

#### 10.1 冻结生效判定（G1 / G2 / G3）

| 检查项 | 方法 | 期望结果 |
|---|---|---|
| L1 生效 | `node -e "const j=require(process.env.USERPROFILE+'/.workbuddy/settings.json');console.log(j.startupForceAutoUpdate,j.startupForceAutoUpdateSystemDefault)"` | `false false` |
| L2 生效 | 查看 `%APPDATA%\WorkDaddy\workbuddy-target.json` 与 `launcher.log` | `binary` 为 `versions\5.13.2\WorkBuddy-app.exe`；日志含「版本保护已生效」 |
| CDP 与版本 | `curl http://127.0.0.1:9222/json/version` + `GET /api/freeze-status` | `runningVersion=5.13.2`、`status=active`、`CDP 9222` 可连 |
| 24h 观察 | 检索 `C:\Users\phenixan\.workbuddy\logs\update\update-*.log` | 无新增 `checkStartupForceAutoUpdate: HIT`、无 `WorkBuddy-Versioned-5.14.1*.zip` 下载、`Versioned update staged on disk`、`silently flipping pointer locally` |
| 面板状态 | 关于页顶部卡片 | 绿色「已冻结」徽章、当前版本/锁定版本均为 5.13.2、无更新红点与弹窗 |
| 冒烟回归 | 多账号切换 / 积分查看 / 自动签到 / 会话同步 | 全部通过；错误码 3 诊断路径未改动 |
| 可逆性 | 关闭开关 → 重启 WorkBuddy | `settings.json` 两键恢复原值（原本不存在则已删除）、`workbuddy-target.json` 恢复原文件、面板显示「未开启」 |

#### 10.2 关键日志关键字

- WorkDaddy 侧 `freeze-update.log`：`apply ok`、`settings merge ok`、`target pinned`、`patrol ok`、`patrol replay`、`breach settings-drift`、`breach root-pointer-flipped`、`breach staged-update-found`、`breach version-mismatch`、`quarantine moved`、`restore ok`、`restore conflict`。
- WorkBuddy 侧 `update-*.log` 观测关键字：`Startup force auto-update: enabled=false source=user-setting`（**期望**）；`checkStartupForceAutoUpdate: HIT` / `Versioned update staged on disk` / `silently flipping pointer locally`（**告警，表示 L1 被绕过，但 L2 仍保护运行版本**）。

#### 10.3 单元测试与集成测试要点

| 文件 | 覆盖点 |
|---|---|
| `version-freeze-core.test.js` | 配置默认值与 schema 校验；`settings.json` 合并写保留陌生键；`null` 备份还原执行 `delete`；版本比较（5.13.2 < 5.14.1）；路径白名单拒绝 `..` 与符号链接逃逸；日志脱敏 |
| `version-freeze-launcher.test.js` | `buildPinnedOfficialTarget` 输出满足 `validateTarget`；`processNames` 含 `WorkBuddy-app.exe`；`cdp.mode=argument`；Go `configuredTarget` 字段契约；安装器 `configureFromInstaller` 仍拒绝非官方名 |
| `version-freeze-api.test.js` | 5 个路由鉴权；`FREEZE_CONFIRM_REQUIRED` / `FREEZE_ACTIVE` / `FREEZE_TARGET_MISSING`；`gateOwnUpdateCheck()` 冻结时早退；巡检漂移事件写入 |
| `version-freeze-ui.test.js` | 卡片落点 `data-pane="about"` 与 `#wbs-update-card` 顺序；开关/按钮/徽章 ID 与文案；关闭风险确认文案含「错误码 3」；不新增 `data-tab` |
| `version-freeze-e2e.test.js` / `version-freeze-patrol.test.js` | 临时目录模拟完整链路：首次自动启用 → 应用 L1+L2 → 漂移重放 → 暂存检测与手动隔离 → 关闭还原与冲突检测 |
