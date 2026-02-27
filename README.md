# CipherStream 🔒

**Encrypted HLS video delivery with watermarking and session control — piracy prevention SaaS for edtech platforms.**

---

## What is this?

CipherStream is a video security system built for edtech platforms in Bangladesh. The problem it solves: students buy a course for 1,000–1,500 taka, download the videos using a free tool called `yt-dlp`, and resell them on Telegram for 100–150 taka. Platforms lose revenue, creators lose income.

CipherStream makes that attack not work — without requiring Hollywood-level DRM infrastructure.

---

## The Core Idea

Normal video hosting serves video files openly. Anyone who knows the URL can download them. CipherStream encrypts every video segment so that even if you download the file, you get garbage — unplayable bytes. The only way to watch the video is to have a valid decryption key, and the key server only hands out the key if you're a legitimate authenticated user.

---

## How It Works (Plain English)

### Step 1 — Video is sliced and encrypted by FFmpeg

When a video is uploaded, FFmpeg (a video processing tool) breaks it into small 10-second chunks called **segments**. Each segment is encrypted with AES-128 — a military-grade encryption standard. The segments are stored on the server as `.ts` files and are completely unplayable without the encryption key.

FFmpeg also creates a **playlist file** (`.m3u8`) that lists all the segments in order and tells the player where to fetch the decryption key from.

```
index.m3u8          ← the map
seg000.ts           ← encrypted chunk 1 (0:00 - 0:10)
seg001.ts           ← encrypted chunk 2 (0:10 - 0:20)
seg002.ts           ← encrypted chunk 3 (0:20 - 0:30)
...
```

### Step 2 — The player fetches a token

When a student opens the video player, the first thing it does (before playing anything) is request a **JWT token** from the key server. A JWT (JSON Web Token) is a signed, tamper-proof credential — like a temporary digital ticket that proves who you are. It expires after 1 hour.

In production, this step requires the student to be logged in. In the current demo, it issues a free token to anyone (we fix this in the next phase).

### Step 3 — The key server guards the decryption key

The player then asks the key server: *"Give me the decryption key so I can play this video."* It includes the JWT token with this request.

The key server checks:
- Is the token present? If not → **403 Forbidden**
- Is the token valid and not expired? If not → **403 Forbidden**
- Is the token properly signed (not forged)? If not → **403 Forbidden**

Only if all checks pass does the key server return the 16-byte AES key.

### Step 4 — The player decrypts and plays

With the key in hand, the player decrypts each segment on the fly and plays the video. From the student's perspective it just... plays. They see nothing unusual.

### What happens when yt-dlp attacks?

1. yt-dlp grabs the `.m3u8` playlist — it can do this, that file is public
2. It reads the segment URLs and downloads the `.ts` files — it can do this too
3. It tries to get the decryption key from the key server — **blocked, 403**
4. It has a folder full of encrypted garbage it cannot play

Attack defeated.

---

## Architecture

```
[Student Browser]
      |
      | 1. GET /token
      ↓
[Key Server :3000] ←————————————————————┐
      |                                  |
      | 2. Returns JWT token             |
      ↓                                  |
[Student Browser]                        |
      |                                  |
      | 3. Load video player             |
      | 4. Player reads index.m3u8       |
      ↓                                  |
[Nginx :8080]                            |
      |                                  |
      | 5. Returns playlist with         |
      |    key URL embedded              |
      ↓                                  |
[Student Browser]                        |
      |                                  |
      | 6. GET /key?token=<JWT> —————————┘
      |    Key server validates token
      |    Returns 16-byte AES key
      |
      | 7. Player decrypts seg000.ts, seg001.ts...
      | 8. Video plays
```

---

## Technology Stack

| Component | Technology | Why |
|---|---|---|
| Video processing | FFmpeg | Industry standard, handles every codec |
| Video delivery | Nginx | Fast, lightweight HTTP server |
| Key server | Node.js + Express | Simple, fast API server |
| Authentication | JWT (jsonwebtoken) | Stateless, signed, expiring tokens |
| Encryption | AES-128-CBC | Standard HLS encryption, hardware accelerated in browsers |
| Containerization | Docker + Docker Compose | Runs the same everywhere |
| Infrastructure | Arch Linux, Ryzen 5 5600G, 14GB RAM | Homelab server |
| Private networking | Tailscale | Secure access without exposing ports |

---

## What is HLS?

HLS stands for **HTTP Live Streaming**. It's the protocol invented by Apple and now used by Netflix, YouTube, and every major streaming platform. Instead of serving one big video file, HLS:

1. Breaks the video into small segments (usually 6–10 seconds each)
2. Serves them over regular HTTP one by one as the viewer watches
3. Uses a plain text playlist (`.m3u8`) to tell the player what order to request them in

This is why you can skip around in a video without downloading the whole thing, and why video quality can adapt to your internet speed.

---

## What is AES-128?

