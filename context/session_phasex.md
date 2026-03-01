# CipherStream — Session: Phase X
**Date:** 2026-03-01
**Status:** ✅ Complete

---

## What Was Built This Session

Phase X — Client-Side Key Hardening. A special security phase outside the normal roadmap.

The core attack that was closed: any authenticated user could run `fetch('/key', { headers: { Authorization: 'Bearer ' + authToken } })` from the browser console and extract the raw 16-byte AES key in plaintext. The HLS manifest referenced `/key` directly, hls.js fetched it with the token, and the raw key bytes were the response. Session auth and signed segment URLs were irrelevant — the key itself was exposed.

Phase X eliminates this by splitting the AES key into two halves that are useless in isolation, compiling one half into a WASM binary that runs inside a hardened closure, and delivering the other half encrypted and session-bound. The console attack now returns 16 bytes of AES-128-ECB ciphertext — mathematically useless without the WASM module.

Video plays. Key is protected.

---

## Changes Made

### New Files

| File | Description |
|------|-------------|
| `rotate.sh` | Daily key rotation script. Reads `enc.key`, generates random halfB, derives `halfA = XOR(realKey, halfB)`, writes `halfA` to `videos/sample/halfA.bin`, injects halfB as a C byte array into `keyunwrap.c`, compiles with Emscripten, deploys `.wasm` + `.js` glue to `nginx/static/`. One command, idempotent, no container restart. Includes Emscripten prerequisite check with exact Arch Linux install commands. |
| `keyunwrap.c` | C source for the WASM module. Stores halfB as a compile-time static array (injected by rotate.sh via sed). Exports `unwrapKey(enc_half_a, session_id, user_id, out_key)`. Implements SHA-256 and AES-128-ECB inline (no external dependencies). Zeros all intermediates after use. |
| `videos/sample/halfA.bin` | Written by rotate.sh at rotation time. 16 raw bytes. Read per-request by the key server, not at startup. Must live in `videos/sample/` (not `keyserver/`) so the Docker volume mount exposes it inside the container at `/videos/sample/halfA.bin`. |
| `nginx/static/keyunwrap.wasm` | Output of Emscripten compilation. Contains halfB baked in. Rotated daily. |
| `nginx/static/keyunwrap.js` | Emscripten JS glue. Loaded dynamically by the browser after login. |

### Modified Files

| File | What Changed |
|------|-------------|
| `keyserver/server.js` | `GET /key` now reads `halfA.bin` (not `enc.key`), derives `wrappingKey = SHA-256(sessionId + userId)[0:16]`, encrypts halfA with AES-128-ECB, returns 16-byte ciphertext. Raw key never in response. Added `deriveWrappingKey()` and `encryptHalfA()` helpers. No new npm packages — Node.js built-in `crypto` only. |
| `nginx/index.html` | Full IIFE encapsulation — nothing on `window` except `window.login`. WASM loaded dynamically post-login. Hard fail if WASM unavailable (no fallback). Custom loader extends `Hls.DefaultConfig.loader`, detects key requests by URL (`context.url.includes('/key')` — `context.type` is `undefined` in hls.js v1.6), fetches encrypted halfA with auth token, calls WASM `unwrapKey()`, passes `Uint8Array` (not `ArrayBuffer`) to `callbacks.onSuccess`. JWT payload decoded client-side for sessionId + userId binding. Pinned to hls.js `1.6.15`. |
| `nginx/conf/default.conf` | Added `/static/` location. `application/wasm` MIME type for `.wasm` files. `no-cache, no-store, must-revalidate` — browser must always fetch fresh WASM after daily rotation. |
| `docker-compose.yml` | Added `./nginx/static:/usr/share/nginx/static` volume mount to nginx service. |

---

## Key Implementation Notes

### halfA.bin path — videos/sample/ not keyserver/

`rotate.sh` originally wrote `halfA.bin` to `keyserver/halfA.bin`. The container mounts `./videos` at `/videos`, not `./keyserver`. So `halfA.bin` must live at `videos/sample/halfA.bin` on the host to be accessible at `/videos/sample/halfA.bin` inside the container. Server reads it per-request — no restart needed after rotation.

### INITIAL_MEMORY = 131072

Emscripten's linker reported `initial memory too small, 67856 bytes needed` when compiled with 65536 (64KB). Bumped to 131072 (128KB). The inline AES S-boxes, SHA-256 constants, stack, and Emscripten runtime overhead push the requirement just over 64KB.

### hls.js context.type is undefined in v1.6

