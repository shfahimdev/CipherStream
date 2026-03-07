# CipherStream — Session 010

**Date:** 2026-03-07
**Status:** Architecture scoping. No code written. Exploratory only.

---

## What Was Discussed This Session

High-level architecture brainstorming for the platform layer (Phase 6+). Nothing confirmed or implemented. Ideas to revisit and validate when the time comes.

---

## Topic 1 — Embedding Videos in Edtech Websites

How CipherStream-protected videos get displayed on a client platform like Hulkenstein.

**Three integration models discussed:**

- **iframe embed** — edtech drops a single `<iframe src="https://player.cipherstream.com/watch?tid=hulkenstein&vid=course_123">` on their course page. Simplest integration. CipherStream owns the player UI. White-label skin possible.
- **JavaScript SDK** — edtech loads a script tag, initializes with tenant API key + video ID. SDK handles auth and renders hls.js inside a div they control. More UI flexibility, slightly more integration work.
- **API-only (headless)** — edtech builds their own player, CipherStream provides only the backend (auth, key delivery, signed URLs). For edtechs with engineering teams. Not the right default for the Bangladeshi market.

**Confirmed approach: iframe embed for initial rollout.**

---

## Topic 2 — Authentication Flow (No Double Login)

User logs into the edtech platform once. CipherStream never sees their password.

**Confirmed flow:**

```
1. Student logs into Hulkenstein normally.
2. Student clicks video 001_001 on course_001.
3. Hulkenstein backend generates a signed iframe URL (HMAC, short-lived):
   <iframe src="https://player.cipherstream.com/watch
               ?tid=hulkenstein
               &uid=u_rafi_42
               &cid=course_001
               &vid=001_001
               &sig=<hmac>
               &exp=<timestamp+60s>">
4. CipherStream receives the request, verifies the signature.
5. Checks Redis cache: cipherstr:access:hulkenstein:u_rafi_42:course_001
   └── HIT  → skip verification, go straight to session issuance
   └── MISS → hit Hulkenstein's verify webhook
6. Hulkenstein verify webhook:
   POST https://hulkenstein.com/api/cs-verify
   { userId: "u_rafi_42", courseId: "course_001" }
   (HMAC signed so Hulkenstein can verify it's from CipherStream)
   Response: { valid: true } or { valid: false }
7. CipherStream caches the acknowledgement:
   Redis key: cipherstr:access:hulkenstein:u_rafi_42:course_001
   TTL: 24 hours
8. CipherStream issues cs2. session, serves the video.
   Watermark seeded from u_rafi_42 + vid:001_001.
```

**Why the iframe URL is signed:**
Without signing, a student could craft a URL with a spoofed `uid` and watch as another user — or worse, get a video watermarked to the wrong person. Hulkenstein generates the HMAC server-side when rendering the course page. The student never sees or touches it.

**Revocation:**
CipherStream exposes `POST /admin/revoke { tenantId, userId }` to delete the Redis cache key immediately. Hulkenstein calls this on refund or ban.

**What Hulkenstein needs to build:**
1. `POST /api/cs-verify` — takes userId + courseId, checks their own DB, returns `{ valid: true/false }`. Half a day of work.
2. Server-side iframe URL signing — one line of HMAC when rendering the course page.

---

## Topic 3 — Video Upload Pipeline

How edtech admins get their content into CipherStream.

**Flow:**

```
1. Hulkenstein admin logs into CipherStream dashboard.
2. Selects tenant + course, uploads raw MP4/MKV.
3. CipherStream stores raw file temporarily (R2/S3), kicks off async job, returns immediately.
4. Background worker (BullMQ on existing Redis):
   └── FFmpeg: transcode → H.264, multiple resolutions (1080p, 720p, 480p)
   └── FFmpeg: encrypt segments → AES-128 HLS
   └── Generate A/B watermark variants per segment
   └── Store under tenant/course/video namespace in R2
   └── Write metadata to DB (segment count, resolutions, status: ready)
   └── Notify dashboard: video ready
5. Admin sees video live. Students can watch.
```

