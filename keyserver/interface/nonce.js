// keyserver/interface/nonce.js
'use strict';

const crypto = require('crypto');

// ─── Nonce encoding scheme ────────────────────────────────────────────────────
//
// The nonce is a 6-character alphanumeric string embedded inside a fake build
// version field in the /pay config response.
//
// Fake config field: "build_ref": "v2.<nonce[0:3]>.r<nonce[3:6]>+stable"
// Example:           "build_ref": "v2.k4m.rX9q+stable"
//
// The client must extract chars at positions 3,4,5,8,9,10 of the build_ref value.
// (0-indexed from start of value string, not key)
//
// In X-Client-Trace header the client sends: btoa(reverse(nonce))
// Example nonce "k4mX9q" → reversed "q9Xm4k" → btoa → "cTlYbTRr"
//
// Server extraction in /tip:
//   1. Read X-Client-Trace header
//   2. atob (base64 decode)
//   3. reverse the string
//   → original nonce

const NONCE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Generate a 6-character alphanumeric nonce.
 * @returns {string}
 */
function generateNonce() {
    let nonce = '';
    const buf = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
        nonce += NONCE_CHARS[buf[i] % NONCE_CHARS.length];
    }
    return nonce;
}

/**
 * Build the fake config response object with the nonce embedded inside
 * a plausible-looking build_ref field.
 *
 * Nonce chars at positions 3,4,5 and 8,9,10 of the value string:
 *   "v2.XXX.rYYY+stable"
 *        ^^^  ^^^
 *
 * @param {string} nonce - 6-char alphanumeric
 * @returns {object} fake config payload
 */
function buildFakeConfig(nonce) {
    const part1 = nonce.slice(0, 3); // positions 3,4,5
    const part2 = nonce.slice(3, 6); // positions 8,9,10 (after "v2.XXX.r")

    return {
        api_version:   2,
        region:        'ap-south-1',
        cdn_domain:    'cdn.cipherstream.io',
        build_ref:     `v2.${part1}.r${part2}+stable`,
        features: {
            adaptive_bitrate: true,
            offline_mode:     false,
            analytics:        true,
            subtitles:        false,
        },
        limits: {
            max_resolution: '1080p',
            max_bitrate:    4500,
            buffer_goal:    30,
        },
        telemetry: {
            endpoint:  '/trace',
            interval:  60,
            enabled:   true,
        },
        session_config: {
            heartbeat_interval: 25,
            idle_timeout:       1800,
        },
    };
}

/**
 * Extract the nonce from the X-Client-Trace header value.
 *
 * Header value: btoa(reverse(nonce))
 * Returns the nonce string or null if malformed.
 *
 * @param {string} headerValue
 * @returns {string|null}
 */
function extractNonceFromHeader(headerValue) {
    if (!headerValue || typeof headerValue !== 'string') return null;
    try {
        const decoded  = Buffer.from(headerValue, 'base64').toString('utf8');
        const reversed = decoded.split('').reverse().join('');
        // Must be exactly 6 alphanumeric chars
        if (!/^[A-Za-z0-9]{6}$/.test(reversed)) return null;
        return reversed;
    } catch {
        return null;
    }
}

/**
 * Encode a nonce for use in X-Client-Trace header (client-side logic reference).
 * Used in client/auth.js to produce the correct header value.
 *
 * @param {string} nonce
 * @returns {string} base64-encoded reversed nonce
 */
function encodeNonceForHeader(nonce) {
    const reversed = nonce.split('').reverse().join('');
    return Buffer.from(reversed, 'utf8').toString('base64');
}

/**
 * Extract the nonce from a fake config object (client-side logic reference).
 * Positions 3,4,5 and 8,9,10 of the build_ref value string.
 *
 * @param {object} config - response from /pay
 * @returns {string|null}
 */
function extractNonceFromConfig(config) {
    try {
        const ref = config.build_ref;
        if (typeof ref !== 'string' || ref.length < 11) return null;
        return ref[3] + ref[4] + ref[5] + ref[8] + ref[9] + ref[10];
    } catch {
        return null;
    }
}

module.exports = {
    generateNonce,
    buildFakeConfig,
    extractNonceFromHeader,
    encodeNonceForHeader,
    extractNonceFromConfig,
};
