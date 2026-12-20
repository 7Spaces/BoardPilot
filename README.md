# BoardPilot

**Collaborative Embedded Debugging Workbench & MCP Server**  
面向嵌入式开发的开源可视化多串口 / 多 Telnet 调试平台，原生支持 **Codex MCP** 与 **Antigravity MCP** 接入，让 AI 自动完成串口调试、日志分析、代码修改、编译烧录与再次验证；同时所有 AI 操作实时同步显示在用户终端，支持人机协同输入输出，以及 AI 主动提醒用户操作硬件/串口并继续调试。

---

## 核心特性 (v0.1.0)

- **项目管理 (Project Selection)**：支持创建、切换和管理多个嵌入式项目（绑定目标板、工作目录、编译命令、烧录命令、验证正则及快捷命令宏）。
- **多串口 & 多 Telnet**：同时打开多个串口（支持真实硬件 `/dev/ttyUSB*`, `/dev/ttyACM*`, `COM*` 与内置虚拟开发板）和多个 Telnet 会话（内置 IAC 协议协商处理）。
- **可视化多终端工作台**：
  - `Tabs` / `Split 2` / `Grid 2×2` 三种多窗口布局自由切换
  - 实时 WebSocket 流式输出，带 `[AI]` / `[USER]` / `[SYS]` 协同来源标识
  - 过滤搜索、时间戳切换、HEX 发送、CRLF/LF/CR 换行、Ctrl+C、历史命令（`↑`/`↓`）、日志导出
- **Codex MCP & Antigravity MCP 原生接入**：
  - 提供 HTTP MCP (`POST /mcp`) 和独立 Stdio MCP (`node mcp/server.js`)
  - UI 右侧 **AI / MCP** 面板一键复制 `config.toml` 与 `mcp_config.json` 配置
  - 实时展示每一次 AI MCP 工具调用记录
- **闭环嵌入式调试 (Debug → Analyze → Patch → Build → Flash → Verify)**：
  - 自动日志分析器：检测 `HardFault`、`Guru Meditation`、`Kernel panic`、`Watchdog`、`I2C/SPI/CRC` 错误及波特率不匹配
  - 内置项目文件浏览与编辑器，AI 可通过 MCP 直接读写代码
  - **烧录自动释放/重连串口**：烧录前自动暂停占用串口的会话，烧录完成后自动重新打开并等待验证关键字
- **AI 提醒用户协同操作 (`boardpilot_request_user_action`)**：
  - 当需要人工按 `BOOT + RST`、拨动跳线帽或手动输入密码时，AI 可触发顶部醒目提醒横幅和提示音
  - 用户操作完毕并点击 **Done / Continue Debugging**（可附带备注），AI 立即收到反馈及等待期间的串口日志并继续调试

---

## 快速启动

要求：Node.js `>= 18`（无需任何 C++ 原生模块编译，开箱即用）。

```bash
npm install
npm start
```

打开浏览器访问：<http://127.0.0.1:3456>

> **提示**：首次启动会自动打开一个内置的 `Demo MCU Sensor Node` 虚拟串口（`VIRTUAL://UART0`），即使手头没有开发板也能立即体验完整的多终端与 AI 闭环调试流程！
> 如果不需要自动打开示例会话，可运行：`NO_DEMO_SESSION=1 npm start`。

### 真实硬件串口支持

BoardPilot 采用分层串口后端，零编译即可运行：
1. 若系统安装 Python `pyserial`（推荐：`pip install pyserial`），自动使用跨平台 `pyserial` 桥接。
2. Linux / macOS 未安装 `pyserial` 时，自动回退到 Python 标准库 POSIX `termios` 桥接（`scripts/serial_bridge.py`）。

---

## 接入 Codex MCP

在 `~/.codex/config.toml` 中添加（可在 UI 的 **AI / MCP** 面板一键复制带绝对路径的配置）：

```toml
[mcp_servers.boardpilot]
command = "node"
args = ["/path/to/BoardPilot/mcp/server.js"]
env = { BOARDPILOT_URL = "http://127.0.0.1:3456" }
```

## 接入 Antigravity MCP

在 `mcp_config.json` 中添加：

```json
{
  "mcpServers": {
    "boardpilot": {
      "command": "node",
      "args": ["/path/to/BoardPilot/mcp/server.js"],
      "env": {
        "BOARDPILOT_URL": "http://127.0.0.1:3456"
      }
    },
    "boardpilot-http": {
      "url": "http://127.0.0.1:3456/mcp"
    }
  }
}
```

### 提供的 MCP 工具一览

| 工具名 | 说明 |
| --- | --- |
| `boardpilot_list_projects` / `boardpilot_select_project` | 查看/切换当前项目 |
| `boardpilot_list_ports` / `boardpilot_list_sessions` | 扫描串口、列出活跃会话 |
| `boardpilot_open_serial` / `boardpilot_open_telnet` / `boardpilot_close_session` | 打开/关闭串口与 Telnet |
| `boardpilot_send` / `boardpilot_read` / `boardpilot_wait_for` | 发送命令（实时同步显示 `[AI]` 标签）、读取日志、等待正则 |
| `boardpilot_analyze_logs` | 自动诊断异常、崩溃与外设错误 |
| `boardpilot_list_files` / `boardpilot_read_file` / `boardpilot_write_file` | 读取并修改项目源码 |
| `boardpilot_build` / `boardpilot_flash` / `boardpilot_build_flash_verify` | 编译、烧录（自动释放/重连串口）与闭环验证 |
| `boardpilot_request_user_action` | 提醒用户在板子/串口上执行人工操作并等待继续 |

---

## 体验闭环调试 Demo

1. 启动后在 `UART0 Console` 中你会看到一条预设故障：`[ERROR] I2C NACK timeout on addr 0x76 (clock 1000000Hz > max 400000Hz!)`。
2. 点击右侧 **Diag → Analyze Active**，查看自动诊断出的 I2C 时钟超限错误。
3. 在 **Files** 面板打开 `src/config.h`（或让 Codex / Antigravity 通过 MCP 修改），将 `I2C_CLOCK_HZ` 从 `1000000` 改为 `400000` 并保存。
4. 点击顶部 **Build + Flash + Verify**，观察 BoardPilot 自动编译 → 释放串口 → 烧录 → 重连串口 → 检测到 `SYSTEM_READY` 验证通过！
5. 点击 **AI / MCP → Test User Alert** 体验 AI 提醒用户操作硬件并继续调试的交互流程。

## 运行冒烟测试

```bash
npm test
```

## License

MIT
