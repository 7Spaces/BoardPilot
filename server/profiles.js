'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');

const BUILTIN_PROFILES = [
  {
    id: 'demo-mcu',
    builtin: true,
    name: 'Demo MCU Sensor Node',
    chip: 'ESP32-S3 / STM32 Virtual Target',
    description: 'Built-in virtual MCU & Edge Linux board profile for zero-hardware testing and HIL verification.',
    defaultBaud: 115200,
    verifyPattern: 'SYSTEM_READY',
    ubootTrigger: '',
    ubootPrompt: '=>',
    buildCmd: 'bash scripts/build.sh',
    flashCmd: 'bash scripts/flash.sh',
    addr2line: '',
    protectedRegions: [
      { name: 'Bootloader', start: '0x00000000', end: '0x00080000' },
    ],
    macros: [
      { label: 'status', cmd: 'status' },
      { label: 'sensor read', cmd: 'sensor read' },
      { label: 'dmesg', cmd: 'dmesg' },
      { label: 'reboot', cmd: 'reboot' },
      { label: 'help', cmd: 'help' },
    ],
    testSuites: [
      {
        id: 'smoke-boot',
        name: 'Boot & Sensor Smoke Suite',
        description: 'Checks firmware status, verifies BME280 I2C sensor read, and asserts zero errors in logs.',
        steps: [
          {
            name: 'Check firmware status',
            type: 'send',
            cmd: 'status',
            expect: 'sensor=OK|SYSTEM_READY',
            forbid: 'NACK_ERROR|FATAL|PANIC',
            timeoutMs: 4000,
          },
          {
            name: 'Read BME280 sensor via I2C',
            type: 'send',
            cmd: 'sensor read',
            expect: '\\[SENSOR\\].*temp=',
            forbid: 'I2C NACK|ERROR|TIMEOUT',
            timeoutMs: 4000,
          },
          {
            name: 'Verify clean dmesg output',
            type: 'send',
            cmd: 'dmesg',
            expect: 'SYSTEM_READY',
            forbid: '\\[ERROR\\]|NACK timeout',
            timeoutMs: 4000,
          },
        ],
      },
      {
        id: 'reboot-regression',
        name: 'Reboot Stability Suite',
        description: 'Reboots the target, waits for SYSTEM_READY, and validates sensor health after cold start.',
        steps: [
          {
            name: 'Trigger target reboot',
            type: 'send',
            cmd: 'reboot',
            expect: 'SYSTEM_READY',
            forbid: 'HARDFAULT|PANIC|I2C NACK',
            timeoutMs: 8000,
          },
          {
            name: 'Read sensor post-reboot',
            type: 'send',
            cmd: 'sensor read',
            expect: '\\[SENSOR\\]',
            forbid: 'ERROR|NACK',
            timeoutMs: 4000,
          },
        ],
      },
    ],
  },
  {
    id: 'esp32-idf',
    builtin: true,
    name: 'ESP32 / ESP32-S3 (ESP-IDF)',
    chip: 'Espressif ESP32 / ESP32-S3 / ESP32-C3',
    description: 'Standard ESP-IDF workflow with bootloader/NVS flash protection and Guru Meditation crash checks.',
    defaultBaud: 115200,
    verifyPattern: 'app_main|SYSTEM_READY|main_task',
    ubootTrigger: '',
    ubootPrompt: '',
    buildCmd: 'idf.py build',
    flashCmd: 'idf.py flash',
    addr2line: 'xtensa-esp32s3-elf-addr2line',
    protectedRegions: [
      { name: 'ESP Bootloader', start: '0x00000000', end: '0x00008000' },
      { name: 'Partition Table', start: '0x00008000', end: '0x00009000' },
      { name: 'NVS / PHY Calibration', start: '0x00009000', end: '0x00010000' },
    ],
    macros: [
      { label: 'version', cmd: 'version' },
      { label: 'heap', cmd: 'heap' },
      { label: 'tasks', cmd: 'tasks' },
      { label: 'restart', cmd: 'restart' },
    ],
    testSuites: [
      {
        id: 'esp32-health',
        name: 'ESP32 Boot & Log Health',
        description: 'Analyzes recent UART logs for Guru Meditation, Task WDT, or Brownout panics.',
        steps: [
          {
            name: 'Analyze UART buffer for ESP32 panics',
            type: 'analyze',
            maxCritical: 0,
            maxErrors: 0,
          },
        ],
      },
    ],
  },
  {
    id: 'uboot-linux-tftp',
    builtin: true,
    name: 'Embedded Linux SoC (U-Boot + TFTP)',
    chip: 'ARM64 / ARMv7 / MIPS / RISC-V SoC',
    description: 'Linux board profile with U-Boot autoboot interception, SPL/Env/RF partition lock, and Linux kernel sanity tests.',
    defaultBaud: 115200,
    verifyPattern: 'login:|~ #|buildroot',
    ubootTrigger: 'Hit any key to stop autoboot',
    ubootPrompt: '=>',
    buildCmd: 'make -j$(nproc)',
    flashCmd: '',
    addr2line: 'aarch64-linux-gnu-addr2line',
    protectedRegions: [
      { name: 'SPL / U-Boot', start: '0x00000000', end: '0x00100000' },
      { name: 'U-Boot Env', start: '0x00100000', end: '0x00120000' },
      { name: 'Factory / RF Cal', start: '0x00120000', end: '0x00160000' },
    ],
    macros: [
      { label: 'printenv', cmd: 'printenv' },
      { label: 'sf probe', cmd: 'sf probe' },
      { label: 'uname -a', cmd: 'uname -a' },
      { label: 'dmesg tail', cmd: 'dmesg | tail -n 40' },
      { label: 'free -m', cmd: 'free -m' },
      { label: 'reboot', cmd: 'reboot' },
    ],
    testSuites: [
      {
        id: 'linux-sanity',
        name: 'Linux Console Sanity Suite',
        description: 'Verifies Linux shell responsiveness and checks dmesg for Kernel Panic / Oops.',
        steps: [
          {
            name: 'Check Linux kernel version',
            type: 'send',
            cmd: 'uname -a',
            expect: 'Linux',
            timeoutMs: 5000,
          },
          {
            name: 'Scan dmesg for Oops / Panic',
            type: 'send',
            cmd: 'dmesg | tail -n 30',
            forbid: 'Kernel panic|Internal error: Oops|BUG:|Call trace:',
            timeoutMs: 5000,
          },
          {
            name: 'Check overall log health',
            type: 'analyze',
            maxCritical: 0,
            maxErrors: 5,
          },
        ],
      },
      {
        id: 'uboot-intercept',
        name: 'U-Boot Prompt Interception Test',
        description: 'Intercepts U-Boot autoboot and queries version.',
        steps: [
          {
            name: 'Enter U-Boot prompt',
            type: 'enter_uboot',
            triggerPattern: 'Hit any key to stop autoboot',
            promptPattern: '=>|U-Boot>',
            timeoutMs: 30000,
          },
          {
            name: 'Query U-Boot version',
            type: 'send',
            cmd: 'version',
            expect: 'U-Boot',
            timeoutMs: 4000,
          },
        ],
      },
    ],
  },
  {
    id: 'stm32-openocd',
    builtin: true,
    name: 'STM32 Cortex-M (CMake + OpenOCD)',
    chip: 'STMicroelectronics STM32F4 / F7 / H7',
    description: 'Bare-metal / FreeRTOS STM32 profile with arm-none-eabi-addr2line and OpenOCD ST-Link flashing.',
    defaultBaud: 115200,
    verifyPattern: 'READY|INIT_OK|SYSTEM_READY',
    ubootTrigger: '',
    ubootPrompt: '',
    buildCmd: 'cmake --build build -j',
    flashCmd: 'openocd -f interface/stlink.cfg -f target/stm32f4x.cfg -c "program build/firmware.elf verify reset exit"',
    addr2line: 'arm-none-eabi-addr2line',
    protectedRegions: [
      { name: 'Bootloader / Vector Table', start: '0x08000000', end: '0x08004000' },
    ],
    macros: [
      { label: 'help', cmd: 'help' },
      { label: 'status', cmd: 'status' },
      { label: 'reset', cmd: 'reset' },
    ],
    testSuites: [
      {
        id: 'cortexm-boot',
        name: 'Cortex-M Status & HardFault Check',
        description: 'Queries CLI status and ensures zero HardFault / Assert failures.',
        steps: [
          {
            name: 'Query board status',
            type: 'send',
            cmd: 'status',
            expect: 'OK|READY|STATUS',
            forbid: 'HardFault|MemManage|BusFault|UsageFault',
            timeoutMs: 4000,
          },
          {
            name: 'Analyze UART logs for faults',
            type: 'analyze',
            maxCritical: 0,
            maxErrors: 0,
          },
        ],
      },
    ],
  },
  {
    id: 'zephyr-west',
    builtin: true,
    name: 'Zephyr RTOS (west build/flash)',
    chip: 'nRF52 / nRF53 / STM32 / ESP32 (Zephyr)',
    description: 'Zephyr RTOS profile with MCUboot protection and Zephyr shell verification suite.',
    defaultBaud: 115200,
    verifyPattern: 'Booting Zephyr OS',
    ubootTrigger: '',
    ubootPrompt: '',
    buildCmd: 'west build',
    flashCmd: 'west flash',
    addr2line: 'arm-none-eabi-addr2line',
    protectedRegions: [
      { name: 'MCUboot', start: '0x00000000', end: '0x00010000' },
    ],
    macros: [
      { label: 'kernel version', cmd: 'kernel version' },
      { label: 'kernel threads', cmd: 'kernel threads' },
      { label: 'device list', cmd: 'device list' },
      { label: 'reboot', cmd: 'kernel reboot cold' },
    ],
    testSuites: [
      {
        id: 'zephyr-shell',
        name: 'Zephyr Shell Verification',
        description: 'Checks Zephyr kernel version, active threads, and log health.',
        steps: [
          {
            name: 'Check Zephyr version',
            type: 'send',
            cmd: 'kernel version',
            expect: 'Zephyr version',
            timeoutMs: 4000,
          },
          {
            name: 'Inspect running threads',
            type: 'send',
            cmd: 'kernel threads',
            expect: 'main|idle',
            timeoutMs: 4000,
          },
          {
            name: 'Check for kernel fatal errors',
            type: 'analyze',
            maxCritical: 0,
            maxErrors: 0,
          },
        ],
      },
    ],
  },
];

