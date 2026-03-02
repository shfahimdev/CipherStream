# CipherStream 

Encrypted HLS video delivery with JWT-gated key server. Blocks yt-dlp and direct URL attacks against edtech course content.

---

## How It Works

FFmpeg slices and AES-128 encrypts a video into HLS segments. A Node.js key server controls access to the decryption key using JWT validation. The browser player fetches an auth token first, then decrypts and plays segments on the fly. Without a valid token, the key server returns 403 and all downloaded segments are unplayable garbage.

```
Browser → GET /token → Key Server
Browser → GET index.m3u8 → Nginx
Browser → GET /key (+ JWT) → Key Server validates → returns AES key
Browser → decrypts segments → plays video
```

---

## Stack

| Component | Technology |
|---|---|
| Video processing | FFmpeg |
| Video delivery | Nginx |
| Key server | Node.js + Express |
| Auth | JWT |
| Encryption | AES-128-CBC |
| Player | hls.js |
| Infrastructure | Docker Compose |

---

## Running Locally

```bash
git clone <repo-url>
cd CipherStream
docker compose up -d
# open http://localhost:8080
```

**Requirements:** Docker, Docker Compose, FFmpeg

---

## Encrypting a Video

```bash
# Generate a key
openssl rand 16 > videos/sample/enc.key

# Create keyinfo file
echo "http://localhost:3000/key" > videos/sample/enc.keyinfo
echo "videos/sample/enc.key" >> videos/sample/enc.keyinfo

# Transcode and encrypt
ffmpeg -i input.mp4 \
  -c:v libx264 -c:a aac \
  -hls_time 10 \
  -hls_key_info_file videos/sample/enc.keyinfo \
  -hls_segment_filename "videos/sample/seg%03d.ts" \
  videos/sample/index.m3u8
```

---

## Project Structure

```
CipherStream/
├── docker-compose.yml
├── nginx/
│   ├── conf/default.conf
│   └── index.html
├── keyserver/
│   ├── server.js
│   └── package.json
└── videos/
    └── sample/
        ├── index.m3u8
        ├── enc.key         ← never expose this publicly
        ├── enc.keyinfo
        └── seg*.ts
```

---

## Threat Model

**Stops:** yt-dlp, direct URL downloading, link sharing with non-subscribers.

**Does not stop:** Screen recording (OBS), camera pointed at screen. This is a fundamental physical limitation. Visible watermarking makes it self-defeating.

**Current demo limitations:** `/token` issues tokens without login, token travels in URL query string. See `context/session_001.md` for fix plan.

---

## Roadmap

- [x] Encrypted HLS pipeline
- [x] JWT key server
- [x] Block enc.key from Nginx
- [x] Token in Authorization header
- [x] Real login system
- [x] Redis session tracking
- [x] Signed expiring URLs
- [ ] Visible watermark overlay
- [ ] Upload UI
- [ ] Invisible watermark (A/B forensic)
- [ ] Multi-tenant support
- [ ] Cloudflare Workers + R2

---

## License

Copyright (c) 2025 CipherStream. All Rights Reserved. Proprietary and confidential.
