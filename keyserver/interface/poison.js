// keyserver/interface/poison.js
'use strict';

const crypto = require('crypto');
const config = require('../config');

// ─── Poison path ──────────────────────────────────────────────────────────────
//
// Called when /tip receives a missing or wrong nonce.
// Returns a token that:
//   - Has valid cs2. prefix and correct structural shape
//   - Passes all surface-level validation (prefix check, base64 decodable)
//   - Contains a sessionId that exists in Redis under a poison namespace
//   - Produces wrong key material at /eat — 16 garbage bytes, HTTP 200
//   - No error is returned at any step
//
// The attacker receives a valid-looking session. The video silently fails
// to decrypt. They debug the wrong thing.

/**
 * Generate a poison cs2. token.
 * The envelope is structurally identical to a real token but the sessionId
 * maps to a poison session that causes /eat to return wrong halfA bytes.
 *
 * @returns {string} poison token string starting with "cs2."
 */
function generatePoisonToken() {
    // Poison sessionId — UUID shape, prefixed to distinguish internally
    const poisonSessionId = 'ps-' + crypto.randomUUID();

    // Single-char field names matching real token shape
    // Garbage fields with plausible-looking values
    const envelope = {
        u: 'u' + Math.floor(Math.random() * 900 + 100),   // fake userId
        s: poisonSessionId,
        x: Math.floor(Date.now() / 1000) + 30,             // fake expiry

        // Garbage fields — plausible, randomly generated per issuance
        r: _randomHex(8),
        k: _randomBase64(12),
        f: Math.floor(Math.random() * 1000),
        p: _randomHex(4),
        q: _randomBase64(8),
    };

    const plaintext  = JSON.stringify(envelope);
    const encrypted  = _encryptEnvelope(plaintext);
    return 'cs2.' + encrypted;
}

/**
 * Check whether a decoded token payload is a poison token.
 * Inspects the sessionId — poison tokens have sessionIds prefixed "ps-".
 *
 * Accepts either the raw envelope object (with field "s") or the
 * normalised payload object (with field "sessionId") from verifyToken().
 *
 * @param {object} payload - decoded token payload or envelope
 * @returns {boolean}
 */
function isPoisonEnvelope(payload) {
    if (!payload) return false;
    // Normalised payload from verifyToken() uses sessionId
    const sid = payload.sessionId || payload.s;
    return typeof sid === 'string' && sid.startsWith('ps-');
}

// ─── Envelope encryption (shared with session.js) ────────────────────────────
//
// AES-256-GCM, key derived from TOKEN_SECRET.
// IV is random 12 bytes, prepended to ciphertext + authTag.
// Output: base64(iv + authTag + ciphertext)

function _encryptEnvelope(plaintext) {
    const key    = _deriveTokenKey();
    const iv     = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct     = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag    = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ct]).toString('base64');
}

function _deriveTokenKey() {
    return crypto.createHash('sha256').update(config.TOKEN_SECRET).digest();
}

function _randomHex(bytes) {
    return crypto.randomBytes(bytes).toString('hex');
}

function _randomBase64(bytes) {
    return crypto.randomBytes(bytes).toString('base64').replace(/[+/=]/g, '');
}

module.exports = {
    generatePoisonToken,
    isPoisonEnvelope,
};
