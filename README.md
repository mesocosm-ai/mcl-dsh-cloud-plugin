# 云端 Space（Cloud Space）· DSH 插件

把 Mesocosm 云端 Space 搬进 DeepSeek Harness 的右侧栏：登录一次，就能在 DSH
里打开托管的 MCL 页面，让 Agent 直接改页面、改服务、跑编译，也能把云页面里的
任务交给本机 DSH 执行。

包名：`@mcl-space/dsh-cloud-plugin` ｜ [English](#english)

## 它解决什么问题

- **不用来回切浏览器**：云 Space 的页面、文件和数据都在右侧栏里打开，改完立刻看效果。
- **Agent 拿得到真实上下文**：十个 `cloud_space_*` 工具（六个托管 + 四个本地预览）直接读写云 Space 的 MCL/MCS
  源码；用 `/` 引用一个 Space，会把它的 `SPACE.md` 注入当前会话。
- **改完能验证**：编辑后用 `cloud_space_compile` 编译，用 `cloud_space_invoke`
  跑一次服务和页面动作，不用等发布。
- **凭据不离开 Host**：Mesocosm 登录态只存在 Host 的 `ctx.credentials`，侧栏和
  页面拿不到 token。
- **云页面能反向调用本机 DSH**：侧栏在线时，从云 Space 发起的 Agent 任务会落到
  这台 DSH 执行，结果回写页面。

## 效果

![云端 Space 在 DSH 右侧栏中的效果：Space 列表、渲染出的 MCL 页面，以及 Agent 正在修改一个区块](https://www.mesocosm.im/hero/dsh-space-hero-en.gif)

## 安装

### 方式一：在 DSH 插件页安装（推荐）

不用终端，最省事：

1. 打开 DSH 侧栏的 **插件（Plugins）**，点 **添加插件（Add plugin）**。
2. 粘贴插件下载地址：

```text
https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin/releases/download/v0.16.0/mcl-space-dsh-cloud-plugin-0.16.0.tgz
```

3. 确认安装；完成后如果还没启用，点 **立即启用**（或在已安装插件里打开它）。
4. 刷新或重启 DSH。

这里填的是压缩包下载地址，不是 npm 包名。包内容和 npm 版本完全一致。

### 方式二：npm

```sh
dsh plugin --profile desktop add @mcl-space/dsh-cloud-plugin
```

`desktop` 换成你实际使用的 profile（例如 `web`）。装完重启 DSH；后续升级只需
重新执行同一条命令并带上新版本号，或使用 DSH 的插件更新入口。

### 方式三：Discover 插件库（实验）

1. DSH → **插件（Plugins）** → **实验插件** → 打开 **自定义插件索引（Custom plugin indexes）**。
2. 切到 **Discover** → **添加索引源**，填：

```text
https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/index.json
```

3. 在「云端 Space」卡片上点 **安装**，确认来源后完成。

### 方式四：GitHub commit

```sh
dsh plugin --profile desktop add \
  "git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#<40-hex-commit>"
```

commit 从 [Releases](https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin/releases)
对应 tag 上取 40 位 SHA；这种装法不走 npm registry。

### 装完三步

1. 在 DSH 插件页确认 `@mcl-space/dsh-cloud-plugin` 已启用（没启用就点「立即启用」），
   然后刷新或重启 DSH。
2. 打开右侧栏的 **云端 Space**，用 Mesocosm 账号登录。
3. 新建一个会话，执行 `cloud_space_list`；能列出你的 Space 就说明工具和登录都就绪。

## 怎么用

### 打开和编辑 Space

在侧栏列表里点一个 Space，就会加载它真实的 MCL 页面。页面里的操作走云端运行时，
和你直接在 Mesocosm 网站里操作一致。

需要改东西时，直接让 Agent 动手，例如：

```text
把 /sub_pages/plan 的看板列宽调窄一点，改完编译确认
```

Agent 会用 `cloud_space_inspect` 读源码、`cloud_space_write` 写文件（带 etag
乐观锁，冲突会提示），再用 `cloud_space_compile` 验证。

### 用 `/` 引用 Space

在 DSH 输入框里输入 `/`，选择「云端 Space」，挑一个 Space；它会：

- 在右侧栏打开这个 Space；
- 插入 `/cloud-space-<Space ID>` 引用；
- 发送消息时把该 Space 的 `SPACE.md` 注入当前会话（同一会话 + 同一版本只注入一次）。

这样 Agent 不用你反复贴背景，就知道这个 Space 的约定和结构。

### 从云 Space 给 DSH 下发任务

云页面里的 Agent 任务可以交给本机 DSH：侧栏在线时，Host 会认领任务、在发起任务的
工作区里创建会话并执行，结果回写页面。适合让云端的表单/看板直接驱动本地 Agent。

### 十个 Agent 工具

| 工具 | 作用 |
| --- | --- |
| `cloud_space_list` | 列出账号下的云端 Space |
| `cloud_space_inspect` | 读取文件、目录、页面结构，或渲染页面为纯文本；默认 `summary` 档，schema 按需展开 |
| `cloud_space_create` | 新建 Space（可选模板） |
| `cloud_space_write` | 写入/替换文件，带 `expected_etag` 乐观锁 |
| `cloud_space_invoke` | 调用 MCS 服务或页面动作 |
| `cloud_space_compile` | 编译 MCL/MCS，返回诊断 |
| `cloud_space_preview_open` | 在本地 Chromium 里打开 Space 页面预览，返回 `previewId` |
| `cloud_space_preview_get` | 读取预览状态、当前路由与控制台错误 |
| `cloud_space_preview_reset` | 重置预览到初始页面 |
| `cloud_space_preview_close` | 关闭预览并释放进程 |

读取有预算：`cloud_space_inspect` 默认 `verbosity: "summary"`，只给方法名 / 描述 / 计数，
不展开 `input_schema`；查单个方法用 `method: "save_task"`。推荐顺序是**先聚合、后局部**：
先 `cloud_space_invoke` 调用 Space 自带的 `overview` / `board` 之类聚合方法，再按 target
局部 inspect；一上来就要 `["mcl","mcs","data","files"]` 会把本 Space 的 ~184 KB 编译
产物拉回来并被截断。响应里的 `_meta.bytes` 是实际渲染字节数；超过 24 KB 时返回按 target
的计数 `summary`，并把完整 JSON 落到工作区 `.dsh/spill/`（用 `read` / `grep` 打开）。

### 编写 skill

插件自带 `cloud-space-mcl-code-editor` skill：MCL 页面和 MCS 服务的写法、数据视图、
表单动作、编译验证和常见坑都在里面。装好插件后，新会话会自动带上这个 skill。

## 权限与安全

- 登录态只存在 Host，侧栏和渲染页面拿不到 token；请求由 Host 签名发往
  `api.mesocosm.im`。
- 页面动作在云端运行时执行；写文件要带当前 etag，避免覆盖别人的修改。
- 停用插件只会移除侧栏、托管工具、预览工具和 skill；Space 及其数据仍留在 Mesocosm。
- 需要 `@deepseek-ai/schemastery` 一个运行时依赖；renderer 已经打进 client，
  安装时不会联网拉额外脚本。

## 兼容性与排错

- 支持 DSH `>=0.4.0-rc.1`（在 0.4.0-rc.1 上验证）。0.4 把 Workspace 的目录移到
  environment，插件改用 `workspaceRegistry.environments.mainDirectory()` 读取；
  `Workspace.path` 只作为 0.3 回退保留。
- 需要能访问 `https://api.mesocosm.im` 与 `https://www.mesocosm.im`。

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 右侧栏没有「云端 Space」 | bundle 未启用，或安装后没重启 | 插件页启用 → 重启 DSH → 刷新 |
| 工具返回 `AUTH_REQUIRED` | 还没登录，或登录已过期 | 在侧栏「云端 Space」重新登录 |
| 装了新版本，工具/技能没变化 | 旧会话保留启动时的目录 | 新建一个 DSH 会话 |
| npm 装不上或 404 | 版本未发布 / registry 不可达 | 用上面的 GitHub Release 压缩包兜底 |
| 页面空白或加载失败 | 网络到 `api.mesocosm.im` 不通 | 检查网络后退出重登 |
| 写文件提示冲突 | 文件已被其他改动更新 | 用 `cloud_space_inspect` 重读，再基于新 etag 写入 |

## 本地预览（可选，开发者配置）

Mesocosm 客户端的云 Space 面板已接入本地预览（Host `0.16.0` / 客户端云 Space bundle `0.3.0`）：在原有 6 个托管工具之外注册 `cloud_space_preview_open/get/reset/close`，统一的 `cloud_space_invoke` 接受 `previewId`，用真实 Chromium + 生产 DOM 渲染器执行本地点击/输入/路由等。预览使用客户端自带 Python/Pydantic 和插件内自包含的 SDK + 纯 Python WebSocket 运行时，不把包安装到宿主 Space 或回退到生产，也无需额外 SDK checkout。运行预览需本机有 Google Chrome 或 Chromium（可用配置指定），不会自动下载浏览器。普通托管工具保持不变。

`0.16.0` 起插件包自带预览运行时，安装后即可用这四个预览工具；运行预览需本机有 Google Chrome 或 Chromium，不会自动下载浏览器，也不需要 Mesocosm 客户端参与（客户端侧的预览入口另见 [本地预览说明](docs/preview-local.md)）。完整配置、工具/错误语义与已知限制见 [本地预览说明](docs/preview-local.md) 与 [实测记录](docs/preview-verification.md)。

## 配置（可选）

一般不用改。需要指向测试环境时，在 profile 的 `mcl-cloud` 行覆盖：

```yaml
- id: mcl-cloud
  config:
    apiBase: 'https://api.mesocosm.im/api/cloud/v1'
    webOrigin: 'https://www.mesocosm.im'
    clientVersion: 'dsh-cloud-plugin/0.16.0'
    timeoutMs: 30000
    # 本地预览可选；不配置时不会自动指向任意 SDK 或浏览器
    # previewSdkRoot: '/path/to/mesocosm'
    # previewPython: '/path/to/python'
    # previewWorkspaceRoot: '/allowed/local/drafts'
    # previewIdleTimeoutSec: 1800
```

完整字段（含 `allowInsecureHttp`、Agent worker 参数、本地预览）见
[docs/install.md](docs/install.md)。

## 文档

- [安装、升级与卸载](docs/install.md)
- [插件索引与 Discover](docs/market.md)
- [权限、限制与非目标](docs/limitations.md)
- [发布校验矩阵](docs/release-verification.md)
- [回滚手册](docs/rollback.md)
- [认证与 token 生命周期](docs/auth.md)
- [本地 MCL 预览：配置与边界](docs/preview-local.md)
- [本地预览实测记录（待验收含已知缺口）](docs/preview-verification.md)

## License

MIT。renderer 的第三方许可见
[client/THIRD_PARTY_NOTICES.md](client/THIRD_PARTY_NOTICES.md)。

---

## English

**Cloud Space for DeepSeek Harness** — open, inspect and edit Mesocosm cloud
Spaces in the DSH right sidebar, and let Agent change their MCL pages and MCS
services with ten `cloud_space_*` tools (six hosted, four local preview). A `/` reference injects a Space's
`SPACE.md` into the session; while the tab is online, Agent tasks started from a
cloud page can run on this DSH. Credentials stay in the Host.

Package: `@mcl-space/dsh-cloud-plugin`.

Recommended: open **Plugins → Add plugin** in DSH and paste the release
tarball URL:

```text
https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin/releases/download/v0.16.0/mcl-space-dsh-cloud-plugin-0.16.0.tgz
```

Or install from the registry or a pinned commit:

```sh
# npm
dsh plugin --profile desktop add @mcl-space/dsh-cloud-plugin

# GitHub, pinned to a 40-hex commit
dsh plugin --profile desktop add \
  "git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#<40-hex-commit>"
```

After installing, enable the bundle, open **Cloud Space** in the right sidebar,
sign in, then run `cloud_space_list` in a new session.

- **Tools**: list, inspect, create, write, invoke, compile.
- **Skill**: `cloud-space-mcl-code-editor` for hosted MCL/MCS authoring.
- **Compatibility**: DSH `>=0.4.0-rc.1`.
- **Docs**: [install](docs/install.md) · [plugin index](docs/market.md) ·
  [limitations](docs/limitations.md) · [rollback](docs/rollback.md).

MIT.
