'use strict';

const fs = require('fs');
const path = require('path');
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash } = require('./symbolizer');

const PROTOCOL_VERSION = '2024-11-05';
const WORKBENCH_URI = 'ui://boardpilot/workbench.html';
const WORKBENCH_HTML_PATH = path.resolve(__dirname, '..', 'mcp', 'ui-workbench.html');

const MCP_RESOURCES = [
  {
    uri: WORKBENCH_URI,
    name: 'BoardPilot Embedded Terminal Workbench',
    description: 'Interactive multi-serial & multi-Telnet workbench embedded natively inside Antigravity App (side panel & full-page).',
    mimeType: 'text/html;profile=mcp-app',
  },
];

const MCP_TOOLS = [
  {
    name: 'boardpilot_open_workbench',
    description: 'Open the interactive BoardPilot Multi-Serial & Telnet Terminal Workbench right inside Antigravity App (side panel beside the conversation, or full-page from Plugins in the left sidebar). Allows live terminal I/O, baud switching, Enter-to-reconnect, log diagnostics, high-risk guard approval, and quoting terminal output directly into the Antigravity conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID to focus when opening the workbench' },
      },
    },
    _meta: {
      ui: {
        resourceUri: WORKBENCH_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'BoardPilot Terminal' },
          { type: 'global', title: 'BoardPilot Workbench' },
        ],
      },
    },
  },
  {
    name: 'boardpilot_ui_poll',
    description: 'App-only UI helper: fetch active sessions, incremental log entries, and pending guard/prompt alerts for the embedded Antigravity MCP App view.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceSeq: { type: 'number' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'boardpilot_ui_send',
    description: 'App-only UI helper: send user-typed terminal input from the embedded Antigravity MCP App view.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        data: { type: 'string' },
        lineEnding: { type: 'string' },
        control: { type: 'string', enum: ['ctrl-c', 'ctrl-d', 'break'] },
      },
      required: ['sessionId'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'boardpilot_ui_resolve_guard',
    description: 'App-only UI helper: approve or reject a blocked dangerous command from the embedded Antigravity MCP App view.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        approved: { type: 'boolean' },
        note: { type: 'string' },
      },
      required: ['id', 'approved'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'boardpilot_ui_resolve_prompt',
    description: 'App-only UI helper: confirm or cancel an AI-to-User action prompt from the embedded Antigravity MCP App view.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'cancelled'] },
        note: { type: 'string' },
      },
      required: ['id'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'boardpilot_list_projects',
    description: 'List all configured embedded projects in BoardPilot and show which one is currently active.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_select_project',
    description: 'Switch the active embedded project in BoardPilot.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project ID to activate' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'boardpilot_list_ports',
    description: 'Scan host serial ports (real hardware ports plus built-in virtual MCU ports).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_list_sessions',
    description: 'List all open multi-Serial and multi-Telnet sessions along with status and byte counters.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_open_serial',
    description: 'Open a new serial port session (real hardware port or VIRTUAL://UART0). The session immediately appears in the user visual terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'string', description: 'Serial device path (e.g. /dev/ttyUSB0, COM3, or VIRTUAL://UART0)' },
        baudRate: { type: 'number', description: 'Baud rate (default 115200)' },
        dataBits: { type: 'number', description: 'Data bits (default 8)' },
        parity: { type: 'string', description: 'Parity: N, E, O (default N)' },
        stopBits: { type: 'number', description: 'Stop bits: 1 or 2 (default 1)' },
        name: { type: 'string', description: 'Friendly tab name shown in the UI' },
      },
      required: ['port'],
    },
  },
  {
    name: 'boardpilot_open_telnet',
    description: 'Open a new Telnet session (real host:port or virtual embedded Linux target).',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Target hostname or IP (default 127.0.0.1)' },
        port: { type: 'number', description: 'Telnet TCP port (default 23)' },
        virtual: { type: 'boolean', description: 'If true, connects to built-in virtual embedded Linux target' },
        name: { type: 'string', description: 'Friendly tab name shown in the UI' },
      },
    },
  },
  {
    name: 'boardpilot_close_session',
    description: 'Close an open Serial or Telnet session.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_pause_serial',
    description: 'Temporarily release connected serial ports (without closing the user terminal tab) before running a flash command in your own IDE/WSL terminal. Always call boardpilot_resume_serial afterwards.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'boardpilot_resume_serial',
    description: 'Re-open serial ports previously paused by boardpilot_pause_serial so live logging resumes in the same terminal tab.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Session IDs returned by boardpilot_pause_serial (omit to resume all paused serial sessions)',
        },
      },
    },
  },
  {
    name: 'boardpilot_reconnect_session',
    description: 'Reconnect a disconnected or errored Serial or Telnet session while preserving the same tab and log buffer.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to reconnect' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_set_baudrate',
    description: 'Dynamically switch the baud rate of an open serial session (supports high baud rates like 921600, 1500000, 2000000, 3000000) without closing the terminal tab.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target serial session ID' },
        baudRate: { type: 'number', description: 'New baud rate (e.g. 115200, 921600, 1500000, 2000000, 3000000)' },
      },
      required: ['sessionId', 'baudRate'],
    },
  },
  {
    name: 'boardpilot_send',
    description: 'Send a command, raw text, hex bytes, or control key (ctrl-c, ctrl-d, break) to a session. Every AI command is tagged [AI] and streamed live to the user terminal. High-risk flash/erase commands trigger an interactive user approval dialog before executing.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session ID' },
        data: { type: 'string', description: 'Text or hex string to send' },
        lineEnding: { type: 'string', description: 'Line ending: \\r\\n, \\n, \\r, or empty string (default \\r\\n)' },
        hex: { type: 'boolean', description: 'Send data as raw hex bytes' },
        control: { type: 'string', enum: ['ctrl-c', 'ctrl-d', 'break'], description: 'Send a control signal instead of text' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_read',
    description: 'Read buffered output from a Serial or Telnet session (optionally starting after a sequence cursor). Each entry includes millisecond timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceSeq: { type: 'number', description: 'Return only entries with seq > sinceSeq' },
        maxEntries: { type: 'number', description: 'Maximum entries to return (default 200)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_search_saved_logs',
    description: 'Search or read the persistent disk log file (with millisecond timestamps) for a session, allowing recovery of early boot or long stress-test logs even after scrolling past the in-memory ring buffer.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        query: { type: 'string', description: 'Optional regex or substring to search inside the saved log file' },
        tailLines: { type: 'number', description: 'When query is empty, return the last N lines (default 200)' },
        maxMatches: { type: 'number', description: 'Maximum matching lines to return (default 100)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_wait_for',
    description: 'Wait until a regex or substring pattern appears in a session stream (useful after sending reboot, U-Boot tftp/sf/nand flash commands, or flashing). Supports up to 10 minutes (600000ms) for large flash writes.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        pattern: { type: 'string', description: 'Regex or plain text pattern to wait for' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 10000, max 600000)' },
      },
      required: ['sessionId', 'pattern'],
    },
  },
  {
    name: 'boardpilot_enter_uboot',
    description: 'Deterministically intercept U-Boot / bootloader autoboot countdown in <10ms (zero LLM latency) and wait until the U-Boot prompt (=> or U-Boot>) appears. Optionally send a reboot command first, or arm before asking the user to power-cycle/reset the board.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target serial session ID' },
        rebootCmd: { type: 'string', description: 'Optional command to send after arming listener (e.g. "reboot")' },
        triggerPattern: { type: 'string', description: 'Countdown trigger regex (default: "Hit any key|stop autoboot|Press.*abort|interrupt autoboot")' },
        promptPattern: { type: 'string', description: 'U-Boot prompt regex (default matches "=>", "U-Boot>", "uboot>", "boot>")' },
        interruptKey: { type: 'string', description: 'Key to send on trigger (default "\\r", or " ", "ctrl-c", etc.)' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 30000, max 300000)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_analyze_logs',
    description: 'Run embedded log diagnostics on a session to detect HardFaults, Guru Meditation panics, watchdogs, I2C/SPI/CRC errors, config mismatches, and baud rate issues.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        maxLines: { type: 'number', description: 'Recent entries to scan (default 500)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_symbolize_crash',
    description: 'Decode MCU/kernel crash addresses (PC, LR, Backtrace, Oops) into exact function names and source file:line using the project ELF file and cross-toolchain addr2line. Pass the elfPath you built/flashed (or omit to auto-discover .elf/vmlinux in the project).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to extract crash addresses from (optional if addresses or logText provided)' },
        addresses: { type: 'array', items: { type: 'string' }, description: 'Optional explicit hex addresses to decode (e.g. ["0x400d2a1c"])' },
        elfPath: { type: 'string', description: 'Path to the built/flashed .elf or vmlinux file (absolute or relative to project root)' },
        addr2linePath: { type: 'string', description: 'Optional explicit path or binary name of project cross-toolchain addr2line (e.g. arm-none-eabi-addr2line, xtensa-esp32s3-elf-addr2line)' },
        projectId: { type: 'string' },
      },
    },
  },
  {
    name: 'boardpilot_list_files',
    description: 'List source files in the active embedded project workspace.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
  },
  {
    name: 'boardpilot_read_file',
    description: 'Read a source/config file inside the active embedded project.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside project root' },
        projectId: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'boardpilot_write_file',
    description: 'Modify or create a source/config file inside the active embedded project to fix bugs before rebuilding and re-flashing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside project root' },
        content: { type: 'string', description: 'New file content' },
        projectId: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'boardpilot_run_command',
    description: 'Run any board-specific shell command (build, flash, erase, probe, test, etc.) in the active project root. Inspect the project files first to discover the right toolchain/command for this board. Set releaseSerial=true when flashing so BoardPilot automatically pauses and re-opens connected serial ports.',
    inputSchema: {
      type: 'object',
      properties: {
        cmd: { type: 'string', description: 'Shell command to run in the active project root (e.g. "idf.py build", "pio run -t upload", "west flash", "make flash")' },
        releaseSerial: { type: 'boolean', description: 'If true, temporarily release connected serial ports before running and automatically re-open them afterwards (use for flashing)' },
        projectId: { type: 'string', description: 'Optional project ID (defaults to active project)' },
      },
      required: ['cmd'],
    },
  },
  {
    name: 'boardpilot_update_project',
    description: 'Update metadata or discovered build/flash/verify commands for a project after inspecting its codebase (optional, lets UI quick buttons reuse what AI discovered).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project ID to update (defaults to active project)' },
        board: { type: 'string' },
        buildCmd: { type: 'string' },
        flashCmd: { type: 'string' },
        verifyPattern: { type: 'string' },
      },
    },
  },
  {
    name: 'boardpilot_build',
    description: 'Build the active embedded project using its configured build command (or pass customCmd). If no buildCmd is set, inspect project files and use boardpilot_run_command instead.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        customCmd: { type: 'string' },
      },
    },
  },
  {
    name: 'boardpilot_flash',
    description: 'Flash the active embedded project firmware using its configured flash command (or pass customCmd). Automatically releases and re-opens connected serial ports around flashing.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        customCmd: { type: 'string' },
        autoReopenSerial: { type: 'boolean' },
      },
    },
  },
  {
    name: 'boardpilot_build_flash_verify',
    description: 'Execute Build -> Flash (auto-release/reopen serial) -> Wait for verify pattern -> Analyze logs when buildCmd/flashCmd are configured on the project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sessionId: { type: 'string' },
        verifyPattern: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'boardpilot_request_user_action',
    description: 'Alert the user in the BoardPilot UI to perform a manual serial/hardware step (e.g. hold BOOT + press RST, toggle jumper, type password, confirm LED state), wait for them to click Continue or respond, and return their note plus all serial output captured during the wait.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID associated with the prompt' },
        title: { type: 'string', description: 'Short alert title shown prominently in the UI' },
        instruction: { type: 'string', description: 'Clear instruction telling the user what to do on the board or terminal' },
        timeoutMs: { type: 'number', description: 'How long to wait for user confirmation (default 120000)' },
        wait: { type: 'boolean', description: 'Wait synchronously for user response (default true)' },
      },
      required: ['title', 'instruction'],
    },
  },
];

