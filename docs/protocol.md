# Pier 协议 v1.104

> 实现：`packages/protocol`（zod schema + TS 类型，Host 与所有客户端共享）。
> 本文档描述线上格式与语义；字段的权威定义以 `packages/protocol/src` 为准。

## 1. 传输与帧

- 传输：WebSocket，**文本帧**，每帧一个 JSON 对象。二进制帧会被拒绝（关闭码 1003）。
- 本地连接：Host 仅监听 `127.0.0.1`，帧为明文。
- 远程连接（开启远程访问后，默认端口 7433）：先完成 Noise 握手（配对用 XX，之后用 IK），之后每一帧都是加密帧 `{ "t": "enc", "n": <nonce>, "c": <ciphertext> }`，其明文即本文档的帧；双方都支持时，较大的帧在加密前用 raw DEFLATE 压缩（握手能力 `deflate`）。握手、配对、压缩与吊销见 [`docs/security.md`](security.md)。
- 帧类型：

```jsonc
// 客户端 → Host：请求
{ "type": "req", "id": "r1", "method": "session.prompt", "params": { "sessionId": "…", "text": "…" } }

// Host → 客户端：响应（与请求 id 对应；同一连接上的响应可能乱序到达）
{ "type": "res", "id": "r1", "ok": true, "result": { "accepted": true } }
{ "type": "res", "id": "r1", "ok": false, "error": { "code": "NOT_FOUND", "message": "…", "data": … } }

// Host → 客户端：事件
{ "type": "evt", "sessionId": "…", "seq": 42, "event": { "type": "message_update", … } }
{ "type": "evt", "event": { "type": "host.notice", … } }   // Host 级事件：无 sessionId / seq
```

- `id`：1–128 字符，由客户端生成，仅在本连接内唯一即可。
- 无法解析的帧返回 `id: ""` 的 `BAD_REQUEST` 响应。

### 错误码

| code | 含义 |
|---|---|
| `BAD_REQUEST` | 帧或参数校验失败（`data` 为 zod issues） |
| `UNAUTHENTICATED` | 尚未完成 `host.hello`，或 token 错误（Host 随后关闭连接，关闭码 4401） |
| `FORBIDDEN` | 已认证但无权调用（例如远程设备调用仅限本地的方法） |
| `NOT_FOUND` | 工作区 / 会话 / 模型不存在，或会话未在活跃池中 |
| `CONFLICT` | 目标状态不允许（会话运行中、会话文件被外部修改、被其他 Host 锁定等） |
| `PROTOCOL_MISMATCH` | 主版本不一致；`data.hostVersion` 为 Host 的版本 |
| `UNSUPPORTED` | 协议已定义但此 Host 尚未实现 |
| `TIMEOUT` | 客户端本地超时（Host 不会返回此码） |
| `INTERNAL` | 未预期的 Host 错误 |

### 关闭码

| 关闭码 | 含义 | 客户端应 |
|---|---|---|
| 1003 | 收到二进制帧 | 修复客户端 |
| 1013 | 发送缓冲超过上限（客户端跟不上；远程连接 16 MiB，本机网关 256 MiB） | 重连并按 seq 恢复 |
| 4400 | 远程：握手失败、配对失败，或收到无法解密的帧 | 按错误提示处理 |
| 4401 | `host.hello` 失败或超时 | 不要自动重试（token / 版本错误） |
| 4403 | 远程：设备未登记或已被吊销（握手时的 `error` 帧 code 为 `UNKNOWN_DEVICE`） | 停止重连，提示重新配对（`@pier/client` 默认把它视为终止） |
| 4410 | 远程：桌面关闭了远程访问（或关闭了中继，经中继和 P2P 的连接随之断开） | 稍后重连 |
| 4604 / 4608 / 4629 | 中继：电脑不在线 / 电脑没有及时接起 / 中继的连接数或速率限制（见 [`apps/relay`](../apps/relay/README.md)） | 尝试其他路径，稍后重连 |
| 4404 | 本地 `/peer/<id>`：该电脑未配对（或已在本机移除）；`host.hello` 同时返回 `NOT_FOUND` | 不要重连 |
| 4502 | 本地 `/peer/<id>`：连不上那台电脑，或与它的连接中断（原因写在 reason 中） | 稍后重连 |

自 1.55 起，`remote.status`、`device.list`、`peer.list` 可由已配对设备只读查询；所有配对和访问配置写操作仍仅限本地，对应管理事件也仍仅发送给本地。远程设置页通过轮询刷新，不接收配对请求或配对链接。

## 2. 握手与版本

连接后第一个请求必须是 `host.hello`；在其成功前，其他请求返回 `UNAUTHENTICATED`。10 秒内未完成握手的连接会被关闭。握手完成前 Host 按顺序处理帧，因此客户端可以在 `host.hello` 之后立即流水线发送请求。

```jsonc
{ "type": "req", "id": "h", "method": "host.hello", "params": {
  "protocolVersion": "1.30",
  "client": { "name": "pier-desktop", "version": "0.1.0", "platform": "darwin" },
  "token": "<本地 token>",       // 本地连接必填；远程连接由加密通道认证，不需要
  "coalesceMs": 50,              // 可选：合并流式增量的窗口（0–1000ms，默认 0）
  "imageRefs": true              // 可选（1.85）：转录中较大的图片以引用发送，见 §5「图片引用」
}}
// → { protocolVersion, host: HostInfo, connectionId, device?: { id, name } }   // device 仅远程连接
```

- 版本号为 `<major>.<minor>`，`PROTOCOL_VERSION` 由 `@pier/protocol` 导出。主版本不同 → `PROTOCOL_MISMATCH`；次版本只做向后兼容的新增（新方法、新可选参数、新事件），客户端必须忽略未知事件类型和未知字段。
- **本地 token**：Host 启动时生成（或取 `PIER_LOCAL_TOKEN`），通过 stdout 的 `pier.ready` 行交给 Tauri，并写入 `~/.pier/run/host.json`（0600）供本地调试工具使用。浏览器 WebSocket 无法设置请求头，所以 token 放在 `host.hello` 中而不是 URL 里（避免进入日志）。
- **远程连接**：握手已经认证了设备，`host.hello` 只再确认设备仍已登记；设备已被吊销时返回 `UNAUTHENTICATED`。远程连接收不到仅限本地的 Host 事件（§4.3）。
- **Origin 校验（本地连接）**：带 `Origin` 头的连接只允许 Tauri WebView 的来源（`tauri://localhost`、`http(s)://tauri.localhost`、开发时的 `http://localhost:1420`），其他网页在握手阶段即被拒绝（HTTP 403）。无 `Origin` 的连接（CLI）允许，但仍须 token。远程监听不检查 Origin（React Native 在 Android 上会自动附带），认证完全由加密通道完成。

## 3. 方法

协议 1.57 新增主机目录传输，1.58 新增主机目录文件管理。已认证的本机和配对客户端可以在 Host 进程的文件权限范围内使用，无需登记工作区。`directory` 必须是绝对路径（否则 `BAD_REQUEST`），`path` 是相对它的路径，规则同 `workspace.files`（不能是绝对路径、不能含 `..`，需要条目的方法不能指向目录本身）。主机目录不是边界：1.58 起除 `host.uploadStart` 外，路径中的符号链接无论指向哪里都会被跟随，因此指向其他目录的链接列为 `directory`，链接的文件可以预览和下载；结果中的路径仍相对 `directory`。其他错误、冲突、覆盖与删除规则与对应的 `workspace.*` 方法相同。远程调用 `host.readBytes` 的首块以及除 `host.files` 外的其他方法写入审计日志（目录、路径、写入字节数或复制 / 移动的目标，不记录文件内容）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `host.files` | `{ directory? }` | 省略目录时从主目录开始。返回 `WorkspaceFilesResult` 及绝对目录 `directory`、可选上级 `parent` 和平台分隔符 `separator`。 |
| `host.readBytes` | `{ directory, path, offset, length }` | 读取绝对目录下指定相对路径的一块，返回 `WorkspaceFileBytes`。 |
| `host.uploadStart` | `{ directory, path, size, overwrite?, resume? }` | 返回 `WorkspaceUploadStart`。续传规则同 `workspace.uploadStart`（1.93）。当前连接通过 `workspace.uploadChunk`、`workspace.uploadFinish` 或 `workspace.uploadCancel` 继续操作。 |
| `host.readFile` | `{ directory, path }` | `WorkspaceFileContent`（1.58），类型与大小限制同 `workspace.readFile`。 |
| `host.writeFile` | `{ directory, path, text, expectedModifiedAt? }` | `{ path, size, modifiedAt }`（1.58），用 UTF-8 文本覆盖已有文件，规则同 `workspace.writeFile`。 |
| `host.createFile` | `{ directory, path }` | `{ path, size, modifiedAt }`（1.58），规则同 `workspace.createFile`，缺少的上级目录自动创建，不覆盖已有条目。 |
| `host.createDirectory` | `{ directory, path }` | `{ path }`（1.58），规则同 `workspace.createDirectory`。 |
| `host.deletePath` | `{ directory, path }` | `{ path, kind }`（1.58），永久删除文件、目录（连同内容）或符号链接本身，规则同 `workspace.deletePath`。 |
| `host.transferPath` | `{ directory, path, destinationDirectory, destinationPath, mode: "copy"\|"move", overwrite? }` | `{ sourcePath, path, kind }`（1.58），在同一 Host 的两个目录之间复制、移动或重命名完整项目，规则同 `workspace.transferPath`；`sourcePath` 相对 `directory`，`path` 相对 `destinationDirectory`。 |

参数中的 `sessionId` 均为 pi 会话 ID。标注 🔒 的方法仅本地桌面连接可调用（`LOCAL_ONLY_METHODS`），它们决定谁能连接这台电脑：设备修改、远程访问配置与 `peer.*` 写操作，另外还有在本机回环地址上监听的 `loopback.*`（1.28）。配对（`pairing.*`）在 1.83 及以前也仅限本地，1.84 起已配对的设备可以为这台电脑生成配对码并确认出示该配对码的设备（见「远程访问、配对与设备」）。其余方法对已配对的远程设备（手机和其他电脑）同样开放（1.10）：配对即完全信任，可以管理工作区与审批策略、编辑文件、配置服务商与模型、账号和扩展；1.9 及以前这些方法也仅限本地。

### host

| 方法 | 参数 | 结果 |
|---|---|---|
| `host.hello` | 见上 | `{ protocolVersion, host, connectionId }` |
| `host.info` | – | `HostInfo`（hostId、hostName、version、protocolVersion、platform、piVersion、piLoading?、agentDir）。`piVersion` 是 Host 已加载的 pi 版本；1.61 起 pi 是用户自己的安装，没有可用的 pi 时为 `""`（原因见 `runtime.list`）。`piLoading`（1.83）为 `true` 表示 Host 找到了 pi、还没加载完，此时 `piVersion` 为 `""`；加载结束（成功或失败）后 Host 广播 `runtime.changed`（`runtime: "pi"`），客户端重新读取 `host.info`，见下文「pi（1.61）」 |
| `host.logs` | – | `{ lines: string[] }`（1.55）：本次 Host 进程的内存诊断日志，最多 2000 行 / 256000 字符，每行最多 4096 字符加省略号；过滤终端控制字符、常见凭据与 URL 查询参数。不读取任意文件、会话内容或桌面监督进程日志；已配对设备可读取，客户端定时刷新 |
| `host.listDirectories` | `{ path?(绝对路径) }` | `HostDirectoryListing`：`{ path, parent?, home, separator, entries: { name, path, symlink? }[], truncated?, total? }`；列出 Host 上一个目录的子目录（含指向目录的符号链接），用于在其他电脑上选择工作区（1.10）。省略 `path` 时为用户主目录；`path` 不做 realpath，`parent` 在文件系统根目录时省略。按名称自然排序，最多 2000 项，超出时 `truncated: true` 并给出 `total`。相对路径或不是目录时 `BAD_REQUEST`，不存在时 `NOT_FOUND`，无权限时 `FORBIDDEN` |
| `host.listDrives`（1.82） | – | `{ drives: string[] }`，按字母顺序返回 Windows Host 进程可见的逻辑盘根路径（如 `C:\`、`D:\`）。每次请求读取当前盘符，其他平台返回空数组。进入盘根目录使用 `host.listDirectories` |
| `host.stats` | – | `HostStats`：`{ sampledAt, platform, uptime(秒), cpu: { usage(0–1), cores, model?, loadAverage?[1/5/15 分钟] }, memory: { total, used }, disk?: { path, total, used, available }, network?: { rxRate, txRate, rxTotal, txTotal }, hostRss }`；Host 所在电脑的资源占用（1.12），大小单位为字节，速率为字节/秒。`cpu.usage` 与网络速率按与上一次采样的差值计算（上一次采样超过 10 秒时先取 0.4 秒的基线），1 秒内的重复调用共用一次采样。内存 `used` 不含可回收的缓存（Linux 为 `MemTotal - MemAvailable`，macOS 按 `vm_stat` 计算）；`disk` 为用户主目录所在的文件系统；`network` 统计物理网卡（Linux 上没有物理网卡时统计除回环外的全部网卡，macOS 为 `en*`，Windows 为 `netstat -e` 的总计），无法读取时省略；Windows 上没有 `loadAverage`；`hostRss` 为 Pier Host 进程的常驻内存。对已配对设备开放 |

### 应用更新（1.13）

Host 在桌面端中运行时（Tauri 以 `--watch-stdin` 启动 sidecar），通过 sidecar 的 stdio 驱动桌面端的更新器，让已配对的电脑和手机可以远程更新这台电脑上的 Pier。只会安装 GitHub 最新正式版中、用桌面端内置公钥校验过签名的更新包，协议 1.59 支持在目标电脑上保存 HTTPS 加速前缀。远程调用 `update.install` 和 `update.setMirror` 写入审计日志。

已安装且由 systemd 托管的 Linux 单文件服务也实现同一组 `update.*` 方法，无需更改协议：从固定 GitHub 仓库获取最新正式版，按 Release 的 SHA-256 和程序版本校验完整单文件，通过相同用户 / 系统 scope 的独立 systemd 临时服务安装、重启和失败回滚。这个路径不依赖 Tauri，通过镜像获取清单和程序时，从 GitHub API 独立核对最新正式版及其文件摘要，不支持续传；`autoCheck` 为 `false`。远程请求只能设置线路前缀，发布仓库和文件名由 Host 决定。便携运行、手动启动、无 systemd 及单文件内置桌面模式返回 `unsupported` 和说明性的 `error`。安装结果写入本地记录，重启或回滚后的 Host 会继续发送最终状态。

| 方法 | 参数 | 结果 |
|---|---|---|
| `update.status` | – | `AppUpdateStatus`：`{ state, currentVersion, autoCheck, mirrorPrefix?, version?, notes?, date?, downloaded, total?, error?, lastChecked?, installNeedsAuth? }`。`state` 为 `unsupported`（开发版本、未打包的构建、未由 systemd 托管的单文件、单文件内置桌面模式，或桌面端没有上报更新器）\|`idle`\|`checking`\|`upToDate`\|`available`\|`downloading`\|`installing`\|`error`；`version` / `notes` / `date` 为可安装的新版本（安装失败后仍保留，可重试）；`downloaded` / `total` 为已下载字节数与更新包大小，`available` / `error` 时非 0 表示该版本已下载了一部分（暂停或中断后的下载，安装时从断点继续；旧版桌面端此时为 0）；`downloading` 时的 `error` 是正在自动重试的原因；`installNeedsAuth` 表示安装时需要有人在那台电脑上输入管理员密码（Linux `.deb` / `.rpm`） |
| `update.setMirror` | `{ prefix: string }` | 保存目标主机的线路并重新检查，返回 `AppUpdateStatus`。`mirrorPrefix` 为空字符串表示 GitHub 直连，缺失表示更新器不支持远程选线。下载或安装时拒绝修改。 |
| `update.check` | – | `AppUpdateStatus`：立即检查一次（最长约 30 秒，客户端请放宽超时）。检查失败时返回 `state: "error"` 而不是错误响应 |
| `update.install` | – | `AppUpdateStatus`：还没有已知的新版本时先检查；有新版本时在后台开始下载（已下载过一部分时从断点继续），返回 `downloading`，之后 Host 与所有连接会随安装断开，桌面端安装完成后自动重启，客户端重连后在 `host.hello` 中看到新版本。已是最新版本时返回 `upToDate`，检查失败时返回 `error`，已在更新时返回当前状态。由远程设备发起时，Host 同时向本地连接发出 `host.notice`，告知谁在更新 |

没有可驱动的更新器时，`update.check` / `update.install` 返回 `UNSUPPORTED`，`update.status` 返回 `state: "unsupported"`；桌面端无法回答时返回 `INTERNAL`。更新器的每次状态变化（下载进度约每 200ms 一次）都以 `update.status` 事件发给所有连接。

sidecar 的 stdio 协议（每行一个 JSON 对象，stdout 上 `pier.ready` 之后）：Host 在 stdout 写 `{"type":"pier.shell.request","id","method":"update.check"|"update.install"|"update.setMirror","params"?:{"prefix":…}}`，桌面端在 stdin 回 `{"type":"pier.shell.response","id","ok":true,"result":AppUpdateStatus}` 或 `{"type":"pier.shell.response","id","ok":false,"error"}`，并在 Host 就绪时和每次状态变化时推送 `{"type":"pier.shell.updateStatus","status":AppUpdateStatus}`（缺省字段为 `null`）。

### 终端（1.18）

Host 可以在它所在的电脑上启动用户的 shell（Unix 上为 `$SHELL` 登录 shell，Windows 上为 PowerShell），让已配对的电脑远程打开终端。在桌面端中运行时使用桌面端的伪终端，桌面端在 Host 就绪时声明支持终端；没有桌面端时（服务器上的 `pier run` / systemd 服务、`pier` CLI 启动的临时 Host），Linux / macOS 上的 Pier 可执行文件（0.2.66 起）用自带的 Bun 伪终端自己启动 shell，不经过 stdio 协议。两种情况下 `HostInfo.terminals` 都为 `true`；Windows 上没有桌面端的 Host、在 Node 下运行的开发版 Host 和旧版本没有终端，`terminal.open` 返回 `UNSUPPORTED`。没有桌面端时的流量控制使用终端自身的 XON / XOFF：连接积压时向终端输入 XOFF、消化后输入 XON，正在输出的程序随之暂停；前台程序关闭了 `IXON`（例如全屏程序）时不发送，以免被当作按键。这些方法对已配对设备开放（配对即完全信任，远程终端与在那台电脑上登录等价），远程调用 `terminal.open` 写入审计日志（含目录，不记录输入内容）。

终端属于打开它的连接：输出和结束只发给这个连接，其他连接既看不到也不能操作（`NOT_FOUND`）；连接断开、Host 停止或桌面端退出时终端随之挂断，重连后不会恢复。每个连接最多 16 个、每个 Host 最多 64 个终端，超出时 `CONFLICT`。

| 方法 | 参数 | 结果 |
|---|---|---|
| `terminal.open` | `{ cwd?(绝对路径), cols, rows }` | `TerminalInfo`：`{ terminalId, shell, cwd }`。`cwd` 省略或不存在时从用户主目录启动；相对路径为 `BAD_REQUEST`，启动失败为 `INTERNAL`。`cols` / `rows` 为 2–1000。响应之前 shell 已经输出的内容在响应之后才以事件送达，所以客户端总是先拿到 `terminalId` |
| `terminal.write` | `{ terminalId, data, binary? }` | `{ written }`：写入输入（`data` 最长 1 MB，更长的粘贴请分段）。`binary` 表示每个字符是一个字节（xterm 的 `onBinary`）。终端已结束时 `written: false` 或 `NOT_FOUND` |
| `terminal.resize` | `{ terminalId, cols, rows }` | `{ resized }` |
| `terminal.close` | `{ terminalId }` | `{ closed }`：挂断 shell，随后收到 `terminal.exit` |

事件（§4.3）：`terminal.output` 带 `{ terminalId, data }`，`data` 为原始输出字节的 base64（UTF-8 字符可能跨两个事件）；`terminal.exit` 带 `{ terminalId, code, error? }`，之后不再有该终端的事件，`code` 为退出码（被信号结束或未知时为 `null`），`error` 表示终端丢失（例如桌面端退出）而不是程序结束。

输出有流量控制：某个连接待发送的数据超过约 2 MB 时（网络较慢），Host 让桌面端暂停读取该连接终端的输出（shell 写满伪终端缓冲区后阻塞），降到约 512 KB 以下再恢复，因此输出大量内容不会撑爆连接。

sidecar 的 stdio 协议：桌面端用 `--shell-terminals` 启动 Host，声明它能运行终端（这样在 Host 刚开始监听时就重连上来的电脑，`host.hello` 中也已经带有 `terminals`），并在 Host 就绪时再推送一次 `{"type":"pier.shell.capabilities","terminals":true}`。Host 用 `{"type":"pier.shell.request","id","method":"terminal.spawn","params":{"key","cwd"?,"cols","rows"}}` 启动 shell，桌面端回 `{"type":"pier.shell.response","id","ok":true,"result":{"id","shell","cwd"}}`；之后 Host 写 `{"type":"pier.shell.terminal","op":"write"|"resize"|"pause"|"resume"|"kill","id",…}`，桌面端推送 `{"type":"pier.shell.terminalOutput","key","data":"<base64>"}` 与最后一条 `{"type":"pier.shell.terminalExit","key","code"}`。`key` 由 Host 选定，所以在响应之前到达的输出也能对上终端；数字 `id` 用来发送输入。这些 shell 属于启动它们的那次 Host 运行，Host 停止、重启或崩溃时桌面端会把它们全部挂断。桌面窗口自己的内置终端与此无关，不经过 Host。

### workspace

| 方法 | 参数 | 结果 |
|---|---|---|
| `workspace.list` | – | `{ workspaces: WorkspaceInfo[] }` |
| `workspace.add` | `{ path(绝对路径), name?, policy? }` | `{ workspace }`；路径会取 realpath，重复添加返回已有项 |
| `workspace.remove` | `{ workspaceId }` | `{ removed }`；先强制关闭该工作区的活跃会话 |
| `workspace.setPolicy` | `{ workspaceId, policy: "ask"\|"smart"\|"auto" }` | `{ workspace }`；立即对活跃会话生效 |
| `workspace.files` | `{ workspaceId, path? }` | `WorkspaceFilesResult`：`{ path, entries: { name, path, kind: "file"\|"directory"\|"other", symlink?, size?, modifiedAt? }[], truncated?, total? }`；列出工作区中的一个目录（不递归）。`path` 为相对工作区根目录的路径（`/` 分隔，省略或 `""` 为根目录），绝对路径或含 `..` 时 `BAD_REQUEST`，目录（跟随符号链接后）位于工作区之外时 `FORBIDDEN`，不存在时 `NOT_FOUND`。目录在前、再按名称自然排序，不列出 `.git`、`.hg`、`.svn`；每个目录最多返回 2000 项，超出时 `truncated: true` 并给出 `total`。指向工作区外目录的符号链接和失效链接为 `other`（1.5） |
| `workspace.readFile` | `{ workspaceId, path }` | `WorkspaceFileContent`：`{ path, size, modifiedAt, kind: "text"\|"image"\|"binary", text?, truncated?, data?, mimeType?, tooLarge? }`；读取工作区中的一个文件用于预览。`path` 的规则与 `workspace.files` 相同；文件（跟随符号链接后）位于工作区之外时 `FORBIDDEN`，不存在时 `NOT_FOUND`，是目录或特殊文件时 `BAD_REQUEST`。`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.bmp`/`.ico`/`.avif`/`.svg` 为 `image`，`data` 为 Base64（不含 `data:` 前缀），超过 8 MiB 时不返回 `data` 并设 `tooLarge: true`。其他文件按 UTF-8 解码为 `text`，最多返回前 512 KiB（超出时 `truncated: true`，被截断的多字节字符会被丢弃）；包含 NUL 字节或不是合法 UTF-8 的文件为 `binary`，不返回内容（1.7） |
| `workspace.writeFile` | `{ workspaceId, path, text, expectedModifiedAt? }` | `{ path, size, modifiedAt }`；用 UTF-8 文本覆盖工作区中一个已存在的文件（不会新建文件），`path` 与位置的规则同 `workspace.readFile`。文件原地写入，保留权限、属主和硬链接；原文件以 UTF-8 BOM 开头时（`workspace.readFile` 返回的 `text` 不含 BOM）会保留 BOM。`text` 最多 4 MiB（按 UTF-8 字节计）。给出 `expectedModifiedAt`（客户端读取时的 `modifiedAt`）且文件此后被修改过时不写入，返回 `CONFLICT`，`data.modifiedAt` 为磁盘上的当前修改时间；无写权限或只读文件系统时 `FORBIDDEN`（1.8） |
| `workspace.createFile` | `{ workspaceId, path }` | `{ path, size, modifiedAt }`；直接在工作区所在电脑创建空文件（1.40），无需上传。`path` 为工作区相对路径，缺少的上级目录自动创建；现有上级目录跟随符号链接后必须仍位于工作区内。目标名称已被文件、目录或符号链接占用时 `CONFLICT`，不覆盖；绝对路径、`..` 或工作区根目录为 `BAD_REQUEST`。本地和已配对远程设备均可调用，远程调用写入审计日志 |
| `workspace.createDirectory` | `{ workspaceId, path }` | `{ path }`；直接创建文件夹，可创建空文件夹（1.40）。路径、上级目录、同名冲突与审计规则同 `workspace.createFile` |
| `workspace.deletePath` | `{ workspaceId, path, expectedModifiedAt?, expectedSize? }` | `{ path, kind: "file"\|"directory"\|"other" }`；永久删除工作区中的一个文件、目录（连同其中所有内容）或符号链接，不进入废纸篓 / 回收站。`path` 的规则同 `workspace.files`，省略或指向工作区根目录（`""`、`.`）时 `BAD_REQUEST`；所在目录（跟随符号链接后）位于工作区之外时 `FORBIDDEN`，不存在时 `NOT_FOUND`，无权限或只读文件系统时 `FORBIDDEN`。条目本身不跟随符号链接：删除符号链接只删除链接，不影响它指向的内容，`kind` 为 `other`。远程调用写入审计日志（1.11）。1.41 新增可选的 `expectedModifiedAt` / `expectedSize`：提供任一项时只删除匹配版本的普通文件，目录、符号链接或已变更文件返回 `CONFLICT`，保留源项目 |
| `workspace.transferPath` | `{ workspaceId, path, destinationWorkspaceId, destinationPath, mode: "copy"\|"move", overwrite? }` | `{ sourcePath, path, kind }`；在同一 Host 的两个已登记工作区（也可同工作区）之间复制或移动完整项目（1.41）。两条路径均相对各自工作区，根目录、相同实际路径、目录放入自身或子目录时 `BAD_REQUEST`；父目录须已存在且实际位于对应工作区内。项目本身的符号链接保留链接，不读取其目标；目录含隐藏内容与空目录。目标已存在时返回 `CONFLICT`（`data.kind` 为 `file` / `directory` / `other`），仅普通文件到普通文件可用 `overwrite: true` 替换，目录和链接不替换。复制先暂存后提交，同文件系统移动直接重命名；跨文件系统移动先完整复制并检查源目录树未改变，再移除源项目。失败保留源项目；目标已提交后源清理失败会返回错误，两边可能都保留。远程调用写入审计日志 |
| `workspace.readBytes` | `{ workspaceId, path, offset, length, preview?, expectedRealPath? }` | `WorkspaceFileBytes = { path, size, modifiedAt, offset, data, eof }`（1.21）。从 `offset` 开始读取最多 `length`（1 B–4 MiB）个字节，`data` 为 Base64。默认路径规则同 `workspace.readFile`。设置 `preview: true` 或传入 `expectedRealPath`（1.44）时按 `workspace.previewFile` 解析路径，远程请求的首块写入审计日志。若提供 `expectedRealPath`，Host 每块都核对实际路径，变化时返回 `CONFLICT`（`PREVIEW_TARGET_CHANGED`）。`size` / `modifiedAt` 是读取时文件的当前状态，客户端可据此发现文件在两块之间被修改。`eof` 表示已到文件末尾，`offset` 超出文件大小时 `data` 为空、`eof: true`。 |
| `workspace.uploadStart` | `{ workspaceId, path, size, overwrite?, resume? }` | `WorkspaceUploadStart = { uploadId, path, chunkBytes, received?, finished? }`。开始把一个 `size` 字节的文件上传到工作区中的 `path`（1.21）。`path` 的规则同 `workspace.files`；缺少的上级目录会被创建，已有的上级目录（跟随符号链接后）位于工作区之外时 `FORBIDDEN`，是文件时 `BAD_REQUEST`。目标已是目录时 `CONFLICT`（`data.kind: "directory"`）；目标已是文件（或符号链接）且未给 `overwrite: true` 时 `CONFLICT`（`data.kind: "file"`）。数据先写入目标目录中的隐藏临时文件 `.<名称>.<id>.pier-upload`，完成后才替换为真实名称。`chunkBytes` 是一次 `uploadChunk` 最多接受的字节数（4 MiB），文件最大 16 GiB。每个连接最多同时 8 个上传。空闲 5 分钟后清理临时文件。未传入 `resume` 时，断开连接也会立即清理。远程调用写入审计日志 |
| `workspace.uploadChunk` | `{ uploadId, offset, data }` | `{ received }`；向上传追加 Base64 数据（1.21）。`offset` 必须等于已收到的字节数，否则 `CONFLICT`（`data.received` 为已收到的字节数，可据此续传）；超过 `chunkBytes` 或累计超过 `size` 时 `BAD_REQUEST`；上传不存在、已过期或属于其他连接时 `NOT_FOUND`；同一上传同时只处理一个请求 |
| `workspace.uploadFinish` | `{ uploadId }` | `{ path, size, modifiedAt }`；把收齐的上传移动到目标路径（1.21）。未收齐时 `BAD_REQUEST`（`data.received`），上传保留可继续；目标在上传期间变成目录，或未给 `overwrite` 而目标已出现时 `CONFLICT`，上传被丢弃。远程调用写入审计日志 |
| `workspace.uploadCancel` | `{ uploadId }` | `{ cancelled }`；取消上传并删除已收到的数据（1.21）。上传不存在或属于其他连接时 `cancelled: false` |

**断点续传（1.93）**。客户端为每次上传生成独立的随机 `key`（16 字节，用无填充 Base64URL 编码），初次请求在 `workspace.uploadStart` 或 `host.uploadStart` 中传入 `resume: { key }`。Host 返回 `received: 0`。若首次响应丢失，使用相同的参数重试即可取回同一个上传。同一台配对设备的可续传上传合计最多 8 个，本机连接共享单独的 8 个名额。审计日志不记录 `key`。

- 收到 `uploadId` 后，断线或请求超时可用原方法、原目标、大小和覆盖选项，带上 `resume: { key, uploadId }` 重新请求。Host 校验已认证的设备身份、随机值和目标。成功后仅新连接可继续写入、完成或取消。上一请求仍在处理时返回 `CONFLICT` 和 `data.reason: "UPLOAD_BUSY"`，稍后可重试。
- 从 Host 返回的 `received` 位置继续发送。若已收到上次发送的整块数据，跳过该块。若 `uploadFinish` 的响应丢失，Host 可返回 `finished`（原完成结果），无需再次写入。Host 在内存中最多保留最近 1024 条完成记录，每条有效期 5 分钟，目标大小或修改时间不符时拒绝确认。
- 无效、已取消或已过期的 `uploadId` 返回 `NOT_FOUND`，不会新建上传。Host 重启后这些记录失效。下载沿用 `readBytes`，以客户端成功写入的字节数为下一次的 `offset`，继续时核对文件大小、修改时间和返回的偏移量。

`workspace.previewFile`（1.31）接收 `{ workspaceId, path }`，返回 `WorkspaceFileContent`，用于聊天和 Markdown 中的图片、文件链接。协议 1.91 起，已认证的本机和配对客户端可以直接预览 Host 可读取的普通文件。相对路径以工作区根目录为基准，允许 `.`、`..` 和指向工作区外的符号链接。绝对路径可位于工作区和临时目录之外。`path` 保留请求路径，新增的 `resolvedPath` 是实际路径，可在分块下载时作为 `expectedRealPath` 传回。`file://`、URL 编码和行号后缀由客户端转成文件路径。目录、特殊文件、网络共享路径及 URL 返回 `BAD_REQUEST`，系统拒绝读取时返回 `FORBIDDEN`，不存在返回 `NOT_FOUND`。图片、文本大小限制与 `workspace.readFile` 相同。远程请求记录工作区和路径。

