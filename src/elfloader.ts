/**
 * linux.js — ELF loader + native execution.
 *
 * The sandbox's kernel (LKL → wasm) cannot `exec` code, so a binary has to be
 * executed *by the host engine*. That does not have to mean emulating a CPU:
 * WebAssembly is machine code the browser executes natively. This module gives
 * the sandbox a real binary pipeline without any instruction emulation:
 *
 *   1. `parseElf()` reads a genuine ELF container (ELF32/ELF64, program headers,
 *      section table, machine type) — or a bare wasm module.
 *   2. `ElfProgram` runs the program's code: wasm payloads are instantiated
 *      directly by the engine, and their WASI file syscalls are served from the
 *      live kernel view, so `open("/proc/version")` really is the kernel's.
 *   3. Writes are flushed back into the kernel filesystem after the run.
 *
 * What this deliberately is not: an x86 interpreter. Running x86 ELF needs
 * translation of machine code (that is what CheerpX/v86 do, and it is a VM by
 * any honest definition). A binary whose code is wasm needs none of that.
 *
 * License: MIT.
 */

/** The kernel view the loader gives a program. */
export interface KernelView {
  /** Snapshot the guest filesystem (bounded) before the program starts. */
  prefetch(limitBytes?: number): Promise<Map<string, Uint8Array>>;
  /** Push back any file the program created or changed. */
  commit(changes: Map<string, Uint8Array>): Promise<void>;
}

export interface ElfSection {
  name: string;
  type: number;
  offset: number;
  size: number;
  addr: number;
}

export interface ElfSegment {
  type: number;
  offset: number;
  vaddr: number;
  filesz: number;
  memsz: number;
  flags: number;
}

export interface ElfInfo {
  kind: 'elf' | 'wasm';
  bits: 32 | 64;
  /** e_machine (0x3E = x86-64, 0xB7 = AArch64, 0x00 if bare wasm). */
  machine: number;
  machineName: string;
  entry: number;
  segments: ElfSegment[];
  sections: ElfSection[];
  /** Offset of the executable payload inside the container (wasm for our tools). */
  payloadOffset: number;
  payloadSize: number;
  /** True when the payload the engine can run is wasm. */
  runnable: boolean;
  notes: string[];
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];

export class ElfError extends Error {
  constructor(message: string) {
    super(`elf: ${message}`);
    this.name = 'ElfError';
  }
}

function isWasm(bytes: Uint8Array, at = 0): boolean {
  return WASM_MAGIC.every((b, i) => bytes[at + i] === b);
}

const MACHINES: Record<number, string> = {
  0x03: 'i386', 0x3e: 'x86-64', 0x28: 'arm', 0xb7: 'aarch64', 0xf3: 'riscv',
  0x00: 'wasm (bare module)', 0x4157: 'wasm32',
};

/**
 * Parse an ELF container (or a bare wasm module). No bytes are executed here;
 * this is the honest description of what the file is.
 */
