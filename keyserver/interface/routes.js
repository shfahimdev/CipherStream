// keyserver/interface/routes.js
'use strict';

const express   = require('express');
const path      = require('path');
const fs        = require('fs');
const config    = require('../config');
const session   = require('../services/session');
const cryptoSvc = require('../services/crypto');
const manifest  = require('../services/manifest');
const users     = require('../services/users');
const nonce     = require('./nonce');
const poison    = require('./poison');

const router = express.Router();

// ─── /pay — fake config endpoint, nonce embedded in build_ref ─────────────────
//
// Client hits this before login. Returns plausible-looking app config JSON.
// The nonce is encoded non-obviously in the build_ref field:
//   chars at positions 3,4,5 and 8,9,10 of "v2.XXX.rYYY+stable"
//
// The generated nonce is stored server-side in a short-lived Redis key
// so /tip can verify it matches what was issued.
// TTL: 120s — enough for a normal login flow, short enough to limit replay.

router.get('/pay', async (req, res) => {
    const n = nonce.generateNonce();

    // Store nonce in Redis with short TTL — /tip will verify and delete it
    try {
        await session.storeNonce(n);
    } catch (err) {
        console.error('[pay] Failed to store nonce:', err.message);
        // Return config anyway — /tip will just fail to verify, routing to poison
    }

    const fakeConfig = nonce.buildFakeConfig(n);
    res.json(fakeConfig);
});

// ─── /tip — login ──────────────────────────────────────────────────────────────
//
// Expects: POST { username, password }
// Nonce must be present in X-Client-Trace header as btoa(reverse(nonce)).
//
// Valid nonce   → auth → real session → real cs2. token
// Invalid nonce → poison path → fake cs2. token (valid shape, wrong key material)
//
// No error distinguishes the two paths. Both return HTTP 200 with a token.

router.post('/tip', async (req, res) => {
    const { username, password } = req.body || {};
    const traceHeader = req.headers['x-client-trace'];
    const userAgent   = req.headers['user-agent'] || 'unknown';

    // Extract and verify nonce
    const submittedNonce = nonce.extractNonceFromHeader(traceHeader);
    const nonceValid     = submittedNonce
        ? await session.verifyAndConsumeNonce(submittedNonce)
        : false;

    if (!nonceValid) {
        // Poison path — return fake token, no error
        console.log(`[tip] POISON PATH | nonce invalid or missing | username: ${username || '?'}`);
        const poisonToken = poison.generatePoisonToken();
        return res.json({ token: poisonToken });
    }

    // Valid nonce — proceed with real authentication
    if (!username || !password) {
        // Still return a poison token — never reveal why login failed structurally
        const poisonToken = poison.generatePoisonToken();
        return res.json({ token: poisonToken });
    }

    const user = users.findUser(username, password);
    if (!user) {
        console.log(`[tip] LOGIN FAILED | username: ${username}`);
        // Poison token — attacker sees same shape as success
        const poisonToken = poison.generatePoisonToken();
        return res.json({ token: poisonToken });
    }

    try {
        const sessionId = await session.createSession(user.id, user.username, userAgent);
        const token     = session.issueToken(user.id, user.username, sessionId, user.vendor_id);
        console.log(`[tip] LOGIN OK | userId: ${user.id} | username: ${user.username} | sessionId: ${sessionId}`);
        // sessionId and userId returned alongside token so client can bind WASM unwrap
        res.json({ token, sessionId, userId: user.id });
    } catch (err) {
        console.error('[tip] Session error:', err.message);
        const poisonToken = poison.generatePoisonToken();
        res.json({ token: poisonToken });
    }
});

// ─── /drink — manifest ────────────────────────────────────────────────────────
//
// Authenticated. Returns the rewritten m3u8 for the user.
// Also injects a hidden value into the response — a short HMAC derived from
// sessionId, used as a proof-of-manifest-fetch that /eat requires.
//
// The hidden value is embedded in the manifest as a comment line:
//   #EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="<hmac>"
//
// This looks like a standard HLS session data tag. It's not checked by hls.js.
// The client must extract it and include it in the /eat request header X-Drink-Token.
// Missing or wrong value at /eat → 16 garbage bytes, HTTP 200.