`workspace.authorizeFilePreview`（本机 1.33，已配对设备 1.35）保留用于兼容旧版本。旧 Host 对工作区和临时目录之外的文件返回 `FORBIDDEN` 且 `data.reason` 为 `OUTSIDE_ALLOWED_ROOTS` 时，桌面端自动在同一连接上发送 `{ workspaceId, path, expectedRealPath: data.resolvedPath }`。Host 核对实际路径后返回 `WorkspaceFileContent`，目标已改变时返回 `CONFLICT`（`PREVIEW_TARGET_CHANGED`）。桌面端对系统权限错误不重试。

### Git 源代码管理（1.28）

Host 用它所在电脑上的 `git` 命令行（`PATH` 中的，或环境变量 `PIER_GIT` 指定的绝对路径）管理工作区所在的 Git 仓库，供桌面端右侧面板的「源代码管理」使用。仓库是工作区所在的工作树（工作区可以是仓库的子目录，此时操作整个仓库）；以下 `path` / `paths` 都是相对**仓库根目录**的路径（`/` 分隔，绝对路径或含 `..` 时 `BAD_REQUEST`），按字面匹配（`GIT_LITERAL_PATHSPECS`），不作为通配符。Git 以参数数组直接运行（不经过 shell），在仓库根目录中执行，不继承 `GIT_DIR` 等指向其他仓库的环境变量，并且没有终端：`GIT_TERMINAL_PROMPT=0`，类 Unix 系统上在新会话中运行，凭据或主机密钥需要交互输入时直接失败而不是等待（凭据助手、SSH agent 照常可用）。改变仓库的命令在同一仓库上依次执行（新建、删除、清理工作树在共享同一 Git 目录的所有工作树之间依次执行）。Git 返回非零退出码时为 `CONFLICT`，`message` 为 Git 的输出（去掉 `hint:` 行），`data.exitCode` 为退出码；运行超时（本地命令 60 秒，`commit` 与网络命令 5 分钟）时 `CONFLICT`。工作区不在仓库中时除 `git.status` / `git.init` 外返回 `NOT_FOUND`，没有安装 Git 时返回 `UNSUPPORTED`。对已配对设备开放，远程调用改变仓库的方法写入审计日志（只记录路径数量、分支名与工作树路径，不记录提交信息）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `git.status` | `{ workspaceId }` | `GitStatus = { repository, gitMissing?, root?, prefix?, branch?, head?, upstream?, ahead?, behind?, remotes?, operation?, files?, truncated? }`。不在仓库中时 `{ repository: false }`，没有安装 Git 时另有 `gitMissing: true`。`root` 为仓库根目录的绝对路径，`prefix` 为工作区相对 `root` 的路径（`""` 为根目录）；`branch` 为当前分支（HEAD 游离时省略），`head` 为 HEAD 的完整哈希（还没有提交时省略），`upstream` / `ahead` / `behind` 为上游分支及领先、落后的提交数；`remotes` 为远程仓库名；`operation` 为进行中的 `merge`\|`rebase`\|`cherry-pick`\|`revert`\|`bisect`。`files: GitFileStatus[] = { path, origPath?, index, worktree, conflict?, submodule? }` 来自 `git status --porcelain=v2 --untracked-files=all`，`index` / `worktree` 为暂存区与工作区一侧的状态字母（`.` 未改变，`M` `T` `A` `D` `R` `C` `U`），未跟踪的路径两侧均为 `?`，冲突路径带 `conflict: true`，`origPath` 为重命名或复制前的路径；最多 5000 项，超出时 `truncated: true` |
| `git.diff` | `{ workspaceId, path, origPath?, staged? }` | `GitDiffResult = { diff, truncated? }`；一个路径的统一差异（`git diff` 的输出，最多 2 MiB，超出时 `truncated: true`）。`staged` 时为暂存区相对 HEAD，否则为工作区相对暂存区；未跟踪的文件显示为整个新增；`origPath` 让暂存的重命名作为一个文件比较 |
| `git.log` | `{ workspaceId, limit?(50, ≤500), skip? }` | `{ commits: GitCommitInfo[] }`，`GitCommitInfo = { hash, shortHash, subject, authorName, authorEmail, date, refs?, parents }`；从 HEAD 可达的提交，新的在前，`refs` 为 `git log --format=%D` 的引用名，`date` 为作者时间（ISO 8601）。还没有提交时为空 |
| `git.show` | `{ workspaceId, commit }` | `GitDiffResult`；一个提交（4–64 位十六进制哈希）的完整信息、变更统计与差异（`git show --stat --patch --format=fuller`，最多 2 MiB）。提交不存在时 `NOT_FOUND` |
| `git.branches` | `{ workspaceId }` | `{ branches: GitBranchInfo[] }`，`GitBranchInfo = { name, remote, current?, upstream?, ahead?, behind?, upstreamGone?, shortHash, subject, date }`；本地分支与远程跟踪分支（不含 `<远程>/HEAD`），按最近提交时间排序 |
| `git.stage` | `{ workspaceId, paths? }` | `GitCommandResult = { output }`；暂存路径（`git add -A`，包括删除），省略 `paths` 时暂存所有更改。暂存冲突路径即标记为已解决。`paths` 最多 20000 项 |
| `git.unstage` | `{ workspaceId, paths? }` | `{ output }`；取消暂存路径（`git reset`；还没有提交时从暂存区移除），省略 `paths` 时取消暂存所有更改 |
| `git.discard` | `{ workspaceId, paths }` | `{ output }`；放弃路径在工作区中的更改：已跟踪的文件恢复为暂存区中的内容，未跟踪的文件被删除（`git clean -f`），没有更改的路径被忽略。无法撤销 |
| `git.commit` | `{ workspaceId, message, amend?, all? }` | `GitCommitResult = { hash, output }`；提交暂存区，`all` 时先暂存已跟踪文件的更改（`git commit -a`），`amend` 时修改上一个提交（`message` 为空则保留原提交信息）。不修改时 `message` 不能为空（`BAD_REQUEST`）。会运行仓库的提交钩子 |
| `git.checkout` | `{ workspaceId, branch, create?, startPoint? }` | `{ output }`；切换到本地分支（`git switch`）。`branch` 为远程跟踪分支（如 `origin/x`）时切换到本地分支 `x`，没有时新建并跟踪它；`create` 时新建分支 `branch`（从 `startPoint`，默认 HEAD）并切换。分支名不能以 `-` 开头或含空白，且须通过 `git check-ref-format --branch`，否则 `BAD_REQUEST`；分支不存在时 `NOT_FOUND`。未提交的更改与目标分支冲突时 Git 拒绝切换（`CONFLICT`） |
| `git.deleteBranch` | `{ workspaceId, branch, force? }` | `{ output }`；删除本地分支（`git branch -d`，`force` 时 `-D`，即使没有合并）。不能删除当前分支 |
| `git.fetch` | `{ workspaceId }` | `{ output }`；抓取所有远程仓库并清理已删除的远程分支（`git fetch --all --prune`） |
| `git.pull` | `{ workspaceId, rebase? }` | `{ output }`；从上游拉取当前分支（`git pull --no-edit`，`rebase` 时 `--rebase`），合并方式否则遵循仓库配置 |
| `git.push` | `{ workspaceId, force? }` | `{ output }`；推送当前分支（`force` 时 `--force-with-lease`）。还没有上游时推送到 `origin`（没有时用第一个远程仓库）的同名分支并设为上游；HEAD 游离或没有远程仓库时 `CONFLICT` |
| `git.stash` | `{ workspaceId, action: "push"\|"pop", message? }` | `{ output }`；储藏所有更改（包括未跟踪的文件），或应用并删除最近的储藏 |
| `git.init` | `{ workspaceId }` | `{ output }`；在工作区目录中新建仓库。工作区已在仓库中时 `CONFLICT` |
| `git.worktrees`（1.51） | `{ workspaceId }` | `{ worktrees: GitWorktreeInfo[] }`，`GitWorktreeInfo = { path, head?, branch?, detached?, bare?, main?, current?, locked?, lockReason?, prunable?, prunableReason?, workspaceId? }`；仓库的所有工作树（`git worktree list --porcelain`），主工作树在最前（`main: true`，不能删除）。`path` 为绝对路径，`branch` 为检出分支的短名称（HEAD 游离时省略并带 `detached: true`），`head` 为 HEAD 的完整哈希（还没有提交时省略），`current` 为工作区所在的工作树，`prunable` 表示目录已不存在，`workspaceId` 为这台电脑上目录正是该工作树的工作区 |
| `git.addWorktree`（1.51） | `{ workspaceId, path, branch?, create?, startPoint? }` | `GitWorktreeAddResult = { path, branch?, output }`；在绝对路径 `path` 新建工作树（`git worktree add`，缺少的上级目录自动创建，目录须不存在或为空）。`create` 时新建分支 `branch`（从 `startPoint`，默认 HEAD）；否则 `branch` 为已有本地分支，或远程跟踪分支（如 `origin/x`，使用本地分支 `x`，没有时新建并跟踪它）；省略 `branch` 时新工作树停在 `startPoint`（默认 HEAD），HEAD 游离。`path` 不是绝对路径、`create` 而没有 `branch` 时 `BAD_REQUEST`；分支不存在时 `NOT_FOUND`；分支已在其他工作树中检出时 Git 拒绝（`CONFLICT`）。结果的 `path` 为解析符号链接后的路径，`branch` 为检出的本地分支。不会自动添加工作区，客户端可随后调用 `workspace.add`。会运行仓库的 `post-checkout` 钩子，超时为 5 分钟 |
| `git.removeWorktree`（1.51） | `{ workspaceId, path, force? }` | `{ output }`；删除一个链接工作树及其目录（`git worktree remove`）。有未提交的更改或未跟踪的文件、或已锁定时 Git 拒绝（`CONFLICT`），`force` 时仍删除（已锁定的工作树使用两次 `--force`）。`path` 不是该仓库的工作树时 `NOT_FOUND`；主工作树或工作区所在的工作树 `CONFLICT`。目录已不存在时只删除 Git 的记录。不会移除指向该目录的工作区，客户端应随后调用 `workspace.remove` |
| `git.pruneWorktrees`（1.51） | `{ workspaceId }` | `{ output }`；清理目录已不存在的工作树记录（`git worktree prune --verbose`） |

### Agent 运行时（1.22）

一个 Host 可以运行多种 Agent：**pi**（`pi`，1.61 起由 Host 在进程内加载这台电脑上用户自己安装的 pi SDK，此前随 Pier 内置），以及这台电脑上安装的 **Claude Code**（`claude-code`，通过 Claude Agent SDK 驱动用户自己的 `claude` CLI 与登录）和 **Codex**（`codex`，通过 `codex app-server` 驱动用户自己的 `codex` CLI 与登录）。以后可以接入更多运行时。不同运行时的会话在同一个工作区中并存，事件、快照、审批与断线恢复都使用同一套协议：非 pi 运行时把自己的输出转换成 pi 形态的消息与事件（见 §4.1），常用工具映射到 pi 的工具名与参数（Claude Code 的 `Bash` / `Read` / `Write` / `Edit` / `Grep` / `Glob` 分别为 `bash` / `read` / `write` / `edit` / `grep` / `find`；Codex 的命令执行为 `bash`、文件修改为 `edit` 或 `write` 并带 diff），客户端无需区分。

| 方法 | 参数 | 结果 |
|---|---|---|
| `runtime.list` | `{}` | `{ runtimes: AgentRuntimeInfo[] }`；`AgentRuntimeInfo = { id, name, available, reason?, version?, executable?, capabilities, contextLimitDefault? }`。`contextLimitDefault`（1.64）是这个运行时新会话默认的上下文上限（见下文「上下文上限」），没有默认值时省略。`available` 表示能新建会话（CLI 已安装；登录状态在使用时才检查），不可用时 `reason` 说明原因。CLI 依次从 `PIER_CLAUDE_PATH` / `PIER_CODEX_PATH`、用户级公共安装（旧版 Pier 独立安装作为兼容回退）、`PATH` 与常见安装目录中查找 |
| `runtime.installStatus`（1.32） | `{ runtime: "claude-code" \| "codex" \| "pi" \| "opencode", refresh?: boolean }` | `{ installation: AgentInstallationStatus, agent: AgentRuntimeInfo, autoUpdate?: boolean, installedVersion?: string, accountProxy?: string }`；`refresh: true` 重新运行版本探测，其余请求使用缓存。`autoUpdate`（1.56）为该主机上这个 Agent 的后台自动更新开关，默认开启；pi 与 OpenCode 自 1.73 起返回。`runtime: "pi"`（1.61）：`installedVersion` 是磁盘上已安装、但与 Host 已加载版本（`agent.version`）不同的 pi 版本，重启 Host 后生效 |
| `runtime.proxySources`（1.98） | `{}` | 返回 `{ installed, installable, bundledVersion?, sources }`。使用内置 Xray 时，Host 从 1.99 起返回 `bundledVersion`，同时 `installed=true`、`installable=false`，不需要调用安装操作。每个来源包含 `{ id, name, updatedAt, refreshable, skipped, nodes }`，节点仅包含 `{ id, name, protocol }`。 |
| `runtime.testProxyNode`（1.101） | `{ id: UUID }` | 检测已导入的单个节点。Host 通过该节点向 Cloudflare 的 `/cdn-cgi/trace` 发起 HTTPS 请求，返回 `{ latencyMs, ip, countryCode, testedAt }`（到响应头的毫秒数、IPv4 或 IPv6、两位地区码、ISO 8601 时间）。不接受目标地址，不跟随重定向，不回退直连。每次最多 12 秒，同一节点共享进行中的测试，每个 Host 最多同时测试 4 个节点。结果不持久化，不广播 `runtime.changed`。 |
| `runtime.updateProxySources`（1.98） | `{ action: "install" }`、`{ action: "import", kind: "subscription" \| "nodes", name, input }`、`{ action: "refresh" \| "remove", id }` | 安装已固定摘要的 Xray、导入订阅地址或节点文本、更新或移除来源。返回同 `runtime.proxySources`，广播两个 Agent 的 `runtime.changed`。远程审计仅记录操作类型。 |
| `runtime.updateAccount`（1.95） | `{ runtime, change }` | 按主机和 Agent 管理官方账号。操作为 `{ action: "create", name, proxy? }`、`{ action: "edit", id, name, proxy }`（清空传 `null`）、`{ action: "default", id }` 或 `{ action: "remove", id }`。返回 `{ accounts }`，广播 `runtime.changed`。独立账号 ID 由主机生成。移除保留本地文件，有打开的会话时返回 `CONFLICT`。 |
| `runtime.loginStart`（1.96） | `{ runtime, id }` | 启动所选账号的官方 CLI 登录。返回 `{ flowId, authorizeUrl, userCode? }`。本机由浏览器完成，远程 Codex 使用设备码，远程 Claude Code 须在打开授权页前在本机监听回调端口。 |
| `runtime.loginWait`（1.96） | `{ flowId }` | 等待当前连接发起的登录完成，CLI 确认后返回 `{ status: "official" }`。取消、断线或 10 分钟后清理。 |
| `runtime.loginCallback`（1.96） | `{ flowId, query }` | 仅限发起远程 Claude 登录的连接。校验 state 后将回调交给原 CLI，返回 `LoopbackCallbackPage`。 |
| `runtime.loginCancel`（1.96） | `{ flowId }` | 终止当前连接的待授权进程，返回 `{ cancelled }`。 |
| `runtime.accountStatus`（1.95） | `{ runtime, id }` | 返回 `{ status }`，状态为 `official`、`other`、`signed-out` 或 `unknown`。不传输 CLI 原始输出或登录凭据。 |
| `runtime.accountQuota`（1.102） | `{ runtime, id, mode? }` | 查询 `codex` 或 `claude-code` 的指定订阅账号（`host` 或独立账号 UUID）。返回 `{ windows: [{ remainingPercent, windowMinutes?, resetsAt? }] }`。剩余百分比为 0–100，周期单位为分钟，重置时间为 Unix 毫秒。只返回账号通用额度，空数组表示未提供有效数据。Host 使用该账号的官方 CLI 和代理，不发送提示词，不传回原始响应。1.103 起支持可选的显示模式和更新事件，见下文。 |
| `runtime.setAccountProxy`（1.94） | `{ runtime: "claude-code" \| "codex", proxy: string \| null }` | 返回 `{ proxy: string \| null, proxyNode?: ProxyNode }`。按主机和 Agent 保存官方账号代理地址（HTTP 或 HTTPS，不含凭据、路径、查询或片段）或节点引用（1.98），`null` 清除。变更时广播 `runtime.changed`。已配置的地址通过 `runtime.installStatus` 和 `runtime.install` 的 `accountProxy` 返回。远程操作的审计记录仅包含 Agent 和启用状态。 |
| `runtime.setAutoUpdate`（1.56） | `{ runtime: "claude-code" \| "codex" \| "pi" \| "opencode", enabled: boolean }` | `{ enabled }`；保存开关并广播 `runtime.changed`；`pi` 与 `opencode` 需要 1.73。关闭时取消正在进行的后台检查或下载，已开始运行的 `pi update` 不中断。已配对设备可设置，远程操作记入审计日志 |
| `suggestions.get`（1.76） | `{}` | `{ enabled }`；这台电脑上的会话是否在每轮回复后预测用户的下一条消息（`session.suggestion`），默认关闭 |
| `suggestions.set`（1.76） | `{ enabled: boolean }` | `{ enabled }`；保存开关（`~/.pier/config.json` 的 `promptSuggestions`），对这台电脑上所有会话生效：关闭时清除各会话当前的建议并取消进行中的预测。Claude Code 在进程启动时读取这个设置，空闲的 Claude Code 会话立即重启进程，运行中的会话在本轮结束后重启。每次预测是一次额外的模型请求，见 §4.2 `session.suggestion` |
| `progress.get`（1.78） | `{}` | `ProgressSettings = { enabled, everySteps }`；这台电脑上的会话是否每走几步写一条进展（`session.progress`），以及相隔多少步（`everySteps`，3–100，默认 10）。默认关闭 |
| `progress.set`（1.78） | `{ enabled?: boolean, everySteps?: number }` | `ProgressSettings`；保存设置（`~/.pier/config.json` 的 `progressUpdates`），对这台电脑上所有会话立即生效：关闭时停止正在写的进展并清除失败原因。已配对设备可设置，远程操作记入审计日志。每条进展是一次额外的模型请求，见 §4.2 `session.progress` |
| `progress.list`（1.78） | `{ sessionId }` | `SessionProgressState & { entries: ProgressEntry[] }`；一个会话的全部进展，从旧到新。会话没有打开时也可以调用（从 `~/.pier/progress` 读取），这时 `writing` / `error` 省略。`ProgressEntry = { id, createdAt, title, body, steps }`：`title` 为一行标题，`body` 为 Markdown 正文，`steps` 为距上一条进展的 Agent 步数 |
| `runtime.install`（1.32） | `{ runtime: "claude-code" \| "codex" \| "pi" \| "opencode", source?: AgentInstallSource }` | 同上；异步启动官方最新版本的安装或更新，立即返回。pi（1.61）与 OpenCode（1.65）见下文。`source`（1.50）选择下载线路，默认 `official`：Claude Code 可选 `official`（downloads.claude.ai）或 `npmmirror`（registry.npmmirror.com 上同一原生程序的 npm 平台包），Codex 可选 `official`（GitHub 直连）、`ghfast`、`gh-proxy` 或 `ghproxy`（GitHub 加速前缀），OpenCode 可选 `official`（GitHub 直连）、`ghfast`、`gh-proxy`、`ghproxy` 或 `npmmirror`；运行时不支持的线路返回 `BAD_REQUEST`。版本与 SHA-256 校验值始终取自官方服务（OpenCode 的 npmmirror 线路为 registry.npmjs.org 公布的 SHA-512），不能指定下载地址、路径或命令。同一运行时已有安装任务时返回 `CONFLICT`；若该任务仍在获取版本或下载且所选线路不同，则中止原任务并按新线路重新开始。显式路径覆盖存在时也返回 `CONFLICT`。`AgentInstallationStatus.source`（1.50）为当前或上一次任务的线路 |

