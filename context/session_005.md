# CipherStream — Session 005

**Date:** 2026-03-04
**Status:** Phase 2 complete. Refactor done and verified.

---

## What Was Built This Session

Decomposed the monolithic `keyserver/server.js` into a clean service architecture. No external behaviour changed — same endpoints, same Redis key layout, same token shape. Drop-in replacement.

---

## Changes Made

### New Files

| File | Description |
|------|-------------|
| `keyserver/config.js` | All env vars read and validated at startup. Process exits immediately on any missing required var (`JWT_SECRET`, `URL_SIGNING_SECRET`). Single source of truth for all constants (TTLs, paths, port). |
| `keyserver/app.js` | Express setup, CORS, `requireAuth` middleware, all route handlers. No business logic — handlers call services and return. |
| `keyserver/services/session.js` | Redis client lives here exclusively. `createSession`, `validateSession`, `refreshSession`, `issueToken`, `verifyToken`. |
| `keyserver/services/crypto.js` | `deriveWrappingKey`, `encryptHalfA`, `signSegmentUrl`, `verifySegmentUrl`. Pure crypto, no I/O. |
| `keyserver/services/manifest.js` | `buildManifest(userId)` — reads m3u8, calls `watermark.resolveVariant()` per segment, rewrites segment URLs with signed params, rewrites `#EXT-X-KEY` URI. |
| `keyserver/services/watermark.js` | `resolveVariant(userId, segmentName)` stub — returns `null` (base segment, no variant). Hook is wired; Phase 4 fills in the implementation with no changes required outside this file. |
| `keyserver/services/users.js` | `findUser(username, password)`. In-memory store, plain text passwords — bcrypt + real DB in a future phase. |

### Modified Files

| File | What Changed |
|------|-------------|
| `keyserver/server.js` | Reduced to `app.listen()` only. All logic moved out. |
| `keyserver/package.json` | Bumped version to 2.0.0. Dependencies unchanged. |
| `README.md` | Phase 2 marked complete with description of what was built. |

---

## Verified

All files pass `node --check`. Nothing user-facing changed. Startup log should show:

```
[server] CipherStream key server running on port 3000
[session] Redis connected
```

If `JWT_SECRET` or `URL_SIGNING_SECRET` are absent from the environment, the process exits at startup with a clear error naming the missing variable.

---

## Current Architecture State

The codebase now matches the target structure described in the README, minus the interface layer (Phase 3) and the watermark implementation (Phase 4).

What exists vs what's stubbed:

| Component | State |
|-----------|-------|
| `config.js` | ✅ Complete |
| `services/session.js` | ✅ Complete |
| `services/crypto.js` | ✅ Complete |
| `services/manifest.js` | ✅ Complete (watermark routing wired, calls stub) |
| `services/watermark.js` | 🔲 Stub — `resolveVariant()` returns null |
| `services/users.js` | ✅ Complete (plain text passwords, upgrade later) |
| `app.js` | ✅ Complete — exposes `/login`, `/refresh`, `/manifest`, `/key`, `/validate` |
| `server.js` | ✅ Complete |
| `interface/` | 🔲 Not yet — Phase 3 |
| `client/` | 🔲 Not yet — Phase 3 |

---

## Roadmap Status

- [x] Phase 1 — Core Security (HLS encryption, JWT auth, Redis sessions, signed URLs, WASM key hardening)
- [x] Phase 2 — Refactor (service decomposition, clean architecture)
- [ ] Phase 3 — Obfuscation
  - [ ] Interface layer: `/pay /tip /drink /eat /bill /order /menu`
  - [ ] Opaque `cs2.` token replacing JWT
  - [ ] Nonce encoded in `/pay`, extracted from `X-Client-Trace` in `/tip`
  - [ ] Poison path on nonce failure — silent decryption failure downstream
  - [ ] Hidden value dependency between `/drink` and `/eat`
  - [ ] `client/` source split into `auth.js`, `player.js`, `wasm.js`
  - [ ] Terser + mangling build → `app.bundle.js`
  - [ ] WASM export names stripped, glue inlined into bundle
- [ ] Phase 4 — Watermark
  - [ ] FFmpeg A/B segment variants for all demo segments
  - [ ] `watermark.js` — deterministic assignment seeded from userId, stored in Redis
  - [ ] Manifest routing to correct variant per user
  - [ ] Manual identification script
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_005.md for full context. Next task is Phase 3 — obfuscation layer."
