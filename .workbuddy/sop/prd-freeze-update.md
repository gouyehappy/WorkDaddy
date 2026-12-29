# PRD：WorkDaddy「版本保护 / 关闭更新推送」功能

## 1. 项目信息

| 项 | 内容 |
|---|---|
| Language | 简体中文 |
| Programming Language | 沿用现有工程栈：Node.js（`scripts/daemon.js`、`scripts/win-launcher.js`）+ CDP 注入原生 DOM UI（`scripts/inject.js`）+ Go（`scripts/windows-native/main.go`）；不引入 Vite/React/MUI/Tailwind 新框架（默认模板由既有工程栈覆盖） |
| Project Name | `workdaddy_version_freeze` |
| 适用仓库 | `E:/phenixanworkspaces/gitprojects/WorkDaddy`（WorkDaddy 1.2.23，基于社区 1.2.11 二次开发） |
| 文档类型 | 简单 PRD（不含竞品与市场调研） |

**原始需求复述**：用户已手工将官方 WorkBuddy 从 5.14.1 回退到 5.13.2，WorkDaddy 恢复可用；希望在 WorkDaddy 上新增功能，关闭更新推送，不要让 5.13.2 被自动升级。

**已验证事实（范围边界）**：

- 5.14.1 剥离 `--remote-debugging-port`，导致 WorkDaddy 等 60s CDP 超时后返回错误码 3；5.13.2 下 CDP 9222 + `scripts/inject.js` 正常工作。
- 回退后 WorkBuddy 更新链路仍在静默运行：`startupForceAutoUpdate` 经 `createDesktopConfigClient` 的 `get/set` RPC 读取，`productBase=true` 时 `enabled=true source=product-base`，命中 `checkStartupForceAutoUpdate: HIT branch=downloading target=5.14.1 current=5.13.2` → 从 `https://www.workbuddy.cn` 下载 `WorkBuddy-Versioned-5.14.1.47406142.zip` 到 `%TEMP%\workbuddy-update-x64-workbuddy\versioned-x64` → `WorkBuddyUpdateService.exe` 原生解压到 `versions/5.14.1` → 静默翻转安装根指针（`D:\software\WorkBuddy\WorkBuddy.exe` 与 `.stub-schema.json` 变回 5.14.1）。2026-12-25 16:42、16:53 各发生一次。
- 相关键名：`SETTING_KEY_USER_STARTUP_FORCE_AUTO_UPDATE = "startupForceAutoUpdate"`、`SETTING_KEY_SYSTEM_STARTUP_FORCE_AUTO_UPDATE_DEFAULT = "startupForceAutoUpdateSystemDefault"`；渲染进程另有 localStorage 键与 `ShowStartupForceAutoUpdateSetting` 开关联动（当前 UI 开关未展示，`hasShowSetting=false`）。此外存在 `runEarlyForceUpgradeCheck`、`checkForceUpgrade` 与每小时 `checkForUpdates()` 周期任务。
- 无常驻 Win32 更新服务、无计划任务；`WorkBuddyUpdateService.exe` 仅在升级阶段被调用。
- 用户数据目录 `%APPDATA%\WorkDaddy`；WorkBuddy 用户目录 `~/.workbuddy`；更新日志 `C:\Users\phenixan\.workbuddy\logs\update\update-*.log`。

---

## 2. 产品定义

### 2.1 产品目标

**一句话**：在 WorkDaddy 中提供可逆的「版本保护」开关，使回退后的 WorkBuddy 5.13.2 在 WorkDaddy 启动与运行期间不被自动升级、不被更新推送打扰，同时不破坏任何现有增强能力。

| # | 可验收目标 | 验收标准 |
|---|---|---|
| G1 | 版本冻结生效 | 开启开关并重启 WorkBuddy 后，运行进程与安装根指针均保持 5.13.2；连续观察 24h（≥2 次启动 + ≥1 次每小时周期检查），`update-*.log` 无 `checkStartupForceAutoUpdate: HIT`，无 5.14.1 zip 下载/解压/指针翻转 |
| G2 | 无推送打扰且核心功能不受影响 | 运行期间无官方更新弹窗/Toast/升级倒计时；CDP 9222 持续可连；多账号切换、积分查看、自动签到、会话同步冒烟用例全部通过 |
| G3 | 可逆、可观测、失败可感知 | 关闭开关后 1 次重启内恢复官方更新设置原值并允许主动升级；面板显示当前版本/冻结状态；任一拦截环节失败时在 5s 内给出明确中文提示与排查动作 |

### 2.2 用户故事

