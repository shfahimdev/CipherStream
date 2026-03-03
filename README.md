# CipherStream

Encrypted HLS video delivery with forensic watermarking.
Built for Bangladeshi edtech platforms losing revenue to piracy.

---

## What CipherStream Is

CipherStream is an encrypted HLS video delivery system built for edtech platforms losing revenue to piracy. It makes video content economically impractical to pirate at scale, and forensically traceable when piracy does occur.

Built for Bangladeshi edtech. Designed to replace Vimeo for platforms where content security is existential.

---

## Threat Model

| Attack | Status |
|--------|--------|
| yt-dlp / direct URL download | Blocked — segments encrypted |
| 1DM / download managers | Blocked — signed URLs, session bound |
| fetch('/eat') from console | Blocked — returns session-bound ciphertext |
| Copied token used elsewhere | Blocked — 30s TTL, Redis session binding |
| Different User-Agent with copied token | Blocked — session killed immediately |
| Second login / credential sharing | Blocked — first session killed |
| Protocol reverse engineering | Hard — fake endpoints, poisoned flow, no readable source |
| WASM reverse engineering | Hard — stripped exports, inlined glue, daily rotation limits shelf life |
| AI-assisted exploitation | Hard — obfuscated protocol, misdirecting semantics, hallucination-inducing flow |
| Screen recording / OBS | Not stopped — analog hole, unsolvable |
| Camera at screen | Not stopped — analog hole, unsolvable |
| Identified leaked copy | Traceable — forensic watermark identifies source user |

---

## Architecture

```
rotate.sh (daily, Arch Linux)
  enc.key (16B)
    ├── XOR → halfA → videos/sample/halfA.bin
    └── XOR → halfB → keyunwrap.c → emcc → wasm-opt
                          └── nginx/static/ (glue inlined into app.bundle.js)

BROWSER (app.bundle.js — minified, mangled, WASM glue inlined, unreadable)
  1. GET /pay        → fake config response, nonce encoded in build_ref field
  2. POST /tip       → login, nonce in X-Client-Trace header
                       wrong nonce → poisoned token, looks valid, fails silently downstream
                       right nonce → real token (cs2. opaque blob)
  3. GET /drink      → manifest, signed segment URLs
                       response contains hidden drink token required for /eat
  4. GET /eat        → encrypted halfA
                       missing drink token → 16 random bytes, HTTP 200, no error
                       WASM unwraps → realKey → hls.js
  5. GET /menu/*.ts  → Nginx auth_request → /order → serve or 403
  6. POST /bill      → token refresh, every 25s

INTERFACE LAYER (thin, edge only — translation between external and internal)
  /pay    → generate nonce, encode in fake config build_ref field
  /tip    → extract nonce from X-Client-Trace header
              valid   → auth service → real cs2. token + sessionId + userId
              invalid → poison path → fake cs2. token (valid shape, no real session)
  /drink  → manifest service → inject drink token into #EXT-X-SESSION-DATA tag
  /eat    → validate X-Drink-Token → crypto service → encrypted halfA
              missing/wrong drink token → 16 random bytes, HTTP 200
  /bill   → session service → new token + new sessionId
  /order  → segment URL validation (Nginx auth_request only, never called by browser)

INTERNAL SERVICES
  session.js   → create, validate, refresh, kill. Redis only touched here. cs2. token issue/verify.
  crypto.js    → wrapping key derivation, halfA encryption, drink token derivation, URL signing/verification.
  manifest.js  → read m3u8, rewrite segment URLs, watermark routing decision.
  watermark.js → resolveVariant(userId, segmentName) → A or B (stub — Phase 4).
  users.js     → user lookup.
  config.js    → all env vars validated at startup, process exits on missing.

NGINX
  /menu/       → auth_request /order before serving any .ts file
  /static/     → serve bundle + WASM binary, no-cache, no-store
  *.key        → deny all

REDIS
  cipherstr:session:{sessionId}    → { userId, username, userAgent, issuedAt }  TTL 35s
  cipherstr:user-session:{userId}  → sessionId                                  TTL 35s
  cipherstr:nonce:{nonce}          → "1"                                         TTL 120s
  cipherstr:watermark:{userId}     → { seg000: 'A', seg001: 'B', ... }          persistent
```