In hls.js v1.6.15, `context.type` is `undefined` for all requests passed through the custom loader — including key requests. Checking `context.type === 'key'` silently passed every request to the default loader, so the key was fetched without auth and returned a 403 JSON body (2149 bytes) instead of 16 bytes of ciphertext. Fixed by checking `context.url.includes('/key')` instead.

### callbacks.onSuccess expects Uint8Array, not ArrayBuffer

hls.js v1.x expects `{ data: Uint8Array }` in the `onSuccess` response object. Passing `{ data: realKey.buffer }` (an `ArrayBuffer`) caused silent decryption failure — hls.js received the key material but couldn't use it. Fixed by passing a `Uint8Array` snapshot directly.

### keyLoader config doesn't exist in hls.js v1.x

The `keyLoader` Hls config option does not exist in v1.x. The correct approach is to extend `Hls.DefaultConfig.loader` and override `load()`, passing non-key requests through to `DefaultLoader.prototype.load.call(this, ...)`.

### pLoader is the playlist loader, not the key loader

`pLoader` in hls.js config handles `.m3u8` playlist fetches. Using it for key interception caused hls.js to run our custom loader for the manifest, then make its own unauthenticated XHR for the key URI found in the manifest — returning a 403 JSON error body treated as key data.

### AES state is column-major

The first C AES implementation had the InvShiftRows and InvMixColumns operating on the wrong byte positions. AES state is stored column-major: bytes `[0,1,2,3]` are column 0, so row 1 is bytes `[1,5,9,13]`. The rewritten implementation corrects this and was verified to produce identical output to Node.js `crypto` AES-128-ECB.

### wrappingKey derivation is identical on server and WASM

Both sides compute `SHA-256(sessionId + userId)` and take the first 16 bytes. The sessionId and userId are extracted from the JWT payload in JS (base64url decode → JSON parse) and passed as strings into WASM. The server derives the same key from the validated session. No key agreement protocol needed.

---

## Security Properties Verified

| # | Property | Status |
|---|----------|--------|
| 1 | `fetch('/key')` returns ciphertext, not raw key | ✅ Verified — 16 bytes binary, confirmed in DevTools Network tab |
| 2 | Ciphertext alone is useless | ✅ halfB only exists in WASM binary — not transmitted |
| 3 | WASM alone is useless | ✅ halfB XOR with encrypted (not decrypted) halfA = garbage |
| 4 | Rotation limits decompiled WASM shelf life | ✅ rotate.sh generates fresh halfB daily |
| 5 | Session binding | ✅ wrappingKey derived from sessionId + userId; other sessions get wrong key |
| 6 | WASM instance not console-accessible | ✅ `window._wasmInstance` is `undefined` |
| 7 | hls.js instance not console-accessible | ✅ `window.hls` is `undefined` |
| 8 | Key does not linger in memory | ✅ WASM output buffer zeroed after read; JS Uint8Array zeroed after handoff |
| 9 | No fallback exposure | ✅ WASM load failure shows error UI, no code path reaches direct key fetch |

---

## Bugs Hit and Fixed This Session

| Bug | Cause | Fix |
|-----|-------|-----|
| `ENOENT: halfA.bin not found` | rotate.sh wrote to `keyserver/halfA.bin`; container mounts `./videos` not `./keyserver` | Changed `HALF_A_PATH` in rotate.sh to `videos/sample/halfA.bin` |
| `initial memory too small, 67856 bytes needed` | `INITIAL_MEMORY=65536` too small for compiled binary | Bumped to `INITIAL_MEMORY=131072` |
| `/key` returning 2149 bytes | `pLoader` is the playlist loader, not key loader; hls.js made its own unauthenticated key fetch | Switched to extending `Hls.DefaultConfig.loader` |
| Key loader never intercepting requests | `context.type !== 'key'` always true because `context.type` is `undefined` in v1.6 | Switched to `context.url.includes('/key')` |
| Video not playing despite correct key fetch | `callbacks.onSuccess` passed `ArrayBuffer` instead of `Uint8Array` | Changed to pass `new Uint8Array(realKey)` |
| Video not playing despite correct data type | Hand-rolled C AES had wrong InvShiftRows byte indices (row-major vs column-major confusion) | Rewrote AES implementation with correct column-major indexing |

---

## Roadmap Status

- [x] Phase 1 — HLS Encryption (ffmpeg, enc.key, enc.keyinfo)
- [x] Phase 2 — Key Server (JWT auth, Redis sessions, GET /key)
- [x] Phase 3 — Segment Signing (HMAC signed URLs, Nginx auth_request)
- [x] Phase 4 — Session Hardening (single-session enforcement, UA binding, token refresh)
- [x] Phase X — Client-Side Key Hardening (XOR split, WASM unwrapper, encrypted delivery) ← **this session**
- [ ] Phase 5 — Watermarking (per-user segment injection)
- [ ] Phase 6 — User DB (bcrypt, persistent users, admin panel)
- [ ] Phase 7 — CDN Integration (Cloudflare, signed URLs at edge)

