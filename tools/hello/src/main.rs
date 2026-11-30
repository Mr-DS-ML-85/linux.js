//! A real compiled tool for the linux.js sandbox: natively-executed wasm that
//! talks to the *real* Linux kernel (LKL) through WASI syscalls.
use std::env;
use std::fs;
use std::io::{self, Write};

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut out = String::new();
    out.push_str(&format!("hello from a compiled binary: {}\n", args.join(" ")));
    // real file I/O through the kernel
    match fs::read_to_string("/proc/version") {
        Ok(v) => out.push_str(&format!("kernel: {}\n", v.trim())),
        Err(e) => out.push_str(&format!("kernel: unreadable ({e})\n")),
    }
    for p in ["/etc/os-release", "/work/note.txt"] {
        match fs::read_to_string(p) {
            Ok(v) => out.push_str(&format!("{}: {}\n", p, v.trim().replace('\n', " | "))),
            Err(_) => out.push_str(&format!("{}: absent\n", p)),
        }
    }
    if fs::write("/tmp/out.txt", "written by a compiled tool\n").is_ok() {
        out.push_str("wrote /tmp/out.txt\n");
    }
    let _ = io::stdout().write_all(out.as_bytes());
}
