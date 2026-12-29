# Pier 使用指南

Pier 各项功能的详细说明。安装与快速上手见 [README](../README.md)，开发、构建与发版见[开发指南](development.md)。

- [安装与更新](#安装与更新)：[桌面安装包](#桌面安装包) · [自动更新](#自动更新) · [远程更新其他电脑](#远程更新其他电脑) · [Linux 单文件](#linux-单文件) · [平台说明](#平台说明)
- [手机与其他电脑](#手机与其他电脑)：[手机端](#手机端) · [添加其他电脑](#添加其他电脑) · [设置其他电脑上的 Pier](#设置其他电脑上的-pier) · [中继与 P2P 直连](#中继与-p2p-直连)
- [Agent](#agent)：[Claude Code 与 Codex](#claude-code-与-codex) · [Subagent](#subagent) · [Skills 与 MCP](#skills-与-mcp) · [一键接入云链API](#一键接入云链api) · [pi 的配置](#pi-的配置)
- [工作台](#工作台)：[图片工作室](#图片工作室) · [文件与预览](#文件与预览) · [主机进程](#主机进程) · [端口与映射](#端口与映射) · [工作区浏览器](#工作区浏览器) · [定时任务](#定时任务) · [语音输入](#语音输入) · [开机自启](#开机自启)
- [数据与目录](#数据与目录)

## 安装与更新

### 桌面安装包

桌面安装包支持 Linux x64 / ARM64（`.deb`、`.AppImage`）、macOS Intel / Apple Silicon（`.dmg`）和 Windows x64（`.setup.exe`）。Linux ARM64 包名为 `pier-v<版本>-linux-arm64.deb` / `.AppImage`，与 x64 一样以 Ubuntu 22.04（glibc 2.35）为构建基线。安装包与签名更新包随 [GitHub Release](https://github.com/yiranxiaohui/Pier/releases/latest) 发布，ARM64 同样支持应用内自动更新。

按平台的安装步骤及一键命令见 README：[Windows](../README.md#windows)、[macOS](../README.md#macos)、[Linux 桌面](../README.md#linux-桌面)、[Linux 服务器](../README.md#linux-一键安装)。Windows PowerShell 脚本调用官方 NSIS 安装器；macOS 脚本安装经过校验的 `Pier.app`，默认位于 `~/Applications`（已有 `/Applications/Pier.app` 时沿用原位置）。两者都不安装独立后台服务，打开应用后自动启动 Host，可在「设置 → 常规 → 开机自启」设置登录后启动。Linux 的 `pier install/status/update/uninstall` 服务管理命令不适用于 Windows / macOS 桌面安装。

桌面端启动时会拉起内置的 Pier Host（`--watch-stdin`），关闭窗口只会隐藏到托盘，Agent 继续运行；从托盘或“设置 → 常规 → 退出 Pier”才会停止 Host。可用 `PIER_DIR` 隔离 Pier 状态目录，用 `PIER_HOST_BIN` 指定其他 Host 可执行文件。

### 自动更新

打包后的桌面端（Linux AppImage / deb、macOS、Windows NSIS）启动约 20 秒后以及之后每 6 小时检查一次 GitHub 上最新正式版的 `latest.json`（可在“设置 → 关于与更新”中关闭）。发现新版本后仍会每 6 小时继续检查，有后续版本发布时会刷新待更新版本；打开“关于与更新”页面也会重新检查，已有更新时仍可点击“重新检查”，检查失败会保留之前已发现的更新。发现新版本时会弹出提示，左下角“设置”入口出现提示点；在“设置 → 关于与更新”（点击该入口，或托盘菜单“检查更新…”）中查看发布说明并“更新并重启”：下载更新包、用内置公钥校验签名、停止 Pier Host、安装，然后自动重启。更新包下载到应用缓存目录的 `updates` 子目录，支持断点续传：网络中断或连接超过 30 秒没有数据时，会自动从中断处重试（最多连续 5 次，期间收到数据会重新计数）；下载中可以点击“暂停”，之后点“继续更新”，或重启 Pier 后再次更新，都从已下载的位置接着下载，暂停后也可以切换更新线路。加速线路不支持续传时自动从头下载；续传得到的文件校验失败时会自动重新完整下载一次。已下载完成但安装失败的更新包在重试时直接使用，不再重新下载；安装新版本后会清理旧的更新包。开发构建（`tauri dev`）不支持自动更新。`PIER_UPDATER_ENDPOINT=<https 地址>` 可让打包版本改读其他清单（签名仍按内置公钥校验）；浏览器界面调试时在地址后加 `&updates=demo` 可使用模拟的更新流程。自动检查的开关和更新线路保存在应用配置目录的 `updater.json` 中。可在“设置 → 关于与更新 → 更新线路”选择 GitHub 直连、预置的 GHFast（`ghfast.top`）、GH-Proxy（`gh-proxy.com`）、GHProxy（`ghproxy.net`）或自定义 HTTPS 加速地址（支持 `https://加速域名/https://github.com/...` 形式的服务）；检查清单和下载更新包均使用所选线路，切换后重新检查，签名校验仍使用内置公钥。远程更新使用目标电脑上保存的线路。检查期间可以直接切换线路或点击「取消检查」；检查超过 30 秒会退出并提示重试。

### 远程更新其他电脑

已添加的其他电脑同样可以在本机更新。在设置页右上角的电脑选择框中选中那台电脑后，“设置 → 关于与更新”显示的就是那台电脑上的 Pier：版本、更新状态和发布说明（打开页面时那台电脑会重新检查一次），可以“检查更新”并“更新并重启”；选择框中也会标出哪台电脑可以更新到哪个版本。更新时那台电脑上的 Pier 通过它的 Host 收到请求，按上面的流程下载、校验签名、安装并自动重启，本机随后自动重新连接并提示更新结果；那台电脑上正在运行的会话会被中断（有的话会先提醒）。Linux `.deb` / `.rpm` 安装需要有人在那台电脑上输入管理员密码。那台电脑需要先升级到支持远程更新的版本（协议 1.13）；开发版本或未打包的构建无法远程更新。目标 Host 支持协议 1.59 时，页面会显示它保存的更新线路，可切换 GitHub 直连、预置镜像或自定义 HTTPS 镜像；保存后那台电脑立即重新检查，重新连接后仍使用该线路。旧版 Host 会提示升级。自动检查开关在这里仍为只读。调试界面时可用 `bun run faux-host --remote --demo-updates` 起一个带模拟更新器的 Host，与另一个 faux Host 配对后在设置中选中那台 Host 演示整个流程。

**Linux 单文件后台服务**也可以通过这里检查并更新：目标电脑需要先安装包含此功能的版本，并以 `pier install` 安装、由 systemd 托管运行（用户服务或 root 系统服务）。Host 从 GitHub 获取最新正式版，下载对应架构的完整单文件，校验 Release 的 SHA-256 与程序版本，再由独立 systemd 临时任务停止旧服务、替换、重启；新服务启动失败会恢复旧程序。下载进度与失败原因会显示在那台电脑的“关于与更新”页面中，更新或回滚后自动重连。配置、配对和会话数据保留，但正在运行的会话会中断。后台服务默认直连 GitHub，可在远程页面选择线路；它将线路存入服务状态目录的 `updater.json`。使用镜像时通过该线路获取版本清单及程序，安装前需要能连接 `api.github.com`，以独立核对最新正式版及其发布文件的 SHA-256。命令行 `pier update --mirror` 单独选线。后台服务更新不支持断点续传。便携运行、手动 `pier run`、终端临时 Host、无 systemd 或单文件内置桌面模式仍需手动更新，界面会给出原因。旧版单文件需先通过 SSH 执行一次 `pier update` 升级到包含此功能的版本。

### Linux 单文件

服务器上推荐用 README 中的[一键安装脚本](../README.md#linux-一键安装)下载、校验并安装；以下是单文件本身的用法，手动下载时同样适用。

Linux x86_64 / arm64 使用同一个 `pier` 单文件，包含桌面界面、后台服务和 CLI。不带参数运行时检测 `DISPLAY` / `WAYLAND_DISPLAY`：有图形桌面就打开 Pier 界面；没有图形桌面时，在终端中打开 CLI，不在终端中（脚本、`nohup`）则运行服务。从 [GitHub Release](https://github.com/yiranxiaohui/Pier/releases/latest) 下载 `pier-v<版本>-linux-x64` 或 `pier-v<版本>-linux-arm64`，改名为 `pier` 后直接运行：

```bash
chmod +x pier
./pier                    # 图形桌面打开界面；终端中打开 CLI
./pier desktop            # 显式打开界面（也支持 --desktop）
./pier run                # 显式运行服务（也支持 --headless）
./pier cli                # 只连接正在运行的服务，不会启动服务
```

在终端中直接运行 `pier` 时，CLI 连接同一状态目录中正在运行的服务（`pier install` 安装的服务、桌面版或 `pier run`）；没有时在后台为这个终端启动一个服务，退出 CLI（`/quit`、Ctrl+C 或关闭终端）时一并停止，日志写入状态目录（默认 `~/.pier`）的 `logs/cli-host.log`。需要退出终端后继续运行时，使用 `pier install` 或 `pier run`。在 CLI 中依次输入 `/remote on`、`/pair`；手机 App 点「添加电脑」扫描终端中的二维码，也可粘贴配对链接，然后在 CLI 输入 `/pair yes` 确认。二维码保留完整留白边框；终端太窄时会提示所需列数，可拉宽窗口或缩小字体后重新输入 `/pair`，高度不够时可向上滚动查看。输出重定向到文件或管道时只显示链接。单文件包含运行时、CLI 及桌面 AppImage，无需另外下载 Host、安装 Node、Bun 或编译工具。pi 不在其中：pi 会话使用这台电脑上你自己安装的 pi（见「Agent → pi」）。服务模式不加载 GTK / WebKit，不需要图形桌面；界面模式自动解包运行内置 AppImage，无需 FUSE，仍需系统具有可用的图形会话及 AppImage 所需基础运行库。资源首次使用时准备到 Pier 自己的状态目录，之后复用；服务模式不会解包界面。Release 中的 `SHA256SUMS.txt` 可用于核对下载文件。

CLI 启动时显示连接的主机、Pier 与 pi 版本、工作区和可用的 Agent；输入行上方的分隔线标出工作区、会话、Agent、模型与思考等级和上下文占用，输入 `/` 时实时列出匹配的命令及说明，按 Tab 有多个候选时也列在输入行上方；列出命令或候选时可用 ↑/↓ 选择（`❯` 标出），按 Tab 或 Enter 填入输入行，选中的命令无需其他参数时 Enter 直接执行，Esc 取消选择。`/agents`、`/sessions`、`/models`、`/ws`、`/fork` 以及不带参数的 `/handoff`、 `/open`、`/model`、`/thinking`、`/ws use`、`/revoke` 会打开可用 ↑/↓ 选择、输入文字筛选的列表，Enter 执行对应操作（如 `/agents` 用选中的 Agent 新建会话），Esc 取消；`/agents` 等列表命令按 Esc 时改为打印编号列表。Agent 提出选择题时，`/answer` 不带参数也可用方向键选择。回复以 `●` 开头，按终端宽度折行并渲染 Markdown（标题、粗体、行内代码、列表、引用、代码块、表格）；工具调用显示为 `● bash(ls -la)`，下方 `⎿` 预览输出的前几行，编辑文件时显示带颜色的增删行。Agent 运行时显示动画、耗时和排队数，按 Esc 或 Ctrl+C 中断；Ctrl+C 也会清空已输入的内容，在空行上连按两次退出。审批、提问与配对请求以带边框的卡片显示。颜色遵循 `NO_COLOR` / `FORCE_COLOR`；输出重定向到管道或文件时不使用颜色、动画和 Markdown 渲染，逐行输出结果。

需要后台服务、开机启动和命令行更新时，让二进制自己安装。`install` 安装的是无界面的服务；平时使用桌面界面无需执行：

```bash
./pier install                 # 普通账号安装用户服务；root 安装系统服务
./pier install --user          # 显式选择用户服务
./pier install --no-start      # 只安装、不启动；没有 systemd manager 时也可使用
```

普通账号安装到 `~/.local/share/pier`，命令放在 `~/.local/bin`，配置为 systemd 用户服务 `pier.service`；root 安装到 `/opt/pier`，命令放在 `/usr/local/bin`，配置为系统服务 `pier.service`。服务安装后自动启用并启动。普通账号要在退出 SSH 后继续运行并在开机时启动，需要管理员执行 `sudo loginctl enable-linger "$USER"`。若 `~/.local/bin` 尚未在 PATH 中，请使用命令的绝对路径或将它加入 PATH。

```bash
pier status                   # 服务状态
pier logs                     # 实时日志
pier                          # 打开 CLI：配置工作区、远程访问和配对（同 pier cli）
# 在 CLI 中依次输入 /remote on、/pair；手机扫码或客户端粘贴链接后输入 /pair yes
pier update                   # 更新到最新正式版
pier stop                     # 停止服务
pier start                    # 启动服务
pier uninstall                # 停止并移除服务、命令和程序，保留 ~/.pier
pier uninstall --purge        # 另行删除该安装使用的 Pier 配置、配对、定时任务等状态
```

**命令补全（bash）**：`pier completion bash` 输出 bash 补全脚本，补全子命令和它们的选项（`--pier-dir`、`--agent-dir` 后补全目录）。在当前 shell 中执行 `source <(pier completion bash)` 即可使用；写入 `~/.bashrc` 后每个新 shell 都会加载，装有 bash-completion 时也可以保存为 `~/.local/share/bash-completion/completions/pier`。`pier cli` 内部的斜杠命令补全不需要这一步。

```bash
echo 'source <(pier completion bash)' >> ~/.bashrc
```

卸载不会删除项目文件，也不会删除共享的 `~/.pi`、`~/.claude`、`~/.codex` 或公共安装的 Claude Code / Codex。重新安装会沿用保留的 Pier 状态。同一状态目录不能同时用于正在运行的桌面 Host 和独立 Host；安装、卸载会拒绝处理仍在运行的实例。

指定版本或仅安装、不启动：

```bash
pier update --version v0.2.60
pier update --no-start
pier update --mirror ghfast    # 跳过选线菜单，固定经 GHFast 下载；也可用 github、gh-proxy、ghproxy、auto 或自定义 https:// 前缀
pier update --force            # 已是该版本时也重新安装
```

`pier update` 的下载线路与安装脚本一致。在终端中运行且没有指定 `--mirror` 时，先列出 GitHub、GHFast、GH-Proxy、GHProxy 供输入编号选择（直接回车用默认项：GitHub 能连通时为 GitHub，否则为 GHFast），也可以粘贴自定义的 `https://` 加速前缀，或输入 `a` 改用自动选线；选好的线路固定使用，失败时在这条线路上重试。下载中按 `s` 重新选择线路（回车为下一条），并从已下载的位置接着下载；Ctrl+C 取消，不改动已安装的版本。`--mirror github|ghfast|gh-proxy|ghproxy|<https 前缀>`（或环境变量 `PIER_MIRROR`）跳过菜单、固定线路；`--mirror auto` 或没有终端时自动选线：GitHub 直连足够快（2 MB/s 以上）时直接使用，否则同时测速各条加速线路，从最快的开始，某条线路断开、20 秒内没有响应或连续 20 秒低于 100 KB/s 时自动换下一条并接着下载。校验和始终优先直接从 GitHub 获取，GitHub 无法访问时才经加速线路获取并给出提示；终端中显示下载进度、速度和当前线路。已是目标版本时直接退出（`--force` 重新安装）。下载暂存在 `~/.cache`（或 `XDG_CACHE_HOME`）中，完成后删除。

内置更新命令下载对应架构的单文件，并校验 Release 的 SHA-256 和版本后替换，启动失败时恢复上一版。可用 `PIER_PREFIX` 自定义安装前缀、`PIER_DIR` 自定义 Pier 状态目录；更新和卸载会沿用安装时保存的路径。`PIER_HOST_PREFIX` / `PIER_HOST_STATE_DIR` 继续兼容。直接运行时无需 systemd；不安装的便携副本停机后删除该文件即可。服务模式支持 Agent 会话、工作区、文件 / Git、交互终端、定时任务和远程访问；已配对的电脑和手机可以在这台服务器上打开终端（Linux / macOS，0.2.66 起）。由 systemd 托管的单文件后台服务支持在已配对电脑的设置中选中它，从“关于与更新”远程更新。单文件内置桌面模式仍提示通过 `pier update`（已安装，先退出界面）或下载新文件替换（便携运行）更新整个程序；独立的桌面安装包仍支持应用内更新。切换到桌面模式前先用 `pier stop` 停止同一状态目录的后台服务。

Linux 单文件统一以 `pier-v<版本>-linux-<架构>` 发布。v0.2.57 是最后一个附带旧名 `pier-host-*` 兼容单文件和 `.tar.gz` 压缩包的版本。v0.2.56 及更早的单文件安装，先运行一次 `pier-host update --version v0.2.57` 过渡，之后的 `update` 会自动下载新名称的单文件；升级时保留原安装目录、`pier-host.service` 和配置，运行新版 `install` 或再次 `update` 后补充 `pier` 命令。通过脚本安装的压缩包版本最多更新到 v0.2.57；改用单文件时，先用旧 `pier-host uninstall` 卸载（默认保留数据），再执行新单文件的 `install`，`pier-host update` 遇到新版本时会给出具体命令。

### 平台说明

**Linux NVIDIA 显卡兼容**：桌面端启动时检测 NVIDIA 显卡，自动设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`，避免 WebKitGTK 在 DGX Spark（GB10）等设备上因 `Failed to create GBM buffer` / `DRM_IOCTL_MODE_CREATE_DUMB failed` 显示白屏。已显式设置该环境变量时保留原值。旧版 AppImage 可用 `WEBKIT_DISABLE_DMABUF_RENDERER=1 ./pier-desktop-*.AppImage` 启动（请将文件名替换为实际下载的文件），`.deb` 安装后可用 `WEBKIT_DISABLE_DMABUF_RENDERER=1 pier` 启动。使用当前桌面用户运行，无需 `sudo`。

**Windows 上启动较慢**：pi 由一千多个小文件组成，Microsoft Defender 会在读取时逐个扫描还没扫描过的文件，扫描结果也不会一直保留，所以开机后（或隔一段时间）第一次打开 Pier 时加载 pi 可能要好几秒到十几秒，紧接着再打开会快很多。加载期间窗口照常显示工作区，pi 的会话列表稍后出现；「设置 → 日志」中的 `listening on … after … ms` 和 `loaded pi … in … ms` 两行分别记录 Host 自身启动和加载 pi 的耗时。开启「设置 → 常规 → 开机自启」后，Pier 在登录时就在托盘中启动并加载 pi，打开窗口时无需再等。也可以把 pi 所在的目录（日志中 `loaded pi … from` 之后的路径所在的 `node_modules`）加入 Defender 的排除项，但这样 Defender 也不再检查这些文件，请自行权衡。

**Windows 安装程序语言**：NSIS 安装 / 卸载程序内置英文、简体中文和繁体中文（`bundle.windows.nsis.languages`），按 Windows 的界面语言自动选择，不弹出语言选择框；系统语言不在列表中时使用英文。

**macOS 文件对话框语言**：文件与目录选择窗口的系统按钮、搜索框和侧栏按 macOS 首选语言显示，支持英文、简体中文和繁体中文；如果在「系统设置 → 通用 → 语言与地区 → 应用程序」中为 Pier 单独指定了语言，则以该设置为准。更改语言后，需要从托盘或「设置 → 常规 → 退出 Pier」完整退出并重新打开；关闭窗口只会隐藏到托盘。

**macOS 首次打开**：安装包目前只做了本机签名（ad-hoc，`bundle.macOS.signingIdentity: "-"`），没有 Apple Developer ID 签名和公证。从浏览器下载后第一次打开时，macOS 会提示“无法验证开发者”（或“Apple 无法检查其是否包含恶意软件”）：把 Pier 拖进「应用程序」，双击打开一次后到「系统设置 → 隐私与安全性」底部点「仍要打开」并确认即可，之后正常启动；应用内自动更新不会再触发该提示。v0.2.2 及更早的安装包完全未签名，macOS 会误报“已损坏，无法打开”，这时在终端执行 `xattr -dr com.apple.quarantine /Applications/Pier.app` 后再打开（仍不行时再执行 `codesign --force --deep --sign - /Applications/Pier.app`）。

## 手机与其他电脑

### 手机端

安装入口：[Android APK](../README.md#android) · [iOS / iPadOS 自行签名构建](../README.md#ios--ipados)。Android 已有签名发行包；iOS 暂无公开 TestFlight / App Store 发行，不要下载来源不明的 IPA。手机是电脑上 Agent 的远程客户端，需要至少一台已运行 Pier 的电脑。

手机端使用「暖墨」配色，浅色为暖白底配墨黑字，深色为暖石墨底配象牙白字。默认跟随系统。你可以从首页右上角进入「设置 → 外观」，选择「跟随系统」「浅色」或「深色」。这台设备会记住你的选择。

手机 App 通过加密通道连接电脑上的 Host，需要先在桌面端「远程主机 → 本机 → 连接管理」中开启远程访问并扫码配对（原理见 [security.md](security.md)）。手机上也可以添加工作区：在电脑的页面右上角点「+」，浏览电脑上的目录（或直接输入绝对路径）并选择一个即可；点工作区的名称可以修改它的工具审批策略，或把它从 Pier 中移除（不删除任何文件）；会话中点顶部的审批模式标签（或右上角「⋯」）也能直接切换。电脑上的 Pier 需支持协议 1.10。电脑的 IP 变了时不用重新配对：在首页长按那台电脑选「修改连接地址」，或在它的页面右上角点「地址」（连不上时连接提示中也有「修改地址」），填入新地址即可；配对时固定的密钥不变，新地址上如果是另一台电脑，连接会被拒绝。

会话里连续成功的终端命令会合并成一条记录，显示数量和最后一条命令的摘要。点「已执行 … 条命令」打开列表，再点一行查看原始命令和输出。执行中、待审批、失败或中断的命令会单独显示。

桌面端的大部分工具在手机上也能用（电脑上的 Pier 版本较旧时，对应入口会隐藏）：

- **主机状态**：电脑页面顶部每 3 秒刷新一次 CPU、内存、磁盘占用与网络速率（协议 1.12）。
- **工作区文件**：点工作区卡片上的文件夹图标（或工作区设置、会话的「⋯」中的「工作区文件」）浏览目录，预览文本和图片、编辑并保存文本文件，新建文件或文件夹，从手机的文件或相册上传，下载到手机上选定的文件夹，长按可以复制路径或删除（浏览需要协议 1.7，编辑与删除 1.11，上传下载 1.21，新建文件与文件夹 1.40）。
- **终端**：电脑页面的「终端」或工作区中的「在这里打开终端」在那台电脑上启动 shell（协议 1.18；那台电脑运行桌面端，或者运行 0.2.66 起 Linux / macOS 上的后台服务、`pier run` 或 `pier` CLI；Windows 上需要桌面端）。手机用 `@xterm/headless` 解析输出（颜色、光标、全屏程序），底部是输入行和 Ctrl / Esc / Tab / 方向键等按键栏。终端属于当前连接，断线或 App 切到后台被系统断开时会结束。
- **pi 扩展**：安装、更新、移除扩展包，启用或停用扩展、技能、提示词模板与主题；从工作区设置进入时还包括该工作区的项目设置（协议 1.10）。
- **附件**：会话输入框的回形针可以从相册附图，或从手机的文件中选择文件上传给 Agent，见「[发送文件给 Agent](#发送文件给-agent)」。
- **用量统计**：首页右上角的柱状图按钮汇总所有已配对电脑上各 Agent 的 token 用量，可按时间、电脑和 Agent 筛选（协议 1.68，见「[用量统计](#用量统计)」）。
- **会话**：顶部的上下文标签显示最近一次请求占上下文上限（未设置时为模型窗口）的比例，右上角「⋯」中有上下文、累计 token、费用与缓存命中率，点其中的上下文设置可以修改模型窗口或 Hermes 的会话上限（见「[上下文上限](#上下文上限)」），以及重命名、压缩上下文（可填写摘要要点）、从历史消息分叉、切换 Agent（见「[用其他 Agent 继续](#用其他-agent-继续)」）、归档、关闭和删除。

设备管理与远程访问只能在电脑本机上操作（协议中的 🔒 方法），配对新设备在电脑本机或已配对的桌面端上操作（见「[为其他电脑配对新设备](#为其他电脑配对新设备)」）；服务商登录、模型配置、账号管理以及 pi / Claude Code / Codex 的配置文件编辑暂时只在桌面端提供。

**手机端自动更新（Android）**：正式版 APK 启动后几秒以及之后回到前台时（最多每 6 小时一次）检查 GitHub 上最新正式版的 `latest-android.json`（可在“设置 → 软件更新”中关闭）。发现新版本时首页顶部出现提示，可以直接“下载并安装”或忽略这个版本；“设置 → 软件更新”中显示发布说明与下载进度，并可在“更新线路”选择 GitHub 直连、与桌面端相同的三条预置加速线路或自定义 HTTPS 加速地址（同样支持在加速地址后附加完整 GitHub 链接的服务）；检查清单与下载 APK 使用相同线路，设置会被保存，切换后重新检查更新。检查期间可以直接切换线路或点击「取消检查」；检查超过 30 秒会退出并提示重试，关闭自动检查也会取消当前检查。下载时通知栏会显示版本、百分比、已下载大小与系统进度条；通知静音并在原位刷新，点击可返回“设置 → 软件更新”。Android 13 及以上在首次下载时请求通知权限，拒绝后仍可在 App 内查看进度并正常更新；取消下载会清除通知，下载或安装失败会显示重试提示。后台下载完成并校验后保留安装提示，回到 App 点击“安装”继续。APK 下载到 App 的缓存目录后先核对大小与 MD5（由原生代码计算），再交给系统安装程序；Android 在安装时校验 APK 签名，并且只允许用同一把 Pier 发布密钥签名的安装包覆盖已安装的 App。安装需要用户在系统界面中确认，首次更新时还要允许 Pier“安装未知应用”（App 为此声明了 `REQUEST_INSTALL_PACKAGES` 权限）。更新保留已配对的电脑。开发构建、iOS 与 Web 版不支持应用内更新；这个功能之前的版本需要手动安装一次新版 APK。

### 添加其他电脑

桌面左侧主导航的「远程主机」位于定时任务下方。选中一台电脑后，「Shell 终端」可以在这台电脑上创建交互式 Shell，并切换或关闭终端标签。切换主机或页面会保留仍连接的 Shell。在 Shell 终端和右侧面板的终端中右键，可以复制选中的文字、粘贴、全选和清屏；Windows 上也可以按 Ctrl+C 复制选中的文字（没有选中文字时 Ctrl+C 仍是中断）、Ctrl+V 粘贴，Linux 上用 Ctrl+Shift+C / V，macOS 上用 ⌘C / ⌘V。「文件」是这台电脑的文件管理器：默认打开主目录，可以进入文件夹（包括指向其他位置的符号链接）、返回上一级或输入绝对路径，按名称、大小或修改时间排序，显示或隐藏以 `.` 开头的隐藏文件。双击文件可预览文本和图片，文本文件可以直接编辑保存（文件在打开后被其他程序修改时会先提醒）。工具栏和右键菜单可以新建文件或文件夹（名称可带子目录）、重命名（F2）、复制 / 剪切后粘贴到这台电脑的任意文件夹（同名时可跳过、替换文件或改名）、永久删除（Delete 或 ⌘⌫，删除前确认，不进入废纸篓）、复制路径或名称、在当前目录打开 Shell 终端，本机还可以在访达 / 资源管理器中显示；把选中的项目拖到文件夹上即可移动。上传可以选择本地文件或文件夹，也可以直接拖入列表（拖到文件夹上则上传到该文件夹），文件可单个或批量下载，下方列出上传、下载、复制和移动的进度。Shift / Ctrl（⌘）+ 单击多选，方向键移动选择，Enter 打开，Backspace 返回上一级，Ctrl（⌘）+A / C / X / V 全选、复制、剪切和粘贴，Esc 清除选择与剪贴板。浏览、上传和下载需要那台电脑的 Host 协议 1.57，其余操作需要 1.58（更新那台电脑上的 Pier）；协议 1.21 起的旧 Host 可以在此选择工作区，在工作区内管理文件。复制和移动只在同一台电脑内进行，跨电脑请先下载再上传。「连接管理」可编辑所选主机的连接地址或移除配对记录；选择本机可配置监听、中继和设备配对，选择其他电脑时也可以为它配对新设备（见下文）。

每台电脑都是一个节点。桌面端可以添加其他电脑：粘贴那台电脑的配对链接，或通过 SSH 登录 Linux 电脑后自动安装 Pier 并配对。那台电脑的工作区和会话与本机的一起列在侧边栏中，可以直接查看和驱动那台电脑上的 Agent，并管理它的工作区（配对即完全信任）。

打开**消息多的会话**时，桌面端先加载最近约 48 条 Codex 消息，其他 Agent 约 120 条。向上滚动接近顶部时自动加载更早的一段，也可以点「加载更早的消息」。加载时保留阅读位置，较大的图片在滚动到附近时才从会话所在的电脑读取。底部的 token 用量和费用仍按整个会话统计。本机的会话同样如此，其他电脑上的会话（尤其经中继连接时）差别最明显。需要会话所在电脑的 Host 支持协议 1.85，旧版本仍会一次加载整个会话。

**恢复 Codex 会话时**，桌面端会尽量先显示最近 3 轮的文字预览，较长的内容可能截短。看到「正在恢复会话…」时可以输入草稿。恢复后可以发送或编辑消息，查看图片、工具调用和更早的消息。模型列表在后台加载，不影响继续对话。预览需要桌面端和会话所在电脑的 Host 都支持协议 1.88。若 Codex 暂时读不到摘要，桌面端会等会话恢复后显示消息。

**通过 SSH 添加 Linux 电脑**：在「添加电脑 → 通过 SSH 添加」中填写主机、端口、用户名，用密码或密钥（私钥文件；留空时使用 SSH agent 与 `~/.ssh` 中的默认密钥）登录。本机的 Pier 会登录那台 Linux 电脑（x86_64 / arm64）：没有 Pier 时安装与本机相同版本的 `pier` 后台服务（普通账号为用户服务，root 为系统服务），已安装的旧版服务会升级，已停止的服务会启动，已在运行的 Pier（包括桌面版和手动 `pier run`）保持不变；随后开启它的局域网访问，生成配对链接并只接受本机的密钥，无需在那台电脑上确认。安装文件优先直接复制本机的 Linux 单文件（同架构时），否则由那台电脑从 GitHub Release 下载（沿用「关于与更新」中的更新线路），它无法下载时由本机下载后经 SSH 上传，并按 Release 的 `SHA256SUMS.txt` 校验；装好后删除临时文件。本机已开启中继时，默认把同一个中继（包括访问令牌）配置到那台没有中继的电脑上，直连不通时经中继连接；配对时还会先尝试 SSH 使用的地址。首次连接会显示服务器的 SSH 密钥指纹供核对，确认后记在 `~/.pier/ssh_known_hosts`（也认 `~/.ssh/known_hosts`，记录的密钥不一致时拒绝连接）。密码与私钥只用于这次登录，不保存、不写日志；普通账号未开启 linger 时 Pier 会尝试 `loginctl enable-linger`（用密码登录时也会尝试 `sudo`），仍失败则提示管理员手动开启，否则退出 SSH 后服务可能停止。没有 systemd 的系统（例如容器）中 Pier 在后台运行，但重启后不会自动启动。需要两端都是支持该功能的版本：本机的 Host 协议 1.49+，安装到那台电脑的 Release 需包含 `pier cli --ssh-pair`。

配对过的其他电脑保存在 `peers.json`（0600）中；桌面界面经本地 Gateway 的 `/peer/<id>` 连接它们，由 Host 用自己的密钥完成加密握手（见 [security.md](security.md) §4.4）。那台电脑的 IP 变了时，在「远程主机 → 选择目标主机 → 连接管理」中点「编辑」修改它的地址即可，无需重新配对（省略端口时沿用原来的端口）。

#### 为其他电脑配对新设备

要让手机或另一台电脑连接已添加的电脑（例如机房里的 Linux 服务器），不必到那台电脑前操作：在「远程主机 → 选择那台电脑 → 连接管理 → 配对新设备」点「生成配对码」，桌面端在那台电脑上生成配对码并显示二维码和配对链接。手机用 Pier App「添加电脑」扫码，另一台电脑在它的 Pier 中「添加电脑」并粘贴链接；新设备连上那台电脑后，这里弹出「允许新设备连接 <那台电脑>？」，核对设备名和指纹后允许即可。配对码 5 分钟内有效，只能使用一次；在那台电脑上重新生成配对码、关闭 Pier 或与它断开连接后失效。那台电脑本机的 Pier 窗口（或在那里运行的 `pier` CLI）也会收到同一个确认请求，并注明配对码由哪台电脑生成，先回复的一方生效；它的「连接管理」会显示有其他电脑正在为它配对新设备，可以取消。新设备配对的是那台电脑本身，与本机无关；移除它仍需在那台电脑上操作。那台电脑需要先开启局域网访问或中继，并更新到支持该功能的版本（协议 1.84），旧版本会提示在那台电脑上操作。由于已配对的电脑本来就能在那台电脑上运行命令（例如打开终端运行 `pier`），这并不扩大已配对设备的权限，详见 [security.md](security.md) §4.4。

### 设置其他电脑上的 Pier

添加了其他电脑后，设置页右上角会出现「设置哪台电脑上的 Pier」选择框。切换到另一台电脑时，桌面端通过加密通道读取（同步）那台电脑的设置，所有设置页都会跟随所选电脑。「常规」「账号管理」「工作区」「Skills 与 MCP」「Agent 配置」（包括 pi 的模型与服务商、扩展）「关于与更新」显示那台电脑上的 Pier，支持修改的项目直接保存在那里（凭据、自定义接口、默认模型、扩展包、`settings.json` 都保存在那台电脑上）；点击选择框旁或页面顶部的「同步」可随时重新读取。「关于与更新」显示那台电脑上的 Pier 版本并可远程检查、安装更新；「远程主机 → 选择目标主机 → 连接管理」只读显示那台电脑的局域网监听、中继 / P2P、已配对设备与其他电脑列表，每 3 秒刷新；网络修改和设备移除仍需在那台电脑上操作，配对新设备可以在这里进行（协议 1.84，见「为其他电脑配对新设备」）。「日志」每 2 秒读取那台 Host 本次启动后保留的最近诊断日志，可复制，不会显示或重启本机 Host；这两页需要目标 Host 协议 1.55+，旧版本会提示更新。工作区也仅列出所选电脑的目录。外观和语音输入属于当前操作设备，仍明确标注只对本机生效。浏览器授权会回到浏览器所在电脑的回环地址：「Agent 配置 → pi → 模型与服务商」中的云链API 浏览器登录只能用于本机；个人中心的浏览器登录在设置其他电脑时由本机代收回调并转交给那台电脑（那台电脑需要协议 1.28 或更高，更旧的版本请用账号密码或访问令牌登录，或填写 API Key），登录状态保存在那台电脑上。那台电脑需要协议 1.10 或更高（pi 配置需要 1.15，Claude Code 与 Codex 配置需要 1.23，OpenCode 配置需要 1.62），版本过旧时页面会提示先更新它。

### 中继与 P2P 直连

在一台有公网 IP 的服务器上部署 [Pier Relay](../apps/relay/README.md)（Docker 镜像，放在 TLS 反向代理后，并开放 UDP 3478 供 STUN），然后在桌面「远程主机 → 本机 → 连接管理 → 中继服务器」填写 `wss://` 地址和访问令牌（私有模式；在中继的网页管理后台注册账号后创建）。中继在线后，新的配对二维码会带上中继地址；手机和其他电脑先尝试直连地址，连不上再经中继，连上后自动尝试 WebRTC 打洞，成功则切换到 P2P 直连（界面无感，设备列表显示「P2P 直连」），失败继续经中继。已配对的手机可以在「修改连接地址」中补上中继地址。调试：`bun run relay -- --mode open --stun-port 3478` 起一个本地中继，`bun run faux-host --relay ws://127.0.0.1:7480` 注册到它。

远程访问相关的命令行参数：`--no-remote`（本次运行不开启远程访问）、`--remote-port <n>`、`--remote-address <host:port>`（写进配对二维码的地址，可重复，例如 Tailscale 域名）、`--no-mdns`、`--relay <url>`（本次运行注册到这个中继，令牌取 `PIER_RELAY_TOKEN`）、`--no-p2p`。

## Agent

### pi

pi 不再内置在 Pier 中，也不再由 Pier 固定版本：和 Claude Code、Codex 一样，Pier 使用这台电脑上你自己安装的 pi，版本由你管理。Pier Host 启动后从这份安装加载 pi，与终端里的 `pi` 共用会话、模型与凭据、扩展、技能和 `~/.pi/agent/settings.json`。Pier 需要 pi 1.5.2 或更新的版本。Host 不等 pi 加载完就开始工作：窗口先显示工作区，侧边栏状态显示「正在加载 pi…」，pi 的会话列表在加载完成后出现。

- **安装**：在「设置 → Agent 配置 → pi → 安装与更新」点击「安装」，Pier 会在所选电脑上运行 pi 的官方安装程序（从 pi.dev 下载），在 `~/.local/bin`（Windows 为 `%USERPROFILE%\.pi\agent\bin`）建立 `pi` 命令并把该目录加入用户 `PATH`，重新打开终端即可运行 `pi`；安装完成后无需重启 Pier，pi 会话立即可用。也可以自己在终端安装：`curl -fsSL https://pi.dev/install.sh | sh`（Windows：`powershell -c "irm https://pi.dev/install.ps1 | iex"`）或 `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`，Pier 会自动找到它。pi 需要 Node.js 22.19 或更新版本及 npm；Pier 的安装程序在没有终端的环境中运行，不会代为安装 Node.js。点击「安装」时 Pier 先检查所选电脑上的 Node.js 与 npm，缺少或版本过旧时不运行安装程序，而是说明缺什么，并提供「复制安装命令」（Windows 为 `winget install OpenJS.NodeJS.LTS`，装有 Homebrew 的 macOS 为 `brew install node`）和 nodejs.org 下载页。装好 Node.js 后直接再点「安装」即可：每次安装前 Pier 都会重新读取用户的 `PATH`（Windows 读取系统与用户环境变量，macOS / Linux 的桌面端和远程电脑上的 Pier 服务重新询问登录 shell，所以用 nvm、fnm 等装的 Node.js 也能找到），无需重启 Pier。「下载线路」可选官方或 npmmirror 国内镜像（npm 从 registry.npmmirror.com 下载 pi 的包）。
- **更新**：pi 自己管理更新，在终端运行 `pi update`，或在同一页面点击「更新到最新版本」（Pier 会运行 `pi update`）。Pier Host 继续使用启动时加载的 pi，重启 Host 后才使用新版本；页面会提示已安装的新版本，本机可直接点「重启 Host」。同一页面的「后台自动更新」默认开启：Pier 运行时每六小时向 pi.dev 查询一次，有新的正式版时用上次手动安装的下载线路运行 `pi update`，同样在重启 Host 后生效；关闭开关会取消正在进行的检查，已开始的 `pi update` 会运行完。没有安装 pi 时不会自动安装。pi 在 Windows 上只能自己更新官方安装程序、npm 和 pnpm 装的 pi：用 bun 全局安装的 pi 不在后台更新，点「更新到最新版本」失败时 Pier 会给出 `bun add -g @earendil-works/pi-coding-agent@latest` 命令，或者卸载后改用官方安装程序。
- **找不到 pi 时**：新建会话的 Agent 选择框中 pi 标为「安装」，点击打开安装页；「Agent 配置 → pi」下的「模型与服务商」与「扩展」同样提示先安装 pi。pi 的会话文件仍保留在 `~/.pi/agent/sessions`，装好 pi 后重新出现。Pier 依次查找 `PIER_PI_PATH`（`pi` 命令或 pi 的包目录）、`PATH` 和常见安装目录中的 `pi`、pi 官方安装程序的默认位置；npm、bun、pnpm 全局安装与 Nix 安装都能识别（包括 bun 在 Windows 上生成的 `pi.exe` + `pi.bunx` 启动器）。pi 官方发布的单文件二进制无法被 Pier 加载，请改用安装程序或 npm 安装。找到的 `pi` 无法使用时（例如单文件二进制，或 `bun remove -g` 后残留的启动器），页面说明原因，「安装」会运行官方安装程序装一份 Pier 能用的 pi，而不是让那个 `pi` 更新自己；`PIER_PI_PATH` 指定的 pi 无法使用时则提示修改这个环境变量。
- **响应中断时自动重试**：模型响应发到一半停住、连接却没有断开（例如路由器 PPPoE 重拨换了公网 IP，代理隧道被留在原地）时，pi 会话不会一直停在「运行中」：和终端里的 `pi` 一样，响应超过 `httpIdleTimeoutMs`（「设置 → Agent 配置 → pi → 网络与重试」中的「HTTP 空闲超时」，默认 5 分钟，0 为不限制）没有新数据就判为超时，并按 `retry` 设置自动重试这一轮；超时记录在「设置 → 日志」中。

### Claude Code 与 Codex

**后台自动更新**默认开启。在「设置 → Agent 配置 → Claude Code / Codex / pi / OpenCode → 安装与更新」可为所选电脑上的每个 Agent 单独关闭。Host 启动一分钟后检查一次，之后每六小时检查一次，客户端离线时照常运行。发现已安装的 Agent 有更新的正式版时，Host 会沿用上次手动安装的下载线路（初始为官方），校验后发布到用户级公共命令目录。通过系统包管理器安装的 CLI 也可被检测到，更新后的公共命令优先供 Pier 和新终端使用。显式指定 `PIER_CLAUDE_PATH`、`PIER_CODEX_PATH` 或 `PIER_OPENCODE_PATH` 的 Agent 跳过后台更新。关闭后仍可手动更新。pi 与 OpenCode 的后台更新方式见下文。

**应用内安装与更新**：在「设置 → Agent 配置 → Claude Code / Codex → 安装与更新」点击「安装」或「更新到最新版本」，Pier 会下载官方最新原生程序、核对 SHA-256 并验证版本，无需访问官网下载安装包，也不需要先装 Node.js。支持 Windows、macOS、Linux 的 x64 / arm64，在选择其他电脑的设置时会安装到那台电脑上（需要协议 1.32）。「下载线路」可为每台电脑分别选择：Claude Code 支持官方（downloads.claude.ai）与 npmmirror 国内镜像，Codex 支持 GitHub 直连与 GHFast / GH-Proxy / GHProxy 加速；版本和 SHA-256 校验值仍从官方获取（需要协议 1.50）。下载缓慢时换一条线路，再点「切换线路重新下载」即可中止当前下载并按新线路重新开始。页面显示当前版本、下载进度和失败原因；断开客户端连接不会中止安装，重新打开页面可继续查看。Claude Code 的公共命令安装在 `~/.local/bin`（Windows 为 `%USERPROFILE%\.local\bin`），程序保存在 `~/.local/share/claude/versions`。Codex 安装在 Codex 官方安装脚本（`install.sh` / `install.ps1`）使用的位置，与官方安装完全相同：发行包按版本保存在 `~/.codex/packages/standalone/releases/<版本>-<平台>`（设置了 `CODEX_HOME` 时在它下面），`current` 指向所选版本（Windows 上是目录联接 junction，不需要管理员权限），公共命令在 Unix 上是指向 `current/bin/codex` 的 `~/.local/bin/codex`，在 Windows 上是命令目录 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`（指向 `current\bin` 的联接）。Codex 因此把它认作官方独立安装：在终端运行 `codex update`（或接受 Codex 自己的更新提示）会运行官方安装程序，更新的就是这一份；Pier 与官方安装程序使用同一把安装锁（`install.lock`），不会同时改动。官方安装程序装好的 Codex，Pier 也直接沿用并在同一位置更新。Pier v0.3.29 及更早版本把 Codex 装在 `~/.local/share/codex`，Codex 不认识这个位置，`codex update` 会报「Could not detect the Codex installation method」；更新 Pier 后 Host 启动时会把那里正在使用的 Codex 复制到官方位置并改用它（不重新下载；官方位置已有同版本或更新的 Codex 时直接改用那一份），Windows 上同时从用户 `PATH` 去掉旧的 `%USERPROFILE%\.local\share\codex\current\bin`，之后重新打开终端即可。旧目录保留给仍在运行的 Codex，关闭所有 Codex 后可以删除 `~/.local/share/codex`。更早的 Pier 在 Windows 上把 Codex 的 `bin` 复制到 `%USERPROFILE%\.local\bin`，这些副本也会在迁移后删除（找不到同版本的完整发行包时，点「更新到最新版本」即可）。后台自动更新只更新 Pier 或 Codex 官方安装脚本装的 Codex，不会另装一份去覆盖用 npm、Homebrew 等方式安装的 Codex，它们请用各自的方式更新；手动点「安装」或「更新到最新版本」仍会安装到官方位置并放到 `PATH` 前面。安装会更新公共命令入口并把该目录放到用户 `PATH` 前面，重新打开终端后即可运行 `claude` / `codex`，退出 Pier 后仍可使用。Unix 更新 shell 配置（Bash、Zsh、Fish）；Windows 更新用户环境变量。已有配置、凭据和会话继续保留。旧版 `~/.pier/agents`（或 `PIER_DIR/agents`）安装仍可使用，点击「更新到最新版本」即可迁移，即使已是最新版也会迁移。显式设置的 `PIER_CLAUDE_PATH` / `PIER_CODEX_PATH` 仍优先，使用它们时需先移除环境变量才能改用公共安装。下载、验证或替换命令失败时保留旧版，安装成功无需重启 Pier。已有 Codex 会话沿用之前的进程，关闭这些会话后再创建会话使用新版；Windows 若提示程序被占用，请关闭对应 Agent 会话与外部终端中的 Agent 后重试。

安装后，点击主导航的「账号管理」，选择 Codex 或 Claude Code，再点击账号旁的「登录」，用本机浏览器完成官方授权。也可从对应的「Agent 配置」页直接进入「账号管理」。右上角可切换要管理的电脑。原「个人中心」的登录、余额、充值、分组和令牌都在「账号管理 → 云链API」中。

**多个官方账号与独立代理**（协议 1.95）

1. 在桌面端「账号管理」中选择 Codex 或 Claude Code，点击「添加账号」。输入便于识别的名称，可选填该账号专用的代理，例如 `http://127.0.0.1:7890`。普通地址支持无需认证的 HTTP 和 HTTPS 代理，不能带账号、密码、路径或参数。SOCKS5、带认证的代理和订阅可通过下方的 Xray 节点接入。配置远程电脑时，`127.0.0.1` 指那台电脑。
2. 选择「添加并登录」，或点击账号旁的「登录」或「重新登录」。在本机浏览器确认要使用的官方账号，完成授权后回到 Pier，登录状态会自动更新。每个账号都需要单独授权。官方 CLI 报告的登录状态不能代表订阅额度或代理可用性。
3. 在「管理」中修改名称和代理，清空地址即可沿用主机网络。选择「设为默认」后，新建会话默认使用这个账号。桌面端在新建会话时可选其他账号，手机端可以在新建会话的 Agent 列表中直接选账号。多个账号可并行使用，重开和分支会话沿用原账号。已打开的会话如需使用新代理，请关闭再重新打开。
4. 要退出登录，先在「管理」中复制退出命令并在同一台电脑执行。要从 Pier 移除账号，先关闭该账号的会话，再点击「移除」并确认。该账号的历史会话会从列表隐藏。移除保留磁盘上的账号目录，不会自动退出登录。重新添加同名账号会创建新目录。移除默认账号后恢复使用「主机配置」。

「主机配置」保留原来的终端登录、云链API、服务商和中转接口设置，「Agent 配置」中的全局配置文件也对应主机配置。已有定时任务继续使用主机配置。每个新增账号使用独立的 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`，位于 Pier 数据目录的 `accounts/<Agent>/<账号 ID>`，具体目录见「管理」。请保护好这些目录，不要分享或提交到仓库。不同账号仍共享操作系统用户和工作区文件。如项目单独设置了冲突的 API 或服务商，请使用主机配置。

**Xray 代理节点与订阅**（桌面端，协议 1.98）

1. 在「账号管理 → Codex / Claude Code → 代理节点」中管理当前主机的来源。两个 Agent 共用来源，每个账号单独选节点。远程电脑需要更新 Host，导入和转发都在那台电脑上执行。
2. 看到「内置 Xray 26.12.22」就可以直接导入。Windows、macOS、Linux 桌面端和 Linux 单文件 Host 均自带内核。首次使用时，Host 在本机校验并解压到 Pier 数据目录的 `xray/bundled/` 下。无需联网下载内核，也不依赖系统解压工具。通过链接拉取订阅仍需要这台主机能访问订阅地址。
3. 填写便于区分的「来源名称」，选择「订阅地址」并粘贴 HTTP(S) 链接，建议使用 HTTPS。也可选择「粘贴节点」，每行一条分享链接，如 `socks5://127.0.0.1:1080`。支持带认证的 SOCKS5、HTTP(S)、VLESS、VMess、Trojan、Shadowsocks，支持 Base64 和 Clash YAML 的 `proxies`。只导入支持的节点，忽略订阅的规则和分组。插件、旧版 VMess 和不支持的传输会被跳过，TLS 证书校验保持开启。
4. 点击「添加账号」或某账号的「管理」，在「网络代理」选择「Xray 节点」，按名称或协议搜索、选中节点并保存。也可以在这里直接导入。切回「HTTP(S) 或主机网络」并留空即可解除绑定。保存时会检查 Xray 配置，实际连通性取决于节点和网络。
5. 点击「更新订阅」手动拉取。按协议和名称匹配原节点，重名时要求配置也一致。拉取、解析或已绑定节点的配置校验失败时保留旧列表。若更新或移除会导致正在使用的节点消失，请先更换账号绑定并关闭使用它的会话。

启动 Host 前可用 `PIER_XRAY_PATH` 指定自定义可执行文件的绝对路径。指定路径无效时请更正或取消该变量。内置内核与之前手动安装的版本分开存放。旧版或直接从源码运行的 Host 可继续使用已安装的 Xray，缺少时点击「安装 Xray」从 GitHub 下载安装（Linux 需要 `unzip`）。[Xray-core 26.12.22 源码](https://github.com/XTLS/Xray-core/tree/v26.12.22)按 MPL-2.0 授权，许可证随内核保存在同一目录。

Host 只为选用的节点监听 `127.0.0.1` 随机端口，实际连接时启动 Xray。登录命令只含回环地址，运行命令时请保持 Host 在线，重启后重新复制。其他本机进程也能使用此端口。订阅地址和节点凭据以明文保存在主机的 `~/.pier/proxy-sources.json`（Unix 权限 `0600`），请保护此文件和备份。仅导入受信任的来源。降级到协议 1.98 之前的 Host 前请先解除所有 Xray 绑定，旧版无法读取节点引用。

**对话中切换订阅与 API**（桌面端，协议 1.97）

1. 在「账号管理」中添加并登录一个或多个独立的订阅账号，将常用账号设为默认。要使用 API，可在「账号管理 → 云链API」将分组接入对应 Agent，也可以在「Agent 配置」设置自己的接口。每个 Agent 使用主机当前生效的一个 API 配置。
2. 在聊天输入框旁点击账号名，可在本轮结束或停止后换账号。Pier 在同一工作区创建接续会话，保留原会话，带上未发送的草稿。优先转换对话历史，过长的记录会缩短，无法转换时下一条消息会带上交接记录。目标使用自己的登录、代理和默认模型。
3. 在「账号管理 → Codex / Claude Code → 切换策略」勾选允许接续的订阅账号，调整优先级后保存。订阅额度明确耗尽后，Pier 会尝试其他已登录的订阅账号。自动切换和付费 API 均默认关闭。只有核对服务商、开启「备用 API」并保存后，才会将对话、工具输出和工作区上下文交给该接口并按 API 计费。更换接口或分组后要重新确认。工作区接口覆盖了主机配置时不自动切到 API。
4. 自动接续只作用于当前桌面端发起并仍在前台的普通对话，按目标电脑和 Agent 分别保存。普通网络错误、临时限流、手动停止、本轮已调用工具、有排队消息或未发送草稿时不会自动接续。可选在 1、5 或 24 小时后的下一次发送时重试优先账号，默认手动切回。等待期不代表额度已实际恢复。
5. 可设置当天自动 API 会话的美元费用阈值。Pier 按本机当天用量统计在发送前估算，达到阈值或有记录缺少价格时暂停。估算可能与账单不同，单次请求可能超出阈值。需要硬限额时请在服务商设置。其他设备、手动选择的 API 和独立终端不纳入此阈值。

**浏览器引导登录**（协议 1.96）

- 本机或远程都在当前电脑的浏览器中授权，登录状态由所选电脑上的官方 CLI 保存。请确认浏览器当前登录的账号和目标主机，授权期间保持当前账号页打开。离开页面、断开连接、点击「取消登录」或超过 10 分钟都会结束等待。
- 远程 [Codex](https://developers.openai.com/codex/auth/) 会在 Pier 中显示设备码，在官方页面输入该码并确认。如组织禁用了设备码登录，请使用终端方式。只输入自己刚发起的登录所显示的设备码。
- 远程 [Claude Code](https://code.claude.com/docs/en/authentication) 需要本机和远程 Pier 都支持 1.96。本机接收浏览器返回的授权结果，通过已配对连接交给远程 CLI。若本机所需端口被占用，请取消后重试。
- 浏览器没弹出时，点击「重新打开授权页」。如果 CLI 版本不兼容，或设备无法启动引导登录，可在「管理」中复制登录命令，去所选电脑的终端（Windows 用 PowerShell）运行，完成后刷新登录状态。协议 1.95 的主机仍在账号旁显示复制按钮。

账号代理仅用于该账号的 CLI 登录及官方会话，浏览器授权页沿用浏览器自己的网络设置。Agent 启动的工具也可能继承代理变量。回环地址和 `.local` 直连。Pier 不修改系统代理或外部终端环境。协议 1.94 的 Host 仍可在「官方账号代理」中设置原有单账号代理。

新建会话时，输入框下方的「Agent」选择框可以选择 pi、Claude Code 或 Codex（手机端点「新建」时选择）。Claude Code 与 Codex 使用电脑上安装的 CLI 和它们自己的登录、配置与会话目录，Pier 不需要另外配置模型或凭据：

- **Claude Code**：安装 `claude` 并登录（`claude` 中执行 `/login`，或设置 `ANTHROPIC_API_KEY`）。Pier 通过 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) 驱动这个 CLI，会话保存在 `~/.claude/projects`，可以随时用 `claude --resume` 在终端继续。
- **Codex**：安装 `codex` 并登录（`codex login`）。Pier 通过 `codex app-server` 驱动它，会话由 Codex 保存（`~/.codex/sessions`），可以用 `codex resume` 在终端继续。模型菜单以 `config.toml` 中的 `model` 为默认；当前服务商是自定义服务商（`model_providers`，例如在「个人中心」接入的云链API 分组）时，列出该服务商自己提供的模型，而不是 Codex 内置的 OpenAI 模型。

CLI 不在 `PATH` 中时，可以用 `PIER_CLAUDE_PATH` / `PIER_CODEX_PATH` 指定路径。工作区的审批策略同样适用于它们：Claude Code 请求许可、Codex 请求审批时，Pier 按策略放行或在桌面端和手机端询问你；Codex 的沙箱按策略设置（「询问」「智能」为工作区可写沙箱，「自动」不使用沙箱）。它们的会话显示在侧边栏中（带「Claude Code」「Codex」标记），也包括在终端里创建的会话。pi 的扩展、技能与 `settings.json` 只作用于 pi 会话。协议上的细节见 [protocol.md](protocol.md) 的「Agent 运行时」一节。

**斜杠命令**：在桌面端或手机端输入 `/`，菜单按当前会话的 Agent 和支持的操作生成。pi 使用 `/new`、`/thinking`、`/name`、`/reload`；Claude Code 使用 `/clear`、`/effort`、`/rename`；Codex 使用 `/new`、`/clear`、`/reasoning`、`/rename`。三个 Agent 都提供支持的 `/model`、`/compact` 和 `/fork`，所有 Agent 都可以用 `/handoff` 交给其他 Agent 继续。`/clear` 新建同一个 Agent 的会话，上一个会话保留在列表中。Claude Code SDK 返回的自定义命令会合并到菜单并交给 Claude Code 执行；菜单只展示 Pier 已接入的操作和运行时提供的命令，终端 CLI 专用的界面命令不会作为普通提示词发送给模型。

**思考程度**：滑块和斜杠命令选项跟随模型实际支持的档位。Codex 报告支持 `ultra` 的模型会显示该档位并原样传给 Codex（需要协议 1.34 的 Host）；不支持的模型和未报告能力的旧版 Host 不会显示它。桌面和手机滑块在所有档位统一显示蓝紫渐变，输入栏和滑块中的档位文字使用紫色。桌面渐变会流动，焦点高亮使用紫色，`max` / `ultra` 还有漂浮星点；开启系统的“减少动态效果”后保留静态外观。

**Codex 速度**。在桌面端输入栏的模型菜单底部选择 Standard、Fast 或 Ultrafast。只有当前账号和模型的 Codex 目录提供 Ultrafast 时，才显示第三档。新会话可以提前选择，从首条消息生效。已有会话在下一轮使用新速度，重新打开或分叉会话时沿用线程设置。切到不支持 Ultrafast 的模型时回到 Standard。桌面和手机都可以用 `/fast ultrafast`、`/fast on`、`/fast off` 选择档位，用 `/fast status` 查看当前速度。单独输入 `/fast` 会在 Standard 与 Fast 之间切换，当前为 Ultrafast 时回到 Standard。Ultrafast 需要支持协议 1.77 的 Pier Host。

**可视化配置**：「设置 → Agent 配置」中的「Claude Code」「Codex」与「OpenCode」标签页直接编辑它们自己的配置文件（与终端中的 CLI 共用），可以选择全局设置或某个工作区的设置，表单中标出每一项的当前值、继承或默认值，也可以切换到 JSON / TOML 直接编辑整个文件：

- **Claude Code**：`~/.claude/settings.json`、工作区的 `.claude/settings.json`（项目）与 `.claude/settings.local.json`（本地）。包括接口与认证（`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`，便于使用中转接口）、默认模型与别名对应的模型、思考程度、权限规则（允许 / 询问 / 禁止）、沙箱、MCP 与 Hooks 开关、隐私与自动更新，以及其他环境变量。
- **Codex**：`~/.codex/config.toml` 与工作区的 `.codex/config.toml`（可以在页面中把工作区设为受信任的项目，Codex 才会读取它）。包括默认模型、思考程度与摘要、服务商（`model_providers`：添加兼容 OpenAI 的中转接口并设为当前）、网页搜索、命令环境、审批与沙箱等。修改时保留文件中的注释与格式。
- **OpenCode**：`~/.config/opencode/opencode.json`（设置了 `XDG_CONFIG_HOME` 时为 `$XDG_CONFIG_HOME/opencode/opencode.json`）与工作区根目录的 `opencode.json`；已有 `opencode.jsonc`（或全局的旧版 `config.json`）时编辑生效优先级最高的那个文件。包括默认模型与轻量模型（「服务商/模型」，列出这台电脑上 OpenCode 可用的模型）、默认 Agent、启用 / 停用的服务商、修改文件 / 运行命令 / 抓取网页 / 访问工作区外路径的权限（允许 / 询问 / 拒绝）、额外指令文件、自动压缩、文件快照、Shell、会话分享与检查更新，以及服务商（`provider`：添加兼容 OpenAI 的中转接口，填写接口类型、地址、API Key 与模型列表，或覆盖 anthropic 等已有服务商的地址与密钥）。按命令或路径细分的权限规则、MCP、自定义 Agent 与命令可以在 JSON 中编辑。文件支持注释与末尾逗号，修改时保留注释与格式；新建的文件带上 `$schema`。表单按 OpenCode 1.x 的格式写入，OpenCode 2 同样可以读取。页面顶部显示这台电脑上找到的 `opencode` 版本与路径，并提供登录命令。

修改对之后新建（或重新打开）的会话生效；OpenCode 在没有进行中的回合时重启共用的 `opencode serve` 以读取新配置。Pier 按工作区审批策略设置的项（Claude Code 的默认权限模式，Codex 的审批策略与沙箱，OpenCode 中被允许的修改与命令在非「自动放行」策略下仍会询问）只影响终端中的 CLI。设置其他电脑时这几页修改那台电脑上的文件，那台电脑需要协议 1.23 或更高（OpenCode 需要 1.62）。

### OpenCode

在「设置 → Agent 配置 → OpenCode → 安装与更新」点击「安装」，Pier 会在所选电脑上安装 OpenCode 1 的官方最新原生版本（无需 Node.js），放在 `~/.opencode/bin`（与 OpenCode 官方安装脚本相同）并把该目录加入用户 `PATH`，重新打开终端即可运行 `opencode`，之后也可以在终端用 `opencode upgrade` 更新。同一页面的「后台自动更新」默认开启：Pier 每六小时检查一次正在使用的 OpenCode，有更新的 OpenCode 1 正式版时用上次手动安装的线路装到 `~/.opencode/bin`，OpenCode 2 或更新的版本不会被替换；OpenCode 配置里自己的「检查更新」与此开关相互独立。「下载线路」可选 GitHub 直连、GHFast / GH-Proxy / GHProxy 加速线路（转发 GitHub 上的官方发行包），或 npmmirror 国内镜像（从 registry.npmmirror.com 下载同一版本的 npm 平台包）；版本与校验值始终从 npm 与 GitHub 官方获取，下载内容校验通过后才会安装。也可以自己在终端安装（例如 `npm install -g opencode-ai`，国内网络可加 `--registry=https://registry.npmmirror.com`，或 `curl -fsSL https://opencode.ai/install | bash`）。然后用 `opencode auth login` 登录服务商，或在「设置 → Agent 配置 → OpenCode」中配置模型与服务商（见上文「可视化配置」）。Pier 依次从 `~/.opencode/bin`、`PATH` 和常见安装目录查找 CLI。自定义安装可以在启动 Host 时设置 `PIER_OPENCODE_PATH` 为可执行文件的绝对路径。

桌面端和手机端新建会话时选择「OpenCode」。Host 通过带身份验证的本地 `opencode serve` 连接工作区，支持切换模型、发送文字和图片、查看流式回复与工具结果、处理审批以及中止当前回合。会话由 OpenCode 保存，可在 Pier 里重新打开，也可以进入同一目录运行 `opencode --session <ID>` 继续。

### Hermes Agent

在工作区所在的电脑安装 [Hermes Agent](https://github.com/NousResearch/hermes-agent)（`curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`），再用 `hermes setup` 或 `hermes model` 选择服务商与模型。Pier 会从 `PATH` 和 `~/.local/bin` 查找 `hermes`；自定义安装可以在启动 Host 时设置 `PIER_HERMES_PATH` 为可执行文件的绝对路径。Hermes 的上下文窗口至少需要 64K。

使用 DeepSeek 时，把 `DEEPSEEK_API_KEY` 写进 `~/.hermes/.env` 并把服务商设为 `deepseek`；使用兼容 OpenAI 的中转接口时，在 `~/.hermes/config.yaml` 的 `providers:` 中添加一项，并在 `model:` 中引用它：

```yaml
providers:
  my-relay:
    api: https://api.example.com/v1
    key_env: MY_RELAY_KEY        # 密钥写在 ~/.hermes/.env
    discover_models: false
    models:
      deepseek-v4.1-flash:
        context_length: 256000

model:
  default: deepseek-v4.1-flash
  provider: custom:my-relay
```

桌面端和手机端新建会话时选择「Hermes」。Host 通过 `hermes acp`（[Agent Client Protocol](https://agentclientprotocol.com)）驱动 Hermes，所有 Hermes 会话共用一个进程，没有打开的 Hermes 会话 5 分钟后停止。支持切换模型与思考程度、发送文字和图片、查看流式回复与工具结果（终端命令、读写文件、搜索显示为对应的工具卡片）、回答 Hermes 的提问、重命名和中止当前回合。Hermes 请求执行危险命令或修改文件时，Pier 按工作区审批策略放行或询问你。会话由 Hermes 保存（`~/.hermes`），可在 Pier 里重新打开，也可以在终端用 `hermes --resume <ID>` 继续；在 Pier 中删除会话会调用 `hermes sessions delete`。Hermes 的记忆、技能、MCP 与其他设置使用它自己的配置。暂可以手动「压缩上下文」（发送 Hermes 的 `/compress`），并支持[上下文上限](#上下文上限)；不支持排队消息与分叉。

### 用其他 Agent 继续

一个会话做到一半，Agent 额度用尽、出错，或者想换一个更擅长的 Agent 时，可以让另一个 Agent 接着做，代码和进度都不用自己转述：

- **桌面端**：会话输入框右下角、模型左边的 Agent 标签显示当前会话的 Agent，点开选择另一个 Agent 即切换。会话右上角「⋯ → 切换 Agent…」、出错提示条上的「用其他 Agent 继续」和 `/handoff` 也会打开这个菜单。
- **手机端**：会话输入框中模型左边的 Agent 标签（窄屏显示为图标），或「⋯ → 切换 Agent」、`/handoff`，选择接手的 Agent。

切换后进入所选 Agent 的新会话，输入框里的草稿会一起带过去，没有草稿时预填「继续完成上一个会话中未完成的工作。」转换成功后可以直接继续对话。只有使用交接记录时，输入框上方才会提示来源，桌面端还可以点「返回原会话」撤销。

发送第一条消息前，可以修改消息、模型和思考等级，也可以重新选择 Agent。选回原来的 Agent 会回到原会话，选其他 Agent 会让它接续原会话。两种操作都会删除被替换的新会话。还没有任何内容的普通会话切换 Agent 时，直接换成所选 Agent 的新会话。

- **CLI**：`/handoff <agent> [消息]`，例如 `/handoff codex 只修复失败的测试`；不写 Agent 时用 ↑/↓ 选择。不写消息时，下一条输入的消息带上接续说明或交接记录。

**原生格式**：交给 pi、Claude Code、Codex 或 OpenCode 时，Pier 把原会话的对话直接转换成接手 Agent 自己的会话格式，存成它的一个新会话：新会话里就是原来的每一轮对话，用户的消息和图片、Agent 的回复、运行的命令和输出、读过和改过的文件都在，看起来和这个 Agent 自己做的一样；之后发给模型的、在 Pier 中显示的，以及在它自己的 CLI 中继续（例如 `claude --resume`、`codex resume`）时看到的，都是这段对话本身。各 Agent 都有的工具换成接手 Agent 自己的工具（例如 Claude Code 的 `Edit` 变成 Codex 的 `apply_patch`），它没有的工具（MCP、子 Agent、待办等）写成回复里的文字，附上参数和输出。发送的第一条消息前面带一段简短的接续说明：对话来自哪个 Agent，回复和工具调用是对方做的，以及交接时工作区的 Git 状态，显示为可展开的「接着 … 的会话」卡片。对话很长时，Pier 先截短较早轮次的工具输出，仍然放不下（超过接手 Agent 默认模型上下文窗口的一半，最多约 16 万 token）就把最早的几轮整理成交接记录，放在第一条保留的消息前面，最后一轮总是完整保留。Pier 不调用模型完成转换。原 Agent 的思考过程不能交给其他模型，会被去掉。

**交接记录**：交给 Hermes（它暂时只能打开自己创建的会话），或者转换失败（例如接手 Agent 的版本读不了转换出的会话）时，Pier 改用交接记录：根据原会话整理一份文字记录，放在新会话第一条消息的前面：用户每一轮的需求、Agent 的回复和操作（运行的命令、改过的文件、失败的输出）、会话结束时的错误或中断，以及工作区当前的 Git 分支、未提交的更改和最近的提交。会话很长时，较早的轮次只保留摘要或省略，最初的需求和最后几轮完整保留，记录不超过约 3.2 万字。消息上方的「接续 … 的会话」卡片可以展开查看完整记录，桌面端还可以点「打开原会话」。交接记录是文字形式的上下文，不是原会话本身：子 Agent 的内部对话和完整的工具输出不会带过去，新 Agent 会以磁盘上的文件和 Git 状态为准继续。

新会话名为「接续：原会话名」，原会话保持不变，可以随时回去继续。原会话正在运行时需要先等它结束或停止。接续说明和交接记录都随第一条消息保存在新 Agent 自己的会话里，之后在 Pier 或它的 CLI 中继续都不会丢；编辑第一条消息时，它们也会随修改后的消息重新发送。交接记录需要 Host 和客户端支持协议 1.81，原生格式需要 1.87。

### 输出速度

桌面端输入框下方的 `token/s` 显示每秒输出的 token 数。生成时，Pier 根据打开会话后收到的正文、思考和工具参数估算速度，用 `≈` 标出。回复结束后，pi 和 OpenCode 用最近一次请求的输出 token 数除以请求耗时，包含等待首个 token 的时间。

Claude Code 和 Codex 用主机收到流式内容的时长估算速度，仍会显示 `≈`。Hermes 按整轮统计，包含工具执行时间。鼠标悬停可查看计算依据。

Codex 在调用工具或等待下一段输出时，桌面端会显示「本轮均速」。它用本轮已报告的输出 token 数除以从本轮开始到最近一次用量更新的时长，包含期间的等待和工具执行时间。收到足够的流式内容后，底栏切回当前输出速度。新一轮尚无数据时显示 `— token/s`。回复结束后优先显示最近一次请求的速度，缺少可靠计时时可显示本轮均速。

Codex 会话底栏的累计输入、输出和缓存命中率来自 Codex 的会话总计，包含生成工具调用的请求。左侧的上下文大小仍只看最近一次请求。会话总计和本轮均速需要客户端与运行 Codex 的 Pier Host 都支持协议 1.92。

### 上下文上限

在 pi 会话底部点击上下文用量，或在手机端打开「模型上下文窗口」，可以直接修改当前服务商、当前模型的窗口。这里与「设置 → Agent 配置 → 编辑服务商 → 上下文」使用同一个值，CLI 也可以用 `/context 1m` 设置。保存后，这台 Host 上使用该服务商和模型的所有 pi 会话都会刷新窗口，下一次请求按新值计算压缩阈值。旧版保存的 pi 会话上限和新会话默认上限会被忽略。虚拟模型按请求路由到实际模型，请在实际模型上设置窗口。本功能需要 Host 支持协议 1.79。

在 Codex、Claude Code 和 OpenCode 会话中，点桌面底栏的上下文用量，或手机会话「⋯」中的「模型上下文窗口」，可以调整当前对话的模型窗口。CLI 使用 `/context 1m`。勾选「同时作为新会话的默认窗口」会影响之后新建的同类会话，CLI 对应 `/context 1m default`。选「跟随模型」或输入 `/context off` 可恢复运行时配置。需要 Host 和客户端支持协议 1.80。

| Agent | 可选窗口 | 在当前会话中何时生效 |
|---|---|---|
| Codex | 预设或自定义 token 数 | 空闲时重新加载原线程，运行中修改在下一轮开始前生效。底栏使用 Codex 最近报告的可用窗口，模型最大值和预留空间都会影响这个数字。 |
| Claude Code | 200k 或 1M | 当前回合和后台任务空闲后，下一条消息以选定模式恢复同一会话。1M 需要模型和账号支持。 |
| OpenCode | 预设或自定义 token 数 | 下次发送消息或手动压缩时，用这个会话专用的 OpenCode 进程加载原会话和模型窗口。模型单独声明的输入额度仍适用。 |

Host 将上述三个运行时的窗口和新会话默认值保存到 `~/.pier/context-windows.json`。以前在「上下文上限」选的数值继续控制旧会话的压缩。第一次从新菜单选择窗口或「跟随模型」，会一并清除该会话的旧压缩设置。

Hermes 和旧版 Host 的「上下文上限」设置压缩阈值。Hermes 在每轮结束后检查，超过上限时调用 `/compress`。空闲时把上限调到当前用量以下会立即压缩。桌面、手机和 CLI 上都可以设置，最小为 64k。

### 建议下一条提示词

在「设置 → 常规 → 会话」中打开「建议下一条提示词」后，Agent 每完成一轮回复，Pier 都会预测你接下来最可能发的消息：桌面端在空输入框中以灰色文字显示，按 **Tab** 填入（可以修改后再发送），按 **Esc** 忽略；手机端在输入框上方显示一条建议，点一下填入。开始输入、发送消息或 Agent 开始新一轮时建议自动消失，Pier 不会替你发送。开关按电脑保存（运行 Agent 的那台电脑），默认关闭；在设置里切换「设置其他电脑」时改的是那台电脑。

每次预测都是一次额外的模型请求，各 Agent 的做法不同：

| Agent | 怎么预测 | 费用 |
|---|---|---|
| Claude Code | Claude Code 自己预测（Agent SDK 的 `promptSuggestions`）；第一轮、plan 模式和额度将满时不预测 | 复用本轮的提示词缓存，几乎不额外计费 |
| Codex | 在当前线程的临时分叉上预测（预测模式，只读、不审批，一遇到工具调用就停止），不会出现在会话列表里；需要 Codex 0.165 或更新版本 | 复用本轮的缓存，按较低的思考程度回复 |
| pi | 用会话的模型和完整上下文追加一次请求，不执行工具，也不写入会话 | 服务商支持提示词缓存时复用本轮缓存，否则按完整上下文计费 |
| OpenCode | 在工作区以外新建一个临时会话（关闭全部工具），根据最近几轮对话用 OpenCode 配置的 `small_model` 预测（没有配置时用会话的模型），结束后删除 | 只发送最近几轮的文字，费用较低，但只能看到部分上下文 |
| Hermes Agent | 暂不支持 | — |

Claude Code 在启动时读取这个设置：切换后空闲的 Claude Code 会话会重启进程，正在运行的会话在本轮结束后重启。需要运行 Agent 的电脑上的 Host 支持协议 1.76。

### 进展更新

Agent 跑长任务时，不用翻完整对话也能知道它做到哪了：在「设置 → 常规 → 会话」中打开「进展更新」后，Agent 每走几步（每次模型回复算一步，默认 10 步，可设为 3–100），Pier 就自动总结一次这段时间的进展，写成一条带标题的卡片：做了什么、发现了什么（结果、数字、错误和原因）、现在到哪、下一步做什么。一次运行结束时，若距上一条已有至少 3 步，也会补一条收尾；短的问答会攒到之后一起总结。

点右侧面板的 `+`，选「进展」（快捷键 **P**）打开。进展按时间从上到下排列，最新的一条在最下面并标着「最新」，每条可以折叠、复制；正在总结时底部显示「正在总结最新进展…」，没写成时显示原因，Agent 再走同样多的步数后重试。进展按会话保存在运行 Agent 的电脑上，重新打开会话、换一台设备看都在；删除会话时一并清除。开关按电脑保存，默认关闭；面板里也可以直接开启。

进展由这个会话的 Agent 自己写，用的是你在那台电脑上已有的登录，不需要另外给 pi 配置模型。每条进展是一次额外的模型请求，只发送 Pier 从对话里摘取的上一条进展之后的内容，不加入会话、不执行工具，也不影响 Agent 正在做的事：

| Agent | 怎么写 | 费用 |
|---|---|---|
| Claude Code | 另起一个用完即退出的 `claude` 进程，用 `haiku`（配置了 `ANTHROPIC_DEFAULT_HAIKU_MODEL` 时为它指定的模型）；不保存记录，不加载你的 hooks、CLAUDE.md、插件和 MCP，只沿用 `~/.claude/settings.json` 里的 `env`（第三方服务的地址、令牌和模型映射）。第三方服务没有这个模型时，这个会话改用会话的模型 | 订阅账号消耗少量套餐额度，API key 按量计费 |
| Codex | 在工作区以外开一个临时线程，用会话的模型和较低的思考程度，只读、不审批，一遇到工具调用就停止；不保存，也不出现在会话列表里 | 计入 Codex 的用量额度或 API 费用 |
| pi | 用会话的模型发一次请求，不带会话上下文和工具 | 按摘录的长度计费 |
| OpenCode | 在工作区以外的临时会话里关闭全部工具，用 `small_model`（没有配置时用会话的模型），结束后删除 | 按摘录的长度计费 |
| Hermes Agent | 暂不支持 | — |

进展由模型根据对话写成，可能有遗漏；这些请求不记入「用量统计」。需要运行 Agent 的电脑上的 Host 支持协议 1.78。

### Subagent

Agent 把任务委派给 subagent 时，对话中会出现一张 Subagent 卡片：Claude Code 的 `Agent` 工具、Codex 的 sub-agent（`spawn_agent`，需要 Codex 的多 Agent 功能 `multi_agent`，新版 Codex 默认开启）和 pi 的 [pi-subagents](https://github.com/nicobailon/pi-subagents) 扩展都会显示。卡片顶部是主 Agent，下面列出它派出的每个 subagent 的名称、模型与思考程度、状态、运行时长、任务描述、已执行的步骤和正在做的事；连续派出的多个 subagent 合并在一张卡片里。

- **查看对话**：点击某个 subagent，右侧面板会打开「Subagent」标签，只读显示它的对话（工具调用、输出与最终报告）并实时更新，可以展开查看委派的完整任务。subagent 由主 Agent 驱动，不能直接向它发送消息。点标签上的 × 关闭；切换到其他会话时这个标签自动关闭。
- **停止**：subagent 运行时，卡片和面板中的「停止」只停止这一个，卡片顶部的「停止全部」停止这张卡片中所有正在运行的 subagent；主 Agent 会收到它们被停止的结果并继续工作。要连主 Agent 一起停止，请使用输入框的停止按钮。Claude Code 和 Codex 支持停止，pi-subagents 暂不支持。
- **历史会话**：重新打开会话时，subagent 卡片和它们的对话从 Claude Code / Codex / pi 保存的会话中恢复；Codex 的 sub-agent 线程不会单独出现在会话列表中。Codex sub-agent 请求审批时，审批对话框的理由前会带上它的名称。

手机端在对应的工具卡片中列出 subagent 的状态与进度。需要 Host 支持协议 1.54，旧版 Host 上仍显示为普通工具卡片。

### Skills 与 MCP

桌面端「设置 → Skills 与 MCP」与手机端电脑页面的同名入口，可以管理本机或已配对电脑上的全局和项目资源。pi、Claude Code 和 Codex 需要目标 Host 协议 1.38，OpenCode 需要 1.86。

- **Skills**：查看、搜索、新建、编辑 `SKILL.md`、从目标电脑的本地技能目录导入（保留脚本和资源）、启用 / 停用及删除。pi 使用自己的资源设置；Claude Code 使用 `~/.claude/skills` 和项目 / 祖先目录的 `.claude/skills`，停用通过 `permissions.deny` 的 `Skill(name)` 与 `Skill(name *)` 规则实现；Codex 使用共享的 `~/.agents/skills`、项目 / 祖先目录的 `.agents/skills` 和兼容的 `CODEX_HOME/skills`，启用状态写入原生 `skills.config`。扩展包内技能可查看并通过包管理启用 / 停用；系统技能和符号链接技能不能编辑或直接删除。独立技能删除到 Pier 回收站，删除共享目录中的技能会影响其他读取同一目录的工具。pi 的 npm / Git 扩展包安装、更新与仓库搜索继续在「Agent 配置 → pi → 扩展」中操作。
- **OpenCode 技能**写入用户配置目录的 `skills/<名称>/SKILL.md` 或工作区的 `.opencode/skills/<名称>/SKILL.md`。列表也会显示兼容的 `skill/`、共享的 `.agents/skills`、`.claude/skills` 和 `skills.paths` 中的本地技能。启用和停用通过 OpenCode 的 `permission.skill` 生效。
- **插件（Claude Code）**：列出用 `/plugin` 或 `claude plugin install` 安装的 Claude Code 插件，显示版本、安装范围、插件市场、作者、包含的技能 / 命令 / Agent / MCP 服务器 / Hooks 与安装目录，并可启用或停用（写入设置的 `enabledPlugins`：已有某一级设置决定该插件时写在那里，否则写入安装范围的设置，与 `claude plugin enable / disable` 相同）。目标 Host 协议 1.75 起还可以卸载：点插件右侧的删除图标（手机端为「卸载」）并确认后，Host 在这台电脑上运行 `claude plugin uninstall`，从列表显示的安装范围卸载该插件，并清理它的启用设置；默认同时删除插件数据，可勾选「保留插件数据」。卸载需要这台电脑上能找到 Claude Code；由组织托管设置安装的插件不能卸载。全局安装的插件总是显示，项目 / 本地范围安装的插件在「查看范围」选中对应工作区时显示。已启用插件的技能以「插件名:技能名」出现在 Skills 中，可查看及启用 / 停用，不能编辑或删除；插件的 MCP 服务器以 `plugin:插件名:服务器名` 出现在 MCP 中，随插件启用或停用。插件的安装与更新仍在 Claude Code 中完成。需要目标 Host 协议 1.74。
- **MCP**：添加、编辑、启用 / 停用、删除服务器及测试连接；支持 stdio 与 Streamable HTTP，Claude Code 和 OpenCode 还支持 SSE。OpenCode 在全局或工作区的 `opencode.json(c)` 中保存 `mcp`，本地服务器使用 `local`，远程服务器使用 `remote`。参数每行一个，环境变量和请求头使用 JSON，高级选项会保留。pi 写入 `~/.pi/agent/mcp.json` / `.pi/mcp.json`，并在 Pier 会话中加载 SDK 内置 MCP、codemode 与 tool-search 扩展；新服务器默认直接展示工具，已有工具展示设置保留。Claude Code 写入 `~/.claude.json`（全局 / 本地）或 `.mcp.json`（项目）；停用时将定义存入 `~/.pier/resources/disabled-mcp.json` 并从活动配置移除，启用时恢复。Codex 写入 `config.toml` 的 `mcp_servers`，保留注释和其他设置，项目配置仍需受信任的工作区。

MCP 测试会连接目标电脑上的服务器，stdio 测试会启动配置的程序；结果显示本次连接与工具发现情况，不代表 Agent 会话的持续连接状态。测试不回传子进程日志或凭据。需要 OAuth、原生凭据助手或远程执行器的服务器继续由对应 Agent 完成登录 / 凭据解析；连接测试不启动登录流程。pi 的 MCP 工具与资源调用按工作区策略审批，空闲会话在修改后重新加载，运行中的会话完成后执行 `/reload`；Claude Code / Codex 修改后需新建或重新打开会话。编辑器检测文件版本冲突，不覆盖外部修改。

### 一键接入云链API

在「账号管理 → 云链API」中添加一个分组并选择令牌后，在「配置到 Agent」中选择要接入的 Agent，同一个令牌可以同时接入多个（密钥由 Host 直接写入；Claude Code 与 Codex 写入全局配置，需要协议 1.25）：

- **pi**：读取令牌可用的全部模型，添加为服务商「云链API · 分组名」，可以在「Agent 配置 → pi → 模型与服务商」中查看和编辑。

- **Claude Code**：`ANTHROPIC_BASE_URL` 设为站点地址、`ANTHROPIC_AUTH_TOKEN` 设为令牌，opus / sonnet / haiku 别名各自对应分组中该系列最新的模型，可选指定默认模型；同时移除会改用其他凭据或模型的 `ANTHROPIC_API_KEY`、`apiKeyHelper`、`ANTHROPIC_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL`。
- **Codex**：添加服务商 `[model_providers.<分组 ID>]`（站点的 `/v1`、Responses API、`experimental_bearer_token`），设为当前服务商并设置默认模型。Codex 只用 Responses API，模型所在的渠道需要支持它（OpenAI 类模型排在前面）。
  在 Pier 中切换云链分组后，正在运行的回合会继续完成，已有云链会话从下一轮起使用当前分组。即使原分组已移除，也可以重新打开原会话或调整上下文窗口。若没有可用分组，先在运行会话的电脑上重新接入一个分组。切换分组保留会话历史，原模型在新分组不可用时，请在输入框旁选择可用模型。其他服务商和独立运行的 Codex CLI 不受此转接影响。

- **OpenCode** 在用户配置中添加该分组的服务商和所选令牌可用的模型。选择默认模型后点「接入」，Pier 会按各模型的接口设置连接方式，并把默认模型写成 `分组 ID/模型 ID`。需要目标 Host 协议 1.62。

已配置的分组会标出对应的 Agent 名称，之后可以在「Agent 配置」中查看和修改。

### pi 的配置

Host 复用 pi 的配置（`~/.pi/agent`：模型、凭据、settings、会话目录）。桌面端可以直接在「设置 → Agent 配置 → pi → 模型与服务商」中登录服务商（API Key 或账号），也可从该页打开「账号管理 → 云链API」，选择线路（国内线路 `api.yunnet.top` / 国际线路 `api.syixn.com`，需要协议 1.29）后通过浏览器登录云链API 账号（Pier 不接触密码）、查看余额，并按分组把令牌一键配置为本地服务商、添加 OpenAI / Anthropic / Gemini 兼容的自定义接口并设置默认模型，不需要另外安装 pi；已经用 `pi` 配置过的电脑会直接沿用原有配置。

## 工作台

### 侧边栏排序

点击工作区右侧的「… → 已归档会话」可展开历史记录。工作区中的会话全部归档时，展开工作区就能直接看到归档入口。

**Codex 会话**与使用同一台电脑、同一 Codex 数据目录的 Codex Desktop 共用归档状态。在任一端归档或取消归档后，另一端刷新会话列表即可看到变化。切回 Pier 桌面端时会刷新已展开且包含 Codex 会话的工作区。旧版 Pier 单独标记为已归档、但 Codex 中未归档的会话会回到普通列表。其他 Agent 仍使用 Pier 的归档标记。

如果 Codex Desktop 或另一个 Codex 客户端正在使用同一个会话，Pier 会以**只读**方式打开它。已保存的消息会自动更新，尚未保存的流式输出可能稍后才出现。要在原会话里发送消息，先在另一个客户端关闭该会话，再点 Pier 底部的「重试」。如果仍显示只读，说明对方还没有释放会话。也可以选择「更多操作 → 从历史消息分叉」，在新会话中继续。

已归档的 Codex 会话可以直接查看历史，点击「取消归档」后可继续对话。运行中的 Codex 会话需等任务结束后再归档，批量清理会跳过运行中和只读查看中的会话。Pier 中的「删除」仍将 Codex 会话移到原生归档，可在「已归档会话」中恢复。

「运行中的 Agent」默认收起，显示活跃会话数和待处理请求数。展开后可以看到会话标题、工作区和 Agent 图标。当前会话左侧有竖线，需要你回应的会话标有「待处理」。悬停可查看完整标题、Agent 名称和待处理请求数。Pier 会在这台设备上记住列表的展开状态。

默认按手动顺序排列工作区，新添加的排在最后。拖动工作区名称或聚焦名称后按 Alt+↑/↓ 可以调整顺序。会话按创建时间排列，最新的在最前。悬停会话可查看完整标题和日期时间。

在「设置 → 常规 → 侧边栏排序」中打开「按最近活动自动排序」后，会话开始运行时，它和所属工作区都会移到列表顶部。悬停会话显示最近活动时间。工作区的活动时间取其中最近活动的会话，包括已归档的会话。没有活动记录的工作区排在最后。Host 同步列表时，打开查看过的会话也算作活动。关闭自动排序会恢复之前的手动顺序。排序偏好保存在当前桌面设备上。

### 查看工具调用

桌面端会话中，工具执行时默认展开，结束后收起。点卡片标题可查看命令、输出或文件改动。连续完成的调用排在一起，仍可逐条展开。

工具失败时，卡片会从输出中摘出一行错误信息。点「展开详情」查看完整记录。错误摘要、命令和输出各有复制按钮。单次工具调用失败后，Agent 仍可能继续执行，当前会话状态显示在输入框下方。

### 发送文件给 Agent

桌面端会话和新建会话的输入框里，点左下角的回形针选择文件，也可以直接粘贴或从系统拖入文件和文件夹：

- **图片**：PNG、JPEG、GIF、WebP（20 MB 以内）显示为缩略图，随消息一起发给模型，最多 16 张。
- **其他文件和文件夹**（包括 SVG、HEIC 等模型不接受的图片和更大的图片）：上传到会话所在电脑上工作区的 `.pier/attachments` 文件夹，传完后在光标处变成文件引用（和从文件面板拖入的一样），消息里是文件的工作区路径，Agent 用自己的工具读取，因此 pi、Claude Code、Codex、OpenCode 和 Hermes 都能使用。上传中的文件显示在输入框上方并带有进度，点 × 取消；全部传完才能发送。切换到其他会话时上传继续进行，传完的文件引用进入原会话的草稿。上传失败的文件以红色显示，悬停可看原因，点 × 移除。

同名文件自动编号（`report.pdf` → `report-2.pdf`），不会覆盖已有文件；各系统不允许的字符换成 `_`。一次最多添加 20 个文件或文件夹，每个文件夹最多 1000 个文件，空文件夹会被忽略；更大的文件夹请压缩后发送，或在文件面板中上传。`.pier/attachments` 中有一个只忽略这个文件夹的 `.gitignore`，附件不会出现在 `git status` 中，项目自己的 `.gitignore` 不受影响。附件不会自动删除，不再需要时可以在文件面板中打开「更多 → 显示隐藏文件」后删除。在新建会话页添加文件后又换了工作区时，文件仍在原工作区，发送前会提示移除后重新添加。

手机端点输入框的回形针，选「图片」从相册附图，选「文件」从手机的文件中选择：文件同样上传到 `.pier/attachments`，显示在输入框上方（点一下移除或取消上传），发送时作为文件引用附在消息末尾。上传需要会话所在电脑的 Host 支持协议 1.21。

### 图片工作室

点击桌面端左侧的图片图标即可打开，无需先选择工作区。本地编辑可以离线使用。

1. 在「模型设置」中填写支持 OpenAI Images API 的服务地址（例如 `https://api.openai.com/v1`）和 API Key，点「获取模型」。Pier 通过本机 Host 查询 `GET /models`，不发送图片或提示词。已有服务可留空密钥继续使用原值。点击模型 ID 可多选或取消，点「保存配置」后生效。也可以手动填写 ID（例如 `gpt-image-2`），每行一个。密钥保存在本机 Host 的 `~/.pier/image-studio.json`，请妥善保护此文件。更换地址后需重新输入密钥。
   - 「图片候选」优先显示接口标注为图片输出的模型，再列出名称匹配的候选。自定义模型别名可以在「全部」里查找，搜索也覆盖全部返回结果。列表只反映服务返回的信息，能否生成或编辑需看模型权限和服务实际支持的接口。
   - 获取列表需要本机 Host 支持协议 1.90。服务未提供模型列表时可继续手填，查询失败不会覆盖现有选择。
2. 在「图片生成」中选择模型，输入提示词或点击灵感示例，再选择画面比例和画质。选「自动」会使用服务默认值。点击「生成图片」或按 `Ctrl / ⌘ + Enter` 提交一次请求。可以切到其他页面等待，也可以取消。取消后服务商仍可能计费。
3. 在「AI 编辑」中使用当前图片，或导入、拖入、粘贴一张 PNG、JPEG 或 WebP。也可以在聊天图片上右键选择「在图片工作室中编辑」，或从文件预览工具栏进入。输入编辑指令后点「应用 AI 编辑」。要只改一部分，选「局部重绘」，涂出修改范围，再点「重绘选区」。模型可能同时调整选区外的细节。提交时，Pier 会把指令、图片和可选蒙版发送给所选服务。
4. 选「本地调整」可框选裁剪、旋转、翻转、调节亮度、对比度、饱和度和等比缩小。操作可撤销和重做。「保存副本」会生成新图片，PNG 保留透明度，JPEG 将透明处填白。图片上方的工具栏可复制、另存为文件或加入当前会话草稿，加入草稿后需自行发送。

「作品记录」按时间保存导入图、生成图、编辑副本和相关提示词。点击缩略图重新打开，点击「作品记录」按文件名、提示词或模型搜索。「复用参数」将提示词和设置填回表单，不会自动提交。记录保存在当前桌面应用的本机 IndexedDB，清除应用数据可能丢失，请另存重要作品。删除单张记录不会删除其他版本或导出的文件。

本地图片最大 20 MiB、约 1677 万像素。AI 编辑上传的图片重新编码后、模型返回的图片各限 10 MiB，蒙版须小于 4 MiB。超出上传限制时可以先在本地缩小副本。图片生成要求服务支持 `/images/generations`，编辑还需要 `/images/edits`。支持 Base64 和同源图片链接。服务仅返回外站链接时，可在其支持 `response_format` 的情况下勾选「显式请求 Base64 返回」。

### 文件与预览

桌面端右侧文件面板从工作区根目录开始，标题下的路径栏用来切换文件夹：「上一级」（或在文件列表中按 Alt+↑ / Backspace）逐级返回，到了工作区根目录还能继续向上，浏览工作区所在电脑上的任意文件夹；「回到工作区根目录」一键回来。路径按层级显示，工作区根目录高亮，点任意一级即跳到那里，返回后自动选中刚才所在的文件夹；单击路径空白处或铅笔按钮可以输入路径：绝对路径、相对当前文件夹的路径或 `~`（主目录），留空回车回到工作区。文件夹悬停时的「进入此文件夹」或右键「进入此文件夹」把它设为列表的起点。标题栏有新建文件、新建文件夹、上传、粘贴、刷新、全部折叠和「更多」（显示 / 不显示隐藏文件、复制当前路径、在终端中打开）；每行悬停时的「更多操作」与右键菜单相同。选中项目后，底部的操作栏可以复制、剪切、重命名、下载（多选时逐个下载文件）、删除或取消选择。工作区以外的文件夹同样可以新建、重命名、删除、上传、下载和拖动移动，单击文件在编辑器中查看和编辑，双击插入它的绝对路径；工作区里复制或剪切的项目可以粘贴到工作区以外的文件夹，反过来也可以（限同一台电脑），「远程主机 → 文件」中复制的项目也能在这里粘贴。面板在应用运行期间记住每个工作区上次所在的文件夹。浏览工作区以外的文件夹需要那台电脑的 Host 支持协议 1.57，在其中查看、编辑、新建、移动和删除需要协议 1.58；更旧的 Host 只能在工作区内的文件夹之间切换。

**断点续传**。在桌面端右侧「文件」或「远程主机 → 文件」中，上传和下载时可以在底部传输列表点「暂停传输」，再点「继续传输」。暂停在当前分块结束后生效。网络中断或修改主机地址时，列表显示「等待重连」和已传大小。连接恢复后 Pier 自动从断点继续。点 × 可取消。传输中的普通文件附件、跨电脑复制和移动、手机端上传和下载也会在重连后自动续传。

请保持客户端运行，并在 5 分钟内恢复连接或继续传输。上传续传需要接收端 Host 协议 1.93 或更新版本。接收端 Host 重启或上传空闲超过 5 分钟后，需重新上传。下载时如果源文件的大小或修改时间发生变化，Pier 会停止下载，避免拼接不同版本的内容。

桌面端工作区文件面板支持右键「复制」「剪切」及「粘贴到此处」，也可以使用 Ctrl/⌘+C、X、V；支持多选，切换工作区后仍可粘贴。右键单个文件、文件夹或符号链接选择「重命名…」，或按 F2，可在原目录改名；同名项目会提示换一个名称，文件剪贴板中的路径也会同步更新。同一台电脑上的工作区可以传递完整文件夹（含隐藏文件、空目录和符号链接），不同电脑之间暂支持普通文件。粘贴到已存在的同名文件时先询问是否替换，同名文件夹只可跳过；剪切在粘贴成功后才移除源项目，失败或跳过的项目保留在文件剪贴板中。文件剪贴板只在 Pier 桌面端本次运行中有效；「复制路径」仍写入系统文本剪贴板，Ctrl/⌘+Shift+C 可复制绝对路径。同机复制 / 移动、重命名和跨电脑移动的源 Host 需要协议 1.41；跨电脑复制两端需要协议 1.21。

桌面聊天和 Markdown 中的图片会直接显示，点击图片或文件链接可打开只读预览。APK 等二进制文件可以在预览工具栏中点「下载到本机」保存。连接本机或已配对的远程主机后，像 `/mnt/data/screen.png` 这样的工作区外文件也能直接打开，刷新或重新打开无需再次确认。图片上限 8 MiB，文件缺失或超限会显示原因。

Pier 从会话所在的电脑读取文件，支持相对路径、绝对路径、带行号的源码链接、`file://`、`sandbox:/mnt/data/app.apk` 和 `attachment:app.apk`。带主机名的 `file://` 链接只接受会话所在电脑的主机名或 `localhost`。如果 `attachment:` 后只有文件名，Pier 先在工作区根目录或当前 Markdown 文档所在目录查找。只有文件不存在时，才会再查工作区的 `.pier/attachments`。

桌面端打开的文本文件直接显示在 VS Code 的编辑器（Monaco）中，无需先点「编辑」：语法高亮、行号、缩略图、代码折叠、括号配对着色、多光标、查找（Ctrl/⌘+F）与替换、转到行（Ctrl+G）和命令面板（F1）都与 VS Code 一致，Alt+Z 切换自动换行。修改后标签页显示圆点，按 Ctrl/⌘+S 或工具栏的「保存」写回文件，「还原」放弃未保存的修改（可用 Ctrl/⌘+Z 撤销）；保存时若文件在打开后已被其他程序修改，会先询问是否覆盖。编辑器下方的状态栏像 VS Code 一样显示问题数、光标位置、缩进、编码、行尾序列（点击可在 LF / CRLF 间切换）和语言。JavaScript / TypeScript、JSON、CSS、HTML 文件还有补全和语法错误提示；编辑器只看到当前文件，不检查跨文件的类型和导入。读取时被截断的大文件（超过 512 KiB）、从 Markdown 链接打开的预览和不支持远程编辑的旧版电脑上的文件以只读方式打开，状态栏标出「只读」。Markdown 与 HTML 默认显示渲染结果，切换到「源码」即可编辑，切回「预览」显示编辑中的内容。

桌面端右侧面板像浏览器一样用标签页组织，需要什么就打开什么：面板里没有打开任何内容时显示「打开面板」，列出「文件」(F)、「源代码管理」(G)、「浏览器」(B) 和「终端」(T)，点击或直接按对应字母打开（正在输入框、编辑器或终端中输入时不会触发）；标签页后面的「+」随时回到这个列表。它们都作为标签页在面板中打开（查看 Subagent 时还有「Subagent」），按打开的先后排列，点 × 或用鼠标中键关闭，关闭当前标签页时切到右边的标签页，全部关闭后面板显示「打开面板」。「终端」标签页和「浏览器」一样宽，里面是所有打开的终端（每个终端一个小标签，`+` 在当前工作区所在的电脑上新建）；还没有终端时打开它会新建一个。关闭「终端」标签页或收起面板时终端继续运行，「打开面板」里的「终端」旁显示正在运行的终端数，再次打开即回到它们；最后一个终端退出或关闭后「终端」标签页随之关闭。会话标题栏的终端按钮和 Ctrl+`（macOS 也是 Ctrl）打开或收起「终端」标签页，文件、源代码管理右键菜单里的「在终端中打开」也在这里新建终端。Ctrl/⌘+Shift+E / G 直接打开或收起文件、源代码管理。打开的标签页记在这台设备上，重启后保留（Subagent 和终端除外）。打开文件（文件面板、源代码管理、输入框中的文件引用以及聊天和 Markdown 中的文件链接）会在这些标签页后面新开一个标签页，同一栏可以在文件列表和文件内容之间切换，不额外占用空间，可以边看边聊；有文件标签页时「文件」「源代码管理」缩成图标，点一下回到文件列表，展开的文件夹会保留。再次打开同一文件会切回它的标签页，Markdown 中的链接在当前标签页旁打开，点 × 或用鼠标中键关闭；有未保存修改的标签页显示圆点，关闭前先询问是否保存；关闭最后一个文件后回到原来的视图。面板右上角的 × 收起整个面板，已打开的标签页留到下次展开（顶栏按钮）。拖动面板左边缘（或聚焦后按左右方向键）调整宽度，双击恢复默认；文件列表和文件标签页各自记住宽度，看文件时面板会给对话至少留出 400px。看文件时面板右上角的按钮可切换到铺满窗口的「全屏弹窗」（弹窗中只显示文件标签页，关闭弹窗即关闭这些文件），默认方式在「设置 → 常规 → 文件预览」中选择，只对这台设备生效。切换显示方式或打开设置页时，已打开的标签页及其中未保存的修改都会保留；重启 Pier 后不再恢复。

右键点击右侧面板的标签页，可以关闭该页、其他页、左侧、右侧或全部标签页。菜单中的数字表示将关闭的标签页数量，左右位置以右键点击的标签页为准。全屏弹窗只处理其中的文件标签页。「关闭未修改的文件」会保留有未保存修改的文件和所有工具标签页。批量关闭时，未修改的标签页先关闭，有修改的文件会逐个询问是否保存。选择「继续编辑」会停止后续关闭。关闭标签页不会删除磁盘上的文件。

桌面端打开 `.html` / `.htm` 文件时默认渲染页面，可切换「预览 / 源码」，在源码中编辑文件。预览支持内嵌 CSS、SVG 与 JavaScript 交互，页面与 Pier 界面隔离；相对路径资源、外部脚本和网络 API 不会加载。超过 512 KiB、读取被截断的 HTML 只显示源码，避免运行不完整的页面。

桌面端右侧文件面板支持把文件或文件夹拖到其他文件夹中移动，Shift / Ctrl / ⌘ 多选后可一起拖动；拖到列表空白处可移到列表当前所在的文件夹（默认是工作区根目录）。目标文件夹会高亮，同名文件替换前会询问；不能拖到自身、子目录或原位置。拖动移动需要文件所在电脑的 Host 支持协议 1.41+。

聊天文件预览需要 Host 协议 1.31 及以上。工作区和临时目录以外的文件在本机需要协议 1.33 及以上，在已配对电脑上需要协议 1.35 及以上。下载和播放这些文件需要协议 1.44 及以上。Pier 只能读取运行 Host 的系统账号有权访问的文件。若 macOS 拒绝读取，可在文件所在电脑的「系统设置 → 隐私与安全性」中允许 Pier 访问对应目录后重试。

### 主机进程

点击桌面底部状态栏的「进程」，或在主机状态卡片中点击「查看进程」，可选择本机或已配对的远程主机。手机端在主机页面点击「进程」。支持 Linux、macOS 和 Windows，需要目标主机协议 **1.42+**。

列表每 5 秒刷新，显示进程名、PID、可读取的父 PID、用户 / UID 和常驻内存，支持搜索；桌面端可按内存、PID 或名称排序，手机端按内存排序。Linux 只显示 Host 所在 PID 命名空间的进程；不可读取的字段留空，不读取命令行参数。

点击「结束」并确认后，Linux / macOS 向选中的单个进程发送 SIGTERM；无响应时可「强制结束」（SIGKILL）。Windows 的「结束」直接终止进程。结束前核对进程启动标识，PID 已复用时要求刷新列表。不能结束 PID 0 / 1、Windows System 或 Pier Host 自身；启动标识不可读取时也不能结束。操作使用运行 Host 的系统用户权限，不自动提权；权限不足会显示原因。发送成功表示系统已接收请求，程序可能仍在退出，后续刷新可查看结果。远程结束操作记录 PID 和是否强制到审计日志。

### 端口与映射

点击底部状态栏的「端口」，或在主机状态卡片中点击「查看端口与映射」，可选择本机或已配对的远程主机，查看正在监听的 TCP / UDP 端口、监听地址及系统权限允许读取的进程名称和 PID。支持 Linux、macOS 和 Windows，列表每 5 秒刷新，也可按端口、地址或进程筛选。监听状态不代表端口能从公网访问；Linux 上仅查询 Host 所在网络命名空间，未发布到宿主机的容器端口不会列出。

选择远程主机后，点击 TCP 端口行中的「映射」，确认远程地址、远程端口和本地端口，再点击「创建映射」。也可手动填写目标。远程通配监听地址会转换为那台主机的回环地址；其他监听地址原样使用。本地端口可指定为固定端口，留空或填 `0` 则自动分配；端口占用或权限不足时会提示更换。

映射仅监听当前电脑的 `127.0.0.1`，通过独立的配对加密连接转发原始 TCP 数据，不启动浏览器，也不依赖工作区。浏览器、数据库客户端、SSH 工具等可连接列表里的本地地址。面板支持复制地址、关闭单条映射和查看最近一次远程连接失败的提示。关闭面板不影响映射；退出 Pier、管理连接断开、远程主机断开或移除配对会清理映射，重新连接后需手动创建，不保存或自动恢复。最多同时创建 32 条映射，目前不支持 UDP 映射。

本机需要协议 **1.39+**；查看端口的目标主机需要 **1.39+**，手动映射已有 TCP 服务只要求目标主机 **1.37+**。旧版主机会显示升级提示。

### 工作区浏览器

在工作区首页、新建会话页或会话标题栏点击「浏览器」，或在右侧面板的「打开面板」中选「浏览器」（B），浏览器作为右侧面板的一个标签页打开，和文件预览一样宽，可拖动面板左边缘调整。顶部是和浏览器一样的工具栏：后退、前进、重新加载（加载中变为停止）、地址栏，然后是「选取元素」、「截图并标注」和「更多」。地址栏可以输入完整网址，也可以只输入 `localhost:3000`、`127.0.0.1:8080`、`devbox:5173` 这样的地址（自动补 `http://`）或域名（补 `https://`），其他文字按 Bing 搜索。还没打开网页时，面板列出工作区所在电脑上正在监听的 TCP 端口（不含 Pier 自己的浏览器组件和常见数据库），点一下即可打开；「打开选项」中可选连接方式和是否允许外部集成操作。运行位置跟随工作区主机：

- **远程工作区**：在远程 Linux 主机启动真实 Chromium 浏览器，画面嵌入面板。Chromium 以全屏显示网页，标签栏和地址栏由面板的工具栏代替：在网页里点链接、前进后退时地址栏同步更新；网页打开新标签页时，工具栏下方出现标签条，可切换、关闭（× 或鼠标中键）或新建标签页，「更多」菜单中也有标签页列表。`localhost`、网站出口 IP、登录状态和下载都属于远程主机。「更多 → 在独立窗口中显示」会在系统浏览器中显示远程画面，此时浏览器恢复自己的标签栏和地址栏，面板显示「浏览器显示在独立窗口中」，点「在面板中显示」回到面板。
- **本机工作区**：网页直接显示在面板里。Pier 在后台运行一个由它管理的 Chrome / Chromium / Edge（独立配置，不影响你平时的浏览器，登录状态会保留），不弹出窗口；在面板里点击、拖动、滚动、打字和用输入法都和在浏览器里一样，F5 / Ctrl+R（⌘R）重新加载，Alt+← / →（⌘[ / ]）后退前进，Ctrl+L（⌘L）回到地址栏。复制网页里选中的文字会进入系统剪贴板，粘贴系统剪贴板的文字也可以。下拉框的选项、网页的 `alert` / `confirm` / `prompt` 对话框和「选择文件」由面板显示（选择文件打开系统的文件对话框）；下载保存到系统「下载」文件夹。画面随面板大小调整，高分屏按页面逻辑尺寸清晰显示。这台电脑同时只运行一个这样的浏览器。需要浏览器自己的窗口时（例如使用浏览器扩展），点「更多 → 在独立窗口中显示」，Pier 以同一配置重新打开它的窗口并带上已打开的网页，面板的地址栏、标签页、选取和截图仍作用于这个窗口；「更多 → 在面板中显示」切回来。「更多 → 用系统浏览器打开当前网页」仍可在默认浏览器中打开。
- **连接方式**：默认 WebRTC，优先使用 H.264，客户端不支持时可协商 VP8；编码支持 GPU 和 CPU。没有画面或直连受限时点「更多 → 切换为兼容连接」，切换到经过 Pier 配对加密通道的 WebSocket 串流，浏览器进程和标签页保留。兼容连接也可在打开前的「打开选项」中选择。
- **外部集成**：协议控制默认关闭；在「打开选项」中开启后，外部集成可通过 `browser.action` 操作用户看到的同一个浏览器，审批由调用方负责。内置 pi 不再提供 `pier_browser` 工具，浏览器入口和手动操作不受影响；Claude Code / Codex 同样没有内置浏览器工具。面板自己的地址栏、标签页与选取不需要开启这一项，也不对外开放。

切到其他标签页时，浏览器在面板中保持运行，切回来不用重新连接；收起面板或切换工作区后再打开，会重新连上同一个浏览器。「更多 → 关闭浏览器」结束浏览器会话。

#### 选取元素与标注截图

想让 Agent 改网页上的某个地方时，不用再用文字描述它在哪里：点工具栏的「选取元素」，网页上方出现「选择 · 区域 · 画笔 · 橡皮」工具条，下方出现说明栏。

- **选择**：鼠标移到网页上，Pier 像开发者工具一样用蓝色框标出光标下的元素和它的名称、尺寸（如 `div.card 320 × 120`），点击即选中；此时网页不响应这次点击。选中后元素保持标出，说明栏显示它的名称，可以再点「选择」换一个。本机浏览器在独立窗口中显示时，在那个窗口中点击。网页跳转或切换标签页时，选择会自动跟到新页面。
- **区域 / 画笔 / 橡皮**（也可直接点工具栏的「截图并标注」）：先截取当前网页的可见区域，画面暂停在截图上。「区域」拖出一个矩形，只保留这一块（单击空白处取消）；「画笔」用红色在截图上圈画；「橡皮」擦掉划过的笔迹。切回「选择」回到实时画面，截图和标注保留到这次选取结束。
- 在说明栏写下要改什么（可以不写），点「添加到对话」：所选内容作为一个标签加到当前会话或新建会话的输入框上方，元素或截图作为图片附件一起添加，然后可以继续输入并发送。点标签上的 × 可以移除。没有打开会话或新建会话页时不能添加。点工具条的 × 或在说明栏按 Esc 结束选取。

发送时，输入的文字在前，后面附上所选内容的文字说明，Agent 可以直接读到：页面标题和网址，元素的名称、尺寸和位置、一个只匹配它的 CSS 选择器、可见文字（最多 2000 字）和 HTML（最多 6000 字），截图的尺寸、框选区域和是否有标注，以及你写的说明。只选了元素时附上元素的截图；做了框选或标注时附上标注后的截图（只保留框选的部分）。对话中这些说明折叠成一行，点开可查看全文。选取只在点了「选取元素」之后进行，网页内容只有点「添加到对话」才会进入对话。

远程浏览器需要两端 Host 协议 **1.48+**；地址栏、标签页、选取元素和标注截图需要两端 Host 协议 **1.67+**，远程主机较旧时面板仍显示画面并提示更新，网页上方保留浏览器自己的标签栏和地址栏。远程运行端目前支持 Linux x86_64 / aarch64，本机工作区的浏览器支持 Windows、macOS、Linux（需要已安装 Chrome、Chromium 或 Edge），在面板中显示需要本机 Host 协议 **1.69+**。每个远程工作区同时运行一个浏览器，每台远程主机最多四个。登录状态按工作区保存在远程 `~/.pier/browser-profiles/remote-<workspace-hash>`（或 `PIER_DIR` 下），下载保存在其中的 `Downloads`。使用独立配置，不接管已有桌面浏览器。关闭面板可再次打开继续使用；退出 Pier、关闭会话、主机断连、设备被吊销或进程退出时清理浏览器和虚拟显示，保留登录状态及下载。

#### 远程 Linux 自动准备

首次在远程工作区的浏览器中打开网页时，Pier 自动检查并安装缺少的组件，显示检查、下载百分比与已下载大小、校验、安装和启动进度，完成后直接显示远程浏览器。「安装日志」默认展开，实时显示软件源更新、系统依赖安装及组件解压的最近输出，可折叠；系统软件包安装没有统一的准确百分比，以阶段和实际日志为准。日志中常见凭据会被脱敏，仅保留最近一段，失败后仍可在当前面板查看，重新尝试时清空。此功能需要同时更新本机和远程主机的 Pier，旧主机仍只显示阶段和下载进度。

可点击「取消准备」；正在准备时重新打开面板也能继续查看进度和最近日志。首次下载可能需要数分钟，最长等待 15 分钟；再次打开复用安装结果。多个工作区共享一次安装，取消其中一个不会中断其他工作区；取消最后一个等待者也会先完成当前系统软件包操作，避免强行中断包管理器。

Selkies 2.1.0 和 Chrome for Testing 稳定版从官方 HTTPS 地址下载，安装到远程运行 Host 用户的 `~/.pier/browser-runtime`（或 `PIER_DIR/browser-runtime`），无需 Docker、FUSE 或完整桌面。Selkies 在执行 AppImage 解包前核对固定 SHA-256；Chrome 下载核对 Google Storage 的 MD5 和文件长度，解压后校验版本。只在安装成功后记录可执行文件位置，失败或取消会清理本次临时文件。已有系统浏览器、Selkies 或显式指定的程序会优先复用，不修改浏览器登录配置。

远程浏览器会随查看区域调整分辨率，窗口自动铺满；高分屏按页面逻辑尺寸显示，保持文字和控件大小。网页上方不再显示 Chrome for Testing「仅适用于自动测试」之类的提示条。打开独立窗口时会关闭内嵌画面。

缺少 Xvfb、Openbox、unzip 或浏览器系统运行库时，会通过 APT（Debian / Ubuntu）、DNF（Fedora 系）或 Pacman（Arch）自动补齐。此步骤需要 root 或运行 Host 用户具备免密 sudo；没有权限时显示具体错误，不弹出隐藏的密码提示，也不读取或保存管理员密码。软件包管理器正在操作时，取消会等待当前步骤完成，避免中断系统包安装。APT 不升级已安装的软件包。系统依赖已经齐全时，整个用户目录安装过程无需管理员权限。

Ubuntu 23.10 起，AppArmor 默认不允许普通程序创建用户命名空间（`kernel.apparmor_restrict_unprivileged_userns = 1`），而 Pier 下载的 Chrome for Testing 没有系统自带的 AppArmor 配置，无法用默认方式启用沙箱。在这类主机上（以及关闭了 `unprivileged_userns_clone` 或把 `user.max_user_namespaces` 设为 0 的主机），Pier 会通过免密 sudo 把 Chrome 自带的沙箱辅助程序安装为浏览器目录下的 `chrome-sandbox`（root 所有、setuid，与 Google Chrome 软件包的做法相同），之后启动不再需要管理员权限，删除 `browser-runtime` 目录即可一并移除。没有免密 sudo 时，浏览器启动失败并提示原因，可配置免密 sudo 后重试，或安装 Google Chrome（Pier 优先使用它，Ubuntu 为它提供了 AppArmor 配置）。Pier 只处理自己下载的浏览器，系统已安装的浏览器和用 `PIER_BROWSER_BIN` 指定的其他程序不做改动。

远程浏览器的 Cookie 加密密钥保存在它的配置目录（`~/.pier/browser-profiles`，仅运行 Host 的用户可读）中，不使用 gnome-keyring、KWallet 等桌面密钥环：远程画面上没有人能解锁密钥环，锁着的密钥环会让浏览器每次启动都等待半分钟。打开浏览器时不等第一个网页加载完，网页较慢时面板显示正在加载。

可用 `PIER_SELKIES_BIN`、`PIER_BROWSER_BIN`、`PIER_XVFB_BIN`、`PIER_OPENBOX_BIN` 指定已有程序的绝对路径；无效的显式路径会提示修正。浏览器仍保留 Chromium 沙箱，不使用 `--no-sandbox`，请使用支持 Chromium 沙箱的普通用户运行 Host。需要离线预装时，可使用 `scripts/install-browser-linux.sh` 安装 Selkies，并由管理员预装 Xvfb、Openbox 和 Chrome / Chromium；原有手动安装路径继续支持。

画面默认为 1440×900、30 fps，嵌入视图按可用空间显示；Selkies 提供键鼠、剪贴板和文件传输。自动剪贴板同步与音频默认关闭。Selkies HTTP 服务及本地查看入口只监听 `127.0.0.1`；页面及连接协商通过独立的 Pier 加密连接转发，WebRTC 媒体由 DTLS-SRTP 加密。每个会话使用随机访问令牌，令牌只在拥有该会话的连接中传递，并放在查看 URL 的 fragment 中；不记录到审计日志。面板的地址栏、标签页、选取和截图以及外部集成的控制都使用私有 CDP 管道，不开放调试端口；只有打开这个浏览器的 Pier 窗口能用面板控制它。远程主机的审计日志记录面板的导航、新建标签页、选取和截图操作（不含网址和网页内容），每秒一次的状态刷新不记录。

WebRTC 优先复用远程 Host 已连接 Relay 提供的 ICE 配置；无 ICE 服务时仍可在可直连的网络使用。跨 NAT 时，可在远程 Host 设置 `PIER_BROWSER_RTC_CONFIG` 指向权限为 `0600` 的 JSON 文件（标准 `{"iceServers":[...]}`，支持自建 STUN / TURN）。这份文件由 Selkies 读取，不在 UI 或日志中展示。Pier Relay 的 WebSocket 转发不等同于 TURN；UDP / ICE 不通时使用兼容连接。

「端口与映射」及聊天、终端中的远程开发服务链接仍可通过端口转发在本机预览。旧协议的 `service` / `network` 浏览器接口保留兼容，新浏览器面板按主机位置选择运行方式。

### 定时任务

桌面左侧的时钟入口打开「定时任务」，可以创建单次、固定间隔（分钟）、每日或每周任务，选择工作区、pi / Claude Code / Codex，以及模型和思考程度。每日和每周计划保存 IANA 时区（例如 `Asia/Shanghai`），按该时区的当地时间执行。

任务由工作区所在电脑的 Pier Host 调度（协议 1.36），每次执行创建一个独立会话，直接在该工作区目录运行，并沿用工作区审批策略。可暂停 / 恢复、编辑、删除、立即执行和停止本次运行；暂停不会中止正在执行的会话。「运行记录」显示结果摘要、失败原因和待确认状态，未读结果会在时钟入口显示提示点；打开会话可以查看完整过程或处理审批。支持集中管理已配对电脑上的任务，旧版电脑需先更新 Pier。

执行时需要保持工作区所在电脑开机并运行 Pier；关闭桌面窗口并常驻托盘不影响调度，退出 Pier 后停止调度。恢复运行后，错过的计划只补执行一次；同一任务不会并发，上一轮未结束时跳过重复周期，每台电脑最多并发 4 个任务。重启前未结束的运行标记为中断，不自动重放。立即执行不改变原计划，已完成的单次任务可以编辑时间后重新安排。

任务和最近运行记录保存在 `~/.pier/scheduled-tasks.json`（或 `PIER_DIR` 下，权限 0600），最多 100 个任务，每个任务保留最近 50 次运行，每台电脑最多保留 500 条运行记录。删除任务会删除其运行记录，但保留已生成的 Agent 会话。设计参考 [OpenAI 官方定时任务文档](https://developers.openai.com/codex/app/automations)。

### 用量统计

桌面左侧的柱状图入口打开「用量统计」，汇总这台电脑和已添加的其他电脑上，Pier 工作区里所有 Agent 会话的 token 用量（pi、Claude Code、Codex、OpenCode、Hermes，含它们的 Subagent）。顶部可以选择今天、近 7 天、近 30 天或全部，按电脑、按 Agent 筛选：

- **汇总**：总 token、请求数与会话数，输入（未命中缓存的提示词）、输出、缓存读取（及命中率）、缓存写入和费用。pi、OpenCode、Hermes 记录了费用的请求按记录计；Agent 没有记录费用的请求（Claude Code、Codex，以及 pi 等通过中转或自定义服务商使用、没有价格的模型），按 pi 模型目录中模型厂商自己的官方价格估算，金额前显示「≈」，悬停可查看说明。价格来自 Pier 仓库每天按 pi 模型目录更新的价格文件：各电脑的 Host 在打开用量统计时最多每天一次，经 GitHub 或加速镜像在后台同步它，同步不到时使用随 Pier 打包的一份，所以没装 pi 的电脑也能估算（不想联网获取时设置环境变量 `PIER_MODEL_PRICES_URL=off`）。估算用的是官方价格，通过中转、订阅或优惠价使用时，实际扣费可能不同；模型不在目录中或使用 fast 模式时，这些请求不计入费用。
- **每日用量**：按 Agent 分色的堆叠柱状图，鼠标悬停查看当天各 Agent 的用量；选「全部」且跨度超过 3 个月时按月显示。
- **用量构成**：按 Agent、模型、工作区或电脑分组，列出 token、占比、输入、输出、缓存读取、请求、会话数和费用。
- **用量最多的会话**：点击打开对应会话。

统计由各电脑的 Pier Host 读取 Agent 自己的会话记录完成，不调用模型、不消耗额度；第一次统计需要读完所有会话文件，之后只读有变化的。已删除的会话、不在 Pier 工作区里的会话（例如在终端里其他目录运行的 `claude`）不计入。分叉的会话复制了分叉前的回复，这部分只算在原会话里。Hermes 只记录每个会话的合计，整个会话的用量计在它最后活动的那天。其他电脑需要运行支持协议 1.68 的 Pier，未连接或版本较旧的电脑会在页面顶部提示，不计入合计。手机端在首页右上角的柱状图按钮进入，内容相同，会在后台连接所有已配对的电脑后汇总（手机看不到电脑上添加的其他电脑）。

### 语音输入

桌面端的新会话和会话输入栏、手机端会话输入栏均提供麦克风按钮。Mac 桌面默认使用 macOS 系统语音识别（macOS 10.15+），无需接口地址、模型或 API Key；首次使用需允许麦克风和语音识别权限。系统支持时优先在设备上识别，否则可能使用 Apple 在线服务。系统模式每段最多 1 分钟，识别语言默认跟随系统，可在「设置 → 常规 → 语音输入」中选择普通话、粤语、英语或日语。系统模式直接使用当前 Mac，与会话所在电脑及 Host 版本无关。

Windows 桌面默认使用已安装的 Windows 系统语音识别引擎（SAPI），在本机离线识别，无需接口地址或 API Key。首次使用需允许麦克风权限；如果没有识别引擎或缺少所选语言，请在 Windows 语言设置中安装相应语音组件，或切换自定义服务。此功能使用系统 SAPI 引擎；Windows 的 `Win + H` 听写是另一条输入途径，也可以在聊天输入框中直接使用。

Linux 桌面支持本机 whisper.cpp 离线识别。Linux 没有统一的系统听写接口，需要先安装 [whisper.cpp](https://github.com/ggml-org/whisper.cpp)，下载模型，然后在「设置 → 常规 → 语音输入」中选择 `whisper-cli` 可执行文件和模型文件。中文等多语言识别使用 `ggml-base.bin` 等多语言模型；名称含 `.en` 的模型只支持英语。可执行文件也可以填写 PATH 中的 `whisper-cli`。语言留空自动检测。Windows 和 Linux 每段最多 2 分钟，系统/本机识别直接在运行界面的电脑上完成，不依赖 Host 或会话所在的远程电脑。

手机端默认使用手机系统的语音识别（Android 的系统语音识别服务、iOS 的 Apple 语音识别），无需连接电脑，也不用填写接口地址、模型或 API Key；首次使用需允许麦克风（iOS 还有语音识别）权限。说话时由系统识别服务实时转成文字，中途停顿会继续听，点击停止后把这段话填入草稿，每次最多 2 分钟；识别可能需要联网，取决于手机的识别服务。在会话右上角的「⋯ → 语音设置」中可以在「手机系统识别」和「电脑语音服务」之间切换，并选择识别语言（默认跟随系统，可选普通话简体 / 繁体、粤语、英语、日语）；Android 上会显示当前使用的识别服务包名。选择只保存在这台手机。Android 手机没有注册任何语音识别服务时（例如部分没有 Google 服务的国行手机），「手机系统识别」不可选，语音设置会说明原因，手机端改用电脑语音服务。

所有桌面平台均可在「设置 → 常规 → 语音输入」切换到自定义转写服务，手机端选择「电脑语音服务」时也使用此方式。桌面端的语音配置统一放在设置页，手机端从会话右上角的「⋯ → 语音设置」进入。填写 OpenAI 兼容服务的完整转写地址（例如 `https://example.com/v1/audio/transcriptions`）、模型和 API Key；本地无认证服务可不填 Key，语言留空自动检测，也可填写 `zh` / `en`。桌面使用本机 Host 的配置，手机使用当前连接电脑的配置，目标 Host 需要协议 1.46+。每段最多 2 分钟。手机原生构建包含录音和系统语音识别模块，需要安装新版 App。

点击麦克风开始，再次点击停止并识别；录音上限 4 MiB。文字追加到草稿，已有文字、文件引用和图片保留，可编辑后发送；录音和识别期间暂停发送。可点击「取消」（桌面也可按 Esc）；切换会话或应用进入后台会取消，迟到的结果不会写入新会话。自定义服务模式断开 Host 连接也会取消，录音会经 Host 发送到配置的转写服务；Host 不保存录音，手机临时录音使用后清理。系统模式的临时录音在识别完成、失败、取消或超时后清理。API Key 只保存在 Host 的私有配置文件中，不回传给客户端；更换服务地址需要重新填写 Key。浏览器预览需 HTTPS 或 localhost，实际录音能力取决于系统麦克风和 WebView 的音频支持。

### 开机自启

在桌面端「设置 → 常规」选择本机，开启「应用 → 开机自启」后，Pier 会在登录这台电脑时自动启动并留在托盘，Host 与远程访问按已有配置运行；点击托盘图标或再次打开 Pier 可显示窗口。支持 Windows、macOS 和 Linux 图形桌面，默认关闭，关闭开关会移除 Pier 的系统启动项。设置只作用于本机，浏览器模式和其他电脑的设置页不提供此开关。Linux AppImage 的启动项使用 AppImage 文件路径，启用后请保持该文件的位置。

## 数据与目录

Pier 自身状态保存在 `~/.pier`（可用 `PIER_DIR` 覆盖）：`config.json`（工作区、审批策略与远程访问设置）、`run/host.json`（运行中 Host 的端口与本地 token，权限 0600）、`locks/`（会话文件锁）、`identity.json`（Host 的 X25519 私钥）、`devices.json`（已配对设备）、`audit.log`（远程设备的操作记录）、`context-limits.json` 和 `context-windows.json`（会话压缩上限、模型窗口及新会话默认值）、`progress/`（各会话的进展更新，每个会话一个文件）。这些会话设置文件的权限为 0600。
