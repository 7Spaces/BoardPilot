'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash } = require('./symbolizer');

const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const WORKBENCH_URI = 'ui://boardpilot/workbench.html';
const WORKBENCH_HTML_PATH = path.resolve(__dirname, '..', 'mcp', 'ui-workbench.html');
const PKG_VERSION = require('../package.json').version || '0.8.2';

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
        alwaysAllow: { type: 'boolean' },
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
    name: 'boardpilot_disconnect_session',
    description: 'Temporarily disconnect a Serial or Telnet session to release the hardware port/socket while keeping the terminal tab and log history open (re-open anytime with boardpilot_reconnect_session).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to temporarily disconnect' },
        reason: { type: 'string', description: 'Optional reason logged to the terminal' },
      },
      required: ['sessionId'],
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
    description: 'Read buffered or incremental output from a Serial or Telnet session using sequence cursors (after_seq or named cursor_id), regex filtering, byte limits, and repeat-line deduplication.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID (omit to use first active session)' },
        sinceSeq: { type: 'number', description: 'Return only entries with seq > sinceSeq' },
        after_seq: { type: 'number', description: 'Alias for sinceSeq' },
        cursor_id: { type: 'string', description: 'Named AI cursor ID to automatically track last read seq per session' },
        limit: { type: 'number', description: 'Maximum entries to return (default 200)' },
        maxEntries: { type: 'number', description: 'Alias for limit' },
        pattern: { type: 'string', description: 'Optional regex or substring filter' },
        max_bytes: { type: 'number', description: 'Optional UTF-8 byte cap for returned payload' },
        dedupe: { type: 'boolean', description: 'Merge consecutive identical lines with (xN)' },
        mode: { type: 'string', enum: ['incremental', 'tail'], description: 'incremental (read forward from cursor without skipping) or tail (latest lines)' },
        format: { type: 'string', enum: ['text', 'entries', 'full'], description: 'Return format: text (default, lowest token), entries (structured timestamps), or full' },
        offset: { type: 'number', description: 'Byte offset for resuming a single oversized entry when truncated=true' },
      },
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
        macros: {
          type: 'array',
          description: 'Optional list of Quick Macros shown in the sidebar',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              cmd: { type: 'string' },
              lineEnding: { type: 'string' },
              hex: { type: 'boolean' },
              delayMs: { type: 'number' },
            },
            required: ['label', 'cmd'],
          },
        },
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
  {
    name: 'boardpilot_timeline_read',
    description: 'Read the unified millisecond-aligned multi-core timeline merged across all open Serial & Telnet sessions, workflow transitions, and guard events. Supports filtering by session IDs, severity level (all|error|warn|critical|ai|user), and regex query.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of session IDs to include' },
        level: { type: 'string', enum: ['all', 'critical', 'error', 'warn', 'info', 'ai', 'user'], description: 'Severity filter (default all)' },
        q: { type: 'string', description: 'Optional substring or regex filter' },
        sinceId: { type: 'number', description: 'Return only events with id > sinceId' },
        limit: { type: 'number', description: 'Max events to return (default 200)' },
      },
    },
  },
  {
    name: 'boardpilot_timeline_correlate',
    description: 'Cross-core root-cause correlation: locates error/critical events across all open sessions and gathers surrounding millisecond-aligned events from OTHER cores/sessions within +/- windowMs.',
    inputSchema: {
      type: 'object',
      properties: {
        windowMs: { type: 'number', description: 'Correlation window in milliseconds around each error (default 500)' },
        maxClusters: { type: 'number', description: 'Maximum error clusters to return (default 10)' },
      },
    },
  },
  {
    name: 'boardpilot_workflow_start',
    description: 'Start a structured AI Closed-Loop Debugging State Machine (OBSERVE -> DIAGNOSE -> PATCH -> BUILD -> FLASH -> VERIFY) with a maxIterations safety bound so the UI shows live loop progress.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Debugging goal (e.g. "Fix BME280 I2C NACK and verify SYSTEM_READY")' },
        sessionId: { type: 'string', description: 'Primary target session ID' },
        verifyPattern: { type: 'string', description: 'Regex pattern that confirms verification pass (e.g. "SYSTEM_READY")' },
        maxIterations: { type: 'number', description: 'Maximum retry iterations before stopping (default 3, max 10)' },
      },
    },
  },
  {
    name: 'boardpilot_workflow_step',
    description: 'Advance the active AI Closed-Loop Debugging State Machine to a new phase (OBSERVE, DIAGNOSE, PATCH, BUILD, FLASH, VERIFY, NEED_HUMAN, PASSED, FAILED, ABORTED) and record notes/artifacts.',
    inputSchema: {
      type: 'object',
      properties: {
        toState: {
          type: 'string',
          enum: ['OBSERVE', 'DIAGNOSE', 'PATCH', 'BUILD', 'FLASH', 'VERIFY', 'NEED_HUMAN', 'PASSED', 'FAILED', 'ABORTED'],
          description: 'Target workflow state',
        },
        note: { type: 'string', description: 'Summary of findings, patch, or verification outcome' },
        nextIteration: { type: 'boolean', description: 'Set true when looping back from VERIFY/DIAGNOSE for another attempt (enforces maxIterations)' },
      },
      required: ['toState'],
    },
  },
  {
    name: 'boardpilot_workflow_status',
    description: 'Inspect the current AI Closed-Loop Debugging State Machine status, iteration count, transition history, and past runs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_workflow_stop',
    description: 'Abort the currently active AI Closed-Loop Debugging workflow.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Reason for stopping the workflow' },
      },
    },
  },
  {
    name: 'boardpilot_security_status',
    description: 'Inspect BoardPilot hardware security mode (read_only | supervised | autonomous), per-capability permissions, protected flash address regions, and recent security audit entries.',
    inputSchema: {
      type: 'object',
      properties: {
        auditLimit: { type: 'number', description: 'Recent audit entries to include (default 30)' },
      },
    },
  },
  {
    name: 'boardpilot_list_profiles',
    description: 'List all available Board Profiles (e.g. demo-mcu, esp32-idf, uboot-linux-tftp, stm32-openocd, zephyr-west) along with their default baud rates, protected flash regions, macros, and automated HIL test suites.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_apply_profile',
    description: 'Apply a Board Profile to the active project (configures board metadata, macros, build/flash/verify commands, and protected flash regions).',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'Profile ID (e.g. demo-mcu, esp32-idf, uboot-linux-tftp, stm32-openocd, zephyr-west)' },
        projectId: { type: 'string', description: 'Optional project ID (defaults to active project)' },
        applyCommands: { type: 'boolean', description: 'Also apply default buildCmd/flashCmd (default true)' },
        applyProtectedRegions: { type: 'boolean', description: 'Also apply protected flash regions to Security Settings (default true)' },
      },
      required: ['profileId'],
    },
  },
  {
    name: 'boardpilot_run_tests',
    description: 'Run an automated Hardware-in-the-Loop (HIL) test suite from a Board Profile (or a custom declarative steps array) against a live Serial/Telnet session and return pass/fail results per step.',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'Board Profile ID containing the suite (default demo-mcu)' },
        suiteId: { type: 'string', description: 'Suite ID inside the profile (omit for the first suite)' },
        sessionId: { type: 'string', description: 'Target Serial or Telnet session ID (omit for first connected session)' },
        suite: {
          type: 'object',
          description: 'Optional ad-hoc test suite object: { name, steps: [{ name, type: "send"|"wait"|"enter_uboot"|"analyze"|"delay", cmd, expect, forbid, timeoutMs }] }',
        },
      },
    },
  },
  {
    name: 'boardpilot_start',
    description: 'Ensure the BoardPilot backend service is running (auto-started via MCP bridge if needed) and return its local URL, control mode, active project, and open sessions.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'boardpilot_open_panel',
    description: 'Return the BoardPilot Web Workbench URL (and optional focused session query) for opening inside Codex Desktop built-in browser panel or external browser.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID to focus in the panel' },
      },
    },
  },
  {
    name: 'boardpilot_set_control_mode',
    description: 'Set the collaborative control mode between User and AI: "manual" (user read/write, AI read-only), "collaborative" (shared with session locks), or "autopilot" (AI automated closed-loop, user can take over anytime).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['manual', 'collaborative', 'autopilot'], description: 'Target control mode' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'boardpilot_take_control',
    description: 'Acquire an exclusive AI control lock on a session (or "*" for all active sessions) during flashing, rebooting, or interactive command sequences to prevent concurrent user/AI input collisions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID, or "*" (default) for all active sessions' },
        reason: { type: 'string', description: 'Short reason shown in the UI (e.g. "Flashing firmware" or "Interactive U-Boot")' },
        ttlMs: { type: 'number', description: 'Auto-release timeout in ms (default 120000)' },
        force: { type: 'boolean', description: 'Override existing lock if true' },
      },
    },
  },
  {
    name: 'boardpilot_release_control',
    description: 'Release the AI control lock on a session (or "*" for all sessions) so the user can type freely.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID, or "*" (default) for all active sessions' },
        force: { type: 'boolean', description: 'Force release even if held by another owner' },
      },
    },
  },
  {
    name: 'boardpilot_watch_log',
    description: 'Continuously watch a serial/Telnet session log until a regex pattern matches or timeout expires (auto-selects first connected session if sessionId is omitted).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID (omit to use first connected session)' },
        pattern: { type: 'string', description: 'Regex pattern to watch for (e.g. "SYSTEM_READY|ERROR|Kernel panic")' },
        timeoutMs: { type: 'number', description: 'Timeout in ms (default 15000)' },
        sinceSeq: { type: 'number', description: 'Optional sequence number to start watching from' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'boardpilot_run_workflow',
    description: 'Execute a complete closed-loop embedded debugging workflow in one call: optionally acquire AI control lock, build, pause serial, flash, resume serial, verify output pattern, analyze logs, and release lock.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project ID (defaults to active project)' },
        sessionId: { type: 'string', description: 'Target session ID for verification (omit for first connected session)' },
        verifyPattern: { type: 'string', description: 'Regex pattern expected after flash/reboot' },
        timeoutMs: { type: 'number', description: 'Verification timeout in ms (default 20000)' },
        lockSession: { type: 'boolean', description: 'Acquire AI control lock during workflow (default true)' },
      },
    },
  },
  {
    name: 'boardpilot_exec',
    description: 'Atomically execute one command (or sequential batch of commands) on a Serial/Telnet session, wait for shell prompt (Linux/U-Boot/MSH) or idle, and return clean stdout, elapsed_ms, and success in a single MCP call.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID (omit for first connected session)' },
        command: { type: 'string', description: 'Single command to execute (e.g. "free -m")' },
        commands: { type: 'array', items: { type: 'string' }, description: 'Batch of commands to run sequentially' },
        timeout_ms: { type: 'number', description: 'Timeout per command in ms (default 3000)' },
        wait_prompt: { type: 'boolean', description: 'Wait for shell prompt (default true)' },
        stop_on_error: { type: 'boolean', description: 'Stop batch early if a command times out or fails (default false)' },
        shell_type: { type: 'string', enum: ['auto', 'linux', 'uboot', 'msh', 'at', 'raw'], description: 'Target shell type (default auto)' },
        capture_exit_code: { type: 'boolean', description: 'Wrap Linux commands to capture exact $? exit code (default true when shell_type=linux)' },
        promptPattern: { type: 'string', description: 'Optional custom regex for shell prompt detection' },
        lineEnding: { type: 'string', description: 'Line ending (default \\r\\n)' },
      },
    },
  },
  {
    name: 'boardpilot_trigger',
    description: 'Manage event-driven local triggers that run immediately when serial/Telnet output matches a regex (e.g. press space on "Hit any key", capture snapshot on "Kernel panic").',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Trigger management action (default list)' },
        id: { type: 'string', description: 'Trigger ID (for remove)' },
        name: { type: 'string', description: 'Human-readable trigger name' },
        sessionId: { type: 'string', description: 'Target session ID or "*" for all sessions (default "*")' },
        pattern: { type: 'string', description: 'Regex pattern to match incoming device logs' },
        triggerAction: { type: 'string', enum: ['send', 'notify', 'lock', 'snapshot'], description: 'Action to execute when matched (default send)' },
        payload: { type: 'string', description: 'Payload to send when triggerAction is "send"' },
        lineEnding: { type: 'string', description: 'Line ending for "send" action (default \\r\\n)' },
        cooldown_ms: { type: 'number', description: 'Minimum ms between triggers (default 1000)' },
        cooldown_scope: { type: 'string', enum: ['session', 'global'], description: 'Cooldown scope: session (independent per serial port, default) or global' },
        once: { type: 'boolean', description: 'Disable trigger after firing once' },
      },
    },
  },
  {
    name: 'boardpilot_open',
    description: 'Open or focus the BoardPilot debugging panel (returns panel URL for Codex built-in browser and ensures backend is running).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID to focus' },
      },
    },
  },
  {
    name: 'boardpilot_status',
    description: 'Get unified BoardPilot status: available serial ports, active sessions, control mode, active project, and active triggers.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'boardpilot_connect',
    description: 'Connect to a Serial port or Telnet host.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['serial', 'telnet'], description: 'Connection type (default serial)' },
        port: { type: 'string', description: 'Serial port path (e.g. COM13, /dev/ttyUSB0, VIRTUAL://UART0)' },
        baudRate: { type: 'number', description: 'Serial baud rate (default 115200)' },
        host: { type: 'string', description: 'Telnet host (when type=telnet)' },
        telnetPort: { type: 'number', description: 'Telnet TCP port (default 23)' },
        virtual: { type: 'boolean', description: 'Use virtual simulator' },
        name: { type: 'string', description: 'Optional display name' },
      },
    },
  },
  {
    name: 'boardpilot_disconnect',
    description: 'Temporarily disconnect (release port while keeping tab), close, pause, resume, or reconnect a Serial/Telnet session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session ID' },
        action: { type: 'string', enum: ['disconnect', 'close', 'pause', 'resume', 'reconnect'], description: 'Action (default close; use disconnect to release port while keeping terminal tab open)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_transfer_file',
    description: 'Send or receive a binary/firmware file directly over a Serial/Telnet session using XMODEM, XMODEM-1K, YMODEM (U-Boot loady), or ZMODEM (Linux rz). Optionally sends preCmd (e.g. "loady 0x80000000" or "rz") right before starting handshake.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target Serial or Telnet session ID' },
        direction: { type: 'string', enum: ['send', 'receive'], description: 'Transfer direction (default send)' },
        protocol: { type: 'string', enum: ['ymodem', 'xmodem-1k', 'xmodem', 'zmodem'], description: 'Transfer protocol (default ymodem)' },
        filePath: { type: 'string', description: 'Path to file on disk to send (absolute or relative to active project root)' },
        filename: { type: 'string', description: 'Filename to advertise (send) or save as (receive)' },
        preCmd: { type: 'string', description: 'Optional command to send before handshake (e.g. "loady 0x80000000", "loadx", "rz")' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'boardpilot_wait',
    description: 'Wait for a regex pattern in a session log (with optional timeout and sinceSeq).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        pattern: { type: 'string' },
        timeoutMs: { type: 'number' },
        sinceSeq: { type: 'number' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'boardpilot_control',
    description: 'Manage User/AI control mode (manual/collaborative/autopilot) or acquire/release session locks.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set_mode', 'take', 'release'], description: 'Control action' },
        mode: { type: 'string', enum: ['manual', 'collaborative', 'autopilot'] },
        sessionId: { type: 'string', description: 'Session ID or "*"' },
        reason: { type: 'string' },
        ttlMs: { type: 'number' },
        force: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'boardpilot_workflow',
    description: 'Run a closed-loop build/flash/verify/analyze workflow with automatic serial pause/resume and control lock.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sessionId: { type: 'string' },
        verifyPattern: { type: 'string' },
        timeoutMs: { type: 'number' },
        lockSession: { type: 'boolean' },
      },
    },
  },
  {
    name: 'boardpilot_snapshot',
    description: 'Capture an AI debugging context snapshot in one call (brief/normal/full) across one or multiple serial/Telnet sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['brief', 'normal', 'full'], description: 'Detail level: brief (summary only), normal (default, sessions + recent logs), or full (full context + jobs)' },
        sessionId: { type: 'string', description: 'Optional single session ID' },
        sessions: { type: 'array', items: { type: 'string' }, description: 'Optional list of session IDs (omit for all active sessions in normal/full mode)' },
        logLines: { type: 'number', description: 'Number of recent log entries per session (default 40 for normal, 80 for full)' },
        max_bytes: { type: 'number', description: 'Optional max UTF-8 bytes for recentLogs per session' },
      },
    },
  },
];