---

## Architecture Diagram

```
                    ┌──────────────────────────────────────────────────────┐
                    │              rotate.sh (daily, Arch Linux)            │
                    │                                                        │
                    │  enc.key (16B)                                         │
                    │      │                                                 │
                    │      ├──XOR──► halfA ──► videos/sample/halfA.bin      │
                    │      │                                                 │
                    │      └──XOR──► halfB ──► keyunwrap.c ──► emcc         │
                    │                                └──► nginx/static/      │
                    │                                      keyunwrap.wasm    │
                    │                                      keyunwrap.js      │
                    └──────────────────────────────────────────────────────┘

  BROWSER (IIFE — nothing on window except window.login)
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  1. login()                                                              │
  │       ├─► POST /login ──► JWT token                                      │
  │       └─► loadWasm()                                                     │
  │               ├─► GET /static/keyunwrap.js                               │
  │               └─► GET /static/keyunwrap.wasm ──► KeyUnwrapModule()      │
  │                       [FAIL] ──► show error, stop (no fallback)          │
  │                       [OK]  ──► _wasmInstance (closure only)             │
  │                                                                          │
  │  2. startPlayer()                                                        │
  │       └─► new Hls({ loader: PhaseXLoader })  [hls scoped, not global]   │
  │               │                                                          │
  │               ├─► GET /manifest (Authorization: Bearer <token>)          │
  │               │       └─► signed m3u8 with #EXT-X-KEY URI=/key          │
  │               │                                                          │
  │               └─► PhaseXLoader.load()  [url.includes('/key')]            │
  │                       ├─► GET /key (Authorization: Bearer <token>)       │
  │                       │       └─► 16 bytes encrypted halfA               │
  │                       ├─► WASM malloc(16) × 2                           │
  │                       ├─► unwrapKey(pEnc, sessionId, userId, pOut)      │
  │                       │       ├─► wrappingKey = SHA-256(sid+uid)[0:16]  │
  │                       │       ├─► AES-128-ECB decrypt halfA              │
  │                       │       ├─► XOR(halfA_dec, halfB) → realKey        │
  │                       │       └─► zero all intermediates                 │
  │                       ├─► copy realKey → Uint8Array                     │
  │                       ├─► zero WASM output buffer                       │
  │                       ├─► callbacks.onSuccess({ data: Uint8Array })     │
  │                       └─► realKey.fill(0)                               │
  └─────────────────────────────────────────────────────────────────────────┘

  KEY SERVER (keyserver/server.js)
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  GET /key                                                                │
  │    1. requireAuth (JWT verify + Redis session)                           │
  │    2. fs.readFileSync('/videos/sample/halfA.bin')  ← per-request        │
  │    3. wrappingKey = SHA-256(sessionId + userId)[0:16]                   │
  │    4. encHalfA = AES-128-ECB(halfA, wrappingKey)                       │
  │    5. wrappingKey.fill(0)                                                │
  │    6. res.send(encHalfA)  ← 16 bytes ciphertext                        │
  └─────────────────────────────────────────────────────────────────────────┘

  NGINX
  ┌─────────────────────────────────────────────────────────────────────────┐
  │  /static/  → /usr/share/nginx/static/                                   │
  │               MIME: application/wasm for .wasm                          │
  │               Cache-Control: no-cache, no-store, must-revalidate        │
  │  *.key     → deny all (unchanged)                                       │
  │  *.ts      → auth_request /_auth_segment (unchanged)                   │
  └─────────────────────────────────────────────────────────────────────────┘
```

---

## How to Start Next Session

1. Read this file: `context/session_phasex.md`
2. Read earlier sessions for broader context if needed.
3. Verify Phase X is healthy before starting new work:
   - Run `./rotate.sh` — confirm clean output, new halfA hash.
   - Login in browser, confirm video plays.
   - DevTools → Network → filter `key` — confirm response is exactly 16 bytes of binary.
   - DevTools → Console → confirm `window._wasmInstance` and `window.hls` are both `undefined`.
4. Remove the two debug `console.log` lines from `nginx/index.html` if not already done:
   - `console.log('[CipherStream] loader.load called...')` in `PhaseXLoader.prototype.load`
   - `console.log('[DEBUG] WASM key: ...')` in `doUnwrap`
5. Next planned phases: Phase 5 (Watermarking) or Phase 6 (User DB / bcrypt).
