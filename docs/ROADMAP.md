# Roadmap

Status of every item, what was measured, and — where something is not done — the
exact remaining work rather than a vague promise.

Legend: **done** · **done, upstream-blocked in part** · **open (specified)**

| # | item | status |
|---|---|---|
| 1 | Guest userland (wasm-native process model) → `exec()`, agent shell tools | **done** |
| 2 | Block device + persistent ext4 images | **open — specified below** |
| 3 | First prebuilt `lkl.wasm` published via the release workflow | **done** |
| 4 | Boot off the calling thread (kernel entirely in Workers) | **done** |
| 5 | Kernel-side virtio-net wired to the transport | **open — specified below** |
| 6 | Snapshot/restore | **done for state, upstream-blocked for processes** |

---

## 1. Guest userland → `exec()` — done

A non-builtin command name is a **program**. PATH is searched with real syscalls,
the file is loaded through the ELF/wasm loader and executed natively, and what it
writes is committed back into the kernel.

```
root@linuxjs:/# hello world
hello from a compiled binary: hello world
kernel: Linux version 6.12.0-gd0f76a77e8c2-dirty …
wrote /tmp/out.txt
root@linuxjs:/# ps -e
  PID TTY          TIME CMD
    1 ?        00:00:00 init
   42 pts/0    00:00:00 sh (js userland)
   43 ?        00:00:00 lkl (6.12.0-gd0f76a77e8c2-dirty)
  100 pts/0    00:00:00 [hello] hello world
root@linuxjs:/# which hello
/usr/bin/hello
root@linuxjs:/# nosuchtool
nosuchtool: command not found (not built-in, not on PATH)     # exit 127
```

- `src/userland.ts` — `GuestProcess`, `ProgramRunner`; `execOne` falls through to
  the program path; `ps` / `ps -e`; `which` resolves binaries.
- `src/linux.ts` — `programRunner()`: bounded 8 MB filesystem view over the real
  VFS, live `/proc` values, process table, write-back, `listProcesses()`.
- Agent tools (`run_shell`) get all of it for free.
- Verified: `smoke` boots the kernel, installs `hello` at `/usr/bin/hello`, runs
  it and checks both the output and the process entry.

## 3. First prebuilt `lkl.wasm` published — done

`.github/workflows/release.yml` builds the kernel in CI (Docker + emcc), runs the
unit tests and the real-kernel smoke test as a gate, and attaches
`lkl.wasm` + `lkl.js` + `SHA256SUMS.txt` to the GitHub release. The first
published artifacts are on the `v0.4.0` release.

```bash
# reproduce locally
node scripts/build-lkl.mjs          # → lkl.wasm (2.79 MB), lkl.js (71 KB)
sha256sum lkl.wasm lkl.js
```

## 4. Boot off the calling thread — done

```ts
const linux = await Linux.create({ worker: true });
```

```mermaid
flowchart LR
    subgraph main["calling thread"]
        API["Linux API<br/>(await …)"]
        UI["page / event loop<br/>stays responsive"]
    end
    subgraph worker["kernel worker"]
        MOD["lkl.js + lkl.wasm"]
        AD["LklAdapter<br/>(real syscalls)"]
        PW["pthread workers<br/>(kernel threads)"]
        MOD --> AD --> PW
    end
    API -- postMessage --> AD
    AD -- result --> API
```

Measured with `npm run bench:elf` (Node 22, same machine):

| boot placement | boot time | event-loop turns on the calling thread during boot |
|---|---|---|
| inline (calling thread) | 332 ms | **5** |
| in a Worker | 370 ms | **36** |

Same work, same total time — but only the worker boot leaves the calling thread
able to run anything. `src/worker-adapter.ts` is a drop-in adapter (async RPC,
transferable buffers, per-call timeouts); `src/kernel-worker.ts` is the worker
entry, portable between browsers and `node:worker_threads`.

## 6. Snapshot / restore — done for state, blocked for processes

Two different things share the word, so the library is explicit about which it does:

| | state snapshot | process checkpoint |
|---|---|---|
| what it captures | guest filesystem + boot parameters | frozen processes, kernel memory |
| status | **done** | **upstream-blocked** |
| `snap.supportsCheckpoint` | `false` | would be `true` |
| cost | one boot (~350 ms) + one copy per file | — |

```ts
const snap = await linux.snapshot();                    // 3 files, 8 dirs, 37 B payload
const blob = serializeSnapshot(snap);                   // 766 B, magic "LINUXJS1"
const again = await Linux.restore(deserializeSnapshot(blob));
await again.exec('cat /work/proj/notes.txt');           // state survives
```

