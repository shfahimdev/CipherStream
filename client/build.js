// client/build.js
//
// Build pipeline: esbuild → Terser → nginx/static/app.bundle.js
//
// Steps:
//   1. Read and prepend WASM JS glue (emscripten output) as a preamble string
//   2. esbuild: bundle all client ES modules (config, auth, wasm, player, main)
//      into a single IIFE, resolving imports, tree-shaking dead code
//   3. Concatenate: glue preamble + esbuild IIFE output
//   4. Terser: mangle + compress the concatenated bundle
//   5. Write to nginx/static/app.bundle.js
//
// Result: keyunwrap.js glue is embedded inside the mangled bundle.
// The file nginx/static/keyunwrap.js is NOT served (blocked by Nginx).
// There is no separately fetchable glue — only the binary .wasm is fetched at runtime.
//
// Run: node build.js  (from client/ directory)

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname }                         from 'path';
import { fileURLToPath }                            from 'url';
import * as esbuild                                 from 'esbuild';
import { minify }                                   from 'terser';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root      = resolve(__dirname, '..');

const ENTRY_POINT    = resolve(__dirname, 'main.js');
const WASM_GLUE_PATH = resolve(root, 'nginx/static/keyunwrap.js');
const OUT_PATH       = resolve(root, 'nginx/static/app.bundle.js');

// ─── 1. esbuild bundle ────────────────────────────────────────────────────────
//
// Bundles main.js and all its imports into a single self-contained IIFE.
// `write: false` — we handle the output ourselves.
// `platform: browser` — no Node.js shims.
// `minify: false` — Terser handles minification with stronger mangling.
// `treeShaking: true` — remove unused exports from config, wasm, etc.

console.log('[build] Running esbuild...');

const esbuildResult = await esbuild.build({
    entryPoints: [ENTRY_POINT],
    bundle:      true,
    write:       false,
    format:      'iife',
    platform:    'browser',
    globalName:  '__cs__',         // unreachable — IIFE discards return value
    treeShaking: true,
    minify:      false,            // Terser does this with stronger settings
    sourcemap:   false,
    target:      ['es2017'],       // broad browser compat, async/await preserved
    define: {
        // Prevent any accidental process.env references from surviving
        'process.env.NODE_ENV': '"production"',
    },
    logLevel: 'warning',
});

if (esbuildResult.errors.length > 0) {
    console.error('[build] esbuild errors:', esbuildResult.errors);
    process.exit(1);
}

const esbuildOutput = new TextDecoder().decode(esbuildResult.outputFiles[0].contents);
console.log(`[build] esbuild output: ${(esbuildOutput.length / 1024).toFixed(1)} KB`);

// ─── 2. Prepend WASM glue ─────────────────────────────────────────────────────
//
// The Emscripten glue declares KeyUnwrapModule at the top level.
// We prepend it inside a wrapper so it's in scope for the esbuild IIFE output,
// then wrap the whole thing in a single outer IIFE.
//
// Layout:
//   (function () {
//     'use strict';
//     /* ... emscripten glue ... */   ← KeyUnwrapModule defined here
//     /* ... esbuild bundle ... */    ← references KeyUnwrapModule
//   })();

let combinedSource;

if (existsSync(WASM_GLUE_PATH)) {
    let glue = readFileSync(WASM_GLUE_PATH, 'utf8');
    // Strip any leading 'use strict' from Emscripten output
    glue = glue.replace(/^['"]use strict['"];\s*/m, '');
    // Strip the module.exports / export default if emcc added any (shouldn't in web mode)
    glue = glue.replace(/^(module\.exports\s*=|export\s+default\s+)/m, 'var KeyUnwrapModule = ');

    combinedSource = `(function(){'use strict';\n${glue}\n${esbuildOutput}\n})();`;
    console.log(`[build] WASM glue inlined (${(glue.length / 1024).toFixed(1)} KB)`);
} else {
    // Build without glue — wasm.js will fail at runtime but bundle still builds
    combinedSource = `(function(){'use strict';\n${esbuildOutput}\n})();`;
    console.warn('[build] WARNING: WASM glue not found — run rotate.sh first');
    console.warn(`[build] Expected: ${WASM_GLUE_PATH}`);
}

// ─── 3. Terser: mangle + compress ─────────────────────────────────────────────
//
// After esbuild has resolved all imports and produced a flat IIFE, Terser
// can see the entire program as one unit and mangle aggressively.
//
// Key settings:
//   mangle.toplevel   — renames top-level vars/funcs (KeyUnwrapModule → a, etc.)
//   compress.passes:3 — multiple passes find more reduction opportunities
//   reserved          — names that must survive: login (HTML onclick), Hls (CDN global)
//                       KeyUnwrapModule is NOT reserved — it gets mangled away,
//                       which is the point. It's only referenced internally.

console.log('[build] Running Terser...');

const terserResult = await minify(combinedSource, {
    compress: {
        passes:        3,
        drop_debugger: true,
        drop_console:  false,   // keep console.warn/error for diagnostics
        pure_funcs:    [],
        unsafe:        false,
        dead_code:     true,
        unused:        true,
    },
    mangle: {
        toplevel: true,
        // Only preserve names that are called from outside the bundle:
        //   login      — onclick="login()" in index.html
        //   Hls        — loaded from CDN, must match window.Hls
        // Everything else — including KeyUnwrapModule, unwrapKey, PhaseXLoader — gets mangled
        reserved: ['login', 'Hls'],
    },
    format: {
        comments:   false,
        ascii_only: true,
    },
});

if (terserResult.error) {
    console.error('[build] Terser error:', terserResult.error);
    process.exit(1);
}

// ─── 4. Write output ──────────────────────────────────────────────────────────

writeFileSync(OUT_PATH, terserResult.code, 'utf8');

const finalKb = (terserResult.code.length / 1024).toFixed(1);
console.log(`[build] Written: ${OUT_PATH} (${finalKb} KB)`);
console.log('[build] Done. keyunwrap.js is embedded — not separately fetchable.');
