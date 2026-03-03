// client/player.js
//
// Initialises the hls.js player with the PhaseXLoader custom key loader.
//
// Key interception flow:
//   1. hls.js fetches manifest from /drink (authenticated)
//   2. Manifest contains #EXT-X-SESSION-DATA tag with drink token
//   3. hls.js intercepts #EXT-X-KEY URI → PhaseXLoader intercepts
//   4. PhaseXLoader fetches /eat with Authorization + X-Drink-Token headers
//   5. Response is 16 bytes encrypted halfA
//   6. WASM unwraps → realKey → passed to hls.js as Uint8Array
//
// Nothing is exposed on window.

'use strict';

import { KEY_SERVER } from './config.js';
import { unwrapKey }  from './wasm.js';

// ─── JWT payload decode ───────────────────────────────────────────────────────
// cs2. tokens are not JWTs but the payload is not needed client-side for the
// token itself — sessionId and userId come from decoding the inner envelope.
// For cs2. tokens: base64-decode the blob, parse JSON from the decrypted
// envelope. We can't decrypt client-side (AES-GCM, server key).
//
// Instead, we ask the server to tell us our own sessionId + userId via the
// token payload (the server embeds them on issue). The easiest approach:
// decode the token as if it were a JWT to read the inner JSON — but the
// envelope is encrypted, so we can't.
//
// Solution: /tip and /bill responses include sessionId + userId alongside
// the token as separate fields so the client never needs to decode.
// See auth.js — login() and startRefreshLoop() now return { token, sessionId, userId }.

/**
 * Extract drink token from manifest content.
 * Looks for: #EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="<token>"
 *
 * @param {string} m3u8
 * @returns {string|null}
 */
function _extractDrinkToken(m3u8) {
    const match = m3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="com\.cs\.t",VALUE="([^"]+)"/);
    return match ? match[1] : null;
}

/**
 * Initialise the hls.js player with PhaseXLoader.
 *
 * @param {HTMLVideoElement} videoEl
 * @param {string}           token      - current cs2. token
 * @param {string}           sessionId
 * @param {string}           userId
 * @param {() => string}     getToken   - always-current token getter (for refresh)
 * @returns {Hls}
 */
export function startPlayer(videoEl, token, sessionId, userId, getToken) {
    let _drinkToken = null;

    // ── PhaseXLoader ─────────────────────────────────────────────────────────
    const DefaultLoader = Hls.DefaultConfig.loader;

    function PhaseXLoader(config) {
        DefaultLoader.call(this, config);
    }
    PhaseXLoader.prototype = Object.create(DefaultLoader.prototype);
    PhaseXLoader.prototype.constructor = PhaseXLoader;

    PhaseXLoader.prototype.load = function(context, config, callbacks) {
        const isKeyRequest = context.url && context.url.includes('/eat');
        if (!isKeyRequest) {
            return DefaultLoader.prototype.load.call(this, context, config, callbacks);
        }

        const keyUrl   = context.url;
        const trequest = performance.now();
        const tok      = getToken();
        const drink    = _drinkToken;

        const headers = { 'Authorization': 'Bearer ' + tok };
        if (drink) headers['X-Drink-Token'] = drink;

        fetch(keyUrl, { headers })
            .then((res) => {
                if (!res.ok) throw new Error('Key fetch HTTP ' + res.status);
                return res.arrayBuffer();
            })
            .then((buf) => {
                const encBytes = new Uint8Array(buf);
                if (encBytes.length !== 16) {
                    throw new Error('Bad key length: ' + encBytes.length);
                }

                const realKey = unwrapKey(encBytes, sessionId, userId);
                const now     = performance.now();

                // hls.js v1.x expects Uint8Array, not ArrayBuffer
                const snapshot = new Uint8Array(realKey);
                realKey.fill(0);

                callbacks.onSuccess(
                    { data: snapshot, url: keyUrl },
                    { trequest, tfirst: now, tload: now, loaded: 16, total: 16 },
                    context,
                    null
                );
            })
            .catch((err) => {
                callbacks.onError({ code: 0, text: err.message }, context, null, null);
            });
    };

    // ── Fetch manifest from /drink ────────────────────────────────────────────
    // We fetch the manifest ourselves first to extract the drink token,
    // then feed the content directly to hls.js via a Blob URL so hls.js
    // never makes an unauthenticated request for the manifest.

    fetch(`${KEY_SERVER}/drink`, {
        headers: { 'Authorization': 'Bearer ' + getToken() },
    })
        .then((res) => {
            if (!res.ok) throw new Error('/drink returned ' + res.status);
            return res.text();
        })
        .then((m3u8) => {
            _drinkToken = _extractDrinkToken(m3u8);
            if (!_drinkToken) {
                console.warn('[player] Drink token not found in manifest');
            }

            // Rewrite the #EXT-X-KEY URI to /eat (our interface endpoint)
            const rewritten = m3u8.replace(
                /#EXT-X-KEY:METHOD=AES-128,URI="[^"]*"/,
                `#EXT-X-KEY:METHOD=AES-128,URI="${KEY_SERVER}/eat"`
            );

            const blob    = new Blob([rewritten], { type: 'application/vnd.apple.mpegurl' });
            const blobUrl = URL.createObjectURL(blob);

            const hls = new Hls({
                loader: PhaseXLoader,
                xhrSetup: (xhr, url) => {
                    if (url.includes(KEY_SERVER)) {
                        xhr.setRequestHeader('Authorization', 'Bearer ' + getToken());
                    }
                },
            });

            hls.loadSource(blobUrl);
            hls.attachMedia(videoEl);
        })
        .catch((err) => {
            console.error('[player] Manifest load failed:', err.message);
        });
}
