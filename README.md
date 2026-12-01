# oi-kit Reranker

A Chrome extension for reranking search results using oi-kit. The current build is the **Milestone 0 read-only spike**: it checks the browser/oi-kit integration, not search quality or reranking. See [DESIGN.md](DESIGN.md) for the product plan and [SPIKE.md](SPIKE.md) for findings.

## Build and try it

Use Rust 1.95+ and the matching `wasm-bindgen` CLI:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked
./build.sh
```

1. In `chrome://extensions`, enable Developer mode and **Load unpacked** → `dist/`.
2. Run `python3 -m http.server 8000 --bind 127.0.0.1` at the repo root and open `http://127.0.0.1:8000/extension/sample.html`.
3. Click the extension's toolbar action. The side panel should resolve three result titles. **Replay shape on packaged sample** tests the same rule on an inert document.
4. On `http://127.0.0.1:8000/test/spa.html`, start with the toolbar action. Click **Change route** in the page, then **Inspect active tab** in the panel without reactivating the toolbar action. The results should change from fruit to berries.

## Verify

```sh
node test/wasm.mjs  # Node 22+, after ./build.sh
CHROME='/path/to/Chrome for Testing executable' node test/chrome.mjs
```

The Chrome smoke test uses a temporary profile and a loopback-only fixture server. It needs a desktop session and a recent Chrome for Testing with `Extensions.triggerAction` support (verified on 158).
