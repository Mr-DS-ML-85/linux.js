# linux.js architecture

A real Linux kernel, compiled to WebAssembly, running in a browser tab — with a
shell, a package manager and **compiled binaries that execute natively**, and no
virtual machine anywhere in the picture.

---

## 1. The whole stack

```mermaid
flowchart TD
    subgraph page["browser tab (one page, no server)"]
        API["linux.js API<br/>create · exec · stream · shellSession · writeFile"]
        UL["userland<br/>ls cat cp grep wc find mount ps uname df epkg …"]
        PKG["epkg<br/>registry · install · verify · run"]
        ELF["ELF / wasm loader<br/>parseElf · ElfProgram"]
        API --> UL
        API --> PKG
        UL --> PKG
        PKG --> ELF
    end

    subgraph host["host surface"]
        WASI["WASI shim<br/>fd_read · fd_write · path_open · clock · random"]
    end

    subgraph kernel["guest: Linux 6.12 → wasm (LKL)"]
        VFS["VFS<br/>inodes · page cache · procfs · tmpfs"]
        SYS["syscall table<br/>open · read · write · stat · getdents"]
        SCHED["processes · timers · signals"]
        DRV["virtio-mmio · lkl net/tap · serial"]
        SCHED --> SYS --> VFS
    end

    UL --> SYS
    ELF --> WASI --> SYS
    PKG --> VFS
    VFS --> MEM[("wasm linear memory<br/>the guest's RAM")]
```

Nothing in that picture is emulated instruction-by-instruction: the kernel's own
code is wasm, executed by the browser's engine at native speed.

## 2. What happens on `exec('grep line 4 /work/data.txt')`

```mermaid
sequenceDiagram
    participant App as app code
    participant Sh as userland shell
    participant LK as linux.js
    participant K as LKL kernel (wasm)
    participant V as VFS / page cache

    App->>Sh: exec(cmdline)
    Sh->>Sh: tokenize, split pipeline on '|'
    Sh->>LK: syscall(openat, '/work/data.txt', O_RDONLY)
    LK->>K: lkl_syscall(SYS_openat…)
    K->>V: namei + open
    V-->>K: fd 0x3
    K-->>Sh: fd
    Sh->>LK: syscall(read, fd, buf, n)
    LK->>K: lkl_syscall(SYS_read…)
    K->>V: page cache read
    V-->>Sh: bytes
    Sh->>Sh: filter lines (JS)
    Sh-->>App: {stdout:'line 4', exitCode:0}
```

The shell is JavaScript, but every operation on the filesystem is a **real
syscall**: paths go through `namei`, data goes through the page cache, and the
metadata the shell prints (`stat`, `df`, `mount`, `/proc`) is what the kernel
returns.

## 3. How a compiled binary runs without a VM

The loader's job is to answer one question honestly: *is this program's code
something the engine can execute?*

```mermaid
flowchart TD
    F["binary file<br/>(bytes)"] --> M{"magic?"}
    M -->|"\\0asm"| W["bare WebAssembly module"]
    M -->|"0x7F ELF"| E["parse ELF header<br/>class · machine · phdrs · sections"]
    M -->|"other"| X["reject: not a program"]
    E --> P{"PT_LOAD / section<br/>starts with \\0asm?"}
    P -->|yes| W
    P -->|no| H["report machine (x86-64, aarch64…)<br/>and why it cannot run here"]
    W --> C["WebAssembly.compile<br/>(native code)"]
    C --> I["instantiate with the WASI shim"]
    I --> S["syscall → guest kernel<br/>open/read/write/stat"]
    S --> O["stdout · stderr · exit code"]
    O --> FL["flush changed files back<br/>into the kernel"]
    H --> R["suggest: rebuild for wasm32-wasi<br/>(x86 needs an instruction translator = a VM)"]
```

An x86-64 ELF is **described, not faked**: the loader prints its machine type
and states that executing it requires an instruction translator — i.e. a VM. That
is the honest boundary, and it is the reason this design is VM-free.

### Why wasm binaries are not "emulated"

