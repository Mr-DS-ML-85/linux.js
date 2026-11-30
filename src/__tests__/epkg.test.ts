import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Epkg, EpkgError, sha256Hex, sourceUrl, epkgDemoRegistry } from '../epkg.js';
import type { EpkgHost } from '../epkg.js';

/** In-memory stand-in for the kernel filesystem. */
class FakeFs implements EpkgHost {
  files = new Map<string, Uint8Array | string>();
  dirs = new Set<string>(['/', '/var', '/usr']);

  async writeFile(path: string, content: string | Uint8Array) {
    this.files.set(path, content);
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: 0 };
  }
  async readFile(path: string) {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`ENOENT ${path}`);
    return typeof f === 'string' ? f : new TextDecoder().decode(f);
  }
  async readBinary(path: string) {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`ENOENT ${path}`);
    return typeof f === 'string' ? new TextEncoder().encode(f) : f;
  }
  async mkdir(path: string) {
    this.dirs.add(path);
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: 0 };
  }
  async rm(path: string) {
    this.files.delete(path);
    for (const k of [...this.files.keys()]) if (k.startsWith(path + '/')) this.files.delete(k);
    this.dirs.delete(path);
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: 0 };
  }
  async exists(path: string) {
    return this.dirs.has(path) || this.files.has(path);
  }
}

function fakeFetch(body: Uint8Array, status = 200) {
  const calls: string[] = [];
  const impl = async (url: string) => {
    calls.push(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      async arrayBuffer() { return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer; },
      async text() { return new TextDecoder().decode(body); },
    };
  };
  return { impl, calls };
}

const payload = new TextEncoder().encode('hello package\n');

test('sha256Hex matches the known digest of a fixed string', async () => {
  const digest = await sha256Hex(new TextEncoder().encode('abc'));
  assert.equal(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('sourceUrl builds GitHub release URLs and passes plain URLs through', () => {
  assert.equal(
    sourceUrl({ kind: 'github-release', repo: 'me/proj', tag: 'v1.2.3', asset: 'tool.wasm' }),
    'https://github.com/me/proj/releases/download/v1.2.3/tool.wasm',
  );
  assert.equal(sourceUrl({ kind: 'url', url: 'https://x/y' }), 'https://x/y');
});

test('install verifies size and sha256, writes the payload and the manifest', async () => {
  const fsys = new FakeFs();
  const { impl, calls } = fakeFetch(payload);
  const pm = new Epkg(fsys, impl);
  await pm.loadRegistry({
    name: 't',
    packages: [{
      name: 'hello', version: '1.0.0', runtime: 'data',
      source: { kind: 'url', url: 'https://example.test/hello.txt' },
      installPath: '/usr/share/hello.txt',
      size: payload.length,
      sha256: await sha256Hex(payload),
    }],
  });

  const log: string[] = [];
  const rec = await pm.install('hello', (l) => log.push(l));
  assert.equal(rec.name, 'hello');
  assert.equal(await fsys.readFile('/usr/share/hello.txt'), 'hello package\n');
  assert.ok(fsys.files.has('/var/lib/pkg/installed.json'));
  assert.ok(calls[0].endsWith('/hello.txt'));
  assert.ok(log.some((l) => l.includes('sha256 verified')));

  const reloaded = new Epkg(fsys, impl);
  await reloaded.refresh();
  assert.equal(reloaded.isInstalled('hello'), true);
});

test('install rejects a bad digest and a bad size', async () => {
  const fsys = new FakeFs();
  const { impl } = fakeFetch(payload);
  const pm = new Epkg(fsys, impl);

  await pm.loadRegistry({
    name: 't',
    packages: [
      { name: 'bad-sum', version: '1', runtime: 'data', source: { kind: 'url', url: 'u' }, installPath: '/a.bin', sha256: '0'.repeat(64) },
      { name: 'bad-size', version: '1', runtime: 'data', source: { kind: 'url', url: 'u' }, installPath: '/b.bin', size: 999999 },
    ],
  });

  await assert.rejects(() => pm.install('bad-sum'), (e: unknown) => e instanceof EpkgError && e.code === 'sha256');
  await assert.rejects(() => pm.install('bad-size'), (e: unknown) => e instanceof EpkgError && e.code === 'size');
  assert.equal(pm.list().length, 0);
});

test('install of an unknown package fails cleanly, and running a data package explains itself', async () => {
  const fsys = new FakeFs();
  const { impl } = fakeFetch(payload);
  const pm = new Epkg(fsys, impl);
  await pm.loadRegistry({ name: 't', packages: [] });

  await assert.rejects(() => pm.install('nope'), (e: unknown) => e instanceof EpkgError && e.code === 'not-found');

  await pm.loadRegistry({
    name: 't',
    packages: [{ name: 'doc', version: '1', runtime: 'data', source: { kind: 'url', url: 'u' }, installPath: '/doc.txt' }],
  });
  await pm.install('doc');
  const r = await pm.run('doc');
  assert.equal(r.exitCode, 126);
  assert.match(r.stderr, /data-only package/);
});

test('a wasi package is handed to the configured runner with its bytes', async () => {
  const fsys = new FakeFs();
  const { impl } = fakeFetch(payload);
  const pm = new Epkg(fsys, impl);
  await pm.loadRegistry({
    name: 't',
    packages: [{ name: 'tool', version: '1', runtime: 'wasi', source: { kind: 'url', url: 'u' }, installPath: '/usr/bin/tool.wasm' }],
  });
  await pm.install('tool');

  let seen: { argv: string[]; bytes: number } | null = null;
  pm.configureRunner(async (_pkg, argv, module) => {
    seen = { argv, bytes: module.length };
    return { stdout: 'ran\n', stderr: '', exitCode: 0 };
  });

  const r = await pm.run('tool', ['--flag']);
  assert.equal(r.stdout, 'ran\n');
  assert.deepEqual(seen!.argv, ['--flag']);
  assert.equal(seen!.bytes, payload.length);
});

test('remove deletes the payload and the manifest entry', async () => {
  const fsys = new FakeFs();
  const { impl } = fakeFetch(payload);
  const pm = new Epkg(fsys, impl);
  await pm.loadRegistry({
    name: 't',
    packages: [{ name: 'x', version: '1', runtime: 'data', source: { kind: 'url', url: 'u' }, installPath: '/x.bin' }],
  });
  await pm.install('x');
  await pm.remove('x');
  assert.equal(await fsys.exists('/x.bin'), false);
  assert.equal(pm.list().length, 0);
});

test('demo registry is shaped like a real registry', () => {
  const reg = epkgDemoRegistry('me/repo');
  assert.ok(reg.packages.length >= 1);
  for (const p of reg.packages) {
    assert.equal(typeof p.name, 'string');
    assert.ok(p.installPath.startsWith('/'));
    assert.ok(['data', 'wasi'].includes(p.runtime));
  }
});
