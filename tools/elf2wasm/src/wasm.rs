//! A writer for the small amount of WebAssembly this translator needs:
//! one imported `syscall`, one exported `_start`, one memory holding the
//! program image, and a data segment.

pub fn is_module(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && &bytes[0..4] == b"\0asm"
}

fn uleb(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

fn sleb(out: &mut Vec<u8>, mut v: i64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        let done = (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0);
        out.push(if done { b } else { b | 0x80 });
        if done {
            break;
        }
    }
}

fn section(out: &mut Vec<u8>, id: u8, body: &[u8]) {
    out.push(id);
    uleb(out, body.len() as u64);
    out.extend_from_slice(body);
}

fn name(out: &mut Vec<u8>, s: &str) {
    uleb(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

/// Local indices the generated code uses for the x86-64 registers it tracks.
pub const RAX: u32 = 0;
pub const RDI: u32 = 1;
pub const RSI: u32 = 2;
pub const RDX: u32 = 3;

pub struct Code {
    body: Vec<u8>,
}

impl Code {
    pub fn new() -> Code {
        Code { body: Vec::new() }
    }
    pub fn const_i32(&mut self, v: i32) {
        self.body.push(0x41);
        sleb(&mut self.body, v as i64);
    }
    pub fn get(&mut self, local: u32) {
        self.body.push(0x20);
        uleb(&mut self.body, local as u64);
    }
    pub fn set(&mut self, local: u32) {
        self.body.push(0x21);
        uleb(&mut self.body, local as u64);
    }
    pub fn add(&mut self) {
        self.body.push(0x6a);
    }
    pub fn sub(&mut self) {
        self.body.push(0x6b);
    }
    pub fn call(&mut self, index: u32) {
        self.body.push(0x10);
        uleb(&mut self.body, index as u64);
    }
    pub fn drop(&mut self) {
        self.body.push(0x1a);
    }
    pub fn end(&mut self) {
        self.body.push(0x0b);
    }
}

/// Build a module whose `_start` runs `code`, with `image` mapped at address 0.
pub fn module(code: Code, image: &[u8]) -> Vec<u8> {
    let pages = ((image.len() as u64 + 65535) / 65536).max(1) as u32;
    let mut out = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

    // Type 0: (i32,i32,i32,i32) -> i32   (syscall)
    // Type 1: () -> ()
    let mut types = Vec::new();
    uleb(&mut types, 2);
    types.push(0x60);
    uleb(&mut types, 4);
    types.extend_from_slice(&[0x7f, 0x7f, 0x7f, 0x7f]);
    uleb(&mut types, 1);
    types.push(0x7f);
    types.push(0x60);
    uleb(&mut types, 0);
    uleb(&mut types, 0);
    section(&mut out, 1, &types);

    // Import: env.syscall (type 0)
    let mut imports = Vec::new();
    uleb(&mut imports, 1);
    name(&mut imports, "env");
    name(&mut imports, "syscall");
    imports.push(0x00);
    uleb(&mut imports, 0);
    section(&mut out, 2, &imports);

    // One function, type 1 (the translated program).
    let mut funcs = Vec::new();
    uleb(&mut funcs, 1);
    uleb(&mut funcs, 1);
    section(&mut out, 3, &funcs);

    // Memory: `pages`, no maximum.
    let mut mem = Vec::new();
    uleb(&mut mem, 1);
    mem.push(0x00);
    uleb(&mut mem, pages as u64);
    section(&mut out, 5, &mem);

    // Exports: _start (func 1), memory.
    let mut exports = Vec::new();
    uleb(&mut exports, 2);
    name(&mut exports, "_start");
    exports.push(0x00);
    uleb(&mut exports, 1);
    name(&mut exports, "memory");
    exports.push(0x02);
    uleb(&mut exports, 0);
    section(&mut out, 7, &exports);

    // Code: four i32 locals (rax, rdi, rsi, rdx) then the body.
    let mut body = Vec::new();
    uleb(&mut body, 1); // one local declaration group
    uleb(&mut body, 4); // four locals...
    body.push(0x7f); // ...all i32
    body.extend_from_slice(&code.body);
    if body.last() != Some(&0x0b) {
        body.push(0x0b); // end of function
    }

    let mut code_section = Vec::new();
    uleb(&mut code_section, 1);
    uleb(&mut code_section, body.len() as u64);
    code_section.extend_from_slice(&body);
    section(&mut out, 10, &code_section);

    // Data: the program image at offset 0 (active, memory 0).
    let mut data = Vec::new();
    uleb(&mut data, 1);
    data.push(0x00);
    data.push(0x41);
    sleb(&mut data, 0);
    data.push(0x0b);
    uleb(&mut data, image.len() as u64);
    data.extend_from_slice(image);
    section(&mut out, 11, &data);

    out
}