const PLUGIN_CORE_TOOLS = new Set([
  'boardpilot_open',
  'boardpilot_open_workbench',
  'boardpilot_snapshot',
  'boardpilot_status',
  'boardpilot_connect',
  'boardpilot_disconnect',
  'boardpilot_send',
  'boardpilot_read',
  'boardpilot_exec',
  'boardpilot_wait',
  'boardpilot_control',
  'boardpilot_trigger',
  'boardpilot_analyze_logs',
  'boardpilot_workflow',
  'boardpilot_request_user_action',
  // App-only UI helpers (hidden from LLM by visibility: ['app'])
  'boardpilot_ui_poll',
  'boardpilot_ui_send',
  'boardpilot_ui_resolve_guard',
  'boardpilot_ui_resolve_prompt',
]);

function yamlSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

function buildDshPatchYaml({ transport = 'stdio', serverUrl = 'http://127.0.0.1:3456', mcpEntry, nodeBin = 'node' } = {}) {
  const entry = mcpEntry || path.resolve(__dirname, '..', 'mcp', 'server.js');
  if (transport === 'http' || transport === 'streamable-http') {
    const cleanBase = String(serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
    const mcpUrl = cleanBase.endsWith('/mcp') ? cleanBase : `${cleanBase}/mcp`;
    return [
      '- insert:',
      '    id: mcp-boardpilot',
      "    name: '@deepseek-ai/dsh-mcp-client'",
      '    config:',
      '      serverName: boardpilot',
      '      transport: streamable-http',
      `      url: ${yamlSingleQuote(mcpUrl)}`,
      '      toolCallTimeoutMs: 120000',
    ].join('\n');
  }
  return [
    '- insert:',
    '    id: mcp-boardpilot',
    "    name: '@deepseek-ai/dsh-mcp-client'",
    '    config:',
    '      serverName: boardpilot',
    '      transport: stdio',
    `      command: ${yamlSingleQuote(nodeBin || 'node')}`,
    '      args:',
    `        - ${yamlSingleQuote(entry)}`,
    '      env:',
    `        BOARDPILOT_URL: ${yamlSingleQuote(serverUrl)}`,
    '      toolCallTimeoutMs: 120000',
  ].join('\n');
}

function getNetworkMcpUrls(serverUrl) {
  let port = 3456;
  try {
    const parsed = new URL(serverUrl);
    port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  } catch {
    port = 3456;
  }
  const urls = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces || {})) {
      for (const addr of addrs || []) {
        if (addr.family === 'IPv4' && !addr.internal && addr.address) {
          urls.push({
            interface: name,
            address: addr.address,
            url: `http://${addr.address}:${port}/mcp`,
          });
        }
      }
    }
  } catch {
    // ignore
  }
  return urls;
}

