# hello — a compiled tool

The smallest real tool for this sandbox: a Rust binary built for `wasm32-wasip1`
that runs **natively** in the browser (no emulation) while its file I/O goes
through the real guest kernel.

```bash
cargo build --release --target wasm32-wasip1
# → target/wasm32-wasip1/release/hello.wasm (~62 KB)
```

`prebuilt/hello.wasm` is committed so tests and benches run without a Rust
toolchain. It prints its arguments, reads `/proc/version` and `/etc/os-release`
from the kernel, and writes `/tmp/out.txt` — which is what proves the syscall
path is real in both directions.
