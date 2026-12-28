'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const USBIPD_WSL_DEFAULT = '/mnt/c/Program Files/usbipd-win/usbipd.exe';
const POWERSHELL_WSL_DEFAULT = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const WSL_EXE_DEFAULT = '/mnt/c/Windows/System32/wsl.exe';
const USBIPD_WIN_DEFAULT = 'C:\\Program Files\\usbipd-win\\usbipd.exe';
const BUSID_RE = /^\d+-\d+(?:\.\d+)*$/;

const COM_LIST_SCRIPT = String.raw`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$ports = @(Get-CimInstance Win32_PnPEntity |
  Where-Object { $_.Name -match '\(COM\d+\)' } |
  Select-Object Name,Status,Manufacturer,DeviceID)
if ($ports.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $ports -Compress }
`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getWslInfo() {
  let kernel = '';
  try {
    kernel = fs.readFileSync('/proc/version', 'utf8');
  } catch {
    // ignore
  }
  const envDetected = Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
  const isWsl = process.platform === 'linux' && (envDetected || /microsoft/i.test(kernel));
  return {
    isWsl,
    distro: process.env.WSL_DISTRO_NAME || '',
    interop: process.env.WSL_INTEROP || '',
  };
}

function findOnPath(commandName) {
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, commandName);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

function resolveTool(envName, candidates, commandName) {
  if (process.env[envName]) return process.env[envName];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
  }
  return findOnPath(commandName);
}

function toWindowsPath(filePath) {
  if (!filePath) return '';
  const match = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(filePath);
  if (match) return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, '\\')}`;
  return filePath;
}

function resolveTools() {
  const usbipd = resolveTool('BOARDPILOT_WSL_USBIPD', [USBIPD_WSL_DEFAULT], 'usbipd.exe');
  const powershell = resolveTool('BOARDPILOT_WSL_POWERSHELL', [POWERSHELL_WSL_DEFAULT], 'powershell.exe');
  const wsl = resolveTool('BOARDPILOT_WSL_EXE', [WSL_EXE_DEFAULT], 'wsl.exe');
  return {
    usbipd,
    powershell,
    wsl,
    usbipdWin: process.env.BOARDPILOT_WSL_USBIPD_WIN || toWindowsPath(usbipd) || USBIPD_WIN_DEFAULT,
  };
}

function runCommand(file, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      // WSL interop can fail with EINVAL when launching a Windows .exe from a
      // Linux cwd that Windows cannot use (for example /tmp/<subdir>). These
      // Windows tools do not rely on our cwd, so run them from the WSL root.
      cwd: process.platform === 'linux' ? '/' : undefined,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout || '';
        error.stderr = stderr || '';
        reject(error);
        return;
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function describeCommandError(err) {
  if (!err) return '未知错误';
  const detail = String(err.stderr || err.stdout || '').trim();
  if (detail) return detail.split(/\r?\n/).filter(Boolean).slice(-4).join(' | ').slice(0, 800);
  if (err.killed) return '命令执行超时';
  return String(err.message || err).slice(0, 800);
}

function quotePowerShell(value) {
  return `'${String(value || '').replace(/'/g, "''")}'`;
}

