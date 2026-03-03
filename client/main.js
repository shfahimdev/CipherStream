// client/main.js
//
// Entry point. Wires auth, WASM, and player together.
// Bundled by Terser into nginx/static/app.bundle.js.
// Nothing is exposed on window except window.login (for the HTML button onclick).

'use strict';

import { login, startRefreshLoop, stopRefreshLoop } from './auth.js';
import { loadWasm }                                  from './wasm.js';
import { startPlayer }                               from './player.js';

// ─── DOM refs ─────────────────────────────────────────────────────────────────

const loginEl      = document.getElementById('login');
const playerWrapEl = document.getElementById('player-wrap');
const errorEl      = document.getElementById('error');
const wasmErrorEl  = document.getElementById('wasm-error');
const sessionInfoEl = document.getElementById('session-info');
const videoEl      = document.getElementById('player');

// ─── State ────────────────────────────────────────────────────────────────────

// Mutable session context — mutated in place by refresh loop
let _ctx = { token: null, sessionId: null, userId: null };
let _wasmReady = false;

// ─── UI helpers ───────────────────────────────────────────────────────────────

function showError(msg) {
    if (errorEl) errorEl.textContent = msg;
}

function showWasmError(err) {
    console.error('[CipherStream] WASM load failure:', err);
    if (loginEl)     loginEl.style.display     = 'none';
    if (playerWrapEl) playerWrapEl.style.display = 'none';
    if (wasmErrorEl) wasmErrorEl.style.display  = 'block';
}

function onSessionEnd() {
    if (sessionInfoEl) sessionInfoEl.textContent = 'Session ended. Please reload.';
    stopRefreshLoop();
    _ctx = { token: null, sessionId: null, userId: null };
}

// ─── Login handler ────────────────────────────────────────────────────────────

window.login = async function() {
    const username = (document.getElementById('username').value || '').trim();
    const password =  document.getElementById('password').value || '';
    showError('');

    if (!username || !password) {
        showError('Please enter username and password.');
        return;
    }

    // Load WASM once, on first login attempt
    if (!_wasmReady) {
        showError('Loading security module\u2026');
        try {
            await loadWasm();
            _wasmReady = true;
            showError('');
        } catch (err) {
            showWasmError(err);
            return;
        }
    }

    // Authenticate
    let result;
    try {
        result = await login(username, password);
    } catch (err) {
        showError(err.message);
        return;
    }

    _ctx.token     = result.token;
    _ctx.sessionId = result.sessionId;
    _ctx.userId    = result.userId;

    // Start refresh loop — mutates _ctx.token and _ctx.sessionId
    startRefreshLoop(_ctx, onSessionEnd);

    // Start player — passes getters so it always uses latest session values
    startPlayer(
        videoEl,
        _ctx.token,
        _ctx.sessionId,
        _ctx.userId,
        () => _ctx.token
    );

    // Swap UI
    loginEl.style.display      = 'none';
    playerWrapEl.style.display = 'flex';
};

// Enter key submits login
document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') window.login();
});