`AgentInstallationStatus = { runtime, state: "idle" | "checking" | "downloading" | "verifying" | "installing" | "ready" | "error", source?, version?, downloadedBytes?, totalBytes?, detail?, error? }`。客户端通过 `runtime.installStatus` 轮询进度，连接断开不影响任务；Host 退出会取消安装并清理暂存文件。仅支持 x64 / arm64 的 Windows、macOS、Linux。Claude Code 使用官方原生二进制和平台清单，Codex 使用官方完整原生发行包（含辅助程序），两者都校验 SHA-256 并运行 `--version` 验证后才更新用户级公共命令，并配置用户 `PATH`；外部终端重新打开后与 Pier 共用安装。Claude Code 的命令为 `~/.local/bin/claude`，程序按版本保存在 `~/.local/share/claude/versions`。Codex 使用 Codex 官方安装脚本的独立安装布局：发行包解压到 `<CODEX_HOME 或 ~/.codex>/packages/standalone/releases/<版本>-<平台>`（Unix 上另建 `codex → bin/codex` 链接并设置可执行位，与 `install.sh` 相同），`current` 指向所选版本（Windows 为联接），写入 `auto-update-version`；公共命令在 Unix 为指向 `current/bin/codex` 的 `~/.local/bin/codex`（macOS 另有 `codex-code-mode-host`），在 Windows 为指向 `current\bin` 的联接 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`，Host 把它加入用户 `PATH`。这些改动在官方安装程序的 `install.lock` 下进行（Windows 独占打开，macOS `lockf`，其他 Unix `flock`，都没有时用 `install.lock.d` 目录），最多等待 10 分钟；暂存目录名为 `releases/.pier-staging-*`，不会被官方安装程序清理。Codex 据此把它识别为 standalone 安装，`codex update` 调用官方安装程序更新同一份；已有同名的完整发行包时沿用，不重新下载。Host 启动时迁移 Pier v0.3.29 及更早版本装在 `~/.local/share/codex/versions` 的 Codex（Unix 由 `~/.local/bin/codex` 选中，Windows 由 `~/.local/share/codex/current` 联接选中，或更早复制到 `%USERPROFILE%\.local\bin` 的副本对应的同版本发行包）：复制到 `releases` 并选中，官方位置已有同版本或更新的 Codex 时只改公共命令，Windows 从用户 `PATH` 去掉 `~/.local/share/codex/current/bin`，删除复制的副本；不下载，旧目录保留，成功后广播 `runtime.changed`。后台自动更新只处理 standalone 安装与 Pier 旧位置的安装，其他方式（npm、Homebrew 等）安装的 Codex 保持 `idle` 并在日志记录一次。失败时恢复旧命令，配置、凭据与会话目录保留；Windows 程序被占用时提示关闭相关会话后重试。旧版 Pier 独立安装在下次更新时迁移，已经是最新版也会迁移；公共安装已经是最新版时检查 `PATH` 后返回 `ready`。成功安装广播 `{ type: "runtime.changed", runtime }`，客户端应刷新 Agent 列表；该事件不含凭据。已打开的 Codex 会话保留原来的 app-server 进程，全部关闭后才切换到新版。这两个方法向已配对设备开放，远程 `runtime.install` 记录运行时名称到审计日志。

**订阅额度显示（1.103）**。未指定 `mode` 时，`runtime.accountQuota` 始终发起或加入实时查询。自动选择、切换和恢复账号都使用这种方式，失败时返回错误。连接协议 1.102 的 Host 时也省略 `mode`。

- `mode: "display"` 用于界面展示。Host 在内存中按 Agent 和账号共享结果，最长复用 15 分钟，任一周期重置时提前失效。`"afterTurn"` 用于会话结束时没有收到更新的情况，`"refresh"` 用于用户手动刷新。5 秒内的重复刷新会合并。
- 显示模式返回 `{ windows, updatedAt?, retryAt?, cached? }`。时间为 Unix 毫秒。`updatedAt` 是上次成功时间，`cached: true` 表示复用已有结果。失败时保留未过期的周期，附加下次自动重试时间 `retryAt`，连续失败按 1、2、4、8、15 分钟退避。缓存或失败结果不能改变账号的自动禁用状态。
- Host 收到 Codex 的 `account/rateLimits/updated` 通知或完成查询时，向已认证连接广播 `{ type: "runtime.accountQuotaUpdated", runtime, id, quota }`。`quota` 只含通用周期和时间，不含登录信息。重新登录、移除账号等操作会使缓存失效，此时省略 `quota`。

**账号代理节点（1.98）**。在 `runtime.updateAccount` 和 `runtime.setAccountProxy` 的 `proxy` 中传 `xray:<节点 UUID>`。Host 只在账号配置中持久化引用，返回的账号条目附带 `proxyNode: { id, name, protocol }`，`proxy` 为供 CLI 使用的临时 HTTP 回环地址。编辑时优先根据 `proxyNode.id` 还原引用。节点失效时禁止回退直连。订阅按主机共享，导入上限为每份 2,000 个节点、每台主机 5,000 个。刷新失败或移除在用节点时保留原配置。订阅 URL 和节点凭据不在列表、登录命令和审计明细中返回。

**多账号（1.95）**。Codex 和 Claude Code 的 `runtime.list` 条目中，`accounts` 包含 `{ id, name, isDefault }`。安装状态和账号管理结果还包含可选的 `directory` 和 `proxy`。保留 ID `host` 使用原主机配置，不能移除或改名。新建会话及按工作区查询模型可传 `accountId`，省略时使用对应 Agent 的默认账号。独立账号的 `SessionSummary` 带 `accountId` 和 `accountName`。重开、分支和按会话查询模型均使用原账号。旧 Host 可能忽略额外参数，客户端须先检查协议版本。

**pi（1.61）**：pi 不再编译进 Host，也不再固定版本。和 Claude Code / Codex 一样，pi 是用户自己的安装，版本由用户管理；Host 在运行时从这份安装加载 pi 的 SDK（`@earendil-works/pi-coding-agent` 包及其依赖），会话、扩展、技能、`settings.json` 与凭据都和终端里的 `pi` 共用。Host 依次从 `PIER_PI_PATH`（`pi` 命令或 pi 的包目录）、`PATH` 与常见安装目录中的 `pi` 命令，以及 pi 官方安装程序的默认位置（`~/.pi/agent/install`，或 `PI_CODING_AGENT_DIR` 下的 `install`）查找；npm、bun、pnpm 的全局安装、pi 官方安装程序（`https://pi.dev/install.sh` / `install.ps1`）的托管安装和 Nix 包装脚本都能识别，pi 官方的单文件二进制不能被加载。Host 需要 pi 1.5.2 或更新的版本，更旧的 pi、找不到 pi 或加载失败时 `runtime.list` 中 pi 的 `available` 为 `false`，`reason` 说明原因和安装方法；此时 pi 会话、`provider.*`、`model.setDefault` 与 `extension.*`（`extension.search` 除外）返回 `CONFLICT`，pi 的会话不出现在 `session.list` 中，`settings.*` 仍可编辑 pi 的设置文件。1.83 起 Host 先开始监听，再加载 pi：pi 的 SDK 由上千个文件组成，导入期间会阻塞 Host 的事件循环，在 Windows 上杀毒软件还没扫描过这些文件时可能要好几秒。第一个需要 pi 的请求（pi 会话、`session.list`、`runtime.list`、`provider.*`、`model.list` 等）到来时，Host 先等 50 ms，答复同时到达的其他请求，再开始加载；没有这样的请求时，监听后 5 秒自动加载。加载期间 `HostInfo.piLoading` 为 `true`，需要 pi 的请求等待加载完成，不需要 pi 的请求在加载开始前正常答复；加载结束后广播 `runtime.changed`（成功时还有 `provider.changed`）。Host 运行期间新安装的 pi 在下次使用时（例如客户端刷新 Agent 列表）自动加载并广播 `runtime.changed` 与 `provider.changed`；已加载的 pi 在磁盘上被更新后，Host 继续使用已加载的版本，重启后才使用新版（ES 模块无法卸载）。`runtime.install` 对 pi 的含义：已安装时运行 `pi update --self`，由 pi 按自己的安装方式更新；未安装时从 pi.dev 下载 pi 官方安装程序并在没有终端的环境中运行（采用默认选项，在 `~/.local/bin` 建立 `pi` 命令并配置用户 `PATH`），安装需要 Node.js 22.19 或更新版本及 npm。`source` 可选 `official` 或 `npmmirror`（让 npm 从 registry.npmmirror.com 下载 pi 的包，安装程序和版本信息仍来自 pi.dev）；客户端不能指定命令、地址或路径。安装中 `detail` 为安装程序最近输出的一行，失败时 `error` 带上最后几行输出。1.66 起，每次安装或更新前 Host 先重新读取用户的 `PATH` 并补上新增的目录（Windows 读取注册表中的系统与用户环境变量，与新开的终端相同；macOS / Linux 上不在终端中启动的 Host（桌面端、systemd 服务）重新询问登录 shell），运行期间新装的 Node.js 无需重启 Host 即可找到。运行安装程序前，Host 按 pi 安装程序的规则检查 `PATH` 中的 Node.js（22.19 或更新）与 npm：安装程序没有终端时无法代为安装 Node.js，所以缺少时 Host 不运行它，任务以 `error` 结束，`error` 说明缺少什么及安装方法，`AgentInstallationStatus.nodeRequirement` 给出同样信息：`problem` 为 `missing`（找不到 `node`）、`outdated`（版本过旧或无法运行）或 `npm-missing`，`node` / `nodeVersion` 为找到的 `node` 及其版本，`minimum` 为最低版本，`command` 为适合这台电脑的安装命令（Windows 为 `winget install OpenJS.NodeJS.LTS`，装有 Homebrew 的 macOS 为 `brew install node`，Linux 不提供）。下一次 `runtime.install` 重新检查。设置了 `PIER_PI_PATH` 时返回 `CONFLICT`。后台自动更新（1.73，默认开启，`runtime.setAutoUpdate`）：Host 启动一分钟后及之后每六小时向 `https://pi.dev/api/latest-version`（`pi update` 使用的同一地址）查询最新版本，比磁盘上已安装的 pi 更新的正式版时以上次手动安装的线路运行 `pi update --self`，重启 Host 后生效；找不到可用的 pi 或设置了 `PIER_PI_PATH` 时不检查，也不会自动安装 pi。

`capabilities: AgentRuntimeCapabilities = { steer, followUp, compact, fork, rewind?, handoff?, nativeHandoff?, rename, setModel, thinking, fastMode?, contextLimit?, sessionContextWindow?, reload, images, piExtensions, progress? }`：客户端据此隐藏会失败的操作。不支持的方法返回 `UNSUPPORTED`（例如 Claude Code 会话的 `session.reload`）。`rewind`（1.72）表示支持 `session.rewind`，pi、Claude Code 与 Codex 提供，省略时视为不支持。`handoff`（1.81）表示可以用 `session.handoff` 让另一个 Agent 接续这个会话，1.81 起所有运行时都提供，旧版 Host 省略，客户端据此隐藏入口。`nativeHandoff`（1.87）表示 `session.handoff` 能把对话以这个运行时自己的会话格式交给它的新会话（见「交给其他 Agent 继续」），pi、Claude Code、Codex 与 OpenCode 提供，省略时视为不支持（Hermes 暂不支持）。`fastMode`（1.43）只由 Codex 提供，省略时视为不支持。`contextLimit`（1.64）为 `{ min, enforcement }`，表示支持 `contextLimit.set`，省略时视为不支持，见下文「上下文上限」。`piExtensions` 为 `false` 的运行时不加载 pi 的扩展、技能、提示词模板与 `settings.json`，扩展或设置变更后 Host 也不会重新加载这些会话。`progress`（1.78）表示会话会写进展（见 §4.2 `session.progress`），pi、Claude Code、Codex 与 OpenCode 提供，省略时视为不支持。

各运行时的差异：

- **OpenCode** 使用运行时 ID `opencode`，由 Host 通过仅监听回环地址的 `opencode serve` 驱动。可用 `PIER_OPENCODE_PATH` 指定 CLI；没有指定时依次查找 `~/.opencode/bin`（OpenCode 官方安装脚本与 Pier 的安装位置，1.65）、`PATH` 与常见安装目录。`runtime.install`（1.65）安装 OpenCode 1 的最新版本（版本取自 npm 包 `opencode-ai`，OpenCode 2 另行发布，Pier 暂不安装）：按这台电脑的系统、架构、是否 musl 以及 x64 CPU 是否支持 AVX2（不支持时用 `baseline` 版）选择发行包，GitHub 线路下载 `anomalyco/opencode` Release 的压缩包并按 GitHub 公布的 SHA-256 校验，`npmmirror` 线路从 registry.npmmirror.com 下载对应的 npm 平台包（`opencode-<平台>`）并按 registry.npmjs.org 公布的 SHA-512 校验；GitHub 的 Release 还没有当前平台的文件时，改用已有该文件的最新 OpenCode 1 版本。只解出其中的 `opencode` 程序，探测版本一致后原子替换 `~/.opencode/bin/opencode`（Windows 为 `opencode.exe`，正在运行的旧程序先改名，退出后再删除）并配置用户 `PATH`，`opencode upgrade` 仍可继续使用。Host 正在使用的 OpenCode（无论装在哪里）已是最新版本时不再下载。安装后 Host 在没有进行中的回合时重启共用的 `opencode serve`，并广播 `runtime.changed`。后台自动更新（1.73，默认开启，`runtime.setAutoUpdate`）：与 Claude Code / Codex 相同，Host 启动一分钟后及之后每六小时检查 Host 正在使用的 OpenCode，有更新的 OpenCode 1 正式版时以上次手动安装的线路安装到 `~/.opencode/bin`，不会替换 OpenCode 2 或更新的版本；OpenCode 配置中自己的 `autoupdate` 不受影响。设置了 `PIER_OPENCODE_PATH` 时返回 `CONFLICT`。模型保留 OpenCode 的服务商和模型 ID，`model.list` 读取对应工作区的配置。OpenCode 保存原生会话，`session.list` 只列出当前目录的顶层会话，`session.delete` 使用 OpenCode 原生归档。支持的操作由 `runtime.list` 的 `capabilities` 返回。

- **Hermes** 使用运行时 ID `hermes`，由 Host 通过 `hermes acp`（Agent Client Protocol，stdio 上的 JSON-RPC）驱动，所有 Hermes 会话共用一个进程。可用 `PIER_HERMES_PATH` 指定 CLI。模型来自 Hermes 的 `model` 配置项，`ModelInfo.provider` 为 Hermes 的服务商（例如 `deepseek`、`custom:<名称>`），思考程度对应它的 `reasoning_effort`（`off` 为 `none`）。Hermes 的权限请求按工作区策略处理：命令为 `bash`，带 diff 的修改为 `edit` / `write`，其他为 `hermes.<kind>`；它的提问与表单（`elicitation/create`）转为 `select` / `confirm` / `input` 请求。`session.list` 用 `session/list` 列出 cwd 与工作区相同的会话，`session.rename` 发送 Hermes 的 `/title`，`session.delete` 调用 `hermes sessions delete`。`session.compact`（1.64）发送 Hermes 的 `/compress`。不支持 steer、followUp 与分叉。

- **模型**：`model.list` 按会话（或 `runtime` 参数）的运行时列出模型，`ModelInfo.provider` 为 `claude-code` / `codex`。Claude Code 的模型与斜杠命令来自 CLI（Host 启动一次不发送消息的 CLI 读取，缓存 10 分钟）；Codex 的来自 `model/list`，配置的 `model`（`config/read`，按工作区读取）排在第一位、不在目录中时补上。Codex 的目录只有 OpenAI 的模型，因此当前服务商是带 `base_url` 的自定义服务商（`model_providers`）时，Host 用它的 `experimental_bearer_token` / `env_key`、`http_headers` / `env_http_headers` 与 `query_params` 请求 `GET <base_url>/models`，改为列出它的对话模型（NewAPI 标为图像、向量、重排或视频的模型不列出；目录中也有的模型沿用目录的思考档位，其余为不可调思考的 `["off"]`），读取失败时回退到目录、30 秒后重试；配置没有 `model` 时，新会话从列表的第一个模型开始。`model.set` 只接受本运行时的模型，`persist` 被忽略。思考等级对应 Claude Code 的 effort（`off` 关闭思考）与 Codex 的 reasoning effort。
- **审批**：工作区策略同样适用。Claude Code 自己放行的调用（如只读工具、设置中允许的命令）不再询问；它请求许可时，受策略约束的工具（`bash`、`write`、`edit`）按策略决定，其他工具（`WebFetch`、MCP 工具等）在非 `auto` 策略下询问用户；`AskUserQuestion` 以 `select` 请求逐个提问。Codex 按策略设置审批与沙箱：`ask` → `untrusted` + `workspace-write`，`smart` → `on-request` + `workspace-write`，`auto` → `never` + `danger-full-access`；它请求执行命令、修改文件或更多权限时，按策略决定或询问用户（"本会话内允许"对应 Codex 的 `acceptForSession`）。
- **会话存储**：Claude Code 会话在 `~/.claude/projects`（或 `CLAUDE_CONFIG_DIR`），Codex 会话由 Codex 管理（`~/.codex/sessions` 和 `~/.codex/archived_sessions`）。`session.list` 列出 cwd 与工作区路径相同的会话，包括在终端中创建的，都可以在 Pier 中继续。`session.delete` 对 Claude Code 会话同样移到 Pier 回收站；对 Codex 会话调用 Codex 的归档（`thread/archive`，可在 Pier 和 Codex 中恢复，已归档时返回 `deleted: false`）。`messageCount` 为估算值。
- **Codex 只读查看（1.100）**。打开未归档会话时，只有 `thread/resume` 报 `already has an active writer` 才转为 `thread/read` 和 `thread/turns/list`。会话摘要带 `externalWriter: true`，快照中的 `capabilities` 禁用原会话的写操作并启用 `reload`。客户端应隐藏输入框和编辑操作。只读时允许查看历史、分叉和交接，禁止修改或归档原会话，批量清理将它列为 `locked`。有订阅且存在记录文件时，Host 每隔约 3 秒检查文件变化，已保存的消息变化后发送新快照。仅显式调用 `session.reload` 才重试获取写入权。成功后所有订阅者都收到恢复写入的快照，仍被占用时刷新只读记录。
- **排队**：Claude Code 的 steer / followUp 直接交给 CLI 的消息队列；Codex 的 steer 并入当前回合（`turn/steer`），followUp 由 Host 排队，在当前回合结束后依次发送。
- **压缩**：Claude Code 发送 `/compact`，Codex 调用 `thread/compact/start`，OpenCode（1.64）调用 `session.summarize`（`auto: false`，压缩后不自动继续对话，`instructions` 被忽略），Hermes（1.64）发送 `/compress [instructions]`；它们的 `summary` 都是空字符串。OpenCode 会话的历史中，OpenCode 压缩留下的用户消息（只含 `compaction` 部分）不再显示，它的摘要回复显示为 `compactionSummary`。
- **分叉**：Claude Code 用 SDK 的 `forkSession`，Codex 用 `thread/fork`（`position: "at"` 时包含该用户消息所在的整个回合）。
- **回退**（`session.rewind`，1.72）：pi 像 `/tree` 一样在会话树中把当前位置移到这条消息的上一条，下一条消息在同一个会话文件中开出新分支，旧分支留在文件里。Claude Code 停止 CLI 进程，下次发送时以 `resumeSessionAt` 从保留的最后一条记录续写同一个会话文件，移除的记录仍在文件中；Claude Code 不能从会话开头恢复，所以回到第一条消息时，Host 把会话文件移到 Pier 回收站（`~/.pier/trash/sessions`，可手动移回），会话以同一个 ID 重新开始，会话名称在下一轮结束后重新写入。Codex 调用 `thread/revert`，把线程保存的历史换成这条消息所在回合之前的回合（同一回合中 steer 发送的消息一并移除）；它需要分页历史的线程（Codex 0.172 起新建的线程都是），旧线程或旧版 Codex 返回 `CONFLICT`。
- **进程**：Claude Code 会话在首次发送消息时启动 CLI，空闲 10 分钟后停止（之后自动恢复会话）；所有 Codex 会话共用一个 `codex app-server` 进程，没有打开的 Codex 会话 5 分钟后停止。

### 交给其他 Agent 继续（1.81）

**同一 Agent 切换账号（1.97）**。桌面端可以向 `session.handoff` 传入 `accountId`（独立账号 UUID 或 `host`），要求源会话和目标均为同一 Codex 或 Claude Code 运行时。原生导入和记录接续都使用指定账号。可选 `sourceSeq` 确保原会话没有新事件。主机在 `runtime.list` 和 `runtime.installStatus.agent` 中以 `accountApi?: {id, name}` 描述可识别的主机 API，标识不含密钥。选择该接口时将标识作为 `expectedApi` 传入 `session.handoff`，自动 API 会话的 `session.prompt` 也会重新核对。配置不匹配返回 `CONFLICT`。原生会话明确因订阅额度耗尽而终止且本轮未调用工具、没有排队消息时，实时 `agent_settled` 可携带 `subscriptionExhausted: true`。自动接续由发起本轮的桌面端根据本地策略决定，旧版 Host 不启用此功能。

`session.handoff` 让另一个 Agent 接着做一个会话的工作：Host 在同一个工作区新建目标运行时的会话，名称默认为「接续：<源会话名称>」，并把源会话的交接记录挂在新会话上，放在它的第一条消息前面一起发送。交接记录不经过模型，由 Host 从各运行时都已转换好的统一会话记录（pi 消息格式）整理而成，所以源 Agent 额度用尽或不可用时也能使用：

- **来源**：Agent、会话名称与 ID、对话轮数；
- **工作区现状**：目录、Git 分支与上游的领先 / 落后、进行中的 Git 操作、未提交的更改（最多 40 个）和最近 5 个提交；
- **这个会话改动过的文件**：成功的 `write` / `edit` 调用涉及的路径（最多 60 个，工作区内的写成相对路径）；
- **会话记录**：按轮次（一条用户消息为一轮）列出用户的原话、Agent 的回复（不含 thinking）和操作：运行的命令、修改与写入的文件、查看与搜索（连续的合并为一行）、派出的子 Agent 及其报告、其他工具；失败的命令附上输出末尾，没有结果的调用标为「未完成」；压缩摘要和分支摘要原样保留；
- **会话结束时的状态**：会话报告的错误、最后一轮的错误或中断、没有完成的操作。

记录最长约 32,000 个字符：超出时先把较早的轮次改为摘要（用户原话、最后一条回复和操作计数），再从最早的开始省略；第一轮（最初的需求）和最后一轮始终保留，最近三轮最后才缩短。记录写成 Markdown，用 `<pier-handoff from="<运行时>" session="<源会话 ID>" title="<源会话名称>">` 与 `</pier-handoff>` 包住（属性按 XML 转义，正文中的同名标签被转义），后面空一行再接用户写的内容。记录随消息保存在 Agent 自己的会话文件中，重启 Host、在 Agent 的 CLI 中继续（例如 `claude --resume`）时上下文都还在。被接续的会话自己带有交接记录时（多次接力），新记录在那一轮中以引用块收录它的会话记录部分（不含已过时的工作区现状）。`@pier/protocol` 的 `formatHandoffPrompt` / `parseHandoffPrompt` / `handoffDisplayText` 实现这个格式。

Host 在新会话收到第一条不以 `/` 开头的 `session.prompt` 时把记录放到文本前面，发送成功后清除；斜杠命令照常发送，记录留给下一条消息。等待发送期间，会话摘要带 `pendingHandoff: HandoffSource`。记录只保存在 Host 内存中：发送前关闭会话或 Host 重启会丢失记录（会话本身仍在，可以重新交接）；pi 的 `/new` 等替换会话的操作也会丢弃它。`session.forkPoints` 的 `text` 不含交接记录；`session.rewind` 回到带记录的消息之前、`session.fork` 在它之前分叉时，Host 重新挂上这份记录，下一条消息再带上它（编辑接续会话的第一条消息时上下文不会丢失）。会话列表与摘要中的 `firstMessage` 同样去掉记录，只保留用户写的内容（记录在截断处被截断时为空字符串）。

`HandoffSource = { sessionId, runtime, title?, mode? }`；`HandoffInfo = { source: HandoffSource, mode?, turns, shortenedTurns, omittedTurns, characters, nativeTurns?, fallbackReason? }`：`turns` 是源会话的用户消息数，`shortenedTurns` / `omittedTurns` 是只保留摘要和被省略的轮数，`characters` 是记录的长度。1.87 起 `mode` 为 `native` 或 `record`（旧版 Host 省略，即 `record`）；`native` 时 `nativeTurns` 是新会话以消息保存的轮数，`shortenedTurns` 是放不下、写进第一条转换消息前面记录的较早轮数，`omittedTurns` 是那份记录省略的轮数，`characters` 是转换后对话的长度；没能转换而改用交接记录时，`fallbackReason` 说明原因。

#### 原生格式（1.87）

`mode` 为 `native`（目标运行时有 `nativeHandoff` 时的默认值）时，Host 不把记录塞进第一条消息，而是把源会话的对话转换成目标 Agent 自己的会话格式，存成它的一个新会话：之后在 Pier 里看到的、Agent 每次请求带上的，以及在 Agent 自己的 CLI 中继续时看到的，都是这段对话本身。转换同样不经过模型：

- **轮次与回复**：每条用户消息（连同图片）为一轮，Agent 的每次回复保留文本和工具调用（thinking 不能交给其他模型，一律去掉），工具结果原样跟在调用后面（没有返回结果的调用补上「没有完成」的错误结果）；pi 的终端命令（`!cmd`）、扩展消息和会话开头的压缩摘要放进下一条用户消息前面。模型请求出错或被中断的轮次在回复末尾注明；以工具调用结束、没有最终回复的轮次补上一句说明，保证每个 Agent 的格式里下一条消息都开始新的一轮。
- **工具**：各运行时都有的工具换成目标 Agent 自己的：运行命令、读取、写入、修改（按 `oldText` / `newText` 替换；Codex、Hermes 的修改只有 diff 时，从 diff 还原出替换内容）、搜索内容、按名称找文件、列目录。pi 用 `bash` / `read` / `write` / `edit` / `grep` / `find` / `ls`；Claude Code 用 `Bash` / `Read` / `Write` / `Edit` / `Grep` / `Glob`（列目录用 `Bash`）；Codex 用 `exec_command`（读取、搜索、列目录写成 `cat` / `sed` / `rg` / `ls` 命令）和 `apply_patch`；OpenCode 用 `bash` / `read` / `write` / `edit` / `grep` / `glob` / `list`。Codex 报告的 `/bin/bash -lc '<命令>'` 去掉外层再转换。目标 Agent 没有的工具（MCP 工具、子 Agent、待办、网页搜索等）写成回复里的文字：工具名、参数、输出和 diff；同一个运行时之间交接时，它自己的这些工具保留原样。工具调用 ID 改成各 API 都接受的形式。
- **长度**：转换后的对话最多占目标 Agent 默认模型上下文窗口的一半（不超过 160k token，模型没有报告窗口时按 200k 计算）。超出时先截短较早轮次的工具输出（保留开头和结尾），仍然超出就把最早的若干轮移出对话，写成一份只含会话记录和改动文件的交接记录，放在第一条保留的用户消息前面（`<pier-handoff>` 块，客户端折叠显示）；最后一轮始终保留为消息。
- **存储**：pi 用 pi SDK 的 `SessionManager` 逐条追加消息，生成新的会话文件；Claude Code 在 `~/.claude/projects/<目录>/<新 ID>.jsonl`（或 `CLAUDE_CONFIG_DIR`）写入会话文件，每条记录以 `parentUuid` 串成一条链，回复是带 `text` / `tool_use` 块的 assistant 记录，工具输出是 `tool_result` 块的 user 记录；Codex 在 `~/.codex/sessions/YYYY/MM/DD/`（或 `CODEX_HOME`）写入分页格式的 rollout（`history_mode: "paginated"`，`response_item` 是模型看到的历史，`item_completed` 事件是线程显示的提示、回复、命令和文件修改），再用 `thread/resume` 打开它，Codex 随之把它加入线程索引；OpenCode 先用 `POST /session` 建会话，再把转换结果写成 `opencode export` 的文件格式，交给它自己的 `opencode import`（在工作区目录中运行）存入。写入后 Host 按目标 Agent 自己读回的对话核对轮数，不一致即视为失败。
- **失败**：转换、写入或读回失败时，Host 删除写入的内容（Codex 线程归档），改用交接记录新建会话，在 `HandoffInfo.fallbackReason` 中给出原因；目标运行时不可用仍返回 `CONFLICT`。Hermes 的 ACP 只能打开它自己创建的会话，暂时只能用交接记录接续。

新会话的 `pendingHandoff` 带 `mode: "native"`，等待发送的是一份简短的接续说明（`<pier-handoff … mode="native">` 块）：上面的对话来自哪个 Agent 的哪个会话、它是怎样转换的（回复和工具调用是对方做的，输出可能被截断，较早的轮次在记录中），以及交接时的工作区现状。说明的发送、清除和 `session.rewind` / `session.fork` 时重新挂上的规则与交接记录相同。原会话保持不变。

客户端：桌面端和手机端的会话输入框中有 Agent 标签（显示会话的 Agent，旧版 Host 上不可切换），在其中选择另一个 Agent 即切换：有对话的会话用 `session.handoff` 交给它，切到新会话，输入框中的草稿随之带过去（没有草稿时预填「继续完成上一个会话中未完成的工作。」），新会话的模型与思考等级在发送前仍可修改；还没有内容的会话，以及原生交接（1.87）得到、还没有发送新消息的会话直接被替换（`session.create` 新建所选 Agent 的会话，或对它等待发送的交接记录的来源重新 `session.handoff`，选回来源的 Agent 时回到来源会话），被替换的会话用 `session.delete` 删除。会话菜单、出错提示条和 `/handoff` 打开这个 Agent 菜单。`pier-cli` 使用 `/handoff [agent] [消息]`。三端都把带记录的消息显示为可展开的「接续 … 的会话」卡片和用户写的内容；带接续说明（`mode="native"`）的显示为「接着 … 的会话（上面是转换过来的对话）」。