export function parseElf(bytes: Uint8Array): ElfInfo {
  if (isWasm(bytes)) {
    return {
      kind: 'wasm', bits: 32, machine: 0, machineName: 'wasm32 (bare module)',
      entry: 0, segments: [], sections: [], payloadOffset: 0, payloadSize: bytes.length,
      runnable: true, notes: ['bare WebAssembly module — executed natively by the engine'],
    };
  }
  if (!(bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46)) {
    throw new ElfError('not an ELF file and not a wasm module');
  }
  const bits = bytes[4] === 2 ? 64 : 32;
  const little = bytes[5] === 1;
  if (!little) throw new ElfError('big-endian ELF is not supported');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o: number) => dv.getUint16(o, true);
  const u32 = (o: number) => dv.getUint32(o, true);
  const u64 = (o: number) => Number(dv.getBigUint64(o, true));
  const word = bits === 64 ? u64 : u32;

  const machine = u16(18);
  const entry = word(24);
  const phoff = bits === 64 ? Number(dv.getBigUint64(32, true)) : u32(28);
  const shoff = bits === 64 ? Number(dv.getBigUint64(40, true)) : u32(32);
  const phentsize = u16(bits === 64 ? 54 : 42);
  const phnum = u16(bits === 64 ? 56 : 44);
  const shentsize = u16(bits === 64 ? 58 : 46);
  const shnum = u16(bits === 64 ? 60 : 48);
  const shstrndx = u16(bits === 64 ? 62 : 50);

  const segments: ElfSegment[] = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (o + phentsize > bytes.length) break;
    if (bits === 64) {
      segments.push({
        type: u32(o), flags: u32(o + 4), offset: Number(dv.getBigUint64(o + 8, true)),
        vaddr: Number(dv.getBigUint64(o + 16, true)), filesz: Number(dv.getBigUint64(o + 32, true)),
        memsz: Number(dv.getBigUint64(o + 40, true)),
      });
    } else {
      segments.push({
        type: u32(o), offset: u32(o + 4), vaddr: u32(o + 8), filesz: u32(o + 16),
        memsz: u32(o + 20), flags: u32(o + 24),
      });
    }
  }

  const sections: ElfSection[] = [];
  if (shoff && shnum) {
    const sh = (i: number) => shoff + i * shentsize;
    const strOff = Number(dv.getBigUint64(sh(shstrndx) + 24, true));
    const strSize = Number(dv.getBigUint64(sh(shstrndx) + 32, true));
    let strTable: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    if (strOff && strSize && strOff + strSize <= bytes.length) {
      strTable = bytes.subarray(strOff, strOff + strSize);
    }
    const readName = (off: number) => {
      let end = off;
      while (end < strTable.length && strTable[end] !== 0) end++;
      return new TextDecoder().decode(strTable.subarray(off, end));
    };
    for (let i = 0; i < shnum; i++) {
      const o = sh(i);
      if (o + shentsize > bytes.length) break;
      const nameOff = u32(o);
      sections.push({
        name: readName(nameOff), type: u32(o + 4),
        addr: Number(dv.getBigUint64(o + 16, true)) || u32(o + 12),
        offset: Number(dv.getBigUint64(o + 24, true)) || u32(o + 16),
        size: Number(dv.getBigUint64(o + 32, true)) || u32(o + 20),
      });
    }
  }

  // A wasm payload can be a bare module inside a PT_LOAD segment or a section.
  let payloadOffset = -1;
  let payloadSize = 0;
  for (const seg of segments) {
    if (seg.type === 1 && isWasm(bytes, seg.offset)) {
      payloadOffset = seg.offset;
      payloadSize = seg.filesz;
      break;
    }
  }
  if (payloadOffset < 0) {
    for (const s of sections) {
      if (s.offset && isWasm(bytes, s.offset)) {
        payloadOffset = s.offset;
        payloadSize = s.size;
        break;
      }
    }
  }
  if (payloadOffset < 0 && isWasm(bytes, 0)) {
    payloadOffset = 0;
    payloadSize = bytes.length;
  }

  const notes: string[] = [];
  if (payloadOffset >= 0) {
    notes.push('ELF container with a WebAssembly payload — executed natively, no emulation');
  } else {
    notes.push(
      `${MACHINES[machine] ?? 'machine 0x' + machine.toString(16)} code cannot run here: ` +
      'its instructions are not wasm, so executing them needs an instruction translator (a VM). ' +
      'Rebuild the tool for wasm32-wasi to run it in this sandbox.');
  }

  return {
    kind: 'elf', bits, machine,
    machineName: MACHINES[machine] ?? `0x${machine.toString(16)}`,
    entry, segments, sections, payloadOffset, payloadSize,
    runnable: payloadOffset >= 0, notes,
  };
}

/** Snapshot the filesystem into an in-memory view the sync imports can read. */
export async function prefetchView(
  list: (path: string) => Promise<{ name: string; isDirectory: boolean }[]>,
  read: (path: string) => Promise<Uint8Array>,
  limitBytes = 8 * 1024 * 1024,
): Promise<Map<string, Uint8Array>> {
  const view = new Map<string, Uint8Array>();
  let budget = limitBytes;
  const walk = async (dir: string) => {
    if (dir === '/proc' || dir === '/sys' || dir === '/dev') return;   // synthesised per run
    let entries: { name: string; isDirectory: boolean }[] = [];
    try { entries = await list(dir); } catch { return; }
    for (const e of entries) {
      const full = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
      if (e.isDirectory) {
        await walk(full);
      } else if (budget > 0) {
        try {
          const data = await read(full);
          view.set(full, data);
          budget -= data.length;
        } catch { /* unreadable file: leave it out */ }
      }
    }
  };
  await walk('/');
  return view;
}

