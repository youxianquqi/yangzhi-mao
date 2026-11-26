# 《养只猫》快速接入指南（Claude Code · 3 分钟本地 stdio）

本指南帮助你用 **Claude Code** 直接连接本机《养只猫》的 stdio MCP 服务（复用你已有的 Claude Code 订阅，与桌面端共享同一本机 `DATA_DIR` 与 `Memory Core`）。

> 多宿主扩展配置（如 Codex、Antigravity 等）将在后续阶段补充；当前优先确保 Claude Code 一套配置即贴即用。

---

## 第一步：确认本机运行环境（1 分钟）

1. **确认 Node.js 26 LTS**
   在终端查看版本与可执行文件路径（建议记录绝对路径，避免 GUI/IDE 找不到 `node`）：
   - Windows (PowerShell):
     ```powershell
     node -v
     (Get-Command node).Source
     ```
     典型路径：`C:/Program Files/nodejs/node.exe`（在 JSON 配置中请使用正斜杠 `/` 或双反斜杠 `\\`）。
   - macOS / Linux:
     ```bash
     node -v
     which node
     ```
     典型路径：`/usr/local/bin/node` 或 `/opt/homebrew/bin/node`。
   要求 Node.js 版本满足 `package.json` 中的 `>=26.0.0`。

2. **安装项目依赖**
   在仓库根目录执行：
   ```bash
   npm ci
   ```
   （离线缓存可用时可执行 `npm ci --offline`。）

3. **选定 `DATA_DIR` 绝对路径**
   `DATA_DIR` 必须是本机、当前用户可写的可信目录绝对路径（首次启动会自动初始化所需目录与 `memory/memory.sqlite`，无需手动建库）：
   - 源码本地直连常用：`<你的仓库绝对路径>/data`（例如 `F:/Code/Write/data`）
   - 若与桌面端共享存档：指向桌面端同一 `DATA_DIR` 绝对路径（Windows 常见为 `C:/Users/<你的用户名>/AppData/Local/local.write.yangzhimao/data`）

---

## 第二步：配置 Claude Code 连接 stdio MCP（1 分钟）

> **重要**：请配置 Claude Code **直接调用 Node 26 启动 `src/mcp/server.ts`**，**不要**填 `npm run mcp`（npm 自身的控制台提示会写入 `stdout` 从而破坏 MCP JSON-RPC 帧协议；`npm run mcp` 仅用于手动排查）。

### 方式 A：项目级 `.mcp.json`（推荐，即贴即用）

在你的工作目录（或本仓库根目录）创建/编辑 `.mcp.json`，将下列路径替换为你的实际绝对路径：

**Windows 示例**：
```json
{
  "mcpServers": {
    "write": {
      "command": "C:/Program Files/nodejs/node.exe",
      "args": [
        "--experimental-strip-types",
        "F:/Code/Write/src/mcp/server.ts"
      ],
      "env": {
        "DATA_DIR": "F:/Code/Write/data"
      }
    }
  }
}
```

**macOS / Linux 示例**：
```json
{
  "mcpServers": {
    "write": {
      "command": "/usr/local/bin/node",
      "args": [
        "--experimental-strip-types",
        "/path/to/Write/src/mcp/server.ts"
      ],
      "env": {
        "DATA_DIR": "/path/to/Write/data"
      }
    }
  }
}
```

### 方式 B：用 Claude Code CLI 一条命令写入

```bash
claude mcp add-json write '{"command":"C:/Program Files/nodejs/node.exe","args":["--experimental-strip-types","F:/Code/Write/src/mcp/server.ts"],"env":{"DATA_DIR":"F:/Code/Write/data"}}'
```
（macOS / Linux 请把其中的 Node 与仓库/`DATA_DIR` 路径改为本机绝对路径。）

---

## 第三步：加载 `SKILL.md` 并验证连通（1 分钟）

1. **加载行为规范**：
   - 若在仓库目录启动 Claude Code，可直接在对话中要求其先读取仓库根目录的 [SKILL.md](SKILL.md)；
   - 若在其他目录使用，可将 [SKILL.md](SKILL.md) 复制到 `~/.claude/skills/write-cat-companion/SKILL.md` 供全局复用。
2. **验证连通**：
   在 Claude Code 中输入：
   > 请调用 `write` MCP 的 `get_runtime_status` 和 `list_characters` 检查当前状态。
   若返回 `status: "ready"`、`protocol: "mcp-stdio"` 与角色列表（空目录返回 `characters: []` 即正常），说明接入完成。

---

## 本机隐私边界

- **零监听网络端口**：本 MCP 服务仅通过本机 `stdio` 与宿主通信，不启动 HTTP 服务，也不应通过反向代理暴露给局域网或公网。
- **密钥与路径隔离**：`DATA_DIR/secrets.json`（桌面端保存的模型密钥，Unix `0o600`）绝不会被 MCP 工具读取、写入或返回；MCP 错误输出与 `stderr` 诊断均会脱敏本地路径、堆栈与密钥特征。
- **可控安全模式**：在 `env` 中设置 `"SAFE_MODE": "1"` 可开启安全模式标记（可通过 `get_runtime_status` 的 `safeMode` 字段核对）。
- **出站责任边界**：MCP 进程自身不主动请求云端模型，但 Claude Code 会把工具返回的角色设定、对话片段与召回记忆送入你选择的模型上下文；若 `DATA_DIR` 含私密对话，请仅在信任当前模型宿主的前提下接入。

---

## 停机整目录备份与恢复

所有持久化状态统一收敛在同一个 `DATA_DIR` 中（包含 `instance.json`、`characters/`、`threads/`、`archives/`、`memory/memory.sqlite` 及 `-wal`/`-shm`、`locks/`、`secrets.json`、`plugins.json`）：

1. **备份前务必完全停机**：
   - 先退出桌面端应用，并退出已连接该 `DATA_DIR` 的 Claude Code / MCP 会话（`server.ts` 会在收到 `SIGINT` / `SIGTERM` 或 `stdin` 关闭时排空在途请求并安全关闭 SQLite 连接）。
2. **整目录冷备份**：
   - 完整复制整个 `DATA_DIR` 目录（例如复制到 `DATA_DIR_backup_YYYYMMDD/`）。
   - **切勿**在运行中单独拷贝 `memory.sqlite` 而漏掉 `memory.sqlite-wal` / `memory.sqlite-shm`，也不要只备份 `characters/` 而漏掉 `instance.json` 或 `memory/`。
3. **整目录恢复**：
   - 先停机，再将完整备份目录整体还原到目标 `DATA_DIR`；不要把不同时间点备份的 `characters/` 与 `memory/` 混拼，否则可能触发 `STORE_INSTANCE_MISMATCH` 或历史对账异常。
