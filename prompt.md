You are continuing development of CipherStream — an encrypted HLS video delivery
system built for Bangladeshi edtech platforms to prevent piracy.

# Your Job
Implement Phase X — Client-Side Key Hardening. This is a special security phase
outside the normal roadmap. No watermarking. No new auth logic. Purely hardening
how the AES decryption key is delivered and used on the client side.

---

# Full Codebase Context

## Directory Structure
CipherStream/
├── docker-compose.yml
├── keyserver/
│   ├── server.js
│   └── package.json
├── nginx/
│   ├── conf/default.conf
│   └── index.html
└── videos/
    └── sample/
        ├── index.m3u8
        ├── enc.key
        ├── enc.keyinfo
        └── seg000.ts ... seg011.ts

## docker-compose.yml
```yml
services:
  nginx:
    image: nginx:alpine
    ports:
      - "8080:80"
    volumes:
      - ./nginx/conf/default.conf:/etc/nginx/conf.d/default.conf
      - ./nginx/index.html:/usr/share/nginx/html/index.html
      - ./videos:/usr/share/nginx/videos
    depends_on:
      - keyserver

  keyserver:
    image: node:20-alpine
    working_dir: /app
    volumes:
      - ./keyserver:/app
      - ./videos:/videos
    ports:
      - "3000:3000"
    environment:
      - JWT_SECRET="amar12345tomar56789shobarmile@#$%^tarpore<>?/;'::"
      - URL_SIGNING_SECRET="cipherstream-url-signing-secret-change-before-production"
      - REDIS_URL=redis://host.docker.internal:6379/1
      - SEGMENT_BASE_URL=http://100.127.209.5:8080/videos/sample
      - KEY_SERVER_URL=http://100.127.209.5:3000
    command: sh -c "npm install && node server.js"
    extra_hosts:
      - "host.docker.internal:host-gateway"

```

