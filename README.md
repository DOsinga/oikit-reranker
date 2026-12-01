# oi-kit Reranker

A Chrome extension for reranking search results using oi-kit. The current **Milestone 1** build lets the user configure an OpenAI-compatible provider and model. It sends a reduced page snapshot to the model, validates the returned declarative extraction recipe, and runs that recipe through a fixed read-only extractor. It does not inject model-generated JavaScript, rerank results, or change the page yet. See [DESIGN.md](DESIGN.md) for the product plan and [SPIKE.md](SPIKE.md) for Milestone 0 findings.

## Build and try it

Use Rust 1.95+ and the matching `wasm-bindgen` CLI:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.128 --locked
./build.sh
```

1. In `chrome://extensions`, enable Developer mode and **Load unpacked** → `dist/`.
2. Run `python3 -m http.server 8000 --bind 127.0.0.1` at the repo root and open `http://127.0.0.1:8000/extension/sample.html`.
3. Click the extension's toolbar action.
4. Enter an OpenAI-compatible chat-completions endpoint, model, and API key, then click **Save and inspect active tab**. Chrome asks for access to that provider origin.
5. The panel should display the model-extracted query and result links. The page itself remains unchanged.

## Verify

```sh
node test/wasm.mjs  # Node 22+, after ./build.sh
CHROME='/path/to/Chrome for Testing executable' node test/chrome.mjs
```

The Chrome smoke test uses a temporary profile and a loopback-only fixture server. It needs a desktop session and a recent Chrome for Testing with `Extensions.triggerAction` support (verified on 158).
