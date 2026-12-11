#!/bin/sh
# Build app/wasm/lc3.wasm (google/liblc3 v1.1.3: LC3 + LC3plus) with Apple/LLVM clang and wasm-ld.
# Needs wasm-ld on PATH (brew install lld). Unresolved libm calls become imports from "env",
# supplied by JS Math.* in app/lib/lc3.js.
set -e
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/lld/bin:$PATH"
OBJ=$(mktemp -d); trap 'rm -rf "$OBJ"' EXIT
CC="clang --target=wasm32 -O2 -nostdlib -ffreestanding -Werror=implicit-function-declaration -mbulk-memory -msimd128"

# -ffast-math so fmaxf/fminf lower to wasm instructions.
for f in vendor/liblc3/src/*.c; do
  $CC -ffast-math -Wno-macro-redefined -Ivendor/liblc3/wasm -Ivendor/liblc3/include -c "$f" -o "$OBJ/lc3_$(basename "$f" .c).o"
done
$CC -Ivendor/liblc3/include -c wasm/glue.c -o "$OBJ/glue.o"
$CC -Wl,--no-entry -Wl,--allow-undefined -Wl,--strip-all -Wl,-z,stack-size=262144 \
  -o app/wasm/lc3.wasm "$OBJ"/*.o
echo "built app/wasm/lc3.wasm ($(wc -c < app/wasm/lc3.wasm) bytes)"