function powershellQuoteScript(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

async function runPowerShell(script, tools, timeoutMs = 15000) {
  if (!tools.powershell) throw new Error('未找到 Windows PowerShell，无法访问 Windows。');
  try {
    return await runCommand(
      tools.powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', powershellQuoteScript(script)],
      timeoutMs
    );
  } catch (err) {
    throw new Error(`PowerShell 执行失败：${describeCommandError(err)}`);
  }
}

function normalizeUsbipdState(rawState) {
  const state = String(rawState || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (state === 'attached') return 'attached';
  if (state === 'shared') return 'shared';
  if (state === 'not shared') return 'not_shared';
  if (state.includes('attached')) return 'attached';
  if (state.includes('not shared')) return 'not_shared';
  if (state.includes('shared')) return 'shared';
  return state.replace(/\s+/g, '_') || 'unknown';
}

function parseUsbipdList(text) {
  const devices = [];
  let section = '';
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Connected:$/i.test(line)) {
      section = 'connected';
      continue;
    }
    if (/^Persisted:$/i.test(line)) {
      section = 'persisted';
      continue;
    }
    if (section !== 'connected') continue;
    if (/^BUSID\s+/i.test(line)) continue;

    const parts = line.split(/\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (parts.length < 4) continue;
    const [busid, vidpid, ...rest] = parts;
    const stateRaw = rest.pop();
    const device = rest.join('  ');
    if (!BUSID_RE.test(busid) || !/^[0-9a-f]{4}:[0-9a-f]{4}$/i.test(vidpid)) continue;
    devices.push({
      busid,
      vidpid,
      device,
      state: normalizeUsbipdState(stateRaw),
      stateRaw,
    });
  }
  return devices;
}

function extractComPort(text) {
  const match = String(text || '').match(/\(COM(\d+)\)/i) || String(text || '').match(/\bCOM(\d+)\b/i);
  return match ? `COM${match[1]}` : null;
}

function parseWindowsComJson(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];

  let parsed = null;
  const arrayStart = text.indexOf('[');
  const arrayEnd = text.lastIndexOf(']');
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      parsed = JSON.parse(text.slice(arrayStart, arrayEnd + 1));
    } catch {
      parsed = null;
    }
  }
  if (parsed === null) {
    const objectStart = text.indexOf('{');
    const objectEnd = text.lastIndexOf('}');
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        parsed = JSON.parse(text.slice(objectStart, objectEnd + 1));
      } catch {
        parsed = null;
      }
    }
  }
  if (parsed === null) return [];

  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .filter(Boolean)
    .map((port) => ({
      name: String(port.Name || ''),
      status: String(port.Status || ''),
      manufacturer: String(port.Manufacturer || ''),
      deviceId: String(port.DeviceID || ''),
    }))
    .filter((port) => port.name);
}

async function listWindowsComPorts(tools) {
  try {
    const { stdout } = await runPowerShell(COM_LIST_SCRIPT, tools, 20000);
    return parseWindowsComJson(stdout);
  } catch (err) {
    throw new Error(`枚举 Windows COM 失败：${describeCommandError(err)}`);
  }
}

async function listUsbipdDevices(tools) {
  if (!tools.usbipd) throw new Error('未找到 usbipd-win。');
  try {
    const { stdout } = await runCommand(tools.usbipd, ['list'], 20000);
    return parseUsbipdList(stdout);
  } catch (err) {
    throw new Error(`读取 usbipd 设备列表失败：${describeCommandError(err)}`);
  }
}

function actionForState(state) {
  if (state === 'not_shared') return 'bind_attach';
  if (state === 'shared') return 'attach';
  return 'none';
}

function publicUsbipdDevice(device) {
  if (!device) return null;
  return {
    busid: device.busid,
    vidpid: device.vidpid,
    device: device.device,
    state: device.state,
    stateRaw: device.stateRaw,
  };
}

function comNumber(com) {
  const digits = String(com || '').replace(/\D+/g, '');
  return digits ? Number(digits) : Number.POSITIVE_INFINITY;
}

function mergeComPorts(pnpPorts, usbipdDevices) {
  const rows = [];
  const pnpComs = new Set();
  const usedBusids = new Set();

  for (const port of pnpPorts || []) {
    const com = extractComPort(port.name);
    if (!com) continue;
    pnpComs.add(com);
    const usbipdDevice = (usbipdDevices || []).find((device) => extractComPort(device.device) === com) || null;
    const action = usbipdDevice ? actionForState(usbipdDevice.state) : 'none';
    if (usbipdDevice) usedBusids.add(usbipdDevice.busid);
    rows.push({
      com,
      name: port.name,
      manufacturer: port.manufacturer || '',
      pnpStatus: port.status || '',
      deviceId: port.deviceId || '',
      usbipd: publicUsbipdDevice(usbipdDevice),
      mappable: action === 'bind_attach' || action === 'attach',
      mapped: Boolean(usbipdDevice && usbipdDevice.state === 'attached'),
      action,
      reason: !usbipdDevice
        ? 'not_usbipd'
        : action === 'none' && usbipdDevice.state !== 'attached'
          ? 'unknown_state'
          : '',
    });
  }

  for (const device of usbipdDevices || []) {
    if (usedBusids.has(device.busid)) continue;
    const com = extractComPort(device.device);
    if (com && pnpComs.has(com)) continue;
    if (!com && device.state !== 'attached') continue;
    const action = actionForState(device.state);
    rows.push({
      com,
      name: device.device,
      manufacturer: '',
      pnpStatus: '',
      deviceId: '',
      usbipd: publicUsbipdDevice(device),
      mappable: Boolean(com) && (action === 'bind_attach' || action === 'attach'),
      mapped: device.state === 'attached',
      action,
      reason: device.state === 'attached' ? '' : 'not_in_windows_com',
    });
  }

  const rank = (row) => (row.mappable ? 0 : row.mapped ? 1 : 2);
  rows.sort((a, b) =>
    rank(a) - rank(b) ||
    comNumber(a.com) - comNumber(b.com) ||
    String(a.usbipd?.busid || '').localeCompare(String(b.usbipd?.busid || ''))
  );
  return rows;
}