| | classic emulator / VM | linux.js ELF loader |
|---|---|---|
| machine code executed by | JS re-implementation of a CPU | the engine's own wasm compiler |
| per-instruction dispatch | yes (interpreted or JIT'd by a JS engine) | none |
| syscalls | trap → emulated kernel | real syscall → real LKL kernel |
| filesystem | virtual, JS-side | real VFS (inodes, page cache, procfs) |
| a 62 KB tool runs in | ~ms per 10⁶ instructions | **0.16 ms total** (below) |

## 4. epkg: install path and integrity gate

```mermaid
flowchart LR
    R["registry<br/>inline JSON or URL"] --> S["epkg search / available"]
    S --> I["install name"]
    I --> D{"source kind?"}
    D -->|"github-release"| G["resolve asset URL<br/>via GitHub API"]
    D -->|"url"| U["fetch"]
    G --> F["download"]
    U --> F
    F --> C1{"size == manifest?"}
    C1 -->|no| E1["reject: size mismatch"]
    C1 -->|yes| C2{"sha256 == manifest?"}
    C2 -->|no| E2["reject: digest mismatch"]
    C2 -->|yes| W["write installPath<br/>runtime=wasi | data"]
    W --> M[("manifest<br/>/var/lib/pkg/installed.json")]
    W --> RUN{"runtime"}
    RUN -->|wasi| L["ELF loader → native execution"]
    RUN -->|data| DN["refuse with exit 126 + reason"]
```

Integrity is checked **before** anything is written: a package whose size or
SHA-256 does not match the manifest never reaches the filesystem. `data` packages
are stored and listed, and explain themselves when asked to run instead of
pretending to work.

## 5. Latency

Measured with `node scripts/bench-elf.mjs` on linux/x64, node v22.22.3,
128–256 MB guest RAM. Percentiles over the run count shown.

| layer | n | min (ms) | p50 (ms) | p95 (ms) | max (ms) |
|---|---|---|---|---|---|
| kernel boot + shutdown (LKL wasm) | 5 | 303.59 | 310.64 | 319.73 | 319.73 |
| `uname -a` | 40 | 0.00 | 0.00 | 0.16 | 1.01 |
| `cat /proc/meminfo \| grep MemTotal` | 40 | 0.05 | 0.05 | 0.15 | 0.30 |
| `ls /proc` | 40 | 0.59 | 1.51 | 1.95 | 6.04 |
| `wc /work/data.txt` | 40 | 0.06 | 0.06 | 0.16 | 0.31 |
| `grep line 4 /work/data.txt` | 40 | 0.04 | 0.04 | 0.10 | 0.22 |
| compiled wasm binary (62 KB) | 40 | 0.14 | 0.16 | 1.30 | 1.94 |
| epkg install 64 KB + sha256 | 10 | 0.30 | 0.52 | 0.95 | 0.95 |

```
boot, once per session        ███████████████████████████████████████ 311 ms
ls /proc                      █ 1.51 ms
epkg install 64 KB            ▏0.52 ms
compiled binary, 62 KB        ▏0.16 ms
grep over 500 lines           ▏0.04 ms
```

### Scaling (same host, median)

| payload / file | epkg install (ms) | `ls /usr/bin` after install (ms) | writeFile (ms) |
|---|---|---|---|
| 64 KB | 1.50 | 1.15 | 0.14 |
| 256 KB | 0.70 | 0.16 | 0.28 |
| 1 MB | 2.44 | 0.16 | 1.14 |
| 4 MB | 8.48 | 0.19 | 5.34 |

```
epkg install ms by payload
 64 KB  ███ 1.5
256 KB  █ 0.7
  1 MB  █████ 2.4
  4 MB  █████████████████ 8.5
```

Install cost is dominated by the download copy and the SHA-256 pass (single-threaded
over the whole payload); command execution does not grow with installed content.

### Where the boot time goes

```
 firmware load + wasm compile  ██████████████████████ ~190 ms
 kernel init (LKL start)       ███████████ ~95 ms
 mount rootfs / first shell    ██ ~25 ms
```

Paid once per session; every later `exec` is sub-millisecond.

## 6. Host surface: what the guest can touch

| resource | backend |
|---|---|
| stdout / stderr / stdin | host callbacks (`capture.rs`-style hooks) |
| filesystem | real VFS: tmpfs root, procfs, sysfs, `/dev` nodes |
| clock, randomness | host `clock_time_get`, `random_get` |
| network | lkl net via host transport (opt-in) |
| snapshot | memory image export/import (host-provided) |

Only these are exposed; a program cannot reach the DOM, storage or the network on
its own.

## 7. Reproducing every number in this document

```bash
npm install
npm run build:lkl        # Docker: emsdk + LKL → dist/lkl.wasm (~3 min, once)
npm run build            # tsc
cargo build --release --target wasm32-wasip1 \
  --manifest-path tools/hello/Cargo.toml
npm test                 # 33 unit tests
npm run smoke            # 14 checks against the real kernel
node scripts/bench-elf.mjs
```

## 8. Honest limits

- **x86-64 / aarch64 ELF cannot run.** Their instructions are not wasm; running
  them needs an instruction translator, which is a VM. The loader says so instead
  of pretending.
- **gcc, perl have no wasm port.** clang (wasi-sdk) compiles C/C++ to wasm,
  CPython and Ruby ship wasm builds, Rust targets wasm directly — those run here.
- **The shell is JavaScript.** A process is not a scheduled guest task; it is a
  host function making real syscalls. Signals, job control and `fork` semantics
  are approximations.
- **Guest RAM is fixed at creation.** No ballooning, no swap.
- Booting costs ~310 ms; keep one instance alive rather than creating one per call.

---

## 9. The process model (roadmap item 1)

A command name that is not a built-in is a **program**, not an error.

```mermaid
flowchart TD
    C["exec('hello world')"] --> B{"built-in?"}
    B -->|yes| BL["run the JS command<br/>(real syscalls)"]
    B -->|no| P["resolve on PATH<br/>stat() per PATH entry"]
    P -->|not found| E127["exit 127"]
    P -->|found| V["snapshot the VFS<br/>(bounded 8 MB view)"]
    V --> L["ELF/wasm loader<br/>native execution"]
    L --> S["syscalls → guest kernel"]
    S --> W["write-back changed files"]
    W --> T["process table (ps, listProcesses)"]
```

`ps -e` shows the result, and the agent's `run_shell` tool inherits the whole path.

## 10. Boot placement (roadmap item 4)

```mermaid
sequenceDiagram
    participant App as calling thread
    participant W as kernel worker
    participant K as LKL (wasm) + pthread workers

    App->>W: new Worker(kernel-worker.js)
    App->>W: load() → lkl.js, instantiate
    App->>W: boot(256, cmdline)
    W->>K: linuxjs_boot() — blocks *this* worker only
    K-->>W: kernel up (version)
    W-->>App: { version, hostThreads }
    loop every syscall
        App->>W: op (postMessage)
        W->>K: lkl_sys_*
        K-->>W: result
        W-->>App: value (transferred buffer)
    end
```

Measured: inline boot leaves the calling thread **5** event-loop turns during
332 ms; worker boot leaves it **36** during 370 ms.

## 11. Snapshot semantics (roadmap item 6)

```mermaid
flowchart LR
    subgraph now["implemented"]
        A["walk guest /<br/>(skip proc, sys, dev)"] --> B["SnapshotV1<br/>files + dirs + boot params"]
        B --> C["serializeSnapshot<br/>magic LINUXJS1"]
        C --> D["Linux.restore<br/>boot + replay files"]
    end
    subgraph upstream["blocked on LKL"]
        E["freeze processes"] --> F["memory + kernel state"]
        F --> G["supportsCheckpoint: true"]
    end
    now -.->|"state, not processes"| upstream
```

The envelope carries `memory` and `state` fields that stay empty until a
checkpoint hook exists; `supportsCheckpoint` says which kind of snapshot you hold.
