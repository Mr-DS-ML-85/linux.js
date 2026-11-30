#!/usr/bin/env node
/**
 * linux.js — latency bench for the execution layers.
 *
 * Measures, in this order:
 *   1. kernel boot (Linux.create) — LKL → wasm
 *   2. built-in userland commands (JS shell over real kernel syscalls)
 *   3. a compiled binary (ELF/wasm loader, native execution)
 *   4. epkg install + run (download, sha256 verify, filesystem install)
 *
 * Usage: node scripts/bench-elf.mjs [--json]
 * Requires lkl.wasm/lkl.js in dist/ (npm run build:lkl && npm run build).
 *
 * License: MIT.
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const json = process.argv.includes('--json');

const Linux = (await import(join(ROOT, 'dist', 'linux.js'))).default;
const { Epkg, sha256Hex } = await import(join(ROOT, 'dist', 'epkg.js'));
const { ElfProgram } = await import(join(ROOT, 'dist', 'elfloader.js'));

const HELLO = [
  join(ROOT, 'tools', 'hello', 'target', 'wasm32-wasip1', 'release', 'hello.wasm'),
  join(ROOT, 'tools', 'hello', 'prebuilt', 'hello.wasm'),
].find((p) => existsSync(p));

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    p50: +at(0.5).toFixed(2),
    p95: +at(0.95).toFixed(2),
    max: +s[s.length - 1].toFixed(2),
    mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2),
  };
}

async function time(fn, runs = 1) {
  const out = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    last = await fn(i);
    out.push(performance.now() - t0);
  }
  return { samples: out, last };
}

const report = { env: { node: process.version, platform: `${process.platform}/${process.arch}` } };

// ---------------------------------------------------------------- 1. boot ---
{
  const runs = 5;
  const { samples } = await time(async () => {
    const l = await Linux.create({ memory: 128 });
    await l.shutdown();
  }, runs);
  report.boot = stats(samples);
}

// ------------------------------------------------------- 2. userland exec ---
const linux = await Linux.create({ memory: 256 });
await linux.writeFile('/work/data.txt', Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') + '\n');

const commands = [
  ['uname -a', 40],
  ['cat /proc/meminfo | grep MemTotal', 40],
  ['ls /proc', 40],
  ['wc /work/data.txt', 40],
  ['grep line 4 /work/data.txt', 40],
];
report.userland = {};
for (const [cmd, runs] of commands) {
  const { samples } = await time(() => linux.exec(cmd), runs);
  report.userland[cmd] = stats(samples);
}

// ---------------------------------------------------- 3. compiled binary ---
{
  const bytes = new Uint8Array(readFileSync(HELLO));
  const program = ElfProgram.parse(bytes);
  const view = new Map([['/proc/version', new TextEncoder().encode('Linux version 6.12.0-lkl (guest)\n')]]);
  const { samples, last } = await time(() => program.run(['hello'], new Map(view)), 40);
  report.elf = { ...stats(samples), bytes: bytes.length, exitCode: last.exitCode };
}

// --------------------------------------------------------------- 4. epkg ---
{
  const payload = new TextEncoder().encode('x'.repeat(64 * 1024));
  const digest = await sha256Hex(payload);
  const fsHost = {
    readFile: (p) => linux.readFile(p),
    readBinary: (p) => linux.readBinary(p),
    writeFile: (p, c) => linux.writeFile(p, c),
    mkdir: (p) => linux.mkdir(p),
    rm: (p, r) => linux.rm(p, r),
    exists: (p) => linux.exists(p),
  };
  const pm = new Epkg(fsHost, async () => ({
    ok: true, status: 200,
    async arrayBuffer() { return payload.buffer.slice(0); },
    async text() { return ''; },
  }));
  await pm.loadRegistry({
    name: 'bench',
    packages: [{
      name: 'bench', version: '1', runtime: 'wasi',
      source: { kind: 'url', url: 'https://bench.local/payload.wasm' },
      installPath: '/usr/bin/bench.wasm', size: payload.length, sha256: digest,
    }],
  });
  const { samples } = await time(async (i) => {
    if (i > 0) await pm.remove('bench');
    await pm.install('bench');
  }, 10);
  report.epkg = { ...stats(samples), payloadBytes: payload.length };
}

// ------------------------------------------------- 5. worker vs inline boot ---
{
  // While the kernel boots, count how often the calling thread's event loop
  // actually gets a turn. Inline boot starves it; a worker boot does not.
  const lag = async (useWorker) => {
    let ticks = 0;
    let max = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      ticks++;
      const now = performance.now();
      max = Math.max(max, now - last - 10);
      last = now;
    }, 10);
    const t0 = performance.now();
    const { Worker } = await import('node:worker_threads');
    const l = await Linux.create({
      memory: 256,
      worker: useWorker,
      createWorker: useWorker
        ? () => new Worker(new URL('file://' + join(ROOT, 'dist', 'kernel-worker.js')), { type: 'module' })
        : undefined,
    });
    const boot = performance.now() - t0;
    await l.shutdown();
    clearInterval(timer);
    return { boot: +boot.toFixed(0), ticks, mainThreadStallMax: +max.toFixed(0) };
  };
  report.bootInline = await lag(false);
  report.bootWorker = await lag(true);
}

await linux.shutdown();

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const row = (label, s, extra = '') =>
    console.log(
      label.padEnd(40),
      String(s.min).padStart(8), String(s.p50).padStart(8),
      String(s.p95).padStart(8), String(s.max).padStart(8), extra);
  console.log(`\nlinux.js latency bench — ${report.env.platform}, node ${report.env.node}\n`);
  console.log('layer'.padEnd(40), 'min(ms)'.padStart(8), 'p50'.padStart(8), 'p95'.padStart(8), 'max'.padStart(8));
  console.log('-'.repeat(78));
  row('kernel boot + shutdown (LKL wasm)', report.boot, `n=${report.boot.n}`);
  for (const [cmd, s] of Object.entries(report.userland)) {
    row(`exec: ${cmd}`, s, `n=${s.n}`);
  }
  row('compiled wasm binary (ELF loader)', report.elf, `n=${report.elf.n}, ${(report.elf.bytes / 1024).toFixed(0)} KB`);
  row(`epkg install ${(report.epkg.payloadBytes / 1024).toFixed(0)} KB + sha256`, report.epkg, `n=${report.epkg.n}`);
  console.log('\nboot placement (event-loop lag measured on the calling thread):');
  console.log('  inline boot   ' + String(report.bootInline.boot).padStart(6) + ' ms boot, ' +
    String(report.bootInline.ticks).padStart(3) + ' event-loop turns during boot');
  console.log('  worker boot   ' + String(report.bootWorker.boot).padStart(6) + ' ms boot, ' +
    String(report.bootWorker.ticks).padStart(3) + ' event-loop turns during boot');
  console.log('');
}