### Token Shape

Tokens travel as a single opaque blob — `cs2.` prefix followed by a base64-encoded AES-256-GCM encrypted envelope. No dots inside. No three-part JWT structure. Standard JWT decoders produce nothing useful. `atob()` from the console produces binary garbage.

Internally the envelope contains real claims in single-character field names (`u` for userId, `s` for sessionId, `x` for expiry) plus five or six garbage fields with plausible-looking values that are randomly generated per issuance. The envelope is encrypted with a key derived from `TOKEN_SECRET`. Only the server can open it.

### Poisoned Flow

Before login the client fetches `/pay` — a fake config endpoint that returns plausible-looking JSON (fake feature flags, fake app settings). A nonce is encoded non-obviously inside the response — embedded in the `build_ref` field at specific character positions: `"v2.XXX.rYYY+stable"` where chars at positions 3,4,5 and 8,9,10 form the nonce.

The login request (`/tip`) must include the nonce transformed in a specific way, passed in `X-Client-Trace` — a header that looks like telemetry instrumentation. Transformation: reverse the nonce, base64-encode it.

If the nonce is absent or wrong, the interface layer routes to the poison path. The poison path returns a token that passes structural validation but has no real Redis session. Any authenticated endpoint returns 403 or garbage bytes. The client receives a valid-looking session and a video that silently fails to decrypt. No error is returned at any step. The attacker debugs the wrong thing.

### Drink Token Dependency

After login, the client fetches `/drink` (the manifest). The response contains a hidden value embedded as a standard-looking HLS tag:

```
#EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="<32-char hex>"
```

This tag is ignored by hls.js. The client must extract it and include it in every `/eat` request as `X-Drink-Token`. Missing or wrong value at `/eat` → 16 random bytes returned, HTTP 200, no error at any layer. The WASM module receives garbage and produces a garbage key. The video silently fails to decrypt.

### Key Unwrap Flow

```
Server (GET /eat):
  1. requireAuth — validate cs2. token, check Redis session
  2. validate X-Drink-Token: HMAC-SHA256(sessionId, URL_SIGNING_SECRET)[0:16]
  3. read halfA from videos/sample/halfA.bin
  4. wrappingKey = SHA-256(sessionId + userId)[0:16]
  5. encHalfA = AES-128-ECB(halfA, wrappingKey)
  6. return 16 bytes ciphertext

WASM (client):
  1. unwrapKey(encHalfA, sessionId, userId)
  2. wrappingKey = SHA-256(sessionId + userId)[0:16]
  3. halfA = AES-128-ECB-decrypt(encHalfA, wrappingKey)
  4. realKey = XOR(halfA, halfB)   ← halfB baked into WASM at compile time
  5. zero all intermediates
  6. return realKey to hls.js
```

### Watermark Flow

```
rotate.sh generates two variants of each segment:
  seg000_A.ts  ← brightness nudge applied via FFmpeg filter
  seg000_B.ts  ← unmodified

On first manifest request per user:
  watermark.js generates deterministic A/B assignment seeded from userId
  assignment stored in Redis: cipherstr:watermark:{userId}

manifest.js rewrites segment URLs to correct variant per user:
  resolveVariant('u001', 'seg000') → 'seg000_A'
  resolveVariant('u001', 'seg001') → 'seg001_B'
  ...

Identification:
  leaked copy → extract which segments are A variants
  pattern → lookup Redis assignment store → source user identified
```

---

## Project Structure

