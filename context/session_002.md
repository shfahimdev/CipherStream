# CipherStream — Session 002

**Date:** 2025  
**Status:** Phase 2 complete. Login system live and verified.

---

## What Was Built This Session

Replaced open `/token` endpoint with a real login system. Key server now requires credentials before issuing a JWT. Every key fetch is traceable to a real user identity.

---

## Changes Made

### `keyserver/server.js`
- Removed `GET /token` entirely
- Added in-memory `USERS` array (plain text passwords, Phase 6 upgrade path)
- Added `POST /login` — validates `{ username, password }`, issues JWT with `{ userId, username }` in payload
- Added `express.json()` middleware
- Added CORS `OPTIONS` handling (required for browser `POST`)
- `GET /key` now logs `userId` and `username` from verified token payload

### `nginx/index.html`
- Replaced auto-fetch with login form (username + password fields)
- Enter key submits the form
- Error display for bad credentials / unreachable server
- Shows "Signed in as: {username}" above player on success

---

## Verified This Session

```
CipherStream key server running on port 3000
LOGIN OK | userId: u001 | username: fahim
KEY SERVED | userId: u001 | username: fahim
```

- Login with valid credentials → JWT issued ✅
- JWT carries real userId in payload ✅
- Key request authenticated and logged with identity ✅
- No anonymous token issuance ✅
- `/token` endpoint removed ✅

---

## Current Security State

**Blocked:**
- Unauthenticated key requests → 403
- Direct `enc.key` access via Nginx → 403
- yt-dlp with no token → 403
- Direct segment download → encrypted garbage

**Still vulnerable (Phase 3 targets):**
- Authenticated user copying JWT and using with yt-dlp/ffmpeg (1hr window)
- Token not bound to device, IP, or browser session
- No concurrent session control
- Segment URLs unauthenticated

---

## Current Users (In-Memory)

| id   | username | password  |
|------|----------|-----------|
| u001 | fahim    | (set by you) |
| u002 | bob      | hunter2   |
| u003 | admin    | admin     |

> ⚠️ Plain text passwords. Replace with bcrypt in Phase 6 when moving to a real DB.

---

## Roadmap Status

- [x] Phase 2 — Login system (`POST /login`, JWT with userId, key logging)
- [ ] Phase 3 — Session Security
  - [ ] Short-lived tokens (30 seconds), silent refresh every 25 seconds in player
  - [ ] Redis session binding — token tied to IP + User-Agent at issuance
  - [ ] Concurrent session limit — one active session per account, second login kills first
  - [ ] Device fingerprinting (FingerprintJS or custom)
- [ ] Phase 4 — Signed expiring segment URLs
- [ ] Phase 5 — Watermarking
- [ ] Phase 6 — Platform (upload UI, multi-tenant, admin dashboard)
- [ ] Phase 7 — Production (Hetzner + Cloudflare R2, secrets management)

---

## Architecture (Current State)

```
[Student Browser]
      |
      | 1. POST /login { username, password }
      ↓
[Key Server :3000]
      |
      | 2. Validates credentials → returns JWT { userId, username, exp: 1hr }
      ↓
[Student Browser]
      |
      | 3. GET /videos/sample/index.m3u8
      ↓
[Nginx :8080]
      |
      | 4. Returns encrypted HLS manifest
      ↓
[Student Browser / hls.js]
      |
      | 5. GET /key
      |    Authorization: Bearer <JWT>
      ↓
[Key Server :3000]
      |
      | 6. Validates JWT → logs userId → returns 16-byte AES key
      ↓
[hls.js decrypts segments on the fly → video plays]
```

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_002.md for full context. Next task is Phase 3 — short-lived tokens with silent refresh, Redis session binding, and concurrent session limit."
