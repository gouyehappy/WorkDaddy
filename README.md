# WorkDaddy（社区二次开发版）

WorkBuddy 桌面端增强工具：多账号一键切换、积分用量查看、昵称手机号正常显示、自动签到与成长任务。

> **来源说明**  
> 原项目由 **babygoton** 开发。原官网 `workdaddy.dev` 与原 GitHub 仓库均已无法访问，作者失联。  
> 社区先有存档维护版（`huige-opc/WorkDaddy`，基于 2026-12-10 实测可运行的 **1.2.11**）。  
> **本仓库是在上述社区存档之上的二次开发**：保留原有能力，并针对 WorkBuddy **5.13** 修复账号切换、侧栏身份残留，以及本地会话同步性能等问题。未改动原作者联网更新通道策略；发行包仍为本地使用。

---

## 功能

- **多账号切换**：登录多个 WorkBuddy 账号，一键切换登录态（5.13 下可就地换号，无需整进程重启）
- **积分直读**：不用切换账号就能看到各账号积分与用量
- **资料正常显示**：昵称、手机号不再显示异常
- **自动任务**：每日签到、成长任务自动完成（内置自动化编排）
- **会话同步**：账号间本地会话自动复制（已提高并发与减少重复扫盘）
- **界面增强**：毛玻璃面板、主题配色等

账号登录态只保存在本机 `%APPDATA%\WorkDaddy`，**不上传、不含密码**。

---

## 二次开发变更记录（相对社区 1.2.11）

以下为在原作者 / 社区存档代码上的二次开发说明，便于对照与回溯。

| 版本 | 日期 | 说明 |
|---|---|---|
| **1.2.22** | 2026-12-11 | 本地会话同步加速：默认并发 8（可用 `WBSWITCH_AUTO_COPY_CONCURRENCY`）、`projects/` 列表缓存、`meta.json` 紧凑写入、非活跃会话跳过冲突退避、大文件本地拷贝减少二次全量哈希 |
| **1.2.21** | 2026-12-11 | 切号时同步写入 `~/.workbuddy/storage/skeleton/account-snapshot.json`；优先「写登录文件 + CDP 就地导航（新 accountSnapshot / sessionStorage）」换号，失败才冷重启 |
| **1.2.20** | 2026-12-11 | 5.13 运行时登录态在 `~/.workbuddy/auth`，切换时与 CodeBuddyExtension 路径双写并同步 observation，修复左下角仍显示旧账号 |
| **1.2.19** | 2026-12-11 | 切换时改写 / 清理 auth 旁路 `observation.json`，避免启动后侧栏昵称被旁路恢复 |
| **1.2.18** | 2026-12-11 | 切换写回 auth 时把目标账号挪到 `accounts` / `allAccounts` 首位并标 `lastLogin`，避免启动数秒后跳回列表第一项 |
| **1.2.17** | 2026-12-11 | 曾因主进程写回旧 observation，临时改为冷切换并清理 Chromium Session Storage（后续由 1.2.20–1.2.21 恢复就地换号） |
| **1.2.12–1.2.16** | 2026-12-11 | 适配 WorkBuddy 5.13 URL 种子（`accountSnapshot` / `wbSeedToken`）、自定义安装路径 CDP 归属、sessionStorage 清理与 about:blank 过渡导航等 |

### 相对原版 / 社区版的核心差异

1. **WorkBuddy 5.13 账号切换**  
   官方 5.13 将登录态迁到 `~/.workbuddy/auth`，并用 URL 种子、observation、account-snapshot 钉住侧栏身份。二次开发补齐双写与就地 CDP 刷新，体验接近官方内置切号（通常约 1 秒内，无需重启进程）。
2. **过期账号面板**  
   积分 / 身份过期时仍保留切换与重新登录入口（登录新账号、假退出、无感登录）。
3. **会话同步吞吐**  
   提高 worker 并发、减少无意义等待与重复 I/O；大会话（自动同步仍有约 100MB 上限）手动同步时也会更快一些。
4. **安装形态**  
   可使用本仓库 Git 目录直接跑，或使用下方打包产物（Setup / Portable）。用户数据仍在 `%APPDATA%\WorkDaddy`，与安装目录分离。

> 二次开发未重新授权原代码；版权与致谢仍归原作者及社区存档贡献者，详见 [`NOTICE.md`](NOTICE.md)。

---

## 使用前提

| 项 | 要求 |
|---|---|
| 系统 | Windows 10 / 11 x64 |
| WorkBuddy | 先安装官方 WorkBuddy（含 **5.13**），登录一次并能正常聊天 |
| 启动前 | **彻底退出 WorkBuddy**（含右下角托盘图标右键退出） |

WorkDaddy 借用 WorkBuddy 自带的运行环境，没装 WorkBuddy 用不了。

---

## 快速开始

### 方式 A：安装包（推荐）

1. 运行 `release\windows\WorkDaddy-Setup-1.2.22.exe`（或对应版本号）
2. 按向导安装；桌面会出现 **WorkDaddy** 图标
3. 以后双击桌面图标即可

