// client/build.js
//
// Build pipeline: esbuild → string obfuscation → Terser → nginx/static/app.bundle.js
//
// Steps:
//   1. esbuild: bundle all client ES modules into a single flat IIFE
//   2. Prepend WASM JS glue (keyunwrap.js) inside outer IIFE wrapper
//   3. String obfuscation pass: split target string literals into computed
//      expressions before Terser runs. Terser will not fold runtime string
//      concatenation back to literals — the strings stay opaque in the output.
//   4. Terser: mangle + compress the combined + obfuscated source
//   5. Write to nginx/static/app.bundle.js
//
// After this pass, the following are no longer readable as literals:
//   - KEY_SERVER URL (http://100.127.209.5:3000)
//   - Endpoint names (/pay, /tip, /drink, /eat, /bill)
//   - Header names (X-Client-Trace, X-Drink-Token, Authorization)
//   - HLS session data tag constants (com.cs.t, #EXT-X-SESSION-DATA:DATA-ID...)
//   - Nonce field/positions carrier (build_ref)
//   - The cs2. token prefix
//
// Run: node build.js  (from client/ directory)

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname }                         from 'path';
import { fileURLToPath }                            from 'url';
import * as esbuild                                 from 'esbuild';
import { minify }                                   from 'terser';
import crypto                                       from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root      = resolve(__dirname, '..');

const ENTRY_POINT    = resolve(__dirname, 'main.js');
const WASM_GLUE_PATH = resolve(root, 'nginx/static/keyunwrap.js');
const OUT_PATH       = resolve(root, 'nginx/static/app.bundle.js');

// ─── 1. esbuild bundle ────────────────────────────────────────────────────────

console.log('[build] Running esbuild...');

