# CipherStream — Session 007

**Date:** 2026-03-04
**Status:** Phase 6 complete. String obfuscation pass done and verified.

---

## What Was Built This Session

Closed the remaining Phase 6 gap: string literals in the bundle. After session_006, the WASM glue was inlined and `keyunwrap.js` was blocked, but the bundle still contained the full protocol surface as readable strings — every endpoint name, every header name, the server address, the token prefix, and the nonce carrier field. A focused attacker with DevTools and 20 minutes could reconstruct the entire auth flow from the string literals alone.

The fix: a string obfuscation pass inserted into `client/build.js` between the glue prepend and Terser. All target strings are replaced with computed expressions that evaluate to the same values at runtime but contain no readable literals. Terser receives no target strings — only function calls and `atob()` expressions it cannot statically fold.

---

## Changes Made

### `client/build.js`
Full rewrite of the build pipeline. Two new stages added.

**Stage 3a — String literal replacement:**
Target strings are replaced with computed expressions using three techniques, varied by string length and sensitivity:

- **XOR** — encodes char codes against a random per-build seed. Short strings: `/pay`, `/tip`, `/drink`, `/eat`, `/bill`, `cs2.`, `com.cs.t`, `build_ref`, `Bearer `.
- **Split/reverse** — splits into chunks, reverses each, reassembles at runtime. Medium strings: `X-Client-Trace`, `X-Drink-Token`, `Authorization`, `Content-Type`, `application/json`.
- **`atob()`** — base64 decode at runtime. Long strings: `http://100.127.209.5:3000`, the full `#EXT-X-SESSION-DATA` tag prefix.

The per-build XOR seed is random (`crypto.randomInt`), so two consecutive builds from identical source produce different bundles. This makes static diff analysis across rotations harder.

**Stage 3b — Additional transforms** for forms that escape the string-literal regex:

- **Template literal tails** — esbuild emits `` `${e}/eat` `` for `${KEY_SERVER}/eat`. Rewritten to `(e)+obfuscateXor('/eat')` so the endpoint suffix becomes computed.
- **Property access → bracket notation** — `cfg.build_ref` becomes `cfg[obfuscateXor('build_ref')]`. Property names are not string literals; they require explicit conversion to bracket notation.
- **Regex literal → dynamic `RegExp()`** — the drink token extractor used a regex literal containing `com.cs.t`. Replaced with `new RegExp(atob("...")+`'([^"]+)"')`. The raw tag name no longer appears in the bundle in any form.

**Stage 3c — Computed property key fix:**
When an obfuscated expression replaces a string used as an object property key (e.g. `{ 'Content-Type': ... }`), the naive replacement produces invalid syntax. A state-machine pass (`fixComputedPropertyKeys`) walks the source, detects obfuscated expressions in key position, and wraps them in `[brackets]`.

---

## Verified Bundle State

String audit against session_006 weakness list:

| String | Before | After |
|--------|--------|-------|
| `http://100.127.209.5:3000` | ❌ plaintext | ✅ `atob("aHR0cDovL...")` |
| `/pay` | ❌ plaintext | ✅ XOR char array |
| `/tip` | ❌ plaintext | ✅ XOR char array |
| `/drink` | ❌ plaintext | ✅ XOR char array |
| `/eat` | ❌ plaintext | ✅ XOR char array |
| `/bill` | ❌ plaintext | ✅ XOR char array |
| `X-Client-Trace` | ❌ plaintext | ✅ split/reverse chunks |
| `X-Drink-Token` | ❌ plaintext | ✅ split/reverse chunks |
| `Authorization` | ❌ plaintext | ✅ split/reverse chunks |
| `build_ref` | ❌ plaintext | ✅ XOR char array (bracket notation) |
| `com.cs.t` | ❌ plaintext | ✅ `atob(...)` inside `new RegExp()` |
| `Bearer ` | ❌ plaintext | ✅ XOR char array |
| `Content-Type` | ❌ plaintext | ✅ split/reverse chunks |
| `application/json` | ❌ plaintext | ✅ split/reverse chunks |

**Remaining visible strings (intentionally not obfuscated):**

| String | Reason left |
|--------|-------------|
| `#EXT-X-KEY:METHOD=AES-128,URI=` | HLS spec string — hls.js must parse it exactly, cannot be changed |
| `"unwrapKey"`, `"number"`, `"string"` | Emscripten `cwrap()` type names — already in the WASM binary's export table, no new information |
| Error message strings | Failure-path only, low value — leaks internal names but only on error |

None of these were left visible to mislead. They are either spec-mandated, already public, or low-value.

---

## Honest Assessment

**What changed:** A focused attacker reading the bundle can no longer reconstruct the endpoint map, header names, or server address from static analysis alone. They must execute the bundle to observe the values, which requires either running it in a real browser session or building a JS interpreter harness. Both are significantly more work than reading string literals.

**What didn't change:** The obfuscation is not cryptographic. Someone who executes the bundle in DevTools and breaks at the right fetch() call sees the resolved strings. The XOR and split/reverse techniques are recoverable in minutes by anyone who recognises the pattern. The point is raising the floor, not building a ceiling — the economics argument still applies.

**The seed rotation** (random XOR seed per build, run daily by `rotate.sh`) means the bundle looks different every morning. An attacker who reverse-engineers today's seed has to redo that work tomorrow. This is a minor but real friction multiplier on top of the WASM daily rotation already in place.

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening (WASM unwrapper)
- [x] Phase 2 — Refactor (service decomposition)
- [x] Phase 3 — Obfuscation (interface layer, cs2. token, poison path, drink token)
- [x] Phase 6 — Build Pipeline Hardening
  - [x] esbuild + Terser two-stage pipeline
  - [x] WASM glue inlined, `keyunwrap.js` blocked at Nginx
  - [x] String obfuscation pass (endpoints, headers, server URL, token prefix, nonce carrier)
  - [x] Template literal tails obfuscated
  - [x] Property accesses → computed bracket notation
  - [x] Regex literals → dynamic `RegExp()` construction
  - [x] Per-build random seed — identical source produces different bundle each run
- [ ] Phase 4 — Watermark
  - [ ] FFmpeg A/B segment variants for all demo segments
  - [ ] `watermark.js` — deterministic A/B assignment seeded from userId, stored in Redis
  - [ ] Manifest routing to correct variant per user
  - [ ] Manual identification script
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_007.md for full context. Next task is Phase 4 — watermark implementation."