| # | 用户故事 | 验收要点 |
|---|---|---|
| US1 | 作为已回退到 5.13.2 的 WorkDaddy 用户，我希望一键开启「版本保护」，以便 WorkDaddy 每次启动和工作时 WorkBuddy 都不被静默拉回 5.14.1 | 开关可见、默认对回退用户友好；启动链前置生效；重启后仍生效 |
| US2 | 作为需要升级 WorkBuddy 的用户，我希望随时关闭「版本保护」恢复官方更新，以便自主决定何时升级且清楚升级后 WorkDaddy 可能失效 | 关闭后还原设置原值、不再拦截；弹窗明确告知 5.14.1 会导致错误码 3 |
| US3 | 作为普通用户，我希望版本保护失效或检测到待激活更新时得到明确告知，以便知道是继续排障还是先清理暂存更新 | 展示失败原因、日志入口与「清理暂存更新」操作；不静默失败 |
| US4 | 作为多账号用户，我希望开启版本保护后切号、积分、签到与会话同步仍照常工作，以便不因防升级而牺牲日常功能 | 现有自动化与 CDP 注入路径无回归 |
| US5 | 作为排障用户，我希望看到当前 WorkBuddy 版本、目标锁定版本和最近拦截记录，以便确认保护是否真的生效 | 版本信息读取自实际进程与安装根指针，含时间戳 |

---

## 3. 技术规范

### 3.1 需求池

| 优先级 | 编号 | 需求 | 验收标准 |
|---|---|---|---|
| **P0** | P0-1 | **一键开关**：在 WorkDaddy 面板提供「版本保护（冻结 WorkBuddy 版本）」主开关；检测到当前为 5.13.x（含用户已回退的 5.13.2）时默认开启，5.14.1+ 环境不自动开启仅提示 | 开关点击后 1s 内状态落盘；状态文案清晰；不依赖官方隐藏 UI |
| **P0** | P0-2 | **持久化配置**：开关状态、目标版本、原设置备份保存在 `%APPDATA%\WorkDaddy`；同步通过 `createDesktopConfigClient` 的 `set` RPC 写入 `startupForceAutoUpdate=false`、`startupForceAutoUpdateSystemDefault=false`，必要时同步渲染进程 localStorage 键 | WorkDaddy 与 WorkBuddy 重启后配置不丢失；关闭开关可还原原值 |
| **P0** | P0-3 | **启动前/运行时生效**：在 `win-launcher.js` → `windows-native/main.go` → `daemon.js` 拉起 WorkBuddy 之前完成配置写入与更新链路拦截；运行期间定时巡检（建议 ≤5min）与更新弹窗检测 | 启动日志可见「版本保护已生效」；运行中发生的下载/解压/指针翻转被阻断并记日志 |
| **P0** | P0-4 | **屏蔽更新推送与弹窗**：阻断 `runEarlyForceUpgradeCheck` / `checkForceUpgrade` / 每小时 `checkForUpdates()` 产生的更新提示、Toast 与升级弹窗 | 观察 24h 无更新类弹窗；不遮挡 WorkDaddy 面板与 CDP 注入 |
| **P0** | P0-5 | **不破坏现有能力**：不改动 CDP 9222 启动参数、注入时机、`scripts/inject.js` UI 与多账号切换/积分/签到/会话同步逻辑；错误码 3 诊断路径保持原样 | 现有冒烟测试全通过；CDP 等待超时逻辑不变 |
| **P0** | P0-6 | **可随时关闭恢复官方更新**：关闭开关即还原 `startupForceAutoUpdate` 原值并解除拦截；关闭前提示「恢复后重启可能升级至 5.14.1，WorkDaddy 将因错误码 3 不可用」 | 关闭后官方更新检查可正常执行；提示文案含明确风险 |
| **P1** | P1-1 | **版本与状态展示**：面板显示当前运行版本、安装根指针版本、目标锁定版本（5.13.2）、保护状态徽章与最近一次拦截时间/原因 | 与实际进程版本、安装目录一致，不显示缓存旧值 |
| **P1** | P1-2 | **自动/手动清理暂存更新**：识别 `%TEMP%\workbuddy-update-x64-workbuddy\versioned-x64` 中的待激活 zip 与 `versions/5.14.1` 暂存目录，提供手动清理按钮（P1 可先手动，自动清理列 P2 评估） | 清理后不再出现待激活更新；不触碰官方安装目录签名文件 |
| **P1** | P1-3 | **诊断日志与提示**：拦截/失败/版本变化记录到 `%APPDATA%\WorkDaddy` 日志文件，面板提供「查看诊断」入口与一键复制排障信息 | 失败时 5s 内面板提示具体环节（设置写入 / 下载拦截 / 解压拦截 / 指针翻转） |
| **P2** | P2-1 | **版本策略可配置**：支持锁定指定版本而非固定 5.13.2，适配后续 WorkBuddy 可用版本 | 配置目标版本后按该版本校验 |
| **P2** | P2-2 | **自动清理已暂存待激活更新**：检测到待激活更新包时自动移入回收目录并提示，避免重启后被激活 | 自动清理可关闭，操作可审计 |
| **P2** | P2-3 | **手动升级入口**：面板提供「检查并升级 WorkBuddy」按钮，二次确认后临时解除保护并触发官方更新 | 二次确认含风险提示；升级后 WorkDaddy 不可用时有回退指引 |

### 3.2 UI 设计稿

**位置**：WorkDaddy 注入面板（`scripts/inject.js`）「设置」tab（`data-tab="settings"`）顶部第一张卡片；复用现有 `wbs-pcard / wbs-settings-card / wbs-settings-row / wbs-switch` 样式与 `api('/api/...')` 请求通道，不新增 tab。

