import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { ElfProgram, parseElf, ElfError } from '../elfloader.js';

const here = dirname(fileURLToPath(import.meta.url));
/** A real compiled tool (cargo build --target wasm32-wasip1) used as the fixture. */
const HELLO = [
  join(here, '..', '..', 'tools', 'hello', 'target', 'wasm32-wasip1', 'release', 'hello.wasm'),
  join(here, '..', '..', 'tools', 'hello', 'prebuilt', 'hello.wasm'),
].find((candidate) => existsSync(candidate))!;

test('parseElf recognises a real wasm module and reports it as runnable', () => {
  const bytes = new Uint8Array(readFileSync(HELLO));
  const info = parseElf(bytes);
  assert.equal(info.kind, 'wasm');
  assert.equal(info.runnable, true);
  assert.ok(info.payloadSize > 1000);
  assert.match(info.machineName, /wasm32/);
});

test('parseElf refuses a non-ELF, non-wasm file', () => {
  assert.throws(() => parseElf(new TextEncoder().encode('#!/bin/sh\necho hi\n')), ElfError);
});

test('parseElf describes an x86-64 ELF as not runnable here, with the reason', () => {
  // Minimal ELF64 header: magic, class 2, little endian, machine 0x3E (x86-64).
  const elf = new Uint8Array(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  elf.set([0x3e, 0x00], 18);
  const info = parseElf(elf);
  assert.equal(info.kind, 'elf');
  assert.equal(info.machineName, 'x86-64');
  assert.equal(info.runnable, false);
  assert.match(info.notes.join(' '), /instruction translator/);
});

test('a compiled binary runs natively: real stdout, kernel reads, file writes', async () => {
  const bytes = new Uint8Array(readFileSync(HELLO));
  const program = ElfProgram.parse(bytes);
  const version = 'Linux version 6.12.0-lkl-test (guest)\n';
  const view = new Map<string, Uint8Array>([['/proc/version', new TextEncoder().encode(version)]]);

  const r = await program.run(['hello', 'arg1'], view);

  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /hello from a compiled binary: hello arg1/);
  assert.match(r.stdout, /kernel: Linux version 6\.12\.0-lkl-test/);
  assert.match(r.stdout, /wrote \/tmp\/out\.txt/);
  assert.deepEqual(r.changedPaths, ['/tmp/out.txt']);
  assert.equal(new TextDecoder().decode(view.get('/tmp/out.txt')!), 'written by a compiled tool\n');
});

test('a binary sees what the kernel view holds', async () => {
  const bytes = new Uint8Array(readFileSync(HELLO));
  const program = ElfProgram.parse(bytes);
  const view = new Map<string, Uint8Array>([
    ['/proc/version', new TextEncoder().encode('Linux 6.12-unique\n')],
    ['/etc/os-release', new TextEncoder().encode('NAME="linux.js"\n')],
  ]);
  const r = await program.run(['hello'], view);
  assert.match(r.stdout, /\/etc\/os-release: NAME="linux\.js"/);
  assert.match(r.stdout, /kernel: Linux 6\.12-unique/);
});
