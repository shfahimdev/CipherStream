const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const crypto = require('crypto');
const Redis = require('ioredis');

const app = express();
const SECRET = process.env.JWT_SECRET;
const AES_KEY_PATH = '/videos/sample/enc.key';

const TOKEN_TTL_SEC = 30;      // JWT lifetime
const SESSION_TTL_SEC = 35;    // Redis TTL — slightly longer than token to avoid race on refresh

// Redis
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379/1');
redis.on('connect', () => console.log('Redis connected'));
redis.on('error', (err) => console.error('Redis error:', err.message));

// In-memory users (plain text — upgrade to bcrypt + DB in Phase 6)
const USERS = [
    { id: 'u001', username: 'fahim', password: '1234' },
    { id: 'u002', username: 'shoyeb',   password: '1234' },
    { id: 'u003', username: 'admin', password: 'admin'   },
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

    // Kill any existing session for this user (concurrent session limit = 1)
    const existingSessionId = await redis.get(`cipherstr:user-session:${userId}`);
    if (existingSessionId) {
        await redis.del(`cipherstr:session:${existingSessionId}`);
        console.log(`SESSION KILLED | userId: ${userId} | old sessionId: ${existingSessionId}`);
    }

    // Store new session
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
        // UA mismatch — kill the session immediately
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

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /login
app.post('/login', async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({ error: 'username and password required' });
    }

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

// POST /refresh — silent token refresh (called by player every 25s)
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

// GET /key
app.get('/key', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        console.log('KEY DENIED | no token');
        return res.status(403).json({ error: 'No token provided' });
    }

    let payload;
    try {
        payload = jwt.verify(token, SECRET);
    } catch (err) {
        console.log('KEY DENIED | invalid or expired token');
        return res.status(403).json({ error: 'Invalid or expired token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`KEY DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    console.log(`KEY SERVED | userId: ${payload.userId} | username: ${payload.username} | sessionId: ${payload.sessionId}`);
    const key = fs.readFileSync(AES_KEY_PATH);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(key);
});

app.listen(3000, () => console.log('CipherStream key server running on port 3000'));