**控件形态与文案（中文）**：

| 元素 | 文案 / 行为 |
|---|---|
| 卡片标题 | 版本保护 |
| 状态徽章 | 已冻结（绿色）/ 未开启（灰色）/ 保护异常（红色） |
| 版本信息 | 当前版本：5.13.2 ｜ 锁定版本：5.13.2 |
| 主开关 | 标签「冻结 WorkBuddy 版本，关闭更新推送」；副文案「开启后 WorkDaddy 启动及运行期间阻止 WorkBuddy 自动升级与更新弹窗」 |
| 异常提示条 | 「版本保护未生效：<原因>。请查看诊断日志或点击『清理暂存更新』后重试。」 |
| 次要按钮 | 「清理暂存更新」「查看诊断」 |
| 关闭确认 | 「关闭后 WorkBuddy 将恢复官方更新。若升级到 5.14.1，WorkDaddy 会因调试端口被剥离而无法启动（错误码 3）。确定关闭？」 |

**ASCII 线框图**：

```
┌───────────────── WorkDaddy 面板 ─────────────────┐
│ 账号  主题  会话  模型  增强  自动化  电脑  关于 [设置] │
├──────────────────────────────────────────────────┤
│ ┌─ 版本保护                          [ 已冻结 ] ─┐ │
│ │ 当前版本：5.13.2    锁定版本：5.13.2           │ │
│ │                                              │ │
│ │ 冻结 WorkBuddy 版本，关闭更新推送        [●━━] │ │
│ │ 开启后 WorkDaddy 启动及运行期间阻止 WorkBuddy   │ │
│ │ 自动升级与更新弹窗；关闭即可恢复官方更新。       │ │
│ │                                              │ │
│ │ [ 清理暂存更新 ]  [ 查看诊断 ]                  │ │
│ └──────────────────────────────────────────────┘ │
│ ┌─ 语言 / 其他设置卡片 ────────────────────────┐ │
│ └──────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────┘

异常态（提示条插入主开关下方）：
│ ⚠ 版本保护未生效：检测到待激活更新 5.14.1，请清理暂存更新后重试 │
```

### 3.3 风险与限制

| # | 说明 |
|---|---|
| R1 | **不承诺修改官方安装目录签名文件**：不改写 `WorkBuddy.exe` stub 或 `.stub-schema.json` 的签名/哈希校验内容，避免破坏官方完整性校验与后续回退能力。 |
| R2 | **不承诺对抗服务端强制升级的无风险方案**：若官方服务端下发 forceUpgrade 并通过原生更新服务覆盖本地配置，本地冻结可能被绕过；功能定位为「本地阻断与明确告知」，不能保证 100% 永不升级。 |
| R3 | **更新服务阶段被调用**：`WorkBuddyUpdateService.exe` 在升级阶段由官方链路拉起，无常驻服务可禁用；拦截点需落在配置读取、下载/暂存与指针翻转前置环节，具体可行性由架构师评估。 |
| R4 | **绕过 WorkDaddy 启动的场景**：用户若直接双击官方 WorkBuddy 图标启动，可能不经过 WorkDaddy 启动链；WorkDaddy 下次启动时应巡检并提示版本变化，而不是静默假定保护仍有效。 |
| R5 | **数据与回退风险**：升级/回退本身可能影响 `~/.workbuddy` 数据；建议用户在操作前自行备份，WorkDaddy 不代为执行版本回退。 |

---

## 4. 待确认问题

| # | 问题 | 需要谁确认 |
|---|---|---|
| Q1 | 是否全局禁用 WorkBuddy 更新下载与暂存（包括非启动触发的每小时 `checkForUpdates()`），还是仅关闭启动强制更新 `startupForceAutoUpdate`？ | 用户 / 架构师 |
| Q2 | 是否允许用户在开关关闭后手动升级到 5.14.1+（并接受 WorkDaddy 暂时不可用），还是完全禁止任何 5.14+ 升级？ | 用户 |
| Q3 | 锁定范围是仅 5.13.2，还是 5.13.x 全系列 / 可配置目标版本？ | 用户 |
| Q4 | 对已暂存在 `%TEMP%\workbuddy-update-x64-workbuddy\versioned-x64` 与 `versions/5.14.1` 的更新包，是否允许 WorkDaddy 自动清理（P2），还是仅提供手动按钮？ | 用户 / 架构师 |
| Q5 | 架构层面：拦截更新下载/解压/安装根指针翻转的最佳可行挂钩点是什么？是否需要在 `win-launcher.js` 增加启动前配置预处理进程，或可通过官方 `createDesktopConfigClient` RPC 完全覆盖？ | 架构师 |
| Q6 | 当官方服务端下发强制升级且本地冻结失效时，期望的处理策略是什么（仅告警 / 自动阻止 WorkDaddy 启动以避免错误码 3 / 提供一键回退指引）？ | 用户 / 架构师 |
| Q7 | 开关默认值策略：对已回退用户自动开启（减少误伤），还是首次使用时弹窗询问？ | 用户 |
