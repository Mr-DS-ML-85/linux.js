# 🐧 linux.js

**Run the real Linux kernel anywhere WebAssembly runs.** Your users' CPUs run the sandbox. Your server bill stays at $0.

```bash
npm install linux.js
```

```javascript
import Linux from 'linux.js';

const linux = await Linux.create({ memory: 256 });   // boots in ~0.6 s

console.log(linux.getKernelVersion());               // Linux version 6.12.0 ...
await linux.writeFile('/work/notes.txt', 'hello');    // openat + write
console.log(await linux.readFile('/proc/meminfo'));   // real procfs

await linux.shutdown();
```

linux.js compiles the **real Linux kernel** — via [LKL](https://github.com/lkl/linux), the Linux Kernel Library — to WebAssembly. Real VFS, real scheduler, real procfs/sysfs/devtmpfs/tmpfs, real syscalls.

No x86 emulation. No fake VFS. No Docker on the server.

> **Status: kernel + built-in userland.** The kernel boots and every filesystem
> API goes through real kernel syscalls. `exec()`, `stream()`, `session()` and
> `agent.run()` all work: they run the built-in JavaScript userland
> (`src/userland.ts`), which performs every file operation through the same
> `lkl_sys_*` syscalls — `cat /proc/meminfo | grep MemTotal`, `ls -la /`,
> `cp -r`, `echo hi > /tmp/x`, `&&` chains included. Guest **ELF binaries** are
> still not executable (that needs a wasm-native process model in the kernel).
> See [What works](#what-works-today).

---

## The economic shift

| Traditional (Docker / MicroVM) | linux.js |
|---|---|
| 10 000 agents = 10 000 cloud nodes | 10 000 agents = 10 000 browser tabs |
| You pay the AWS bill | Users pay their own electricity |
| Scale ceiling = your budget | Scales free — CDN serves one static `lkl.wasm` |
| Container-breakout exploits hit your host | A rogue script can only crash one tab |

This is built **for AI-agent workloads**. Every browser tab becomes a sandbox; you ship one `lkl.wasm` over a CDN.

---

## Architecture

```
┌──────────────────────────────────────────────┐
│  Your JS app / LLM tool loop                 │
│  await agent.run("npm test")                 │
├──────────────────────────────────────────────┤
│  src/agent.ts        — sandbox + tool schema │
│  src/linux.ts        — public API            │
│  src/lkl-adapter.ts  — WASM bridge        MIT│
│  src/transport.ts    — network transports    │
│  src/runtime.ts      — runtime detection     │
├──────────────────────────────────────────────┤
│  src/host/lkl_adapter.c    — lkl_host_ops    │
│    + virtio-console pipe to init       GPL v2│
├──────────────────────────────────────────────┤
│  liblkl.a — real Linux kernel as a library   │
│    ext4, TCP/IP, scheduler, signals    GPL v2│
├──────────────────────────────────────────────┤
│  Emscripten runtime (pthreads, memory)       │
├──────────────────────────────────────────────┤
│  WASM host (browser / Node / Workers / Deno) │
└──────────────────────────────────────────────┘
```

**License split.** The TS wrapper (MIT) talks to the kernel binary (GPL v2) through a stable C ABI at the WASM module edge — arm's length, not a derivative work. `src/host/*` is GPL because it gets linked into the kernel artifact.

---

## Compiled binaries, without a VM

A program runs here when its **code is WebAssembly** — the browser's engine
executes that natively, so no CPU is emulated and no VM is involved. The loader
reads a genuine ELF container (headers, program headers, sections, machine type),
finds the executable payload, and serves the program's file syscalls from the
live kernel.

```ts
import { ElfProgram, parseElf } from 'linux.js';

const bytes = new Uint8Array(await (await fetch('/tools/hello.wasm')).arrayBuffer());

parseElf(bytes);
// { kind: 'wasm', machineName: 'wasm32 (bare module)', runnable: true, payloadSize: 63966 }

const program = ElfProgram.parse(bytes);
const r = await program.run(['hello', 'world'], view);
// hello from a compiled binary: hello world
// /etc/os-release: NAME="linux.js" | VERSION="0.4.0" | ID=linuxjs
// exit 0 · changed: /tmp/out.txt
```

An **x86-64 ELF is described, not faked**:

```ts
parseElf(x86Bytes);
// { kind: 'elf', machineName: 'x86-64', runnable: false,
//   notes: ['x86-64 machine code cannot execute here: its instructions are not wasm. …'] }
```

That boundary is the point. Running x86 needs an instruction translator — a VM.
Running wasm needs nothing extra, because it is already machine code.

| | classic emulator / VM | linux.js ELF loader |
|---|---|---|
| who executes the machine code | JS re-implementation of a CPU | the engine's own wasm compiler |
| per-instruction dispatch | yes | none |
| syscalls | trap → emulated kernel | real syscall → real Linux (LKL) |
| filesystem | virtual, JS-side | real VFS: inodes, page cache, procfs |

A 62 KB compiled tool boots and finishes in **0.16 ms (p50)**; kernel boot is
**311 ms** once per session. Full measurements, flowcharts and phase breakdowns:
**[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

### Toolchain support

| language | wasm binary available | runs here |
|---|---|---|
| Rust (`wasm32-wasip1`) | yes, `cargo build` | ✅ |
| C / C++ (wasi-sdk `clang`) | yes | ✅ |
| Python (CPython wasm / Pyodide) | yes | ✅ |
| Ruby (`ruby.wasm`) | yes | ✅ |
| gcc, perl | no wasm port exists | ❌ (the loader says so) |

### epkg — install with integrity, then run

```bash
epkg update                       # load the registry (inline JSON or a URL)
epkg search python                 # available packages
epkg install hello                # download → size check → sha256 check → install
hello                             # executes natively through the ELF loader
epkg list                         # manifest at /var/lib/pkg/installed.json
epkg remove hello
```

The size and SHA-256 in the manifest are enforced **before** anything is written,
so a tampered or truncated payload never lands on the filesystem. Packages
declare `runtime: 'wasi'` (executable) or `'data'` (stored, and honest about not
being runnable).

---

## AI-agent API

```ts
const agent = linux.agent({ workdir: '/workspace', maxOutputBytes: 256 * 1024 });

// File staging, confined to the workdir ('..' escapes are refused)
await agent.putFile('data.csv', csvBytes);
const text = await agent.getFile('data.csv');

// LLM tool calling: offer the file tools, route the model's calls back
const tools = agent.fileToolDefinitions();   // read_file, write_file, list_files
const reply = await agent.handleToolCall('write_file', { path: 'out.md', content: '# hi' });
```

The schemas are OpenAI / Anthropic function-calling shaped. `handleToolCall`
returns text for the model (errors as `error: …`, so the model can recover).

`agent.run()` / `stream()` / `session()` / `toolDefinition()` all work: they
drive the built-in userland over the real kernel VFS. Allow/deny-list checks
still run first, and guest ELF binaries remain out of reach.

---

## Networking (browser → server)

LKL inside a browser has no raw TCP. linux.js ships a transport abstraction; the browser tunnels through a WebSocket relay you control, while Node / Deno / Cloudflare Workers use their native socket primitives.

```ts
import { autoTransport, NodeNetTransport, WebSocketRelayTransport } from 'linux.js';

// Auto-picks based on runtime
const transport = autoTransport({ relayUrl: 'wss://relay.example.com/' });
const linux = await Linux.create({ memory: 256, networking: true, transport });
```

A reference relay is in `scripts/relay.mjs`:

```bash
node scripts/relay.mjs --port 8787
# (set RELAY_ALLOWED_HOSTS=api.openai.com,... to lock down egress)
```

The kernel-side virtio-net wiring lights up once the networking build of `lkl.wasm` is published; the JS interface is stable today.

---

## API surface

| Method | Description |
|---|---|
| `Linux.create(config?)` | Boot the kernel; resolves once initcalls ran and /proc, /sys, /dev, /tmp, /run are mounted. Rejects with `KernelPanicError` (with the console log) if the kernel panics. |
| `linux.writeFile / readFile / readBinary` | Kernel syscalls (`openat`/`write`/`pread64`), any size. |
| `linux.readdir / stat / exists / mkdir / rm / cp` | Filesystem ops (`cp`/`rm` support recursion). |
| `linux.getKernelVersion / getStats / kernelLog` | Introspection (`getStats().hostThreads` = live/peak host threads). |
| `linux.agent(config)` | Sandboxed agent surface (see above). |
| `linux.exec(cmd)` / `which(cmd)` | Runs the built-in userland (30 commands, pipes, redirects) over real kernel syscalls, and **runs programs on PATH** through the ELF/wasm loader. `which` knows both. |
| `linux.stream(cmd)` / `linux.shellSession()` | Line-chunked output; a shell whose cwd/env persist between calls. |
| `linux.shutdown / kill` | Lifecycle (halts the kernel and joins its threads). |
| `linux.snapshot()` / `Linux.restore(snap)` | Captures the guest filesystem + boot parameters and restores them into a fresh kernel. `supportsCheckpoint: false` — freezing live processes still needs an LKL hook. |
| `linux.listProcesses()` | The process table the shell keeps for binaries it started. |
| `Linux.create({ worker: true })` | Boots the kernel inside a Worker, so the calling thread never blocks (5 → 36 event-loop turns during boot). |

Config:

| Option | Default | |
|---|---|---|
| `memory` | `128` | Kernel RAM in MB, clamped to `[32, 4096]`. |
| `wasmBinary` | auto | Path/URL to the Emscripten loader. |
| `kernelCmdline` | `""` | Extra kernel cmdline. |
| `kernelCmdline` | `""` | Extra kernel cmdline, e.g. `loglevel=8` for a verbose `kernelLog()`. |
| `debug` | `false` | Mirror kernel console output to stderr live (diagnosing boot hangs). |
| `networking` | `false` | Reserved; kernel-side virtio-net is not wired yet. |
| `onOutput / onReady / onCrash` | — | Kernel console output / boot / failure hooks. |

---

## Getting `lkl.wasm`

### Build from source

```bash
npm run build:lkl      # node scripts/build-lkl.mjs — kernel → lkl.wasm + lkl.js
npm run build          # TypeScript → dist/
npm run smoke          # boots the kernel and checks every API against it
```

Needs Docker, git and ~4 GB of disk. The script clones LKL (Linux 6.12),
applies the wasm32 patch series in [`patches/`](patches/README.md), builds the
kernel with emcc, and links it with the C host adapter
([`src/host/lkl_adapter.c`](src/host/lkl_adapter.c)) via Emscripten with
pthreads. The link is **strict**: any unresolved kernel symbol fails the build.

`node scripts/build-lkl.mjs --download` fetches a prebuilt artifact once a
release has been published (none yet). The `--wasm64` variant is not
functional: it would need its own `CONFIG_64BIT=y` kernel build compiled for
wasm64, and currently reuses the wasm32 objects.

### Why the patch series exists

LKL assumes a native toolchain and GNU ld. Under emcc/wasm-ld the kernel's
`vmlinux.lds` never runs and wasm has its own ABI rules, so the build fixes,
among others: a 32-bit kernel config (wasm32 `long` is 32 bits); scheduler
classes, initcall and `__setup` tables, `jiffies` and static-data bounds that
normally come from the linker script; exact-signature syscall entry points
(wasm `call_indirect` traps on mismatches); RCU's kvfree-offset encoding
(wasm function pointers are small table indices); and wasm call-stack
backtraces for WARN/BUG. See [`patches/README.md`](patches/README.md).

### What works today

**Working:** the kernel boots (~0.35 s on a laptop), runs every initcall, and
mounts procfs, sysfs, devtmpfs and tmpfs. All file APIs (`writeFile`,
`readFile`, `readBinary`, `stat`, `readdir`, `mkdir`, `rm`, `cp`) are real
kernel syscalls with no size limits. `exec()`, `stream()`, `session()` and
`agent.run()` execute the built-in userland — 30 commands (`ls cat cp mv rm
mkdir touch stat find wc head tail grep echo env export uname df free ps mount
date id whoami hostname which pwd cd printf help`) with pipes, `>` / `>>`
redirection, `&&` / `;` sequencing and `$(...)` substitution, each of them
driving the real VFS. Kernel panics surface as `KernelPanicError` instead of
hanging; WARN/BUG splats carry wasm stack traces in `kernelLog()`. Shutdown
halts the kernel and joins its threads.

**Programs:** a command on PATH runs as a real process. It is executed
natively when its code is WebAssembly, and its syscalls go to the guest kernel
(`exec('hello world')` → exit 0, `ps -e` shows it, `which hello` finds it).
x86 ELF is refused with the reason rather than emulated. See
[Compiled binaries, without a VM](#compiled-binaries-without-a-vm).

**Snapshots:** `snapshot()` captures the guest filesystem and boot parameters;
`Linux.restore()` boots a fresh kernel and replays them (~350 ms). Freezing live
processes needs an LKL checkpoint hook, so `supportsCheckpoint` is `false` until
then — the field is there so nothing about the API has to change when it lands.

**Not yet:** the root filesystem is an in-memory ramfs on top of that snapshot
mechanism — there is no block device yet, so ext4 images cannot be mounted
(`CONFIG_EXT4_FS` is compiled in; the virtio-blk host ops are specified in
[docs/ROADMAP.md](docs/ROADMAP.md#2-block-device--persistent-ext4-images--open-specified)).
Networking is off in the kernel config, so the transport has nothing to talk to yet.

**Threading note:** `Linux.create()` boots synchronously on the calling thread by
default. Pass `worker: true` to boot the kernel inside a dedicated Worker — the
page stays responsive during boot and during every syscall. Browsers still need
COOP/COEP headers, because the kernel's own threads require `SharedArrayBuffer`.

---

## Multi-runtime support

| Runtime | Threading | Loader | Status |
|---|---|---|---|
| Node ≥ 18 | ✅ pthreads (worker_threads) | `lkl.js` | tested (smoke + unit tests) |
| Browser (cross-origin isolated) | ✅ (COOP/COEP) | `lkl.js` | expected to work; not in CI |
| Bun / Deno | ✅ | `lkl.js` | not tested |
| Browser without isolation / Cloudflare Workers | ❌ no `SharedArrayBuffer` | — | unsupported: the kernel needs threads, and a single-threaded build is not produced |

`detectRuntime()` and `capabilities()` report the environment; override the
loader with `wasmBinary`. The network transport classes are an API preview —
the kernel-side virtio-net is not wired up.

---

## Licensing

| Part | License |
|---|---|
| `src/*.ts`, examples, scripts | **MIT** |
| `src/host/*.{c,h}`, `patches/` | **GPL v2** |
| Compiled `lkl.wasm` | **GPL v2** |

`LICENSE` carries MIT; `LICENSE.GPL` will ship the kernel's GPL v2 text alongside the artifact.

---

## Roadmap

Working today:
- Kernel boot in library mode (~0.5 s), clean halt
- File syscalls of any size: write/read/stat/readdir/mkdir/rm/cp
- `/proc`, `/sys`, `/dev` (devtmpfs), `/tmp`, `/run` mounts
- Kernel panics → `KernelPanicError`; WARN/BUG with wasm backtraces
- Agent sandbox: workdir-confined file staging, LLM file tools, allow/deny lists
- Strict link: unresolved kernel symbols fail the build

Roadmap (status per item, with the exact remaining work, in
[docs/ROADMAP.md](docs/ROADMAP.md)):
- [x] Guest userland (wasm-native process model) → `exec()`, agent shell tools
- [ ] Block device + persistent ext4 images — specified
- [x] First prebuilt `lkl.wasm` published via the release workflow
- [x] Boot off the calling thread (run the kernel entirely in Workers)
- [ ] Kernel-side virtio-net wired to the transport — specified
- [x] Snapshot/restore of filesystem state (process checkpointing waits on LKL)

---

## Inspiration

- [sql.js](https://github.com/sql-js/sql.js/) — the API model
- [LKL](https://github.com/lkl/linux) — the kernel as a library
- [Emscripten](https://emscripten.org/) — the toolchain