### pi 模型上下文窗口（1.79）

当 `SessionContextInfo.canSetModelWindow` 为 `true` 时，`model.setContextWindow` 接受 `{ provider, modelId, contextWindow }`，返回 `{ model: ModelInfo }`。`contextWindow` 为 1 到 100,000,000 的整数。Host 将窗口保存到 pi 的 `models.json`，对应服务商表单的「上下文」字段。目录模型使用 pi 的 `modelOverrides`。保存后 Host 刷新模型目录，发送 `provider.changed`，并向受影响的已打开会话发送 `session.model`。已配对设备可调用，远程修改记入审计日志。

从 1.79 起，pi 使用服务商模型窗口计算上下文用量和压缩阈值，忽略旧版 pi 会话上限和默认上限。虚拟模型使用实际路由模型的窗口。

### 会话模型窗口（1.80）

`session.setContextWindow { sessionId, contextWindow: number | null, asDefault?: boolean }` 返回 `{ contextInfo, defaultWindow?: number }`，并发送 `session.model`。正整数以 token 为单位，最大为 `MAX_CONTEXT_LIMIT`。传 `null` 恢复模型设置。`capabilities.sessionContextWindow` 为 `true` 时接受自定义数值，数组列出运行时允许的档位。请求值在 `contextInfo.requestedContextWindow`，最近可用窗口在 `contextInfo.contextWindow`，新会话默认值在 `runtime.list` 的 `contextWindowDefault`。Host 持久化会话选择，在重新打开和分叉时沿用。

- Codex 在加载线程时接收 `model_context_window`。Host 确认旧线程已卸载，在原线程 ID 上恢复，排队消息等待配置加载。可用窗口以原生 token 用量通知为准。
- Claude Code 的标准模式使用 `CLAUDE_CODE_DISABLE_1M_CONTEXT`，长上下文使用 SDK 的 `context-1m-2025-08-07`。进行中的回合及后台任务结束后恢复原会话。
- OpenCode 在当前会话下一轮的私有服务进程中通过 `OPENCODE_CONFIG_CONTENT` 设置原生 `provider.*.models.*.limit.context`，启动后读取模型列表确认生效。其他会话使用各自的窗口。

首次设置原生窗口也会清除同一会话旧的 `contextLimit`，勾选默认时也清除该运行时的旧默认上限。旧客户端仍可使用以下方法。

### 上下文上限（1.64）

会话可以设一个比模型窗口小的上下文上限：Agent 在上下文超过上限前自动压缩对话。上限不会缩小模型窗口，也不改动 Agent 自己的配置文件与会话文件。

| 方法 | 参数 | 结果 |
|---|---|---|
| `contextLimit.set` | `{ sessionId, limit: number \| null, asDefault? }` | `{ contextInfo: SessionContextInfo, defaultLimit? }`；`limit` 为正整数（最大 100,000,000），`null` 表示跟随模型窗口。小于运行时的 `capabilities.contextLimit.min` 时返回 `BAD_REQUEST`，运行时不支持时返回 `UNSUPPORTED`。`asDefault: true` 同时把它设为该运行时新会话的默认上限（`null` 清除默认值），`defaultLimit` 是设置后的默认值。成功后向订阅者发送 `session.model`（带新的 `contextInfo`）。已配对设备可调用，远程操作记入审计日志 |

`ContextLimitSupport = { min, enforcement }`：`min` 是运行时接受的最小上限；`enforcement` 为 `request` 时运行时在每次模型请求前检查（一轮中途也会压缩），为 `turn` 时只在一轮结束后检查，一轮之内仍可能暂时超过上限。上限保存在 Host 的 `~/.pier/context-limits.json`（0600）：按运行时和会话 ID 记录，重新打开会话时恢复；`session.fork` 得到的会话沿用源会话的上限，`session.create` 使用运行时的默认上限；`session.delete` 删除会话时一并清除。

各运行时的做法：

- **Claude Code**（`min` 100,000，`request`）：以设置 `autoCompactWindow` 启动 CLI（不超过模型窗口，由 Claude Code 决定压缩时机）。CLI 只在启动时读取它，因此修改时 Host 在会话空闲后停止 CLI，下一条消息以新上限恢复会话；运行中修改在这一轮结束后生效。
- **Codex**（`min` 64,000，`request`）：`thread/start`、`thread/resume`、`thread/fork` 带上 `config: { model_auto_compact_token_limit }`，Codex 在上下文达到上限时压缩；`contextInfo.autoCompaction` 为 `configured`，`compactionThreshold` 为上限。Codex 只在加载线程时读取它，因此修改时 Host 先 `thread/unsubscribe` 卸载线程（检查 `thread/loaded/list`，最多 5 秒），再带新配置 `thread/resume`；运行中修改在这一轮结束后进行，排队的 followUp、新的 `session.prompt` 与 `session.compact` 等待它完成。重新加载失败时以原配置恢复线程并返回 `CONFLICT`。
- **OpenCode**（`min` 64,000，`turn`）：OpenCode 没有按会话的设置。Host 记录最后一次回复的上下文大小（`tokens.total`，没有时为输入、输出与缓存读写之和，与 OpenCode 自己判断溢出的算法一致），一轮正常结束后超过上限时用这次回复的模型调用 `session.summarize`（`auto: false`），期间发送 `compaction_start` / `compaction_end`（`reason: "threshold"`），状态为 `compacting`，`session.abort` 可以中止。
- **Hermes Agent**（`min` 64,000，`turn`）：Hermes 的压缩阈值是全局配置。Host 用 Hermes 每轮之后发送的 `usage_update.used`（Hermes 估算的请求大小）判断，一轮正常结束后达到上限时以 `session/prompt` 发送 `/compress`（不显示在对话中），Hermes 回复「Context compressed: …」即为成功，否则以它的回复作为 `compaction_end.errorMessage`。压缩一旦开始，Hermes 无法中止。

OpenCode 与 Hermes 空闲时，`contextLimit.set` 设置的上限低于当前上下文会立即压缩一次。

### Subagent（1.54）

