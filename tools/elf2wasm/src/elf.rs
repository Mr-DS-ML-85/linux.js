//! Minimal, honest ELF64 reader and writer. Only what `elf2wasm` needs: the
//! header, the program headers (for loading), and payload discovery.

pub const PT_LOAD: u32 = 1;
const EM_X86_64: u16 = 0x3e;
const EM_AARCH64: u16 = 0xb7;
const EM_RISCV: u16 = 0xf3;
const EM_386: u16 = 0x03;

#[derive(Clone, Copy, Debug)]
pub struct Segment {
    pub kind: u32,
    pub offset: u64,
    pub vaddr: u64,
    pub filesz: u64,
    pub memsz: u64,
    pub flags: u32,
}

pub struct Info {
    pub bits: u8,
    pub machine: u16,
    pub entry: u64,
    pub segments: Vec<Segment>,
    /// (offset, length) of a WebAssembly payload inside the container, if any.
    pub payload: Option<(usize, usize)>,
}

impl Info {
    pub fn machine_name(&self) -> &'static str {
        match self.machine {
            EM_X86_64 => "x86-64",
            EM_AARCH64 => "aarch64",
            EM_RISCV => "riscv",
            EM_386 => "i386",
            _ => "unknown",
        }
    }

    pub fn parse(bytes: &[u8]) -> Option<Info> {
        if bytes.len() < 64 || &bytes[0..4] != b"\x7fELF" {
            return None;
        }
        let bits = if bytes[4] == 2 { 64 } else { 32 };
        if bytes[5] != 1 {
            return None; // big-endian ELF is not something we claim to handle
        }
        let rd16 = |o: usize| u16::from_le_bytes([bytes[o], bytes[o + 1]]);
        let rd32 = |o: usize| u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
        let rd64 = |o: usize| {
            let mut b = [0u8; 8];
            b.copy_from_slice(&bytes[o..o + 8]);
            u64::from_le_bytes(b)
        };

        let machine = rd16(18);
        let (entry, phoff, phentsize, phnum) = if bits == 64 {
            (rd64(24), rd64(32) as usize, rd16(54) as usize, rd16(56) as usize)
        } else {
            (rd32(24) as u64, rd32(28) as usize, rd16(42) as usize, rd16(44) as usize)
        };

        let mut segments = Vec::new();
        for i in 0..phnum {
            let o = phoff + i * phentsize;
            if o + phentsize > bytes.len() {
                break;
            }
            let seg = if bits == 64 {
                Segment {
                    kind: rd32(o),
                    flags: rd32(o + 4),
                    offset: rd64(o + 8),
                    vaddr: rd64(o + 16),
                    filesz: rd64(o + 32),
                    memsz: rd64(o + 40),
                }
            } else {
                Segment {
                    kind: rd32(o),
                    offset: rd32(o + 4) as u64,
                    vaddr: rd32(o + 8) as u64,
                    filesz: rd32(o + 16) as u64,
                    memsz: rd32(o + 20) as u64,
                    flags: rd32(o + 24),
                }
            };
            segments.push(seg);
        }

        let payload = segments
            .iter()
            .filter(|s| s.kind == PT_LOAD)
            .find_map(|s| find_wasm(bytes, s.offset as usize))
            .or_else(|| find_wasm(bytes, 0));

        Some(Info { bits, machine, entry, segments, payload })
    }

    pub fn describe(&self, name: &str) -> String {
        let mut out = String::new();
        out.push_str(&format!("{name}\n"));
        out.push_str(&format!("  class     : ELF{}\n", self.bits));
        out.push_str(&format!("  machine   : {} (0x{:x})\n", self.machine_name(), self.machine));
        out.push_str(&format!("  entry     : 0x{:x}\n", self.entry));
        out.push_str(&format!("  segments  : {}\n", self.segments.len()));
        for s in &self.segments {
            let kind = match s.kind {
                1 => "LOAD",
                2 => "DYNAMIC",
                3 => "INTERP",
                4 => "NOTE",
                6 => "PHDR",
                7 => "TLS",
                _ => "other",
            };
            let perm = format!(
                "{}{}{}",
                if s.flags & 4 != 0 { "r" } else { "-" },
                if s.flags & 2 != 0 { "w" } else { "-" },
                if s.flags & 1 != 0 { "x" } else { "-" }
            );
            out.push_str(&format!(
                "     {kind:<8} {perm} vaddr 0x{:08x} offset 0x{:06x} filesz {}\n",
                s.vaddr, s.offset, s.filesz
            ));
        }
        match self.payload {
            Some((off, len)) => out.push_str(&format!(
                "  payload   : WebAssembly module, {} bytes at file offset 0x{off:x} (runs natively)\n",
                len
            )),
            None => out.push_str(&format!(
                "  payload   : none — {} machine code (an instruction translator is required)\n",
                self.machine_name()
            )),
        }
        out
    }
}

