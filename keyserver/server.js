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
