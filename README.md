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

## 接入 Antigravity（支持一键安装与 Plugin 模式）

### 方式 1：一键脚本（macOS / Linux / WSL / Windows 通用）

```bash
npm run setup:antigravity
```
会自动把 `boardpilot` 写入 `~/.gemini/config/mcp_config.json`，并同时安装 `boardpilot-debug` 嵌入式调试 Skill！

### 方式 2：作为 Antigravity Plugin 安装

仓库根目录已内置标准插件清单（`plugin.json`、`mcp_config.json`、`skills/boardpilot-debug/SKILL.md`）：

```bash
agy plugin install /path/to/BoardPilot
```

### 方式 3：Codex CLI 一键配置

```bash
npm run setup:codex
```

---

## 真实项目在 WSL / 本地 IDE 中如何与 BoardPilot 协同？

你**直接用 Antigravity / Codex 打开你自己的嵌入式项目目录**即可，无需把项目搬进 BoardPilot：
- **Antigravity / Codex**：用自身的文件与终端工具直接读/改你的源码、识别当前板型的构建工具链（`idf.py` / `west` / `pio` / `make` / `openocd`）并执行编译和烧录。
- **BoardPilot（后台 + 浏览器 `http://127.0.0.1:3456`）**：专职负责实时可视化多串口/多 Telnet 终端、中心框直接交互输入（含 `Raw` 模式）、日志分析、烧录期间自动释放/重连串口（`boardpilot_pause_serial` / `boardpilot_resume_serial`）以及 AI 提醒人工操作硬件。

**WSL2 推荐接法**：
- **方案 A（推荐）**：BoardPilot 直接跑在 WSL 内，Windows 浏览器访问 `http://127.0.0.1:3456`，用 Windows `usbipd-win` 把 USB 串口透传到 WSL（`usbipd attach --wsl --busid <BUSID>`）。
- **在界面里映射 Windows COM**：左侧“连接”区域和“+ 串口”弹窗中会显示“映射 Windows COM 到 WSL”按钮（仅在 WSL 环境中出现）。点击后会列出 Windows COM 口及 usbipd-win 状态，可按设备执行“绑定并映射”或“映射到 WSL”。首次绑定未共享设备时，Windows 会弹出 UAC 授权窗口，请点击“是”；映射成功后串口列表会自动刷新，选择新出现的 `/dev/ttyUSB*` 或 `/dev/ttyACM*` 即可。前提是 Windows 已安装 usbipd-win（`winget install --id dorssel.usbipd-win -e`）且 WSL 的 Windows 互操作可用。如需把设备还给 Windows，可在 Windows 终端执行 `usbipd detach --busid <BUSID>`。
- **方案 B（串口留 Windows）**：Windows 运行 `HOST=0.0.0.0 npm start` 管 `COM` 口；WSL 里运行 `npm run setup:antigravity -- --url http://<Windows宿主机IP>:3456`。

## 接入 Codex Desktop（Codex Plugin + 内置浏览器面板）

仓库已内置标准 Codex Plugin 与本地市场清单（[`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json)、[`.codex-plugin/plugin.json`](.codex-plugin/plugin.json)、[`.mcp.json`](.mcp.json)、[`mcp.json`](mcp.json)）：

1. 在本地执行：
   ```bash
   npm install
   npm run setup:codex
   npm start
   ```
2. 在 Codex Desktop 中使用内置浏览器面板打开 `http://127.0.0.1:3456`（或对 Codex 说：`使用内置浏览器打开 http://127.0.0.1:3456，保持调试面板可见，通过 BoardPilot MCP 操作开发板`）。
3. **两种运行模式（`Standalone` 独立版 vs `Plugin` 插件精简版）**：
   - `BOARDPILOT_MODE=plugin`（`.mcp.json` / `mcp.json` 默认启用）：MCP 工具集收敛为约 14 个核心工具（兼容旧工具调用），前端隐藏与 IDE 重复的 `Files` / `AI Chat` / `MCP` 面板，且默认不自动打开虚拟串口（需演示时可加 `DEMO_SESSION=1`）。
4. **三种人机控制模式**（顶部栏可随时切换）：
   - **Manual**：用户读写，AI 只读观察
   - **Collaborative（默认）**：人机共享会话，烧录/重启/交互命令期间通过会话锁防输入干扰
   - **Autopilot**：AI 自动执行闭环，用户可随时点击切换回 Manual 接管

---

### 提供的 MCP 工具一览

| 工具名 | 说明 |
| --- | --- |
| `boardpilot_open` / `boardpilot_open_workbench` | 确保后台服务启动、获取调试面板地址或打开交互工作台 |
| `boardpilot_snapshot` | **AI 调试现场快照**：一键获取项目、会话、控制锁、近期日志、诊断结果与工作流状态 |
| `boardpilot_status` / `boardpilot_connect` / `boardpilot_disconnect` | 统一查询端口与会话状态、打开/关闭/暂停/重连串口与 Telnet |
| `boardpilot_control` | 切换 `Manual` / `Collaborative` / `Autopilot` 模式，申请与释放会话锁 |
| `boardpilot_exec` | **原子/批量命令执行**：一次调用完成发送、等待提示符（Linux/U-Boot/MSH）并提取干净 `stdout` 与耗时 |
| `boardpilot_send` / `boardpilot_read` / `boardpilot_wait` | 发送命令、**增量游标读取**（`after_seq`/`cursor_id`/`pattern`/`max_bytes`/`dedupe`）、持续监听日志 |
| `boardpilot_trigger` | **本地事件触发器**：数据到达时零轮询即时匹配（如遇到 `Hit any key` 自动发空格、`Kernel panic` 自动抓现场） |
| `boardpilot_analyze_logs` | 自动诊断异常、崩溃与外设错误 |
| `boardpilot_workflow` / `boardpilot_build_flash_verify` | 编译、烧录与一键闭环调试验证 |
| `boardpilot_request_user_action` | 提醒用户在板子/串口上执行人工操作并等待继续 |

---

## 运行冒烟测试

```bash
npm test
```

## License

MIT
