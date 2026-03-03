// client/config.js
//
// All client-side constants. Terser will inline these at build time.
// Update KEY_SERVER to match your deployment.
//
// WASM_JS_URL is intentionally absent — the Emscripten glue is inlined
// into app.bundle.js by the build pipeline and never fetched separately.

'use strict';

export const KEY_SERVER       = 'http://100.127.209.5:3000';
export const WASM_BIN_URL     = '/static/keyunwrap.wasm';
export const REFRESH_INTERVAL = 25000; // ms — token refresh cadence