class ProfileManager {
  constructor({ projectManager, settingsManager } = {}) {
    this.projectManager = projectManager;
    this.settingsManager = settingsManager;
    this.customProfiles = this._loadCustom();
  }

  _loadCustom() {
    try {
      if (fs.existsSync(PROFILES_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  }

  _saveCustom() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PROFILES_FILE, JSON.stringify(this.customProfiles, null, 2), 'utf8');
  }

  list() {
    return [...BUILTIN_PROFILES, ...this.customProfiles];
  }

  get(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  create(payload = {}) {
    const id = String(payload.id || `profile-${crypto.randomBytes(3).toString('hex')}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-');
    if (this.get(id)) {
      throw new Error(`Profile already exists: ${id}`);
    }
    const profile = {
      id,
      builtin: false,
      name: String(payload.name || id).trim(),
      chip: String(payload.chip || 'Custom Target').trim(),
      description: String(payload.description || '').trim(),
      defaultBaud: Number(payload.defaultBaud || 115200),
      verifyPattern: String(payload.verifyPattern || '').trim(),
      ubootTrigger: String(payload.ubootTrigger || '').trim(),
      ubootPrompt: String(payload.ubootPrompt || '=>').trim(),
      buildCmd: String(payload.buildCmd || '').trim(),
      flashCmd: String(payload.flashCmd || '').trim(),
      addr2line: String(payload.addr2line || '').trim(),
      protectedRegions: Array.isArray(payload.protectedRegions) ? payload.protectedRegions : [],
      macros: Array.isArray(payload.macros) ? payload.macros : [],
      testSuites: Array.isArray(payload.testSuites) ? payload.testSuites : [],
    };
    this.customProfiles.push(profile);
    this._saveCustom();
    return profile;
  }

  /**
   * Apply a Board Profile's board name, macros, build/flash/verify settings (and optionally
   * protected flash regions) to a project.
   */
  applyToProject(profileId, { projectId = null, applyCommands = true, applyProtectedRegions = true } = {}) {
    const profile = this.get(profileId);
    if (!profile) {
      throw new Error(`Board profile not found: ${profileId}`);
    }
    const targetProj = projectId ? this.projectManager.getById(projectId) : this.projectManager.getActive();
    if (!targetProj) {
      throw new Error('No active project to apply profile to.');
    }

    const patch = {
      profileId: profile.id,
      board: profile.chip || profile.name,
      verifyPattern: profile.verifyPattern || targetProj.verifyPattern,
      macros: profile.macros?.length ? profile.macros : targetProj.macros,
    };
    if (applyCommands) {
      if (profile.buildCmd) patch.buildCmd = profile.buildCmd;
      if (profile.flashCmd !== undefined) patch.flashCmd = profile.flashCmd;
    }

    const updatedProject = this.projectManager.update(targetProj.id, patch);

    if (applyProtectedRegions && this.settingsManager && Array.isArray(profile.protectedRegions) && profile.protectedRegions.length > 0) {
      const currentSec = this.settingsManager.get().security || {};
      this.settingsManager.update({
        security: {
          ...currentSec,
          protectedRegions: profile.protectedRegions,
        },
      });
    }

    return {
      profile,
      project: updatedProject,
    };
  }
}

module.exports = { ProfileManager, BUILTIN_PROFILES };
