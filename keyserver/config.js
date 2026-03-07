// keyserver/config.js
'use strict';

// All environment variables read and validated here at startup.
// Any missing required variable kills the process immediately —
// a misconfigured server that silently serves wrong key material
// is worse than one that refuses to start.

const REQUIRED = [
    'TOKEN_SECRET',
    'URL_SIGNING_SECRET',
    'DATABASE_URL',
];

const missing = REQUIRED.filter(k => !process.env[k]);
if (missing.length > 0) {
    console.error(`[config] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
}

module.exports = {
    // TOKEN_SECRET: used to encrypt/decrypt cs2. token envelopes (AES-256-GCM)
    // Replaces JWT_SECRET. Must be kept secret. Change before production.
    TOKEN_SECRET:        process.env.TOKEN_SECRET,

    URL_SIGNING_SECRET:  process.env.URL_SIGNING_SECRET,
    DATABASE_URL:        process.env.DATABASE_URL,
    REDIS_URL:           process.env.REDIS_URL           || 'redis://localhost:6379/1',
    KEY_SERVER_URL:      process.env.KEY_SERVER_URL      || 'http://localhost:3000',
    SEGMENT_BASE_URL:    process.env.SEGMENT_BASE_URL    || 'http://localhost:8080/videos/sample',

    HALF_A_PATH:         '/videos/sample/halfA.bin',
    M3U8_PATH:           '/videos/sample/index.m3u8',

    TOKEN_TTL_SEC:       30,
    SESSION_TTL_SEC:     35,
    SIGNED_URL_TTL_SEC:  3600,

    PORT:                parseInt(process.env.PORT || '3000', 10),
};
