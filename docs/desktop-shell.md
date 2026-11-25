# Windows 桌面版（可选）

桌面版是同一个 Write 应用的 Tauri 外壳；浏览器使用方式不变。在项目根目录继续运行 `npm start`，开发浏览器版不需要安装 Rust、Tauri 或 WebView2。

## 安装与使用

从 GitHub Actions 的 **Release Desktop (Windows x64)** 构建记录下载 `Write-desktop-win-x64` artifact，解压，核对 `*-setup.exe.sha256` 中的 SHA-256 后运行同名安装程序。安装版内置 Node.js 运行时与生产依赖，不需要另外安装 Node.js 或 npm；需要 Microsoft Edge WebView2 运行时。安装包未配置代码签名，安装前请确认来源与校验值。

- 主窗口提供完整功能；迷你对话窗使用同一角色与剧情线，可看最新回复或返回主窗口。按 **Alt+Space** 或左键点击悬浮球可显示/隐藏迷你窗；右键悬浮球可显示/隐藏最近回复气泡，拖动可移动悬浮球。点击气泡正文进入轻聊，点击 **×** 隐藏气泡并暂停自动弹出；可从悬浮球或托盘重新打开。
- 如果快捷键被系统或其他程序占用，可用悬浮球打开迷你窗，或用托盘恢复主窗口。托盘也可开关悬浮球、最近回复气泡与气泡的空闲自动收起。
- 关闭主窗口会隐藏到托盘；要结束应用和它启动的本机后台服务，请从托盘选择退出。
- 后台服务使用独立的 `127.0.0.1` 端口；普通浏览器保留原有 Host、Origin 与 CSP 校验。桌面 IPC 仅供指定窗口标签及对应资源页使用；主窗口和迷你窗还必须匹配当前后台的确切回环端口与页面。模型设置与浏览器版一致，在线模型仍需联网与相应的 API Key。
- 源码调试默认使用仓库的 `data/`；安装版默认使用 `%LOCALAPPDATA%\local.write.yangzhimao\data`。两者均可用绝对路径环境变量 `DATA_DIR` 指向已有的浏览器版数据；建议先退出另一个实例，同一数据目录不要同时打开两个实例。备份或迁移请先退出应用，再复制整个数据目录。
- 本地 Agent 可与一个桌面实例同时读写同一数据目录。安装目录的 `backend\runtime\node.exe` 可直接运行同目录下的 `backend\mcp\server.mjs`（均在 Agent 配置中填绝对路径），然后用 `DATA_DIR` 指向桌面存档。配置与权限见 [Agent 接入](../BOOTSTRAP.md)。无需再启动一个 HTTP 后端。
- 排查插件故障时，可从托盘选择「安全模式重启」，也可用 `SAFE_MODE=1` 环境变量或 `--safe-mode` 参数启动。本次运行不加载白名单插件，存档不删除。

## 源码调试

在 Windows x64 安装 Node.js 22+、Rust stable MSVC 工具链、Visual Studio 的 **使用 C++ 的桌面开发** 工作负载与 WebView2。具体系统准备见 [Tauri Windows 前置要求](https://v2.tauri.app/start/prerequisites/#windows)。在项目根目录运行：

```powershell
npm ci
rustup toolchain install stable-x86_64-pc-windows-msvc --profile minimal
cargo +stable install tauri-cli --version 2.12.6 --locked
Push-Location apps/desktop
cargo +stable tauri dev --no-dev-server
Pop-Location
```

Tauri 会直接启动源码后台，无须另开 `npm start`。`--no-dev-server` 让悬浮球和气泡通过 Tauri 自己的资源协议加载，而不是额外的 HTTP 开发服务器。源码调试可以使用 PATH 上的 Node.js；对安装版则不回退到系统 Node.js。

Windows 下外壳把直接启动的 Node 子进程加入 Job Object 后，才经 stdin 通知它启动服务。外壳先等待该子进程报告绑定地址，再确认 `GET /api/health` 成功。退出时先关闭 stdin，让启动器调用既有 `SIGTERM` 清理逻辑；仍残留的进程由 Job Object 整树终止。

## 制作安装包

[桌面版工作流](../.github/workflows/release-desktop-win64.yml)支持手动运行及 `v*.*.*` 标签触发。它验证官方 Windows x64 Node.js ZIP 的 SHA-256，构建 [NSIS 安装程序](https://v2.tauri.app/distribute/windows-installer/)，并上传安装程序和校验文件。它不会创建 GitHub Release，也不会改动便携包发布流程。

本地打包时，从 [Node.js 官方发行页](https://nodejs.org/en/download/archive/v22.23.4) 下载 Windows x64 ZIP，按官方 `SHASUMS256.txt` 核对 SHA-256 后解压。确保 `apps/desktop/bundle/` 中只有占位文件 `.gitkeep`，在仓库根目录运行：

```powershell
npm ci
./apps/desktop/stage-backend.ps1 -NodeRuntime 'C:\Downloads\node-v22.23.4-win-x64'
Push-Location apps/desktop
cargo +stable tauri build --target x86_64-pc-windows-msvc --bundles nsis -- --locked
Pop-Location
```

安装程序位于 `apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。资源暂存只复制后端、前端、内置插件、生产依赖及 Node.js 运行时，不复制对话存档、插件白名单、模型密钥或本地自定义插件。
