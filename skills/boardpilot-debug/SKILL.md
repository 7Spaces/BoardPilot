---
name: boardpilot-debug
description: >-
  Collaborative embedded hardware debugging workflow using BoardPilot MCP.
  Use whenever debugging MCU/embedded Linux firmware over Serial (UART) or Telnet,
  analyzing device boot/panic logs, flashing firmware without serial port conflicts,
  or asking the user to perform physical board actions (BOOT/RST, jumpers, power cycle).
---

# BoardPilot Collaborative Embedded Debugging Workflow

BoardPilot runs as a shared live visual terminal (`http://127.0.0.1:3456`) alongside your IDE/CLI workspace so both you and the user see every serial/Telnet byte in real time.

## Golden Rule: Combine Your Local Workspace with BoardPilot

- **When the user already opened their embedded project in Antigravity / Codex** (including WSL, macOS, or Linux workspaces):
  - Use your **native workspace file/search/edit tools** to inspect and modify firmware code (you already have full access to the codebase!).
  - Discover the board type, SDK, build command, and flash command directly from the project files (`CMakeLists.txt`, `Makefile`, `platformio.ini`, `sdkconfig`, `west.yml`, `Cargo.toml`, `README.md`, `scripts/`). Never assume a single hardcoded build/flash command.
  - Use **BoardPilot MCP** for all live hardware I/O:
    - Inspect sessions (`boardpilot_list_sessions`) or scan/open ports (`boardpilot_list_ports`, `boardpilot_open_serial`, `boardpilot_open_telnet`).
    - Read & diagnose device logs (`boardpilot_read`, `boardpilot_analyze_logs`).
    - Send commands (`boardpilot_send` — automatically tagged `[AI]` in the user's live terminal) and wait for boot/test markers (`boardpilot_wait_for`).
    - **Before flashing from your own workspace terminal**: call `boardpilot_pause_serial` so BoardPilot cleanly releases the serial port (without closing the user's terminal tab). Run the flash command in your workspace terminal, then immediately call `boardpilot_resume_serial` and `boardpilot_wait_for` to verify the new firmware!
- **When operating directly on a project registered in BoardPilot**:
  - You can also use `boardpilot_list_files`, `boardpilot_read_file`, `boardpilot_write_file`, and `boardpilot_run_command` (set `releaseSerial: true` when flashing).

## Human-in-the-Loop Hardware Handoff

Whenever a physical or interactive user step is needed — such as holding `BOOT` + tapping `RST`, toggling a jumper, plugging/replugging USB, confirming an LED state, or entering a secret password:

1. Call `boardpilot_request_user_action` with a clear `title`, concrete `instruction`, and `sessionId`.
2. Wait for the user's confirmation (the tool returns the user's note plus all serial/Telnet output captured while waiting).
3. Continue debugging and verification seamlessly.

## Closed-Loop Checklist

1. **Observe**: Read recent logs (`boardpilot_read`) and run `boardpilot_analyze_logs` to catch HardFaults, Guru Meditation panics, watchdogs, I2C/SPI/CRC errors, or baud mismatches.
2. **Understand**: Inspect the project's actual source and build system to find root cause and the exact board-specific build/flash commands.
3. **Patch**: Edit the firmware source cleanly.
4. **Build & Flash safely**: Build, release serial (`boardpilot_pause_serial` or `boardpilot_run_command` with `releaseSerial: true`), flash, and re-open serial (`boardpilot_resume_serial`).
5. **Verify**: Wait for expected startup/test output (`boardpilot_wait_for`) and re-run `boardpilot_analyze_logs` to confirm zero regressions.