const esbuildResult = await esbuild.build({
    entryPoints: [ENTRY_POINT],
    bundle:      true,
    write:       false,
    format:      'iife',
    platform:    'browser',
    globalName:  '__cs__',
    treeShaking: true,
    minify:      false,
    sourcemap:   false,
    target:      ['es2017'],
    define: {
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

let combinedSource;

if (existsSync(WASM_GLUE_PATH)) {
    let glue = readFileSync(WASM_GLUE_PATH, 'utf8');
    glue = glue.replace(/^['"]use strict['"];\s*/m, '');
    glue = glue.replace(/^(module\.exports\s*=|export\s+default\s+)/m, 'var KeyUnwrapModule = ');
    combinedSource = `(function(){'use strict';\n${glue}\n${esbuildOutput}\n})();`;
    console.log(`[build] WASM glue inlined (${(glue.length / 1024).toFixed(1)} KB)`);
} else {
    combinedSource = `(function(){'use strict';\n${esbuildOutput}\n})();`;
    console.warn('[build] WARNING: WASM glue not found — run rotate.sh first');
    console.warn(`[build] Expected: ${WASM_GLUE_PATH}`);
}

// ─── 3. String obfuscation pass ───────────────────────────────────────────────
//
// Strategy: for each target string literal, replace it with a computed
// expression that produces the same value at runtime but is not a literal.
//
// Techniques used (varied per string to avoid recognizable patterns):
//
//   A. Character-code XOR array:
//        "abc" → (function(){var _k=BUILD_SEED;return [97^_k,98^_k,99^_k].map(function(c){return String.fromCharCode(c^_k)}).join('')})()
//      The seed is a random byte generated per build run. Terser sees a
//      function call returning a string — it cannot statically evaluate it.
//
//   B. Split + reverse + join:
//        "abcdef" → (function(){var _p=["fed","cba"];return _p.map(function(s){return s.split('').reverse().join('')}).join('')})()
//      Splits the string into chunks, reverses each chunk, reassembles at runtime.
//
//   C. Char-code array with offset:
//        "abc" → String.fromCharCode.apply(null,[97+OFFSET,98+OFFSET,99+OFFSET].map(function(x){return x-OFFSET}))
//      The offset is a random integer per build run.
//
//   D. Base64 decode at runtime:
//        "abc" → atob("YWJj")
//      Simple. atob is always available in browser. Hard to undo statically.
//      Used for longer strings where the obfuscated form would be too large.
//
// All replacements are done on the string literal form (with quotes) using
// a single-pass regex replacement. Each target is matched precisely to avoid
// corrupting adjacent code.
//
// The replacement expressions are valid JavaScript that will be evaluated by
// the browser at runtime — they are not eval()-based and will survive strict mode.

// Build-time randomness — different every run, so the obfuscated bundle looks
// different even if the source hasn't changed. Makes static comparison harder.
const BUILD_SEED   = crypto.randomInt(2, 251);           // 1-byte XOR seed (avoid 0 and 255)
const BUILD_OFFSET = crypto.randomInt(100, 9000);        // integer offset for technique C

console.log(`[build] String obfuscation seed: 0x${BUILD_SEED.toString(16).padStart(2, '0')} offset: ${BUILD_OFFSET}`);

/**
 * Technique A: XOR each char code against a build-time seed.
 * The seed is embedded as a literal integer in the expression — Terser can see
 * it but cannot resolve the array map at compile time.
 */
function obfuscateXor(str) {
    const codes = Array.from(str).map(c => c.charCodeAt(0) ^ BUILD_SEED);
    return `(function(){var _k=${BUILD_SEED};return [${codes.join(',')}].map(function(c){return String.fromCharCode(c^_k)}).join('')}())`;
}

/**
 * Technique B: Split into chunks, reverse each, rejoin.
 * Chunk size varies to avoid a recognizable fixed pattern.
 */
function obfuscateSplitReverse(str) {
    const chunkSize = 3 + (BUILD_SEED % 4); // 3–6 chars per chunk
    const chunks = [];
    for (let i = 0; i < str.length; i += chunkSize) {
        chunks.push(str.slice(i, i + chunkSize).split('').reverse().join(''));
    }
    const encoded = JSON.stringify(chunks);
    return `(function(){var _p=${encoded};return _p.map(function(s){return s.split('').reverse().join('')}).join('')}())`;
}

/**
 * Technique C: atob decode. Best for longer strings — compact output.
 * atob is universally available in browser contexts.
 */
function obfuscateAtob(str) {
    const b64 = Buffer.from(str, 'utf8').toString('base64');
    return `atob(${JSON.stringify(b64)})`;
}

/**
 * Escape a string for use as a regex literal match.
 */
function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace all occurrences of a quoted string literal in source with an
 * obfuscated expression. Handles both single and double quote delimiters.
 * Does NOT replace inside comments or template literals (best-effort).
 *
 * @param {string} source
 * @param {string} target     - the raw string value (without quotes)
 * @param {string} replacement - the JS expression string to substitute
 * @returns {string}
 */
function replaceStringLiteral(source, target, replacement) {
    // Match "target" or 'target' as a complete string literal token.
    // We use a negative lookbehind for backslash to avoid matching escaped quotes.
    // This is not a full JS parser but is sufficient for our controlled source.
    const doubleQuoted = new RegExp(`(?<!\\\\)"${escapeRegex(target)}"`, 'g');
    const singleQuoted = new RegExp(`(?<!\\\\)'${escapeRegex(target)}'`, 'g');
    return source
        .replace(doubleQuoted, replacement)
        .replace(singleQuoted, replacement);
}

// ─── Target strings ───────────────────────────────────────────────────────────
//
// Each entry: { value, technique }
// 'value'     — the raw string content (no surrounding quotes)
// 'technique' — which obfuscation function to apply
//
// Techniques chosen per string:
//   - Short strings (<= 12 chars): XOR (compact expression, varied per run)
//   - Medium strings (13–30 chars): split+reverse (visually confusing chunks)
//   - Long strings (> 30 chars): atob (most compact for longer values)
//
// The KEY_SERVER URL and longer strings use atob. Endpoint names use XOR.
// Header names use split+reverse. This variety makes pattern recognition harder.

const OBFUSCATION_TARGETS = [
    // ── Endpoints ──────────────────────────────────────────────────────────────
    { value: '/pay',   technique: 'xor' },
    { value: '/tip',   technique: 'xor' },
    { value: '/drink', technique: 'xor' },
    { value: '/eat',   technique: 'xor' },
    { value: '/bill',  technique: 'xor' },

    // ── Headers ────────────────────────────────────────────────────────────────
    { value: 'X-Client-Trace',  technique: 'splitreverse' },
    { value: 'X-Drink-Token',   technique: 'splitreverse' },
    { value: 'Authorization',   technique: 'splitreverse' },

    // ── Nonce carrier field ────────────────────────────────────────────────────
    { value: 'build_ref', technique: 'xor' },

    // ── Token prefix ──────────────────────────────────────────────────────────
    { value: 'cs2.', technique: 'xor' },

    // ── HLS session data tag constants ────────────────────────────────────────
    { value: 'com.cs.t', technique: 'xor' },
    {
        value: '#EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="',
        technique: 'atob',
    },

    // ── KEY_SERVER URL ─────────────────────────────────────────────────────────
    // This is the highest-value target — it reveals the origin server address.
    // atob is used because the URL is long and atob produces the most compact output.
    { value: 'http://100.127.209.5:3000', technique: 'atob' },

    // ── Content-Type and other fetch headers ──────────────────────────────────
    { value: 'application/json',          technique: 'splitreverse' },
    { value: 'Content-Type',              technique: 'splitreverse' },
    { value: 'Bearer ',                   technique: 'xor' },
];

function applyObfuscation(value, technique) {
    switch (technique) {
        case 'xor':         return obfuscateXor(value);
        case 'splitreverse': return obfuscateSplitReverse(value);
        case 'atob':        return obfuscateAtob(value);
        default:            throw new Error(`Unknown technique: ${technique}`);
    }
}

console.log('[build] Running string obfuscation pass...');

let obfuscatedSource = combinedSource;
let replacementCount = 0;

for (const { value, technique } of OBFUSCATION_TARGETS) {
    const replacement = applyObfuscation(value, technique);
    const before = obfuscatedSource;
    obfuscatedSource = replaceStringLiteral(obfuscatedSource, value, replacement);
    const occurrences = (before.match(new RegExp(escapeRegex(`"${value}"`), 'g')) || []).length
                      + (before.match(new RegExp(escapeRegex(`'${value}'`), 'g')) || []).length;
    if (occurrences > 0) {
        console.log(`[build]   obfuscated ${occurrences}x "${value.length > 30 ? value.slice(0, 27) + '...' : value}" (${technique})`);
        replacementCount += occurrences;
    }
}

// ── Fix computed object property keys ────────────────────────────────────────
//
// When an obfuscated expression (IIFE or atob call) replaces a string that
// was used as an object property key, the result is invalid syntax:
//
//   { (function(){...}()): value }   ← SyntaxError
//   { atob("..."): value }           ← SyntaxError
//
// JS requires computed property keys to be wrapped in brackets:
//
//   { [(function(){...}())]: value }  ← valid
//   { [atob("...")]: value }          ← valid
//
// We detect this by scanning for the pattern:
//   <obfuscated_expr> followed by optional whitespace and a colon,
//   where the colon is NOT followed by another colon (to avoid matching
//   ternaries) and NOT preceded by a colon (to avoid "::" operators).
//
// The regex matches:
//   (function(){...}())  : value
//   atob("...")          : value
// and rewraps them as:
//   [(function(){...}())]: value
//   [atob("...")]: value

obfuscatedSource = obfuscatedSource.replace(
    /([{,]\s*)((?:atob\([^)]+\)|\(function\(\)\{[^}]*(?:\{[^}]*\}[^}]*)?\}\(\)))\s*:/g,
    (match, prefix, expr) => `${prefix}[${expr}]:`
);

// The above regex handles simple cases. For nested braces in the IIFE body
// (which our XOR and splitreverse techniques produce), we need a more robust pass.
// Strategy: find any token sequence "}: <expr_start>" where expr_start is
// atob( or (function and is NOT already bracket-wrapped.
// We do a second pass specifically for the IIFE pattern which has nested braces.

// Build a marker-based replacement for object keys:
// Replace `(function(){...}()):` with `[(function(){...}())]:` using a
// state-machine approach that correctly handles nested braces.

function fixComputedPropertyKeys(src) {
    let result = '';
    let i = 0;

    while (i < src.length) {
        // Look for a position where an obfuscated expression could be an object key.
        // Valid positions: after { or , (with optional whitespace).
        // We check for `(function` or `atob(` at this position.

        const isAfterKeyStart = i === 0 || /[{,]/.test(src[i - 1]) ||
            (i >= 2 && /[{,]\s/.test(src.slice(i - 2, i)));

        if (src.startsWith('(function()', i) || src.startsWith('atob(', i)) {
            // Look back to see if we're after a { or , (skipping whitespace)
            let lookback = i - 1;
            while (lookback >= 0 && /\s/.test(src[lookback])) lookback--;
            const prevChar = lookback >= 0 ? src[lookback] : '';

            if (prevChar === '{' || prevChar === ',') {
                // Find the end of this expression
                let exprEnd = -1;

                if (src.startsWith('atob(', i)) {
                    // Find matching closing paren
                    let depth = 0;
                    let j = i + 4; // position of '('
                    while (j < src.length) {
                        if (src[j] === '(') depth++;
                        else if (src[j] === ')') {
                            if (depth === 0) { exprEnd = j + 1; break; }
                            depth--;
                        }
                        j++;
                    }
                } else {
                    // (function(){...}()) — find the final closing paren
                    // which closes the outer IIFE invocation
                    let depth = 0;
                    let j = i;
                    while (j < src.length) {
                        if (src[j] === '(') depth++;
                        else if (src[j] === ')') {
                            depth--;
                            if (depth === 0) { exprEnd = j + 1; break; }
                        }
                        j++;
                    }
                }

                if (exprEnd > i) {
                    // Check what follows the expression (skip whitespace)
                    let afterExpr = exprEnd;
                    while (afterExpr < src.length && /\s/.test(src[afterExpr])) afterExpr++;

                    if (src[afterExpr] === ':' && src[afterExpr + 1] !== ':') {
                        // This is an object key context — wrap in brackets
                        const expr = src.slice(i, exprEnd);
                        result += '[' + expr + ']';
                        i = exprEnd;
                        continue;
                    }
                }
            }
        }

        result += src[i];
        i++;
    }

    return result;
}

obfuscatedSource = fixComputedPropertyKeys(obfuscatedSource);

// ── Additional transforms for forms that escape replaceStringLiteral ─────────
//
// Some target values never appear as quoted string literals in the esbuild output.
// They appear in other syntactic forms that the main replacement loop can't match:
//
//   1. Template literal endpoint tails:  `${e}/eat`
//      esbuild emits template literals for `${KEY_SERVER}/eat` etc.
//      We rewrite to concatenation with an obfuscated suffix.
//
//   2. Property access `.build_ref`:
//      After esbuild, `cfg.build_ref` is a dot-access, not a string literal.
//      We convert to bracket notation with an obfuscated key.
//
//   3. Regex literal for drink token extraction:
//      `/#EXT-X-SESSION-DATA:DATA-ID="com\.cs\.t",VALUE="([^"]+)"/`
//      We replace with a dynamically constructed RegExp() call.

// 1. Template literal endpoint tails
const endpointSuffixes = ['/pay', '/tip', '/drink', '/eat', '/bill'];
for (const suffix of endpointSuffixes) {
    // Match: `${someVar}/endpoint`  (whole template literal, single interpolation)
    const tmplRe = new RegExp('`\\$\\{([^}]+)\\}' + escapeRegex(suffix) + '`', 'g');
    const before = obfuscatedSource;
    obfuscatedSource = obfuscatedSource.replace(tmplRe, (_, varExpr) => {
        return `(${varExpr})+${obfuscateXor(suffix)}`;
    });
    if (obfuscatedSource !== before) {
        console.log(`[build]   obfuscated template literal tail "${suffix}" (xor)`);
        replacementCount++;
    }
}

// 2. Property access .build_ref → bracket notation with obfuscated key
{
    const before = obfuscatedSource;
    obfuscatedSource = obfuscatedSource.replace(/\b(\w+)\.build_ref\b/g, (_, obj) => {
        return `${obj}[${obfuscateXor('build_ref')}]`;
    });
    const count = (before.match(/\.build_ref\b/g) || []).length;
    if (count > 0) {
        console.log(`[build]   obfuscated ${count}x ".build_ref" property access (xor)`);
        replacementCount += count;
    }
}

// 3. Regex literal for com.cs.t drink token extraction
// esbuild emits: e.match(/#EXT-X-SESSION-DATA:DATA-ID="com\.cs\.t",VALUE="([^"]+)"/)
// We can't know the exact escaping, so we match the core recognizable fragment
// and replace the whole regex literal with a dynamic RegExp construction.
{
    const before = obfuscatedSource;
    // Match the regex literal — it always contains this distinctive substring
    // between forward-slash delimiters. The [^"]+ and grouping may vary slightly
    // but the DATA-ID portion is fixed.
    obfuscatedSource = obfuscatedSource.replace(
        /\/(?:#EXT-X-SESSION-DATA|\\#EXT-X-SESSION-DATA)[^/]+\/g?/g,
        () => {
            // Reconstruct as dynamic RegExp — the tag prefix is atob-obfuscated,
            // the capture group suffix is kept as a plain string (not sensitive).
            const tagObf = obfuscateAtob('#EXT-X-SESSION-DATA:DATA-ID="com.cs.t",VALUE="');
            return `new RegExp(${tagObf}+'([^"]+)"')`;
        }
    );
    if (obfuscatedSource !== before) {
        console.log(`[build]   obfuscated regex literal /EXT-X-SESSION-DATA.../ (atob+dynamic RegExp)`);
        replacementCount++;
    }
}

console.log(`[build] String obfuscation complete: ${replacementCount} total replacements.`);

// ─── 4. Terser: mangle + compress ─────────────────────────────────────────────
//
// Terser now receives source with no target string literals — only computed
// expressions. It cannot statically fold these. The final bundle has no
// readable endpoint names, header names, or server address.

console.log('[build] Running Terser...');

const terserResult = await minify(obfuscatedSource, {
    compress: {
        passes:        3,
        drop_debugger: true,
        drop_console:  false,
        pure_funcs:    [],
        unsafe:        false,
        dead_code:     true,
        unused:        true,
    },
    mangle: {
        toplevel: true,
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

// ─── 5. Write output ──────────────────────────────────────────────────────────

writeFileSync(OUT_PATH, terserResult.code, 'utf8');

const finalKb = (terserResult.code.length / 1024).toFixed(1);
console.log(`[build] Written: ${OUT_PATH} (${finalKb} KB)`);
console.log('[build] Done. Strings obfuscated. keyunwrap.js embedded. Not separately fetchable.');
