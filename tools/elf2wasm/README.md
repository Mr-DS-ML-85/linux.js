# elf2wasm

Move a program between ELF and WebAssembly — and, for a documented subset,
translate x86-64 machine code into WebAssembly that the engine runs natively.

```
elf2wasm inspect <file>             what is this file, really
elf2wasm unwrap  <elf> -o <wasm>    extract the wasm payload from an ELF container
elf2wasm wrap    <wasm> -o <elf>    put a wasm module inside an ELF64 container
elf2wasm lift    <elf> -o <wasm>    translate x86-64 (subset) into wasm
```

## Why a translator instead of a VM

linux.js runs a program when its code is WebAssembly. An x86-64 binary is not
that, so something has to bridge the gap. There are two ways:

| | how it works | cost |
|---|---|---|
| interpreter / VM | fetch, decode and dispatch every instruction at run time | 10–50× slower, and it is a VM by any honest definition |
| **translator** | rewrite the instructions into wasm *once*, then let the engine run it | native speed after a few milliseconds of translation |

`elf2wasm lift` is the second one. It is deliberately small and deliberately
loud about its limits.

## What `lift` models

| x86-64 | becomes |
|---|---|
| `rax rdi rsi rdx` | four i32 locals |
| `mov r32, imm32`, `mov r64, imm32` | `local.set` |
| `movabs r64, imm64` | `local.set` (low 32 bits: addresses are modelled as i32) |
| `lea rsi, [rip+disp32]` | `i32.const` of the target, mapped into the module's memory |
| `xor r, r` | `local.set 0` |
| `add`/`sub` `r, imm8` | `i32.add` / `i32.sub` |
| `cmp r, imm8` | nothing (flags are not modelled — and branches are refused, so it cannot matter) |
| `syscall` | `call $syscall(nr, a0, a1, a2)` — the host does the I/O |
| `nop`, `ret` | nothing, `end` |
| `exit`/`exit_group` (`rax=60`/`231`) | the function ends there |

Everything else — `jmp`, `jcc`, `call`, other registers, memory operands,
SSE, anything with a REX prefix I did not model — is **refused** with its
opcode and image offset:

```
$ elf2wasm lift /bin/true -o nope.wasm
elf2wasm: unsupported instruction 0xf3 at image offset 0x2db0: unsupported instruction
```

That refusal is the feature. A translator that guesses produces programs that
almost work, which is worse than one that says no.

## Proof

```bash
./test.sh
```

assembles a real x86-64 program with `as`/`ld`, lifts it, runs the result, and
compares what it printed:

```
— running the lifted module (native wasm, no x86 emulation)
    {"stdout":"hello from x86\n","code":0}
— checking that unsupported code is refused, not guessed
    elf2wasm: unsupported instruction 0xf3 at image offset 0x2db0: unsupported instruction
PASS
```

The host side of `syscall` is yours; that is the whole contract:

```js
const { instance } = await WebAssembly.instantiate(wasm, {
  env: {
    syscall(nr, a, b, c) {
      if (nr === 1) { stdout += decode(new Uint8Array(memory.buffer, b, c)); return c; }
      if (nr === 60) throw { exit: a };
      return -38;   // ENOSYS
    },
  },
});
```

Wire it to the same kernel view `src/elfloader.ts` already serves and a lifted
binary reads and writes the real guest filesystem.

## Container modes

`unwrap` and `wrap` are exact and round-trip: a wasm module wrapped into an ELF
and unwrapped again is byte-identical. That is how a tool can ship as one
`*.elf` file with a wasm payload, and how the loader's `parseElf` finds it.

License: MIT.