```
CipherStream/
├── README.md
├── docker-compose.yml
├── rotate.sh                        ← orchestration: split_key.py + emcc + wasm-opt + bundle rebuild
│
├── keyserver/
│   ├── Dockerfile
│   ├── server.js                    ← entry point, app.listen() only
│   ├── app.js                       ← Express setup, middleware, mount interface layer
│   ├── config.js                    ← all env vars read and validated at startup
│   │
│   ├── interface/
│   │   ├── routes.js                ← /pay /tip /drink /eat /bill /order
│   │   ├── nonce.js                 ← nonce generation, encoding into build_ref, extraction from X-Client-Trace
│   │   └── poison.js                ← poison path: fake cs2. token generation, isPoisonEnvelope detection
│   │
│   └── services/
│       ├── session.js               ← createSession, validateSession, refreshSession, killSession, cs2. token issue/verify, nonce lifecycle
│       ├── crypto.js                ← deriveWrappingKey, encryptHalfA, deriveDrinkToken, signSegmentUrl, verifySegmentUrl
│       ├── manifest.js              ← readM3u8, rewriteSegmentUrls, watermark routing hook
│       ├── watermark.js             ← resolveVariant(userId, segmentName) → 'A' | 'B' (stub)
│       └── users.js                 ← findUser(username, password)
│
├── keyunwrap.c                      ← WASM source, halfB injected by rotate.sh at compile time
│
├── nginx/
│   ├── conf/default.conf
│   ├── index.html                   ← shell only, loads hls.js from CDN + app.bundle.js
│   └── static/
│       ├── app.bundle.js            ← built output: minified, mangled, WASM glue inlined
│       └── keyunwrap.wasm           ← compiled binary, halfB baked in, stripped, rotated daily
│
├── client/                          ← frontend source, never served directly
│   ├── config.js                    ← KEY_SERVER, WASM URLs, REFRESH_INTERVAL
│   ├── auth.js                      ← /pay handshake, /tip login, /bill refresh loop
│   ├── player.js                    ← hls.js init, PhaseXLoader key interception, /drink manifest fetch
│   ├── wasm.js                      ← WASM loading, unwrapKey wrapper, memory zeroing
│   ├── main.js                      ← entry point, wires auth + wasm + player
│   ├── build.js                     ← Terser bundler: inline glue + minify + mangle → app.bundle.js
│   └── package.json
│
├── scripts/
│   └── split_key.py                 ← reads enc.key, generates halfB, derives halfA, verifies XOR
│
└── videos/
    └── sample/
        ├── halfA.bin                ← written by rotate.sh, read per-request by key server
        ├── enc.key                  ← never served, blocked by Nginx
        ├── enc.keyinfo              ← points key URI to /eat
        ├── index.m3u8
        ├── seg000_A.ts              ← A variant (brightness nudge)
        ├── seg000_B.ts              ← B variant (unmodified)
        └── ...
```

---

## Phases

### ✅ Phase 1 — Core Security
HLS encryption, JWT auth, Redis sessions, signed segment URLs, client-side key hardening. Complete and verified.

Verified against: yt-dlp, 1DM, direct URL download, fetch('/eat') from console, copied token, UA mismatch, credential sharing.

### ✅ Phase X — Client-Side Key Hardening
XOR key split, WASM unwrapper with inline SHA-256 and AES-128-ECB, session-bound encrypted delivery. `fetch('/eat')` returns ciphertext. Raw key never transmitted.

### ✅ Phase 2 — Refactor
Clean separation of concerns. Monolithic `server.js` decomposed into `config.js`, `app.js`, and `services/`. No business logic in route handlers. Redis only in `session.js`. Crypto only in `crypto.js`. All env vars validated at startup.

### ✅ Phase 3 — Obfuscation
Interface layer on top of clean internal services. Restaurant endpoints (`/pay /tip /drink /eat /bill /order /menu`). Opaque `cs2.` token (AES-256-GCM encrypted envelope, single-char field names, garbage fields). Nonce encoded in `/pay` response `build_ref` field, extracted from `X-Client-Trace` in `/tip`. Poison path on nonce failure — valid-looking token, silent decryption failure downstream. Drink token dependency between `/drink` and `/eat`. `client/` source split into five modules. Terser + mangling build → `app.bundle.js`. WASM debug sections stripped via `wasm-opt`. Emscripten glue inlined into bundle — no separately fetchable `keyunwrap.js`.

