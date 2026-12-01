# oi-kit Reranker

A Chrome extension for reranking search results. The side panel runs the oi-kit agent in WebAssembly. The agent asks a user-configured OpenAI-compatible model to identify result cards in a reduced copy of the active page. A read-only tool collects their visible text and recovers the original query from an explicit results heading or a visible search field. The model ranks those cards against the query, with a default preference for comparable organic results. The side panel displays the ranked card text; the source page stays unchanged. The panel also supports follow-up chat to ask about the current cards or refine their order. It does not fetch linked pages or follow pagination. See [DESIGN.md](DESIGN.md) for the product plan and [SPIKE.md](SPIKE.md) for Milestone 0 findings.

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
4. Enter an OpenAI-compatible chat-completions endpoint, model, and API key, then click **Save and rank active tab**. Chrome asks for access to that provider origin.
5. The panel displays the detected query and ranked cards. Use **Cancel** to stop during inspection or ranking. If the query is missing or ambiguous, the panel shows the cards in page order and lets you refine them in chat. The extension sends the full detected query and visible text from every matched card in one ranking request. The configured provider’s request and response limits still apply.
6. Under **Refine these results**, ask a question or say what to prioritize. The provider receives your follow-up and the conversation so far. Follow-ups reuse the cards and the original query when available; a new ranking run or closing the panel clears the conversation.

## Verify

```sh
npm test  # Node 22+, after ./build.sh
CHROME='/path/to/Chrome for Testing executable' node test/chrome.mjs
```

The Chrome smoke test exercises the live WASM agent, including its initialization failure path. It uses a temporary profile and a loopback-only fixture server with a mock model; no live provider or credentials are needed. It needs a desktop session and a recent Chrome for Testing with `Extensions.triggerAction` support (verified on 158).