/// Offset of a wasm module header inside `bytes`, if there is one at `at`.
fn find_wasm(bytes: &[u8], at: usize) -> Option<(usize, usize)> {
    if at + 8 > bytes.len() || &bytes[at..at + 4] != b"\0asm" {
        return None;
    }
    // Length of the last section, so the payload is bounded correctly.
    let mut o = at + 8;
    let mut end = o;
    while o + 1 <= bytes.len() {
        let id = bytes[o];
        if id > 12 {
            break;
        }
        o += 1;
        let (size, used) = match leb(bytes, o) {
            Some(v) => v,
            None => break,
        };
        o += used;
        if o + size as usize > bytes.len() {
            break;
        }
        o += size as usize;
        end = o;
    }
    Some((at, end.max(at + 8) - at))
}

/// Unsigned LEB128.
pub fn leb(bytes: &[u8], at: usize) -> Option<(u64, usize)> {
    let mut value = 0u64;
    let mut shift = 0;
    let mut used = 0;
    while at + used < bytes.len() && shift < 64 {
        let b = bytes[at + used];
        value |= ((b & 0x7f) as u64) << shift;
        used += 1;
        if b & 0x80 == 0 {
            return Some((value, used));
        }
        shift += 7;
    }
    None
}

/// Wrap a wasm module in an ELF64 container with one PT_LOAD segment.
/// Round-trips with `unwrap`.
pub fn wrap_wasm(module: &[u8]) -> Vec<u8> {
    const EHDR: usize = 64;
    const PHDR: usize = 56;
    const VADDR: u64 = 0x40_0000;
    let mut out = vec![0u8; EHDR + PHDR];
    out.extend_from_slice(module);

    out[0..4].copy_from_slice(b"\x7fELF");
    out[4] = 2; // 64-bit
    out[5] = 1; // little endian
    out[6] = 1; // version
    out[16] = 2; // ET_EXEC
    out[18..20].copy_from_slice(&EM_X86_64.to_le_bytes());
    out[20..24].copy_from_slice(&1u32.to_le_bytes());
    out[24..32].copy_from_slice(&VADDR.to_le_bytes()); // entry (unused: wasm has its own)
    out[32..40].copy_from_slice(&(EHDR as u64).to_le_bytes()); // phoff
    out[52..54].copy_from_slice(&(EHDR as u16).to_le_bytes()); // ehsize
    out[54..56].copy_from_slice(&(PHDR as u16).to_le_bytes()); // phentsize
    out[56..58].copy_from_slice(&1u16.to_le_bytes()); // phnum

    let p = EHDR;
    out[p..p + 4].copy_from_slice(&PT_LOAD.to_le_bytes());
    out[p + 4..p + 8].copy_from_slice(&5u32.to_le_bytes()); // r-x
    out[p + 8..p + 16].copy_from_slice(&((EHDR + PHDR) as u64).to_le_bytes());
    out[p + 16..p + 24].copy_from_slice(&VADDR.to_le_bytes());
    out[p + 32..p + 40].copy_from_slice(&(module.len() as u64).to_le_bytes());
    out[p + 40..p + 48].copy_from_slice(&(module.len() as u64).to_le_bytes());
    out[p + 48..p + 56].copy_from_slice(&0x1000u64.to_le_bytes()); // align
    out
}
