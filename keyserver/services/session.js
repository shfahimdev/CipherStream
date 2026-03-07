// keyserver/services/session.js
'use strict';

const crypto = require('crypto');
const Redis  = require('ioredis');
const config = require('../config');

// ─── Redis client ─────────────────────────────────────────────────────────────

const redis = new Redis(config.REDIS_URL);
redis.on('connect', () => console.log('[session] Redis connected'));
redis.on('error',   (err) => console.error('[session] Redis error:', err.message));

// ─── Key helpers ──────────────────────────────────────────────────────────────

const sessionKey     = (sessionId) => `cipherstr:session:${sessionId}`;
const userSessionKey = (userId)    => `cipherstr:user-session:${userId}`;
const nonceKey       = (n)         => `cipherstr:nonce:${n}`;

// ─── Token — cs2. encrypted envelope ─────────────────────────────────────────
//
// Token shape: "cs2." + base64(iv + authTag + ciphertext)
//
// No dots inside the base64 blob. No three-part JWT structure.
// Standard JWT decoders produce nothing useful.
//
// Envelope (JSON, encrypted with AES-256-GCM, key derived from TOKEN_SECRET):
//   Real fields (single-char names):
//     u  → userId
//     s  → sessionId
//     x  → expiry (unix timestamp)
//     v  → vendorId (Phase 4)
//   Garbage fields (5–6, plausible values, random per issuance):
//     r, k, f, p, q, j
//
// Decryption: AES-256-GCM, key = SHA-256(TOKEN_SECRET)
// Authentication: GCM auth tag — tampered tokens fail to decrypt

/**
 * Issue a cs2. token for the given user + session.
 *
 * @param {string} userId
 * @param {string} username
 * @param {string} sessionId
 * @param {string} [vendorId]  Phase 4 — optional for demo, required in production
 * @returns {string} cs2. token
 */
function issueToken(userId, username, sessionId, vendorId) {
    const now = Math.floor(Date.now() / 1000);

    const envelope = {
        u: userId,
        n: username,
        s: sessionId,
        v: vendorId || '',  // Phase 4: vendor_id in token
        x: now + config.TOKEN_TTL_SEC,

        // Garbage fields — plausible, randomly generated, same shape every time
        r: _randomHex(8),
        k: _randomB64(12),
        f: Math.floor(Math.random() * 9000 + 1000),
        p: _randomHex(4),
        q: _randomB64(8),
        j: Math.floor(Math.random() * 999 + 1),
    };

    const plaintext = JSON.stringify(envelope);
    const encrypted = _encryptEnvelope(plaintext);
    return 'cs2.' + encrypted;
}

/**
 * Verify a cs2. token. Returns the decoded envelope payload.
 * Throws on invalid prefix, decryption failure, or expiry.
 *
 * @param {string} token
 * @param {number} clockTolerance  seconds of extra tolerance (for /bill refresh)
 * @returns {{ userId, username, sessionId, vendorId }}
 */
function verifyToken(token, clockTolerance = 0) {
    if (!token || !token.startsWith('cs2.')) {
        throw new Error('invalid token prefix');
    }

    const b64     = token.slice(4);
    const plaintext = _decryptEnvelope(b64); // throws on GCM auth failure

    let envelope;
    try {
        envelope = JSON.parse(plaintext);
    } catch {
        throw new Error('envelope parse failed');
    }

    const now = Math.floor(Date.now() / 1000);
    if (!envelope.x || now > envelope.x + clockTolerance) {
        throw new Error('token expired');
    }

    if (!envelope.u || !envelope.s) {
        throw new Error('envelope missing required fields');
    }

    return {
        userId:    envelope.u,
        username:  envelope.n || '',
        sessionId: envelope.s,
        vendorId:  envelope.v || '',  // Phase 4
        // Expose full envelope for poison detection
        _envelope: envelope,
    };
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

    await redis.set(sessionKey(sessionId),  sessionData, 'EX', config.SESSION_TTL_SEC);
    await redis.set(userSessionKey(userId), sessionId,   'EX', config.SESSION_TTL_SEC);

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

    const sess = JSON.parse(raw);

    if (sess.userAgent !== incomingUA) {
        await redis.del(sessionKey(sessionId));
        await redis.del(userSessionKey(sess.userId));
        console.log(`[session] UA MISMATCH | userId: ${sess.userId} | sessionId: ${sessionId}`);
        return { valid: false, reason: 'user-agent mismatch' };
    }

    return { valid: true, session: sess };
}

/**
 * Refresh a session — delete old, create new with fresh sessionId + reset TTL.
 *
 * @returns {string} newSessionId
 */
async function refreshSession(sessionId, userId, username, userAgent) {
    await redis.del(sessionKey(sessionId));
    return createSession(userId, username, userAgent);
}

// ─── Nonce lifecycle ──────────────────────────────────────────────────────────

/**
 * Store a nonce in Redis with a short TTL.
 * Called by /pay after generating the nonce.
 */
async function storeNonce(n) {
    await redis.set(nonceKey(n), '1', 'EX', 120);
}

/**
 * Verify a nonce exists in Redis and delete it (single-use).
 * Returns true if valid and consumed, false if not found.
 *
 * @param {string} n
 * @returns {boolean}
 */
async function verifyAndConsumeNonce(n) {
    if (!n || typeof n !== 'string') return false;
    const result = await redis.get(nonceKey(n));
    if (!result) return false;
    await redis.del(nonceKey(n));
    return true;
}

// ─── Envelope crypto ──────────────────────────────────────────────────────────
//
// AES-256-GCM. Key = SHA-256(TOKEN_SECRET).
// Layout: base64(iv[12] + authTag[16] + ciphertext[N])

function _deriveTokenKey() {
    return crypto.createHash('sha256').update(config.TOKEN_SECRET).digest();
}

function _encryptEnvelope(plaintext) {
    const key    = _deriveTokenKey();
    const iv     = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct     = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag    = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ct]).toString('base64');
}

function _decryptEnvelope(b64) {
    const buf    = Buffer.from(b64, 'base64');
    const iv     = buf.slice(0, 12);
    const tag    = buf.slice(12, 28);
    const ct     = buf.slice(28);
    const key    = _deriveTokenKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch {
        throw new Error('token decryption failed');
    }
}

function _randomHex(bytes)  { return crypto.randomBytes(bytes).toString('hex'); }
function _randomB64(bytes)  { return crypto.randomBytes(bytes).toString('base64').replace(/[+/=]/g, ''); }

module.exports = {
    issueToken,
    verifyToken,
    createSession,
    validateSession,
    refreshSession,
    storeNonce,
    verifyAndConsumeNonce,
};