function listSerialNodes() {
  try {
    return fs.readdirSync('/dev')
      .filter((name) => /^tty(?:USB|ACM)\d+$/.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => `/dev/${name}`);
  } catch {
    return [];
  }
}

function missingToolsMessage(tools) {
  if (!tools.powershell) {
    return '未找到 Windows PowerShell（请确认 WSL 的 Windows 互操作已启用）。';
  }
  if (!tools.usbipd) {
    return '未找到 usbipd-win。请在 Windows 中执行：winget install --id dorssel.usbipd-win -e';
  }
  return '';
}

async function waitForSerialNodes(before, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = listSerialNodes();
    const fresh = current.filter((node) => !before.has(node));
    if (fresh.length > 0) return fresh;
    await delay(300);
  }
  return [];
}

function vhciLoaded() {
  try {
    return fs.readdirSync('/sys/devices/platform').some((name) => name.startsWith('vhci_hcd'));
  } catch {
    return false;
  }
}

function wslRootArgs(distro, args) {
  const out = [];
  if (distro) out.push('-d', distro);
  out.push('-u', 'root', '--', ...args);
  return out;
}

async function ensureVhci(tools, distro) {
  if (vhciLoaded()) return;
  if (!tools.wsl) return;
  try {
    await runCommand(tools.wsl, wslRootArgs(distro, ['modprobe', 'vhci-hcd']), 10000);
  } catch {
    // Best effort only; attach output will explain if the module is missing.
  }
}

async function fixSerialPermissions(nodes, tools, distro) {
  const results = [];
  for (const node of nodes) {
    try {
      fs.accessSync(node, fs.constants.R_OK | fs.constants.W_OK);
      results.push({ node, accessible: true, permissionFixed: false });
      continue;
    } catch {
      // try to grant access below
    }

    let permissionFixed = false;
    let error = '';
    if (tools.wsl) {
      try {
        await runCommand(tools.wsl, wslRootArgs(distro, ['chmod', '666', node]), 10000);
        permissionFixed = true;
      } catch (err) {
        error = describeCommandError(err);
      }
    } else {
      error = '未找到 wsl.exe';
    }

    let accessible = false;
    try {
      fs.accessSync(node, fs.constants.R_OK | fs.constants.W_OK);
      accessible = true;
    } catch {
      accessible = false;
    }
    results.push({ node, accessible, permissionFixed, error });
  }
  return results;
}

