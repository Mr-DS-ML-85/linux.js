//! elf2wasm — three ways to move a program between ELF and WebAssembly.
//!
//! * `inspect <file>`   describe the container: class, machine, segments, payload
//! * `unwrap  <elf> `   extract a WebAssembly payload out of an ELF container
//! * `wrap    <wasm>`   put a WebAssembly module into an ELF64 container
//! * `lift    <elf> `   translate a documented subset of x86-64 into WebAssembly
//!
//! `lift` is a translator, not a VM: it rewrites instructions into wasm the
//! engine then runs natively. What it does not understand it refuses, by name
//! and by address — there is no silent mis-translation.
//!
//! License: MIT.

mod elf;
mod wasm;
mod x86;

use std::fs;
use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!(
        "elf2wasm — move programs between ELF and WebAssembly

usage:
  elf2wasm inspect <file>             what is this file, really
  elf2wasm unwrap  <elf> -o <wasm>    extract the wasm payload from an ELF container
  elf2wasm wrap    <wasm> -o <elf>    put a wasm module inside an ELF64 container
  elf2wasm lift    <elf> -o <wasm>    translate x86-64 (subset) into wasm

lift supports: mov r32/r64 imm, movabs, xor r,r, lea rip-relative, add/sub/cmp
imm8, syscall, nop, ret. Anything else is reported with its opcode and address."
    );
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        return usage();
    }
    let cmd = args[0].as_str();
    let input = &args[1];
    let output = args
        .iter()
        .position(|a| a == "-o")
        .and_then(|i| args.get(i + 1))
        .cloned();

    let bytes = match fs::read(input) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("elf2wasm: cannot read {input}: {e}");
            return ExitCode::from(1);
        }
    };

    let result = match cmd {
        "inspect" => {
            match elf::Info::parse(&bytes) {
                Some(info) => {
                    println!("{}", info.describe(input));
                    Ok(None)
                }
                None => Err("not an ELF file and not a WebAssembly module".to_string()),
            }
        }
        "unwrap" => match elf::Info::parse(&bytes) {
            Some(info) if info.payload.is_some() => {
                let (off, len) = info.payload.unwrap();
                Ok(Some(bytes[off..off + len].to_vec()))
            }
            Some(info) => Err(format!(
                "no wasm payload: this is {} machine code, which needs a translator (try `lift`)",
                info.machine_name()
            )),
            None => Err("not an ELF file".to_string()),
        },
        "wrap" => match wasm::is_module(&bytes) {
            true => Ok(Some(elf::wrap_wasm(&bytes))),
            false => Err("not a WebAssembly module".to_string()),
        },
        "lift" => match elf::Info::parse(&bytes) {
            Some(info) => x86::lift(&bytes, &info).map(Some),
            None => Err("not an ELF file".to_string()),
        },
        _ => return usage(),
    };

    match result {
        Ok(Some(out)) => {
            let path = match output {
                Some(p) => p,
                None => {
                    eprintln!("elf2wasm: {cmd} needs -o <file>");
                    return ExitCode::from(2);
                }
            };
            match fs::write(&path, &out) {
                Ok(()) => {
                    println!("wrote {path} ({} bytes)", out.len());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("elf2wasm: cannot write {path}: {e}");
                    ExitCode::from(1)
                }
            }
        }
        Ok(None) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("elf2wasm: {msg}");
            ExitCode::from(1)
        }
    }
}
