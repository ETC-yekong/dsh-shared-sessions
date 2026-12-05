# dsh-shared-sessions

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
   读取）呈现**本系统拼写**的视图，存进去的路径写法原样保留——会话在哪个系统创建
   都能在两边正常归属。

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
dsh-shared-sessions: "github:<your-account>/dsh-shared-sessions"
```

4. 等待 pnpm 拉取并安装；安装完成后若插件行显示未启用（disabled），
   对该插件行做一次 **enabled 切换**（先关再开），触发重组（recompose）加载。

> 若仓库不在默认分支（如 `main`），可在 spec 末尾加 `#<branch>`：
> `dsh-shared-sessions: "github:<your-account>/dsh-shared-sessions#main"`。

### From a local folder (development) / 本地目录安装（开发用）

在 Plugins 页的 **Add plugin** 中粘贴插件**绝对路径**（如
`/run/media/yekong/Share/Projects/Plugin-Create/dsh-shared-sessions` 或
`D:\Share\Projects\dsh-shared-sessions`），DSH 会把该目录作为 bundle 安装进当前
profile。本地安装便于热迭代；改动 `client.js` / `package.json` 后仍需对插件行做
一次 enabled 切换并刷新浏览器，改动 `index.js` / `lib` / `cordis.patch.yml` 后需
重启 DSH 宿主。

> 依赖说明：插件声明 `@deepseek-ai/schemastery` 作为运行时依赖。pnpm 安装时它会
> 进入插件自身的 `node_modules`；若因故解析不到（如本地符号链接开发），插件自动
> 回退到零依赖的手写校验，字段与默认值语义完全一致，只是设置页表单退化为普通配置
> 校验。

---

## Configuration / 配置

安装后，在 DSH 的设置界面里有两处入口（插件自带客户端插件注册，浏览器端渲染原生
表单，不依赖手写 YAML）：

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

## Requirements / 运行要求

### Supported DSH versions / 支持的 DSH 版本

**范围**：`>= 0.2.0-rc.1` 且 `< 0.3.0`（即 0.2.x 全版本线，见 `engines.dsh`）。
当前已发布且受支持的版本（截至 2026-12 检查 npm registry）：

```
0.2.0-rc.1  0.2.0-rc.2
0.2.1-alpha.1  0.2.1-alpha.2  0.2.1-alpha.3  0.2.1-alpha.4  0.2.1-alpha.5
0.2.1-rc.1  0.2.1-rc.2  0.2.1-rc.3  0.2.1-rc.4  0.2.1-rc.5
0.2.2-alpha.2  0.2.2-alpha.3
0.2.2-rc.1  0.2.2-rc.2  0.2.2-rc.3  0.2.2-rc.4  0.2.2-rc.5
0.2.3-alpha.1  0.2.3-alpha.2  0.2.3-alpha.3
```

后续任何 0.2.x 预发布/稳定版（如 `0.2.4-*`、`0.2.9`）也会被自动覆盖。

**注意事项**：

- DSH 目前尚无正式稳定版（npm `latest` 仍是预发布 `0.2.2-rc.5`），因此不存在「稳定版 + 前两个」的映射；本插件按「覆盖最新 0.2.x 全部版本线」处理。
- **不支持** 0.1.x / 0.0.x 及未来的 0.3.x。

### Node.js

- Node.js `>= 20`。

---

## Project layout / 目录结构

```
index.js             Host 插件：Config schema + workingDirectory 包装 + workspace registry 包装 + sidecar 同步
client.js            客户端插件：settings.section + plugins.row.config 设置入口
lib/translate.js     纯函数路径翻译（前缀匹配 / 分隔符转换 / 幂等）
lib/config.js        自适应 Config（schemastery volatile 表单 / 零依赖回退）
lib/workspace.js     workspaceRegistry 路径翻译层（读取边界 native 视图，存储拼写保留）
cordis.patch.yml     bundle patch：数据层重定向 + 插件行注册
locale/              插件元数据（en/zh）
icon.svg             图标
test/                单元测试（node --test）
```

`client.js` 运行在浏览器里，通过 `configForms` 服务读写 profile 中同一份配置；编辑
保存后由 Host 侧 `settings` 事件实时同步，无需重启。数据层的 `dataRootWindows` /
`dataRootLinux` 字段由 Host 插件同步到一个每系统一个的 sidecar 文件
（`<dsh-home>/shared-sessions/data-root.json`），`cordis.patch.yml` 中的 `!!js`
表达式在数据后端构造时读取它。

---

## License / 许可

MIT