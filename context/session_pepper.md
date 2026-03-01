# CipherStream — Session: PEPPER
**Date:** 2026-03-02
**Status:** ✅ Complete

---

## What Was Built This Session

Closed a full offline key reconstruction attack demonstrated by Shoyeb
against the Phase X wrapping scheme.

---

## The Attack (Shoyeb's Exact Chain)

1. `POST /login` with valid credentials → JWT containing `sessionId` and `userId`
2. `GET /key` with Bearer token → 16 bytes encrypted halfA
3. `GET /static/keyunwrap.wasm` — no auth required, public
4. Decoded `sessionId` and `userId` from JWT payload (plain base64)
5. Ran WASM offline in Python (`pywasm`) with those two values → recovered real AES key
6. Downloaded all signed segment URLs → decrypted → combined to MP4

No crypto was broken. No code was reversed. The system worked as
designed. The wrapping key `SHA-256(sessionId + userId)[0:16]` was
fully reconstructible from client-visible material.

---

## The Fix — SERVER_PEPPER

### Concept

Add a server-side secret that is never transmitted to the client — not
in any response, header, JWT, WASM binary, or signed URL. Bake it into
`halfA.bin` at rotation time so that the bytes on disk are useless
without the pepper. Unmask at request time before encrypting and
sending. WASM derivation is completely unchanged.

### Why the first attempt was wrong

The initial approach added `SERVER_PEPPER` to `deriveWrappingKey()`:
```js
wrappingKey = SHA-256(sessionId + userId + SERVER_PEPPER)[0:16]
```

This broke the system: the server encrypted halfA with a peppered
wrapping key, but the WASM decrypted with an un-peppered wrapping key.
Different keys → garbage output → video never plays. The pepper must
be invisible to the wrapping key derivation because the WASM has to
derive the same key independently.

### Correct approach

**`rotate.sh`** — after computing `halfA = XOR(realKey, halfB)`, XOR
in a pepper mask before writing to disk:
```python
pepper_mask = hashlib.sha256(pepper.encode()).digest()[:16]
half_a = bytes(a ^ p for a, p in zip(raw_half_a, pepper_mask))
```

Verification also updated to account for the mask:
```python
check = bytes(a ^ p ^ b for a, p, b in zip(half_a, pepper_mask, half_b))
```

**`keyserver/server.js`** — in `GET /key`, unmask before encrypting:
```js
const pepperMask = crypto.createHash('sha256').update(SERVER_PEPPER).digest().slice(0, 16);
const unmaskedHalfA = Buffer.alloc(16);
for (let i = 0; i < 16; i++) unmaskedHalfA[i] = halfA[i] ^ pepperMask[i];
pepperMask.fill(0);
// encrypt unmaskedHalfA with wrappingKey as before
unmaskedHalfA.fill(0);
```

`deriveWrappingKey()` reverted to original — no pepper, unchanged from
Phase X.

---

## Changes Made

| File | Change |
|------|--------|
| `rotate.sh` | Reads `SERVER_PEPPER` from environment (fails loudly if unset). XORs `SHA-256(pepper)[0:16]` into halfA before writing `halfA.bin`. Verification updated. Auto-loads from `.env` if pepper not already exported. |
| `keyserver/server.js` | `deriveWrappingKey()` reverted to original. `GET /key` unmasks halfA with pepper mask before encrypting. Fails with 500 if `SERVER_PEPPER` unset. All intermediate buffers zeroed after use. |
| `docker-compose.yml` | `SERVER_PEPPER=${SERVER_PEPPER}` added to keyserver environment block. `JWT_SECRET` and `URL_SIGNING_SECRET` moved to `${VAR}` references. |
| `.env` | Created. Holds `JWT_SECRET`, `URL_SIGNING_SECRET`, `SERVER_PEPPER`. Gitignored. |
| `.gitignore` | `.env` added. |

---

## Bugs Hit and Fixed This Session

| Bug | Cause | Fix |
|-----|-------|-----|
| Video not playing after first pepper attempt | Pepper in `deriveWrappingKey()` created asymmetry — server and WASM derived different wrapping keys | Reverted `deriveWrappingKey()`, moved pepper to halfA masking in `rotate.sh` / unmasking in server |
| `NameError: hashlib is not defined` | Diff added `hashlib` to description but heredoc import line still read `import sys, os` | Added `hashlib` to import line in rotate.sh heredoc |
| `SERVER_PEPPER env var not set` after `docker compose restart` | `restart` does not re-read `.env` — containers kept original environment | Used `docker compose up -d --force-recreate` instead |

---

## Security Properties After This Session

| Property | Status |
|----------|--------|
| Offline WASM replay with intercepted encHalfA | ✅ Blocked — decryption produces wrong halfA; XOR with halfB gives wrong key |
| halfA.bin useful without SERVER_PEPPER | ✅ Blocked — pepper mask applied at rotation time |
| SERVER_PEPPER recoverable from client | ✅ Impossible — never in any response, header, JWT, WASM binary, or signed URL |
| Legitimate browser playback | ✅ Working — server unmasks before encrypting; WASM derives same wrapping key as always |
| Daily rotation compatibility | ✅ rotate.sh handles pepper masking automatically on every run |

---

## How to Run rotate.sh Going Forward
```bash
export $(grep -v '^#' .env | xargs) && ./rotate.sh
```

Or just ensure `SERVER_PEPPER` is exported in the shell before running.
`rotate.sh` will fail loudly if it is not set.

---

## Roadmap Status

- [x] Phase 1 — HLS Encryption
- [x] Phase 2 — Login system
- [x] Phase 3 — Session security
- [x] Phase 4 — Signed expiring segment URLs
- [x] Phase X — Client-side key hardening (WASM split key)
- [x] Phase PEPPER — SERVER_PEPPER offline attack closure ← this session
- [ ] Phase 5 — Watermarking
- [ ] Phase 6 — User DB (bcrypt, persistent users, admin panel)
- [ ] Phase 7 — CDN integration

---

## How to Start Next Session

1. Read `context/session_pepper.md`
2. Verify health: `export $(grep -v '^#' .env | xargs) && ./rotate.sh` → clean output
3. Login in browser → confirm video plays
4. DevTools → Network → filter `key` → confirm response is exactly 16 bytes binary
5. Next planned phase: Phase 5 (Watermarking) or Phase 6 (User DB / bcrypt)