router.get('/drink', requireAuth, async (req, res) => {
    const { userId, sessionId, username } = req.user;

    // Derive the drink token: HMAC-SHA256(sessionId, URL_SIGNING_SECRET)[0:16] hex
    const drinkToken = cryptoSvc.deriveDrinkToken(sessionId);

    try {
        // Pass session object to buildManifest for watermark routing
        let m3u8 = await manifest.buildManifest({ userId, vendorId: req.user.vendorId || 'Ciphershala' });

        // Inject hidden value as a session data tag before the first segment
        const injectedTag = `#EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="${drinkToken}"`;
        // Insert after the last header line (before first segment discontinuity marker or segment)
        m3u8 = m3u8.replace(
            /(#EXTINF:)/,
            `${injectedTag}\n$1`
        );

        console.log(`[drink] SERVED | userId: ${userId} | username: ${username}`);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.send(m3u8);
    } catch (err) {
        console.error('[drink] Error:', err.message);
        res.status(500).json({ error: 'Unavailable' });
    }
});

// ─── /eat — encrypted halfA ───────────────────────────────────────────────────
//
// Authenticated. Returns 16 bytes of AES-128-ECB ciphertext (encrypted halfA).
//
// Requires X-Drink-Token header containing the drink token from /drink.
// Missing or wrong token → returns 16 garbage bytes, HTTP 200 (no error).
//
// This means:
//   - WASM receives garbage, produces garbage realKey
//   - hls.js gets a wrong key, video silently fails to decrypt
//   - No error at any layer
//
// An attacker who fetches /eat without first fetching /drink gets garbage.
// An attacker who replays a drink token from a different session gets garbage.

router.get('/eat', requireAuth, (req, res) => {
    const { sessionId, userId } = req.user;
    const drinkHeader = req.headers['x-drink-token'];

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');

    // Verify drink token
    const expectedDrinkToken = cryptoSvc.deriveDrinkToken(sessionId);
    const drinkValid = drinkHeader && cryptoSvc.timingSafeCompare(drinkHeader, expectedDrinkToken);

    if (!drinkValid) {
        // Return 16 garbage bytes — no error, no distinguishing signal
        console.log(`[eat] POISON BYTES | userId: ${userId} | drink token missing or wrong`);
        const garbage = require('crypto').randomBytes(16);
        return res.send(garbage);
    }

    // Real path — read halfA, encrypt, return
    let halfA;
    try {
        halfA = fs.readFileSync(config.HALF_A_PATH);
    } catch (err) {
        console.error('[eat] Failed to read halfA:', err.message);
        return res.send(require('crypto').randomBytes(16));
    }

    if (halfA.length !== 16) {
        console.error(`[eat] halfA wrong size: ${halfA.length}`);
        return res.send(require('crypto').randomBytes(16));
    }

    const wrappingKey    = cryptoSvc.deriveWrappingKey(sessionId, userId);
    const encryptedHalfA = cryptoSvc.encryptHalfA(halfA, wrappingKey);
    wrappingKey.fill(0);

    console.log(`[eat] SERVED (encrypted) | userId: ${userId} | sessionId: ${sessionId}`);
    res.send(encryptedHalfA);
});

// ─── /bill — token refresh ────────────────────────────────────────────────────
//
// Accepts current Bearer token (with 60s clock tolerance for slow connections).
// Returns new cs2. token with new sessionId.

router.post('/bill', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token      = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token' });

    let payload;
    try {
        payload = session.verifyToken(token, 60);
    } catch {
        return res.status(403).json({ error: 'Invalid token' });
    }

    // Reject poison tokens on refresh — they have no real session
    if (poison.isPoisonEnvelope(payload)) {
        return res.status(403).json({ error: 'Invalid token' });
    }

    const userAgent = req.headers['user-agent'] || 'unknown';
    const { valid, reason } = await session.validateSession(payload.sessionId, userAgent);

    if (!valid) {
        console.log(`[bill] REFRESH DENIED | userId: ${payload.userId} | reason: ${reason}`);
        return res.status(403).json({ error: 'Session invalid' });
    }

    try {
        const newSessionId = await session.refreshSession(
            payload.sessionId, payload.userId, payload.username, userAgent
        );
        const newToken = session.issueToken(payload.userId, payload.username, newSessionId, payload.vendorId);
        console.log(`[bill] REFRESH OK | userId: ${payload.userId} | new sessionId: ${newSessionId}`);
        res.json({ token: newToken, sessionId: newSessionId });
    } catch (err) {
        console.error('[bill] Refresh error:', err.message);
        res.status(500).json({ error: 'Internal error' });
    }
});

// ─── /order — internal segment URL validation (Nginx auth_request only) ───────
//
// Never called by the browser directly — only by Nginx auth_request.
// Validates uid/exp/sig from the segment URL query string.
// Returns 200 (allow) or 403 (deny).

router.get('/order', (req, res) => {
    const uri = req.headers['x-uri'];

    if (!uri) {
        console.log('[order] DENIED | missing x-uri header');
        return res.sendStatus(403);
    }

    const urlObj = new URL(uri, 'http://localhost');
    const uid    = urlObj.searchParams.get('uid');
    const exp    = urlObj.searchParams.get('exp');
    const sig    = urlObj.searchParams.get('sig');
    const file   = path.basename(urlObj.pathname);

    if (!uid || !exp || !sig) {
        console.log('[order] DENIED | missing params');
        return res.sendStatus(403);
    }

    if (!file || !file.endsWith('.ts')) {
        console.log('[order] DENIED | invalid file');
        return res.sendStatus(403);
    }

    const { valid, reason } = cryptoSvc.verifySegmentUrl(uid, parseInt(exp, 10), sig, file);

    if (!valid) {
        console.log(`[order] DENIED | uid: ${uid} | file: ${file} | reason: ${reason}`);
        return res.sendStatus(403);
    }

    console.log(`[order] ALLOWED | uid: ${uid} | file: ${file}`);
    res.sendStatus(200);
});

// ─── requireAuth middleware ────────────────────────────────────────────────────
//
// Validates cs2. token + Redis session.
// Rejects poison tokens (they have no real session).
// Attaches decoded payload to req.user.

async function requireAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token      = authHeader && authHeader.split(' ')[1];

    if (!token) return res.status(403).json({ error: 'No token' });

    let payload;
    try {
        payload = session.verifyToken(token);
    } catch {
        return res.status(403).json({ error: 'Invalid token' });
    }

    // Poison tokens have no real session — deny silently
    if (poison.isPoisonEnvelope(payload)) {
        return res.status(403).json({ error: 'Invalid token' });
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

module.exports = router;
