// keyserver/services/session.js 
'use strict';

const crypto  = require('crypto');
const jwt     = require('jsonwebtoken');
const Redis   = require('ioredis');
const config  = require('../config');

// ─── Redis client ─────────────────────────────────────────────────────────────

const redis = new Redis(config.REDIS_URL);
redis.on('connect', () => console.log('[session] Redis connected'));
redis.on('error',   (err) => console.error('[session] Redis error:', err.message));

// ─── Key helpers ──────────────────────────────────────────────────────────────

const sessionKey     = (sessionId) => `cipherstr:session:${sessionId}`;
const userSessionKey = (userId)    => `cipherstr:user-session:${userId}`;

// ─── Token ────────────────────────────────────────────────────────────────────

/**
 * Issue a signed JWT for the given user + session.
 */
function issueToken(userId, username, sessionId) {
    return jwt.sign(
        { userId, username, sessionId },
        config.JWT_SECRET,
        { expiresIn: config.TOKEN_TTL_SEC }
    );
}

/**
 * Verify a JWT. Optionally tolerates clock skew up to `clockTolerance` seconds
 * (used by /refresh to accept tokens that just expired on slow connections).
 *
 * Returns the decoded payload or throws.
 */
function verifyToken(token, clockTolerance = 0) {
    return jwt.verify(token, config.JWT_SECRET, { clockTolerance });
}

// ─── Session lifecycle ────────────────────────────────────────────────────────

/**
 * Create a new session for the given user.
 * Kills any existing session for the same userId first (single-session enforcement).
 *
 * @returns {string} sessionId
 */
async function createSession(userId, username, userAgent) {
    const sessionId = crypto.randomUUID();

    // Kill existing session if present
    const existingSessionId = await redis.get(userSessionKey(userId));
    if (existingSessionId) {
        await redis.del(sessionKey(existingSessionId));
        console.log(`[session] KILLED | userId: ${userId} | old sessionId: ${existingSessionId}`);
    }

    const sessionData = JSON.stringify({
        userId,
        username,
        userAgent,
        issuedAt: Date.now(),
    });

    await redis.set(sessionKey(sessionId),     sessionData,  'EX', config.SESSION_TTL_SEC);
    await redis.set(userSessionKey(userId),    sessionId,    'EX', config.SESSION_TTL_SEC);

    return sessionId;
}

/**
 * Validate a session by sessionId and incoming User-Agent.
 * On UA mismatch the session is killed immediately.
 *
 * @returns {{ valid: boolean, reason?: string, session?: object }}
 */
async function validateSession(sessionId, incomingUA) {
    const raw = await redis.get(sessionKey(sessionId));
    if (!raw) {
        return { valid: false, reason: 'session not found (expired or killed)' };
    }

    const session = JSON.parse(raw);

    if (session.userAgent !== incomingUA) {
        await redis.del(sessionKey(sessionId));
        await redis.del(userSessionKey(session.userId));
        console.log(`[session] UA MISMATCH | userId: ${session.userId} | sessionId: ${sessionId}`);
        return { valid: false, reason: 'user-agent mismatch' };
    }

    return { valid: true, session };
}

/**
 * Refresh a session — delete old session, create new one with a fresh sessionId + reset TTL.
 *
 * @returns {string} newSessionId
 */
async function refreshSession(sessionId, userId, username, userAgent) {
    await redis.del(sessionKey(sessionId));
    const newSessionId = await createSession(userId, username, userAgent);
    return newSessionId;
}

module.exports = {
    issueToken,
    verifyToken,
    createSession,
    validateSession,
    refreshSession,
};
