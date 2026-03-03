// keysever/services/crypto.js 
'use strict';

const crypto = require('crypto');
const config = require('../config');

// ─── Key wrapping ─────────────────────────────────────────────────────────────

/**
 * Derive a 16-byte AES-128 wrapping key from sessionId and userId.
 * wrappingKey = first 16 bytes of SHA-256(sessionId + userId)
 *
 * Must match the derivation in keyunwrap.c exactly.
 *
 * @returns {Buffer} 16 bytes
 */
function deriveWrappingKey(sessionId, userId) {
    const hash = crypto.createHash('sha256')
        .update(sessionId)
        .update(userId)
        .digest();
    return hash.slice(0, 16);
}

/**
 * Encrypt halfA (16 bytes) with the given wrapping key using AES-128-ECB.
 * The raw AES key is never transmitted — only this ciphertext leaves the server.
 *
 * @param {Buffer} halfABuf   - exactly 16 bytes
 * @param {Buffer} wrappingKey - exactly 16 bytes
 * @returns {Buffer} 16 bytes ciphertext
 */
function encryptHalfA(halfABuf, wrappingKey) {
    const cipher = crypto.createCipheriv('aes-128-ecb', wrappingKey, null);
    cipher.setAutoPadding(false); // halfA is exactly 16 bytes, no padding needed
    return Buffer.concat([cipher.update(halfABuf), cipher.final()]);
}

// ─── Signed segment URLs ──────────────────────────────────────────────────────

/**
 * Generate HMAC-SHA256 signature for a segment URL.
 * Payload: `${userId}:${exp}:${filename}`
 *
 * @returns {{ exp: number, sig: string }}
 */
function signSegmentUrl(userId, filename) {
    const exp     = Math.floor(Date.now() / 1000) + config.SIGNED_URL_TTL_SEC;
    const payload = `${userId}:${exp}:${filename}`;
    const sig     = crypto
        .createHmac('sha256', config.URL_SIGNING_SECRET)
        .update(payload)
        .digest('hex');
    return { exp, sig };
}

/**
 * Verify a signed segment URL.
 * Uses timing-safe comparison to prevent timing attacks.
 *
 * @returns {{ valid: boolean, reason?: string }}
 */
function verifySegmentUrl(userId, exp, sig, filename) {
    const now = Math.floor(Date.now() / 1000);
    if (now > exp) return { valid: false, reason: 'url expired' };

    const payload  = `${userId}:${exp}:${filename}`;
    const expected = crypto
        .createHmac('sha256', config.URL_SIGNING_SECRET)
        .update(payload)
        .digest('hex');

    const sigBuf = Buffer.from(sig,      'hex');
    const expBuf = Buffer.from(expected, 'hex');

    if (sigBuf.length !== expBuf.length) return { valid: false, reason: 'invalid signature' };
    if (!crypto.timingSafeEqual(sigBuf, expBuf)) return { valid: false, reason: 'invalid signature' };

    return { valid: true };
}

module.exports = {
    deriveWrappingKey,
    encryptHalfA,
    signSegmentUrl,
    verifySegmentUrl,
};
