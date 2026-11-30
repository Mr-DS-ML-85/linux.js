//! x86-64 → WebAssembly, for a documented subset — a translator, not an
//! interpreter. Each supported instruction becomes wasm the engine executes
//! natively; anything outside the subset is refused with its address and
//! opcode, so a program is never silently mistranslated.
//!
//! Modelled: rax, rdi, rsi, rdx as i32 locals; the program image mapped at 0;
//! `syscall` becomes a call into the host, which does the I/O.

use crate::elf::{Info, PT_LOAD};
use crate::wasm::{self, Code, RAX, RDX, RDI, RSI};

pub struct Unsupported {
    pub address: usize,
    pub opcode: u8,
    pub reason: &'static str,
}

pub fn lift(bytes: &[u8], info: &Info) -> Result<Vec<u8>, String> {
    if info.bits != 64 {
        return Err(format!("lift needs ELF64 (this file is ELF{})", info.bits));
    }
    if info.machine_name() != "x86-64" {
        return Err(format!(
            "lift understands x86-64 only; this file is {} machine code",
            info.machine_name()
        ));
    }

    // Map the loadable segments into one flat image at (vaddr - base).
    let base = info
        .segments
        .iter()
        .filter(|s| s.kind == PT_LOAD)
        .map(|s| s.vaddr)
        .min()
        .ok_or("no PT_LOAD segments: nothing to load")?;
    let top = info
        .segments
        .iter()
        .filter(|s| s.kind == PT_LOAD)
        .map(|s| s.vaddr + s.memsz)
        .max()
        .unwrap();
    let size = (top - base) as usize;
    let mut image = vec![0u8; size];
    for seg in info.segments.iter().filter(|s| s.kind == PT_LOAD) {
        let dst = (seg.vaddr - base) as usize;
        let src = seg.offset as usize;
        let len = seg.filesz as usize;
        if src + len <= bytes.len() && dst + len <= image.len() {
            image[dst..dst + len].copy_from_slice(&bytes[src..src + len]);
        }
    }

    // Only the executable segment is code; the rest is data.
    let text = info
        .segments
        .iter()
        .filter(|s| s.kind == PT_LOAD && s.flags & 1 != 0)
        .map(|s| ((s.vaddr - base) as usize, (s.vaddr + s.filesz - base) as usize))
        .next()
        .ok_or("no executable segment: nothing to translate")?;

    let mut ip = (info.entry - base) as usize;
    let mut code = Code::new();
    let mut instructions = 0usize;
    let mut rax_const: Option<i32> = None;

    loop {
        // Reached the end of the text, or walked into data: stop cleanly.
        if ip >= text.1 || ip >= image.len() {
            code.end();
            break;
        }
        let start = ip;
        let op = image[ip];
        ip += 1;

        match op {
            0x90 => {} // nop

            // mov r32, imm32
            0xb8..=0xbf => {
                let reg = (op - 0xb8) as u32;
                let imm = read_i32(&image, ip);
                ip += 4;
                code.const_i32(imm);
                code.set(local(reg)?);
                if reg == 0 { rax_const = Some(imm); }
            }

            // REX.W prefixes: movabs, lea rip-relative, mov r/m64 imm32
            0x48 | 0x4c => {
                let op2 = image[ip];
                ip += 1;
                match op2 {
                    0xb8..=0xbf => {
                        let reg = (op2 - 0xb8) as u32;
                        let imm = read_i64(&image, ip);
                        ip += 8;
                        // The model is 32-bit addresses: keep the low half.
                        code.const_i32(imm as i32);
                        code.set(local(reg)?);
                    }
                    0x8d => {
                        let modrm = image[ip];
                        ip += 1;
                        let reg = ((modrm >> 3) & 7) as u32;
                        let rm = modrm & 7;
                        if modrm >> 6 != 0 || rm != 5 {
                            return Err(unsupported(start, op2, "only rip-relative lea is translated"));
                        }
                        let disp = read_i32(&image, ip);
                        ip += 4;
                        let target = (base + ip as u64) as i64 + disp as i64 - base as i64;
                        code.const_i32(target as i32);
                        code.set(local(reg)?);
                    }
                    0xc7 => {
                        let modrm = image[ip];
                        ip += 1;
                        if modrm >> 6 != 3 {
                            return Err(unsupported(start, op2, "only register operands are modelled"));
                        }
                        let reg = (modrm & 7) as u32;
                        let imm = read_i32(&image, ip);
                        ip += 4;
                        code.const_i32(imm);
                        code.set(local(reg)?);
                    }
                    _ => return Err(unsupported(start, op2, "unsupported REX-prefixed opcode")),
                }
            }

            // xor r32, r/m32 where reg == rm (the `xor edi, edi` idiom)
            0x31 | 0x33 => {
                let modrm = image[ip];
                ip += 1;
                if modrm >> 6 != 3 || ((modrm >> 3) & 7) != (modrm & 7) {
                    return Err(unsupported(start, op, "only `xor r, r` is modelled"));
                }
                let reg = (modrm & 7) as u32;
                code.const_i32(0);
                code.set(local(reg)?);
            }

            // add/sub/cmp r/m64, imm8
            0x83 => {
                let modrm = image[ip];
                ip += 1;
                let group = (modrm >> 3) & 7;
                if modrm >> 6 != 3 {
                    return Err(unsupported(start, op, "only register operands are modelled"));
                }
                let reg = (modrm & 7) as u32;
                let imm = image[ip] as i8 as i32;
                ip += 1;
                match group {
                    0 => {
                        code.get(local(reg)?);
                        code.const_i32(imm);
                        code.add();
                        code.set(local(reg)?);
                    }
                    5 => {
                        code.get(local(reg)?);
                        code.const_i32(imm);
                        code.sub();
                        code.set(local(reg)?);
                    }
                    7 => { /* cmp: flags are not modelled, and branches are refused */ }
                    _ => return Err(unsupported(start, op, "unsupported group for 0x83")),
                }
            }

            // syscall
            0x0f if ip < image.len() && image[ip] == 0x05 => {
                ip += 1;
                code.get(RAX);
                code.get(RDI);
                code.get(RSI);
                code.get(RDX);
                code.call(0);
                // exit_group/exit do not return, so the function ends here
                // instead of falling through into the data that follows.
                if rax_const == Some(60) || rax_const == Some(231) {
                    code.drop();   // the import returned a value; the function ends
                    code.end();
                    break;
                }
                code.set(RAX);
                rax_const = None;
            }

            // ret
            0xc3 => {
                code.end();
                break;
            }

            0xeb | 0xe9 | 0xe8 | 0x70..=0x7f => {
                return Err(unsupported(start, op, "control flow (jmp/jcc/call) is not translated yet"));
            }

            _ => return Err(unsupported(start, op, "unsupported instruction")),
        }

        instructions += 1;
        if instructions > 100_000 {
            return Err("translation did not terminate after 100000 instructions".into());
        }
    }

    if instructions == 0 {
        return Err(format!("no instructions at entry 0x{:x}", info.entry));
    }
    Ok(wasm::module(code, &image))
}

fn local(reg: u32) -> Result<u32, String> {
    match reg {
        0 => Ok(RAX),
        7 => Ok(RDI),
        6 => Ok(RSI),
        2 => Ok(RDX),
        other => Err(format!(
            "register {other} is not modelled (rax, rdi, rsi, rdx are)"
        )),
    }
}

fn unsupported(address: usize, opcode: u8, reason: &'static str) -> String {
    format!("unsupported instruction 0x{opcode:02x} at image offset 0x{address:x}: {reason}")
}

fn read_i32(b: &[u8], at: usize) -> i32 {
    i32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

fn read_i64(b: &[u8], at: usize) -> i64 {
    let mut v = [0u8; 8];
    v.copy_from_slice(&b[at..at + 8]);
    i64::from_le_bytes(v)
}