### 🔲 Phase 4 — Watermark
Generate A and B variants for all demo segments using FFmpeg brightness filter. Implement `watermark.js` — deterministic A/B assignment seeded from userId, stored in Redis. Manifest service routes to correct variant per user. Manual identification script — given a suspected leaked file, extract A/B pattern, compare against Redis assignment store, output source user.

### 🔲 Phase 5 — Pitch
Working end-to-end demo. yt-dlp fails live. Leaked copy identified live. Hulkenstein.

---

## Future

What gets built after the first customer and funding depends on what they actually need.

**Platform hardening** — bcrypt passwords, real database, rate limiting on login, proper secrets management out of docker-compose.yml.

**Watermark production** — frequency domain watermarking that survives re-encoding and screen recording. Automated identification tool replacing manual script.

**Infrastructure** — Cloudflare R2 for segments, Cloudflare Workers for edge segment validation, Hetzner for origin servers. Cloudflare Tunnel, no open ports on origin.

**Obfuscation depth** — dead code injection in WASM, anti-debugging, versioned WASM URLs for CDN cache correctness after daily rotation.

**Multi-tenant** — separate keys, signing secrets, and user stores per client. Admin dashboard per tenant.

**Response poisoning** — fake key on auth failure returns HTTP 200 with garbage bytes. Segment poisoning on invalid signatures serves valid-looking container with garbage payload. Honeypot URLs in manifest for anomalous sessions.

**Scale** — Redis Cluster, manifest caching per session, split key server into discrete auth and streaming services if multi-tenant load warrants it.

---

## Running Locally

```bash
git clone <repo-url>
cd CipherStream
docker compose up -d
# open http://localhost:8080
```

Requirements: Docker, Docker Compose, FFmpeg, Emscripten, Node.js, binaryen (`wasm-opt`)

---

## Building the Frontend Bundle

```bash
cd client
npm install
npm run build
# outputs nginx/static/app.bundle.js
```

Run after any changes to client source. Run before first `docker compose up`. The build inlines the WASM JS glue — run `./rotate.sh` first so `nginx/static/keyunwrap.js` exists.

---

## Key Rotation

```bash
./rotate.sh
```

Runs on host (Arch Linux). No container restart needed. Reads `enc.key`, generates random halfB, derives `halfA = XOR(realKey, halfB)`, writes `halfA.bin`, compiles WASM with halfB baked in, strips debug sections, rebuilds `app.bundle.js` with new glue inlined. Run daily.

---

## Encrypting a Video

```bash
openssl rand 16 > videos/sample/enc.key

echo "http://localhost:3000/eat" > videos/sample/enc.keyinfo
echo "videos/sample/enc.key" >> videos/sample/enc.keyinfo

ffmpeg -i input.mp4 \
  -c:v libx264 -c:a aac \
  -hls_time 10 \
  -hls_key_info_file videos/sample/enc.keyinfo \
  -hls_segment_filename "videos/sample/seg%03d.ts" \
  videos/sample/index.m3u8
```

---

## Generating Watermark Variants

```bash
for seg in videos/sample/seg*.ts; do
  base="${seg%.ts}"
  ffmpeg -i "$seg" -vf "eq=brightness=0.01" "${base}_A.ts"
  cp "$seg" "${base}_B.ts"
done
```

Run once after encrypting. Re-run after any video re-encryption.

---

## The Honest Truth

No DRM is unbreakable. Not Netflix. Not Disney+. Not anyone.

The goal is not making piracy impossible. The goal is making piracy more expensive in time and effort than the content is worth. For 1000–1500 taka courses, traditional tools fail completely. Skilled attackers with AI assistance face a protocol designed to misdirect and confuse. The economics of mass distribution are broken because segments are encrypted, signed, and session-bound.

For the attackers who get through anyway — the watermark makes them identifiable. Piracy stops being anonymous. That changes the psychology entirely.

Screen recording exists. Camera at screen exists. These are unsolvable. The visible watermark handles them — a leaked screen recording carries the leaker's identity.

The goal was never zero piracy. The goal is making the honest path cheaper than the dishonest one.

---

## License

Copyright (c) 2026 CipherStream. All Rights Reserved. Proprietary and confidential.
