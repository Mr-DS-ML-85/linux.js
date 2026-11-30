import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Shell, type FsHost, type ProgramRunner, type GuestProcess } from '../userland.js';
import type { ExecResult } from '../types.js';

/** An in-memory FsHost: enough for PATH lookups and file reads. */
function fakeHost(files: Record<string, string | Uint8Array>): FsHost {
  const has = (p: string) => Object.prototype.hasOwnProperty.call(files, p);
  const ok = (): ExecResult => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: 0 });
  return {
    readFile: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error('ENOENT');
      return typeof v === 'string' ? v : new TextDecoder().decode(v);
    },
    readBinary: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error('ENOENT');
      return typeof v === 'string' ? new TextEncoder().encode(v) : v;
    },
    writeFile: async (p, c) => { files[p] = c; return ok(); },
    stat: async (p) => (has(p)
      ? { mode: 0o755, size: 0, isDirectory: false }
      : (Object.keys(files).some((k) => k.startsWith(p + '/')) ? { mode: 0o755, size: 0, isDirectory: true } : null)),
    readdir: async () => [],
    mkdir: async () => ok(),
    rm: async () => ok(),
    cp: async () => ok(),
    exists: async (p) => has(p),
    getKernelVersion: () => 'Linux version 6.12.0-lkl-test',
  };
}

/** A ProgramRunner that records what it was asked to run. */
function fakePrograms(): ProgramRunner & { calls: { path: string; argv: string[] }[] } {
  const procs: GuestProcess[] = [];
  const calls: { path: string; argv: string[] }[] = [];
  return {
    calls,
    async resolve(name, pathEnv) {
      for (const dir of pathEnv.split(':')) if (dir) {
        const cand = `${dir}/${name}`;
        if (['/usr/bin/hello', '/bin/hello'].includes(cand)) return cand;
      }
      return null;
    },
    async run(path, argv, _stdin) {
      calls.push({ path, argv });
      procs.push({ pid: 100 + calls.length, name: 'hello', cmd: argv.join(' '), startedAt: Date.now(), state: 'exited', exitCode: 0, ms: 1 });
      return { stdout: `hello from ${path}: ${argv.join(' ')}\n`, stderr: '', exitCode: 0, wrote: false };
    },
    processes: () => procs,
  };
}

test('a non-builtin name is resolved on PATH and executed as a program', async () => {
  const host = fakeHost({ '/usr/bin/hello': new Uint8Array([0, 97, 115, 109]) });
  const shell = new Shell(host);
  const programs = fakePrograms();
  shell.programs = programs;

  const r = await shell.run('hello world');

  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /hello from \/usr\/bin\/hello: hello world/);
  assert.deepEqual(programs.calls[0].argv, ['hello', 'world']);
});

test('an unknown name exits 127 instead of pretending', async () => {
  const shell = new Shell(fakeHost({}));
  shell.programs = fakePrograms();

  const r = await shell.run('nosuchtool');

  assert.equal(r.exitCode, 127);
  assert.match(r.stderr, /command not found \(not built-in, not on PATH\)/);
});

test('a program runs inside pipelines and sees stdin', async () => {
  const host = fakeHost({ '/usr/bin/hello': new Uint8Array([0, 97, 115, 109]) });
  const shell = new Shell(host);
  const programs = fakePrograms();
  shell.programs = programs;

  const r = await shell.run('hello a | wc');
  assert.equal(r.exitCode, 0);
  assert.ok(r.stdout.includes('1'));
  assert.equal(programs.calls.length, 1);
});

test('which reports built-ins and programs separately from missing names', async () => {
  const shell = new Shell(fakeHost({ '/usr/bin/hello': new Uint8Array([0, 97, 115, 109]) }));
  shell.programs = fakePrograms();

  assert.match((await shell.run('which ls')).stdout, /built-in/);
  assert.match((await shell.run('which hello')).stdout, /\/usr\/bin\/hello/);
  assert.equal((await shell.run('which nope')).exitCode, 1);
});

test('ps lists started programs, and -e also shows the exited ones', async () => {
  const shell = new Shell(fakeHost({ '/usr/bin/hello': new Uint8Array([0, 97, 115, 109]) }));
  shell.programs = fakePrograms();

  await shell.run('hello');
  const plain = (await shell.run('ps')).stdout;
  const all = (await shell.run('ps -e')).stdout;

  assert.ok(!plain.includes('[hello]'), 'exited processes are hidden without -e');
  assert.match(all, /\[hello\] hello/);
});