function buildMcpConfigs(serverUrl) {
  const mcpEntry = path.resolve(__dirname, '..', 'mcp', 'server.js');
  const skillPath = path.resolve(__dirname, '..', 'skills', 'boardpilot-debug', 'SKILL.md');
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
  const dshStdioYaml = buildDshPatchYaml({ transport: 'stdio', serverUrl, mcpEntry, nodeBin: 'node' }) + '\n';
  const dshHttpYaml = buildDshPatchYaml({ transport: 'streamable-http', serverUrl, mcpEntry }) + '\n';
  const networkUrls = getNetworkMcpUrls(serverUrl);
  const dshSelfInstallPrompt = [
    'Please connect BoardPilot MCP to my DeepSeek Harness environment:',
    '1. Append the following entry to ~/.dsh/profiles/web/cordis.patch.yml (and ~/.dsh/profiles/headless/cordis.patch.yml if it exists), keeping all existing entries:',
    '```yaml',
    dshHttpYaml.trimEnd(),
    '```',
    `2. If running on the same machine as BoardPilot, you may alternatively use transport: stdio with command: node and args: [${yamlSingleQuote(mcpEntry)}], and copy ${skillPath} to ~/.dsh/skills/boardpilot-debug/SKILL.md.`,
    '3. Verify the config is valid YAML and test calling mcp__boardpilot__boardpilot_status (make sure session mode is Standard or Code).',
  ].join('\n');

  return {
    serverUrl,
    mcpEntry,
    codexToml,
    antigravityJson,
    dshStdioYaml,
    dshHttpYaml,
    dshSelfInstallPrompt,
    networkUrls,
  };
}