function buildBindScript(tools, busid) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = Start-Process -FilePath ${quotePowerShell(tools.usbipdWin)} -ArgumentList @('bind','--busid',${quotePowerShell(busid)}) -Verb RunAs -Wait -PassThru`,
    'if ($null -eq $p) { exit 1 }',
    'exit $p.ExitCode',
  ].join('\n');
}

async function bindUsbDevice(tools, busid) {
  try {
    await runPowerShell(buildBindScript(tools, busid), tools, 120000);
  } catch (err) {
    throw new Error(`绑定设备失败（可能取消了 Windows UAC）：${describeCommandError(err)}`);
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const devices = await listUsbipdDevices(tools);
    const device = devices.find((item) => item.busid === busid);
    if (device && (device.state === 'shared' || device.state === 'attached')) return;
    await delay(350);
  }
  throw new Error('usbipd bind 后设备没有进入 Shared 状态。');
}

async function listPorts() {
  const wsl = getWslInfo();
  if (!wsl.isWsl) throw new Error('当前 BoardPilot 不在 WSL 中运行。');
  const tools = resolveTools();
  const missing = missingToolsMessage(tools);
  if (missing) throw new Error(missing);

  const [pnpPorts, usbipdDevices] = await Promise.all([
    listWindowsComPorts(tools),
    listUsbipdDevices(tools),
  ]);
  return {
    isWsl: true,
    distro: wsl.distro,
    rows: mergeComPorts(pnpPorts, usbipdDevices),
    ttyDevices: listSerialNodes(),
  };
}

async function attachPort(busidRaw) {
  const busid = String(busidRaw || '').trim();
  if (!BUSID_RE.test(busid)) throw new Error('无效的 USB BUSID。');

  const wsl = getWslInfo();
  if (!wsl.isWsl) throw new Error('当前 BoardPilot 不在 WSL 中运行。');
  const tools = resolveTools();
  const missing = missingToolsMessage(tools);
  if (missing) throw new Error(missing);

  const [pnpPorts, usbipdDevices] = await Promise.all([
    listWindowsComPorts(tools),
    listUsbipdDevices(tools),
  ]);
  const rows = mergeComPorts(pnpPorts, usbipdDevices);
  const row = rows.find((item) => item.usbipd && item.usbipd.busid === busid);
  if (!row) throw new Error(`未找到 USB 设备 ${busid}。`);

  if (row.mapped) {
    return {
      ok: true,
      busid,
      com: row.com || null,
      name: row.name,
      alreadyAttached: true,
      newDevices: [],
      devices: listSerialNodes(),
      warning: '该设备已经映射到 WSL。',
    };
  }

  if (!row.mappable) {
    if (row.reason === 'unknown_state') {
      throw new Error(`该 USB 设备状态不支持映射：${row.usbipd?.stateRaw || '未知'}`);
    }
    throw new Error('该设备不是可映射的 COM 串口，或尚未被 usbipd 识别。');
  }

  if (row.action === 'bind_attach') {
    await bindUsbDevice(tools, busid);
  }

  await ensureVhci(tools, wsl.distro);
  const before = new Set(listSerialNodes());
  const attachArgs = ['attach'];
  if (wsl.distro) attachArgs.push('--wsl', wsl.distro);
  else attachArgs.push('--wsl');
  attachArgs.push('--busid', busid);
  try {
    await runCommand(tools.usbipd, attachArgs, 20000);
  } catch (err) {
    throw new Error(`usbipd attach 失败：${describeCommandError(err)}`);
  }

  const newDevices = await waitForSerialNodes(before, 15000);
  let stateDevice = null;
  try {
    stateDevice = (await listUsbipdDevices(tools)).find((item) => item.busid === busid) || null;
  } catch {
    // ignore state refresh errors
  }

  if (newDevices.length === 0 && stateDevice?.state !== 'attached') {
    throw new Error('设备未进入 Attached 状态，请查看 Windows 的 usbipd list 输出。');
  }

  const permissions = await fixSerialPermissions(newDevices, tools, wsl.distro);
  const warning = newDevices.length === 0
    ? '设备已 attach，但未检测到新的 /dev/ttyUSB* 或 /dev/ttyACM* 节点，请检查 dmesg。'
    : '';
  return {
    ok: true,
    busid,
    com: row.com || extractComPort(row.usbipd?.device) || null,
    name: row.name,
    alreadyAttached: false,
    newDevices,
    devices: listSerialNodes(),
    permissions,
    warning,
  };
}

function getStatus() {
  const wsl = getWslInfo();
  if (!wsl.isWsl) {
    return {
      isWsl: false,
      distro: '',
      supported: false,
      powershellAvailable: false,
      usbipdAvailable: false,
      message: '当前 BoardPilot 不在 WSL 中运行。',
    };
  }
  const tools = resolveTools();
  return {
    isWsl: true,
    distro: wsl.distro,
    supported: Boolean(tools.powershell && tools.usbipd),
    powershellAvailable: Boolean(tools.powershell),
    usbipdAvailable: Boolean(tools.usbipd),
    message: missingToolsMessage(tools),
  };
}

module.exports = {
  getStatus,
  listPorts,
  attachPort,
  parseUsbipdList,
  parseWindowsComJson,
  mergeComPorts,
  extractComPort,
};