function buildMcpConfigs(serverUrl) {
  const mcpEntry = path.resolve(__dirname, '..', 'mcp', 'server.js');
  const codexToml = `[mcp_servers.boardpilot]
command = "node"
args = ["${mcpEntry}"]
env = { BOARDPILOT_URL = "${serverUrl}" }
`;
  const antigravityJson = JSON.stringify(
    {
      mcpServers: {
        boardpilot: {
          command: 'node',
          args: [mcpEntry],
          env: {
            BOARDPILOT_URL: serverUrl,
          },
        },
        'boardpilot-http': {
          url: `${serverUrl}/mcp`,
        },
      },
    },
    null,
    2
  );
  return { serverUrl, mcpEntry, codexToml, antigravityJson };
}

class McpDispatcher {
  constructor({ eventBus, settingsManager, projectManager, sessionManager, guard, builder, prompts }) {
    this.eventBus = eventBus;
    this.settingsManager = settingsManager;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.guard = guard;
    this.builder = builder;
    this.prompts = prompts;
    this.activity = [];
  }

  getActivity() {
    return this.activity.slice(-40).reverse();
  }

  _recordActivity(tool, args, status, durationMs, summary) {
    const item = {
      id: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      tool,
      args,
      status,
      durationMs,
      summary: String(summary || '').slice(0, 180),
    };
    this.activity.push(item);
    if (this.activity.length > 100) this.activity.shift();
    this.eventBus.emit('mcp_activity', item);
  }

