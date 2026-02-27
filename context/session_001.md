# CipherStream — Session 001

**Date:** 2025  
**Status:** MVP running on homelab. Core pipeline functional. All critical fixes applied and verified.

---

## What Was Built

Encrypted HLS video delivery system running on homelab (Arch Linux, Ryzen 5 5600G, 14GB RAM).

**Stack:**
- FFmpeg → AES-128 encrypted HLS segments
- Nginx → serves segments and player
- Node.js + Express → key server with JWT validation
- hls.js → browser-side player
- Docker Compose → ties everything together
- Tailscale → private network access (peer-to-peer confirmed working)

**Core flow:**
1. Player hits `/token` → gets JWT
2. Player loads `index.m3u8` from Nginx
3. Player intercepts key request → sends `Authorization: Bearer <token>` header
4. Key server validates JWT → returns 16-byte AES key
5. hls.js decrypts segments on the fly → video plays

---

## Fixes Applied & Verified This Session

| Fix | Status | Verified By |
|---|---|---|
| Block `enc.key` from Nginx | ✅ Done | `curl` returned 403 |
| Token moved to Authorization header | ✅ Done | Docker logs confirmed `auth header: Bearer ...` |
| Key server reads from header not query param | ✅ Done | Video still plays correctly |
| JWT secret as environment variable | ✅ Done | Applied in docker-compose.yml |

---

## Current Verified Security State

**Blocked:**
- yt-dlp with no token → 403
- Direct URL downloading of segments → encrypted garbage
- Direct access to `enc.key` → 403 from Nginx
- Token in URL logs / browser history → fixed, now in header

**Not yet blocked (next phases):**
- Authenticated user copying JWT and using with yt-dlp/ffmpeg
- Automated token refresh scripts
- Credential sharing (multiple people on one account)
- Segment URLs are unauthenticated (no signed expiring URLs yet)
- mitmproxy / Charles Proxy interception
- Browser devtools / hls.js memory extraction
- OBS / screen recording (analog hole — unsolvable)
- Camera pointed at screen (analog hole — unsolvable)

---

## Full Threat Model

| Attack | Difficulty | Current Status | Fix |
|---|---|---|---|
| yt-dlp with copied token | Easy | ⚠️ Vulnerable | Short-lived tokens + Redis session binding |
| Automated token refresh script | Medium | ⚠️ Vulnerable | Device fingerprint + anomaly detection |
| ffmpeg with token | Easy | ⚠️ Vulnerable | Short-lived tokens |
| Fetch key directly via curl | Easy | ⚠️ Vulnerable | Short-lived tokens |
| Segment URL harvesting | Easy | ⚠️ Vulnerable | Signed expiring segment URLs |
| Credential sharing | Easy | ⚠️ Vulnerable | Concurrent session limit in Redis |
| mitmproxy interception | Medium | ⚠️ Can't fully stop | Watermark |
| Browser extension extraction | Medium | ⚠️ Can't fully stop | Watermark |
| hls.js memory extraction | Hard | ⚠️ Can't fully stop | Nothing — software analog hole |
| OBS screen recording | Trivial | ⚠️ Can't fully stop | Visible watermark (self-incrimination) |
| Camera at screen | Trivial | ⚠️ Can't fully stop | Nothing |

**The honest truth:** After all layers are implemented, the only remaining vectors require running code inside the legitimate browser session or physical recording. Both leave the watermark intact. You can never reach zero — the goal is making the economics of piracy unworkable.

---

## Roadmap

### Phase 2 — Authentication (Next Session)
- [ ] Build login system — `POST /login` with username + password
- [ ] Token issued only after successful login, payload carries real user ID
- [ ] `GET /key` logs which user fetched the key

### Phase 3 — Session Security
- [ ] Short-lived tokens (30 seconds), silent refresh every 25 seconds in player
- [ ] Redis session binding — token tied to IP + User-Agent at issuance
- [ ] Concurrent session limit — one active session per account, second login kills first
- [ ] Device fingerprinting (FingerprintJS or custom)

### Phase 4 — URL Security
- [ ] Signed expiring segment URLs (60 second expiry, HMAC signed, tied to user)
- [ ] Move signing logic to Cloudflare Workers at edge

### Phase 5 — Watermarking
- [ ] Visible watermark overlay in player (user phone number / ID burned into video)
- [ ] Invisible A/B watermark (pre-render two segment versions, serve unique combination per user, decode identity from leaked copy)

### Phase 6 — Platform
- [ ] Upload UI for edtech admins
- [ ] Multi-tenant support (multiple edtech clients, separate keys and users)
- [ ] Admin dashboard (usage, session activity, anomaly alerts)

### Phase 7 — Production
- [ ] Cloud migration (Hetzner + Cloudflare R2)
- [ ] Cloudflare Tunnel for public access
- [ ] Proper secrets management

---

## Architecture (Current State)

```
[Student Browser]
      |
      | 1. GET /token (open — no auth yet)
      ↓
[Key Server :3000]
      |
      | 2. Returns JWT (1 hour expiry)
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
      | 6. Validates JWT → returns 16-byte AES key
      ↓
[hls.js decrypts segments on the fly → video plays]
```

---

## Known Weaknesses in Current Architecture

**1. `/token` is open to anyone**
No login required. Anyone can get a valid token. Fix in Phase 2.

**2. Token lives 1 hour**
Plenty of time to copy and abuse via yt-dlp or ffmpeg. Fix: 30-second tokens with silent refresh.

**3. No session context**
Token not bound to device, IP, or browser. Copied token works from anywhere. Fix: Redis session binding.

**4. Segment URLs unauthenticated**
`.ts` files freely downloadable from Nginx without any token. Only the key is protected. Fix: signed expiring URLs.

**5. No concurrent session control**
One account shareable with unlimited people. Fix: Redis active session tracking.

---

## Project Structure

```
CipherStream/
├── docker-compose.yml           ← JWT_SECRET as env variable
├── nginx/
│   ├── conf/default.conf        ← enc.key blocked, CORS headers set
│   └── index.html               ← hls.js player, token in Authorization header
├── keyserver/
│   ├── server.js                ← JWT validation, reads Authorization header, logs requests
│   └── package.json
├── videos/
│   └── sample/
│       ├── index.m3u8
│       ├── enc.key              ← blocked from public access via Nginx
│       ├── enc.keyinfo
│       └── seg*.ts
└── context/
    └── session_001.md
```

---

## Business Context

**Problem:** Bangladeshi edtechs (10 Minute School, Shikho, ACS, Hulkenstein) losing revenue to piracy. Courses 1000-1500 taka. Pirates resell on Telegram for 100-150 taka.

**Product:** CipherStream — drop-in video security SDK. Monthly subscription tiered by student volume. Watermark forensics as premium upsell.

**Threat model:** Low-skill attackers using yt-dlp and browser devtools. Not sophisticated hackers. Goal is making piracy economically unworkable, not 100% prevention.

**Demo plan:** Show yt-dlp failing on CipherStream vs succeeding on competitor. Show 403 on direct key URL. Show visible watermark with user's name. That closes the deal.

**Infra cost:** $0 homelab demo. ~$120/month production cloud MVP.

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_001.md for full context. Next task is Phase 2 — build login system so /token requires credentials."