class McpDispatcher {
  constructor({ eventBus, settingsManager, projectManager, sessionManager, guard, builder, prompts, timeline, workflow, profiles, testRunner, transferManager, serverUrl }) {
    this.eventBus = eventBus;
    this.settingsManager = settingsManager;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.guard = guard;
    this.builder = builder;
    this.prompts = prompts;
    this.timeline = timeline;
    this.workflow = workflow;
    this.profiles = profiles;
    this.testRunner = testRunner;
    this.transferManager = transferManager;
    this.serverUrl = serverUrl ? String(serverUrl).replace(/\/+$/, '') : '';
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

  async _enforceGuard({ tool = '', category = 'serialWrite', command = '', sessionId = null, channel = 'serial' }) {
    if (!this.guard) return { allowed: true };
    return this.guard.authorize({ tool, category, command, sessionId, channel });
  }

  async callTool(name, args = {}) {
    const t0 = Date.now();
    try {
      const result = await this._dispatchTool(name, args);
      if (name !== 'boardpilot_ui_poll') {
        this._recordActivity(name, args, 'ok', Date.now() - t0, JSON.stringify(result).slice(0, 120));
      }
      return result;
    } catch (err) {
      this._recordActivity(name, args, 'error', Date.now() - t0, err.message);
      throw err;
    }
  }

  async _dispatchTool(name, args = {}) {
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
          const pausedSessions = this.sessionManager.pauseSerialForFlash(args.sessionId || null);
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
        case 'boardpilot_disconnect_session':
          result = this.sessionManager.disconnect(args.sessionId, { reason: args.reason });
          break;
        case 'boardpilot_reconnect_session':
          result = this.sessionManager.reconnect(args.sessionId);
          break;
        case 'boardpilot_set_baudrate':
          result = this.sessionManager.setBaudRate(args.sessionId, args.baudRate);
          break;
        case 'boardpilot_send': {
          const gate = await this._enforceGuard({
            tool: name,
            category: 'serialWrite',
            command: args.control ? `[${args.control}]` : (args.data || ''),
            sessionId: args.sessionId,
            channel: 'serial',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          const rawLineEnding = args.lineEnding !== undefined ? String(args.lineEnding) : '\r\n';
          const normalizedLineEnding = rawLineEnding
            .replace(/\\r/g, '\r')
            .replace(/\\n/g, '\n');
          result = this.sessionManager.send(args.sessionId, args.data || '', {
            source: 'ai',
            lineEnding: normalizedLineEnding,
            hex: args.hex,
            control: args.control,
          });
          break;
        }
        case 'boardpilot_read': {
          const sessions = this.sessionManager.list();
          const targetId = args.sessionId || sessions.find((s) => s.status === 'connected')?.id || sessions[0]?.id;
          if (!targetId) throw new Error('No active session available to read.');
          result = this.sessionManager.read(targetId, {
            sinceSeq: args.sinceSeq,
            after_seq: args.after_seq,
            cursor_id: args.cursor_id,
            limit: args.limit,
            maxEntries: args.maxEntries,
            pattern: args.pattern,
            max_bytes: args.max_bytes,
            dedupe: args.dedupe,
            mode: args.mode,
            format: args.format || 'text',
            offset: args.offset,
          });
          break;
        }
        case 'boardpilot_search_saved_logs':
          result = await this.sessionManager.searchSavedLog(args.sessionId, {
            query: args.query || '',
            tailLines: args.tailLines,
            maxMatches: args.maxMatches,
          });
          break;
        case 'boardpilot_wait_for':
          result = await this.sessionManager.waitFor(args.sessionId, args.pattern, args.timeoutMs);
          break;
        case 'boardpilot_enter_uboot': {
          const gate = await this._enforceGuard({
            tool: name,
            category: 'serialWrite',
            command: args.rebootCmd || 'enter_uboot',
            sessionId: args.sessionId,
            channel: 'serial',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.sessionManager.enterUboot(args.sessionId, {
            rebootCmd: args.rebootCmd,
            triggerPattern: args.triggerPattern,
            promptPattern: args.promptPattern,
            interruptKey: args.interruptKey,
            timeoutMs: args.timeoutMs,
          });
          break;
        }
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
          result = await symbolizeCrash({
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
        case 'boardpilot_write_file': {
          const gate = await this._enforceGuard({
            tool: name,
            category: 'fileWrite',
            command: `write ${args.path}`,
            sessionId: null,
            channel: 'workspace',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = this.projectManager.writeFile(args.path, args.content, args.projectId);
          this.eventBus.emit('file_changed', { path: args.path, source: 'ai' });
          break;
        }
        case 'boardpilot_run_command': {
          const gate = await this._enforceGuard({
            tool: name,
            category: args.releaseSerial ? 'flashFirmware' : 'shellExec',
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
          if (Array.isArray(args.macros)) patch.macros = args.macros;
          result = this.projectManager.update(targetId, patch);
          this.eventBus.emit('project_changed', result);
          break;
        }
        case 'boardpilot_build': {
          const proj = args.projectId ? this.projectManager.getById(args.projectId) : this.projectManager.getActive();
          const gate = await this._enforceGuard({
            tool: name,
            category: 'shellExec',
            command: args.customCmd || proj?.buildCmd || 'build',
            sessionId: null,
            channel: 'shell',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.builder.build(args.projectId, args.customCmd);
          break;
        }
        case 'boardpilot_flash': {
          const proj = args.projectId ? this.projectManager.getById(args.projectId) : this.projectManager.getActive();
          const gate = await this._enforceGuard({
            tool: name,
            category: 'flashFirmware',
            command: args.customCmd || proj?.flashCmd || 'flash',
            sessionId: null,
            channel: 'flash',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.builder.flash(args.projectId, {
            customCmd: args.customCmd,
            autoReopenSerial: args.autoReopenSerial,
          });
          break;
        }
        case 'boardpilot_build_flash_verify': {
          const proj = args.projectId ? this.projectManager.getById(args.projectId) : this.projectManager.getActive();
          const gate = await this._enforceGuard({
            tool: name,
            category: 'flashFirmware',
            command: proj?.flashCmd || 'build_flash_verify',
            sessionId: args.sessionId || null,
            channel: 'flash',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.builder.buildFlashVerify(args);
          break;
        }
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
        case 'boardpilot_ui_send': {
          const rawUiEol = args.lineEnding !== undefined ? String(args.lineEnding) : '\r\n';
          result = this.sessionManager.send(args.sessionId, args.data || '', {
            source: 'user',
            lineEnding: rawUiEol.replace(/\\r/g, '\r').replace(/\\n/g, '\n'),
            control: args.control,
          });
          break;
        }
        case 'boardpilot_ui_resolve_guard':
          result = this.guard.resolveApproval(args.id, {
            approved: Boolean(args.approved),
            alwaysAllow: Boolean(args.alwaysAllow),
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
        case 'boardpilot_timeline_read':
          result = this.timeline.query({
            sessionIds: args.sessionIds || [],
            level: args.level || 'all',
            q: args.q || '',
            sinceId: Number(args.sinceId || 0),
            limit: Number(args.limit || 200),
          });
          break;
        case 'boardpilot_timeline_correlate':
          result = this.timeline.correlate({
            windowMs: Number(args.windowMs || 500),
            maxClusters: Number(args.maxClusters || 10),
          });
          break;
        case 'boardpilot_workflow_start':
          result = this.workflow.start({
            goal: args.goal,
            sessionId: args.sessionId,
            verifyPattern: args.verifyPattern,
            maxIterations: args.maxIterations,
          });
          break;
        case 'boardpilot_workflow_step':
          result = this.workflow.transition({
            toState: args.toState,
            note: args.note,
            nextIteration: Boolean(args.nextIteration),
          });
          break;
        case 'boardpilot_workflow_status':
          result = this.workflow.getStatus();
          break;
        case 'boardpilot_workflow_stop':
          result = this.workflow.stop(args.reason || 'Stopped by AI');
          break;
        case 'boardpilot_security_status': {
          const sec = this.settingsManager.get().security || {};
          result = {
            mode: sec.mode || 'supervised',
            permissions: sec.permissions || {},
            protectedRegions: sec.protectedRegions || [],
            tokenConfigured: Boolean(this.settingsManager.getEffectiveToken()),
            pendingApprovals: this.guard ? this.guard.getPending() : [],
            recentAudit: this.guard ? this.guard.getAudit(args.auditLimit || 30) : [],
          };
          break;
        }
        case 'boardpilot_list_profiles':
          result = { profiles: this.profiles.list() };
          break;
        case 'boardpilot_apply_profile': {
          const applied = this.profiles.applyToProject(args.profileId, {
            projectId: args.projectId || null,
            applyCommands: args.applyCommands !== false,
            applyProtectedRegions: args.applyProtectedRegions !== false,
          });
          this.eventBus.emit('project_changed', applied.project);
          this.eventBus.emit('settings_updated', this.settingsManager.getSafe());
          result = applied;
          break;
        }
        case 'boardpilot_run_tests': {
          const gate = await this._enforceGuard({
            tool: name,
            category: 'serialWrite',
            command: `run_tests(${args.profileId || 'demo-mcu'}:${args.suiteId || 'default'})`,
            sessionId: args.sessionId || null,
            channel: 'test',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          result = await this.testRunner.runSuite({
            profileId: args.profileId,
            suiteId: args.suiteId,
            suite: args.suite,
            sessionId: args.sessionId,
          });
          break;
        }
        case 'boardpilot_start': {
          const baseUrl = this.serverUrl || (process.env.BOARDPILOT_URL || 'http://127.0.0.1:3456').replace(/\/+$/, '');
          const ports = await this.sessionManager.listPorts();
          result = {
            ok: true,
            url: baseUrl,
            controlMode: this.sessionManager.getControlMode().mode,
            activeProject: this.projectManager.getActive(),
            sessions: this.sessionManager.list(),
            ports,
          };
          break;
        }
        case 'boardpilot_open_panel': {
          const baseUrl = this.serverUrl || (process.env.BOARDPILOT_URL || 'http://127.0.0.1:3456').replace(/\/+$/, '');
          const sessions = this.sessionManager.list();
          const activeId = args.sessionId || sessions[0]?.id || null;
          const url = activeId ? `${baseUrl}/?session=${encodeURIComponent(activeId)}` : baseUrl;
          result = {
            ok: true,
            url,
            panelUrl: baseUrl,
            activeSessionId: activeId,
            controlMode: this.sessionManager.getControlMode().mode,
            sessions,
            instruction: 'Open url in Codex Desktop built-in browser panel (or your local browser) to view and interact with the live BoardPilot workbench.',
          };
          break;
        }
        case 'boardpilot_set_control_mode': {
          result = this.sessionManager.setControlMode(args.mode);
          break;
        }
        case 'boardpilot_take_control': {
          result = this.sessionManager.takeControl(args.sessionId || '*', {
            owner: 'ai',
            reason: args.reason || 'AI debugging operation',
            ttlMs: args.ttlMs !== undefined ? args.ttlMs : 120000,
            force: Boolean(args.force),
          });
          break;
        }
        case 'boardpilot_release_control': {
          result = this.sessionManager.releaseControl(args.sessionId || '*', {
            owner: 'ai',
            force: Boolean(args.force),
          });
          break;
        }
        case 'boardpilot_watch_log': {
          const sessions = this.sessionManager.list();
          const targetId = args.sessionId || sessions.find((s) => s.status === 'connected')?.id || sessions[0]?.id;
          if (!targetId) throw new Error('No active session available to watch.');
          result = await this.sessionManager.waitFor(targetId, args.pattern, {
            timeoutMs: args.timeoutMs || 15000,
            sinceSeq: args.sinceSeq,
          });
          break;
        }
        case 'boardpilot_run_workflow': {
          const proj = args.projectId ? this.projectManager.getById(args.projectId) : this.projectManager.getActive();
          const gate = await this._enforceGuard({
            tool: name,
            category: 'flashFirmware',
            command: proj?.flashCmd || 'run_workflow',
            sessionId: args.sessionId || null,
            channel: 'flash',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          const shouldLock = args.lockSession !== false && this.sessionManager.list().length > 0;
          const lockTarget = args.sessionId || '*';
          if (shouldLock) {
            this.sessionManager.takeControl(lockTarget, {
              owner: 'ai',
              reason: 'Closed-loop build/flash/verify workflow',
              ttlMs: Math.max(120000, (args.timeoutMs || 20000) + 60000),
              force: true,
            });
          }
          try {
            const wfResult = await this.builder.buildFlashVerify({
              projectId: args.projectId,
              sessionId: args.sessionId,
              verifyPattern: args.verifyPattern,
              timeoutMs: args.timeoutMs || 20000,
            });
            const sessions = this.sessionManager.list();
            const diagId = args.sessionId || sessions[0]?.id;
            let diagnostics = null;
            if (diagId) {
              const rd = this.sessionManager.read(diagId, { maxEntries: 300 });
              diagnostics = analyzeLogs(rd.entries, { maxLines: 300 });
            }
            result = { ...wfResult, diagnostics };
          } finally {
            if (shouldLock) {
              try {
                this.sessionManager.releaseControl(lockTarget, { owner: 'ai', force: true });
              } catch {
                // ignore
              }
            }
          }
          break;
        }
        case 'boardpilot_exec': {
          const sessions = this.sessionManager.list();
          const targetId = args.sessionId || sessions.find((s) => s.status === 'connected')?.id || sessions[0]?.id;
          if (!targetId) throw new Error('No active session available for exec.');
          const cmdSummary = Array.isArray(args.commands) ? args.commands.join(' && ') : (args.command || '');
          const gate = await this._enforceGuard({
            tool: name,
            category: 'serialWrite',
            command: cmdSummary,
            sessionId: targetId,
            channel: 'serial',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          const rawEol = args.lineEnding !== undefined ? String(args.lineEnding) : '\r\n';
          const normalizedEol = rawEol.replace(/\\r/g, '\r').replace(/\\n/g, '\n');
          if (Array.isArray(args.commands) && args.commands.length > 0) {
            result = await this.sessionManager.execBatch(targetId, args.commands, {
              timeout_ms: args.timeout_ms,
              wait_prompt: args.wait_prompt,
              stop_on_error: args.stop_on_error,
              shell_type: args.shell_type,
              capture_exit_code: args.capture_exit_code,
              promptPattern: args.promptPattern,
              lineEnding: normalizedEol,
              source: 'ai',
            });
          } else {
            result = await this.sessionManager.exec(targetId, {
              command: args.command || '',
              timeout_ms: args.timeout_ms,
              wait_prompt: args.wait_prompt,
              shell_type: args.shell_type,
              capture_exit_code: args.capture_exit_code,
              promptPattern: args.promptPattern,
              lineEnding: normalizedEol,
              source: 'ai',
            });
          }
          break;
        }
        case 'boardpilot_trigger': {
          const act = args.action || 'list';
          if (act === 'add') {
            const trigAct = args.triggerAction || 'send';
            if (trigAct === 'send') {
              const gate = await this._enforceGuard({
                tool: name,
                category: 'serialWrite',
                command: args.payload || 'trigger_send',
                sessionId: args.sessionId || null,
                channel: 'serial',
              });
              if (!gate.allowed) {
                result = { ok: false, ...gate };
                break;
              }
            }
            const rawEol = args.lineEnding !== undefined ? String(args.lineEnding) : '\r\n';
            result = this.sessionManager.addTrigger({
              id: args.id,
              name: args.name,
              sessionId: args.sessionId || '*',
              pattern: args.pattern,
              action: trigAct,
              payload: args.payload,
              lineEnding: rawEol.replace(/\\r/g, '\r').replace(/\\n/g, '\n'),
              cooldown_ms: args.cooldown_ms,
              cooldown_scope: args.cooldown_scope,
              once: args.once,
            });
          } else if (act === 'remove') {
            result = this.sessionManager.removeTrigger(args.id);
          } else {
            result = { triggers: this.sessionManager.listTriggers() };
          }
          break;
        }
        case 'boardpilot_open':
          return this._dispatchTool('boardpilot_open_panel', args);
        case 'boardpilot_status': {
          const ports = await this.sessionManager.listPorts();
          result = {
            ok: true,
            controlMode: this.sessionManager.getControlMode().mode,
            activeProject: this.projectManager.getActive(),
            sessions: this.sessionManager.list(),
            ports,
            triggers: this.sessionManager.listTriggers(),
          };
          break;
        }
        case 'boardpilot_connect': {
          if (args.type === 'telnet') {
            return this._dispatchTool('boardpilot_open_telnet', {
              host: args.host || '127.0.0.1',
              port: args.telnetPort || 23,
              virtual: args.virtual,
              name: args.name,
            });
          }
          return this._dispatchTool('boardpilot_open_serial', {
            port: args.port || 'VIRTUAL://UART0',
            baudRate: args.baudRate || 115200,
            name: args.name,
          });
        }
        case 'boardpilot_disconnect': {
          const act = args.action || 'close';
          if (act === 'disconnect') return this._dispatchTool('boardpilot_disconnect_session', { sessionId: args.sessionId });
          if (act === 'pause') return this._dispatchTool('boardpilot_pause_serial', { sessionId: args.sessionId });
          if (act === 'resume') return this._dispatchTool('boardpilot_resume_serial', { sessionIds: args.sessionId ? [args.sessionId] : undefined });
          if (act === 'reconnect') return this._dispatchTool('boardpilot_reconnect_session', { sessionId: args.sessionId });
          return this._dispatchTool('boardpilot_close_session', { sessionId: args.sessionId });
        }
        case 'boardpilot_transfer_file': {
          if (!this.transferManager) throw new Error('FileTransferManager not initialized');
          const direction = args.direction === 'receive' ? 'receive' : 'send';
          const gate = await this._enforceGuard({
            tool: name,
            category: direction === 'send' ? 'flashFirmware' : 'serialWrite',
            command: `${args.protocol || 'ymodem'} ${direction} ${args.filePath || args.filename || ''}`.trim(),
            sessionId: args.sessionId,
            channel: 'serial',
          });
          if (!gate.allowed) {
            result = { ok: false, ...gate };
            break;
          }
          if (direction === 'receive') {
            result = await this.transferManager.receiveFile(args.sessionId, {
              protocol: args.protocol || 'ymodem',
              filename: args.filename || 'received.bin',
              preCmd: args.preCmd || '',
            });
          } else {
            result = await this.transferManager.sendFile(args.sessionId, {
              protocol: args.protocol || 'ymodem',
              filePath: args.filePath || '',
              filename: args.filename || undefined,
              preCmd: args.preCmd || '',
            });
          }
          break;
        }
        case 'boardpilot_wait':
          return this._dispatchTool('boardpilot_watch_log', args);
        case 'boardpilot_control': {
          const act = args.action;
          if (act === 'get') {
            result = {
              mode: this.sessionManager.getControlMode().mode,
              sessions: this.sessionManager.list().map((s) => ({ id: s.id, name: s.name, controlLock: s.controlLock })),
            };
            break;
          }
          if (act === 'set_mode') return this._dispatchTool('boardpilot_set_control_mode', { mode: args.mode });
          if (act === 'take') return this._dispatchTool('boardpilot_take_control', args);
          if (act === 'release') return this._dispatchTool('boardpilot_release_control', args);
          throw new Error(`Unknown control action: ${act}`);
        }
        case 'boardpilot_workflow':
          return this._dispatchTool('boardpilot_run_workflow', args);
        case 'boardpilot_snapshot': {
          const allSessions = this.sessionManager.list();
          const level = ['brief', 'normal', 'full'].includes(args.level) ? args.level : 'normal';
          const logLines = Number(args.logLines || (level === 'full' ? 80 : 40));
          const maxBytes = Number(args.max_bytes || (level === 'full' ? 16384 : 8192));

          let targetIds = [];
          if (Array.isArray(args.sessions) && args.sessions.length > 0) {
            targetIds = args.sessions.filter((id) => allSessions.some((s) => s.id === id));
          } else if (args.sessionId) {
            targetIds = [args.sessionId];
          } else {
            targetIds = allSessions.filter((s) => s.status === 'connected').map((s) => s.id);
            if (targetIds.length === 0 && allSessions[0]) targetIds = [allSessions[0].id];
          }

          const targetId = targetIds[0] || null;
          let recentLogs = '';
          let diagnostics = null;
          const sessionSnapshots = {};

          if (level !== 'brief') {
            for (const sid of targetIds) {
              const rd = this.sessionManager.read(sid, { mode: 'tail', limit: logLines, max_bytes: maxBytes, format: 'full' });
              const diag = analyzeLogs(rd.entries || [], { maxLines: logLines });
              sessionSnapshots[sid] = {
                recentLogs: rd.text || '',
                diagnostics: diag,
              };
              if (sid === targetId) {
                recentLogs = rd.text || '';
                diagnostics = diag;
              }
            }
          } else if (targetId) {
            const rd = this.sessionManager.read(targetId, { mode: 'tail', limit: 30, format: 'entries' });
            diagnostics = analyzeLogs(rd.entries || [], { maxLines: 30 });
          }

          const base = {
            ok: true,
            level,
            activeProject: this.projectManager.getActive(),
            controlMode: this.sessionManager.getControlMode().mode,
            sessions: allSessions,
            activeSessionId: targetId,
            diagnostics,
            pendingGuards: this.guard ? this.guard.getPending() : [],
            pendingPrompts: this.prompts ? this.prompts.getPending() : [],
          };
          if (level !== 'brief') {
            base.recentLogs = recentLogs;
            base.sessionSnapshots = sessionSnapshots;
            base.triggers = this.sessionManager.listTriggers();
          }
          if (level === 'full') {
            const jobs = this.builder ? this.builder.getHistory() : [];
            base.workflow = this.workflow ? this.workflow.getStatus() : null;
            base.lastBuildJob = jobs[0] || null;
          }
          result = base;
          break;
        }
        default:
          throw new Error(`Unknown MCP tool: ${name}`);
      }
      return result;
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
        const requestedVersion = params?.protocolVersion;
        const negotiatedVersion =
          requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: {
              name: 'BoardPilot MCP',
              version: PKG_VERSION,
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        const isPlugin = (process.env.BOARDPILOT_MODE || '').toLowerCase() === 'plugin';
        const tools = isPlugin ? MCP_TOOLS.filter((t) => PLUGIN_CORE_TOOLS.has(t.name)) : MCP_TOOLS;
        return {
          jsonrpc: '2.0',
          id,
          result: { tools },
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
          const mtime = fs.statSync(WORKBENCH_HTML_PATH).mtimeMs;
          if (!this._workbenchCache || this._workbenchCache.mtime !== mtime) {
            this._workbenchCache = {
              mtime,
              html: fs.readFileSync(WORKBENCH_HTML_PATH, 'utf8'),
            };
          }
          const html = this._workbenchCache.html;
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
              content: [{ type: 'text', text: JSON.stringify(result) }],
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

module.exports = {
  MCP_TOOLS,
  MCP_RESOURCES,
  WORKBENCH_URI,
  McpDispatcher,
  buildMcpConfigs,
  buildDshPatchYaml,
  getNetworkMcpUrls,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
};