  async _enforceGuard({ command, sessionId = null, channel = 'serial' }) {
    if (!this.guard || !command) return { allowed: true };
    const check = this.guard.inspect(command);
    if (!check.dangerous) return { allowed: true };
    const decision = await this.guard.requestApproval({
      sessionId,
      channel,
      command: check.command,
      reason: check.reason,
      ruleId: check.ruleId,
    });
    if (decision.approved) return { allowed: true, approvedByUser: true };
    return {
      allowed: false,
      blockedByGuard: true,
      status: decision.record.status,
      ruleId: check.ruleId,
      reason: check.reason,
      command: check.command,
      note: decision.record.note || '',
      message: `Dangerous command blocked by BoardPilot Safety Guard (${decision.record.status}): ${check.reason}`,
    };
  }

  async callTool(name, args = {}) {
    const t0 = Date.now();
    try {
      let result;
      switch (name) {
        case 'boardpilot_list_projects':
          result = this.projectManager.list();
          break;
        case 'boardpilot_select_project':
          result = this.projectManager.select(args.projectId);
          this.eventBus.emit('project_changed', result);
          break;
        case 'boardpilot_list_ports':
          result = await this.sessionManager.listPorts();
          break;
        case 'boardpilot_list_sessions':
          result = { sessions: this.sessionManager.list() };
          break;
        case 'boardpilot_open_serial':
          result = this.sessionManager.openSerial(args);
          break;
        case 'boardpilot_open_telnet':
          result = this.sessionManager.openTelnet(args);
          break;
        case 'boardpilot_close_session':
          result = this.sessionManager.close(args.sessionId);
          break;
        case 'boardpilot_pause_serial': {
          const pausedSessions = this.sessionManager.pauseSerialForFlash();
          result = { ok: true, pausedSessions };
          break;
        }
        case 'boardpilot_resume_serial': {
          const ids =
            Array.isArray(args.sessionIds) && args.sessionIds.length > 0
              ? args.sessionIds
              : this.sessionManager
                  .list()
                  .filter((s) => s.pausedForFlash)
                  .map((s) => s.id);
          this.sessionManager.resumeSerialAfterFlash(ids);
          result = { ok: true, resumedSessions: ids };
          break;
        }
        case 'boardpilot_reconnect_session':
          result = this.sessionManager.reconnect(args.sessionId);
          break;
        case 'boardpilot_set_baudrate':
          result = this.sessionManager.setBaudRate(args.sessionId, args.baudRate);
          break;
        case 'boardpilot_send': {
          if (!args.hex && !args.control && args.data) {
            const gate = await this._enforceGuard({
              command: args.data,
              sessionId: args.sessionId,
              channel: 'serial',
            });
            if (!gate.allowed) {
              result = { ok: false, ...gate };
              break;
            }
          }
          result = this.sessionManager.send(args.sessionId, args.data || '', {
            source: 'ai',
            lineEnding: args.lineEnding !== undefined ? args.lineEnding : '\r\n',
            hex: args.hex,
            control: args.control,
          });
          break;
        }
        case 'boardpilot_read':
          result = this.sessionManager.read(args.sessionId, {
            sinceSeq: args.sinceSeq,
            maxEntries: args.maxEntries,
          });
          break;
        case 'boardpilot_search_saved_logs':
          result = this.sessionManager.searchSavedLog(args.sessionId, {
            query: args.query || '',
            tailLines: args.tailLines,
            maxMatches: args.maxMatches,
          });
          break;
        case 'boardpilot_wait_for':
          result = await this.sessionManager.waitFor(args.sessionId, args.pattern, args.timeoutMs);
          break;
        case 'boardpilot_enter_uboot':
          result = await this.sessionManager.enterUboot(args.sessionId, {
            rebootCmd: args.rebootCmd,
            triggerPattern: args.triggerPattern,
            promptPattern: args.promptPattern,
            interruptKey: args.interruptKey,
            timeoutMs: args.timeoutMs,
          });
          break;
        case 'boardpilot_analyze_logs': {
          const read = this.sessionManager.read(args.sessionId, { maxEntries: args.maxLines || 500 });
          result = analyzeLogs(read.entries, { maxLines: args.maxLines || 500 });
          break;
        }
        case 'boardpilot_symbolize_crash': {
          const proj = args.projectId ? this.projectManager.getById(args.projectId) : this.projectManager.getActive();
          let logText = '';
          if (args.sessionId) {
            const read = this.sessionManager.read(args.sessionId, { maxEntries: 500 });
            logText = read.text || '';
          }
          result = symbolizeCrash({
            logText,
            addresses: args.addresses,
            elfPath: args.elfPath || '',
            addr2linePath: args.addr2linePath || '',
            projectRoot: proj ? proj.rootPath : '',
          });
          break;
        }
        case 'boardpilot_list_files':
          result = { files: this.projectManager.listFiles(args.projectId) };
          break;
        case 'boardpilot_read_file':
          result = this.projectManager.readFile(args.path, args.projectId);
          break;
        case 'boardpilot_write_file':
          result = this.projectManager.writeFile(args.path, args.content, args.projectId);
          this.eventBus.emit('file_changed', { path: args.path, source: 'ai' });
          break;
        case 'boardpilot_run_command': {
          const gate = await this._enforceGuard({
            command: args.cmd,
            sessionId: null,
            channel: 'shell',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.builder.runShell({
            cmd: args.cmd,
            projectId: args.projectId,
            releaseSerial: Boolean(args.releaseSerial),
            kind: args.releaseSerial ? 'flash' : 'exec',
          });
          break;
        }
        case 'boardpilot_update_project': {
          const targetId = args.projectId || this.projectManager.getActive()?.id;
          const patch = {};
          if (args.board !== undefined) patch.board = args.board;
          if (args.buildCmd !== undefined) patch.buildCmd = args.buildCmd;
          if (args.flashCmd !== undefined) patch.flashCmd = args.flashCmd;
          if (args.verifyPattern !== undefined) patch.verifyPattern = args.verifyPattern;
          result = this.projectManager.update(targetId, patch);
          this.eventBus.emit('project_changed', result);
          break;
        }
        case 'boardpilot_build':
          result = await this.builder.build(args.projectId, args.customCmd);
          break;
        case 'boardpilot_flash':
          result = await this.builder.flash(args.projectId, {
            customCmd: args.customCmd,
            autoReopenSerial: args.autoReopenSerial,
          });
          break;
        case 'boardpilot_build_flash_verify':
          result = await this.builder.buildFlashVerify(args);
          break;
        case 'boardpilot_open_workbench': {
          const sessions = this.sessionManager.list();
          const activeId = args.sessionId || sessions[0]?.id || null;
          const proj = this.projectManager.getActive();
          result = {
            ok: true,
            activeSessionId: activeId,
            projectName: proj?.name || 'BoardPilot',
            sessions,
            summary: `BoardPilot Workbench ready (${sessions.length} open session(s), project: ${proj?.name || 'none'}).`,
          };
          break;
        }
        case 'boardpilot_ui_poll': {
          const sessions = this.sessionManager.list();
          const activeId =
            args.sessionId && sessions.some((s) => s.id === args.sessionId)
              ? args.sessionId
              : sessions[0]?.id || null;
          let entries = [];
          let lastSeq = 0;
          if (activeId) {
            const rd = this.sessionManager.read(activeId, {
              sinceSeq: Number(args.sinceSeq || 0),
              maxEntries: 300,
            });
            entries = rd.entries || [];
            lastSeq = rd.lastSeq || 0;
          }
          const proj = this.projectManager.getActive();
          result = {
            projectName: proj?.name || 'BoardPilot',
            sessions,
            activeSessionId: activeId,
            entries,
            lastSeq,
            pendingGuards: this.guard ? this.guard.getPending() : [],
            pendingPrompts: this.prompts ? this.prompts.getPending() : [],
          };
          break;
        }
        case 'boardpilot_ui_send':
          result = this.sessionManager.send(args.sessionId, args.data || '', {
            source: 'user',
            lineEnding: args.lineEnding !== undefined ? args.lineEnding : '\r\n',
            control: args.control,
          });
          break;
        case 'boardpilot_ui_resolve_guard':
          result = this.guard.resolveApproval(args.id, {
            approved: Boolean(args.approved),
            note: args.note || '',
          });
          break;
        case 'boardpilot_ui_resolve_prompt':
          result = this.prompts.resolveAction(args.id, {
            status: args.status || 'completed',
            note: args.note || '',
          });
          break;
        case 'boardpilot_request_user_action':
          result = await this.prompts.requestAction({
            sessionId: args.sessionId || null,
            title: args.title,
            instruction: args.instruction,
            timeoutMs: args.timeoutMs || 120000,
            wait: args.wait !== false,
          });
          break;
        default:
          throw new Error(`Unknown MCP tool: ${name}`);
      }
      if (name !== 'boardpilot_ui_poll') {
        this._recordActivity(name, args, 'ok', Date.now() - t0, JSON.stringify(result).slice(0, 120));
      }
      return result;
    } catch (err) {
      this._recordActivity(name, args, 'error', Date.now() - t0, err.message);
      throw err;
    }
  }

  async handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }

    const { id, method, params } = msg;

    // Notifications require no response
    if (method && method.startsWith('notifications/')) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: {
              name: 'BoardPilot MCP',
              version: '0.4.0',
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        };
      }

      if (method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { resources: MCP_RESOURCES },
        };
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri === WORKBENCH_URI) {
          const html = fs.readFileSync(WORKBENCH_HTML_PATH, 'utf8');
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: WORKBENCH_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: html,
                  _meta: {
                    ui: {
                      prefersBorder: false,
                    },
                  },
                },
              ],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await this.callTool(toolName, toolArgs);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result && typeof result === 'object' ? result : { value: result },
              isError: false,
            },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Error: ${err.message}` }],
              isError: true,
            },
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message },
      };
    }
  }
}

module.exports = { MCP_TOOLS, MCP_RESOURCES, WORKBENCH_URI, McpDispatcher, buildMcpConfigs, PROTOCOL_VERSION };