Agent 可以把任务委派给 subagent：Claude Code 的 `Agent`（旧名 `Task`）工具、Codex 的 sub-agent 线程（`spawn_agent` 等多 Agent 协作工具），以及 pi 的 [`pi-subagents`](https://github.com/nicobailon/pi-subagents) 扩展的 `subagent` 工具。Host 把它们统一成 `SubagentInfo`，在快照的 `subagents` 中给出，状态变化时发送 `subagent.update`（见 §4.2）：

```ts
SubagentInfo = {
  id: string;            // 会话内唯一：Claude Code 为 Agent 工具调用 ID，Codex 为 sub-agent 线程 ID，pi 为 `<工具调用 ID>:<序号>`
  toolCallId?: string;   // 启动它的父 Agent 工具调用（Claude Code `Agent`、Codex `spawn_agent`、pi `subagent`）
  parentId?: string;     // 嵌套时启动它的 subagent
  name: string;          // Agent 类型、角色或任务名，如 `Explore`、`read_files`、`worker`
  description?: string;  // 简短描述（Claude Code 的 description，Codex 的昵称 · 角色，pi 的会话名）
  task?: string;         // 委派的任务（截断到 4000 字符；Codex 的任务内容加密，通常没有）
  model?: string; thinkingLevel?: string;
  status: "running" | "completed" | "failed" | "stopped";
  startedAt?: number; endedAt?: number;  // 毫秒时间戳
  durationMs?: number;   // 不知道开始时间时（已存储的会话）的运行时长
  steps: number;         // 已执行的工具调用数
  tokens?: number;
  activity?: string;     // 正在做什么：当前工具调用或进度摘要
  result?: string; error?: string;       // 最终报告 / 错误（截断）
  stoppable: boolean;    // 运行中可以 session.subagentStop
  transcript: boolean;   // 可以 session.subagentTranscript
  revision: number;      // 对话每次变化都会增加，查看对话的客户端据此重新获取
}
```

| 方法 | 参数 | 结果 |
|---|---|---|
| `session.subagentTranscript` | `{ sessionId, subagentId, from? }` | `{ subagent, messages, from, total, streamingMessage? }`：subagent 对话中从第 `from` 条（默认 0）开始的 `AgentMessage`，以及正在流式输出的消息；对话共有 `total` 条已完成的消息，`from > total` 表示对话已被替换，客户端应从 0 重新获取。客户端在 `revision` 变化时用自己已有的条数作为 `from` 增量获取。没有该 subagent → `NOT_FOUND`，`transcript: false` → `UNSUPPORTED` |
| `session.subagentStop` | `{ sessionId, subagentId? }` | `{ stopped }`：停止一个运行中的 subagent，省略 `subagentId` 时停止所有可停止的 subagent，返回请求停止的个数；父 Agent 继续运行。`stoppable: false` 的 subagent → `UNSUPPORTED`。向已配对设备开放并记录到审计日志 |

各运行时的来源：

- **Claude Code**：`task_started` / `task_progress` / `task_notification` 系统消息给出类型、任务、进度、用量与最终摘要，带 `parent_tool_use_id` 的消息组成 subagent 的对话（Claude Code 不推送子 Agent 的最终回复，Host 用任务摘要补上）。停止使用 SDK 的 `stopTask`。重新打开会话时从 `Agent` 工具调用与结果恢复，对话通过 `getSubagentMessages` 读取。
- **Codex**：`subAgentActivity` / `collabAgentToolCall` 条目给出 sub-agent 线程，Host 跟随这些线程的通知（子线程的审批请求也交给父会话，理由前加 `[名称]`），用 `thread/read` 补充昵称、角色与模型。停止对子线程调用 `turn/interrupt`。重新打开会话时从回合条目恢复，对话通过子线程的 `thread/turns/list` 读取。sub-agent 线程不出现在 `session.list` 中。
- **pi**：从 `subagent` 工具结果（含流式的部分结果）的 `details.results` / `details.progress` 读取，对话从子 Agent 的 pi 会话文件读取；暂不支持停止。后台（`async`）运行与工作流管理操作不产生 subagent。

### session

| 方法 | 参数 | 结果 |
|---|---|---|
| `session.list` | `{ workspaceId }` | `{ sessions: SessionSummary[] }`，按修改时间倒序，包含所有可用运行时的会话（1.22 起每项带 `runtime`）；活跃会话 `active: true` 并带实时 `state` 与 `pendingUi`（待回答的对话框 / 审批数，1.1）；已归档的会话带 `archived: true`（1.14），未归档时省略该字段 |
| `session.create` | `{ workspaceId, name?, runtime?, accountId? }` | `{ session }`（已进入活跃池）；`runtime`（1.22）选择 Agent 运行时，默认 `pi`；未知运行时 → `NOT_FOUND`，不可用（CLI 未安装）→ `CONFLICT` |
| `session.open` | `{ workspaceId, sessionId }` 或 `{ workspaceId, path }` | `{ session }`；`path` 必须出现在该工作区的会话列表中 |
| `session.close` | `{ sessionId, force? }` | `{ closed }`；运行中且未 `force` → `CONFLICT` |
| `session.delete` | `{ workspaceId, sessionId, force? }` | `{ deleted }`；关闭会话（`session.closed { reason: "deleted" }`）并把会话文件移到 `~/.pier/trash/sessions/<时间戳>-<文件名>`（可手动移回恢复）。活跃会话属于其他工作区 → `NOT_FOUND`；工作区中没有该会话 → `{ deleted: false }`；运行中且未 `force`，或会话正被其他 Pier Host 打开 → `CONFLICT`。从未写入磁盘的新会话只会被关闭；分叉出的子会话不受影响（1.6） |
| `session.archive` | `{ workspaceId, sessionId, archived }` | `{ session }`；归档（`archived: true`）或取消归档会话（1.14）。Codex 会话调用原账号的 `thread/archive` 或 `thread/unarchive`。每次刷新时，Host 分页读取原生普通列表和归档列表，忽略旧的本地标记。已归档会话可查看历史，继续对话前需要取消归档。运行中的 Codex 会话归档返回 `CONFLICT`。其他 Agent 仍使用 Host 的 `~/.pier/archived-sessions.json` 标记，归档后照常可以继续对话，分叉不继承标记，删除会清除标记。会话既不在活跃池中也不在该工作区的会话列表中 → `NOT_FOUND`（属于其他工作区的活跃会话同样）。成功后广播 `session.listChanged` |
| `session.cleanup` | `{ workspaceId, action: "archive"\|"delete", modifiedBefore?, scope?: "all"\|"archived"\|"unarchived", dryRun?, operationId? }` | `{ sessionIds, skipped: { sessionId, reason: "running"\|"locked"\|"error", message? }[] }`；批量归档或删除工作区中的会话（1.14）。选中 `modifiedAt` 早于 `modifiedBefore`（带时区的 ISO 8601 时间，省略时不限时间）且符合 `scope`（默认 `all`）的会话；`archive` 时已归档的会话不计入。`delete` 与 `session.delete` 相同（Codex 仅归档，已归档的 Codex 会话不计入），但运行中或有待回答请求的会话一律跳过（`running`），被其他 Pier Host 打开的会话跳过（`locked`）；`archive` 跳过运行中或等待回答的 Codex 会话，其他 Agent 可以在运行中归档。`sessionIds` 为已处理的会话，`dryRun: true` 时只返回将要处理和将被跳过的会话而不做修改（`locked` 只有实际执行时才能发现）。有会话被处理时广播 `session.listChanged`。带 `operationId`（1.52，由客户端生成）且不是 `dryRun` 时，Host 把进度以 `session.cleanupProgress` 事件发给调用的连接：开始时 `done: 0`，之后每处理完一个会话一次；删除大量会话可能较慢，客户端请放宽超时 |
| `session.forkPoints` | `{ sessionId }` | `{ points: { entryId, text }[] }`（可 fork 的用户消息，按顺序）；1.72 起 pi 会话只列出当前分支的消息，与会话记录一致，`text` 不含 pi 为图片附加的说明；1.81 起 `text` 也不含交接记录 |
| `session.fork` | `{ sessionId, entryId, position?: "before"\|"at" }` | `{ session, selectedText? }`；生成**新**会话，原会话不变 |
| `session.rewind`（1.72） | `{ sessionId, entryId }` | `{ session }`；在**原会话**中回到 `entryId`（`session.forkPoints` 中的用户消息）之前：这条消息及之后的对话从会话中移除，下一条消息接着它的上一条继续，会话 ID 不变，各运行时的做法见上文「回退」。Agent 已修改的文件不会还原。运行中或有待回答的请求 → `CONFLICT`；`entryId` 不在 `forkPoints` 中 → `BAD_REQUEST`；运行时不支持（`capabilities.rewind` 不为 `true`）→ `UNSUPPORTED`。成功后 Host 重新开始这个会话的事件日志（新的 `epoch`），向所有订阅者发送 `session.snapshot`，并广播 `session.listChanged`。客户端编辑已发送的消息时先调用它，再用 `session.prompt` 发送修改后的消息 |
| `session.handoff`（1.81） | `{ workspaceId, sessionId, runtime?, name?, mode? }` | `{ session, handoff: HandoffInfo }`；让 `runtime`（默认 `pi`）的 Agent 在新会话中接续 `sessionId`，见上文「交给其他 Agent 继续」。`mode`（1.87）为 `native`（目标运行时有 `nativeHandoff` 时的默认值，转换失败时改用交接记录）或 `record`，旧版 Host 忽略它。源会话未打开时先打开它；源会话运行中或有待回答的请求 → `CONFLICT`；工作区中没有该会话或会话属于其他工作区 → `NOT_FOUND`；目标运行时未知 → `NOT_FOUND`、不可用 → `CONFLICT`。`runtime` 可以与源会话相同。新会话的 `pendingHandoff` 指向源会话，原会话不变。成功后广播 `session.listChanged` |
| `session.rename` | `{ sessionId, name }` | `{ session }` |
| `session.subscribe` | `{ sessionId, workspaceId?, sinceSeq?, epoch?, known?: { count, fingerprint }, tail?, preview? }`（`known` 1.27，`workspaceId` 1.63，`tail` 1.85，`preview` 1.88） | `{ mode: "replay"\|"snapshot", currentSeq, epoch }`，见 §5。带 `workspaceId` 时（1.63），会话不在活跃池中就先像 `session.open` 一样打开它，客户端因此不必先调用 `session.open`（少一次往返）；不带时对未打开的会话返回 `NOT_FOUND`。旧版 Host 忽略 `workspaceId`。`tail`（1–10000，1.85）是快照至少要带的最近消息数，更早的消息留给 `session.messages`，见 §5「长转录」；旧版 Host 忽略它，照常发完整转录 |
| `session.unsubscribe` | `{ sessionId }` | `{ unsubscribed }` |
| `session.snapshot` | `{ sessionId, tail? }` | `SessionSnapshot`（一次性读取，不影响订阅）；`tail` 同 `session.subscribe`（1.85） |
| `session.messages`（1.85） | `{ sessionId, before, limit?, fingerprint? }` | `TranscriptPage = { messages, start, omittedUsage? }`：转录中第 `start` 到 `before`（不含）条消息，供快照省略了开头的客户端向上翻看。约 `limit` 条（默认 100，最多 1000）：起点向前移到不会把工具结果和它的调用分开的位置，剩下不到 `limit` 的四分之一时一并返回（`start: 0`）。`omittedUsage` 是 `start` 之前消息的用量（`TranscriptUsage`），`start` 为 0 时省略。`fingerprint` 是客户端所持第 `before` 条消息的指纹（`messageFingerprint`）；转录此后已变化（压缩、回退）、指纹不符或 `before` 超出转录时 → `CONFLICT`，客户端应重新获取快照。消息形式与快照相同（不含提供商签名，`imageRefs` 时图片为引用） |
| `session.image`（1.85） | `{ sessionId, ref }` | `SessionImage = { mimeType, data }`：会话转录中以引用发送的图片（`ImageRef`，见 §5「图片引用」）的 Base64 数据。Host 会再到会话的转录中查找它，所以引用在 Host 重启、会话重新打开后仍然有效；会话中已没有这张图片时 → `NOT_FOUND` |
| `session.commands` | `{ sessionId }` | `{ commands: { name, description?, argumentHint?, source: "extension"\|"prompt"\|"skill" }[] }`；会话的 Agent 运行时在 `session.prompt` 中处理的斜杠命令：扩展命令、提示词模板和 `skill:<名称>`（pi 设置 `enableSkillCommands: false` 时不列出 skill，但手动输入仍然有效）。`name` 不含开头的 `/`（1.5） |
| `session.reload` | `{ sessionId }` | `{ reloaded: true }`；pi 重新加载 settings、扩展、skills、提示词模板、主题与上下文文件，相当于 `/reload`。Codex 仅在 `externalWriter: true` 时刷新历史并尝试恢复写入（1.100），以返回的快照状态为准。Agent 运行中或有待回答的对话框时 → `CONFLICT`（1.5） |

### 运行

| 方法 | 参数 | 结果 |
|---|---|---|
| `session.prompt` | `{ sessionId, text, images?, streamingBehavior? }` | `{ accepted: true }`，在 pi 接受 prompt 后立即返回，输出通过事件流给出。会话运行中且未指定 `streamingBehavior` → `CONFLICT` |
| `session.steer` | `{ sessionId, text, images? }` | `{ queue }` |
| `session.followUp` | `{ sessionId, text, images? }` | `{ queue }` |
| `session.abort` | `{ sessionId }` | `{ aborted: true }`，在会话回到空闲后返回；20 秒内没有停下时返回 `TIMEOUT`（停止仍在进行，停下后照常发送事件） |
| `session.compact` | `{ sessionId, instructions? }` | `{ summary, tokensBefore }`，压缩完成后返回（可能较慢，客户端应放宽超时） |

`images`：`{ type: "image", data: <base64>, mimeType: "image/…" }[]`，最多 16 张；单帧上限 64 MiB。

#### 斜杠命令

`session.prompt` 的文本以 `/` 开头时，由 pi 按以下顺序处理：扩展命令（立即执行，运行中也可以，不会进入对话）→ `/skill:<名称> [参数]`（展开为 skill 内容）→ `/<模板> [参数]`（展开为提示词模板）→ 其余原样作为普通消息发给模型。可用的命令用 `session.commands` 列出。扩展命令被识别后 `session.prompt` 立即返回 `{ accepted: true }`，不等待命令结束（命令可能在等待 `ui.request` 的回答）；命令的错误以 `extension.error` 事件给出。

`session.steer` / `session.followUp` 会展开 skill 与模板，但不执行扩展命令；运行中发送命令请用带 `streamingBehavior` 的 `session.prompt`。

pi 终端界面自带的命令（`/model`、`/compact`、`/new`、`/fork`、`/name`、`/reload` 等）不经过 `session.prompt`：Pier 客户端在本地识别它们，改为调用对应的协议方法（`model.set`、`session.compact`、`session.create`、`session.fork`、`session.rename`、`session.reload`），无法识别的命令提示“未知命令”而不发送。Pier 自己的 `/handoff`（1.81，会话能力 `handoff`）打开选择接手 Agent 的界面，最终调用 `session.handoff`。共用的解析与执行逻辑在 `@pier/chat-state` 的 `slash.ts`。

### 模型

| 方法 | 参数 | 结果 |
|---|---|---|
| `model.list` | `{ sessionId?, workspaceId?, runtime?, accountId? }` | `{ models: ModelInfo[], current?, thinkingLevel? }`（仅列出已配置凭据的模型）。带 `sessionId` 时列出该会话运行时的模型，否则列出 `runtime`（1.22，默认 `pi`）的模型。带 `sessionId` 时 `current` / `thinkingLevel` 是该会话的模型与思考等级；只带 `workspaceId` 时（1.19）是在该工作区新建会话时会使用的模型与思考等级（与 pi 的解析一致：有凭据的默认模型，否则第一个可用模型；思考等级依次取该模型的设置、默认思考等级、`medium`，再按模型能力钳制），供新建会话前在输入框中选择模型；都不带时只返回 `models` |
| `model.set` | `{ sessionId, provider, modelId, persist? }` | `{ model }`；`persist: true` 写入 pi 全局默认值 |
| `thinking.set` | `{ sessionId, level, persist? }` | `{ level }`（按模型能力钳制后的实际等级） |
| `speed.set` | `{ sessionId, speed }` | `{ speed }`（1.77）。`speed` 取 `standard`、`fast` 或 `ultrafast`，分别将 Codex 线程的 `serviceTier` 设为 `null`、`"priority"` 或 `"ultrafast"`。Ultrafast 需要当前模型声明 `supportsUltrafast`，否则返回 `UNSUPPORTED`。成功后广播 `session.fast`，从下一轮请求生效 |
| `fast.set` | `{ sessionId, enabled? }` | `{ enabled }`；Codex Fast 模式（1.43）。省略 `enabled` 切换当前状态；开启调用 `thread/settings/update` 设置 `serviceTier: "priority"`，关闭设置 `null`。成功后发送 `session.fast` 并保存线程设置，下一轮 `turn/start` 使用该档位；不会发送模型消息、修改思考等级或写入全局配置。运行中切换只影响后续轮次。CLI 不支持该方法或拒绝更新时返回错误，保留原状态；其他运行时返回 `UNSUPPORTED` |
| `model.setDefault` | `{ provider, modelId }` | `{ defaultModel }`；写入 pi 全局 settings，只影响新会话（1.2） |

### 服务商与凭据（1.2）

直接在 Pier 中配置模型，无需安装 pi CLI。凭据写入 pi 的 `auth.json`，自定义接口写入 `models.json`（都在 `agentDir` 中，与终端里的 pi 共用）。结果中不包含任何密钥；1.9 及以前所有方法仅限本地连接，1.10 起对已配对设备开放。

| 方法 | 参数 | 结果 |
|---|---|---|
| `provider.list` | – | `ProviderListResult`：`{ providers: ProviderInfo[], defaultModel?, defaultAvailable, availableCount, agentDir, error? }`。`ProviderInfo` 含登录方式（`apiKey` / `oauth`）、凭据状态与来源、模型数量，自定义接口另有 `custom`（不含密钥，只有 `hasConfiguredKey`） |
| `provider.login` | `{ providerId, method: "api_key"\|"oauth" }` | `{ flowId }`；随后本连接收到 `auth.*` 事件（见 §4.3）。同一连接再次调用会取消之前的登录 |
| `provider.loginRespond` | `{ flowId, promptId, value?, cancelled? }` | `{ accepted }`；回答 `auth.prompt`，`cancelled: true` 取消整个登录 |
| `provider.loginCancel` | `{ flowId }` | `{ cancelled }` |
| `provider.logout` | `{ providerId }` | `{ removed }`；删除 pi 当前使用的凭据：优先删除 `auth.json` 中保存的凭据；没有时，如果密钥来自 `models.json` 里该服务商的 `apiKey`（明文密钥或 `!命令`），则删除这个字段（只剩 `name` 的条目整项删除，pi 无法加载时回滚并返回 `BAD_REQUEST`）。不影响环境变量及 `$VAR` 形式的引用 |
| `provider.saveCustom` | `{ provider: CustomProvider, apiKey?, apiKeyRef?, create? }` | `{ provider, defaultModel? }`；`CustomProvider = { id, name?, api, baseUrl, models: { id, name?, reasoning?, images?, contextWindow?, maxTokens?, api? }[] }`，`api` 为 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 之一。模型的 `api`（1.7）表示该模型使用与服务商不同的接口：写入 `models.json` 时同时写入该模型的 `api` 和按服务商 Base URL 换算的 `baseUrl`（去掉末尾的 `/v1` / `/v1beta` 得到根地址，OpenAI 类接口加 `/v1`，Anthropic 用根地址，Google 加 `/v1beta`）；改回服务商的接口时一并删除换算出的 `baseUrl`。只改动表单涉及的字段，文件中的其他内容保留（含注释的文件先备份为 `models.json.bak`）；pi 无法加载时回滚并返回 `BAD_REQUEST`。新建时必须提供 `apiKey`（或 1.3 起的 `apiKeyRef`，见下文 NewAPI），编辑时省略则保留原密钥 |
| `provider.removeCustom` | `{ providerId }` | `{ removed }`；同时删除保存的密钥 |
| `provider.probeModels` | `{ api, baseUrl, apiKey?, apiKeyRef?, providerId? }` | `{ models: CustomModel[] }`；请求接口的模型列表（OpenAI：`GET <baseUrl>/models`）。省略 `apiKey` 时使用 `apiKeyRef`（1.3）或 `providerId` 已保存的密钥。1.6 起，pi 内置模型目录认识的模型会带上 `reasoning` / `images` / `contextWindow` / `maxTokens`；1.7 起，NewAPI 站点在模型列表中给出 `supported_endpoint_types` 时，与 `api` 不同的推荐接口会作为模型的 `api` 返回 |

**模型能力自动识别（1.6）**：`GET /models` 只返回模型 ID，因此 Host 会按 pi 内置的模型目录补全能力。ID 会先规范化再匹配：统一小写，去掉 `anthropic/` 这类前缀和 `:free` 这类标签，忽略日期后缀（`-20250929`）以及 `4.5` / `4-5` 的写法差异；`-thinking` / `-nothinking` 后缀分别视为推理 / 非推理变体。目录里没有的模型，只按常见推理系列的名称推断 `reasoning` 和 `images`，其他仍视为未知。`provider.saveCustom` 保存时，模型中未设置（省略）的字段按此补全；显式传入的值（包括 `reasoning: false`、`images: false`）保持不变，并原样写入 `models.json`。Host 启动时也会为 `models.json` 中自定义服务商（不含内置服务商的覆盖配置）缺少 `reasoning`、`input`、`contextWindow`、`maxTokens` 的模型补全这些字段，已有字段不会改动；pi 因此无法加载时回滚。服务商配置变化后，已打开的会话会重新解析当前模型并发送 `session.model`；如果模型刚被识别为推理模型、而会话的思考等级是 `off`，会改用配置的默认思考等级。

登录、保存或删除后，如果当前默认模型不可用，Host 会自动把默认模型设为刚配置的服务商的第一个可用模型，并在结果中返回 `defaultModel`。

### NewAPI 登录（1.3）

登录 [NewAPI](https://github.com/QuantumNous/new-api) 中转站，读取令牌和可用模型，再用 `provider.saveCustom` 保存为自定义接口。登录会话只保存在 Host 内存中，只属于发起的连接；连接断开、调用 `newapi.close` 或 30 分钟未使用后丢弃。令牌密钥由 Host 直接读取，客户端只拿到 `keyRef`，可在同一连接的 `provider.saveCustom` / `provider.probeModels` 中代替 `apiKey`。1.9 及以前所有方法仅限本地连接，1.10 起对已配对设备开放（浏览器授权回到 Host 所在电脑的回环地址，只适合在那台电脑上使用）。

**模型接口识别（1.7）**：NewAPI 的 `GET /v1/models` 为每个模型列出 `supported_endpoint_types`（服务该模型的所有渠道的并集：Anthropic 渠道为 `anthropic`、`openai`，Gemini 渠道为 `gemini`、`openai`，Codex 渠道只有 `openai-response`，NewAPI / Sub2API 这类透传渠道为全部类型）。Host 据此给出模型的 `api`：支持 `anthropic` 的 Claude 模型（ID 中含 `claude`），以及只支持 `anthropic` 的模型，用 `anthropic-messages`；其余支持 `openai` 的用 `openai-completions`，只支持 `openai-response` 的用 `openai-responses`，只支持 `gemini` 的用 `google-generative-ai`；都不支持（如嵌入模型）时省略。不返回该字段的旧版本只按名称把 Claude 模型识别为 `anthropic-messages`。客户端保存时，把与服务商 `api` 不同的推荐接口写入模型的 `api`。

同时支持当前版本的仪表盘登录（登录返回 Bearer 访问令牌，可选的 RSA 密码加密、`/api/user/login/verify` 两步验证）和旧版本的 Cookie 会话（`New-Api-User` 请求头、`/api/user/login/2fa`）。开启 Turnstile 或只能第三方登录的站点，改用「系统访问令牌」。

| 方法 | 参数 | 结果 |
|---|---|---|
| `newapi.login` | `{ baseUrl, username, password }` 或 `{ baseUrl, accessToken, userId? }` | `NewApiLoginResult`：`{ status: "ok", sessionId, account }` 或需要两步验证时 `{ status: "verify", sessionId, methods }`。`baseUrl` 可以带 `/v1`、`/console/...` 等路径，Host 会规范为站点根地址。`account = { site: { name, url, version?, logo? }, user: { id?, username, displayName?, group? }, tokens: NewApiToken[], groups: { name, description?, ratio? }[] }`，`NewApiToken = { id, name, maskedKey, status, group?, expiresAt?, unlimitedQuota, remainQuota?, modelLimits? }`（`status`：1 启用、2 禁用、3 过期、4 额度用尽） |
| `newapi.verify` | `{ sessionId, code }` | `NewApiLoginResult`；提交两步验证码（或备用码） |
| `newapi.createToken` | `{ sessionId, name, group? }` | `{ tokenId, tokens }`；新建无限额度、永不过期、不限模型的令牌 |
| `newapi.useToken` | `{ sessionId, tokenId }` | `{ keyRef, models: { id, api? }[], modelsError? }`；读取令牌密钥（`POST /api/token/:id/key`，旧版本从令牌列表读取），并用它请求 `GET /v1/models`。`api`（1.7）是推荐的调用接口，见下文「模型接口识别」 |
| `newapi.close` | `{ sessionId }` | `{ closed }`；丢弃登录，并退出 Host 用密码建立的仪表盘会话（不会吊销用户自己的访问令牌） |

#### 浏览器授权（1.4）

站点开启 NewAPI「应用授权」（`/api/status` 返回 `app_authorization_enabled: true`）时，可以不经过 Pier 输入任何凭据：用户在浏览器中用站点支持的任意方式登录（包括 GitHub、LinuxDO、Passkey 等），在站点的授权页面确认后，站点为 Pier 新建一个令牌。流程是面向原生应用的 OAuth 2.0 授权码流程（RFC 8252 回环重定向 + RFC 7636 PKCE S256）：

1. `newapi.authorizeStart` 让 Host 在 `127.0.0.1` 的随机端口监听 `/callback`，生成 `state` 与 `code_verifier`，返回站点的授权页面地址 `authorizeUrl`（`<site>/app-auth?client_name=Pier&redirect_uri=…&code_challenge=…&code_challenge_method=S256&state=…&key_name=…`）；
2. 客户端在系统浏览器中打开 `authorizeUrl`，并调用 `newapi.authorizeWait` 等待；
3. 用户同意后浏览器跳回回环地址，Host 校验 `state`，用授权码和 `code_verifier` 调用站点的 `POST /api/app-auth/token` 换取令牌密钥，再读取模型列表；`state` 不符的请求返回 400 且不影响流程，用户拒绝（`error=access_denied`）时流程结束。

因为浏览器会跳回 Host 所在电脑的回环地址，所以只适用于本地 UI；流程只属于发起的连接，10 分钟未完成、连接断开或调用 `newapi.authorizeCancel` 时结束并关闭端口。

| 方法 | 参数 | 结果 |
|---|---|---|
| `newapi.authorizeStart` | `{ baseUrl }` | `{ flowId, authorizeUrl, site, expiresAt }`；站点未开启应用授权时 `BAD_REQUEST` |
| `newapi.authorizeWait` | `{ flowId }` | `{ site, user, token: { id, name, group?, maskedKey }, keyRef, models, modelsError? }`；用户在浏览器中同意后返回，`keyRef` 与 `newapi.useToken` 的相同。拒绝、超时、取消或换取失败时返回错误 |
| `newapi.authorizeCancel` | `{ flowId }` | `{ cancelled }` |

### 账号管理中的云链API（1.6）

桌面端「账号管理 → 云链API」直连云链API（默认 `https://api.yunnet.top`，协议里的 `YUNLIAN_SITE_URL`；测试时可以用 `PierHostOptions.accountSite` / `accountLines` 或 `faux-host --account-site` 换成其他 NewAPI 站点）。与连接绑定的 `newapi.*` 不同，这里的登录属于 Host：所有连接共用，并保存在 Pier 目录的 `account.json`（仅当前用户可读），重启后仍然有效。密码登录只保存站点发放的刷新 Cookie（`new_api_refresh`，站点每次刷新都会轮换，登录 30 天后需要重新登录），不保存密码和 15 分钟有效的访问令牌；Host 在访问令牌过期前或被拒绝时用 `POST /api/user/auth/refresh` 自动换新。用系统访问令牌登录时保存该令牌。站点拒绝刷新（已退出、被吊销或账号安全信息改变）时，Host 删除保存的登录，之后的调用返回「请先登录」。1.9 及以前所有方法仅限本地连接，1.10 起对已配对设备开放。

| 方法 | 参数 | 结果 |
|---|---|---|
| `account.status` | — | `{ site?, siteError?, user?, lines?, line? }`；`lines`（1.29）为可选的线路 `AccountLine = { id, name, url, description? }`，`line` 为当前线路的 `id`，`site` 来自当前线路；`site = AccountSite = { name, url, version?, logo?, registerEnabled, emailVerification, passwordLogin, browserLogin, turnstile, oauth: string[], quota: { perUnit, type, usdRate?, customSymbol?, customRate? } }`（来自站点的 `/api/status`，`type` 为 `USD`、`CNY`、`CUSTOM` 或 `TOKENS`）；`user` 为保存的登录，没有登录时省略 |
| `account.setLine` | `{ line }` | `AccountStatus`（1.29）；切换线路并保存，见下文「线路」。未知线路 `BAD_REQUEST` |
| `account.login` | `{ username, password }` 或 `{ accessToken, userId? }` | `AccountLoginResult`：`{ status: "ok", overview }` 或需要两步验证时 `{ status: "verify", methods }`。站点开启 Turnstile 时密码登录返回 `BAD_REQUEST` |
| `account.verify` | `{ code }` | `AccountLoginResult`；提交两步验证码（或备用码） |
| `account.authorizeStart` | `{ redirectUri? }`（`redirectUri` 1.28） | `{ flowId, authorizeUrl, expiresAt }`（1.16）；见下文「浏览器登录」。站点不支持或 `redirectUri` 不是 `http://127.0.0.1:<端口>/callback` 时 `BAD_REQUEST` |
| `account.authorizeWait` | `{ flowId }` | `AccountLoginResult`（1.16）；用户在浏览器中登录并同意后返回 `{ status: "ok", overview }` 并保存登录。拒绝、超时、取消或换取失败时返回错误 |
| `account.authorizeCallback` | `{ flowId, query }` | `{ status, title, detail }`（1.28）；转交客户端在自己电脑上接到的回调（`query` 为回调地址的查询串，如 `?code=…&state=…`），处理完后返回浏览器应显示的页面；只用于带 `redirectUri` 启动的流程，否则 `BAD_REQUEST` |
| `account.authorizeCancel` | `{ flowId }` | `{ cancelled }`（1.16） |
| `account.sendCode` | `{ email }` | `{ sent: true }`；发送注册邮箱验证码（`GET /api/verification`） |
| `account.register` | `{ username, password, email?, code?, affCode? }` | `AccountLoginResult`；注册（`POST /api/user/register`，用户名最多 20 个字符、密码 8–128 位，站点开启邮箱验证时必须提供 `email` 和 `code`，`affCode` 为邀请码）后立即登录。站点关闭注册或开启 Turnstile 时 `BAD_REQUEST` |
| `account.overview` | — | `{ site, user, tokens: NewApiToken[], groups }`；`user = { id?, username, displayName?, email?, group?, quota, usedQuota, requestCount }`，额度为站点单位，按 `site.quota` 换算显示 |
| `account.createToken` | `{ name, group? }` | `{ tokenId, tokens }`；在分组中新建无限额度、永不过期、不限模型的令牌 |
| `account.useToken` | `{ tokenId }` | `{ keyRef, models, modelsError? }`；与 `newapi.useToken` 相同，`keyRef` 属于调用的连接 |
| `account.logout` | — | `{ loggedOut }`；退出站点上的会话（不会吊销用户自己的访问令牌）并删除 `account.json` |

#### 线路（1.29）

同一个云链API站点有两个入口，用户可以选择网络更顺畅的一条（`@pier/protocol` 的 `YUNLIAN_LINES`）：

| `id` | 名称 | 地址 |
|---|---|---|
| `cn` | 国内线路（默认） | `https://api.yunnet.top` |
| `global` | 国际线路 | `https://api.syixn.com` |

两条线路是同一个站点、同一套账号，因此 `account.setLine` 只改变 Host 访问站点的地址：已保存的登录随之改用新线路（刷新 Cookie 与访问令牌照常可用），站点信息缓存失效；等待两步验证码的密码登录被丢弃。切换前发起、之后才完成的浏览器登录也保存到当前线路。所选线路与登录一起保存在 `account.json` 的 `line` 字段（默认线路不写），退出登录后保留；旧版本 Host 读到其他线路的登录时当作未登录。使用 `accountSite` 的 Host 只有一条线路 `custom`。

桌面端在「账号管理 → 云链API」顶部显示线路选择（Host 返回多条线路时），切换后把那台电脑上 Base URL 由云链API线路派生的服务商（`yunlian`、`yunlian-<分组>` 以及指向任一线路的自定义服务商）一并改为新线路的地址（密钥不变，手动改过 Base URL 的不动）；之后把分组配置到 pi、Claude Code、Codex 或 OpenCode 也使用当前线路。「Agent 配置 → pi → 模型与服务商」中的「云链API」浏览器授权使用本机个人中心的线路。

#### 浏览器登录（1.16）

`site.browserLogin` 为 `true`（站点的 `/api/status` 返回 `app_authorization_enabled: true`，且 `app_authorization_scopes` 包含 `account`）时，云链API 只在浏览器中登录，Pier 不接触密码：用户可以用站点支持的任意方式登录（账号密码、GitHub、LinuxDO、Passkey、人机验证等），在授权页面同意后，站点为 Pier 建立一个独立的登录会话（登录方式为「应用」，出现在网页「登录会话」中，可以随时注销）。流程与上文的 `newapi.authorize*` 相同（RFC 8252 回环重定向 + PKCE S256），区别是授权页面地址带 `scope=account`、不带 `key_name`，站点不会新建令牌，`POST /api/app-auth/token` 返回 `{ scope: "account", access_token, access_expires_at, refresh_token, session, user }`。Host 把 `refresh_token` 当作刷新 Cookie 使用，与密码登录一样只保存它，并自动续期。流程属于发起的连接。默认浏览器会跳回 Host 所在电脑的回环地址，只适用于本地 UI；设置其他电脑时见下文「为其他电脑登录」。Host 请求 NewAPI 站点时使用 `User-Agent: Pier/<版本> (<系统>)`。不支持的站点仍然使用 `account.login` / `account.register`。

#### 为其他电脑登录（1.28）

浏览器运行在用户面前的电脑上，只能跳回这台电脑的回环地址。桌面端设置已配对的电脑时，由本机 Host 代收回调，再转交给发起登录的那台电脑：

1. 在本机调用 `loopback.open`，得到 `{ relayId, redirectUri }`（`http://127.0.0.1:<随机端口>/callback`）；
2. 在那台电脑调用 `account.authorizeStart { redirectUri }`。它照常生成 `state` 与 `code_verifier`，但不监听端口，授权页面地址中的 `redirect_uri` 就是这个地址；
3. 在本机浏览器中打开 `authorizeUrl`，并在那台电脑调用 `account.authorizeWait`；同时循环调用本机的 `loopback.next`，把每个回调的 `query` 用 `account.authorizeCallback` 交给那台电脑，再把返回的页面用 `loopback.respond` 显示在浏览器中；
4. 那台电脑校验 `state`（不符时返回 400 页面且不影响流程），用自己保存的 `code_verifier` 换取登录并保存，`account.authorizeWait` 随之返回；完成后调用 `loopback.close`。

`code_verifier` 始终留在发起登录的电脑上，本机代收的授权码单独无法换取凭据。旧版本 Host 忽略 `redirectUri`，因此桌面端只对协议 1.28 及以上的电脑这样做。

| 方法 | 参数 | 结果 |
|---|---|---|
| `loopback.open` 🔒 | `{ claudePort? }` | `{ relayId, redirectUri, expiresAt }`；在 `127.0.0.1` 的随机端口（远程 Claude Code 授权时用 CLI 指定的 `claudePort`，1.96）监听 `/callback`（11 分钟后、调用 `loopback.close` 或连接断开时关闭）。其他路径返回 404 |
| `loopback.next` 🔒 | `{ relayId }` | `{ requestId, query }`；等待下一个回调。浏览器一直等到 `loopback.respond`，最多 1 分钟后显示「请回到 Pier 查看登录结果」。中继关闭后 `NOT_FOUND` |
| `loopback.respond` 🔒 | `{ relayId, requestId, status, title, detail }` | `{ responded }`；在浏览器中显示页面；浏览器已断开或已经回复过时为 `false` |
| `loopback.close` 🔒 | `{ relayId }` | `{ closed }` |

桌面端把每个分组的令牌保存为自定义服务商 `yunlian-<分组>`（名称为「云链API · 分组」，Base URL 为 `<站点>/v1`）；「Agent 配置 → pi → 模型与服务商」中浏览器授权添加的是 `yunlian`。

### 扩展与扩展包（1.8）

管理 pi 的扩展包（`packages`：npm、git 或本地目录，可包含扩展、技能、提示词模板与主题）和资源目录中的独立资源，效果与 `pi install` / `pi remove` / `pi update --extensions` / `pi config` 相同：Host 直接使用 pi 的包管理器，读写 pi 的 settings 文件。全局（`scope: "user"`）对应 `<agentDir>/settings.json`，对所有工作区生效；项目（`scope: "project"`）对应 `<工作区>/.pi/settings.json`，需要带 `workspaceId`（Pier 中添加的工作区视为已信任）。扩展会在 Host 进程中以用户权限执行代码；1.9 及以前所有方法仅限本地连接，1.10 起对已配对设备开放（配对即完全信任）。

不带 `workspaceId` 时只看全局设置；带上时同时包含该工作区的项目设置（与在该目录运行 pi 时看到的相同，项目中的同名包覆盖全局的）。

修改设置后，Host 对受影响的活跃会话（全局改动为所有会话，项目改动为该工作区的会话）执行 `session.reload` 的效果：空闲会话立即重新加载，运行中或有待回答对话框的会话保持不变，需要之后自行 `/reload`。结果中的 `reload = ExtensionReloadSummary = { reloaded, pending, failed }` 给出三类会话的数量，随后向所有连接广播 `extension.changed`。修改操作在 Host 内按顺序执行。

| 方法 | 参数 | 结果 |
|---|---|---|
| `extension.list` | `{ workspaceId? }` | `ExtensionListResult = { agentDir, workspaceId?, packages, resources }`。`packages: ExtensionPackageInfo[] = { source, scope, kind: "npm"\|"git"\|"local", filtered, installedPath?, name?, version?, description? }`：`source` 与 settings 中写的一致（本地路径相对 settings 文件所在目录），`installedPath` 缺失表示没有安装或路径不存在，`name` / `version` / `description` 来自包的 `package.json`。`resources: ExtensionResourceInfo[] = { type: "extensions"\|"skills"\|"prompts"\|"themes", path, name, enabled, scope, origin: "package"\|"top-level", source, deletable }`：已停用的资源也会列出；包内资源的 `source` 为包的 `source`，独立资源为 `auto`（`extensions/`、`skills/` 等资源目录，含 `~/.agents/skills`）或 `local`（settings 中列出的路径）。列出时不会安装缺失的包 |
| `extension.install` | `{ source, scope?("user"), workspaceId? }` | `{ package?, reload }`；安装并写入 settings（`pi install [-l]`）。`source` 为 `npm:<包名>[@版本]`、`git:<主机>/<路径>[@ref]`、Git 仓库 URL，或本地扩展文件 / 扩展包目录的**绝对**路径（支持 `~`；相对路径或不存在时 `BAD_REQUEST`）。npm / git 来源需要 Host 能执行 `npm` / `git`（npm 可用 settings 的 `npmCommand` 指定），找不到命令时 `BAD_REQUEST`。进度以 `extension.progress` 给出，可能耗时较长，客户端应放宽超时。已存在的来源会重新安装 |
| `extension.remove` | `{ source, scope, workspaceId? }` | `{ removed, reload }`；从 settings 移除并卸载 pi 安装的 npm / git 副本（`pi remove`），本地路径只从 settings 移除。`source` 使用 `extension.list` 返回的值；没有匹配的包时 `removed: false` |
| `extension.update` | `{ source?, workspaceId? }` | `{ reload }`；更新一个包，省略 `source` 时更新全部（`pi update --extensions`）。固定版本的 npm 包与固定 ref 的 git 包只会校准到配置的版本。没有匹配的包时 `NOT_FOUND` |
| `extension.checkUpdates` | `{ workspaceId? }` | `{ updates: { source, name, kind: "npm"\|"git", scope }[] }`；列出有新版本的未固定包（需要网络） |
| `extension.setEnabled` | `{ type, path, enabled, workspaceId? }` | `{ resource, reload }`；在资源所属范围的 settings 中启用 / 停用一个已列出的资源（与 `pi config` 相同）：独立资源在 `extensions` / `skills` / `prompts` / `themes` 数组中写入 `+路径` / `-路径`，包内资源写入该包条目的筛选。`path` 与 `type` 必须与 `extension.list` 的某一项一致，否则 `NOT_FOUND` |
| `extension.delete` | `{ type?, path, workspaceId? }` | `{ deleted: true, reload }`；删除一个独立资源（`deletable: true`）。`type`（1.30）为 `extensions`、`skills`、`prompts` 或 `themes`，省略时默认为 `extensions`，兼容旧客户端。自动发现的文件移到 Pier 回收站（`~/.pier/trash/extensions`）；带 `index.ts` 的扩展目录、带 `SKILL.md` 的技能目录整体移入，保留脚本和资源。支持 `~/.agents/skills`、项目及祖先目录的 `.agents/skills`。settings 中明确列出的资源文件或单个技能/扩展目录只从 settings 移除（文件保留）。包内资源、通过集合目录条目加载的资源、需穿过父级符号链接才能删除的资源返回 `BAD_REQUEST`（改为移除包或停用）；单个技能目录本身是符号链接时只移动链接，保留目标。删除全局共享技能会影响其他读取同一目录的工具 |
| `extension.search` | `{ query?, type?: "extension"\|"skill"\|"theme"\|"prompt", sort?: "downloads"\|"recent"\|"name"("downloads"), page?(1) }` | `ExtensionCatalogResult = { origin: "pi.dev"\|"npm", packages, total, page, pageSize, hasMore, notice? }`（1.20）；在 Host 所在电脑上搜索 pi 官方扩展仓库 [pi.dev/packages](https://pi.dev/packages)（发布到 npm、带 `pi-package` 关键词的包），每页 50 个。`packages: ExtensionCatalogPackage[] = { name, source, description?, version?, author?, types, monthlyDownloads?, publishedAt?, npmUrl, repositoryUrl?, galleryUrl? }`，`source`（`npm:<包名>`）可直接传给 `extension.install`；`types` 为空表示仓库没有标注类型。仓库无法访问时改用 npm registry 搜索（`keywords:pi-package`），此时 `origin: "npm"`、`notice` 说明原因，`type` 与 `sort` 不生效。结果在 Host 中缓存 5 分钟；只读，不写审计日志。两者都无法访问时返回 `INTERNAL` |

settings 文件无法解析时，修改类方法返回 `CONFLICT`，避免覆盖用户的文件。

### pi 设置（1.15）

直接读写 pi 的 settings 文件，供「设置 → Agent 配置 → pi」可视化编辑（终端里的 pi 读取同一份文件）。与 `extension.*` 相同，`scope: "user"` 为 `<agentDir>/settings.json`，`scope: "project"` 为 `<工作区>/.pi/settings.json`，需要带 `workspaceId`。Host 不校验各设置项的含义，只保证文件是 JSON 对象；写入时与 pi 使用同一把文件锁（`proper-lockfile`），不会与正在保存设置的 pi 进程交错。对已配对设备开放，远程调用写入审计日志（只记录修改的键名和字节数，不记录值）。

文件有实际变化时，Host 对受影响的空闲会话执行 `session.reload`（全局改动为所有会话，项目改动为该工作区的会话；运行中的会话计入 `pending`），然后广播 `settings.changed`、`extension.changed`（settings 中也有扩展包与资源），全局改动再广播 `provider.changed`（默认模型也在其中）。个别设置（如 `defaultTools`、`transport`）只在创建会话时读取，重新加载不会改变已打开会话的这些值。

| 方法 | 参数 | 结果 |
|---|---|---|
| `settings.get` | `{ workspaceId? }` | `PiSettingsResult = { agentDir, user, project? }`，`user` / `project` 为 `PiSettingsFile = { scope, path, exists, text, settings?, error?, modifiedAt? }`（`project` 另带 `workspaceId`）。按文件原样返回，不合并全局与项目设置，也不补默认值。文件不存在时 `exists: false, text: "", settings: {}`；内容不是 JSON 对象时省略 `settings` 并给出 `error`，`text` 仍为原文 |
| `settings.update` | `{ scope, workspaceId?, changes: { path: string[], value? }[], reload?(true) }` | `PiSettingsChangeResult = { file, changed, reload }`；在文件当前内容上逐项修改：`path` 为键路径（如 `["compaction", "enabled"]`，1–8 段，禁止 `__proto__` / `prototype` / `constructor`），带 `value` 时设置（沿途创建对象），省略时删除该键并移除因此变空的父对象。其他键（包括 Pier 不认识的）保持不变，按 pi 的格式（两个空格缩进）写回，保留原有的结尾换行。路径经过的值不是对象时 `BAD_REQUEST`；文件无法解析时 `CONFLICT`（改用 `settings.write` 修复）。内容没有变化时不写文件，`changed: false`。`reload: false` 跳过重新加载会话（只影响终端 pi 的设置），仍会广播事件 |
| `settings.write` | `{ scope, workspaceId?, text, expectedModifiedAt? }` | `PiSettingsChangeResult`；用 `text`（最多 1 MiB，必须是 JSON 对象）整体替换文件，原样写入。带 `expectedModifiedAt`（读取时的 `modifiedAt`）时，文件在此之后被修改（或已被删除）则 `CONFLICT`，不写入。`text` 不是 JSON 对象时 `BAD_REQUEST` |
| `host.packageManagers` | – | `PackageManagerDetection = { managers: PackageManagerInfo[] }`，`PackageManagerInfo = { name: "npm"\|"pnpm"\|"bun", path, onPath, default?, version?, error? }`：Host 所在电脑上的 npm / pnpm / bun，供设置 pi 的 `npmCommand`（1.17）。先按 Host `PATH` 的顺序，再查找常见安装目录（`~/.bun/bin`、pnpm 与 Volta 的目录、Homebrew、`/usr/local/bin` 等，Windows 为 `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm` 等）；`onPath: false` 表示只在常见安装目录中找到，需要使用完整路径。`path` 经过所在目录的真实路径（不跟随文件本身的符号链接），同一个文件只列出一次；`default: true` 表示直接执行该名称时运行的就是这一个（`PATH` 中的第一个）。`version` 为在用户主目录中以 Host 的环境执行 `--version` 的输出（去掉开头的 `v`），失败或 5 秒内没有结束时省略并给出 `error`（例如 npm 找不到 `node`）。不修改任何设置 |

macOS / Linux 上不在终端中启动的 Host（标准输入不是终端：由桌面端启动的 sidecar、systemd 服务里的 `pier run`）启动过程中会以交互式登录 Shell（`$SHELL -i -l -c`，环境变量 `PIER_RESOLVING_ENVIRONMENT=1`，最多 5 秒）读取一次 `PATH`，放在继承的 `PATH` 之前，使 pi（扩展安装、bash 工具等）能找到终端中可用的 node / npm / pnpm / bun / git（nvm、fnm、mise、Volta、Homebrew 等）。systemd 服务继承的是运行 `pier install` 时的 `PATH`（经 SSH 安装时是非交互 Shell 的 `PATH`，不含 nvm、fnm 等），所以同样需要这一步。fnm 为每个 Shell 建立的临时链接（`fnm_multishells/<pid>_<时间>`）会换成它指向的 Node.js 目录，以免链接被清理后找不到。AppImage 注入的 `$APPDIR` 条目不会传给这个 Shell。在终端中启动的 Host，以及 `pier` CLI 为当前终端启动的临时 Host（它传入 `--no-login-shell-path`），沿用终端的 `PATH`；`--no-login-shell-path` 关闭这一行为；Windows 不需要。

### Claude Code、Codex 与 OpenCode 配置（1.23）

直接读写 Claude Code、Codex 与 OpenCode（1.62）自己的配置文件，供「设置 → Agent 配置 → Claude Code / Codex / OpenCode」可视化编辑（终端中的 `claude` / `codex` / `opencode` 读取同一份文件）。`runtime` 为 `claude-code`、`codex` 或 `opencode`，`scope`：

| `runtime` | `user` | `project` | `local` |
|---|---|---|---|
| `claude-code`（JSON） | `<CLAUDE_CONFIG_DIR 或 ~/.claude>/settings.json` | `<工作区>/.claude/settings.json` | `<工作区>/.claude/settings.local.json` |
| `codex`（TOML） | `<CODEX_HOME 或 ~/.codex>/config.toml` | `<工作区>/.codex/config.toml` | –（`BAD_REQUEST`） |
| `opencode`（JSONC，1.62） | `<XDG_CONFIG_HOME 或 ~/.config>/opencode/opencode.json` | `<工作区>/opencode.json` | –（`BAD_REQUEST`） |

`project` / `local` 需要 `workspaceId`。OpenCode 依次合并全局目录的 `config.json`、`opencode.json`、`opencode.jsonc` 以及工作区的 `opencode.json`、`opencode.jsonc`（后者优先），因此 Host 编辑其中已存在且优先级最高的文件，都不存在时使用 `opencode.json`。Host 不校验各设置项的含义，只保证 Claude Code 的文件是 JSON 对象、Codex 的文件是有效的 TOML、OpenCode 的文件是 JSONC 对象（允许注释与末尾逗号）。这些 CLI 不使用文件锁，写入为直接替换。对已配对设备开放，远程调用写入审计日志（只记录修改的键名和字节数，不记录值——其中可能有 API Key）。

文件有实际变化时，Host 让该运行时丢弃从配置读取的缓存（模型列表；Codex 没有打开的会话时还会停止共用的 `codex app-server`，下次使用时按新配置启动；OpenCode 在没有进行中的回合时立即、否则在最后一个回合结束后停止共用的 `opencode serve`，下次使用时按新配置启动），并广播 `agentConfig.changed`。已经打开的会话保持原来的配置，新建或重新打开后生效。Pier 按工作区审批策略设置的项（Claude Code 的 `permissions.defaultMode`、Codex 的 `approval_policy` / `sandbox_mode` / `sandbox_workspace_write`）只影响终端中的 CLI。

| 方法 | 参数 | 结果 |
|---|---|---|
| `agentConfig.get` | `{ runtime, workspaceId? }` | `AgentConfigResult = { runtime, format: "json"\|"jsonc"\|"toml", configDir, scopes, files, workspaceId?, available }`（`jsonc` 为 OpenCode，1.62）。`scopes` 是该运行时的全部范围（优先级从低到高），`files` 为 `user` 文件，带 `workspaceId` 时还有该工作区的文件，顺序同 `scopes`；每项 `AgentConfigFile = { scope, path, exists, text, settings?, error?, modifiedAt? }`，语义同 `PiSettingsFile`。TOML 的 `settings` 转换为 JSON：日期时间为 ISO 字符串，超出安全范围的整数为字符串。`available` 表示这台电脑上装了该 CLI（没装也可以编辑文件） |
| `agentConfig.update` | `{ runtime, scope, workspaceId?, changes: { path: string[], value?, apiKeyRef? }[] }` | `AgentConfigChangeResult = { file, changed }`；与 `settings.update` 相同地逐项设置或删除键，其他内容保持不变。JSON 以两个空格缩进写回；JSONC（1.62）在原文上修改，保留注释、顺序、缩进与末尾逗号，新建的文件带上 `"$schema": "https://opencode.ai/config.json"`；TOML 在原文上修改，保留注释、顺序与格式，在已有表中新增的子表（如另一个 `[model_providers.x]`）写成紧跟在同级表后的节，内联表保持内联；写入前重新解析校验，结果与预期不符时 `INTERNAL` 且不写入。TOML 不能存 `null`（`BAD_REQUEST`）。文件无法解析时 `CONFLICT`（改用 `agentConfig.write` 修复）。某项带 `apiKeyRef`（`account.useToken` / `newapi.useToken` 返回的密钥引用，只对取得它的连接有效）时写入该引用背后的令牌密钥，客户端不需要知道密钥（文件内容随结果返回，之后读取文件时也能看到它）；引用不存在或已过期时 `NOT_FOUND`，同一项同时带 `value` 与 `apiKeyRef` 时 `BAD_REQUEST`（1.25） |
| `agentConfig.write` | `{ runtime, scope, workspaceId?, text, expectedModifiedAt? }` | `AgentConfigChangeResult`；用 `text`（最多 1 MiB）整体替换文件，原样写入。Claude Code 的必须是 JSON 对象，Codex 的必须是有效的 TOML（可以为空），OpenCode 的必须是 JSONC 对象，否则 `BAD_REQUEST`；`expectedModifiedAt` 同 `settings.write` |

### UI

| 方法 | 参数 | 结果 |
|---|---|---|
| `ui.respond` | `{ sessionId, requestId, response: UiResponse }` | `{ accepted }`；请求已被其他客户端回答 / 超时 / 取消时为 `false` |

### 其他电脑（1.9）

每台电脑的 Host 都可以作为“设备”与其他电脑配对（使用它自己的静态密钥，见 [`docs/security.md`](security.md) §4.4）。桌面界面通过本地 Gateway 的 `ws://127.0.0.1:<port>/peer/<peerId>` 连接已配对的电脑：第一帧必须是带本地 token 的 `host.hello`（与普通本地连接一样校验 Origin 与 token），Host 校验后**去掉 token**，经 Noise IK 加密通道把 hello 与之后的帧原样转发给那台电脑，并把它的帧原样转回。对那台电脑来说这是一条普通的远程连接：`host.hello` 结果带 `device`，不能调用 🔒 方法，也收不到仅限本地的事件（1.84 起，这条连接自己生成的配对码的 `pairing.*` 事件除外）。连不上时以 4502 关闭，那台电脑吊销了本机时以 4403 关闭（reason `UNKNOWN_DEVICE`）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `peer.list` | – | `{ peers: PeerInfo[] }`：`{ id（那台电脑的 hostId）, name, fingerprint, addresses, relays?, deviceId, pairedAt, lastConnectedAt?, platform?, version?, connected }`；`connected` 表示当前有桌面窗口经本机连着它；`relays` 为那台电脑注册的中继（1.26，来自配对链接） |
| `peer.pair` 🔒 | `{ uri }`（那台电脑显示的 `pier://pair?...` 链接） | `{ peer }`；在那台电脑的用户确认后返回。失败时 `data.reason` 为 `INVALID_LINK`（`BAD_REQUEST`）、`SELF`（本机自己的链接）、`UNREACHABLE`、`PAIRING_INVALID`、`PAIRING_REJECTED`、`PAIRING_TIMEOUT`、`BAD_HANDSHAKE` 等（`CONFLICT`）。可能耗时数分钟，客户端请放宽超时 |
| `peer.update` 🔒 | `{ peerId, addresses, relays? }`（`host:port` 列表，0–16 个，IPv6 加方括号；`relays` 为中继地址，0–4 个，省略时不变；两者至少一项非空） | `{ peer }`；修改连接那台电脑使用的地址（例如它的 IP 变了），去重后按顺序尝试，地址都连不上时再经中继；有变化时以 1012 断开经本机到它的连接以便用新地址重连。固定的公钥不变，新地址上若是另一台电脑会握手失败。未配对时 `NOT_FOUND`，地址无效时 `BAD_REQUEST`（1.24；`relays` 1.26） |
| `peer.remove` 🔒 | `{ peerId }` | `{ removed }`；只在本机忘记那台电脑，并断开经本机到它的连接（4404）；那台电脑的设备列表不变 |
| `peer.sshAdd` 🔒 | `{ operationId, host, port?(默认 22), username, auth, hostKeyFingerprint?, relay?, mirrorPrefix? }` | `SshAddResult = { peer, action: "installed" \| "updated" \| "started" \| "existing", version?, warnings }`（1.49）。Host 通过 SSH 登录那台 Linux 电脑（x86_64 / arm64），按需安装（`pier install`）、升级或启动与本机相同版本的 Pier，已在运行的 Pier 保持不变；再在那里运行 `pier cli --ssh-pair` 开启远程访问、生成配对链接并只接受本机的密钥，本机随即按 `peer.pair` 配对（先尝试 `host` 上的 Pier 端口）。`auth` 为 `{ type: "password", password }`（也回答 keyboard-interactive）或 `{ type: "key", privateKeyPath?, privateKey?, passphrase? }`（都省略时依次尝试 SSH agent 与 `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa`）；凭据不保存、不记录。服务器密钥按 `~/.ssh/known_hosts` 与 `~/.pier/ssh_known_hosts` 校验：未知时 `CONFLICT`，`data = { reason: "HOST_KEY_UNKNOWN", fingerprint: "SHA256:…", keyType }`，用户核对后带上 `hostKeyFingerprint` 重试，Host 把它记入 `~/.pier/ssh_known_hosts`；与记录不一致或被吊销时 `HOST_KEY_MISMATCH`（`data.knownHostsFile`）。`relay`（默认 `true`）：那台电脑没有中继时配置本机的中继（含令牌）。`mirrorPrefix` 为下载 GitHub Release 的 HTTPS 加速前缀。执行文件依次取本机的 Linux 单文件（同架构同版本）、本机缓存（`~/.pier/cache/releases`）、那台电脑用 curl / wget 下载、本机下载后经 SSH 上传，均按 `SHA256SUMS.txt` 校验。进度以 `peer.sshProgress` 事件发给调用的连接，该连接断开或调用 `peer.sshCancel` 时停止（包括那台电脑上的下载）。其他失败的 `data.reason`：`CANCELLED`、`SSH_UNREACHABLE`、`SSH_AUTH_FAILED`、`SSH_KEY_INVALID`、`UNSUPPORTED_SYSTEM`、`DOWNLOAD_FAILED`、`INSTALL_FAILED`、`START_FAILED`、`PAIRING_FAILED`，以及 `peer.pair` 的原因。可能耗时数分钟，客户端请放宽超时 |
| `peer.sshCancel` 🔒 | `{ operationId }` | `{ cancelled }`；停止本连接上正在运行的 `peer.sshAdd`（1.49） |

Host 保存已配对的电脑于 `~/.pier/peers.json`（0600），每次经代理连接成功后更新名称、系统、版本、最近连接时间，并把成功的地址排到最前。

### 远程访问、配对与设备（1.1）

| 方法 | 参数 | 结果 |
|---|---|---|
| `remote.status` | – | `RemoteAccessStatus`：`{ enabled, port, running, addresses, hostFingerprint, mdns, pairingActive, pairingExpiresAt?, pairingInitiator?, error?, relay?, p2p? }`；`pairingExpiresAt`（1.84）为有效配对码的过期时间，与 `pairing.start` 返回的 `expiresAt` 相同，显示配对码的客户端据此判断它是否已被新的配对码替换；`pairingInitiator`（1.84）为生成它的已配对设备 `{ deviceId, name }`，由这台电脑自己生成时省略；`relay`（1.26）为 `{ enabled, url?, hasToken, state: "off" \| "connecting" \| "online" \| "error", error?, mode?: "private" \| "open" }`（从不返回令牌本身），`p2p`（1.26）表示经中继的连接是否尝试切换到点对点路径 |
| `remote.configure` 🔒 | `{ enabled?, port?(1024–65535), relay?: { enabled?, url?, token?: string \| null }, p2p? }` | `RemoteAccessStatus`；写入 `config.json` 并立即启动 / 停止 / 换端口（换端口或关闭会断开局域网连接）。`relay`（1.26）：`url` 为 `wss://` / `ws://` / `https://` 地址或裸域名（规范化为 `ws(s)://`），`token` 为私有模式中继的访问令牌（`null` 删除），开启时没有地址为 `BAD_REQUEST`；修改或关闭中继会断开经中继与 P2P 的连接（4410）。局域网访问与中继相互独立 |
| `pairing.start` | – | `{ uri, expiresAt, addresses, relays? }`；`uri` 即二维码内容，为加密的 `pier://pair?v=2&d=…` 链接（格式见 [`docs/security.md`](security.md) §4.1；此前为明文的 `v=1`，仍可识别）。局域网访问未运行且中继不在线时 `CONFLICT`；只有中继在线时 `addresses` 为空。再次调用（不论哪条连接）会让旧配对码失效。1.84 起已配对的设备也可调用：配对码属于调用的连接，出示它的设备的 `pairing.request` / `pairing.resolved` 除发给本地连接外，也发给这条连接；这条连接断开时配对码作废（已在等待确认的请求不受影响，仍可在本机确认，直到超时）。远程调用写入审计日志 |
| `pairing.cancel` | – | `{ cancelled }`；本地连接作废任何配对码；已配对的设备（1.84）只能作废自己这条连接生成的配对码，其他情况为 `false` |
| `pairing.respond` | `{ requestId, accept }` | `{ accepted }`；请求已超时或设备已断开时为 `false`。本地连接可回复任何请求；已配对的设备（1.84）只能回复出示了自己这条连接生成的配对码的请求，其他请求为 `false`。先到的回复生效 |
| `device.list` | – | `{ devices: DeviceInfo[] }`：`{ id, name, platform?, model?, appVersion?, fingerprint, pairedAt, lastSeenAt?, connected, route? }`；`route`（1.26）为在线设备的连接方式：`lan`（直连监听端口）、`relay`（经中继）、`p2p`（经中继建立的点对点路径） |
| `device.rename` 🔒 | `{ deviceId, name }` | `{ device }` |
| `device.revoke` 🔒 | `{ deviceId }` | `{ revoked }`；该设备的连接立即以 4403 断开 |

### 定时任务（1.36）

`task.*` 由工作区所在 Host 执行，对本地和已配对客户端开放。`ScheduledTaskInput` 包含 `name`、`prompt`、`workspaceId`、`runtime`（默认 `pi`）、`schedule`、可选 `model: { provider, modelId }` 和 `thinkingLevel`。计划支持 `{ kind: "once", at: ISO UTC }`、`{ kind: "interval", minutes }`、`{ kind: "daily", time: "HH:mm", timeZone }`、`{ kind: "weekly", time, timeZone, days: number[] }`；时区为 IANA 名称，星期日为 0。单次时间必须在未来，间隔为 1–525600 分钟。

| 方法 | 参数 | 结果 |
|---|---|---|
| `task.list` | – | `{ tasks: ScheduledTask[] }` |
| `task.create` | `ScheduledTaskInput` | `{ task }` |
| `task.update` | `{ taskId, task: ScheduledTaskInput }` | `{ task }`；运行中拒绝编辑 |
| `task.setStatus` | `{ taskId, status: "active" \| "paused" }` | `{ task }`；恢复时重新计算下一次，暂停不终止当前运行 |
| `task.delete` | `{ taskId }` | `{ deleted }`；运行中拒绝删除；删除记录并保留会话 |
| `task.run` | `{ taskId }` | `{ run: ScheduledTaskRun }`；立即执行，不改变计划；同一任务运行中返回 `CONFLICT` |
| `task.stop` | `{ taskId }` | `{ stopped }`；仅停止本次运行，保留后续计划 |
| `task.runs` | `{ taskId? }?` | `{ runs: ScheduledTaskRun[] }`，最新在前 |
| `task.readRun` | `{ runId }` | `{ run }`；标记已读 |

`ScheduledTask` 在输入字段之外包含 `id`、`status: "active" | "paused" | "completed"`、`nextRunAt: string | null`、`createdAt`、`updatedAt`。`ScheduledTaskRun` 包含 `id`、`taskId`、`taskName`、`workspaceId`、`runtime`、`trigger: "schedule" | "manual"`、`status: "running" | "waiting" | "succeeded" | "failed" | "interrupted"`、`startedAt`、`read`，以及可选的 `finishedAt`、`sessionId`、`summary`（最多 4000 字符）、`error`。`sessionId` 可通过 `session.open` 打开完整会话。

Host 每秒检查计划。恢复后只补执行一个错过的周期；任务正在执行时跳过重复周期，最多同时运行 4 个任务。每次在原工作区目录创建独立会话，沿用工作区审批策略；UI 请求显示为 `waiting`，由正常 `ui.respond` 回答。未结束的运行在重启后标记为 `interrupted`，不会重放。移除工作区会暂停相关任务。最多 100 个任务，每个任务保留最近 50 次运行，持久化到权限 0600 的 `scheduled-tasks.json`。

任务、运行记录或已读状态变化时，Host 向所有客户端发送 `{ type: "task.changed" }`，客户端重新读取任务与记录；旧版 Host 不支持这些方法，客户端需检查协议 1.36。

### 用量统计（1.68）

| 方法 | 参数 | 结果 |
|---|---|---|
| `usage.stats` | `{ since?: "YYYY-MM-DD", timeZone? }` | `UsageStats`：这台电脑上所有工作区已保存会话的 token 用量，按会话、日期和模型汇总。对已配对设备开放 |

`UsageStats = { timeZone, generatedAt, sessions: UsageSession[], errors?: UsageStatsError[] }`；`UsageSession = { sessionId, workspaceId, runtime, title?, archived?, modifiedAt, usage: UsageEntry[] }`，`title` 为会话名称，没有时取第一条提示词的开头；`UsageEntry = { day, model, provider?, input, output, cacheRead, cacheWrite, cost?, estimatedCost?, requests }`，按 `day` 和 `model` 升序。token 的口径与 pi 相同：`input` 不含从缓存读取（`cacheRead`）和写入缓存（`cacheWrite`）的提示词，一次请求的 token 为四者之和；Codex 的 `input_tokens` 包含缓存命中的部分，Host 会先减去。`requests` 为模型请求（回复）数。`cost` 为美元，只有这一项计入的每次请求都记录了费用时才返回；Agent 对没有价格的模型记为 0 的，视为未记录。

没有 `cost` 时，`estimatedCost`（1.70）为按模型官方价格估算的费用（美元）：已记录费用的请求照计，未记录的请求按模型厂商自己的价格（Anthropic 的 Claude、OpenAI 的 GPT 等，不用 OpenRouter 等网关的价格）逐次计算。价格来自 Pier 仓库发布的价格文件 `packages/host/data/model-prices.json`：定时任务每天从 npm 上最新的 pi 模型目录（`@earendil-works/pi-ai`）提取厂商自己的条目，合并 `model-prices.overrides.json` 中的补充与修正；目录中下架的模型保留原价格。Host 读取用量统计时，若距上次同步已满一天（失败后隔一小时），在后台经 GitHub 或 `pier update` 所用的加速镜像获取这个文件，校验后保存为 `~/.pier/model-prices.json`；在此之前，以及同步不到时，使用随 Pier 打包的同一文件，两份中更新时间较晚的优先。两份都没有的模型再查这台电脑上安装的 pi 的目录。环境变量 `PIER_MODEL_PRICES_URL` 可以改为其他地址，设为 `off` 不再联网获取。模型按 id 匹配，规则与给自定义模型补全能力时相同（忽略厂商前缀、日期后缀和 `-thinking` 等后缀）。计价方式与 pi 的 `calculateCost` 相同：一次请求的提示词 token 决定价格档位，保留 1 小时的缓存写入按输入价格的 2 倍计。只记录合计的请求（Hermes）按平均每次请求的提示词选档位；fast 模式的请求目录中没有价格，不估算。这一项有请求无法估算（模型在价格文件和 pi 的目录中都没有，或使用 fast 模式）时不返回。通过中转或订阅使用时，实际扣费可能与估算不同。

`day` 按 `timeZone`（IANA 名称，省略时为 Host 所在电脑的时区；无法识别时 `BAD_REQUEST`）计算；`since` 省略更早的日期，这段时间里没有请求的会话不返回。只统计 Pier 工作区里列出的会话（与 `session.list` 相同，包括已归档的），已删除的会话和不在工作区里的会话不计入。Host 不打开会话，直接读取各 Agent 自己的记录：

- **pi**：会话文件中带用量的回复、`usage` 条目（例如缓存预热）以及压缩和分支摘要的用量；所有分支都计入。`pi-subagents` 的子会话文件（会话文件同名目录下的 `*.jsonl`）一并计入。
- **Claude Code**：会话记录中回复的 `message.usage`（同一条回复拆成的多行按 `message.id` 只算一次；`<synthetic>` 提示不算），以及 `<会话>/subagents/agent-*.jsonl` 中 Subagent 的记录。
- **Codex**：rollout 文件中每次响应的 `token_usage_record`；较旧的 rollout 只有 `token_count` 事件，取其 `last_token_usage`，累计总量不变的重复事件（恢复线程时回放）跳过。线程派出的 sub-agent 的 rollout（按线程 ID 在同一个 `sessions` 目录中查找）一并计入，开头复制的父线程历史不算。
- **OpenCode**：经 `opencode serve` 读取会话及其子会话（Subagent）的消息，取 `tokens` 与 `cost`；OpenCode 单独记录的推理 token 计入 `output`。
- **Hermes**：ACP 不返回已保存会话的用量，Host 以只读方式打开 Hermes 的 `state.db`（`HERMES_HOME`，默认 `~/.hermes`，Windows 为 `%LOCALAPPDATA%\hermes`，以及其下各 profile），读取会话及其委派的子会话的合计（有 `session_model_usage` 时按模型）。Hermes 不记录每次请求的时间，整个会话的用量计在它最后活动的那天。

分叉会把分叉点之前的回复复制到新会话：pi 的 `responseId`、Claude Code 的 `message.id`、Codex 的 `response_id`（OpenCode 按时间与用量）相同的请求在同一个 Agent 中只计一次，计入较早创建的会话。读取结果按文件大小和修改时间缓存（OpenCode 按会话的更新时间），没有变化的会话再次统计时不必重新读取；相同参数的并发请求共用一次统计。某个工作区或会话读取失败时其余结果照常返回，失败项列在 `errors` 中（`{ workspaceId?, runtime?, sessionId?, message }`）。

客户端要汇总多台电脑时，分别向每台电脑请求后自行合并（`@pier/chat-state` 的 `summarizeUsage`）；旧版 Host 没有这个方法，客户端需检查协议 1.68。

## 4. 事件

### 4.1 pi 会话事件（透传）

与 pi 的 JSON/RPC 模式相同的线上形态：`agent_start`、`agent_end`、`agent_settled`、`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start|update|end`、`queue_update`、`compaction_start|end`、`auto_retry_start|end`、`session_info_changed`、`thinking_level_changed`、`summarization_retry_*`、`bash_execution_update`、`entry_appended`。

两处精简：

- `message_update` 去掉累积的 `partial` 消息，只保留 `{ type, usage, assistantMessageEvent }`；`toolcall_start` 额外带 `id` 与 `toolName`。客户端用 `message_start` + 增量重建流式消息，`message_end` 为权威结果。
- `entry_appended` 对消息条目只保留元数据 `{ type: "message", id, parentId, timestamp, role }`（完整内容已在 `message_end` 中）。

另外，Host 发给客户端的消息（事件与快照中）不含服务商用于回传上下文的签名字段：内容块的 `thinkingSignature`（加密的推理内容，包括 `redacted: true` 的思考块）、`textSignature` 与工具调用的 `thoughtSignature`（1.63）。它们在长会话中占很大比例且无法压缩，客户端既不显示也不回传；会话文件和 Agent 照常保留它们。`knownMessages` 的指纹因此也按不含这些字段的消息计算，旧版 Host 的缓存会在第一次订阅时因指纹不一致而收到一次完整快照。

`agent_settled` 表示 pi 不会再自动继续，适合作为"任务完成"通知的触发点。

pi 自动重试（`auto_retry_start`）时会把失败的那次回复（`stopReason: "error"` 的 assistant 消息）移出会话上下文，之后的快照也不再包含它；客户端收到 `auto_retry_start` 时，若转录最后一条正是本轮失败的回复（其后没有新的 `agent_start`），应同样删除它，由重试的回复取而代之。

Claude Code 与 Codex 会话（1.22）发出同样形态的事件与 `AgentMessage`（`user` / `assistant` / `toolResult`，以及压缩后的 `compactionSummary`），只使用其中的一个子集：`agent_start`、`agent_end`、`agent_settled`、`message_start|update|end`、`tool_execution_start|update|end`、`queue_update`、`compaction_start|end`、`auto_retry_start|end`、`session_info_changed`、`thinking_level_changed`；没有 `turn_*`、`entry_appended` 与 `bash_execution_update`。assistant 消息的 `provider` 为运行时 ID。

这两种运行时的回复因连接中断而断开、运行时重新请求时，Host 会删去流式消息中断开前未完成的内容（Claude Code 为整条断开的消息），并对同一条流式消息再发一次 `message_start`，携带删减后的完整内容；客户端收到流式过程中的 `message_start` 时应整体替换当前流式消息，而不是追加。

Codex 已完成的 assistant 消息可带 `textOutput = { tokens, durationMs }`。其中 `tokens` 是该请求扣除推理后的输出 token 数，`durationMs` 是 Host 收到首末正文增量之间的毫秒数。没有推理明细、正文增量不完整或消息包含工具调用时省略。该字段仅用于测速，`usage.output` 仍包含推理。旧版 Host 发送的 `streamDurationMs` 无法单独衡量 Codex 正文速度，客户端可以改用 `contextInfo.turnOutput` 显示本轮均速。

### 4.2 Pier 会话事件

| 事件 | 字段 | 说明 |
|---|---|---|
| `session.snapshot` | `snapshot` | 仅在订阅 / 恢复时单独发给该连接，**不带 seq**，不写入日志 |
| `session.preview`（1.88） | `messages` | 打开会话时可选的只读文字预览，仅发给请求预览的连接，不带 `seq`，不写入日志 |
| `session.status` | `state: idle\|streaming\|compacting\|retrying` | 状态变化时发送 |
| `session.model` | `model?, contextInfo?, thinkingLevel` | 切换模型、Codex 在后台取得模型信息、运行时报告新的上下文窗口、上下文大小或用量时发送 |
| `session.fast` | `enabled: boolean, speed?: CodexSpeed` | 1.77 起区分三个档位，Fast 与 Ultrafast 的 `enabled` 均为 true。Codex Fast 状态变化时发送（1.43），包括原生 `thread/settings/updated` 通知 |
| `session.suggestion` | `text?: string` | 预测的下一条用户消息（1.76，`suggestions.set` 开启时）：一轮回复正常结束后发送，没有 `text` 表示清除（新一轮开始、会话回退或关闭了设置）。客户端在输入框为空时显示，由用户决定是否采用；Host 不会自动发送。Claude Code 由 CLI 自己预测（Agent SDK 的 `promptSuggestions`，第一轮、plan 模式和额度将满时不预测）；Codex 在当前线程的临时分叉上预测（`thread/fork` 的 `experimentalPredictionMode`，需要 Codex 0.165 或更新版本，只读沙箱、不审批，以便复用缓存）；pi 用会话的模型和完整上下文追加一条预测请求（不执行工具）；OpenCode 在工作区以外新建一个临时会话，用 `small_model`（未配置时用会话的模型）根据最近几轮对话预测，关闭全部工具，结束后删除；Hermes 不预测 |
| `session.progress` | `progress: SessionProgressState, entry?: ProgressEntry` | 会话的进展有变化（1.78，`progress.set` 开启时）：开始写一条（`writing: true`）、写好了一条（带 `entry`，`count` 加一）或没写成（`error`）。`SessionProgressState = { count, writing?, error? }`，`count` 为已有的进展条数，`error` 为上一次没写成的原因，下一次开始写时清除；完整列表用 `progress.list` 读取。Agent 每次模型回复算一步（assistant 消息的 `message_end`），每走 `everySteps` 步写一条；一次运行结束（`agent_settled`）时，若距上一条已有至少 3 步（`everySteps` 更小时按它），也补写一条；没写成时再走 `everySteps` 步才重试。进展由 Host 在会话之外请求模型写成，不加入会话、不执行工具：请求只含 Pier 从会话记录中摘取的上一条进展之后的内容（用户消息、Agent 回复、工具调用及截短的结果，约 1.6 万字符内，保留最新的部分）、上一条进展和对话最初的请求。Claude Code 由一个单独的 `claude` 进程用 `haiku`（配置了 `ANTHROPIC_DEFAULT_HAIKU_MODEL` 时为它指定的模型）回答，不保存记录（`persistSession: false`）、不读取用户的设置文件（不加载 hooks、CLAUDE.md、插件与 MCP，只沿用 `~/.claude/settings.json` 的 `env` 与 `apiKeyHelper`）、不带工具；它失败而会话的模型能用时，这个会话之后改用会话的模型。Codex 在工作区以外开一个临时线程（`thread/start` 的 `ephemeral: true`，不保存、不出现在会话列表里），用会话的模型和较低的思考程度，只读、不审批，进展说明作为 `developerInstructions`，一遇到工具调用就停止，结束后取消订阅。pi 用会话的模型发一次请求（不带会话上下文与工具）。OpenCode 在工作区以外的临时会话里关闭全部工具，用 `small_model`（未配置时用会话的模型），结束后删除。Hermes 不写进展 |
| `subagent.update` | `subagent: SubagentInfo` | subagent 出现或变化时发送完整状态（1.54），见「Subagent」；状态变化立即发送，进度最多每 250ms 一次 |
| `session.replaced` | `previousSessionId, session` | 扩展命令（如 `/new`）替换了底层 pi 会话；帧的 `sessionId` 为旧 ID，随后会收到新会话的 `session.snapshot` |
| `session.closed` | `reason: idle\|closed\|deleted\|host_shutdown` | 会话离开活跃池；`deleted` 表示会话已被 `session.delete` 删除（1.6） |
| `ui.request` | `request: UiRequest` | 对话框或审批请求，见 §6 |
| `ui.resolved` | `requestId, resolution: answered\|timeout\|cancelled, response?, by?` | `by` 为回答者的 `connectionId` |
| `ui.notify` | `message, level` | 扩展通知 |
| `ui.status` / `ui.widget` / `ui.title` / `ui.editorText` | 见类型定义 | 扩展的 fire-and-forget UI 调用；当前状态也包含在快照中 |
| `extension.error` | `extensionPath, event, error` | 扩展处理器出错 |

### 4.3 Host 事件（无 sessionId / seq）

发给所有已认证连接：

| 事件 | 字段 | 说明 |
|---|---|---|
| `host.notice` | `level, message, sessionId?` | |
| `workspace.changed` | – | 工作区列表或策略变化 |
| `session.listChanged` | `workspaceId` | 会话列表变化（新建、分叉、关闭、重命名…） |
| `session.activity` | `workspaceId, sessionId, state, pendingUi` | 活跃会话的运行状态或待回答请求数变化（1.1）。列表页据此显示“运行中 / 待批准”，无需订阅每个会话 |
| `provider.changed` | – | 服务商、凭据、`models.json` 或默认模型变化（1.2）；重新调用 `provider.list` / `model.list` |
| `extension.changed` | `workspaceId?` | 扩展或扩展包设置变化（1.8）；只改了某个工作区的项目设置时带 `workspaceId`。重新调用 `extension.list`，会话的斜杠命令也可能变化 |
| `update.status` | `status: AppUpdateStatus` | 桌面端更新器的状态或下载进度变化（1.13），见「应用更新」 |
| `settings.changed` | `scope, workspaceId?` | 通过 `settings.update` / `settings.write` 修改了 pi 的 settings 文件（1.15）；`scope: "project"` 时带 `workspaceId`。重新调用 `settings.get`。在 Pier 之外修改文件（终端 pi、手动编辑）不会触发 |
| `agentConfig.changed` | `runtime, scope, workspaceId?` | 通过 `agentConfig.update` / `agentConfig.write` 修改了 Claude Code、Codex 或 OpenCode（1.62）的配置文件（1.23）；工作区文件带 `workspaceId`。重新调用 `agentConfig.get`。在 Pier 之外修改文件不会触发 |

终端事件（1.18），只发给打开该终端的连接，见「终端」：

| 事件 | 字段 | 说明 |
|---|---|---|
| `terminal.output` | `terminalId, data` | 终端输出，`data` 为原始字节的 base64 |
| `terminal.exit` | `terminalId, code, error?` | 终端结束；`error` 表示终端丢失（桌面端退出等） |

会话清理进度（1.52），只发给带 `operationId` 调用 `session.cleanup` 的连接：

| 事件 | 字段 | 说明 |
|---|---|---|
| `session.cleanupProgress` | `operationId, workspaceId, action: archive\|delete, done, total` | 已处理 `done` 个、共 `total` 个会话（含失败而跳过的）；`done === total` 时即将返回结果 |

仅发给本地（桌面）连接（`LOCAL_ONLY_EVENTS`；1.84 起 `pairing.*` 也发给生成该配对码的远程连接）：

| 事件 | 字段 | 说明 |
|---|---|---|
| `remote.changed` | `status: RemoteAccessStatus` | 远程访问启停、端口变化、配对码生效 / 失效、中继状态变化 |
| `device.changed` | – | 设备登记、吊销、改名，或连接状态 / 连接方式变化；重新调用 `device.list` |
| `pairing.request` | `request: { id, device, fingerprint, address?, createdAt, expiresAt, initiator? }` | 设备出示了正确的配对码，等待用户用 `pairing.respond` 确认；`initiator`（1.84）为生成该配对码的已配对设备 `{ deviceId, name }`，由这台电脑自己生成时省略 |
| `pairing.resolved` | `requestId, resolution: accepted\|rejected\|expired\|cancelled, deviceId?` | 配对请求结束（`cancelled`：设备在等待中断开） |
| `peer.changed` | – | 已配对的其他电脑增删、改名，或经本机的连接建立 / 断开（1.9）；重新调用 `peer.list` |
| `peer.sshProgress` | `operationId, step: connect\|detect\|download\|upload\|install\|start\|pair, message, transferred?, total?` | `peer.sshAdd` 的进度（1.49），只发给调用它的连接；`transferred` / `total` 为下载、上传的字节数 |

发给所有连接（1.9 及以前仅发给本地连接）：

| 事件 | 字段 | 说明 |
|---|---|---|
| `extension.progress` | `action: install\|remove\|update\|clone\|pull, phase: start\|progress\|complete\|error, source, message?` | `extension.install` / `remove` / `update` 的进度（1.8） |

服务商登录进度（1.2），只发给调用 `provider.login` 的那个连接；连接断开时登录自动取消：

| 事件 | 字段 | 说明 |
|---|---|---|
| `auth.prompt` | `flowId, prompt: { id, type: text\|secret\|select\|manual_code, message, placeholder?, options? }` | 需要用户输入（API Key、授权码、选项等），用 `provider.loginRespond` 回答 |
| `auth.promptClosed` | `flowId, promptId` | 问题已不需要回答（例如浏览器回调先完成） |
| `auth.notice` | `flowId, notice` | `auth_url`（打开浏览器登录）、`device_code`（设备码）、`info`、`progress` |
| `auth.done` | `flowId, providerId, ok, cancelled?, error?, defaultModel?` | 登录结束 |

## 5. EventLog、订阅与断线恢复

- 每个活跃会话有一个 EventLog：单调递增的 `seq`（从 1 开始）与环形缓冲（默认 5000 条），以及随机的 `epoch`。Host 重启、会话被重新加载或被替换都会产生新的 epoch。
- `session.subscribe` 的语义：
  - 订阅带有 `workspaceId`、`preview: true` 且没有 `known` 和 `epoch` 时（1.88），Host 打开已保存的 Codex 会话期间可以在订阅响应**之前**发送一次 `session.preview`。其中的 `messages` 采用快照的消息格式，只含最近至多 3 轮的提问与回复文字，可能截短。客户端只在尚无快照时显示，不据此启用发送或编辑，也不把它计入 `known`、分页、缓存或断线恢复。收到快照或订阅失败时丢弃预览。旧 Host 忽略该参数，预览缺失不影响订阅。
  - 带 `sinceSeq` 且 `epoch` 与当前一致、缺口仍在缓冲内时，通常返回 `mode: "replay"`，随后按序补发 `seq > sinceSeq` 的事件。同一工具调用的 `tool_execution_update` 只补发最后一次，已有 `tool_execution_end` 时省略中间更新。保留事件原有的 `seq`。远程连接需补发的事件帧在替换图片引用后、压缩前合计超过 4 MiB 时改用快照。
  - 否则 → `mode: "snapshot"`，随后发送一个 `session.snapshot`，再接实时事件。
  - **已有的转录前缀**（1.27）：客户端可在 `known` 中说明它已有转录的前 `count` 条消息，以及最后一条的指纹 `fingerprint`（`@pier/protocol` 的 `messageFingerprint`：消息按键排序的规范 JSON 的 64 位哈希，16 位十六进制）。需要发快照且 Host 转录的第 `count` 条消息指纹一致时，快照的 `messages` 只含其后的消息，并带 `messagesFrom: count`；客户端保留自己的前 `count` 条再接上。不一致（压缩、换分支或缓存过旧）时照常发完整快照。旧版 Host 忽略 `known`。手机端把看过的会话缓存在本地，下次打开时用 `sinceSeq/epoch` 只补发错过的事件；会话已被 Host 重新加载（新的 epoch）时，用 `known` 只下载新增的消息。
- **长转录**（1.85）：订阅（或 `session.snapshot`）带 `tail` 且转录比 `tail` 长出四分之一以上时，快照只带最近约 `tail` 条消息，并带 `omittedMessages`（省略的条数，`messages` 从这一下标开始）和 `omittedUsage`（被省略消息的用量）；起点同样向前移到不会把工具结果和它的调用分开的位置。客户端不持有被省略的消息，往上翻看时用 `session.messages` 按页读取，并用 `omittedUsage` 显示整个会话的用量。`known` 照常按整段转录计数：持有第 `s` 条起的消息的客户端，`count` 为 `s` 加上它持有的条数。`known` 匹配时，若之后的消息不比 `tail` 多出太多，Host 照常只发新增的消息（`messagesFrom`），客户端保留自己持有的那一段；否则发上面这样的末尾快照，客户端丢弃缓存。旧版 Host 忽略 `tail`。桌面端用 `tail: 120`，手机端目前不带 `tail`。
- **图片引用**（1.85）：`host.hello` 带 `imageRefs: true` 的连接收到的转录消息中，Base64 不少于 8 KiB 的图片换成 `ImageRef = { type: "image", mimeType, data: "", ref, size, width?, height? }`：`ref` 由图片类型和数据决定，同一张图片的引用总是相同；`size` 是图片文件的字节数，`width` / `height` 是 Host 能从 PNG、GIF、JPEG、WebP 文件头读出的像素尺寸，客户端可据此预留位置。快照、`session.messages`、`session.subagentTranscript` 以及 `message_start` / `message_end`、`turn_end`、`agent_end`、`tool_execution_update` / `tool_execution_end` 事件都使用这种形式，指纹（`known`）也按它计算。客户端在图片接近可见区域时用 `session.image` 取得数据。更小的图片和不带 `imageRefs` 的连接（包括旧版客户端）照常内联。
- **顺序保证**：订阅响应先于补发事件或快照到达；补发 / 快照之后才是订阅期间产生的实时事件。快照的 `seq` 表示它已包含到该 seq 为止的全部事件，之后的事件从 `seq + 1` 开始。
- 客户端应记录每个会话最后应用的 `seq` 与 `epoch`，并**丢弃 `seq <= lastSeq` 的事件**。`@pier/client` 自动完成这些：断线后指数退避重连，重新 `host.hello`，再用 `sinceSeq/epoch` 重新订阅；若会话已不在活跃池中，1.63 起的 Host 在订阅时直接重新打开（订阅带 `workspaceId`），旧版 Host 返回 `NOT_FOUND` 时客户端先 `session.open` 再从快照开始。
- **增量合并**：`host.hello` 指定 `coalesceMs > 0` 时，同一会话、同一内容块、相同类型（`text_delta` / `thinking_delta` / `toolcall_delta`）的连续增量在窗口内合并为一帧，合并帧携带最后一条的 `seq`。其他任何帧到来前都会先刷出待合并的帧，顺序不变。建议手机端使用约 50ms。
- **Codex 命令**第一次产生输出时立即发送预览，后续更新以 100 ms 为窗口合并。`tool_execution_update.partialResult` 保留最近 8192 个 UTF-16 码元，截去开头时显示省略号。命令结束后优先使用 Codex 的 `aggregatedOutput`，缺失时拼接全部输出片段。
- **远程连接**的传输层积压达到 4 MiB 后，Host 将后续响应和事件按顺序暂存，积压降到 2 MiB 及以下时恢复发送。暂存队列最多容纳 16 MiB 的 JSON 和 8192 帧。超出任一限制或等待 30 秒没有进展时，Host 以关闭码 `1013` 断开。收到该关闭码后，客户端重新订阅时保留 `known` 和 `tail`，省略 `sinceSeq` 和 `epoch` 以获取当前快照。之后的普通断线继续按序号恢复。
- **本机网关**（`127.0.0.1`）发送缓冲超过 256 MiB 时，Host 以关闭码 `1013` 断开。Bun 最多等待 30 秒发完已排队的帧，再发带原因的关闭帧。

### SessionSnapshot

```ts
{
  session: SessionSummary;     // 含 state
  seq: number; epoch: string;
  messages: AgentMessage[];    // 完整转录（含 system 消息，客户端可自行过滤）；带 messagesFrom / omittedMessages 时只含从该下标起的消息
  messagesFrom?: number;       // 订阅时 known 前缀一致（1.27）：客户端保留自己的前 messagesFrom 条
  omittedMessages?: number;    // 订阅带 tail 且转录更长（1.85）：省略了前 omittedMessages 条，客户端也不持有它们
  omittedUsage?: TranscriptUsage; // 被省略消息的用量（1.85）：{ input, output, cacheRead, cacheWrite, cost, lastContext, compactedAt? }
  streamingMessage?: AgentMessage; // 正在流式输出的部分消息
  pendingToolCalls: string[];
  pendingUi: UiRequest[];      // 仍待回答的对话框 / 审批
  queue: { steering: string[]; followUp: string[] };
  model?: ModelInfo; contextInfo?: SessionContextInfo; thinkingLevel: string;
  fastMode?: boolean;          // Codex Fast 模式（1.43），其他运行时与旧 Host 省略
  speed?: "standard" | "fast" | "ultrafast"; // Codex 线程速度（1.77）
  suggestion?: string;         // 预测的下一条用户消息（1.76），没有时省略，见 §4.2 session.suggestion
  progress?: SessionProgressState; // 会话的进展（1.78）：条数、是否正在写、上次失败的原因；没有进展时省略，见 §4.2 session.progress
  statuses: Record<string, string>; widgets: Record<string, { lines: string[]; placement?: string }>;
  title?: string; errorMessage?: string;
  capabilities?: AgentRuntimeCapabilities; // 会话运行时的能力（1.22），见 §3 Agent 运行时
  subagents?: SubagentInfo[];  // 会话中的 subagent（1.54），没有时省略，见 §3 Subagent
}
```

`SessionSummary.runtime`（1.22）是会话的 Agent 运行时；旧版 Host 不返回该字段，视为 `pi`。`SessionSummary.pendingHandoff`（1.81）是 `session.handoff` 新建的会话在第一条消息发出之前等待发送的交接记录的来源，发送后省略；原生交接（1.87）带 `mode: "native"`，这时会话已有转换过来的对话，等待发送的是接续说明。

`ModelInfo = { provider, providerName?, id, name, description?, reasoning, input: string[], contextWindow?, thinkingLevels?, supportsUltrafast? }`。Codex 的模型目录列出 `ultrafast` 时返回 `supportsUltrafast: true`（1.77）。`providerName`（1.60）是服务商的显示名称，只在与 `provider` 不同时返回（例如 pi 自定义服务商 `yunlian-claude-11r9sb4` 的名称「云链API · claude企业级」），客户端分组和显示服务商时优先用它，旧版 Host 不返回时回退到 `provider`。`description`（1.71）是运行时自己对模型的说明，只有运行时提供时才返回：Claude Code 为它 `/model` 选择器中的说明（例如 `default` 的「Use the default model (currently Opus 5.5) · $4/$20 per Mtok」），Codex 为其模型目录中的说明（自定义服务商列出的模型没有）；客户端在模型列表中显示它，没有时显示 `id`。`thinkingLevels`（1.19）是模型支持的思考等级，从低到高（`off`、`minimal`、`low`、`medium`、`high`，模型支持时还有 `xhigh`、`max`、`ultra`），不支持推理的模型为 `["off"]`；`thinking.set` 会把不支持的等级钳制到其中之一。`ultra` 自协议 1.34 起支持，只在运行时明确报告模型支持它时显示，并作为原生等级传给运行时。

`SessionContextInfo = { canSetModelWindow?, requestedContextWindow?, contextWindow?, contextTokens?, totalUsage?, turnOutput?, autoCompaction, compactionThreshold?, reserveTokens?, keepRecentTokens?, contextLimit? }`（1.45）。`contextLimit`（1.64）是会话的上下文上限（见 §3「上下文上限」），客户端用它与 `contextWindow` 中较小的一个计算上下文占比；没有上限时省略。`contextTokens`（1.58）是最近一次模型请求后的上下文 token 数，由不在每条回复上报告用量的运行时提供：Codex 在一轮中的每次请求（包括工具调用之间）之后更新，重新打开或分叉会话时也会从 Codex 回放的用量中恢复；客户端优先用它，没有时再用最近一次压缩（`compactionSummary`，按时间戳）之后最近一条带用量的回复：压缩前的回复量的是被替换掉的对话。`autoCompaction` 为 `configured` 时，`compactionThreshold` 是自动压缩触发的上下文 token 数，`reserveTokens` 是为回复预留的 token 数，`keepRecentTokens` 是压缩后原样保留的最近内容；`disabled` 表示自动压缩关闭；`runtime` 表示由 Claude Code / Codex 等运行时决定。字段是可选的，旧版 Host 不返回时客户端应隐藏或显示未知状态。

协议 1.92 起，Codex 的快照和 `session.model` 事件通过 `contextInfo` 传递两个可选字段。

- `totalUsage = { input, output, cacheRead, cacheWrite }` 是 Codex 报告的会话累计用量。`input` 已含缓存读取和写入，`output` 已含推理。客户端直接使用这些计数，缺失时按转录消息和 `omittedUsage` 汇总。上下文仍取 `contextTokens`。
- `turnOutput = { tokens, durationMs }` 是从本轮开始到最近一次用量更新的输出 token 数和经过的毫秒数，包含期间的工具执行时间。新一轮开始、失败或中断时清除。恢复历史会话时不从累计用量推算速度。

## 6. UI 请求与审批

- 扩展调用 `ctx.ui.select/confirm/input/editor` 时，Host 生成 `UiRequest` 并以 `ui.request` 广播给该会话的所有订阅者。**先到先得**：第一个合法的 `ui.respond` 生效，其他客户端的回答返回 `accepted: false`；所有人都会收到 `ui.resolved`。
- 没有客户端在线时请求保持挂起（出现在之后的快照里），超时（默认 30 分钟，扩展可指定更短）后按默认答案解决：`confirm` → `false`，其余 → 取消。
- `UiResponse` 依请求类型校验：`confirm` 需 `confirmed`；`select` 需 `value` 且在 `options` 中；`input` / `editor` 需 `value`；任意类型都可用 `{ cancelled: true }` 取消。
- 终端专属能力（`custom`、`setFooter`、`setHeader`、编辑器组件、主题切换等）按 pi RPC 模式降级为 no-op；`ctx.ui.theme` 始终可用。

### 审批（`pier-approval` 内置扩展）

`kind: "approval"` 的请求带 `approval` 字段：

```ts
{ toolName, toolCallId, summary, input /* 长字段截断 */, reason, severity: "normal" | "high",
  sessionAllowable: boolean, sessionScope?: string }
```

回答为 `{ decision: "allow_once" | "allow_session" | "deny", reason? }`。拒绝时 `reason` 会作为工具结果返回给模型；超时或取消视为拒绝。

工作区策略：

| 策略 | 行为 |
|---|---|
| `ask` | `bash`、`write`、`edit` 每次都需审批 |
| `smart`（默认） | 只读命令白名单（`ls`、`cat`、`rg`、`git status/log/diff/show` 等，无输出重定向、命令替换）直接放行；工作区内的 `write`/`edit` 放行；其余 shell 命令与工作区外（含经符号链接逃逸）的写入需审批 |
| `auto` | 全部放行 |

在任何非 `auto` 策略下，危险模式（`rm -r`、`sudo`、`git push --force`、`git reset --hard`、`curl … \| sh` 等）一律以 `severity: "high"` 请求审批，且不提供"本会话内允许"。"本会话内允许"的范围：shell 命令按所用程序（如"运行 `npm` 的 bash 命令"）；写入按工作区或目标目录。只读工具（`read`、`grep`、`find`、`ls`）和扩展自定义工具不受策略约束。

## 7. 与 pi CLI 的并发

- Pier 使用与 pi 相同的会话文件（`~/.pi/agent/sessions`），可在终端 `pi --resume` 继续同一会话。
- Host 在 `~/.pier/locks` 中为打开的会话加锁，防止两个 Pier Host 同时写入同一文件（持锁进程已退出时自动接管）。
- 若会话空闲时文件被外部（例如 pi CLI）修改，后续写操作（`prompt`、`rename`、`model.set`、`compact` 等）返回 `CONFLICT`，需要关闭并重新打开会话。

## 8. 空闲回收

没有订阅者、非运行中、没有待处理 UI 请求，且 30 分钟无活动的会话会被自动 `dispose`（`session.closed { reason: "idle" }`），之后可通过 `session.open` 重新加载。

## 统一 Skills 与 MCP 管理（1.38）

以下方法向已认证的本地及配对客户端开放。`runtime` 支持 `pi`、`claude-code`、`codex` 和 `opencode`（1.86）。`workspaceId?` 为目标 Host 的已注册工作区，省略时只查看全局。`scope` 为 `user` / `project`，Claude MCP 另支持 `local`（存放在用户状态中的项目私有定义）。项目 / 本地操作必须提供工作区。

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `skills.list` | `{ runtime, workspaceId? }` | `{ items: SkillInfo[], errors: string[] }`。技能包含 `scope, name, description, path, enabled, editable, deletable, shared`；路径必须来自列表才能读取或修改。Claude Code 还列出已启用插件中的技能（1.74）：`plugin` 为插件 ID（`name@marketplace`），`name` 为 Claude Code 使用的 `插件名:技能目录名`，`scope` 为插件的安装范围，只能查看和启用 / 停用（`Skill(插件名:技能名)` 规则） |
| `skills.read` | `{ runtime, workspaceId?, path }` | `{ skill, text, revision }`；`revision` 为内容 SHA-256 |
| `skills.save` | `{ runtime, workspaceId?, scope, name, text, path?, expectedRevision? }` | `{ skill, text, revision }`；无 `path` 时创建独立技能，已存在的目录返回 `CONFLICT`。编辑需要列表路径与读取时的版本；冲突返回 `CONFLICT`，扩展包 / 系统 / 符号链接技能不可编辑 |
| `skills.import` | `{ runtime, workspaceId?, scope, sourcePath, name? }` | `{ skill, text, revision }`；从目标电脑上绝对路径的技能目录或 `SKILL.md` 复制技能、脚本和资源，不覆盖已有目录 |
| `skills.setEnabled` | `{ runtime, workspaceId?, path, enabled }` | `{ changed }`；pi 更新资源设置，Codex 更新 `skills.config`，Claude 更新技能 `permissions.deny` 规则，不删除技能文件 |
| `skills.delete` | `{ runtime, workspaceId?, path, expectedRevision? }` | `{ deleted }`；独立技能目录移入回收站，pi 的显式资源路径遵循 `extension.delete` 的移除语义 |
| `mcp.list` | `{ runtime, workspaceId? }` | `{ items: McpServerInfo[], errors: string[] }`；服务器包含 `scope, name, path, enabled, config, revision`。`config` 是原生配置，可能含凭据，仅通过认证连接返回。Claude Code 还列出已启用插件的服务器（1.74，插件根目录的 `.mcp.json` 与 `plugin.json` 的 `mcpServers`）：`plugin` 为插件 ID，`name` 为 `plugin:<插件名>:<服务器名>`，`path` 为定义所在文件，`config` 保留 `${CLAUDE_PLUGIN_ROOT}` 等变量原样；这些服务器随插件启用 / 停用，`mcp.save` / `mcp.setEnabled` / `mcp.delete` / `mcp.test` 不接受它们 |
| `mcp.save` | `{ runtime, workspaceId?, scope, name, config, enabled?(true), expectedRevision?, create?(false) }` | `McpServerInfo`；新建时传 `create: true` 防止覆盖同名服务器，编辑时必须匹配旧版本；保留其他服务器、配置项及 Codex TOML 注释 |
| `mcp.setEnabled` | `{ runtime, workspaceId?, scope, name, enabled, expectedRevision }` | `McpServerInfo`；Claude 定义停用后归档在 Pier 状态目录，启用时恢复；pi / Codex 使用原生 `enabled`，支持 pi 的项目启用状态覆盖 |
| `mcp.delete` | `{ runtime, workspaceId?, scope, name, expectedRevision }` | `{ deleted }`；只移除指定定义，保留其他服务器与应用配置 |
| `mcp.test` | `{ runtime, workspaceId?, scope, name }` | `{ ok, tools: { name }[], message }`；显式建立 stdio / HTTP / Claude SSE 连接、发现工具并关闭连接；不调用业务工具、不启动 OAuth、不回传子进程日志或凭据。客户端建议 60 秒超时 |
| `plugins.list`（1.74） | `{ runtime, workspaceId? }` | `{ items: PluginInfo[], errors: string[] }`；Claude Code 和 Codex（1.104）已安装的插件，其他运行时返回空列表。`PluginInfo = { runtime, id, name, marketplace, description, version?, author?, scope, path, enabled, readOnlyReason?, contents: { skills, commands, agents, mcpServers, hooks } }`。Claude Code 读取 Claude 配置目录（或 `CLAUDE_CODE_PLUGIN_CACHE_DIR`）下 `plugins/installed_plugins.json` 记录的安装：`user` 范围的安装总是列出，`project` / `local` 范围的安装只在其 `projectPath` 为所选工作区时列出，同一插件取最具体的安装。`name`、`description`、`version`、`author` 取自插件的 `.claude-plugin/plugin.json`；`path` 为安装目录；`contents` 统计默认目录与清单中额外路径下的技能、命令与 Agent 文件、MCP 服务器数及是否有 Hooks。`enabled` 按 Claude Code 的规则取 `enabledPlugins[id]`：用户 < 项目 < 本地设置，最后一个写了该插件的文件决定，只有 `true` 表示启用（不读取托管策略）。安装目录缺失、清单或注册表无法解析时在 `errors` 中说明，不影响其他插件 |
| `plugins.setEnabled`（1.74） | `{ runtime: "claude-code", workspaceId?, id, enabled }` | `{ changed }`；插件必须出现在同一范围的 `plugins.list` 中，否则返回 `NOT_FOUND`。写入 `enabledPlugins[id]`：写在已经决定该插件的最具体的设置文件中，没有时写入插件安装范围的设置文件（与 `claude plugin enable / disable` 相同），保留其他设置；设置文件无法解析时返回 `CONFLICT`。插件的安装与更新仍由 Claude Code 完成 |
| `plugins.uninstall`（1.75） | `{ runtime: "claude-code", workspaceId?, id, keepData?(false) }` | `{ uninstalled }`；插件必须出现在同一范围的 `plugins.list` 中，否则返回 `NOT_FOUND`。Host 用 Claude Code 会话所用的 `claude` 可执行文件运行 `claude plugin uninstall <id> --scope <列表中的安装范围> --json`（`keepData` 时加 `--keep-data`），由 Claude Code 移除安装记录、各级设置中的 `enabledPlugins` 并删除插件数据目录（`plugins/data/<id>`，`keepData` 时保留）。用户范围在用户主目录运行，项目 / 本地范围在所选工作区运行；Pier 的 Claude 配置目录不是 CLI 默认目录时通过 `CLAUDE_CONFIG_DIR` 传入。同一 Host 上的卸载依次执行，60 秒内未完成返回 `TIMEOUT`。CLI 返回的失败原因原样附在错误消息中：未安装在该范围为 `NOT_FOUND`，其他失败为 `CONFLICT`；未找到 Claude Code、托管设置安装的插件、旧版 CLI 不支持 `--json` 返回 `CONFLICT`；ID 只能包含字母、数字与 `._+-@` 且以字母或数字开头，否则返回 `BAD_REQUEST`。客户端建议 90 秒超时 |
| `plugins.list`（Codex，1.104） | `{ runtime: "codex", workspaceId? }` | Host 用 `codex app-server` 的 `plugin/installed` 获取已安装插件，结合 `CODEX_HOME/plugins/cache/<市场>/<名称>/<版本>` 中的清单和本地配置显示资源。没有本地副本时 `path` 为空。接口不可用时只列出配置中有记录且能唯一确定本地版本的插件。受管理插件的 `readOnlyReason` 指明限制 |
| `plugins.setEnabled`（Codex，1.104） | `{ runtime: "codex", workspaceId?, id, enabled }` | `{ changed }`。写入 `config.toml` 的 `plugins."名称@市场".enabled`，指定工作区时只修改当前项目的 `.codex/config.toml`，保留其他配置和注释。未知插件返回 `NOT_FOUND`，只读插件或配置损坏返回 `CONFLICT` |
| `plugins.install`（1.104） | `{ runtime: "codex", id }` | `{ installed }`。Host 在用户主目录运行 `codex plugin add <id> --json`，全局安装指定插件。已有安装返回 `CONFLICT` |
| `plugins.uninstall`（Codex，1.104） | `{ runtime: "codex", id }` | `{ uninstalled }`。确认在列表中且允许修改后运行 `codex plugin remove <id> --json`。传入 `workspaceId` 或 `keepData: true` 返回 `BAD_REQUEST` |

Codex 插件的 ID 使用 `名称@市场`，两段均以字母或数字开头，只含字母、数字及 `._+-`。Host 串行执行变更，安装与卸载沿用 Codex 运行时的可执行文件和配置目录，CLI 超时为 60 秒，客户端建议 90 秒。响应不包含 CLI 日志或市场源地址。已启用插件提供的技能和 MCP 服务器分别列入 `skills.list` 和 `mcp.list`，带有 `plugin` 字段，显示为 `插件名:技能名`、`plugin:插件名:服务器名`。技能可以查看和切换 `skills.config`，插件文件不能编辑或删除。插件服务器为只读，显示时考虑插件的 `mcp_servers` 设置。

OpenCode 在用户配置目录或项目的 `.opencode/skills` 管理独立技能，通过 `permission.skill` 控制启用状态。MCP 定义在用户或项目配置的 `mcp.<name>`。本地定义使用 `{ type: "local", command: [程序, ...参数], environment? }`，远程定义使用 `{ type: "remote", url, headers?, oauth? }`。两种定义都支持 `enabled` 和 `timeout`。项目可使用 `{ enabled }` 覆盖同名全局服务器。

变更广播 `resources.changed = { runtime, workspaceId? }`（`plugins.install`、`plugins.setEnabled` 与 `plugins.uninstall` 同样广播），并通知相关扩展 / Agent 配置页面。pi 空闲会话重新加载，忙碌会话保持原运行并在结束后 `/reload`；Claude / Codex 原生配置在会话新建 / 重新打开时读取。审计只记录 runtime、scope、资源名称（`plugins.install` 为插件 ID，`plugins.setEnabled` 为插件 ID 与开关，`plugins.uninstall` 为插件 ID 与 `keepData`）与工作区，不记录技能正文、MCP 配置、环境变量、请求头或凭据。

## 主机进程管理（1.42）

| 方法 | 参数 | 返回 |
|---|---|---|
| `host.processes` | — | `{ processes: HostProcess[], truncated }`；查询 Host 所在系统 / PID 命名空间中可读取的进程，最多 8192 条，按 PID 排序 |
| `host.killProcess` | `{ pid, startToken, force?(false) }` | `{ signalled: true }`；核对最新启动标识后向单个进程发送 SIGTERM，`force:true` 改为 SIGKILL；Windows 两种方式均直接终止进程。成功仅表示信号已发送，不保证进程已退出 |

`HostProcess = { pid, parentPid?, name, user?, memoryBytes?, startToken?, canTerminate }`。内存为常驻内存（字节）；Linux 的 `user` 为 UID，macOS 为用户名，Windows 省略用户 / 父 PID。`startToken` 是不透明的进程启动标识（Linux `/proc/<pid>/stat` 的启动时钟值，macOS `ps lstart` 的秒级时间，Windows `StartTime` ticks）；客户端结束时原样传回。`canTerminate` 表示启动标识可读且不受 Pier 的保护，不保证 OS 允许发送信号。不读取或返回命令行参数、环境变量。

Linux 读取 `/proc`，macOS 执行固定 `ps` 查询，Windows 使用 PowerShell `Get-Process`。样本共享并发查询并缓存 1 秒；Linux 最多读取前 8192 个 PID，其余设置 `truncated:true`。结束操作绕过缓存重新核对启动标识，不自动提权、不向进程组发送信号：PID 不是 2–2147483647 的整数时返回 `BAD_REQUEST`，Host 自身 / Windows PID 4 返回 `FORBIDDEN`，进程消失返回 `NOT_FOUND`，启动标识变化返回 `CONFLICT`，不可读取启动标识或系统拒绝操作返回 `FORBIDDEN`。信号发送后清除样本缓存。

两个方法均对本地认证连接和已配对的远程设备开放，不依赖工作区。远程结束操作审计仅记录 PID、是否强制和调用设备；不记录进程列表或启动标识。客户端应按目标主机协议 1.42 判断是否支持，断开连接 / 切换主机时丢弃旧查询结果和确认状态。

## 主机端口与独立 TCP 映射（1.39）

端口面板独立于浏览器和工作区。本机 Host 创建回环 TCP 监听器，通过 `PeerManager` 为每条映射建立独立的配对加密连接，复用 `tunnel.*` 的流控和半关闭语义；支持现有直连 / Relay / P2P。目标转发 Host 需要 1.37，端口查询需要 1.39。

| 方法 | 参数 | 返回 |
|---|---|---|
| `host.ports` | — | `{ ports: HostPort[], truncated }`；查看这台主机正在监听的 TCP 和未连接 UDP 套接字，不扫描网络或防火墙 |
| `portForward.open` 🔒 | `{ peerId, remoteHost, remotePort, localPort? }` | `PortForward`；本地监听 `127.0.0.1`，`localPort` 省略或为 `0` 时自动分配 |
| `portForward.list` 🔒 | — | `{ forwards: PortForward[] }`；只返回调用连接创建的映射 |
| `portForward.close` 🔒 | `{ id }` | `{ closed }`；关闭指定映射及其所有 TCP 流，其他连接的映射返回 `false` |

`HostPort = { protocol:"tcp"|"udp", address, port, pid?, process? }`。Linux 优先使用 `ss`，缺少命令时读取 `/proc/net/{tcp,tcp6,udp,udp6}`；macOS 使用 `lsof`，Windows 使用 PowerShell 的 `Get-NetTCPConnection` / `Get-NetUDPEndpoint`。仅执行固定只读命令，不提升权限、不读取进程命令行；进程名称/PID 不可读时省略。Linux 仅显示 Host 所在网络命名空间的监听端口。样本缓存 1 秒并共享并发查询，最多返回 4096 条，超出时设置 `truncated:true`。

`PortForward = { id, peerId, remoteHost, remotePort, localHost:"127.0.0.1", localPort, lastError? }`。只允许已配对目标和不带 URL / 凭据的目标地址；所有端口限定在 1–65535（本地额外允许 0）。本地端口冲突返回 `CONFLICT`，权限不足返回 `FORBIDDEN`。创建映射只确认本地监听器启动；远程服务在本地程序连接时按需连接，失败会更新 `lastError`，下一次成功连接清除此字段。最多 32 条映射，不支持 UDP 转发。

映射属于创建它的本地协议连接；关闭 UI 面板不会关闭该连接。管理连接断开、目标配对连接断开、设备吊销、移除配对或 Host 退出均清理监听器与流。不持久化映射或自动恢复。只有本地认证客户端可以管理映射；远程已配对设备可以查询 `host.ports`，但不能在此主机创建监听器。TCP 流继续由 `tunnel.open` 审计目标/端口，不记录流量或进程列表。

## 远程浏览器准备进度（1.48，日志 1.53）

`browser.preparing` 事件带 `{ browserId, workspaceId, peerId?, progress }`，只发送给打开浏览器的连接，不广播、不写 EventLog。本机 Host 转发远程进度，并通过 `browser.list.preparations` 返回当前快照，方便面板重新打开后恢复。

`progress` 包含 `stage: checking | downloading | verifying | installing | starting`、`message`、可选的 `component: system | selkies | chromium`、`downloadedBytes` / `totalBytes`。1.53 新增可选 `logs`：最近最多 16,000 字符的纯文本日志快照（不是增量）；安装器捕获 stdout / stderr，过滤终端控制序列、软件源 URL 认证信息 / 查询参数及常见凭据，命令输出最多每 250 ms 推送一次，阶段切换和命令退出时立即刷新。日志仅在内存中保留。旧 Host 省略此字段，空字符串表示支持日志但尚无输出。

系统依赖安装不提供估算百分比；下载时仅在已知总大小时显示百分比。取消不会强制终止正在执行的软件包操作；多个工作区等待同一次安装时，取消其中一个不会中止其他等待者。失败后桌面当前面板保留最近日志，重新开始准备时清空；关闭失败面板或重启后不恢复已结束任务的日志。

## 本地渲染的浏览器（1.37）

本机 Host 负责本地浏览器进程和回环监听器，通过 `PeerManager` 为浏览器建立独立的配对加密连接（现有 Relay / P2P 可用）。远程 Host 仅连接目标 TCP 服务，运行独立 Host 的无桌面 Linux 同样可提供转发。配对仍表示完全信任；这里只对已认证连接开放。旧版目标 Host 在打开时提示更新。

| 方法 | 参数 | 返回 |
|---|---|---|
| `tunnel.open` | `{ host, port }` | `{ tunnelId }`；10 秒连接超时，仅允许域名 / IP，无 URL 和凭据 |
| `tunnel.read` | `{ tunnelId }` | `{ data, end }`；base64 原始字节，每次最多 64 KiB；最多等 25 秒，无数据时返回空串和 `end:false`；同一流只能有一个挂起读取 |
| `tunnel.write` | `{ tunnelId, data, end? }` | `{ written }`；单块最多 64 KiB，`end` 半关闭写方向 |
| `tunnel.close` | `{ tunnelId }` | `{ closed }`；释放 TCP 套接字和缓冲 |
| `browser.open` 🔒 | `{ workspaceId, peerId?, url, mode, controlled?, managed?, embedded?, locale? }` | `LocalBrowserInfo`；`mode:service` 转发一个端口，返回本地 URL，由 UI 打开默认浏览器；`mode:network` 启动本地 Chromium 独立窗口和远程 HTTP / CONNECT 代理；`controlled:true` 也使用独立窗口并注册工作区控制器；`managed:true`（1.67）也使用独立窗口，供 `browser.control` 驱动，不注册控制器；本机 `mode:service` 加 `managed:true` 时，`embedded:true`（1.69）改为不开窗口、由面板绘制网页（见「面板中绘制的本机浏览器」），`locale` 为用户的语言（BCP 47，如 `zh-CN`） |
| `browser.list` 🔒 | — | `{ browsers: LocalBrowserInfo[], preparations?: BrowserPreparation[] }`；只列出调用连接创建的实例和正在准备的远程浏览器 |
| `browser.close` 🔒 | `{ browserId }` | `{ closed }`；关闭代理、转发和项目启动的独立浏览器 |
| `browser.attach` | `{ workspaceId, browserId }` | `{ attached:true }`；调用连接声明可在本地执行此工作区的浏览器命令 |
| `browser.detach` | `{ browserId }` | `{ detached }`；只有注册连接可以移除 |
| `browser.action` | `{ workspaceId, browserId?, command }` | `BrowserResult`；多个控制器时必须指定 ID；没有控制器时提示先在客户端打开并允许外部集成通过协议操作 |
| `browser.result` | `{ requestId, result?, error? }` | `{ accepted }`；只有接收命令的注册连接能回复；命令超时或被取消后回复被忽略 |

`LocalBrowserInfo = { browserId, workspaceId, peerId?, url, localUrl, mode, controllable, transport?, managed?, embedded? }`；`managed:true`（1.67）表示 Pier 启动并可通过 `browser.control` 驱动的浏览器：远程浏览器总是如此，本机的独立窗口亦然；`embedded:true`（1.69）表示它没有窗口，网页由面板绘制。每台电脑（按 `peerId`）同时只有一个本地独立窗口，它们共用一份配置目录。
`BrowserCommand = { action, tabId?, url?, selector?, text?, key?, expression? }`；`action` 支持 `tabs` / `navigate` / `snapshot` / `click` / `fill` / `press` / `evaluate` / `screenshot`，选择器是 CSS。导航仅接受不带 userinfo 的 HTTP(S) 地址。`BrowserResult = { text?, image?: { data, mimeType:"image/png" } }`。

`browser.command` 事件 `{ browserId, requestId, command }` 只发给注册此控制器的连接，不广播、不写 EventLog。注册连接在本地私有 CDP 进程管道执行后调用 `browser.result`，远程等待上限 30 秒。断线、移除控制器或取消会话请求时结束等待。内置 pi 不再注册 `pier_browser` 工具；浏览器协议仍供外部集成使用，协议调用者按现有完全信任模型自行控制审批。

所有 TCP 流属于创建它的连接，其他连接访问时为 `NOT_FOUND`，关闭返回 `false`。每台 Host 最多 128 流，每条连接最多 64 流；每流读缓冲达到 512 KiB 后暂停套接字读取，低于 256 KiB 后继续。写入等待 Node 流回调后确认。客户端通过流背压按需读取，保持 HTTP(S)、WebSocket 和半关闭语义。连接断开 / Host 关闭时销毁所有所属套接字；目标连接断开或设备吊销时，本地回环监听器和独立浏览器也被清理。

浏览器仅由本地客户端显式启动，`controlled` 默认关闭；网络方式启动独立浏览器本身不授予协议控制权限。独立浏览器配置按主机保存在本机 `browser-profiles`，配置目录由主机 ID 的 SHA-256 派生，浏览器控制不监听 TCP 调试端口。代理保持目标 origin，由远程 Host 解析域名与连接目标；关闭 QUIC 并限制 WebRTC 的非代理 UDP，覆盖 HTTP(S) / WebSocket 流量，不承诺系统级 VPN 语义。审计只记录连接目标 / 端口、工作区和动作名，不记录网页数据、输入、脚本或截图。

### 图片工作室（1.89）

以下方法仅供本机桌面连接调用。图片和提示词不写入 Host 会话或事件日志。

| 方法 | 参数 | 返回和行为 |
| --- | --- | --- |
| `imageStudio.listModels`（1.90） | `{ baseUrl, providerId?, apiKey? }` | 请求 `GET <baseUrl>/models`，返回去重后的 `{ id, hint }[]`。按接口标注图片输出（`declared`）、名称匹配（`name`）、其他（`unknown`）排序。仅省略密钥且服务 ID 和地址均匹配时使用已保存的密钥，空串表示匿名请求。仅查询，不写入配置，不生成图片，不跟随重定向。超时 15 秒，响应最多 4 MiB，最多 20,000 个不同模型 |
| `imageStudio.providers` | – | 返回本机图片服务数组。每项含 `id`、`name`、`baseUrl`、`models`、`requestBase64` 和 `hasApiKey`，不含密钥 |
| `imageStudio.saveProvider` | `{ id, name, baseUrl, models, requestBase64, apiKey? }` | 按 ID 保存服务，返回更新后的服务列表。省略密钥只在地址不变时保留原值，空串清除。地址禁止内嵌凭据、查询参数和片段 |
| `imageStudio.removeProvider` | `{ id }` | 删除服务和密钥，返回剩余服务列表 |
| `imageStudio.create` | `{ id, providerId, baseUrl, model, prompt, size, quality, source?: { data, mimeType, mask? } }` | 返回一张 `{ data, mimeType }`。校验服务地址和模型仍匹配已保存的配置。无原图用 JSON 请求 `/images/generations`，有原图用 multipart 请求 `/images/edits`，字段为 `image` 和可选 `mask` |
| `imageStudio.cancel` | `{ id }` | 仅取消这条连接的匹配请求，返回 `{ cancelled }` |

`size` 可选 `auto`、`1024x1024`、`1536x1024`、`1024x1536`、`1536x864`、`864x1536`。`quality` 可选 `auto`、`low`、`medium`、`high`。选 `auto` 时省略相应字段。`requestBase64` 为真时显式传 `response_format=b64_json`。Host 只从服务同源地址下载图片，不附带 API Key，不跟随重定向。

`data` 和 `mask` 使用标准 Base64。图片限 PNG、JPEG 或 WebP，解码后文件最多 10 MiB，最多 16,777,216 像素。蒙版必须与原图同尺寸，为小于 4 MiB 的 PNG，透明处表示编辑区域。同一连接最多一个请求，整个 Host 最多四个，请求超时 5 分钟，断开连接时取消。

### 语音输入（1.46）

`speech.status` 返回转写服务的 `url`（完整接口地址）、`model`、`language`、`hasApiKey` 和 `configured`，不返回密钥。`speech.configure` 保存这三个设置及可选 `apiKey`；省略密钥保留原值，空字符串删除，更换 URL 时省略则清除原密钥。空 URL 停用。已配对设备可读取与修改，配置变更的审计不包含内容。

`speech.transcribe { id, data, mimeType }` 接受不超过 4 MiB 的 base64 音频（WebM / MP4 / WAV / Ogg / MP3），转发为兼容 `/audio/transcriptions` 的 multipart `file`、`model`、`response_format=json` 及可选 `language`，返回 `{ text }`。请求最多 60 秒，同一连接只允许一个，全 Host 最多四个；不落盘，不转发服务的原始错误。`speech.cancel { id }` 只取消该连接的匹配请求，返回 `{ cancelled }`；连接关闭会取消其请求。UI 每次录音限制 120 秒，仅把结果填入草稿，不自动发送。

## 面板中的浏览器（1.67）

桌面端右侧面板的浏览器用自己的地址栏、前进后退、标签页代替浏览器界面，并能选取网页元素、截图标注后发给 Agent。这些操作不经过外部集成的 `browser.action`，无需 `controlled`：只有打开该浏览器的连接能使用。

| 方法 | 参数 | 返回 |
|---|---|---|
| `browser.control` 🔒 | `{ browserId, command: BrowserControl }` | `BrowserControlResult`；`browserId` 是本连接 `browser.open` 得到的浏览器。远程浏览器转发为工作区主机的 `browser.remoteControl`（该主机需要 1.67，否则 `UNSUPPORTED`）；本机浏览器须为 `managed`，系统默认浏览器为 `UNSUPPORTED`；不是本连接打开的为 `NOT_FOUND` |
| `browser.remoteControl` | `{ browserId, command: BrowserControl }` | `BrowserControlResult`；仅 `browser.remoteOpen` 的调用连接可用，其他连接为 `NOT_FOUND` |

`BrowserControl = { op, tabId?, url?, nodeId?, value? }`，`op`：

- `state`：返回 `state: BrowserPageState = { tabs: [{ id, title, url }], activeTabId?, canGoBack, canGoForward, loading }`。当前标签页按各标签页的 `document.visibilityState` 判断（多个可见时沿用上一次的，都无响应时保持不变）；浏览器启动时的空白页不算可后退的历史。
- `navigate`（`url`，仅 HTTP(S)、无 userinfo）、`back`、`forward`、`reload`、`stop`：作用于当前或指定的标签页，返回新的 `state`。
- `newTab`（可选 `url`，缺省为空白页）、`activateTab`、`closeTab`（`tabId`，缺省为当前标签页）：返回新的 `state`。关闭最后一个标签页时改为打开空白页，浏览器不退出。
- `pick`：像开发者工具的检查器一样，由用户在网页上点选一个元素（网页不响应这次点击），返回 `element: BrowserElement`；`cancelPick`、页面中按 Esc、标签页关闭或浏览器退出时返回 `{ cancelled: true }`。同时只有一个选取，新的 `pick` 会结束上一个；页面跳转后自动继续。最多等待 30 分钟（`BROWSER_PICK_TIMEOUT_MS`）。
- `highlight`（`nodeId`）/ `clearHighlight`：保持标出选中的元素 / 取消。`nodeId` 在页面变化后失效。
- `capture`：返回当前标签页可见区域的截图 `image`。
- `fullscreen`（`value`，缺省 `true`）：隐藏 / 恢复浏览器自己的标签栏和地址栏（窗口全屏 / 最大化）。面板嵌入远程画面时开启，在独立窗口查看前关闭。

`BrowserElement = { nodeId, url, title, label, selector, tag, text, html, rect, image? }`：`label` 是开发者工具式的 `div#id.class`；`selector` 是选取时只匹配该元素的 CSS 选择器（优先唯一 ID，最多向上 12 层）；`text` 为 `innerText`，截断到 2,000 字符；`html` 为 `outerHTML`，截断到 6,000 字符；`rect` 为相对顶层视口的 CSS 像素（同源 iframe 中的元素已加上框架偏移，跨源 iframe 只能选到 `<iframe>` 本身）；`image` 为元素可见部分的截图。`BrowserImage = { data, mimeType, width, height }`，PNG 超过约 8 MB（base64）时改为 JPEG。

远程主机的审计日志记录 `browser.remoteControl` 的 `navigate` / `newTab` / `pick` / `capture`，只含 `browserId` 和 `op`，不含网址、网页内容或截图；`state` 等其余操作不记录。远程浏览器以 `--disable-infobars` 启动，网页上方不显示提示条。

### 面板中绘制的本机浏览器（1.69）

本机工作区的面板浏览器以 `browser.open { mode:"service", managed:true, embedded:true, locale? }` 打开：Host 以无窗口方式（`--headless=new`）启动它管理的 Chrome / Chromium / Edge，不出现窗口或任务栏图标，网页画面经 CDP 屏幕广播发给打开它的连接，由面板绘制并把鼠标、键盘和输入法转回网页。用户代理去掉 `HeadlessChrome` 字样，`--lang` 与 `Accept-Language` 取 `locale`；每个标签页模拟获得焦点（显示光标和 `:focus` 样式）。下载保存到系统「下载」文件夹。仍经私有 CDP 管道控制，不监听调试端口。`BrowserControl` 增加以下字段与操作，只有这种浏览器支持，其他浏览器（包括远程浏览器）返回 `UNSUPPORTED`：

- `screencast`（`value`、`width`、`height`、`scale`）：`value` 不为 `false` 时，把当前标签页的视口设为 `width × height` CSS 像素（100–8192）、设备像素比 `scale`（0.5–4），并开始发送 `browser.frame` 事件；尺寸变化时再次调用；`value:false` 停止。当前标签页改变（`activateTab`、`newTab`、关闭标签页、网页打开新标签页或弹窗）时自动改为显示新的标签页。
- `input`（`input: BrowserInput`）：按到达顺序写入正在显示的标签页，不等待网页处理（点击引出的对话框在回答前会挡住后续输入）。`BrowserInput` 为 `{ type:"mouse", event: "move"|"down"|"up"|"wheel", x, y, button?, buttons?, clickCount?, deltaX?, deltaY?, modifiers? }`（视口 CSS 像素）、`{ type:"key", event:"down"|"up", key, code, keyCode, text?, modifiers?, repeat?, location? }`（DOM 键盘事件的字段，`text` 为按键输入的字符）、`{ type:"text", text }`（插入文字：输入法上屏、粘贴）或 `{ type:"composition", text }`（输入法组合中的文字，空串取消）。`modifiers` 为 Alt 1、Ctrl 2、Meta/⌘ 4、Shift 8 之和。macOS 上 ⌘A / ⌘C / ⌘X / ⌘Z 与 ⌘/⌥ 方向键等编辑命令随按键一起发送。鼠标移动的结果可能带 `cursor`：光标下元素的 CSS 光标关键字（不含网页图片光标）。
- `copy`：返回 `text`，为网页当前选中的文字（含同源 iframe 和文本框，不含密码框），供客户端写入系统剪贴板。
- `dialog`（`value` 为是否确定，`text` 为 prompt 的输入）、`choose`（`index` 为选项序号，省略为不选关闭）、`files`（`files` 为绝对路径，省略或空数组为取消）：回答当前标签页的 `browser.popup`；没有对应的弹出内容时返回错误。
- `embed`（`value`）：以同一配置目录重新打开这个浏览器，`value:false` 为独立窗口，`true` 为面板绘制；原浏览器中 HTTP(S) 的标签页按原顺序重新打开，原当前标签页最后打开并成为当前标签页。切换期间其他 `browser.control` 等待切换完成。`browser.list` 的 `embedded` 随之更新。独立窗口的 `managed` 浏览器也可用 `embed:true` 切回面板。

`state` 的 `BrowserPageState` 增加 `popup?: BrowserPopup`，为当前标签页等待回答的内容。

事件（不广播、不写 EventLog，只发给打开该浏览器的连接）：

- `browser.frame { browserId, tabId, data, width, height }`：base64 JPEG，`width × height` 为 CSS 像素，图片本身按 `scale` 放大。上一帧发给连接后、连接待发送数据低于约 1 MiB 时才取下一帧，每秒最多约 30 帧。
- `browser.popup { browserId, tabId, popup? }`：网页打开了无窗口浏览器不绘制的内容，或关闭（无 `popup`）。`BrowserPopup` 为 `{ kind:"select", rect, options: [{ label, disabled?, group? }], selected }`（单选下拉框：Pier 在隔离环境中的脚本接管可信的鼠标按下，`rect` 为顶层视口 CSS 像素，跨源 iframe 中的下拉框保持原样）、`{ kind:"dialog", dialog: "alert"|"confirm"|"prompt"|"beforeunload", message, defaultPrompt? }` 或 `{ kind:"files", multiple }`（网页请求选择文件）。每次开始或切换显示的标签页时，也会发送一次该标签页当前的 `popup`。
