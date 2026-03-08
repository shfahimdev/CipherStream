# CipherStream — Session 012

**Date:** 2026-03-09
**Status:** Complete. Upload pipeline fully operational.

---

## What Was Done This Session

Built and shipped the entire video upload pipeline — `upload-service`, Nginx routes, browser UI, and Docker Compose integration. All components are live and tested end-to-end.

---

## What Was Built

### 1. `upload-service/` — New Node.js Container (port 4000)

Full Express service that accepts raw video uploads and runs a 4-pass FFmpeg pipeline.

**Files created:**
- `upload-service/Dockerfile` — `node:20-slim` base with `ffmpeg` via apt
- `upload-service/package.json` — dependencies: `express`, `busboy`
- `upload-service/server.js` — multipart upload endpoint + SSE progress stream
- `upload-service/pipeline.js` — FFmpeg orchestration with ffprobe + progress parsing
- `upload-service/storage.js` — file write abstraction with R2 migration comments

**Pipeline passes:**
```
Pass 1 — Watermark A: geq lum +3*sin*sin  →  0%–25%
Pass 2 — Watermark B: geq lum -3*sin*sin  → 25%–50%
Pass 3 — Segment + encrypt A              → 50%–75%
Pass 4 — Segment + encrypt B              → 75%–100%
```

**Output structure:**
```
videos/
└── {vendor}/{course}/{video}/
    ├── variantA/
    │   ├── index.m3u8
    │   └── seg000.ts, seg001.ts, ...
    └── variantB/
        ├── index.m3u8
        └── seg000.ts, seg001.ts, ...
```

**Progress via SSE:**
- `GET /upload/progress/:jobId` — EventSource stream
- `POST /upload` returns `{ jobId }` immediately
- Events: `watermarking_a`, `watermarking_b`, `segmenting_a`, `segmenting_b`, `done`, `error`
- Jobs tracked in-memory Map (keyed by UUID)

### 2. `nginx/conf/default.conf` — Updated

Added two new locations:
- `location = /upload` — `client_max_body_size 4G`, `proxy_request_buffering off`
- `location /upload/progress/` — full SSE header set (`proxy_buffering off`, `Connection ''`, HTTP/1.1)

### 3. `nginx/upload.html` — Upload UI

Dark theme matching `index.html` (`#111` / `#eee` / `#e50914`).
- Form: Vendor Name, Course Name, Video Name, File picker
- Progress panel: live bar + stage label via EventSource
- Green "Upload complete ✓" on done, red error message on failure

### 4. `docker-compose.yml` — Updated

Added `upload-service` service sharing the `./videos` bind-mount with keyserver and nginx.

---

## Bugs Fixed During Session

### Docker DNS failure on Alpine
- **Problem:** `apk add ffmpeg` failed — Alpine DNS resolution broken inside Docker on this host
- **Fix:** Switched Dockerfile base from `node:20-alpine` to `node:20-slim` (Debian); added `/etc/docker/daemon.json` with `{"dns":["1.1.1.1","8.8.8.8"]}`

### Wrong MASTER_KEY_PATH
- **Problem:** `docker-compose.yml` had `MASTER_KEY_PATH=/videos/masterkey.bin` but the actual key lives at `videos/sample/enc.key` (original design assumed a different layout)
- **Fix:** Updated env var to `MASTER_KEY_PATH=/videos/sample/enc.key`

### FFmpeg errors silently swallowed
- **Problem:** FFmpeg exit code 1 with no logs — stderr was being parsed for progress but never printed on failure
- **Fix:** Added full stderr capture to `pipeline.js`; dumps to container logs on non-zero exit. Added `console.error` to the `.catch()` in `server.js`.

---

## Key Architectural Notes

- `storage.js` is the single swap point for R2 migration — pipeline never calls `fs` directly
- `enc.keyinfo` is written to `/tmp` per-job and cleaned up in `finally` — never touches the videos volume
- `masterkey.bin` (actually `videos/sample/enc.key`) is read-only from upload-service's perspective — never written
- Path components (`vendor`, `course`, `video`) are sanitised against directory traversal before use
- No auth on `/upload` — single-operator environment for now

---

## Current File Layout (relevant additions)

```
CipherStream/
├── upload-service/
│   ├── Dockerfile
│   ├── package.json
│   ├── server.js
│   ├── pipeline.js
│   └── storage.js
├── nginx/
│   ├── conf/default.conf     ← updated
│   └── upload.html           ← new
└── docker-compose.yml        ← updated
```

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening
- [x] Phase 2 — Refactor
- [x] Phase 3 — Obfuscation
- [x] Phase 6 — Build Pipeline Hardening
- [x] Upload pipeline (upload-service, Nginx routes, browser UI) ← **this session**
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
  - [ ] Video upload pipeline (BullMQ, FFmpeg transcoding, R2 storage) ← local version done
  - [ ] Livestream ingest (RTMP → dual FFmpeg → HLS)
  - [ ] Auto-archive livestream as VOD
  - [ ] Admin dashboard
  - [ ] Multi-tenant isolation (keys, secrets, user stores)

---

## How to Start Next Session


> "Continue CipherStream development. Read session_010.md and session_011.md for full context. Next task is Phase 4 — wire watermark into the live system."
