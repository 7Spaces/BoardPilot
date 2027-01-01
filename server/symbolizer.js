'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const { stripAnsi } = require('./analyzer');

const execFileAsync = promisify(execFile);
const addr2lineCache = new Map();

const ADDR2LINE_CANDIDATES = [
  'arm-none-eabi-addr2line',
  'arm-linux-gnueabihf-addr2line',
  'aarch64-linux-gnu-addr2line',
  'xtensa-esp32s3-elf-addr2line',
  'xtensa-esp32-elf-addr2line',
  'xtensa-esp32s2-elf-addr2line',
  'riscv32-esp-elf-addr2line',
  'riscv64-unknown-elf-addr2line',
  'riscv-none-embed-addr2line',
  'mipsel-openwrt-linux-addr2line',
  'mips-openwrt-linux-addr2line',
  'llvm-addr2line',
  'addr2line',
];

/**
 * Extract hexadecimal crash addresses (PC, LR, EPC, Backtrace, Linux Oops) from logs.
 */
function extractCrashAddresses(logText) {
  const clean = stripAnsi(String(logText || ''));
  const found = [];
  const seen = new Set();

  const add = (addr) => {
    const norm = addr.toLowerCase().startsWith('0x') ? addr.toLowerCase() : `0x${addr.toLowerCase()}`;
    if (norm.length < 6 || norm.length > 18) return;
    if (/^0x0+$/.test(norm)) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      found.push(norm);
    }
  };

  // ESP32 Backtrace: 0x400d2a1c:0x3ffb1f00 0x400d1884:0x3ffb1f20
  const btLineRe = /Backtrace:\s*([^\r\n]+)/gi;
  let m;
  while ((m = btLineRe.exec(clean)) !== null) {
    const pairs = m[1].matchAll(/(0x[0-9a-f]{6,16})(?::0x[0-9a-f]+)?/gi);
    for (const p of pairs) add(p[1]);
  }

  // Register dumps: PC=0x..., LR=0x..., epc1=0x..., mepc=0x..., ra=0x..., pc : [<c0123456>]
  const regRe = /\b(?:PC|LR|EPC1?|MEPC|RA|EXCVADDR|FaultAddr|rip|eip)\s*[:=]\s*\[?<?(0x[0-9a-f]{6,16}|[0-9a-f]{8,16})>?\]?/gi;
  while ((m = regRe.exec(clean)) !== null) {
    add(m[1]);
  }

  // Linux kernel call trace: [<c0123456>]
  const ktraceRe = /\[<([0-9a-f]{8,16})>\]/gi;
  while ((m = ktraceRe.exec(clean)) !== null) {
    add(m[1]);
  }

  return found.slice(0, 32);
}

/**
 * Walk project directory (up to depth 4) to discover .elf / vmlinux artifacts,
 * ordered by most recently modified first.
 */
