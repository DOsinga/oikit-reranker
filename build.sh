#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
if [ "$(wasm-bindgen --version)" != 'wasm-bindgen 0.2.128' ]; then
  echo 'Install the matching CLI: cargo install wasm-bindgen-cli --version 0.2.128 --locked' >&2
  exit 1
fi
cargo build --locked --release --target wasm32-unknown-unknown
mkdir -p dist/wasm
cp extension/* dist/
wasm-bindgen target/wasm32-unknown-unknown/release/oikit_reranker_spike.wasm \
  --target web --out-dir dist/wasm --out-name oikit --no-typescript