AES (Advanced Encryption Standard) is the encryption algorithm used by banks, governments, and the military. The "128" refers to the key size — 128 bits, or 16 bytes. Our key looks like this:

```
e5 4a d3 fe 43 8a 75 67 7d af 93 cf fb 0f 82 8c
```

Without these exact 16 bytes, the encrypted video segments cannot be decrypted. There are 2^128 possible keys — that's 340 undecillion combinations. Brute forcing it is computationally impossible.

---

## What is a JWT?

A JWT (JSON Web Token) has three parts separated by dots:

```
eyJhbGciOiJIUzI1NiJ9  ←  Header (algorithm used)
.eyJ1c2VyIjoidGVzdCJ9 ←  Payload (who you are, when it expires)
.SflKxwRJSMeKKF2QT4fw  ←  Signature (proves it wasn't tampered with)
```

The key server signs the token with a secret. If anyone tries to forge a token or modify the payload, the signature won't match and the server rejects it.

---

## Project Structure

```
CipherStream/
├── docker-compose.yml          # Defines and connects all services
├── nginx/
│   ├── conf/
│   │   └── default.conf        # Nginx routing config
│   └── index.html              # Video player page
├── keyserver/
│   ├── server.js               # Key server — the gatekeeper
│   └── package.json
└── videos/
    └── sample/
        ├── index.m3u8          # HLS playlist
        ├── enc.key             # AES-128 encryption key (never expose this)
        ├── enc.keyinfo         # FFmpeg key configuration
        ├── seg000.ts           # Encrypted video segment 1
        ├── seg001.ts           # Encrypted video segment 2
        └── ...                 # 12 segments total (2 min video)
```

---

## Running Locally

```bash
# Clone the repo
git clone <repo-url>
cd CipherStream

# Start everything
docker compose up -d

# Open in browser
# http://localhost:8080
```

**Requirements:** Docker, Docker Compose, FFmpeg (for video processing)

---

## What's Next (Roadmap)

- [ ] **Signed expiring URLs** — segment URLs that expire after 60 seconds, so even sharing a direct link doesn't work
- [ ] **Real user authentication** — login system, tokens tied to actual user accounts
- [ ] **Visible watermark** — student name burned into the video overlay, making OBS recordings self-defeating
- [ ] **Invisible watermark** — forensic fingerprint embedded in video to identify the source of leaked copies
- [ ] **Upload UI** — interface for edtech clients to upload their own course videos
- [ ] **Multi-tenant support** — multiple edtech platforms, each with their own keys and users
- [ ] **Cloudflare Workers** — move signed URL validation to the edge for performance

---

## The Threat Model

CipherStream is designed against **low-skill attackers** using tools like `yt-dlp`. These are the people actually pirating Bangladeshi edtech content — not sophisticated hackers.

**What CipherStream stops:**
- Direct URL downloading
- yt-dlp and similar download tools
- Sharing video links with non-subscribers

**What CipherStream cannot stop (the analog hole):**
- Screen recording via OBS
- Recording with a phone camera pointed at the screen

This is a fundamental physical limitation. Even Netflix, with full Widevine DRM, cannot stop a camera pointed at a screen. The goal is not 100% prevention — it's making piracy economically unworkable. A visible watermark with the student's name makes screen recording self-defeating anyway.

---

## Known Vulnerability — The Authenticated Insider Threat

This is the most realistic attack vector in the Bangladeshi edtech market. The pirate is not an outsider — **they are a paying student.**

**The attack:**
1. Legitimate student logs in and gets a JWT token
2. The token is visible in the browser — Network tab shows it plainly in the URL as `?token=...`
3. Student copies the token and runs yt-dlp with it attached to the request
4. The key server accepts it — the token is valid after all
5. They download and decrypt everything

**The three-layer fix (not yet implemented):**

**Layer 1 — Short-lived session tokens**
Instead of 1-hour tokens, issue tokens that expire in 60 seconds and are tied to a specific video session. By the time an attacker tries to reuse it elsewhere, it's already dead.

**Layer 2 — Server-side session tracking (Redis)**
The key server records: this token was used to start a session on device X with IP Y. If the same token arrives from a different IP or user agent, reject it immediately. One token, one device, one session. Redis is already planned in the stack for exactly this purpose.

**Layer 3 — Visible watermark (the real deterrent)**
Even if all technical measures are bypassed, the student's name and ID is burned into every frame of the video. Sharing that video on Telegram is self-incrimination. This is why watermark forensics is the most important feature of CipherStream — not the encryption.

**The honest truth:** You can never fully stop an authenticated user. They have legitimate access by definition. The goal is to make piracy **traceable and painful**, not impossible. Encryption stops anonymous attackers. Watermarking stops authenticated ones.

---

## License

Copyright (c) 2025 CipherStream. All Rights Reserved.

This software and its source code are proprietary and confidential. Unauthorized copying, distribution, or use of this software, in whole or in part, is strictly prohibited.
