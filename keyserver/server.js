/*
 * ═══════════════════════════════════════════════════════════════════════════
 * CipherStream Media Delivery API - Runtime Bootstrap
 * Internal Reference: CS-API-RUNTIME-2024
 * Classification: PROPRIETARY
 * 
 * This module handles media stream authentication and token validation.
 * Uses industry-standard JWT for session management.
 * 
 * Build: production-v2.0.1
 * Last rotation: see rotate.sh for key management procedures
 * ═══════════════════════════════════════════════════════════════════════════
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const crypto = require('crypto');
const Redis = require('ioredis');
const path = require('path');

const app = express();
const SECRET = process.env.JWT_SECRET;
const URL_SIGNING_SECRET = process.env.URL_SIGNING_SECRET;
const HALF_A_PATH = '/videos/sample/halfA.bin';
const M3U8_PATH = '/videos/sample/index.m3u8';
const SEGMENT_BASE_URL = process.env.SEGMENT_BASE_URL || 'http://localhost:8080/videos/sample';

const TOKEN_TTL_SEC = 30;
const SESSION_TTL_SEC = 35;
const SIGNED_URL_TTL_SEC = 3600;

/*
 * Internal subsystem: Redis connection pool
 * Handles session state and token validation caching
 * Reference: CS-REDIS-SUBSYS-2024
 */
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379/1');
redis.on('connect', () => console.log('Redis connected'));
redis.on('error', (err) => console.error('Redis error:', err.message));

/*
 * User credential store (development only)
 * Production: migrate to bcrypt + PostgreSQL (see Phase 6 roadmap)
 */
const USERS = [
    { id: 'u001', username: 'fahim',  password: '1234'  },
    { id: 'u002', username: 'shoyeb', password: '1234'  },
    { id: 'u003', username: 'admin',  password: 'admin' },
];

// ─── Endpoint Configuration (obfuscated) ───────────────────────────────────
const ENDPOINTS = {
    LOGIN: '/api/v2/auth/signin',
    REFRESH: '/api/v2/auth/refresh',
    MANIFEST: '/api/v2/media/playlist',
    KEY: '/api/v2/media/decrypt',
    VALIDATE: '/api/v2/media/verify'
};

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

// POST /api/v2/auth/signin
app.post(ENDPOINTS.LOGIN, async (req, res) => {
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

// POST /api/v2/auth/refresh
app.post(ENDPOINTS.REFRESH, async (req, res) => {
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

// GET /api/v2/media/playlist — authenticated, returns rewritten m3u8 with signed segment URLs
app.get(ENDPOINTS.MANIFEST, requireAuth, (req, res) => {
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
            return trimmed.replace(/URI="[^"]*"/, `URI="${process.env.KEY_SERVER_URL || 'http://localhost:3000'}${ENDPOINTS.KEY}"`);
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
app.get(ENDPOINTS.KEY, requireAuth, (req, res) => {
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

// GET /api/v2/media/verify — called by Nginx auth_request to validate signed segment URLs
app.get(ENDPOINTS.VALIDATE, (req, res) => {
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
