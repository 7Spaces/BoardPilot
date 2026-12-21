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
  const rb = new RingBuffer(cap);
  const t0 = performance.now();
  for (let i = 1; i <= total; i++) {
    rb.push({ seq: i, ts: Date.now(), tsStr: '00:00:00.000', source: 'device', text: `line-${i}\n` });
  }
  const pushMs = performance.now() - t0;

  const readSamples = [];
  let cursor = total - cap;
  let readCount = 0;
  while (cursor < total) {
    const r0 = performance.now();
    const slice = rb.sliceAfterSeq(cursor);
    const batch = slice.slice(0, 100);
    readSamples.push(performance.now() - r0);
    if (batch.length === 0) break;
    for (const item of batch) {
      assert.strictEqual(item.seq, cursor + 1);
      cursor = item.seq;
      readCount += 1;
    }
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
    triggerAction: 'notify',
    cooldown_ms: 0,
  });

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
    hitRate: '100%',
    ...stats(samples),
  };
}

async function benchUtf8Stream() {
  const dec = new StringDecoder('utf8');
  const unit = Buffer.from('中文串口实时日志测试_1234\n', 'utf8');
  const repeat = 5000;
  const chunks = [];
  for (let i = 0; i < repeat; i++) chunks.push(unit);
  const full = Buffer.concat(chunks);

  const t0 = performance.now();
  let out = '';
  for (let i = 0; i < full.length; i += 2) {
    out += dec.write(full.subarray(i, i + 2));
  }
  out += dec.end();
  const elapsedMs = performance.now() - t0;
  assert.strictEqual(out.includes('\uFFFD'), false, 'Detected UTF-8 replacement char');
  return {
    bytes: full.length,
    elapsedMs: Number(elapsedMs.toFixed(2)),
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
  const N = 50;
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
          params: { name: 'boardpilot_snapshot', arguments: { logLines: 20 } },
        }),
      });
      assert.strictEqual(res.ok, true);
      await res.json();
      samples.push(performance.now() - t0);
    }
  } finally {
    bp.stop();
  }
  return { calls: N, ...stats(samples) };
}

async function main() {
  console.log('Running BoardPilot v0.8.0 Benchmarks...\n');
  const report = {
    ringBuffer: await benchRingBufferAndRead(),
    triggers: await benchTriggers(),
    utf8Stream: await benchUtf8Stream(),
    ptyExec: await benchPtyExec(),
    mcpHttpSnapshot: await benchMcpHttp(),
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