function findElfFiles(projectRoot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return [];
  const results = [];
  const skip = new Set(['node_modules', '.git', '__pycache__']);

  const walk = (dir, depth = 0) => {
    if (depth > 4 || results.length >= 25) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.name.endsWith('.elf') || e.name === 'vmlinux' || e.name.endsWith('.axf')) {
        try {
          const st = fs.statSync(full);
          results.push({
            path: full,
            relPath: path.relative(projectRoot, full).replace(/\\/g, '/'),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // ignore
        }
      }
    }
  };

  walk(projectRoot);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Locate an addr2line binary: explicit path -> project toolchain dir -> PATH candidates.
 */
function findAddr2line(explicitPath, projectRoot) {
  if (explicitPath && !path.basename(String(explicitPath)).toLowerCase().includes('addr2line')) {
    throw new Error('addr2linePath must reference an addr2line binary');
  }
  const cacheKey = `${explicitPath || ''}|${projectRoot || ''}`;
  if (addr2lineCache.has(cacheKey)) {
    return addr2lineCache.get(cacheKey);
  }

  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const checkExecutable = (candidate) => {
    if (!candidate) return null;
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
    try {
      const out = execFileSync(whichCmd, [candidate], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      return first || null;
    } catch {
      return null;
    }
  };

  const remember = (val) => {
    addr2lineCache.set(cacheKey, val);
    return val;
  };

  if (explicitPath) {
    const found = checkExecutable(explicitPath);
    if (found) return remember(found);
  }

  if (projectRoot && fs.existsSync(projectRoot)) {
    const localDirs = ['toolchain/bin', 'tools/bin', 'bin', '.pio/packages'];
    for (const sub of localDirs) {
      const fullSub = path.join(projectRoot, sub);
      if (!fs.existsSync(fullSub)) continue;
      try {
        for (const name of fs.readdirSync(fullSub)) {
          if (name.includes('addr2line')) {
            const p = path.join(fullSub, name);
            if (fs.statSync(p).isFile()) return remember(p);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  for (const cand of ADDR2LINE_CANDIDATES) {
    const found = checkExecutable(cand);
    if (found) return remember(found);
  }

  return remember(null);
}

async function symbolizeCrash({ logText = '', addresses = [], elfPath = '', addr2linePath = '', projectRoot = '' } = {}) {
  const addrList =
    Array.isArray(addresses) && addresses.length > 0
      ? addresses
          .map((a) => String(a).trim())
          .filter((a) => /^0x[0-9a-f]{4,16}$/i.test(a))
      : extractCrashAddresses(logText);

  if (addrList.length === 0) {
    return {
      ok: false,
      reason: 'No crash addresses (PC/LR/Backtrace/Oops) found in logs.',
      addresses: [],
      elfPath: elfPath || null,
      discoveredElfs: [],
      addr2line: null,
      frames: [],
    };
  }

  const discoveredElfs = projectRoot ? findElfFiles(projectRoot) : [];
  let resolvedElf = '';
  if (elfPath) {
    resolvedElf = path.isAbsolute(elfPath)
      ? elfPath
      : projectRoot
        ? path.resolve(projectRoot, elfPath)
        : path.resolve(elfPath);
  } else if (discoveredElfs.length > 0) {
    resolvedElf = discoveredElfs[0].path;
  }

  if (!resolvedElf || !fs.existsSync(resolvedElf)) {
    return {
      ok: false,
      reason: 'No .elf / vmlinux file found. Pass elfPath (the ELF built/flashed by your project) to decode these addresses.',
      addresses: addrList,
      elfPath: resolvedElf || null,
      discoveredElfs,
      addr2line: null,
      frames: [],
    };
  }

  let tool = null;
  try {
    tool = findAddr2line(addr2linePath, projectRoot);
  } catch (err) {
    return {
      ok: false,
      reason: err.message,
      addresses: addrList,
      elfPath: resolvedElf || null,
      discoveredElfs,
      addr2line: null,
      frames: [],
    };
  }

  if (!tool) {
    return {
      ok: false,
      reason: 'No addr2line / llvm-addr2line binary found in project or PATH. Pass addr2linePath from your cross-toolchain.',
      addresses: addrList,
      elfPath: resolvedElf,
      discoveredElfs,
      addr2line: null,
      frames: [],
    };
  }

  try {
    const { stdout: out } = await execFileAsync(tool, ['-pfiaCe', resolvedElf, '--', ...addrList], {
      encoding: 'utf8',
      timeout: 15000,
    });
    const rawLines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const frames = rawLines.map((line, idx) => {
      const m = line.match(/^(0x[0-9a-f]+):\s*(.+?)\s+at\s+(.+)$/i);
      if (m) {
        return { address: m[1], symbol: m[2], location: m[3], raw: line };
      }
      return { address: addrList[idx] || '', symbol: line, location: '', raw: line };
    });

    return {
      ok: true,
      elfPath: resolvedElf,
      addr2line: tool,
      addresses: addrList,
      discoveredElfs,
      frames,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `addr2line execution failed: ${err.message}`,
      addresses: addrList,
      elfPath: resolvedElf,
      discoveredElfs,
      addr2line: tool,
      frames: [],
    };
  }
}

module.exports = { findElfFiles, symbolizeCrash };
