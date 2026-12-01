#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
if [ "$(wasm-bindgen --version)" != 'wasm-bindgen 0.2.128' ]; then
  echo 'Install the matching CLI: cargo install wasm-bindgen-cli --version 0.2.128 --locked' >&2
  exit 1
fi
# oi-kit's provider stack links a C archive. macOS ar cannot index WASM objects.
if [ "$(uname -s)" = Darwin ] && [ -z "${AR_wasm32_unknown_unknown:-}" ]; then
  llvm_ar="$(rustc --print sysroot)/lib/rustlib/$(rustc -vV | sed -n 's/^host: //p')/bin/llvm-ar"
  if [ ! -x "$llvm_ar" ]; then
    echo 'Install the Rust LLVM tools: rustup component add llvm-tools' >&2
    exit 1
  fi
  export AR_wasm32_unknown_unknown="$llvm_ar"
fi
cargo build --locked --release --target wasm32-unknown-unknown
mkdir -p dist/wasm
cp extension/* dist/
wasm-bindgen target/wasm32-unknown-unknown/release/oikit_reranker_spike.wasm \
  --target web --out-dir dist/wasm --out-name oikit --no-typescript