The envelope (`SnapshotV1`) already carries `memory` and `state`; they stay empty
and `supportsCheckpoint` reports false until LKL grows a checkpoint hook. When it
does, the API does not change — the fields start being filled.

---

## 2. Block device + persistent ext4 images — open, specified

What already exists: `CONFIG_BLOCK=y` and `CONFIG_EXT4_FS=y` in the kernel build,
and LKL exposes the API (`build/lkl/tools/lkl/include/lkl.h`):

```
struct lkl_disk { void *dev; unsigned int id; struct lkl_dev_ops *ops; };   // :361
int  lkl_disk_add(struct lkl_disk *disk);                                   // :376
long lkl_mount_dev(unsigned int disk_id, unsigned int part, const char *fs_type, …);  // :431
```

What is missing, precisely:

1. **Kernel config** (`scripts/build-lkl.mjs`, kernel `.config` block): add
   `CONFIG_VIRTIO=y`, `CONFIG_VIRTIO_MMIO=y`, `CONFIG_VIRTIO_BLK=y`.
   LKL's own `arch/lkl/configs/defconfig` already sets these; our trimmed config
   drops them.
2. **Host ops shim** (new `src/host/lkl_disk.c`, compiled into the module):
   fill `struct lkl_dev_ops.request` and translate `struct lkl_dev_blk_req`
   (`type` read/write, `sector`, `buf`, `count`) into a JS callback over an
   exported block-window buffer.
3. **JS side** (`src/blockdev.ts`): a `Uint8Array` image, an 8 MB default size,
   read/write by sector, and `mountImage(img, '/mnt/data')` → `lkl_mount_dev`.
4. **Image creation**: ship a pre-made 8 MB ext4 image (`mke2fs -t ext4 -d rootfs/`)
   as a fixture; `Image.fromFile()` for host images.
5. **Persistence**: `linux.exportImage()` → bytes suitable for IndexedDB / a file;
   restoring the same bytes must show the same files. This is what makes the
   image "persistent" — a block device alone is not.

Effort: one kernel rebuild cycle (config + C shim), then ~200 lines of TS.
Risk: the adapter currently declares the LKL ABI inline instead of including
`<lkl.h>`; the disk structs must be copied exactly or the request callback
receives garbage.

## 5. Kernel-side virtio-net → transport — open, specified

What exists: `src/transport.ts` (WebSocket relay + `NodeTransport`), and LKL's
`lkl_netdev_add(struct lkl_netdev *nd, struct lkl_netdev_args *args)` (`lkl.h:682`).

What is missing:

1. **Kernel config**: `CONFIG_NET=y`, `CONFIG_INET=y`, `CONFIG_VIRTIO_NET=y`
   (currently explicitly `# CONFIG_NET is not set`).
2. **Netdev shim** (`src/host/lkl_net.c`): a `struct lkl_netdev` with
   `ops->rx`/`ops->tx`/`ops->poll_one`/`ops->add`/`ops->remove` backed by two
   ring buffers in wasm memory, plus `linuxjs_net_rx(bytes)` /
   `linuxjs_net_tx_pending()` exports.
3. **Wiring** (`src/netdev.ts`): pump TX from the kernel into the transport and
   feed RX from the transport into the kernel; bring `eth0` up with a static
   `10.0.2.15/24` and a default route inside the guest.
4. **Verification**: `ping`/TCP connect from inside the guest through the relay,
   measured as round-trip latency per frame.

Effort: one rebuild cycle plus the ring-buffer glue. This is the item most
likely to need several iterations, because virtqueue semantics (used rings,
notifications) are easy to get subtly wrong — which is why it was not rushed in
alongside the others.

---

## Reproducing every claim here

```bash
npm install && npm run build            # tsc → dist/
node scripts/build-lkl.mjs              # or use the release artifact
npm test                                # 43 unit tests
npm run smoke                           # 15 checks against the real kernel
npm run bench:elf                       # latency table below
```

| layer | p50 | p95 |
|---|---|---|
| kernel boot + shutdown (LKL wasm) | 310.64 ms | 319.73 ms |
| `ls /proc` | 1.51 ms | 1.95 ms |
| compiled wasm binary (62 KB), via `exec` | ~2 ms | — |
| compiled wasm binary, loader only | 0.16 ms | 1.30 ms |
| epkg install 64 KB + sha256 | 0.52 ms | 0.95 ms |

Full measurements and diagrams: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