### 方式 B：便携包

1. 解压 `release\windows\WorkDaddy-Portable-1.2.22.zip`
2. 双击 **`Start-WorkDaddy.cmd`** 或 **`WorkDaddyLauncher.exe`**
3. 停止：双击 `Stop-WorkDaddy.cmd`（不会删除账号数据）

### 方式 C：源码 / Git 目录部署

1. 解压或克隆仓库到任意目录
2. 双击 **`1-第一次点我（部署并启动）.bat`**
   - 如弹出「Windows 已保护你的电脑」→ 更多信息 → 仍要运行
3. 桌面会出现 **WorkDaddy** 图标

> 方式 C 需要完整 Node 运行时（`scripts\runtime\node`）或系统可用 Node；发行包已自带运行时。

---

## 遇到问题

| 现象 | 处理 |
|---|---|
| 打不开 / 报错 / 卡住 | 双击 `2-打不开就点我（修复）.bat`，跑完再点桌面图标 |
| 杀毒软件提示或删文件 | 把整个文件夹加入信任区/白名单，重新执行部署 |
| 桌面没有图标 | 再双击一次 `1-第一次点我（部署并启动）.bat`，或重装 Setup |
| 提示找不到 WorkBuddy / 打开是原版 | 双击 `3-选WorkBuddy位置.bat`，选中你的 `WorkBuddy.exe`，再启动 |
| 切号后左下角仍是旧昵称 | 确认已升级到 **≥ 1.2.21**；仍异常可彻底退出 WorkBuddy 后再切一次 |
| 会话同步很慢 | **≥ 1.2.22** 已加速；超大会话（>100MB）自动同步会跳过，可改规则或手动同步 |
| 面板一直转圈 / 「保存中」卡住 | 确认 WorkBuddy 已安装并登录过，彻底退出后重试 |

更详细的说明见 [`0-必读说明.txt`](0-必读说明.txt)。

---

## 自行打包（Windows）

需已安装：**Git for Windows**、**Go 1.24+**、**Python 3**、**Inno Setup 6**。

```powershell
# 仅打 WorkBuddy 国区（常用）
cd <仓库根目录>
$bash = "D:\software\Git\bin\bash.exe"   # 按本机路径修改
$env:WORKDADDY_BUILD_PROFILE = "workbuddy-cn"
$env:WORKDADDY_BUILD_VERSION = "1.2.22"
& $bash -lc "cd /e/phenixanworkspaces/gitprojects/WorkDaddy && WORKDADDY_BUILD_PROFILE=workbuddy-cn WORKDADDY_BUILD_VERSION=1.2.22 bash scripts/build-win-zip.sh"
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-win-installer.ps1 -Profile workbuddy-cn -Version 1.2.22
```

或一键打四个 profile（WorkDaddy / WorkDaddy-AI / CodeDaddy）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-win-release.ps1 -Version 1.2.23
```

产物目录：`release\windows\`

| 文件 | 说明 |
|---|---|
| `WorkDaddy-Setup-1.2.22.exe` | Inno Setup 安装包 |
| `WorkDaddy-Portable-1.2.22.zip` | 便携包 |

---

## 仓库与运行包

- 本仓库：源码与脚本（默认 **不含** 完整 Node 运行时缓存；打包脚本会下载到 `release\.cache`）
- 发行目录：`release\windows\`（本地打包产物）
- 上游社区存档参考：`huige-opc/WorkDaddy`（1.2.11）

---

## 隐私说明

- 账号登录态仅保存在本机，不上传
- 原版代码内含匿名安装统计与错误上报，端点指向原作者已失联的服务；社区版与二次开发均未新增任何采集
- 请勿把本机的账号数据、日志、`%APPDATA%\WorkDaddy` 目录提交到仓库

---

## 致谢与声明

- 原作者：**babygoton**（原项目地址已失效）
- 社区存档：**huige-opc / 社区维护者**（1.2.11 可运行打包）
- 本仓库：在社区存档之上的 **二次开发**（1.2.12+，适配 WorkBuddy 5.13 与同步性能）
- 原项目未附开源许可证。本仓库仅作原作者失联后的社区存档与二次维护，按原样提供；原作者如主张权利，请联系下架或移交维护
- 第三方组件：`ws`（MIT）、Inno Setup 简体中文翻译（Kira）、`marked` 等，版权归各自作者

详见 [`NOTICE.md`](NOTICE.md)。

---

## 版本

- 当前版本：`1.2.23`
- DAEMON_BUILD_ID = release-1.2.23-20261215-sync-mirror-fill

**1.2.23 · 二次开发构建 2026-12-15**（静默今日活跃、后台预同步、全量会话对齐补齐；基于社区 1.2.11 存档）

### 本地门禁（可选）

```powershell
git config core.hooksPath .githooks
```

推送前会跑：版本一致性、JS/PowerShell 语法、构建矩阵、测试清单与单元测试。紧急绕过：`git push --no-verify`。
