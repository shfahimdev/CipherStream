# CipherStream — Session 004

**Date:** 2025  
**Status:** Phase 4 complete and verified.

---

## Context

Before this session: an intern grabbed a video in minutes using 1DM. Attack chain:
1. Opened devtools → copied JWT from `/key` request Authorization header
2. `curl /key` with the copied token → got the raw AES key
3. Segment `.ts` URLs were completely open on Nginx — no auth required
4. 1DM downloaded all segments + key → reconstructed the video

This confirmed the Phase 4 threat was real and actively exploitable by low-skill attackers.

---

## What Was Built This Session

Signed expiring segment URLs. Every `.ts` segment request is now validated by the key server before Nginx serves the file. Verified working end-to-end with `SEGMENT ALLOWED` logs per segment.

---

## Changes Made

### `keyserver/server.js`
- Added `URL_SIGNING_SECRET` env var (separate from `JWT_SECRET`)
- Added `SIGNED_URL_TTL_SEC = 3600` — 1 hour, covers full VOD playback duration
- Added `signSegmentUrl(userId, filename)` — generates `{ exp, sig }` where `sig` is HMAC-SHA256 of `userId:exp:filename`
- Added `verifySegmentUrl(userId, exp, sig, filename)` — validates HMAC using `crypto.timingSafeEqual` to prevent timing attacks, checks expiry
- Added `requireAuth` middleware — extracted common JWT + Redis session validation used by `/manifest` and `/key`
- Added `GET /manifest` — authenticated route, reads `index.m3u8` from disk, rewrites each `seg*.ts` line with a signed URL, rewrites `#EXT-X-KEY` URI, returns modified manifest with `Cache-Control: no-cache, no-store`
- Added `GET /validate` — internal route called by Nginx `auth_request`. Receives full original URI as `X-URI` header, parses `uid`/`exp`/`sig` from its query string using `URL`, validates HMAC + expiry, returns 200 or 403

### `nginx/conf/default.conf`
- Added `resolver 127.0.0.11 valid=10s` — Docker's internal DNS, required for Nginx to resolve service hostnames
- Added `set $keyserver http://keyserver:3000` — variable forces runtime DNS resolution
- Added `location = /_auth_segment` — internal, proxies to `$keyserver/validate`, passes full request URI as `X-URI` header
- Added `location ~* \.ts$` inside `/videos/` — all segment requests go through `auth_request /_auth_segment` before Nginx serves the file

### `nginx/index.html`
- `hls.loadSource` now points to `${KEY_SERVER}/manifest` instead of direct Nginx m3u8 URL
- `xhrSetup` sends `Authorization: Bearer <token>` for any request to `KEY_SERVER`

### `docker-compose.yml`
- Added `URL_SIGNING_SECRET` env var
- Added `SEGMENT_BASE_URL` env var
- Added `KEY_SERVER_URL` env var
- Added `depends_on: keyserver` to nginx service

---

## Key Implementation Notes

**Why params come from X-URI header, not query string:**
Nginx `proxy_pass` with a variable (`$keyserver`) does not populate `$arg_*` variables from the original request. The `x-uid`, `x-exp`, `x-sig` headers we tried to set via `proxy_set_header X-UID $arg_uid` arrived empty. The workaround: pass the full original request URI as `X-URI` and parse `uid`/`exp`/`sig` out of it server-side using `new URL(uri, 'http://localhost').searchParams`.

**Why `resolver` is required:**
Nginx resolves `proxy_pass` hostnames at startup by default. With a variable in `proxy_pass`, resolution happens at request time — but only if a resolver is configured. Without it, Nginx throws `no resolver defined` and returns 502.

---

## New Env Vars

| Variable | Purpose |
|---|---|
| `URL_SIGNING_SECRET` | HMAC key for signing segment URLs. Must differ from `JWT_SECRET`. Change before production. |
| `SEGMENT_BASE_URL` | Base URL for rewritten segment URLs in manifest |
| `KEY_SERVER_URL` | Key server URL rewritten into `#EXT-X-KEY` URI in manifest |

---

## Verified Security State

**Blocked:**
- Unauthenticated key requests → 403
- Direct `enc.key` access via Nginx → 403
- Copied JWT used after 30s without active session → 403
- Copied JWT with different User-Agent → 403, session killed
- Second login with same credentials → kills first session
- Direct `.ts` URL without signed params → 403
- Signed URL with tampered HMAC → 403
- Signed URL after 1hr expiry → 403
- 1DM / yt-dlp grabbing open segment URLs → 403

**Not stopped (accepted):**
- Screen recording / OBS — analog hole, unsolvable
- Camera at screen — analog hole, unsolvable
- mitmproxy capture within session window — mitigated by watermark (Phase 5)

---

## Roadmap Status

- [x] Phase 2 — Login system
- [x] Phase 3 — Session security
- [x] Phase 4 — Signed expiring segment URLs
- [ ] Phase 5 — Watermarking
  - [ ] Visible overlay (username burned into player)
  - [ ] Invisible A/B forensic watermark
- [ ] Phase 6 — Platform (bcrypt, real DB, upload UI, multi-tenant)
- [ ] Phase 7 — Production (Hetzner + Cloudflare R2, Cloudflare Workers, secrets management)

---

## ⚠️ Pre-Production Checklist

- [ ] Move `JWT_SECRET` and `URL_SIGNING_SECRET` to `.env`, add `.env` to `.gitignore`
- [ ] Replace `URL_SIGNING_SECRET` placeholder with real secret (`openssl rand -hex 32`)
- [ ] Replace plain text passwords with bcrypt (Phase 6)
- [ ] Replace in-memory `USERS` with real DB (Phase 6)

---

## Architecture (Current State)

```
[Student Browser]
      |
      | 1. POST /login { username, password }
      ↓
[Key Server :3000]
      |
      | 2. createSession() → Redis → JWT { userId, username, sessionId, exp: 30s }
      ↓
[Student Browser / hls.js]
      |
      | 3. GET /manifest   Authorization: Bearer <JWT>
      ↓
[Key Server :3000]
      |
      | 4. requireAuth() → JWT + Redis session check
      | 5. Reads index.m3u8, rewrites seg URLs with HMAC signed params (exp: 1hr)
      | 6. Returns modified manifest
      ↓
[hls.js]
      |
      | 7. GET /videos/sample/seg000.ts?uid=u003&exp=...&sig=...
      ↓
[Nginx :8080]
      |
      | 8. auth_request /_auth_segment → GET /validate (X-URI header)
      ↓
[Key Server :3000]
      |
      | 9. Parse uid/exp/sig from X-URI → HMAC check + expiry → 200 or 403
      ↓
[Nginx]
      |
      | 10. 200 → serves .ts / 403 → blocks
      ↓
[hls.js]
      |
      | 11. GET /key   Authorization: Bearer <JWT>
      ↓
[Key Server :3000]
      |
      | 12. requireAuth() → returns AES key
      ↓
[hls.js decrypts segments → video plays]
      |
      | (every 25s)
      | 13. POST /refresh → new JWT + new sessionId
```

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_004.md for full context. Next task is Phase 5 — visible watermark overlay in the player."