## keyserver/server.js
```js
const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const crypto = require('crypto');
const Redis = require('ioredis');
const path = require('path');

const app = express();
const SECRET = process.env.JWT_SECRET;
const URL_SIGNING_SECRET = process.env.URL_SIGNING_SECRET;
const AES_KEY_PATH = '/videos/sample/enc.key';
const M3U8_PATH = '/videos/sample/index.m3u8';
const SEGMENT_BASE_URL = process.env.SEGMENT_BASE_URL || 'http://localhost:8080/videos/sample';

const TOKEN_TTL_SEC = 30;
const SESSION_TTL_SEC = 35;
const SIGNED_URL_TTL_SEC = 3600; // 1 hour — covers full VOD playback duration

// Redis
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379/1');
redis.on('connect', () => console.log('Redis connected'));
redis.on('error', (err) => console.error('Redis error:', err.message));

// In-memory users (plain text — upgrade to bcrypt + DB in Phase 6)
const USERS = [
    { id: 'u001', username: 'fahim',  password: '1234'  },
    { id: 'u002', username: 'shoyeb', password: '1234'  },
    { id: 'u003', username: 'admin',  password: 'admin' },
];

// CORS
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json());

// ─── Helpers ──────────────────────────────────────────────────────────────────

function issueToken(userId, username, sessionId) {
    return jwt.sign({ userId, username, sessionId }, SECRET, { expiresIn: TOKEN_TTL_SEC });
}

async function createSession(userId, username, userAgent) {
    const sessionId = crypto.randomUUID();

    const existingSessionId = await redis.get(`cipherstr:user-session:${userId}`);
    if (existingSessionId) {
        await redis.del(`cipherstr:session:${existingSessionId}`);
        console.log(`SESSION KILLED | userId: ${userId} | old sessionId: ${existingSessionId}`);
    }

    const sessionData = JSON.stringify({ userId, username, userAgent, issuedAt: Date.now() });
    await redis.set(`cipherstr:session:${sessionId}`, sessionData, 'EX', SESSION_TTL_SEC);
    await redis.set(`cipherstr:user-session:${userId}`, sessionId, 'EX', SESSION_TTL_SEC);

    return sessionId;
}

async function validateSession(sessionId, incomingUA) {
    const raw = await redis.get(`cipherstr:session:${sessionId}`);
    if (!raw) return { valid: false, reason: 'session not found (expired or killed)' };

    const session = JSON.parse(raw);

    if (session.userAgent !== incomingUA) {
        await redis.del(`cipherstr:session:${sessionId}`);
        await redis.del(`cipherstr:user-session:${session.userId}`);
        console.log(`UA MISMATCH | userId: ${session.userId} | sessionId: ${sessionId}`);
        return { valid: false, reason: 'user-agent mismatch' };
    }

    return { valid: true, session };
}

async function refreshSession(sessionId, userId, username, userAgent) {
    await redis.del(`cipherstr:session:${sessionId}`);
    const newSessionId = await createSession(userId, username, userAgent);
    return newSessionId;
}

// ─── Signed URL helpers ───────────────────────────────────────────────────────

function signSegmentUrl(userId, filename) {
    const exp = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SEC;
    const payload = `${userId}:${exp}:${filename}`;
    const sig = crypto
        .createHmac('sha256', URL_SIGNING_SECRET)
        .update(payload)
        .digest('hex');
    return { exp, sig };
}

function verifySegmentUrl(userId, exp, sig, filename) {
    // Check expiry first
    const now = Math.floor(Date.now() / 1000);
    if (now > exp) return { valid: false, reason: 'url expired' };

    // Recompute HMAC and compare
    const payload = `${userId}:${exp}:${filename}`;
    const expected = crypto
        .createHmac('sha256', URL_SIGNING_SECRET)
        .update(payload)
        .digest('hex');

    // Constant-time comparison to prevent timing attacks
    const sigBuf = Buffer.from(sig, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length) return { valid: false, reason: 'invalid signature' };
    if (!crypto.timingSafeEqual(sigBuf, expBuf)) return { valid: false, reason: 'invalid signature' };

    return { valid: true };
}

// ─── Auth middleware ───────────────────────────────────────────────────────────

async function requireAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token provided' });

    let payload;
    try {
        payload = jwt.verify(token, SECRET);
    } catch (err) {
        return res.status(403).json({ error: 'Invalid or expired token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`AUTH DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    req.user = payload;
    next();
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /login
app.post('/login', async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password)
        return res.status(400).json({ error: 'username and password required' });

    const user = USERS.find(u => u.username === username && u.password === password);
    if (!user) {
        console.log(`LOGIN FAILED | username: ${username}`);
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';

    try {
        const sessionId = await createSession(user.id, user.username, userAgent);
        const token = issueToken(user.id, user.username, sessionId);
        console.log(`LOGIN OK | userId: ${user.id} | username: ${user.username} | sessionId: ${sessionId}`);
        res.json({ token });
    } catch (err) {
        console.error('Login error:', err.message);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /refresh
app.post('/refresh', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token provided' });

    let payload;
    try {
        // Allow refresh of tokens up to 60s expired to handle slow connections
        payload = jwt.verify(token, SECRET, { clockTolerance: 60 });
    } catch (err) {
        return res.status(403).json({ error: 'Invalid token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`REFRESH DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    try {
        const newSessionId = await refreshSession(payload.sessionId, payload.userId, payload.username, userAgent);
        const newToken = issueToken(payload.userId, payload.username, newSessionId);
        console.log(`REFRESH OK | userId: ${payload.userId} | new sessionId: ${newSessionId}`);
        res.json({ token: newToken });
    } catch (err) {
        console.error('Refresh error:', err.message);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// GET /manifest — authenticated, returns rewritten m3u8 with signed segment URLs
app.get('/manifest', requireAuth, (req, res) => {
    let m3u8;
    try {
        m3u8 = fs.readFileSync(M3U8_PATH, 'utf8');
    } catch (err) {
        console.error('Failed to read m3u8:', err.message);
        return res.status(500).json({ error: 'Manifest not found' });
    }

    const userId = req.user.userId;
    const lines = m3u8.split('\n');

    const rewritten = lines.map(line => {
        const trimmed = line.trim();

        // Rewrite segment lines (seg*.ts)
        if (trimmed.match(/^seg\d+\.ts$/)) {
            const { exp, sig } = signSegmentUrl(userId, trimmed);
            return `${SEGMENT_BASE_URL}/${trimmed}?uid=${userId}&exp=${exp}&sig=${sig}`;
        }

        // Rewrite the key URI to point to our key server
        // #EXT-X-KEY:METHOD=AES-128,URI="...",IV=0x...
        if (trimmed.startsWith('#EXT-X-KEY')) {
            return trimmed.replace(/URI="[^"]*"/, `URI="${process.env.KEY_SERVER_URL || 'http://localhost:3000'}/key"`);
        }

        return line;
    }).join('\n');

    console.log(`MANIFEST SERVED | userId: ${userId} | username: ${req.user.username}`);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.send(rewritten);
});

// GET /key — validate JWT + session, serve AES key
app.get('/key', requireAuth, (req, res) => {
    console.log(`KEY SERVED | userId: ${req.user.userId} | username: ${req.user.username} | sessionId: ${req.user.sessionId}`);
    const key = fs.readFileSync(AES_KEY_PATH);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(key);
});

// GET /validate — called by Nginx auth_request to validate signed segment URLs
// Nginx forwards the full original request URI as the X-URI header.
// uid, exp, sig are parsed from the query string embedded in that URI.
// Must return 200 or 403. No body needed by Nginx.
app.get('/validate', (req, res) => {
    const uri = req.headers['x-uri'];

    if (!uri) {
        console.log('SEGMENT DENIED | missing x-uri header');
        return res.sendStatus(403);
    }

    // Parse the query string out of the URI
    // e.g. /videos/sample/seg000.ts?uid=u003&exp=...&sig=...
    const urlObj = new URL(uri, 'http://localhost');
    const uid = urlObj.searchParams.get('uid');
    const exp = urlObj.searchParams.get('exp');
    const sig = urlObj.searchParams.get('sig');
    const file = path.basename(urlObj.pathname);

    if (!uid || !exp || !sig) {
        console.log('SEGMENT DENIED | missing params in uri');
        return res.sendStatus(403);
    }

    if (!file || !file.endsWith('.ts')) {
        console.log('SEGMENT DENIED | invalid file in uri');
        return res.sendStatus(403);
    }

    const { valid, reason } = verifySegmentUrl(uid, parseInt(exp, 10), sig, file);

    if (!valid) {
        console.log(`SEGMENT DENIED | uid: ${uid} | file: ${file} | reason: ${reason}`);
        return res.sendStatus(403);
    }

    console.log(`SEGMENT ALLOWED | uid: ${uid} | file: ${file}`);
    res.sendStatus(200);
});

app.listen(3000, () => console.log('CipherStream key server running on port 3000'));

```

## nginx/conf/default.conf
```conf
server {
    listen 80;
    server_name _;

    # Docker's internal DNS resolver — required for Nginx to resolve service names
    resolver 127.0.0.11 valid=10s;
    set $keyserver http://keyserver:3000;

    # Block the AES key from ever being served directly
    location ~* \.key$ {
        deny all;
        return 403;
    }

    # Internal auth_request subrequest — never exposed publicly.
    # Passes uid, exp, sig from the original query string via headers
    # so /validate doesn't depend on query string forwarding behaviour.
    location = /_auth_segment {
        internal;
        proxy_pass $keyserver/validate;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        # Forward signed URL params as headers instead of query string
        proxy_set_header X-UID $arg_uid;
        proxy_set_header X-Exp $arg_exp;
        proxy_set_header X-Sig $arg_sig;
        proxy_set_header X-URI $request_uri;
    }

    location /videos/ {
        alias /usr/share/nginx/videos/;
        add_header Cache-Control no-cache;
        add_header Access-Control-Allow-Origin *;

        types {
            application/vnd.apple.mpegurl m3u8;
            video/mp2t ts;
        }

        # Gate all .ts segment requests through the key server signature check
        location ~* \.ts$ {
            auth_request /_auth_segment;
            error_page 401 403 = @segment_denied;

            add_header Cache-Control no-cache;
            add_header Access-Control-Allow-Origin *;
            types { video/mp2t ts; }
        }
    }

    location @segment_denied {
        default_type text/plain;
        return 403 "Segment access denied";
    }

    location / {
        root /usr/share/nginx/html;
        index index.html;
    }
}

```

## nginx/index.html
```html
<!DOCTYPE html>
<html>
<head>
    <title>CipherStream Demo</title>
    <script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { background: #111; color: #eee; font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; gap: 20px; }
        #login { display: flex; flex-direction: column; gap: 12px; width: 320px; }
        #login h2 { font-size: 1.2rem; color: #aaa; text-align: center; }
        #login input { padding: 10px 14px; border-radius: 6px; border: 1px solid #333; background: #1e1e1e; color: #eee; font-size: 1rem; }
        #login input:focus { outline: none; border-color: #555; }
        #login button { padding: 10px; border-radius: 6px; border: none; background: #e50914; color: white; font-size: 1rem; cursor: pointer; }
        #login button:hover { background: #c40812; }
        #error { color: #e50914; font-size: 0.9rem; text-align: center; min-height: 1.2em; }
        #player-wrap { display: none; flex-direction: column; align-items: center; gap: 12px; }
        video { width: 860px; border-radius: 8px; }
        #session-info { color: #555; font-size: 0.8rem; }
    </style>
</head>
<body>

    <div id="login">
        <h2>CipherStream</h2>
        <input id="username" type="text" placeholder="Username" autocomplete="username" />
        <input id="password" type="password" placeholder="Password" autocomplete="current-password" />
        <button onclick="login()">Sign In</button>
        <div id="error"></div>
    </div>

    <div id="player-wrap">
        <video id="player" controls></video>
        <div id="session-info"></div>
    </div>

    <script>
        const KEY_SERVER = 'http://100.127.209.5:3000';
        const REFRESH_INTERVAL_MS = 25000; // refresh every 25s (token lives 30s)

        let authToken = null;
        let refreshTimer = null;

        async function login() {
            const username = document.getElementById('username').value.trim();
            const password = document.getElementById('password').value;
            const errorEl = document.getElementById('error');
            errorEl.textContent = '';

            if (!username || !password) {
                errorEl.textContent = 'Please enter username and password.';
                return;
            }

            try {
                const res = await fetch(`${KEY_SERVER}/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, password })
                });

                const data = await res.json();

                if (!res.ok) {
                    errorEl.textContent = data.error || 'Login failed.';
                    return;
                }

                authToken = data.token;
                startPlayer(username);
                scheduleRefresh();

            } catch (err) {
                errorEl.textContent = 'Could not reach key server.';
            }
        }

        async function refreshToken() {
            if (!authToken) return;

            try {
                const res = await fetch(`${KEY_SERVER}/refresh`, {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + authToken }
                });

                if (!res.ok) {
                    console.warn('Session ended — refresh rejected.');
                    clearInterval(refreshTimer);
                    document.getElementById('session-info').textContent = 'Session ended. Please reload.';
                    return;
                }

                const data = await res.json();
                authToken = data.token;
                document.getElementById('session-info').textContent = `Token refreshed at ${new Date().toLocaleTimeString()}`;

            } catch (err) {
                console.warn('Refresh failed:', err.message);
            }
        }

        function scheduleRefresh() {
            refreshTimer = setInterval(refreshToken, REFRESH_INTERVAL_MS);
        }

        function startPlayer(username) {
            document.getElementById('login').style.display = 'none';
            const wrap = document.getElementById('player-wrap');
            wrap.style.display = 'flex';

            const video = document.getElementById('player');

            const hls = new Hls({
                xhrSetup: function(xhr, url) {
                    // Send auth token on manifest and key requests
                    if (url.includes(KEY_SERVER)) {
                        xhr.setRequestHeader('Authorization', 'Bearer ' + authToken);
                    }
                }
            });

            // Load manifest from key server (authenticated, returns signed m3u8)
            hls.loadSource(`${KEY_SERVER}/manifest`);
            hls.attachMedia(video);
        }

        document.addEventListener('keydown', e => {
            if (e.key === 'Enter') login();
        });
    </script>
</body>
</html>


```
---

# Current Key Flow (What You Are Replacing)

1. Browser fetches manifest from GET /manifest (JWT authenticated)
2. Manifest contains #EXT-X-KEY URI pointing to GET /key
3. hls.js fetches GET /key with Authorization: Bearer <token>
4. Key server validates JWT + Redis session → returns raw 16-byte AES key
5. hls.js decrypts segments on the fly

## The Problem
Any authenticated user can run this in the browser console and get the raw key:
fetch('http://<host>:3000/key', {
    headers: { 'Authorization': 'Bearer ' + authToken }
})
.then(res => res.arrayBuffer())
.then(buffer => console.log(new Uint8Array(buffer)));

---

# Phase X — What To Build

## Core Concept: Key Splitting + WASM Unwrapper

The real AES key (enc.key) is never transmitted. Instead:

realKey = XOR(halfA, halfB)

- halfA: server-side, session-bound, served encrypted per request
- halfB: baked into WASM binary at compile time, never transmitted
- XOR combination happens inside WASM memory, never exposed to JS scope
- hls.js receives the real key directly from WASM, never visible in DevTools

## What fetch('/key') Returns After Phase X
An encrypted blob. Useless without the WASM unwrapper.
The console attack is completely broken.

---

# Detailed Specification

## 1. Key Splitting Build Script (rotate.sh)

A bash script run manually every morning on the homelab (Arch Linux).

What it does:
1. Reads the real AES key from videos/sample/enc.key (16 raw bytes)
2. Generates a fresh random halfB (16 random bytes)
3. Derives halfA = XOR(realKey, halfB) — so XOR(halfA, halfB) = realKey
4. Compiles halfB into the WASM binary (C source → Emscripten → .wasm + .js glue)
5. Outputs the new halfA to a file the key server reads at request time
6. Copies the new WASM binary + JS glue to nginx/static/ for the browser to load
7. Prints a summary: old halfA hash, new halfA hash, rotation timestamp

The script must be fully automated — one command, no manual steps.
The script must be idempotent — safe to run multiple times.
The script must NOT require Docker containers to be restarted.
The script must NOT require the video to be re-encrypted.
The script must include a prerequisite check for Emscripten with exact
installation commands for Arch Linux (pacman / yay) if not found.

## 2. C Source for WASM Module (keyunwrap.c)

Responsibilities:
- Stores halfB as a static byte array (written at compile time by rotate.sh)
- Exports one function: unwrapKey(encryptedHalfA, sessionId, userId) → writes
  realKey into a shared output buffer
- Derives wrappingKey = first 16 bytes of SHA-256(sessionId + userId) internally
- Decrypts halfA using wrappingKey (AES-128-ECB, no IV needed for 16 bytes)
- XORs decrypted halfA with halfB
- Writes result into output buffer
- Zeros all intermediate values (halfA, wrappingKey, XOR intermediates)
  immediately after use — they must not linger in WASM linear memory
- Never logs, never exposes intermediate values
- Output buffer is also zeroed immediately after hls.js consumes the key

Session-derived wrapping key:
wrappingKey = first 16 bytes of SHA-256(sessionId + userId)
sessionId and userId are extracted from the JWT payload in JS and passed into WASM.

## 3. Key Server Changes (server.js)

New GET /key behavior:
- Still requires JWT + Redis session (requireAuth unchanged)
- Reads halfA from file (written by rotate.sh, read at request time not startup)
- Derives wrappingKey = first 16 bytes of SHA-256(sessionId + userId)
- Encrypts halfA with wrappingKey using AES-128-ECB
- Returns encrypted halfA blob (16 bytes)
- Raw halfA and realKey never appear in response
- Use Node.js built-in crypto module only — no new npm packages

## 4. Browser Changes (index.html)

New client-side flow:
1. After login, load WASM module dynamically from /static/keyunwrap.wasm
2. If WASM fails to load or instantiate for any reason → fail hard:
   - Show clear error message in UI
   - Do not fall back to direct key fetching
   - Do not attempt playback
   - Log error to console for debugging
3. Extract sessionId and userId from JWT payload (base64 decode, JSON parse)
4. Configure hls.js with a custom key loader (pLoader)
5. Custom key loader behavior:
   a. Fetches GET /key with Authorization: Bearer <token>
   b. Receives encrypted halfA blob
   c. Passes encrypted halfA + sessionId + userId to WASM unwrapKey()
   d. WASM returns real 16-byte AES key into output buffer
   e. JS reads key from buffer, passes to hls.js
   f. Output buffer in WASM is zeroed immediately after read
   g. Returns key to hls.js for decryption

## Critical JS Security Constraints

These are non-negotiable. The implementation must follow all of them:

### WASM Instance Isolation
- WASM instance must NEVER be assigned to any global variable (no window.wasm,
  no window.keyunwrap, nothing on the global scope)
- Instance reference must live inside a closure or IIFE only
- No external code can call unwrapKey() directly from the console

### Key Loader Isolation
- Custom pLoader must be defined inside a closure or IIFE
- hls.js instance and its config must not be accessible from the browser console
  after initialization
- No global reference to the hls instance (no window.hls, no global hls variable)

### Memory Discipline
- Real key must exist in JS memory for the minimum possible time
- Key is passed directly to hls.js and reference is not retained
- No logging of key bytes at any point, not even partial bytes

## 5. Nginx Changes (default.conf)

- Add /static/ location to serve WASM binary and JS glue
- WASM must be served with correct MIME type: application/wasm
- Cache-Control: no-cache on all /static/ files — daily rotation means browser
  must always fetch fresh binary

---

# Constraints

## Browser Target
Chrome and Chromium-based browsers, latest versions only.
Do not worry about Safari, Firefox, or legacy browsers.
Must work on latest stable Chrome on both desktop and Android.

## Fail Hard on WASM Load Failure
If WASM module fails to load or instantiate for any reason:
- Show clear error message in UI
- Do not fall back to direct key fetching under any circumstances
- Do not attempt playback
- Log error to console for debugging

## Toolchain
Developer has never used C or Emscripten before.
rotate.sh must include prerequisite check with exact Arch Linux install commands.

## No New Dependencies in keyserver
Use Node.js built-in crypto module only. No new npm packages.

## Daily Rotation
rotate.sh is run every morning manually. Rotation must not require:
- Re-encrypting video segments
- Restarting Docker containers
- Any manual steps beyond running the script

---

# Security Properties To Verify After Implementation

1. fetch('/key') from browser console returns encrypted blob, not raw key
2. Encrypted blob without WASM is useless — realKey is not derivable from it alone
3. WASM binary without server response is useless — halfB alone decrypts nothing
4. Daily rotation means decompiled WASM binary is stale within 24 hours
5. Session binding means encrypted halfA from one session doesn't work in another
6. WASM instance is not accessible from browser console — unwrapKey() not callable externally
7. hls.js instance and pLoader not accessible from browser console
8. Real key does not linger in WASM memory or JS memory after use
9. Fail hard — broken WASM means no playback, no fallback exposure

---

# Deliverables

Produce all of the following, complete and ready to use:

1. rotate.sh — full bash script with Emscripten prerequisite check and
   exact Arch Linux install commands
2. keyunwrap.c — C source with halfB placeholder that rotate.sh fills at
   compile time, with memory zeroing on all intermediates
3. keyserver/server.js — full updated file, not a diff
4. nginx/index.html — full updated file, not a diff
5. nginx/conf/default.conf — full updated file, not a diff
6. context/session_phasex.md — session doc following exact same format and
   structure as session_001.md through session_004.md

---

# Session Doc Format Reference

The session doc must follow this exact structure:
- Header: project name, date placeholder, status
- What Was Built This Session
- Changes Made (per file, same table/list format as previous sessions)
- Key Implementation Notes (the why behind non-obvious decisions)
- Security Properties Verified (same table format as previous sessions)
- Roadmap Status (checkbox list, Phase X marked complete, others unchanged)
- Architecture diagram (ASCII, updated to show Phase X key flow)
- How to Start Next Session

---

# Final Note

Do not ask clarifying questions. Do not explain your approach before coding.
Execute the full specification above and deliver all 6 deliverables completely.
