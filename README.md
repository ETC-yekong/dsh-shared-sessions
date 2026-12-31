# dsh-shared-sessions

> 当前版本 / Current version：**0.3.0**（支持 DSH 从最早发布的 `0.0.1-rc.1` 到最新 `0.4.1-alpha.1` 的全部 62 个已发布版本，含 npm `latest` / `next` / `alpha` 与官方 Windows 桌面客户端；见[运行要求](#requirements--运行要求)）。

Dual-boot shared-data sessions for DeepSeek Harness (DSH): keep one set of sessions
on a volume shared between Windows and Linux, and continue exactly the same sessions
after switching the booted OS.

双系统共享工作区插件：让 Windows + Linux 双系统机器上的 DeepSeek Harness（DSH）
会话数据存放在**双系统共享分区**中，切换系统后继续同一批会话，而不是各系统各留一份。

---

## What it solves / 它解决什么问题

DSH 的桌面客户端按系统分别存放数据：默认在 Windows 的 `%USERPROFILE%\.dsh`、
Linux 的 `~/.dsh`。双系统共用同一工作区时，Windows 里开的会话切换到 Linux 后：

- 会话列表看不到（数据在两个 home 里各写各的）；
- 即便把数据放到共享分区，工作目录路径两边的写法也不同
  （例如 Windows `D:\Share\proj` ↔ Linux `/run/media/share/proj`），
  会话恢复或工具读写会失败。

本插件分三层解决：

1. **数据层**（`cordis.patch.yml`）：把三个持久数据后端（会话日志
   `session-persistence-jsonl`、存储 `storage-json`、附件 `attachment-local`）
   重定向到共享分区。该层不依赖 Host 插件，单独生效。
2. **目录层**（`index.js`，Host 插件）：包装 `workingDirectory` 服务，运行时把
   工作目录路径在两个系统的写法之间翻译，保证会话恢复、工具读写、沙箱边界都拿到
   本系统能用的路径。
3. **工作区层**（`lib/workspace.js`，Host 插件）：`workspaceRegistry` 服务校验
   会话归属时**直接**对存储的路径写法做规范化（`realpathNormalize(header.cwd)`
   与存储的 `record.path` 比较），不走 `workingDirectory`，因此跨系统会话在另一
   台机器上会以
   `cannot attach session ... its cwd resolves to '/home/yekong/E:\...'` 失败。
   该层在 registry 的每个读取边界（成员剪枝、表读取、头部索引、attach 校验头部
   读取）呈现**本系统拼写**的视图，并在 `indexHeaders` 解析 cwd 之前翻译
   `header.cwd`、在插件挂载后重建启动时已缓存的头部索引；存进去的路径写法原样
   保留——会话在哪个系统创建都能在两边正常归属。

会话身份始终不变：不修改 `header.cwd`、不移动日志物理布局，切换系统靠会话全局
唯一 id 继续。

---

## Installation / 安装

### From GitHub (recommended) / 通过 GitHub 安装（推荐）

先把本仓库推到 GitHub（保持目录结构不变），然后在两个系统的 DSH 中分别安装：

1. 打开 DSH 的 **Plugins（插件）** 页。
2. 点击 **Add plugin / 添加插件**。
3. 在安装 spec 输入框中粘贴（把 `<your-account>` 换成你的 GitHub 用户名）：

```
github:<your-account>/dsh-shared-sessions
```

4. 等待 pnpm 拉取并安装；安装完成后若插件行显示未启用（disabled），
   对该插件行做一次 **enabled 切换**（先关再开），触发重组（recompose）加载。

> 若仓库不在默认分支（如 `main`），可在 spec 末尾加 `#<branch>`：
> `github:<your-account>/dsh-shared-sessions#main`。建议固定到具体提交
> （`#<commit>`）以避免仓库后续变化影响已安装版本。
>
> **更新已安装版本**：DSH 0.3.0 在 HMR 下会拒绝再次安装同一个已安装的 spec
>（返回 `already-installed`）。请先在 Plugins 页移除旧版本，再按上述步骤安装新
> 版本；安装后如未立即加载，对插件行做一次 enabled 切换并刷新浏览器页面。
> 0.3.0 起也可在本插件位于 **Plugins** 页的详情中点击 **Check for updates /
> 检查更新**，发现新版本后直接点击 **Update to vX / 更新到 vX** 完成更新。
>
> **旧版 DSH（0.1.7 之前）**：插件管理页尚未提供 Add plugin 时，请在终端使用
> `dsh plugin --profile <profile> add github:<your-account>/dsh-shared-sessions`
> 安装，并把配置写进 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`。

### Windows Desktop client / Windows 桌面客户端

官方 Windows 桌面客户端使用与 Web 相同的插件管理器、插件图、Host 服务和
`dsh.client` 客户端机制，本插件直接通过桌面端的 **Plugins → Add plugin** 即可安装
和更新。截至 2026-12-26，官方 Windows 桌面客户端的 `stable` / `nightly`
更新源版本为 **0.3.0-rc.5**，`develop` 更新源为 **0.4.0-alpha.1**；安装包内的
`@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-desktop-runtime` 使用同一版本号，均已包含
在本插件的 `engines.dsh` 支持范围内。

- 默认 profile 为 `desktop`，位于 `%USERPROFILE%\.dsh\profiles\desktop`
  （设置了 `DSH_HOME` 时以 `$DSH_HOME` 为准）。
- 会话、存储、工作区、附件和插件配置仍放在 `$DSH_HOME` 下；本插件的每系统 sidecar
  文件位于 `$DSH_HOME/shared-sessions/data-root.json`（默认 Windows 为
  `%USERPROFILE%\.dsh\shared-sessions\data-root.json`，Linux 为
  `~/.dsh/shared-sessions/data-root.json`）。
- 可以直接在桌面端的 **Plugins** 页安装/更新；也可以在**完全退出桌面端**后，
  用桌面端自带的 `dsh` 命令管理 `desktop` profile：
  `dsh plugin --profile desktop add github:<your-account>/dsh-shared-sessions`。
  不要用 npm 单独安装的 `dsh` 去修改 `desktop` profile。
- 桌面端已自带所需 Node.js 与 pnpm，不需要另外安装 Node.js。
- 更新插件后如未重新加载，重启桌面客户端；数据根目录的改动仍要等数据后端下次启动
  （即重启桌面端）后才生效。

### From a local folder (development) / 本地目录安装（开发用）

在 Plugins 页的 **Add plugin** 中粘贴插件**绝对路径**（如
`/run/media/yekong/Share/Projects/Plugin-Create/dsh-shared-sessions` 或
`D:\Share\Projects\dsh-shared-sessions`），DSH 会把该目录作为 bundle 安装进当前
profile。本地安装便于热迭代；在 DSH 0.3.0 及以上改动插件文件后，对插件行做一次
enabled 切换（先关再开）触发重组；`client.js` 的改动也会通过客户端 HMR 到达已
打开页面，必要时刷新浏览器即可。**数据根目录**的改动仍需重启 DSH，才能在数据后端
下次构造时生效（见下文“生效时机”）。

> 依赖说明：插件声明 `@deepseek-ai/schemastery` 作为运行时依赖。pnpm 安装时它会
> 进入插件自身的 `node_modules`；若因故解析不到（如本地符号链接开发），插件自动
> 回退到零依赖的手写校验，字段与默认值语义完全一致，只是设置页表单退化为普通配置
> 校验。

## Checking for updates / 检查更新

0.3.0 起，本插件在 DSH **Plugins** 页的插件详情中提供更新提示与更新按钮：

- 打开本插件的详情页会通过 `plugins.detail.badge` 显示更新徽标，在头部显示
  `plugins.detail.actions` 更新按钮，并在正文中显示 `plugins.detail.section`
  更新区块；也可点击 **Check for updates / 检查更新** 手动重新检查。
- 版本检查会读取本插件安装来源对应的 GitHub 仓库（从 bundle 的 `source` 解析：
  `github:<owner>/<repo>` 或 GitHub URL），请求该仓库默认分支最新提交的
  `package.json` 版本。网络请求只读取公开的版本信息，不发送本机数据；安装来源不是
  GitHub 时，更新区块会显示无法自动更新。
- 发现新版本后，点击 **Update to vX / 更新到 vX** 会调用 DSH 插件管理器（Plugin
  Manager）的 Remote API 安装：已固定到 commit 的 Git 安装使用 `updateBundle`
  （`options.spec` 指向新提交）；未固定 commit 的 GitHub 安装使用
  `installBundle`，以最新提交的固定 spec（`github:<owner>/<repo>#<full commit>`）
  覆盖安装。更新由 DSH 插件管理器执行，失败时按其既有规则保留或恢复安装状态。
- 更新可能需要刷新页面或重启 DSH 才能加载新版本。该功能依赖可用的
  `remote:pluginManager` 客户端命名空间；没有插件管理器的旧版 DSH 或 profile 不会
  显示更新区块，原有设置页不受影响。

---

## Configuration / 配置

安装后，在 DSH 的设置界面里可看到配置页（0.1.7+ 有两处入口：Settings 侧栏与
Plugins 页；0.1.0–0.1.6 通过旧 settingsScope 只提供 Settings 侧栏；0.0.1 无在线
配置表单，请直接写 profile 的 `cordis.patch.yml`）：

1. **Settings（设置）侧栏**：打开设置后，导航栏会出现一条 **Shared sessions /
   共享会话**，点开即是本插件的配置页。
2. **Plugins（插件）页**：在已安装列表找到 **dsh-shared-sessions** bundle，点进
   插件行的详情也能看到 **Configure / 配置** 控件内的同一份表单。

按下面三个小节依次配置，**建议先在 A 系统配好并验证，再进 B 系统配**。

### 1. Data root / 共享数据根目录（数据层）

在表单里为**两个系统**分别填写共享分区根目录的**本系统写法**：

- **Windows data root**（如 `D:\DshData`）：Windows 启动时读取。
- **Linux data root**（如 `/run/media/share/DshData`）：Linux 启动时读取。

保存后，每个系统会把自己那一栏的值写入自家 dsh home 下的一个小文件
（`<dsh-home>/shared-sessions/data-root.json`，即 `~/.dsh/shared-sessions/data-root.json`
或 `%USERPROFILE%\.dsh\shared-sessions\data-root.json`）。**数据层在下次启动时**读取
这个文件，把三个持久数据后端重定向到共享分区（生效时机为后端构造期，故需重启）：

- 会话日志写入 `<dataRoot>/sessions`
- 存储写入 `<dataRoot>/storages`
- 附件写入 `<dataRoot>/attachments/v1`

该文件由 Host 插件自动维护，无需手动编辑；数据层本身是纯 `cordis.patch.yml`
表达式，即使 Host 插件不加载，回退逻辑依然安全。

两栏都留空（或清空保存）时，数据层回退到 `$DSH_SHARED_DATA_ROOT` 环境变量（传统
覆盖方式，仍支持），再回退到各系统自身默认 dsh home——未配置的系统照常启动，不会
丢数据。

### 2. Mounts / 挂载规则（目录层）

目录翻译需要知道“同一物理目录在 Windows 和 Linux 下分别怎么写”。表单字段：
**mounts** 是 Windows ↔ Linux 挂载对数组，每一项是同一个物理目录在两边各自的写法，
每项有 `windows`（如 `D:\Share`）与 `linux`（如 `/run/media/share`）两个字段。

### 3. Enabled / fsType

- **enabled**：是否启用目录翻译（默认 `true`）。
- **fsType**：共享卷文件系统提示（`auto | ntfs | exfat | ext4`，默认 `auto`）。
  目前仅作文档提示，`auto` 让操作系统按默认规则处理，保留用于以后的大小写/分隔符
  策略微调。

---

## Live behavior / 生效时机

设置页上的**目录翻译字段**（`enabled`/`fsType`/`mounts`）是**实时（volatile）**的：
编辑保存后立即生效，**无需重启**，运行中的翻译会读取到新值。两个 **dataRoot 栏**是
数据层配置，保存后写入 sidecar 文件并立即同步，但数据后端要等**下次启动**才换根。

> 也可以用 profile 层的 `cordis.patch.yml` 写入同一份配置（等价）：
>
> ```yaml
> - id: dsh-shared-sessions
>   config:
>     enabled: true
>     fsType: auto          # auto | ntfs | exfat | ext4
>     dataRootWindows: 'D:\DshData'
>     dataRootLinux: '/run/media/share/DshData'
>     mounts:
>       - windows: 'D:\Share'
>         linux: '/run/media/share'
> ```
>
> 配置应写在**本 profile 的用户层**（如 `~/.dsh/profiles/<profile>/cordis.patch.yml`），
> 不要写进插件自带的 patch 文件。

匹配规则：Windows 写法忽略大小写（NTFS/exFAT 默认大小写不敏感），Linux 写法精确
匹配；相对路径与未匹配的路径原样通过。`enabled: false` 或 `mounts` 为空时，目录
翻译立即停用（仍包装服务但恒等直通，数据层不受影响）。

---

## Known behavior / 已知行为与副作用

- **投影自愈**：切换系统后，若某会话的持久投影里记录的仍是另一系统的路径，
  `ensure` 会在 stat 失败后尝试恢复原始项目目录；目录翻译保证恢复时用的是本系统
  可解析的路径。恢复会写入一条 `workspace-root/change` 事件（跨系统自愈），日志中
  可见。
- **沙箱边界跟随**：workspace-write 沙箱根取自翻译后的 `workingDirectory.get(session)`，
  所以工具读写共享分区时边界自动放行。
- **workspace 归属跨系统**：先前在 A 系统创建、归属到某个 workspace 的会话，切换
  到 B 系统后也能通过 attach 校验并被正确分组——工作区层在 registry 读取边界呈现
  本系统拼写，成员剪枝与 attach 校验都按本系统路径进行；存储的路径写法永不改写
  （会话身份保持全局一致）。
- **不要修改 header.cwd / 日志布局**：本插件不改会话身份与物理布局，请勿自行改写，
  否则可能产生重复会话 id。

---

## Verification / 验证

1. 在设置页填写两个 dataRoot 后重启，确认会话日志出现在 `<共享盘>/DshData/sessions`。
2. 在 A 系统新建会话并进入共享分区下的目录；重启进 B 系统，打开同一会话，确认
   工作目录被正确翻译、工具可正常读写。
3. 在设置页关闭 `enabled` 或清空 `mounts` 后，目录翻译立即停用（数据层不受影响）。

---

## Troubleshooting / 排障

- **设置页不显示 dsh-shared-sessions 入口**：确认插件已启用；若改动过 `client.js`
  或 `package.json` 仍不出现，对插件行做一次 enabled 切换（先关再开）触发重组，
  然后刷新浏览器页面重新加载客户端 bundle。
- **切到另一系统看不到会话**：确认两个 dataRoot 栏都已填写当前系统对应的写法并
  重启过客户端；可检查 `<dsh-home>/shared-sessions/data-root.json` 是否已生成且内容
  正确。历史用户若仍用 `$DSH_SHARED_DATA_ROOT`，该变量仍会生效。
- **workspace attach 仍失败（`cannot attach session ...`）**：工作区层只翻译
  **挂载规则里登记过**的路径前缀。若报错路径（如 `E:\Projects\...`）不在任何
  `mounts` 项的 `windows` 前缀下，翻译不会命中——请为该路径补充一个挂载对
  （例如 `{ windows: 'E:\\Projects', linux: '/run/media/share/Projects' }`，两侧都要
  是这一物理目录的真实写法），或把项目放进已登记的共享卷内。

---

<a id="requirements--运行要求"></a>
## Requirements / 运行要求

### Supported DSH versions / 支持的 DSH 版本

**范围**：`engines.dsh` 覆盖从最初版本 `0.0.1-rc.1` 到当前 `0.4.1-alpha.1` 的全部
已发布版本，并覆盖后续 0.4.x 版本线：

```
>=0.0.1-0 <0.0.2-0 || >=0.1.0-0 <0.1.1-0 || >=0.1.1-0 <0.1.2-0
|| >=0.1.2-0 <0.1.3-0 || >=0.1.3-0 <0.1.4-0 || >=0.1.5-0 <0.1.6-0
|| >=0.1.6-0 <0.1.7-0 || >=0.1.7-0 <0.2.0-0 || >=0.2.0-0 <0.2.1-0
|| >=0.2.1-0 <0.2.2-0 || >=0.2.2-0 <0.2.3-0 || >=0.2.3-0 <0.2.4-0
|| >=0.2.4-0 <0.3.0-0 || >=0.3.0-0 <0.4.0-0 || >=0.4.0-0 <0.5.0-0
```

当前已发布且受支持的版本（截至 2026-12-31 检查 npm registry，共 62 个）：

```
0.0.1  rc.1 rc.2 rc.5
0.1.0  rc.2 rc.3 rc.6 rc.7 rc.8
0.1.1  rc.1 rc.2
0.1.2  alpha.2 alpha.3 alpha.4 alpha.5 rc.1
0.1.3  alpha.2
0.1.5  alpha.1 alpha.2 rc.1 rc.2 rc.3
0.1.6  alpha.1 alpha.2
0.1.7  alpha.1 alpha.2 rc.1 rc.2
0.2.0  rc.1 rc.2
0.2.1  alpha.1 alpha.2 alpha.3 alpha.4 alpha.5 rc.1 rc.2 rc.3 rc.4 rc.5
0.2.2  alpha.2 alpha.3 rc.1 rc.2 rc.3 rc.4 rc.5
0.2.3  alpha.1 alpha.2 alpha.3 alpha.4
0.3.0  alpha.1 rc.1 rc.2 rc.3 rc.4 rc.5
0.4.0  alpha.1 alpha.2 alpha.3 rc.1 rc.2
0.4.1  alpha.1
```

最后一段 `>=0.4.0-0 <0.5.0-0` 在 DSH 的版本判定（启用 `includePrerelease`）下覆盖
整个 0.4.x 版本线，包括 `0.4.1-alpha.1` 及后续 0.4.x 预发布版；只有 0.5.x 起
需要扩展 `engines.dsh`。

**注意事项**：

- DSH 目前仍无正式稳定版：npm `latest` 与 `next` 指向 `0.4.0-rc.2`，`alpha` 指向
  `0.4.1-alpha.1`（截至 2026-12-31）。
- 官方 Windows 桌面客户端的 `stable` / `nightly` 更新源为 `0.3.0-rc.5`，
  `develop` 更新源为 `0.4.0-alpha.1`（内置 dsh 运行时同版本号），均由
  `engines.dsh` 覆盖。
- **仅不支持**未来的 0.5.x（`engines.dsh` 目前到 `<0.5.0-0`）。

**旧版本兼容性说明**：

- 工作区层同时支持最早 `0.0.1-rc.1` / `0.0.1-rc.2` 的 `ctx.workspace` 服务名和
  `0.0.1-rc.5` 起的 `ctx.workspaceRegistry`；会话成员接口同时兼容旧
  `host.sessionPath`、`host.candidateMatches` / `host.sessionHeader`，以及
  `0.4.0-alpha.1` 起（含 `0.4.1-alpha.1`）的工作区环境表（`environments`）路径翻译。
  `0.4.0-alpha.1` 起的 workspace 记录不再包含 `path` 字段，本插件不会向记录回写该字段。
- 客户端配置表单：DSH 0.1.0–0.1.6 使用旧 `ctx.settingsScope`，0.1.7 起使用
  `ctx.configForms`，插件均能适配；DSH 0.0.1 尚无这两种配置服务，设置页只显示配置
  不可用，请在 profile 的 `cordis.patch.yml` 中填写本插件配置。
- `workingDirectory` 服务从 `0.2.1-alpha.2` 才开始提供。因此 `0.0.1-rc.1` 至
  `0.2.1-alpha.1` 的 DSH 上，**目录翻译层不会挂载**（数据层与工作区层仍生效）；
  这些旧版本若要完整翻译工具/沙箱使用的会话 cwd，需要 DSH 自身提供
  `workingDirectory` 服务，属旧版 DSH 的架构限制。
- `0.4.0-alpha.1` 起（`0.4.1-alpha.1` 仍为 v3）将 workspace 与 schedule 存储域升级到
  v3，并在 workspace 会话的首个 turn 写入 `environment/change`。更早的 DSH 会拒绝
  读取升级后的 `workspace.json` / `schedule.json`，也不能打开在 0.4.0-alpha.1 及更高
  版本中运行过 turn 的 workspace 会话；**双系统两侧应使用同一 DSH 版本**，升级前请备份
  `$DSH_HOME/storages/workspace.json` 与 `schedule.json`。
- `storage-json` 等数据后端行只存在于 Web/Desktop 组合中；在未挂载该行的旧
  profile 中，对应 patch 会被跳过，其余数据层重定向仍然生效。

### Node.js

- DSH 0.3.0 与 0.4.x（含 `0.4.1-alpha.1`）要求 Node.js `^24.22.3 || >=26.13.1`
  （24.x 需为 24.22.3 或更高，26.x 需为 26.13.1 或更高）；更早的 DSH 版本按其自身
  要求执行。

---

## Project layout / 目录结构

```
index.js             Host 插件：Config schema + workingDirectory 包装 + workspace registry 包装 + sidecar 同步
client.js            客户端插件：settings.section + plugins.row.config 设置入口；插件详情页更新提示与更新按钮（plugins.detail.badge/actions/section，经 pluginManager Remote）
lib/translate.js     纯函数路径翻译（前缀匹配 / 分隔符转换 / 幂等）
lib/config.js        自适应 Config（schemastery volatile 表单 / 零依赖回退）
lib/workspace.js     工作区 registry 路径翻译层（兼容 workspace / workspaceRegistry 与 0.4.0+ 的 environments 表；indexHeaders 解析前翻译 + 启动后重建索引；读取边界 native 视图，存储拼写保留）
cordis.patch.yml     bundle patch：数据层重定向 + 插件行注册
locale/              插件元数据（en/zh）
icon.svg             图标
test/                单元测试（node --test）
```

`client.js` 运行在浏览器里，通过 `configForms`（0.1.7+）或旧 `settingsScope`
（0.1.0–0.1.6）服务读写 profile 中同一份配置；编辑保存后由 Host 侧 `settings` 事件
实时同步，无需重启。数据层的 `dataRootWindows` /
`dataRootLinux` 字段由 Host 插件同步到一个每系统一个的 sidecar 文件
（`<dsh-home>/shared-sessions/data-root.json`），`cordis.patch.yml` 中的 `!!js`
表达式在数据后端构造时读取它。

---

## Changelog / 更新记录

### 0.3.0

- 版本号更新为 **0.3.0**。
- 新增检查更新功能：在 DSH **Plugins** 页的插件详情中注册 `plugins.detail.badge`、
  `plugins.detail.actions` 与 `plugins.detail.section`，打开详情页时读取安装来源仓库
  的最新 `package.json` 版本；发现新版本时显示更新徽标、头部更新按钮、版本说明与
  **Update to vX / 更新到 vX** 按钮。
- 更新通过 DSH 插件管理器完成：未固定 commit 的 GitHub 安装使用固定到最新 commit
  的 spec（`github:<owner>/<repo>#<full sha>`）调用 `installBundle`；已固定 commit
  的 Git 安装走 `updateBundle`。更新入口使用 `remote:pluginManager`，在旧版 DSH 或
  未提供该 Remote 命名空间时自动隐藏，不影响原有设置页与插件功能。
- 手动 **Check for updates / 检查更新** 与 5 分钟内自动检查缓存可避免重复请求；
  只从 GitHub 读取公开版本信息，不发送本机数据。

### 0.2.4

- 版本号更新为 **0.2.4**。
- 适配 DSH `0.4.1-alpha.1`：核对 `0.4.0-alpha.2` 至 `0.4.1-alpha.1` 的升级指南，
  本插件使用的 `workingDirectory`、`workspaceRegistry`（含 v3 `environments` 表）、
  `settings` / 客户端 `configForms` 与数据后端配置键均无破坏性变化，
  `dsh.bundle` / `dsh.client` 清单格式也保持不变；在 0.4.1-alpha.1 上插件可正常加载
  （设置页与配置表单可用），无需修改实现。
- 更新 README 支持版本清单：截至 2026-12-31 的 **62 个已发布版本**，新增
  `0.4.0-alpha.2` / `0.4.0-alpha.3` / `0.4.0-rc.1` / `0.4.0-rc.2` / `0.4.1-alpha.1`；
  npm `latest` / `next` 为 `0.4.0-rc.2`，`alpha` 为 `0.4.1-alpha.1`。
- 修正 `engines.dsh` 预发布版覆盖说明：DSH 的版本判定启用 `includePrerelease`，
  `>=0.4.0-0 <0.5.0-0` 已覆盖整个 0.4.x 版本线（含后续预发布版）。

### 0.2.3

- 版本号更新为 **0.2.3**。
- 将 `engines.dsh` 扩展到 DSH 最初版本 `0.0.1-rc.1` 到当前 `0.4.0-alpha.1` 的全部
  **57 个已发布版本**，覆盖 0.0.1 / 0.1.x / 0.2.x / 0.3.x / 0.4.x 全版本线。
- Host 工作区层同时兼容 0.0.1-rc.1 / -rc.2 的 `ctx.workspace` 与后续的
  `ctx.workspaceRegistry`；兼容旧 `host.sessionPath`、`host.candidateMatches` /
  `host.sessionHeader`，并适配 `0.4.0-alpha.1` 的 workspace 存储域 v3：
  `environments` 表的目录资源按当前系统拼写读取、写入时保留未改动的存储拼写，
  v3 workspace 记录不再被补写 `path` 字段。
- Client 移除对 `@deepseek-ai/dsh-client-ui-plugin-manager` 的 manifest 注入依赖
  （该包在 0.1.7 之前不存在），并兼容旧 `ctx.settingsScope`（0.1.0–0.1.6）与
  `ctx.configForms`（0.1.7+）；Host 侧同时通过旧 `ctx.settings.register` 注册配置
  命名空间，使 0.1.0–0.1.6 的设置页可以读写本插件配置。
- 适配官方 Windows 桌面客户端：`stable` / `nightly` 更新源 `0.3.0-rc.5`，
  `develop` 更新源 `0.4.0-alpha.1`（内置 dsh 运行时同版本号），并补充
  `desktop` profile、sidecar 路径、安装/更新方式及桌面端自带 Node.js/pnpm 的说明。
- 在 README 中补充旧版本限制与升级提示：`0.2.1-alpha.2` 之前的 DSH 没有
  `workingDirectory` 服务，目录翻译层不会挂载；0.0.1 没有配置表单服务；0.4.0-alpha.1
  升级 workspace/schedule 存储域到 v3 后，更早的 DSH 无法读取升级后的文件。

### 0.2.2

- 适配 DSH 0.3.0：支持 npm `latest`（`0.3.0-rc.3`）和 `next`（`0.3.0-rc.4`），
  `engines.dsh` 增加 `^0.3.0-rc.3` 并保留原有 0.2.x 版本线声明。
- 修复工作区路径层：在 `indexHeaders` 解析 cwd 之前翻译 `header.cwd`，并在插件
  挂载后重建启动时已缓存的头部索引，避免跨系统会话被 `workspaceRegistry` 从成员中
  过滤；`indexHeader` 保留 DSH 0.3.0 传入的已解析 `cwd` 参数。
- 更新 README 中的安装/更新步骤、DSH 版本列表与 Node.js 要求。

---

## License / 许可

MIT
