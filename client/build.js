// client/build.js
//
// Build script for CipherStream client bundle.
//
// Input:  client/config.js, auth.js, wasm.js, player.js, main.js
// Output: nginx/static/app.bundle.js
//
// Steps:
//   1. Read all source files
//   2. Strip 'import' and 'export' keywords (manual inline bundling)
//   3. Wrap in strict IIFE
//   4. Inline WASM JS glue content at the WASM_GLUE_PLACEHOLDER marker
//   5. Minify + mangle with Terser
//   6. Write to nginx/static/app.bundle.js
//
// Note: The WASM glue is inlined so there is no separately fetchable keyunwrap.js.
// hls.js is loaded from CDN in index.html — it stays external.
//
// Run: node build.js  (from client/ directory or project root)

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath }    from 'url';
import { minify }           from 'terser';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root      = resolve(__dirname, '..');

const SRC_FILES = [
    resolve(__dirname, 'config.js'),
    resolve(__dirname, 'auth.js'),
    resolve(__dirname, 'wasm.js'),
    resolve(__dirname, 'player.js'),
    resolve(__dirname, 'main.js'),
];

const WASM_GLUE_PATH = resolve(root, 'nginx/static/keyunwrap.js');
const OUT_PATH       = resolve(root, 'nginx/static/app.bundle.js');

// ─── 1. Read source files ─────────────────────────────────────────────────────

const sources = SRC_FILES.map((f) => {
    const src = readFileSync(f, 'utf8');
    // Strip ES module import/export declarations — we're inlining manually
    return src
        .replace(/^import\s+.*?from\s+['"].*?['"];?\s*$/gm, '')
        .replace(/^export\s+default\s+/gm, '')
        .replace(/^export\s+(async\s+)?(function|const|let|class)\s+/gm, '$1$2 ')
        .replace(/^export\s*\{[^}]*\};?\s*$/gm, '')
        .replace(/^'use strict';\s*$/gm, '');
});

// ─── 2. Build combined source ─────────────────────────────────────────────────

const combined = `(function () {
'use strict';
${sources.join('\n\n')}
})();`;

// ─── 3. Inline WASM glue ──────────────────────────────────────────────────────
// The WASM glue declares KeyUnwrapModule as a top-level var/function.
// We strip its own 'use strict' wrapper and inline it before our bundle.

let wasmGlueInlined = combined;
if (existsSync(WASM_GLUE_PATH)) {
    let glue = readFileSync(WASM_GLUE_PATH, 'utf8');
    // Strip any leading 'use strict' from glue
    glue = glue.replace(/^['"]use strict['"];\s*/, '');
    wasmGlueInlined = `(function () {
'use strict';
${glue}
${sources.join('\n\n')}
})();`;
    console.log(`[build] WASM glue inlined (${(glue.length / 1024).toFixed(1)} KB)`);
} else {
    console.warn(`[build] WASM glue not found at ${WASM_GLUE_PATH} — building without inline`);
    console.warn('[build] Run rotate.sh first to generate keyunwrap.js');
}

// ─── 4. Minify + mangle ───────────────────────────────────────────────────────

const result = await minify(wasmGlueInlined, {
    compress: {
        passes:         3,
        drop_console:   false, // keep console.warn/error for diagnostics
        drop_debugger:  true,
        pure_funcs:     [],
        unsafe:         false,
    },
    mangle: {
        toplevel: true,
        // Preserve names that must survive: window.login (HTML onclick)
        // KeyUnwrapModule (WASM glue entry), Hls (from CDN)
        reserved: ['login', 'KeyUnwrapModule', 'Hls'],
    },
    format: {
        comments: false,
        ascii_only: true,
    },
});

if (result.error) {
    console.error('[build] Terser error:', result.error);
    process.exit(1);
}

// ─── 5. Write output ──────────────────────────────────────────────────────────

writeFileSync(OUT_PATH, result.code, 'utf8');

const inKb = (result.code.length / 1024).toFixed(1);
console.log(`[build] Written: ${OUT_PATH} (${inKb} KB)`);
