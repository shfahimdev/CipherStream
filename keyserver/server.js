const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const crypto = require('crypto');
const Redis = require('ioredis');
const path = require('path');

const app = express();
const SECRET = process.env.JWT_SECRET;
const URL_SIGNING_SECRET = process.env.URL_SIGNING_SECRET;
const HALF_A_PATH = '/videos/sample/halfA.bin';   // written by rotate.sh, read per-request
const M3U8_PATH = '/videos/sample/index.m3u8';
const SEGMENT_BASE_URL = process.env.SEGMENT_BASE_URL || 'http://localhost:8080/videos/sample';

const TOKEN_TTL_SEC = 30;
const SESSION_TTL_SEC = 35;
const SIGNED_URL_TTL_SEC = 3600; // 1 hour — covers full VOD playback duration

// ─── JWT Fragment Obfuscation Constants ───────────────────────────────────────
//
// The JWT is split into FRAG_COUNT equal fragments and placed at REAL_INDICES
// inside a 10-element array. The remaining slots are filled with garbage
// fragments of identical length and base64url character set.
//
// Reassembly order (client mirrors this): arr[0]+arr[1]+arr[9]+arr[7]+arr[5]

const FRAG_COUNT   = 5;
const TOTAL_SLOTS  = 10;
const REAL_INDICES = [0, 1, 9, 7, 5];           // positions of real fragments, in fragment order
const RESP_KEY     = 'Xi_Jinping_is_Gay';        // innocuous-looking response envelope key

const GARBAGE_INDICES = Array.from(
    { length: TOTAL_SLOTS },
    (_, i) => i
).filter(i => !REAL_INDICES.includes(i));        // [2, 3, 4, 6, 8]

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
    const now = Math.floor(Date.now() / 1000);
    if (now > exp) return { valid: false, reason: 'url expired' };

    const payload = `${userId}:${exp}:${filename}`;
    const expected = crypto
        .createHmac('sha256', URL_SIGNING_SECRET)
        .update(payload)
        .digest('hex');

    const sigBuf = Buffer.from(sig, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length) return { valid: false, reason: 'invalid signature' };
    if (!crypto.timingSafeEqual(sigBuf, expBuf)) return { valid: false, reason: 'invalid signature' };

    return { valid: true };
}

// ─── Phase X: Key wrapping helper ────────────────────────────────────────────
//
// wrappingKey = first 16 bytes of SHA-256(sessionId + userId)
// halfA is encrypted with wrappingKey using AES-128-ECB.
// The raw halfA and realKey are never transmitted.

function deriveWrappingKey(sessionId, userId) {
    const hash = crypto.createHash('sha256')
        .update(sessionId)
        .update(userId)
        .digest();
    return hash.slice(0, 16); // first 16 bytes → AES-128 key
}

function encryptHalfA(halfABuf, wrappingKey) {
    // AES-128-ECB: no IV, single 16-byte block
    const cipher = crypto.createCipheriv('aes-128-ecb', wrappingKey, null);
    cipher.setAutoPadding(false); // halfA is exactly 16 bytes, no padding needed
    const encrypted = Buffer.concat([cipher.update(halfABuf), cipher.final()]);
    return encrypted; // exactly 16 bytes
}

// ─── JWT Fragment Obfuscation helpers ─────────────────────────────────────────

const BASE64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Generate a cryptographically random base64url string of exactly `len` chars.
function randomBase64urlString(len) {
    // Use crypto.randomBytes for indistinguishability from real JWT fragments.
    const buf = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) {
        out += BASE64URL_CHARS[buf[i] % 64];
    }
    return out;
}

