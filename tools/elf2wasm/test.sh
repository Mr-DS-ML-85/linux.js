#!/usr/bin/env bash
# Proof that the translator works: assemble real x86-64 machine code, lift it to
# WebAssembly, run the result, and check what it printed.
set -euo pipefail
cd "$(dirname "$0")"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "— building elf2wasm"
cargo build --release --quiet

cat > "$WORK/hello.s" <<'ASM'
.global _start
.text
_start:
    mov $1, %eax            # write
    mov $1, %edi            # stdout
    lea msg(%rip), %rsi     # buffer
    mov $len, %edx          # length
    syscall
    mov $60, %eax           # exit
    xor %edi, %edi
    syscall
msg:
    .ascii "hello from x86\n"
    len = . - msg
ASM

echo "— assembling x86-64 with as/ld"
as --64 -o "$WORK/hello.o" "$WORK/hello.s"
ld -static -nostdlib -o "$WORK/hello" "$WORK/hello.o"

echo "— inspecting the ELF"
./target/release/elf2wasm inspect "$WORK/hello" | sed 's/^/    /'

echo "— lifting to wasm"
./target/release/elf2wasm lift "$WORK/hello" -o "$WORK/hello.wasm"

echo "— running the lifted module (native wasm, no x86 emulation)"
OUT=$(
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const bytes = new Uint8Array(readFileSync(process.argv[1]));
    let memory, stdout = "", code = 0;
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: { syscall(nr, a, b, c) {
        if (nr === 1) { stdout += new TextDecoder().decode(new Uint8Array(memory.buffer, b, c)); return c; }
        if (nr === 60) throw { exit: a };
        return -38;
      } },
    });
    memory = instance.exports.memory;
    try { instance.exports._start(); } catch (e) { if (e && e.exit !== undefined) code = e.exit; else throw e; }
    console.log(JSON.stringify({ stdout, code }));
  ' "$WORK/hello.wasm"
)

echo "    $OUT"

if [ "$OUT" != '{"stdout":"hello from x86\n","code":0}' ]; then
  echo "FAIL: translated program did not behave like the original"
  exit 1
fi

echo "— checking that unsupported code is refused, not guessed"
if ./target/release/elf2wasm lift /bin/true -o "$WORK/nope.wasm" 2>"$WORK/err"; then
  echo "FAIL: /bin/true has jmp/call everywhere; it must not translate silently"
  exit 1
fi
sed 's/^/    /' "$WORK/err"

echo
echo "PASS: x86-64 → wasm translation reproduces the program's output;"
echo "      everything outside the modelled subset is refused by name and address."
