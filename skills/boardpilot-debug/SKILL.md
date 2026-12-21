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
    - Call `boardpilot_open` (or `boardpilot_open_workbench` in Antigravity App) to ensure the backend is running and open the interactive workbench panel.
    - Inspect ports/sessions (`boardpilot_status` / `boardpilot_list_sessions`) and connect (`boardpilot_connect` / `boardpilot_open_serial` / `boardpilot_open_telnet`).
    - **Prefer `boardpilot_exec` over separate send+wait+read**: execute single or batch `commands` in one MCP call (`shell_type: "auto" | "linux" | "uboot" | "msh"`).
    - **Always use incremental `boardpilot_read`** with `cursor_id` and `format: "text"` (check `has_more` when `remaining > 0`) to avoid re-reading old logs and wasting tokens.
    - **Use `boardpilot_trigger`** for time-critical boot/panic reactions (e.g., `Hit any key` -> send space, `Kernel panic` -> snapshot) instead of polling.
    - **Use `boardpilot_control`** (`take` / `release`) before interactive sequences or flashing, and `boardpilot_disconnect` (`action: "pause"` / `"resume"`) when flashing from your workspace terminal.
- **When operating directly on a project registered in BoardPilot**:
  - You can also use `boardpilot_list_files`, `boardpilot_read_file`, `boardpilot_write_file`, and `boardpilot_run_command` (set `releaseSerial: true` when flashing).

## Two Flashing Patterns (Choose Based on Project Codebase)

1. **Host-side Flasher** (`idf.py flash`, `esptool.py`, `st-flash`, `openocd`, `west flash`, `pio run -t upload`):
   - Before flashing from your workspace terminal, call `boardpilot_pause_serial` so BoardPilot releases the serial port without closing the user's terminal tab.
   - Run the flash command, then immediately call `boardpilot_resume_serial` and `boardpilot_wait_for` to verify boot logs.
2. **In-Console Bootloader / U-Boot + TFTP Flashing** (embedded Linux / routers / SoCs):
   - **Keep the serial session connected** (do NOT call `boardpilot_pause_serial`).
   - Read the project codebase/docs to locate the exact TFTP directory, image filenames, memory load addresses, and flash erase/write commands (`tftpboot`, `sf probe/erase/write`, `nand erase/write`, `mmc write`, etc.).
   - Build the firmware and copy output image(s) to the TFTP directory.
   - Call `boardpilot_enter_uboot` (e.g. with `rebootCmd: "reboot"`, or arm it and ask the user to power-cycle/press reset) to deterministically intercept `Hit any key to stop autoboot` in <10ms and land at `=>` / `U-Boot>`.
   - Send each U-Boot command with `boardpilot_send` and wait for completion / next prompt with `boardpilot_wait_for` (use larger `timeoutMs`, up to `600000`ms, for big flash writes). Check output for TFTP timeouts (`T T T`) or write errors before proceeding.
   - Send `reset` (or `boot`), wait for OS/firmware ready logs, and run `boardpilot_analyze_logs` to verify.

## Human-in-the-Loop Hardware Handoff

Whenever a physical or interactive user step is needed — such as holding `BOOT` + tapping `RST`, power-cycling the board, toggling a jumper, plugging/replugging USB, confirming an LED state, or entering a secret password:

1. Call `boardpilot_request_user_action` with a clear `title`, concrete `instruction`, and `sessionId`.
2. Wait for the user's confirmation (the tool returns the user's note plus all serial/Telnet output captured while waiting).
3. Continue debugging and verification seamlessly.

## Closed-Loop Checklist

1. **Observe & Recover Logs**:
   - Read recent logs (`boardpilot_read`, millisecond timestamps included) and run `boardpilot_analyze_logs`.
   - For long runs or early boot messages scrolled past memory, search the persistent disk log with `boardpilot_search_saved_logs`.
   - If the serial port is disconnected, call `boardpilot_reconnect_session`; if baud rate is garbled, switch it live via `boardpilot_set_baudrate` (up to 3,000,000 baud).
2. **Symbolize Crashes Using the Project's Own ELF & Toolchain**:
   - Whenever a HardFault, Guru Meditation, or Kernel Oops prints `PC` / `LR` / `Backtrace` hex addresses, call `boardpilot_symbolize_crash` passing the exact `elfPath` you built/flashed (and `addr2linePath` from the project's cross-toolchain if not on default `PATH`) to jump straight to `function @ file:line`.
3. **Understand & Patch**: Inspect the project's actual source and build system to find root cause and the exact board-specific build/flash/TFTP commands, then edit the firmware source cleanly.
4. **Build & Flash Safely**:
   - Build, then use either Host-side Flasher (`boardpilot_pause_serial` -> flash -> `boardpilot_resume_serial`) or U-Boot + TFTP (`boardpilot_enter_uboot` -> `tftp` + flash commands -> `reset`).
   - High-risk commands (`sf erase`, `nand scrub`, `dd`, `mkfs`, `rm -rf`) are guarded by BoardPilot and will pause for user approval in the red top banner — wait for the user's decision and respect rejections.
5. **Verify**: Wait for expected startup/test output (`boardpilot_wait_for`), re-run `boardpilot_analyze_logs`, and run automated HIL regression tests (`boardpilot_run_tests`) to confirm zero regressions.

## v0.5.0 Industrial Embedded Workflows

- **Multi-Core Unified Timeline**: When debugging multi-CPU boards (e.g. Linux SoC + MCU / DSP / Modem across multiple UART/Telnet ports), call `boardpilot_timeline_read` to inspect millisecond-merged logs across all cores and `boardpilot_timeline_correlate` to pinpoint cross-core root causes within a configurable time window.
- **AI Closed-Loop State Machine**: For multi-step bug fixing, start a tracked loop with `boardpilot_workflow_start` (`goal`, `verifyPattern`, `maxIterations`) and advance phases via `boardpilot_workflow_step` (`OBSERVE` -> `DIAGNOSE` -> `PATCH` -> `BUILD` -> `FLASH` -> `VERIFY` -> `PASSED` | `NEED_HUMAN` | `FAILED`) so the engineer sees real-time progress in the workbench UI.
- **Hardware Security Governance**: Check `boardpilot_security_status` if a mutating tool returns `blockedByGuard: true`. Respect `read_only` mode, per-capability policies (`serialWrite`, `fileWrite`, `shellExec`, `flashFirmware`, `destructiveCmd`), and protected flash address regions (e.g. Bootloader `0x00000000-0x00080000`), which always require interactive user approval.
- **Board Profiles & Automated HIL Tests**: Call `boardpilot_list_profiles` / `boardpilot_apply_profile` to load standard board presets (`demo-mcu`, `esp32-idf`, `uboot-linux-tftp`, `stm32-openocd`, `zephyr-west`) and run declarative hardware regression suites via `boardpilot_run_tests`.

