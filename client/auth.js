// client/auth.js
//
// Handles the full authentication flow:
//   /pay  → fetch fake config, extract nonce from build_ref
//   /tip  → POST login with nonce in X-Client-Trace → returns { token, sessionId, userId }
//   /bill → silent token refresh every 25s → returns { token, sessionId }
//
// Exports:
//   login(username, password)  → Promise<{ token, sessionId, userId }>
//   startRefreshLoop(ctx, onSessionEnd)
//   stopRefreshLoop()

'use strict';

import { KEY_SERVER, REFRESH_INTERVAL } from './config.js';

// ─── Nonce extraction from /pay response ─────────────────────────────────────
//
// build_ref: "v2.XXX.rYYY+stable"
//                ^^^  ^^^
// Positions 3,4,5 and 8,9,10 of the value string.

function _extractNonceFromConfig(cfg) {
    const ref = cfg && cfg.build_ref;
    if (typeof ref !== 'string' || ref.length < 11) return null;
    return ref[3] + ref[4] + ref[5] + ref[8] + ref[9] + ref[10];
}

// ─── Nonce encoding for X-Client-Trace ───────────────────────────────────────
//
// Header value: btoa(reverse(nonce))

function _encodeNonce(nonce) {
    const reversed = nonce.split('').reverse().join('');
    return btoa(reversed);
}

// ─── /pay handshake ───────────────────────────────────────────────────────────

async function _fetchNonce() {
    const res = await fetch(`${KEY_SERVER}/pay`);
    if (!res.ok) throw new Error(`/pay returned ${res.status}`);
    const cfg   = await res.json();
    const nonce = _extractNonceFromConfig(cfg);
    if (!nonce) throw new Error('/pay response missing nonce');
    return nonce;
}

// ─── Login ────────────────────────────────────────────────────────────────────

/**
 * Full login flow: /pay → extract nonce → /tip with nonce in X-Client-Trace.
 *
 * @param {string} username
 * @param {string} password
 * @returns {Promise<{ token: string, sessionId: string, userId: string }>}
 */
export async function login(username, password) {
    if (!username || !password) throw new Error('Username and password required.');

    let nonce;
    try {
        nonce = await _fetchNonce();
    } catch {
        throw new Error('Could not reach server. Please try again.');
    }

    const trace = _encodeNonce(nonce);
    let res;
    try {
        res = await fetch(`${KEY_SERVER}/tip`, {
            method:  'POST',
            headers: {
                'Content-Type':   'application/json',
                'X-Client-Trace': trace,
            },
            body: JSON.stringify({ username, password }),
        });
    } catch {
        throw new Error('Could not reach server. Please try again.');
    }

    const data = await res.json();

    if (!res.ok || !data.token) {
        throw new Error('Login failed. Check your credentials.');
    }

    // Poison path returns a token with no sessionId/userId fields.
    if (!data.sessionId || !data.userId) {
        throw new Error('Login failed. Check your credentials.');
    }

    return {
        token:     data.token,
        sessionId: data.sessionId,
        userId:    data.userId,
    };
}

// ─── Token refresh loop ───────────────────────────────────────────────────────

let _refreshTimer = null;

/**
 * Start the silent token refresh loop.
 * Mutates ctx.token and ctx.sessionId in place on each refresh.
 *
 * @param {{ token: string, sessionId: string, userId: string }} ctx
 * @param {() => void} onSessionEnd
 */
export function startRefreshLoop(ctx, onSessionEnd) {
    if (_refreshTimer) clearInterval(_refreshTimer);

    _refreshTimer = setInterval(async () => {
        if (!ctx.token) return;

        try {
            const res = await fetch(`${KEY_SERVER}/bill`, {
                method:  'POST',
                headers: { 'Authorization': 'Bearer ' + ctx.token },
            });

            if (!res.ok) {
                console.warn('[auth] Session ended.');
                stopRefreshLoop();
                onSessionEnd();
                return;
            }

            const data = await res.json();
            if (data.token)     ctx.token     = data.token;
            if (data.sessionId) ctx.sessionId = data.sessionId;
        } catch (err) {
            console.warn('[auth] Refresh error:', err.message);
        }
    }, REFRESH_INTERVAL);
}

/**
 * Stop the refresh loop.
 */
export function stopRefreshLoop() {
    if (_refreshTimer) {
        clearInterval(_refreshTimer);
        _refreshTimer = null;
    }
}
