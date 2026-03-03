// client/wasm.js
//
// Loads the WASM key unwrapper module and exposes a single function:
//   unwrapKey(encBytes, sessionId, userId) → Uint8Array(16)
//
// The WASM instance is kept inside this module's closure.
// Nothing is exposed on window.

'use strict';

import { WASM_JS_URL, WASM_BIN_URL } from './config.js';

let _mod = null;

/**
 * Load and instantiate the WASM module.
 * Must be called once after login before startPlayer().
 * Throws on any failure — no fallback.
 *
 * @returns {Promise<void>}
 */
export async function loadWasm() {
    if (_mod) return; // already loaded

    await new Promise((resolve, reject) => {
        const script  = document.createElement('script');
        script.src    = WASM_JS_URL;
        script.onerror = () => reject(new Error('Failed to fetch WASM JS glue'));
        script.onload  = () => {
            if (typeof KeyUnwrapModule !== 'function') {
                reject(new Error('KeyUnwrapModule not defined after script load'));
                return;
            }
            KeyUnwrapModule({
                locateFile: (f) => f.endsWith('.wasm') ? WASM_BIN_URL : f,
            }).then((m) => {
                _mod = m;
                resolve();
            }).catch((err) => {
                reject(new Error('WASM instantiation failed: ' + err.message));
            });
        };
        document.head.appendChild(script);
    });
}

/**
 * Unwrap an encrypted halfA using the WASM module.
 *
 * @param {Uint8Array} encBytes  - 16 bytes encrypted halfA from /eat
 * @param {string}     sessionId
 * @param {string}     userId
 * @returns {Uint8Array} 16-byte real AES key
 */
export function unwrapKey(encBytes, sessionId, userId) {
    if (!_mod) throw new Error('WASM module not loaded');
    if (encBytes.length !== 16) throw new Error('Bad enc length: ' + encBytes.length);

    const malloc = _mod._malloc;
    const free   = _mod._free;

    const doUnwrap = _mod.cwrap('unwrapKey', null, ['number', 'string', 'string', 'number']);

    const pEnc = malloc(16);
    const pOut = malloc(16);

    _mod.HEAPU8.set(encBytes, pEnc);
    encBytes.fill(0);

    doUnwrap(pEnc, sessionId, userId, pOut);

    _mod.HEAPU8.fill(0, pEnc, pEnc + 16);
    free(pEnc);

    const key = new Uint8Array(16);
    key.set(_mod.HEAPU8.subarray(pOut, pOut + 16));
    _mod.HEAPU8.fill(0, pOut, pOut + 16);
    free(pOut);

    return key;
}