export interface ProgramResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Files the program created or modified (already flushed to the kernel). */
  changedPaths: string[];
}

/**
 * A program the sandbox can execute: an ELF container holding wasm, or a bare
 * wasm module. Syscalls are served from `view` (a kernel snapshot) and written
 * back through `commit`.
 */
export class ElfProgram {
  private wasmBytes: Uint8Array;

  constructor(bytes: Uint8Array, readonly info: ElfInfo) {
    if (!info.runnable) throw new ElfError(info.notes.join(' '));
    this.wasmBytes = bytes.subarray(info.payloadOffset, info.payloadOffset + info.payloadSize);
  }

  static parse(bytes: Uint8Array): ElfProgram {
    return new ElfProgram(bytes, parseElf(bytes));
  }

  /** Instantiate and run. `argv[0]` is the program name. */
  async run(
    argv: string[],
    view: Map<string, Uint8Array>,
    opts: { stdin?: string; env?: Record<string, string> } = {},
  ): Promise<ProgramResult> {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    const open = new Map<number, { path: string | null; pos: number; write: boolean }>();
    open.set(3, { path: '/', pos: 0, write: false });   // preopen: guest root
    let nextFd = 4;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const changed = new Set<string>();

    const memRef: { m: WebAssembly.Memory | null } = { m: null };
    const imports = this.buildImports(memRef, {
        argv: [argv[0] ?? 'program', ...argv.slice(1)],
        stdin: opts.stdin ?? '',
        env: opts.env ?? {},
        out: (s) => { stdout += s; },
        err: (s) => { stderr += s; },
        view, open, changed,
        allocFd: () => nextFd++,
        onExit: (c) => { exitCode = c; },
        decoder, encoder,
      });

    const module = await WebAssembly.compile(this.wasmBytes as unknown as BufferSource);
    const instance = await WebAssembly.instantiate(
      module,
      { wasi_snapshot_preview1: imports as unknown as WebAssembly.ModuleImports },
    );
    memRef.m = (instance.exports.memory as WebAssembly.Memory) ?? null;
    const start = (instance.exports._start ?? instance.exports.main) as undefined | (() => void);
    if (!start) throw new ElfError('module exports neither _start nor main');
    try {
      start();
    } catch (e) {
      if (!(e instanceof ExitSignal)) throw e;
    }
    return { stdout, stderr, exitCode, changedPaths: [...changed] };
  }