**Storage layout:**
```
r2://cipherstream/
  hulkenstein/
    course_001/
      001_001/
        seg000_A.ts
        seg000_B.ts
        ...
        index.m3u8
        halfA.bin
      001_002/
        ...
```

Separate AES keys per video. Tenant/course/video fully isolated. `rotate.sh` logic applies per video, not globally.

---

## Topic 4 — Livestream Pipeline

How instructors go live on a specific course.

**Architecture decision: RTMP in → HLS out (DVR-style, 30-60s delay).**
WebRTC ruled out — too complex, latency not required for edtech lectures. Already validated in session_009: dual FFmpeg encode at 720p veryfast is viable on the homelab.

**Flow:**

```
1. Admin creates a livestream session in dashboard → selects course.
2. CipherStream generates unique RTMP ingest URL + single-use stream key:
   rtmp://ingest.cipherstream.com/live/hulkenstein_course001_abc123
3. Admin gives URL + key to instructor. Instructor pastes into OBS.
4. CipherStream ingest server (nginx-rtmp or SRS):
   └── receives RTMP stream
   └── pipes to dual FFmpeg:
       Stream A → geq +3 luma → HLS segments → R2
       Stream B → geq -3 luma → HLS segments → R2
   └── segments written to sliding DVR window
   └── manifest updated every ~2s
5. Students on course_001 see "Live Now".
   └── iframe loads as normal, same auth flow as VOD
   └── personalized manifest routes A/B per student
   └── hls.js plays with ~30-60s delay
6. Stream ends → instructor stops OBS.
   └── CipherStream finalizes recording (adds #EXT-X-ENDLIST)
   └── auto-archives as VOD replay — no action needed from instructor
```

**Stream key security:**
- Single-use per session, generated fresh each time
- Admin can rotate/revoke from dashboard
- Ingest server validates key before accepting stream

---

## Topic 5 — Admin Dashboard (Conceptual)

```
Tenant: Hulkenstein
  └── Courses
        └── course_001
              ├── Videos
              │     ├── 001_001  [ready]
              │     ├── 001_002  [processing]
              │     └── + Upload New Video
              └── Livestreams
                    ├── Past streams (auto-archived as VOD)
                    └── + Start New Livestream
                          └── generates RTMP URL + key
```

---

## Nothing Confirmed

All of the above is exploratory. No implementation decisions are final. To be revisited and validated when Phase 5 (pitch) is complete and platform work begins.

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening
- [x] Phase 2 — Refactor
- [x] Phase 3 — Obfuscation
- [x] Phase 6 — Build Pipeline Hardening
- [ ] Phase 4 — Watermark
  - [x] Signal verified (session_008)
  - [x] Live streaming architecture validated (session_009)
  - [ ] `generate_variants.sh` — handle encrypted .ts segments
  - [ ] `watermark.js` stub replaced with full implementation
  - [ ] `identify.py` full implementation
  - [ ] Demo account added (u004 / rafi)
  - [ ] End-to-end test
- [ ] Phase 5 — Pitch (Hulkenstein demo)
- [ ] Phase 6+ — Platform
  - [ ] iframe embed player
  - [ ] Signed iframe URL verification
  - [ ] Hulkenstein verify webhook integration
  - [ ] Redis access cache + revocation endpoint
  - [ ] Video upload pipeline (BullMQ, FFmpeg transcoding, R2 storage)
  - [ ] Livestream ingest (RTMP → dual FFmpeg → HLS)
  - [ ] Auto-archive livestream as VOD
  - [ ] Admin dashboard
  - [ ] Multi-tenant isolation (keys, secrets, user stores)

---

## How to Start Next Session

Paste session_009.md + session_010.md and say:

> "Continue CipherStream development. Read session_009.md and session_010.md for full context. Next task is Phase 4 — wire watermark into the live system."