// Split `token` into exactly FRAG_COUNT equal-length fragments.
// JWT length is rarely divisible evenly, so the last fragment absorbs the
// remainder — but we pad all fragments to the same length with base64url chars
// so every slot in the array looks identical to an observer.
//
// Padding approach: pad shorter fragments on the right with random base64url
// chars, and prepend a 1-char length hint that the client strips.
// ── Simpler & more robust: just zero-pad to ceil length and let the client
//    know the true total length via a second innocuous field. ──────────────────
//
// We go even simpler: record the true token length alongside the array so the
// client can reconstruct without any per-fragment length metadata.
function obfuscateToken(token) {
    const totalLen  = token.length;
    const fragLen   = Math.ceil(totalLen / FRAG_COUNT);   // each real fragment length (last may be shorter)

    // Split into FRAG_COUNT real fragments, all padded to fragLen with random base64url
    const realFrags = [];
    for (let i = 0; i < FRAG_COUNT; i++) {
        const slice = token.slice(i * fragLen, (i + 1) * fragLen);
        const pad   = fragLen - slice.length;              // 0 for all but possibly the last
        realFrags.push(slice + (pad > 0 ? randomBase64urlString(pad) : ''));
    }

    // Build GARBAGE_INDICES.length garbage fragments, each exactly fragLen chars
    const garbageFrags = GARBAGE_INDICES.map(() => randomBase64urlString(fragLen));

    // Assemble the 10-slot array
    const slots = new Array(TOTAL_SLOTS);
    REAL_INDICES.forEach((slotIdx, fragOrder) => {
        slots[slotIdx] = realFrags[fragOrder];
    });
    GARBAGE_INDICES.forEach((slotIdx, garbageOrder) => {
        slots[slotIdx] = garbageFrags[garbageOrder];
    });

    return { slots, fragLen, totalLen };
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
        const token     = issueToken(user.id, user.username, sessionId);

        // ── Fragment obfuscation ──────────────────────────────────────────
        // Split the JWT into 5 real fragments + 5 garbage fragments,
        // placed at fixed indices [0,1,9,7,5] in a 10-slot array.
        // The client reassembles via arr[0]+arr[1]+arr[9]+arr[7]+arr[5],
        // then trims to `tl` (true length) to strip padding from the last fragment.
        const { slots, fragLen: fl, totalLen: tl } = obfuscateToken(token);

        console.log(`LOGIN OK | userId: ${user.id} | username: ${user.username} | sessionId: ${sessionId}`);

        // `fl` (fragment length) lets the client know how much of each slot is
        // real vs padding. `tl` (true length) lets it trim the final concat.
        res.json({ [RESP_KEY]: slots, fl, tl });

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
	const { slots, fragLen: fl, totalLen: tl } = obfuscateToken(newToken);
	res.json({ [RESP_KEY]: slots, fl, tl });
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

// GET /key — Phase X: returns encrypted halfA, not the raw AES key
//
// Flow:
//   1. Validate JWT + Redis session (requireAuth)
//   2. Read halfA from file (written by rotate.sh at rotation time)
//   3. Derive wrappingKey = first 16 bytes of SHA-256(sessionId + userId)
//   4. Encrypt halfA with wrappingKey using AES-128-ECB
//   5. Return 16-byte encrypted blob
//
// The console attack — fetch('/key') → raw AES key — is completely broken.
// The returned blob is useless without the WASM module containing halfB.
app.get('/key', requireAuth, (req, res) => {
    let halfA;
    try {
        halfA = fs.readFileSync(HALF_A_PATH);
    } catch (err) {
        console.error('Failed to read halfA:', err.message);
        return res.status(500).json({ error: 'Key material unavailable' });
    }

    if (halfA.length !== 16) {
        console.error(`halfA wrong size: ${halfA.length} bytes`);
        return res.status(500).json({ error: 'Key material corrupt' });
    }

    const { sessionId, userId } = req.user;

    const wrappingKey = deriveWrappingKey(sessionId, userId);
    const encryptedHalfA = encryptHalfA(halfA, wrappingKey);

    // Defensive: zero the local wrappingKey buffer after use
    wrappingKey.fill(0);

    console.log(`KEY SERVED (encrypted) | userId: ${userId} | sessionId: ${sessionId}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.send(encryptedHalfA);
});

// GET /validate — called by Nginx auth_request to validate signed segment URLs
app.get('/validate', (req, res) => {
    const uri = req.headers['x-uri'];

    if (!uri) {
        console.log('SEGMENT DENIED | missing x-uri header');
        return res.sendStatus(403);
    }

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
