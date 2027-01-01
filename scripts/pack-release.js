#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ver = pkg.version;

fs.mkdirSync(DIST, { recursive: true });
fs.rmSync(path.join(ROOT, 'samples', 'demo-mcu', 'build'), { recursive: true, force: true });

// 1. Build npm tarball (.tgz)
console.log('[pack] Creating npm package tarball...');
const tgzName = execSync(`npm pack --pack-destination "${DIST}"`, {
  cwd: ROOT,
  encoding: 'utf8',
})
  .trim()
  .split(/\r?\n/)
  .pop();

// 2. Build portable zip via python3 stdlib zipfile
const zipPath = path.join(DIST, `BoardPilot-v${ver}-portable.zip`);
if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

console.log('[pack] Creating portable zip archive...');
const pyScript = `
import os, zipfile

root = ${JSON.stringify(ROOT)}
out_zip = ${JSON.stringify(zipPath)}
prefix = "BoardPilot-v${ver}"
include_items = [
    "package.json", "package-lock.json", "README.md", "LICENSE",
    "start.sh", "start.bat", "stop.sh", "stop.bat",
    "restart.sh", "restart.bat", "desktop.sh", "desktop.bat",
    ".mcp.json", "mcp_config.json", "plugin.json",
    "electron", "server", "mcp", "public", "scripts", "samples", "skills"
]
skip_dirs = {"node_modules", ".git", "dist", "data", "build", "__pycache__"}

with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zf:
    for item in include_items:
        full = os.path.join(root, item)
        if not os.path.exists(full):
            continue
        if os.path.isfile(full):
            zf.write(full, os.path.join(prefix, item))
        else:
            for dirpath, dirnames, filenames in os.walk(full):
                dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                for fn in filenames:
                    fp = os.path.join(dirpath, fn)
                    rel = os.path.relpath(fp, root)
                    zf.write(fp, os.path.join(prefix, rel))
print(out_zip)
`;

execFileSync('python3', ['-c', pyScript], { cwd: ROOT, stdio: 'inherit' });

console.log('\n[pack] Release artifacts ready in dist/:');
console.log(`  - ${path.join(DIST, tgzName)}`);
console.log(`  - ${zipPath}`);
