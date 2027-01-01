#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { SessionManager, RingBuffer } = require('../server/sessions');
const { createBoardPilotServer } = require('../server/index');

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] || 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const max = sorted[sorted.length - 1] || 0;
  return {
    avgMs: Number((sum / (sorted.length || 1)).toFixed(3)),
    p50Ms: Number(p50.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    maxMs: Number(max.toFixed(3)),
  };
}

function makeDummySession(id, capacity = 10000) {
  return {
    id,
    name: id,
    type: 'virtual-serial',
    status: 'connected',
    config: {},
    buffer: new RingBuffer(capacity),
    seq: 0,
    txBytes: 0,
    rxBytes: 0,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    lastError: null,
    pausedForFlash: false,
  };
}

async function benchRingBufferAndRead() {
  const total = 100000;
  const cap = 20000;
  const sm = new SessionManager(new EventEmitter(), null, {
    get: () => ({ maxBufferLines: cap, autoSaveLogs: false }),
  });
  const s = makeDummySession('bench-rb', cap);
  sm.sessions.set(s.id, s);

  const t0 = performance.now();
  for (let i = 1; i <= total; i++) {
    sm._pushEntry(s, 'device', `line-${i}\n`);
  }
  const pushMs = performance.now() - t0;

  const readSamples = [];
  let readCount = 0;
  let prevSeq = total - cap;
  while (true) {
    const r0 = performance.now();
    const page = sm.read(s.id, { cursor_id: 'bench', after_seq: prevSeq === total - cap ? prevSeq : undefined, limit: 100, format: 'entries' });
    readSamples.push(performance.now() - r0);
    for (const e of page.entries) {
      assert.strictEqual(e.seq, prevSeq + 1);
      prevSeq = e.seq;
      readCount += 1;
    }
    if (!page.has_more) break;
  }
  assert.strictEqual(readCount, cap);
  return {
    totalPushed: total,
    ringCapacity: cap,
    pushTotalMs: Number(pushMs.toFixed(2)),
    pushRatePerSec: Math.round((total / pushMs) * 1000),
    incrementalRead: stats(readSamples),
  };
}

async function benchTriggers() {
  const sm = new SessionManager(new EventEmitter(), null, null);
  const s = makeDummySession('bench-trig', 2000);
  sm.sessions.set(s.id, s);
  const trig = sm.addTrigger({
    name: 'bench-err',
    sessionId: s.id,
    pattern: 'ERR',
    action: 'notify',
    cooldown_ms: 0,
  });
  assert.strictEqual(trig.action, 'notify');

  const N = 10000;
  const samples = [];
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    sm._pushEntry(s, 'device', `ERR #${i}\n`);
    samples.push(performance.now() - t0);
  }
  assert.strictEqual(trig.hitCount, N);
  return {
    events: N,
    hits: trig.hitCount,
    action: trig.action,
    hitRate: '100%',
    ...stats(samples),
  };
}

async function benchUtf8Stream() {
  const dec = new StringDecoder('utf8');
  const unitStr = '中文串口实时日志测试_1234\n';
  const unit = Buffer.from(unitStr, 'utf8');
  const repeat = 5000;
  const expected = unitStr.repeat(repeat);
  const full = Buffer.concat(Array(repeat).fill(unit));

  const t0 = performance.now();
  let out = '';
  for (let i = 0; i < full.length; i += 2) {
    out += dec.write(full.subarray(i, i + 2));
  }
  out += dec.end();
  const elapsedMs = performance.now() - t0;
  assert.strictEqual(out.includes('\uFFFD'), false, 'Detected UTF-8 replacement char');
  assert.strictEqual(out, expected, 'Decoded UTF-8 stream must match original input exactly');
  return {
    bytes: full.length,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    exactMatch: true,
    corruptedChars: 0,
  };
}

async function benchPtyExec() {
  const sm = new SessionManager(new EventEmitter(), null, null);
  const ptyProc = spawn('python3', ['-c', 'import pty; pty.spawn(["/bin/sh", "-i"])'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TERM: 'dumb' },
  });
  const sh = {
    id: 'bench-sh',
    name: 'bench-sh',
    type: 'serial',
    status: 'connected',
    config: {},
    handle: ptyProc,
    buffer: new RingBuffer(2000),
    seq: 0,
    txBytes: 0,
    rxBytes: 0,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    lastError: null,
    pausedForFlash: false,
    detectedShell: 'linux',
  };
  sm.sessions.set(sh.id, sh);
  ptyProc.stdout.on('data', (d) => sm._pushEntry(sh, 'device', d.toString('utf8')));
  await new Promise((r) => setTimeout(r, 200));
  ptyProc.stdin.write('PS1="bp-bench# "\n');
  await new Promise((r) => setTimeout(r, 200));

  const samples = [];
  const N = 100;
  try {
    for (let i = 0; i < N; i++) {
      const cmd = i % 2 === 0 ? 'true' : 'false';
      const r = await sm.exec(sh.id, {
        command: cmd,
        shell_type: 'linux',
        promptPattern: 'bp-bench#\\s*$',
        lineEnding: '\n',
        timeout_ms: 2000,
      });
      assert.strictEqual(r.completed, true);
      assert.strictEqual(r.exit_code, i % 2 === 0 ? 0 : 1);
      samples.push(r.elapsed_ms);
    }
  } finally {
    ptyProc.kill('SIGKILL');
  }
  return { commands: N, ...stats(samples) };
}

async function benchMcpHttp() {
  const port = 3499;
  const bp = createBoardPilotServer({ port, host: '127.0.0.1', quiet: true, noDemoSession: false });
  await bp.start();
  const samples = [];
  let totalRespBytes = 0;
  const N = 200;
  try {
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: { name: 'boardpilot_snapshot', arguments: { level: 'normal', logLines: 20 } },
        }),
      });
      assert.strictEqual(res.ok, true);
      const raw = await res.text();
      totalRespBytes += Buffer.byteLength(raw, 'utf8');
      const body = JSON.parse(raw);
      assert.ok(!body.error, `Unexpected JSON-RPC error: ${JSON.stringify(body.error)}`);
      assert.ok(body.result);
      assert.strictEqual(body.result.isError, false);
      assert.strictEqual(body.result.structuredContent.ok, true);
      samples.push(performance.now() - t0);
    }
  } finally {
    bp.stop();
  }
  return {
    calls: N,
    avgResponseBytes: Math.round(totalRespBytes / N),
    ...stats(samples),
  };
}

async function main() {
  const ver = require('../package.json').version;
  console.log(`Running BoardPilot v${ver} Benchmarks...\n`);
  const ringBuffer = await benchRingBufferAndRead();
  const triggers = await benchTriggers();
  const utf8Stream = await benchUtf8Stream();
  const ptyExec = await benchPtyExec();
  const mcpHttpSnapshot = await benchMcpHttp();
  const mem = process.memoryUsage();
  const report = {
    ringBuffer,
    triggers,
    utf8Stream,
    ptyExec,
    mcpHttpSnapshot,
    memory: {
      rssMB: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
