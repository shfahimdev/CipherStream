# CipherStream — Session 003

**Date:** 2025  
**Status:** Phase 3 in progress. Code complete, Redis protected mode issue blocking final verification.

---

## What Was Built This Session

Added short-lived tokens, Redis session binding with User-Agent validation, concurrent session kill, and silent token refresh in the player.

---

## Changes Made

### `keyserver/server.js`
- Added `ioredis` for Redis session storage
- JWT TTL reduced from 1hr to 30s
- `createSession()` — generates `sessionId`, kills any existing session for the same `userId`, writes two Redis keys with 35s TTL
- `validateSession()` — checks session exists in Redis, validates User-Agent match, kills session immediately on mismatch
- `refreshSession()` — deletes old session keys, calls `createSession()` for fresh sessionId + reset TTL
- `POST /refresh` — accepts current Bearer token (with 60s clock tolerance for slow connections), validates session, issues new 30s JWT + new sessionId
- `GET /key` — now validates session in Redis on every request in addition to JWT signature check

### `keyserver/package.json`
- Added `ioredis ^5.3.2`

### `docker-compose.yml`
- Removed Redis service (homelab already runs Redis)
- Keyserver points to host Redis via `host.docker.internal:6379/1`
- Added `extra_hosts: host-gateway` (required on Linux for host.docker.internal)
- `REDIS_URL` env var set to `redis://host.docker.internal:6379/1`

### `nginx/index.html`
- Added `refreshToken()` — calls `POST /refresh` every 25s, updates `authToken` in memory
- On refresh rejection (session killed), stops timer and shows "Session ended. Please reload."

---

## Redis Key Layout

```
cipherstr:session:{sessionId}     → { userId, username, userAgent, issuedAt }   TTL 35s
cipherstr:user-session:{userId}   → sessionId                                   TTL 35s
```

All keys namespaced under `cipherstr:` prefix, stored in Redis DB index 1 to avoid collision with other projects on the same Redis instance.

---

## Blocking Issue — Redis Protected Mode

Redis on the host is running in protected mode (default). Connections from outside `127.0.0.1` are denied. The Docker container connects via `host.docker.internal` which is treated as external.

**Error in logs:**
```
Redis error: DENIED Running in protected mode...
```

**Fix (choose one):**

Option A — Disable protected mode (recommended for homelab):
```bash
redis-cli CONFIG SET protected-mode no
```

Option B — Set a password:
```bash
redis-cli CONFIG SET requirepass "yourpassword"
# then update docker-compose.yml REDIS_URL:
# redis://:yourpassword@host.docker.internal:6379/1
```

**Status:** Pending fix and verification.

---

## Security State After Phase 3 (once verified)

**Blocked:**
- Unauthenticated key requests → 403
- Direct `enc.key` access via Nginx → 403
- Copied JWT used after 30s without active session → 403
- Copied JWT with different User-Agent → 403, session killed
- Second login with same credentials → kills first session immediately
- Credential sharing (two people, one account) → second login kicks first

**Still vulnerable (Phase 4 targets):**
- Segment URLs unauthenticated (`.ts` files freely downloadable)
- No signed expiring URLs

---

## Roadmap Status

- [x] Phase 2 — Login system
- [x] Phase 3 — Session Security
  - [x] Short-lived tokens (30s) with silent refresh every 25s
  - [x] Redis session binding — sessionId + User-Agent
  - [x] Concurrent session limit — second login kills first
  - [ ] Device fingerprinting (FingerprintJS) — deferred to later
- [ ] Phase 4 — Signed expiring segment URLs
- [ ] Phase 5 — Watermarking
- [ ] Phase 6 — Platform
- [ ] Phase 7 — Production

---

## Architecture (Current State)

```
[Student Browser]
      |
      | 1. POST /login { username, password }
      ↓
[Key Server :3000]
      |
      | 2. createSession() → kills old session → writes cipherstr:session + cipherstr:user-session to Redis DB1
      | 3. Returns JWT { userId, username, sessionId, exp: 30s }
      ↓
[Student Browser / hls.js]
      |
      | 4. GET /key  Authorization: Bearer <JWT>
      ↓
[Key Server :3000]
      |
      | 5. Verify JWT → validateSession() checks Redis + UA → serve key
      ↓
[hls.js decrypts segments → video plays]
      |
      | (every 25s)
      | 6. POST /refresh  Authorization: Bearer <JWT>
      ↓
[Key Server :3000]
      |
      | 7. refreshSession() → new sessionId → new 30s JWT returned
      ↓
[authToken updated in memory — player continues uninterrupted]
```

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_003.md for full context. Verify Phase 3 is working, then move to Phase 4 — signed expiring segment URLs."
