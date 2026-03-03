# CipherStream — Session 006

**Date:** 2026-03-04
**Status:** Build pipeline hardened. keyunwrap.js no longer fetchable.

---

## What Was Built This Session

Closed the gap where `keyunwrap.js` (Emscripten glue) was sitting as a separately fetchable file at `/static/keyunwrap.js`. Anyone who fetched it got readable source revealing `KeyUnwrapModule`, all export names, the WASM locator, and enough context to load the WASM binary in isolation and reconstruct the unwrap flow.

The fix: esbuild + Terser two-stage pipeline that inlines the glue into the mangled bundle. The file still exists on disk (rotate.sh still generates it) but Nginx now returns 403 on direct access. Only the `.wasm` binary is served separately.

---

## Changes Made

### `client/package.json`
- Added `esbuild ^0.20.2`
- Version bumped to 3.0.0
- `terser` retained

### `client/build.js`
- **Stage 1 — esbuild:** Bundles `main.js` and all imports into a single flat IIFE. Resolves ES module imports, tree-shakes unused exports, outputs clean JS. `minify: false` — Terser handles that.
- **Stage 2 — Glue prepend:** Reads `keyunwrap.js` from disk, strips any `use strict` header, prepends it inside the outer IIFE so `KeyUnwrapModule` is in scope for the esbuild output.
- **Stage 3 — Terser:** Mangles the entire combined source as one unit. `toplevel: true` — `KeyUnwrapModule` and all internal names become single characters. Only `login` (HTML onclick) and `Hls` (CDN global) are reserved.
- Old build.js used manual regex stripping of `import`/`export` statements — fragile and unnecessary. esbuild handles module resolution properly.

### `client/wasm.js`
- Removed the runtime `<script>` tag that fetched `keyunwrap.js` from `/static/keyunwrap.js`
- `loadWasm()` now calls `KeyUnwrapModule()` directly — expected to be in bundle scope
- Throws immediately if `KeyUnwrapModule` is not a function (corrupt bundle guard)

### `client/config.js`
- Removed `WASM_JS_URL` constant — nothing fetches that file at runtime anymore

### `nginx/conf/default.conf`
- Added `location = /static/keyunwrap.js { deny all; return 403; }` before the general `/static/` block
- The `.wasm` binary is still served — the inlined glue fetches it at runtime via `locateFile()`

---

## What the Bundle Looks Like Now

The output `app.bundle.js` (verified from browser DevTools):
- `KeyUnwrapModule` mangled to a single-char variable
- No runtime fetch of `keyunwrap.js` anywhere in the source
- Endpoint names (`/pay`, `/tip`, `/drink`, `/eat`, `/bill`) still visible as string literals — Terser cannot mangle strings
- `KEY_SERVER` URL still plaintext — 8 occurrences
- Nonce extraction positions (`3,4,5,8,9,10`) readable
- Header names (`X-Client-Trace`, `X-Drink-Token`) readable

---

## Honest Assessment

**Better than before.** The WASM internals (halfB, key derivation, AES/SHA256) are genuinely opaque. Getting actual key material requires real reversing work on the binary.

**Not hard enough to stop a focused attacker.** The auth flow is reconstructible in ~20 minutes from the bundle: map the endpoint sequence, reimplement nonce encoding, replay manually. The WASM prevents raw key extraction but an attacker can feed encrypted halfA into a patched browser session and let the WASM do the work.

The economics argument holds for low-skill pirates. A focused attacker with devtools and 20 minutes can understand the protocol. String obfuscation is the next hardening step.

---

## Remaining Weakness — Next Session

String literals survive Terser untouched. The attack surface in the current bundle:

| String | Risk |
|--------|------|
| `http://100.127.209.5:3000` | Server address — 8 occurrences |
| `/pay`, `/tip`, `/drink`, `/eat`, `/bill` | Full endpoint map readable |
| `X-Client-Trace`, `X-Drink-Token` | Header names visible |
| `com.cs.t` | Drink token DATA-ID visible |
| `3,4,5,8,9,10` positions | Nonce extraction algorithm readable |
| `build_ref` | Nonce carrier field name visible |

**Fix (next session):** Build-time string obfuscation pass — split strings into computed expressions before Terser runs. Terser won't fold runtime string concatenation back to literals. Nonce positions should be computed from a build-time seed, not hardcoded.

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening (WASM unwrapper)
- [x] Phase 2 — Refactor (service decomposition)
- [x] Phase 3 — Obfuscation (interface layer, cs2. token, poison path, drink token)
- [x] Phase 6 (partial) — Build pipeline hardening (esbuild + Terser, glue inlined, keyunwrap.js blocked)
- [ ] Phase 6 (next) — String obfuscation pass in build pipeline
- [ ] Phase 4 — Watermark
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_006.md for full context. Next task is string obfuscation in the build pipeline — endpoint names, header names, KEY_SERVER URL, and nonce positions should not be readable as literals in the bundle."
