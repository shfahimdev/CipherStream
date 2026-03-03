// keyserver/app.js 

'use strict';

const express  = require('express');
const path     = require('path');
const fs       = require('fs');
const config   = require('./config');
const session  = require('./services/session');
const cryptoSvc = require('./services/crypto');
const manifest = require('./services/manifest');
const users    = require('./services/users');

const app = express();

// ─── CORS ─────────────────────────────────────────────────────────────────────

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json());

// ─── Auth middleware ───────────────────────────────────────────────────────────

/**
 * Validate JWT + Redis session.
 * Attaches decoded payload to req.user on success.
 */
async function requireAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token      = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token provided' });

    let payload;
    try {
        payload = session.verifyToken(token);
    } catch (err) {
        return res.status(403).json({ error: 'Invalid or expired token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await session.validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`[auth] DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    req.user = payload;
    next();
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /login
app.post('/login', async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({ error: 'username and password required' });
    }

    const user = users.findUser(username, password);
    if (!user) {
        console.log(`[auth] LOGIN FAILED | username: ${username}`);
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';

    try {
        const sessionId = await session.createSession(user.id, user.username, userAgent);
        const token     = session.issueToken(user.id, user.username, sessionId);
        console.log(`[auth] LOGIN OK | userId: ${user.id} | username: ${user.username} | sessionId: ${sessionId}`);
        res.json({ token });
    } catch (err) {
        console.error('[auth] Login error:', err.message);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// POST /refresh
app.post('/refresh', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token      = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token provided' });

    let payload;
    try {
        // Allow refresh of tokens up to 60s expired to handle slow connections
        payload = session.verifyToken(token, 60);
    } catch (err) {
        return res.status(403).json({ error: 'Invalid token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await session.validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`[auth] REFRESH DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    try {
        const newSessionId = await session.refreshSession(
            payload.sessionId, payload.userId, payload.username, userAgent
        );
        const newToken = session.issueToken(payload.userId, payload.username, newSessionId);
        console.log(`[auth] REFRESH OK | userId: ${payload.userId} | new sessionId: ${newSessionId}`);
        res.json({ token: newToken });
    } catch (err) {
        console.error('[auth] Refresh error:', err.message);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// GET /manifest — authenticated, returns rewritten m3u8 with signed segment URLs
app.get('/manifest', requireAuth, async (req, res) => {
    try {
        const m3u8 = await manifest.buildManifest(req.user.userId);
        console.log(`[manifest] SERVED | userId: ${req.user.userId} | username: ${req.user.username}`);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.send(m3u8);
    } catch (err) {
        console.error('[manifest] Error:', err.message);
        res.status(500).json({ error: 'Manifest unavailable' });
    }
});

// GET /key — returns encrypted halfA (session-bound AES-128-ECB ciphertext)
app.get('/key', requireAuth, (req, res) => {
    let halfA;
    try {
        halfA = fs.readFileSync(config.HALF_A_PATH);
    } catch (err) {
        console.error('[key] Failed to read halfA:', err.message);
        return res.status(500).json({ error: 'Key material unavailable' });
    }

    if (halfA.length !== 16) {
        console.error(`[key] halfA wrong size: ${halfA.length} bytes`);
        return res.status(500).json({ error: 'Key material corrupt' });
    }

    const { sessionId, userId } = req.user;

    const wrappingKey  = cryptoSvc.deriveWrappingKey(sessionId, userId);
    const encryptedHalfA = cryptoSvc.encryptHalfA(halfA, wrappingKey);
    wrappingKey.fill(0);

    console.log(`[key] SERVED (encrypted) | userId: ${userId} | sessionId: ${sessionId}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.send(encryptedHalfA);
});

// GET /validate — internal, called by Nginx auth_request for segment gating
app.get('/validate', (req, res) => {
    const uri = req.headers['x-uri'];

    if (!uri) {
        console.log('[validate] DENIED | missing x-uri header');
        return res.sendStatus(403);
    }

    const urlObj = new URL(uri, 'http://localhost');
    const uid    = urlObj.searchParams.get('uid');
    const exp    = urlObj.searchParams.get('exp');
    const sig    = urlObj.searchParams.get('sig');
    const file   = path.basename(urlObj.pathname);

    if (!uid || !exp || !sig) {
        console.log('[validate] DENIED | missing params in uri');
        return res.sendStatus(403);
    }

    if (!file || !file.endsWith('.ts')) {
        console.log('[validate] DENIED | invalid file in uri');
        return res.sendStatus(403);
    }

    const { valid, reason } = cryptoSvc.verifySegmentUrl(uid, parseInt(exp, 10), sig, file);

    if (!valid) {
        console.log(`[validate] DENIED | uid: ${uid} | file: ${file} | reason: ${reason}`);
        return res.sendStatus(403);
    }

    console.log(`[validate] ALLOWED | uid: ${uid} | file: ${file}`);
    res.sendStatus(200);
});

module.exports = app;
