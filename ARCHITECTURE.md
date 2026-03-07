# CipherStream — Architecture Reference

> Current as of Session 010 (2026-03-07).  
> Covers all completed phases: Core Security, Phase X, Refactor, Obfuscation, Build Pipeline Hardening.  
> Phase 4 (Watermark) implementation is in progress — signal verified, wiring not yet complete.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Threat Model](#2-threat-model)
3. [Components](#3-components)
4. [Request Flow — Full End-to-End](#4-request-flow--full-end-to-end)
5. [Key Rotation and Build Pipeline](#5-key-rotation-and-build-pipeline)
6. [Security Mechanisms](#6-security-mechanisms)
   - 6.1 [cs2. Token](#61-cs2-token)
   - 6.2 [Poisoned Flow](#62-poisoned-flow)
   - 6.3 [Drink Token Dependency](#63-drink-token-dependency)
   - 6.4 [Key Unwrap — WASM](#64-key-unwrap--wasm)
   - 6.5 [Signed Segment URLs](#65-signed-segment-urls)
   - 6.6 [Redis Session Binding](#66-redis-session-binding)
   - 6.7 [String Obfuscation](#67-string-obfuscation)
7. [Interface Layer — Endpoint Reference](#7-interface-layer--endpoint-reference)
8. [Internal Services](#8-internal-services)
9. [Redis Key Layout](#9-redis-key-layout)
10. [Nginx Configuration](#10-nginx-configuration)
11. [Watermark — Current State](#11-watermark--current-state)
12. [Environment Variables](#12-environment-variables)
13. [Deployment](#13-deployment)

---

## 1. System Overview

CipherStream is an encrypted HLS video delivery system. It delivers AES-128 encrypted video segments through a multi-layer security stack designed to make piracy economically impractical and forensically traceable when it does occur.

**Core guarantees:**

- Encrypted segments cannot be decrypted without a session-bound key that is never transmitted in plaintext.
- The raw AES key is split across a server-held half and a WASM-compiled half; neither half alone is useful.
- All segment URLs are HMAC-signed and expire; yt-dlp and download managers cannot harvest URLs.
- Sessions are tied to User-Agent and expire in 30 seconds; copied tokens fail immediately on mismatch.
- The client-side protocol is obfuscated end-to-end: renamed endpoints, opaque tokens, misdirecting semantics, and mangled+obfuscated JS bundle.
- Per-user forensic watermarks identify the source of any leaked copy.

**What it does not stop:** Screen recording and camera-at-screen (analog holes). These are handled by the watermark — a leaked recording carries the leaker's identity in the pixel data.

---

## 2. Threat Model

| Attack | Status |
|--------|--------|
| yt-dlp / direct URL download | Blocked — segments encrypted, URLs signed |
| 1DM / download managers | Blocked — signed URLs, session-bound |
| `fetch('/eat')` from browser console | Returns session-bound ciphertext, not raw key |
| Copied token used from another machine | Blocked — 30s TTL, Redis session binding |
| Different User-Agent with copied token | Session killed immediately |
| Second login / credential sharing | First session killed |
| Fetching `keyunwrap.js` directly | Nginx returns 403 |
| Protocol reverse engineering | Hard — obfuscated endpoints, poisoned flow, no readable source |
| WASM reverse engineering | Hard — stripped exports, inlined glue, daily rotation limits shelf life |
| AI-assisted exploitation | Hard — obfuscated protocol, misdirecting semantics |
| Screen recording / OBS | Not stopped — analog hole |
| Camera at screen | Not stopped — analog hole |
| Identified leaked copy | Traceable — forensic watermark identifies source user |

---

## 3. Components

```
CipherStream/
├── rotate.sh                  Host-side. Daily key rotation and bundle rebuild.
│
├── keyunwrap.c                WASM source. halfB baked in at compile time by rotate.sh.
│
├── keyserver/                 Node.js + Express key server (Docker).
│   ├── server.js              Entry point — app.listen() only.
│   ├── app.js                 Express setup, CORS, requireAuth middleware, route mounting.
│   ├── config.js              All env vars read and validated at startup. Exits on missing.
│   ├── interface/
│   │   ├── routes.js          /pay /tip /drink /eat /bill /order
│   │   ├── nonce.js           Nonce generation, encoding into build_ref, extraction from X-Client-Trace.
│   │   └── poison.js          Poison path — fake cs2. token, isPoisonEnvelope detection.
│   └── services/
│       ├── session.js         createSession, validateSession, refreshSession, killSession.
│       │                      Redis client lives here exclusively. cs2. token issue/verify.
│       ├── crypto.js          deriveWrappingKey, encryptHalfA, deriveDrinkToken,
│       │                      signSegmentUrl, verifySegmentUrl.
│       ├── manifest.js        readM3u8, rewriteSegmentUrls, watermark routing hook.
│       ├── watermark.js       resolveVariant(userId, segmentName) → 'A' | 'B'. (stub — Phase 4)
│       └── users.js           findUser(username, password). In-memory, plain text. Phase 6 upgrade.
│
├── client/                    Frontend source — never served directly.
│   ├── main.js                Entry point.
│   ├── auth.js                /pay handshake, /tip login, /bill refresh loop.
│   ├── player.js              hls.js init, PhaseXLoader key interception, /drink manifest fetch.
│   ├── wasm.js                WASM loading (KeyUnwrapModule from bundle scope), unwrapKey wrapper.
│   ├── config.js              KEY_SERVER, WASM_BIN_URL, REFRESH_INTERVAL.
│   └── build.js               4-stage build pipeline → app.bundle.js.
│
├── nginx/
│   ├── conf/default.conf      Segment auth_request, static asset rules, 403 on keyunwrap.js.
│   ├── index.html             Player shell — loads hls.js from CDN + app.bundle.js.
│   └── static/
│       ├── app.bundle.js      Built output: mangled, glue inlined, strings obfuscated.
│       ├── keyunwrap.js       Build input only — Nginx returns 403 on direct access.
│       └── keyunwrap.wasm     Compiled binary with halfB baked in. Rotated daily.
│
└── videos/sample/
    ├── halfA.bin              Written by rotate.sh. Read per-request by key server.
    ├── enc.key                Never served. Blocked by Nginx.
    ├── index.m3u8
    └── seg*.ts                Encrypted HLS segments.
```

---

## 4. Request Flow — Full End-to-End

```
BROWSER
  │
  │  1. GET /pay
  │     ← fake config JSON; nonce encoded in build_ref field
  │        format: "v2.XXX.rYYY+stable" — chars at positions 3,4,5 and 8,9,10 are the nonce
  │
  │  2. POST /tip  { username, password }
  │     header: X-Client-Trace: <base64(reverse(nonce))>
  │     ← cs2. token (opaque AES-256-GCM envelope) + sessionId
  │
  │     [wrong/missing nonce → poison path: fake cs2. token returned,
  │      looks valid, no Redis session, all subsequent calls silently fail]
  │
  │  3. GET /drink  Authorization: Bearer <cs2. token>
  │     ← m3u8 manifest with #EXT-X-SESSION-DATA tag containing drink token
  │        tag is ignored by hls.js; client must extract it
  │
  │  4. GET /eat  Authorization: Bearer <cs2. token>
  │     header: X-Drink-Token: <32-char hex>
  │     ← 16 bytes AES-128-ECB encrypted halfA  (NOT the raw key)
  │
  │     [missing/wrong drink token → 16 random bytes, HTTP 200, no error]
  │
  │  5. GET /menu/*.ts?uid=...&exp=...&sig=...
  │     ← Nginx auth_request → GET /order → 200 or 403
  │     ← .ts segment served or blocked
  │
  │  6. POST /bill  (every 25s)
  │     ← new cs2. token + new sessionId

WASM (runs in browser after step 4):
  unwrapKey(encHalfA, sessionId, userId)
    → wrappingKey = SHA-256(sessionId + userId)[0:16]
    → halfA = AES-128-ECB-decrypt(encHalfA, wrappingKey)
    → realKey = XOR(halfA, halfB)   ← halfB baked into WASM at compile time
    → zero all intermediates
    → return realKey to hls.js

KEY SERVER (GET /eat):
  1. requireAuth — validate cs2. token, check Redis session
  2. validate X-Drink-Token: HMAC-SHA256(sessionId, URL_SIGNING_SECRET)[0:16]
  3. read halfA from videos/sample/halfA.bin
  4. wrappingKey = SHA-256(sessionId + userId)[0:16]
  5. encHalfA = AES-128-ECB(halfA, wrappingKey)
  6. return 16 bytes ciphertext
```

---

## 5. Key Rotation and Build Pipeline

`rotate.sh` runs daily on the host (Arch Linux). No container restart needed.

```
rotate.sh
  ├── reads enc.key (16B — the real AES key used to encrypt video segments)
  ├── generates random halfB (16B)
  ├── derives halfA = XOR(enc.key, halfB)
  ├── writes halfA → videos/sample/halfA.bin
  ├── injects halfB as C byte array into keyunwrap.c via sed
  ├── emcc keyunwrap.c → keyunwrap.js + keyunwrap.wasm
  ├── wasm-opt (strip debug sections)
  └── client/build.js → nginx/static/app.bundle.js

BUILD PIPELINE (client/build.js):
  Stage 1 — esbuild
    Bundles main.js + all imports into flat IIFE.
    Resolves ES modules, tree-shakes dead code.

  Stage 2 — Glue prepend
    Reads keyunwrap.js from disk.
    Prepends it inside the outer IIFE — KeyUnwrapModule in scope, never fetchable separately.

  Stage 3a — String obfuscation
    All protocol-sensitive string literals replaced with computed runtime expressions.
    Three techniques, varied by string length:
      XOR char arrays     — /pay /tip /drink /eat /bill  cs2.  com.cs.t  build_ref  Bearer
      Split/reverse chunks — Authorization  X-Client-Trace  X-Drink-Token  Content-Type  application/json
      atob()              — server URL, #EXT-X-SESSION-DATA tag prefix
    Template literal tails rewritten to concatenation with obfuscated suffix.
    Property accesses (.build_ref) converted to computed bracket notation.
    Regex literals with protocol strings converted to dynamic RegExp().
    Per-build random XOR seed — identical source produces different bundle on each rotate.sh run.

  Stage 3b — Computed property key fix
    State-machine pass wraps obfuscated expressions in object key position with [brackets].

  Stage 4 — Terser
    Mangles entire combined source as one unit.
    KeyUnwrapModule → single char var.
    All internal names mangled.
    Reserved: login (HTML onclick), Hls (CDN global).
    Receives no target string literals — only runtime-evaluated expressions.
```

---

## 6. Security Mechanisms

### 6.1 cs2. Token

Tokens are a single opaque blob: `cs2.` prefix followed by base64-encoded AES-256-GCM encrypted envelope. No dots inside. Standard JWT decoders produce nothing useful. `atob()` from the console produces binary garbage.

Internally the envelope contains real claims in single-character field names (`u` userId, `s` sessionId, `x` expiry) plus several randomly generated garbage fields with plausible-looking values. Encrypted with a key derived from `TOKEN_SECRET`. Only the server can open it.

TTL: 30 seconds. Silent refresh via `/bill` every 25 seconds.

### 6.2 Poisoned Flow

Before login the client fetches `/pay` — returns plausible-looking JSON (fake feature flags, fake app settings). A nonce is encoded in the `build_ref` field: `"v2.XXX.rYYY+stable"` — chars at positions 3,4,5 and 8,9,10 form the nonce.

The login request (`/tip`) must include the nonce transformed as: `base64(reverse(nonce))`, passed in `X-Client-Trace` — a header that looks like telemetry.

Wrong or missing nonce → interface layer routes to poison path. Poison path returns a structurally valid cs2. token with no real Redis session. Every subsequent authenticated endpoint returns 403 or garbage bytes with no error. The attacker debugs the wrong thing.

### 6.3 Drink Token Dependency

After login, the manifest response (`/drink`) contains a hidden value in a standard HLS tag:

```
#EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="<32-char hex>"
```

hls.js ignores this tag. The client must extract it and include it in every `/eat` request as `X-Drink-Token`.

Missing or wrong value → `/eat` returns 16 random bytes, HTTP 200. WASM receives garbage, produces a garbage key. Video silently fails to decrypt. No error at any layer.

Drink token derivation: `HMAC-SHA256(sessionId, URL_SIGNING_SECRET)[0:16]`.

### 6.4 Key Unwrap — WASM

The AES-128 key used to encrypt video segments (`enc.key`) is never transmitted. It is split:

- **halfA** — stored in `videos/sample/halfA.bin`, read per-request by the key server.
- **halfB** — baked into `keyunwrap.wasm` at compile time by `rotate.sh`. Rotated daily.

The server encrypts halfA with a session-bound wrapping key before sending it. The WASM decrypts it and XORs with halfB to reconstruct the real key. The real key is handed directly to hls.js and zeroed immediately after.

Neither half alone is useful. The server never transmits a plaintext key. The WASM binary rotates daily, limiting the shelf life of any decompiled copy.

### 6.5 Signed Segment URLs

All `.ts` segment URLs carry three query parameters: `uid`, `exp`, `sig`.

`sig = HMAC-SHA256(userId + ":" + exp + ":" + filename, URL_SIGNING_SECRET)`

On every segment request, Nginx fires an `auth_request` to `/order` (internal only). The key server parses the full URI, verifies the HMAC with `crypto.timingSafeEqual`, checks expiry. 200 → Nginx serves the file. 403 → request blocked.

Signed URL TTL: 1 hour (covers full VOD playback duration). Segments without valid signed params return 403.

### 6.6 Redis Session Binding

On login, `createSession()`:
- Kills any existing session for the same userId (concurrent session enforcement).
- Generates a new `sessionId`.
- Writes two Redis keys with 35s TTL.

On every authenticated request, `validateSession()`:
- Checks `cipherstr:session:{sessionId}` exists.
- Validates User-Agent matches the stored value exactly.
- Mismatch → session killed immediately, returns 403.

On `/bill` (every 25s), `refreshSession()`:
- Deletes old session keys.
- Calls `createSession()` — new sessionId, reset TTL.
- Returns new cs2. token.

### 6.7 String Obfuscation

All protocol-sensitive string literals are replaced at build time with computed expressions that resolve to the correct values at runtime. Terser receives no target string literals. See [Section 5](#5-key-rotation-and-build-pipeline) for the full technique breakdown.

The per-build random XOR seed means the bundle looks different on every `rotate.sh` run. An attacker who reverse-engineers today's seed must redo that work after the next rotation.

---

## 7. Interface Layer — Endpoint Reference

The interface layer translates between the obfuscated external API and the clean internal services. Route handlers contain no business logic.

| External | Internal meaning | Notes |
|----------|-----------------|-------|
| `GET /pay` | Nonce generation | Returns fake config JSON; nonce encoded in `build_ref` |
| `POST /tip` | Login | Extracts nonce from `X-Client-Trace`; valid → real session; invalid → poison path |
| `GET /drink` | Manifest | Requires auth; injects drink token into `#EXT-X-SESSION-DATA` tag |
| `GET /eat` | Encrypted halfA delivery | Requires auth + valid `X-Drink-Token`; wrong token → 16 random bytes |
| `POST /bill` | Token refresh | Issues new cs2. token + new sessionId |
| `GET /order` | Segment URL validation | Nginx `auth_request` only — never called by browser |
| `GET /menu/*.ts` | Segment serving | Nginx serves after `/order` returns 200 |

---

## 8. Internal Services

| Service | Responsibility |
|---------|---------------|
| `session.js` | Redis client. createSession, validateSession, refreshSession, killSession. cs2. token issue/verify. Nonce lifecycle. |
| `crypto.js` | deriveWrappingKey, encryptHalfA, deriveDrinkToken, signSegmentUrl, verifySegmentUrl. Pure crypto, no I/O. |
| `manifest.js` | readM3u8, rewriteSegmentUrls with signed params, watermark routing hook via `watermark.resolveVariant()`. |
| `watermark.js` | `resolveVariant(userId, segmentName) → 'A' \| 'B'`. Currently a stub returning null (base segment). Phase 4 fills this in with no changes required elsewhere. |
| `users.js` | `findUser(username, password)`. In-memory store, plain text passwords. Replace with bcrypt + DB before any real users. |

---

## 9. Redis Key Layout

All keys under `cipherstr:` prefix, stored in Redis DB index 1.

| Key | Value | TTL |
|-----|-------|-----|
| `cipherstr:session:{sessionId}` | `{ userId, username, userAgent, issuedAt }` | 35s |
| `cipherstr:user-session:{userId}` | `sessionId` | 35s |
| `cipherstr:nonce:{nonce}` | `"1"` | 120s |
| `cipherstr:watermark:{userId}` | `{ seg000: 'A', seg001: 'B', ... }` | persistent |

---

## 10. Nginx Configuration

```
/pay, /tip, /drink, /eat, /bill, /order
  → proxy_pass keyserver:3000

/menu/
  → auth_request /_auth_segment before serving any .ts file

/_auth_segment (internal)
  → proxy_pass keyserver:3000/order
  → passes full original URI as X-URI header

/static/
  → serve app.bundle.js + keyunwrap.wasm
  → Cache-Control: no-cache, no-store, must-revalidate
  → application/wasm MIME type for .wasm

/static/keyunwrap.js
  → deny all; return 403
  (file exists on disk as build input; never served)

*.key
  → deny all; return 403
```

---

## 11. Watermark — Completed State (Phase 4)

**Signal:** Sine wave spatial pattern applied via FFmpeg `geq` filter. Magnitude ±3 luma (perceptually invisible at 1080p source).

- Variant A: `geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)'`
- Variant B: `geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)'`

**Verified to survive:** H.264 full CRF range, H.265, VP9, resolution downscaling to 480p, OBS screen recording at CRF 23. Phase-aware detection survives crop attacks up to 20%.

**Detection:** `waterpark/detect_variant.py` — scale-aware, takes `ORIGINAL_WIDTH` as a parameter to correct for downscaling. Two-pass approach locks phase on the strongest frame, then scores all frames coherently.

**Architectural decision:** No visible overlay. A visible overlay gives a pirate a reason to crop, which shifts the sine wave phase and breaks detection. Without it, pirates redistribute the full frame; detection works perfectly.

### Database Schema

```sql
CREATE TABLE watermark_sequences (
    vendor_id   VARCHAR NOT NULL,
    user_id     VARCHAR NOT NULL,
    sequence    TEXT NOT NULL UNIQUE,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (vendor_id, user_id)
);
```

- **Sequence format:** String of 3600 characters, each `A` or `B`. e.g. `ABBABABBA...`
- **Sequence length:** 3600 hardcoded — covers 10 hours at 10s segments.
- **Uniqueness:** Globally unique across the entire table — no two users anywhere share a sequence.
- **Generation:** Random, not HMAC-deterministic. Checked against all existing sequences before insert.

### Implementation

| Component | File | Status |
|-----------|------|--------|
| Variant generation | `generate_variants.sh` | ✅ Standalone script, produces `videos/sample/variants/A/` and `videos/sample/variants/B/` |
| Watermark resolver | `keyserver/services/watermark.js` | ✅ Full implementation, queries Postgres for sequence |
| DB pool | `keyserver/services/db.js` | ✅ Single `pg` pool instance |
| Token field | `keyserver/services/session.js` | ✅ `v` field added to cs2. envelope |
| User records | `keyserver/services/users.js` | ✅ All users have `vendor_id: 'Ciphershala'` (demo) |
| Manifest call site | `keyserver/services/manifest.js` | ✅ Updated to pass `(vendorId, userId, segmentName)` |
| Routes | `keyserver/interface/routes.js` | ✅ `/tip`, `/drink`, `/bill` updated with vendor_id |
| Identification CLI | `waterpark/identify.py` | ✅ Detects sequence, matches against DB, outputs user info |

> **DEMO:** The demo uses an in-memory user store (`users.js`) with plain text passwords. `identify.py` looks up usernames from this same store. In production (Phase 6+), both would query a real PostgreSQL user table with bcrypt password hashes.

> **DEMO:** All demo accounts are under vendor `Ciphershala`. In production, `vendor_id` flows from the signed iframe URL at session creation and is packed into the cs2. token by the platform layer.

---

## 12. Environment Variables

All validated at startup in `keyserver/config.js`. Process exits immediately on any missing required variable.

| Variable | Required | Purpose |
|----------|----------|---------|
| `TOKEN_SECRET` | ✅ | cs2. token encryption key (AES-256-GCM) |
| `URL_SIGNING_SECRET` | ✅ | Segment URL HMAC key; drink token derivation |
| `DATABASE_URL` | ✅ | PostgreSQL connection string for watermark sequences |
| `REDIS_URL` | ✅ | Redis connection string (DB index 1) |
| `SEGMENT_BASE_URL` | ✅ | Base URL prepended to rewritten segment URLs in manifest |
| `KEY_SERVER_URL` | ✅ | Key server URL rewritten into `#EXT-X-KEY` URI in manifest |
| `PORT` | optional | Key server port (default: 3000) |

---

## 13. Deployment

**Local (homelab):**
```bash
docker compose up -d
# open http://localhost:8080
```

**Key rotation (run daily):**
```bash
./rotate.sh
# No container restart needed.
```

**Frontend rebuild (after any client/ source change):**
```bash
cd client && npm install && npm run build
# Outputs nginx/static/app.bundle.js
# rotate.sh calls this automatically.
```

**Encrypting a video:**
```bash
openssl rand 16 > videos/sample/enc.key
echo "http://localhost:3000/eat" > videos/sample/enc.keyinfo
echo "videos/sample/enc.key" >> videos/sample/enc.keyinfo
ffmpeg -i input.mp4 -c:v libx264 -c:a aac \
  -hls_time 10 \
  -hls_key_info_file videos/sample/enc.keyinfo \
  -hls_segment_filename "videos/sample/seg%03d.ts" \
  videos/sample/index.m3u8
```

**Generating watermark variants (after encrypting):**
```bash
for seg in videos/sample/seg*.ts; do
  base="${seg%.ts}"
  ffmpeg -i "$seg" -vf "eq=brightness=0.01" "${base}_A.ts"
  cp "$seg" "${base}_B.ts"
done
```

**Requirements:** Docker, Docker Compose, FFmpeg, Emscripten, Node.js, binaryen (`wasm-opt`).

---

*CipherStream — Copyright (c) 2026. All Rights Reserved.*