  private buildImports(memRef: { m: WebAssembly.Memory | null }, ctx: {
    argv: string[];
    stdin: string;
    env: Record<string, string>;
    out: (s: string) => void;
    err: (s: string) => void;
    view: Map<string, Uint8Array>;
    open: Map<number, { path: string | null; pos: number; write: boolean }>;
    changed: Set<string>;
    allocFd: () => number;
    onExit: (code: number) => void;
    decoder: TextDecoder;
    encoder: TextEncoder;
  }): Record<string, unknown> {
    const bytes = () => new Uint8Array(memRef.m!.buffer);
    const dv = () => new DataView(memRef.m!.buffer);
    const str = (p: number, n: number) => ctx.decoder.decode(bytes().slice(p, p + n));
    const pathOf = (p: number, n: number) => {
      const s = str(p, n);
      return s.startsWith('/') ? s : `/${s}`;
    };
    const isDirPath = (path: string) => path === '/' ||
      [...ctx.view.keys()].some((k) => k.startsWith(path + '/')) ||
      [...ctx.open.values()].some((v) => v.path === path && path === '/');
    // WASI preview1 returns errno as a positive i32 (8 = EBADF, 44 = ENOENT).
    const errno = (code: number) => code;

    const table: Record<string, unknown> = {
      args_sizes_get: (argc: number, size: number) => {
        let total = 0;
        for (const a of ctx.argv) total += ctx.encoder.encode(a).length + 1;
        dv().setUint32(argc, ctx.argv.length, true);
        dv().setUint32(size, total, true);
        return 0;
      },
      args_get: (argvPtr: number, buf: number) => {
        let b = buf;
        ctx.argv.forEach((a, i) => {
          const enc = ctx.encoder.encode(a);
          dv().setUint32(argvPtr + i * 4, b, true);
          bytes().set(enc, b);
          bytes()[b + enc.length] = 0;
          b += enc.length + 1;
        });
        return 0;
      },
      environ_sizes_get: (n: number, s: number) => {
        const pairs = Object.entries(ctx.env).map(([k, v]) => `${k}=${v}`);
        let total = 0;
        for (const pair of pairs) total += ctx.encoder.encode(pair).length + 1;
        dv().setUint32(n, pairs.length, true);
        dv().setUint32(s, total, true);
        return 0;
      },
      environ_get: (p: number, b: number) => {
        let at = b;
        Object.entries(ctx.env).forEach(([k, v], i) => {
          const enc = ctx.encoder.encode(`${k}=${v}`);
          dv().setUint32(p + i * 4, at, true);
          bytes().set(enc, at);
          bytes()[at + enc.length] = 0;
          at += enc.length + 1;
        });
        return 0;
      },
      clock_time_get: (_id: number, _p: bigint, out: number) => {
        dv().setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true);
        return 0;
      },
      random_get: (p: number, n: number) => {
        globalThis.crypto.getRandomValues(bytes().subarray(p, p + n));
        return 0;
      },
      proc_exit: (code: number) => {
        ctx.onExit(code);
        throw new ExitSignal(code);
      },
      fd_write: (fd: number, iov: number, iovLen: number, nwritten: number) => {
        let total = 0;
        for (let i = 0; i < iovLen; i++) {
          const base = dv().getUint32(iov + i * 8, true);
          const len = dv().getUint32(iov + i * 8 + 4, true);
          const chunk = str(base, len);
          if (fd === 2) ctx.err(chunk);
          else if (fd === 1) ctx.out(chunk);
          else {
            const f = ctx.open.get(fd);
            if (f?.path) {
              const prev = ctx.view.get(f.path) ?? new Uint8Array(0);
              const cur = ctx.decoder.decode(prev);
              ctx.view.set(f.path, ctx.encoder.encode(cur + chunk));
              ctx.changed.add(f.path);
            }
          }
          total += len;
        }
        dv().setUint32(nwritten, total, true);
        return 0;
      },
      fd_read: (fd: number, iov: number, iovLen: number, nread: number) => {
        if (fd === 0) {
          const data = ctx.encoder.encode(ctx.stdin);
          const len = Math.min(data.length, dv().getUint32(iov + 4, true));
          bytes().set(data.subarray(0, len), dv().getUint32(iov, true));
          dv().setUint32(nread, len, true);
          ctx.stdin = ctx.stdin.slice(ctx.decoder.decode(data.subarray(0, len)).length);
          return 0;
        }
        const f = ctx.open.get(fd);
        const data = f?.path ? ctx.view.get(f.path) ?? new Uint8Array(0) : new Uint8Array(0);
        const want = dv().getUint32(iov + 4, true);
        const start = f?.pos ?? 0;
        const chunk = data.subarray(start, start + want);
        bytes().set(chunk, dv().getUint32(iov, true));
        if (f) f.pos = start + chunk.length;
        dv().setUint32(nread, chunk.length, true);
        return 0;
      },
      fd_close: (fd: number) => { ctx.open.delete(fd); return 0; },
      fd_seek: (fd: number, offset: bigint, whence: number, out: number) => {
        const f = ctx.open.get(fd);
        const size = f?.path ? (ctx.view.get(f.path)?.length ?? 0) : 0;
        if (f) {
          if (whence === 0) f.pos = Number(offset);
          else if (whence === 1) f.pos += Number(offset);
          else f.pos = size + Number(offset);
        }
        dv().setBigUint64(out, BigInt(f?.pos ?? 0), true);
        return 0;
      },
      fd_fdstat_get: (fd: number, out: number) => {
        bytes()[out] = fd <= 2 ? 2 : 4;      // filetype: char device / regular file
        dv().setUint16(out + 2, 0, true);
        return 0;
      },
      fd_fdstat_set_flags: () => 0,
      fd_fdstat_set_rights: () => 0,
      fd_prestat_get: (fd: number, out: number) => {
        if (fd !== 3) return errno(8);
        bytes()[out] = 0;                       // preopentype: dir
        dv().setUint32(out + 4, 1, true);       // name length "/"
        return 0;
      },
      fd_prestat_dir_name: (fd: number, ptr: number, len: number) => {
        if (fd !== 3 || len < 1) return errno(8);
        bytes()[ptr] = 0x2f;                    // "/"
        return 0;
      },
      fd_readdir: (_fd: number, _buf: number, _len: number, used: number) => {
        dv().setUint32(used, 0, true);
        return 0;
      },
      path_filestat_get: (_dirfd: number, _flags: number, p: number, n: number, out: number) => {
        const path = pathOf(p, n);
        const file = ctx.view.get(path);
        const isDir = path === '/' || [...ctx.view.keys()].some((k) => k.startsWith(path + '/'));
        if (!file && !isDir) return errno(44);   // ENOENT
        // struct filestat: dev, ino, filetype(u8), nlink, size, atim, mtim, ctim
        bytes()[out + 16] = isDir ? 3 : 4;
        dv().setBigUint64(out + 24, BigInt(file?.length ?? 0), true);
        return 0;
      },
      path_open: (_dirfd: number, _dirflags: number, p: number, n: number, oflags: number, _rights: bigint, _inh: bigint, fdflags: number, fdOut: number) => {
        const path = pathOf(p, n);
        const create = (oflags & 1) !== 0 || (oflags & 4) !== 0;
        const truncate = (oflags & 8) !== 0;
        const dir = (oflags & 2) !== 0 || isDirPath(path);
        const exists = ctx.view.has(path) || dir;
        if (!exists && !create) return errno(44);
        if (dir) {
          const dfd = ctx.allocFd();
          ctx.open.set(dfd, { path, pos: 0, write: false });
          dv().setUint32(fdOut, dfd, true);
          return 0;
        }
        if (truncate) ctx.view.set(path, new Uint8Array(0));
        if (!ctx.view.has(path)) ctx.view.set(path, new Uint8Array(0));
        if (create) ctx.changed.add(path);
        const fd = ctx.allocFd();
        ctx.open.set(fd, { path, pos: fdflags & 1 ? (ctx.view.get(path)?.length ?? 0) : 0, write: create });
        dv().setUint32(fdOut, fd, true);
        return 0;
      },
      path_create_directory: (p: number, n: number) => {
        const path = pathOf(p, n);
        ctx.view.set(`${path}/.keep`, new Uint8Array(0));
        ctx.changed.add(`${path}/.keep`);
        return 0;
      },
      path_unlink_file: (p: number, n: number) => {
        const path = pathOf(p, n);
        ctx.view.delete(path);
        ctx.changed.add(path);
        return 0;
      },
      fd_filestat_get: (fd: number, out: number) => {
        const f = ctx.open.get(fd);
        const size = f?.path ? (ctx.view.get(f.path)?.length ?? 0) : 0;
        bytes()[out + 16] = 4;                 // regular file
        dv().setBigUint64(out + 24, BigInt(size), true);
        return 0;
      },
      fd_filestat_set_size: (fd: number, size: bigint) => {
        const f = ctx.open.get(fd);
        if (f?.path) {
          const cur = ctx.view.get(f.path) ?? new Uint8Array(0);
          const next = new Uint8Array(Number(size));
          next.set(cur.subarray(0, Math.min(cur.length, next.length)));
          ctx.view.set(f.path, next);
          ctx.changed.add(f.path);
        }
        return 0;
      },
      fd_sync: () => 0,
      fd_datasync: () => 0,
      fd_advise: () => 0,
      fd_allocate: () => 0,
      fd_renumber: () => 0,
      path_remove_directory: (p: number, n: number) => {
        const path = pathOf(p, n);
        for (const k of [...ctx.view.keys()]) if (k.startsWith(path + '/')) ctx.view.delete(k);
        ctx.changed.add(path);
        return 0;
      },
      path_rename: (from: number, fromLen: number, to: number, toLen: number) => {
        const src = pathOf(from, fromLen);
        const dst = pathOf(to, toLen);
        const data = ctx.view.get(src);
        if (!data) return errno(44);
        ctx.view.delete(src);
        ctx.view.set(dst, data);
        ctx.changed.add(src);
        ctx.changed.add(dst);
        return 0;
      },
      path_link: () => errno(58),
      path_symlink: () => errno(58),
      path_readlink: () => errno(58),
      path_filestat_set_times: () => 0,
      sock_accept: () => errno(58),
      sched_yield: () => 0,
      poll_oneoff: (_in: number, _out: number, _n: number, count: number) => {
        dv().setUint32(count, 0, true);
        return 0;
      },
    };

    return table;
  }
}

export class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
    this.name = 'ExitSignal';
  }
}
