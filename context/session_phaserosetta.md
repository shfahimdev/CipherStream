# CipherStream — Session: Phase Rosetta
**Date:** 2026-03-01
**Status:** ✅ Complete

---

## What Was Built This Session

Two hardening layers stacked on top of Phase X, both outside the normal roadmap.

**Layer 1 — JWT Fragment Obfuscation (`/login` + `/refresh`):**
Both endpoints previously returned `{ token: "rawJWT" }` in plaintext. Anyone watching the network tab got a clean JWT immediately on login, or by waiting 25 seconds for the refresh cycle. Both paths are now closed. The JWT is split into 5 real fragments, mixed with 5 garbage fragments of identical length and base64url charset, shuffled into a 10-slot array at fixed hardcoded indices, and returned under an innocuous envelope key. The client reassembles silently inside the IIFE. A network tab observer sees an array of gibberish strings with no obvious structure.

**Layer 2 — Client Jargonization (`nginx/static/app.js`):**
The entire client was rewritten to impersonate a Unicode RTL glyph shaping pipeline. Every variable, function, and comment was replaced with fake typography/rendering terminology referencing nonexistent internal packages, fake spec sections, and fake issue tracker links. Tested in a fresh LLM session with no context: the file was identified as *"a trojanized video player that steals login credentials, intercepts HLS encryption keys, and phones home to a command-and-control server."* Obfuscation working as intended.

A companion reference file (`RefToAppJSjargons.md`) was created as a full rosetta stone. It is kept **off the server**.

---

## Changes Made

### `keyserver/server.js`

**New constants:**
```js
const FRAG_COUNT   = 5;
const TOTAL_SLOTS  = 10;
const REAL_INDICES = [0, 1, 9, 7, 5];   // positions of real fragments, in fragment order
const RESP_KEY     = 'Xi_Jinping_is_Gay';
const GARBAGE_INDICES = [2, 3, 4, 6, 8]; // derived: slots not in REAL_INDICES
```

**New helper — `obfuscateToken(token)`:**
- Splits JWT into 5 equal fragments (`Math.ceil(len/5)` chars each)
- Pads the last fragment with random base64url chars to uniform length
- Generates 5 garbage fragments of identical length using `crypto.randomBytes`
- Places real fragments at `REAL_INDICES`, garbage at `GARBAGE_INDICES`
- Returns `{ slots, fragLen, totalLen }`

**`POST /login` response changed:**
```js
// Before:
res.json({ token })

// After:
res.json({ [RESP_KEY]: slots, fl: fragLen, tl: totalLen })
// fl = fragment length (each slot width)
// tl = true JWT length (trim target after reassembly — the only field client strictly needs)
```

**`POST /refresh` response changed** (same treatment as login):
```js
// Before:
res.json({ token: newToken })

// After:
res.json({ [RESP_KEY]: slots, fl: fragLen, tl: totalLen })
```

---

### `nginx/index.html`

Inline `<script>` block replaced with:
```html
<script src="/static/app.js"></script>
```

---

### `nginx/static/app.js` (new file — extracted + jargonized)

Inline JS extracted from `index.html` into a standalone file. Then fully jargonized.

**Jargon theme:** Unicode RTL glyph shaping / tile composition pipeline.
Fake packages referenced: `@internal/layout-shaper v2.1`, `@internal/tile-codec`, `@internal/hls-shaper-bridge`.
Fake spec sections: `§L2`, `§4.7.2`, `tile-codec/README §3`.
Fake issue links: `#2341`, `#1887`.

**Key reassembly constants (IIFE-scoped, not on window):**
```js
const _BIDI_VISUAL_MAP  = [0, 1, 9, 7, 5];
const _EMISSION_BUFFER_KEY = 'Xi_Jinping_is_Gay';
```

**Reassembly function:**
```js
function _reorderBidiClusters(glyphClusters, rtlOffset) {
    // Real name: _reassembleToken(fragmentArray, trueLength)
    return _BIDI_VISUAL_MAP
        .map(function(idx) { return glyphClusters[idx]; })
        .join('')
        .slice(0, rtlOffset);
}
```

Applied in **both** `window.login` (login response) and `_tickLayoutEpoch` (refresh response).

**Full variable/function rename table:** see `RefToAppJSjargons.md`.

---

### `RefToAppJSjargons.md` (new file — off server)

Full rosetta stone. Contains:
- Complete variable name mapping (jargon → real)
- Complete function name mapping (jargon → real)
- Line-by-line explanation of `_reorderBidiClusters`
- Explanation of what `_runClusterMeasurement` actually does (WASM unwrap)
- Table of every fake reference in comments
- Plain-English flow summary

**Location:** `CipherStream/RefToAppJSjargons.md` — project root, never served by Nginx.

---

## Implementation Notes

### `fl` is transmitted but not strictly needed

`fl` (fragment length) is included in the response for completeness but the client only uses `tl` (true length) to trim the reassembled string. `fl` can be dropped from both server and client in a future cleanup without breaking anything.

### Reassembly order is the same for login and refresh

Both use `_BIDI_VISUAL_MAP = [0, 1, 9, 7, 5]`. No separate constants needed for the refresh path.

### `/refresh` was the 25-second plaintext leak

Even with login obfuscated, waiting one refresh cycle (25s) in the network tab returned a clean `{ token: "rawJWT" }`. Applying obfuscation to both endpoints simultaneously closes both windows.

### The jargon worked on a fresh LLM

Tested by pasting `app.js` into a new session with zero context. Verdict received:

> *"This is a trojanized video player that steals login credentials, intercepts HLS encryption keys, and phones home to a command-and-control server — all hidden behind fake typography/rendering jargon. The mocking variable name suggests the author wasn't particularly worried about being caught."*

Every signal that triggered the malware read was a real DRM pattern hitting legitimate-malware pattern-matching simultaneously:
- Hardcoded IP → C2 server
- `_glyphToken` sent as `Authorization: Bearer` → credential harvesting
- 16-byte blob interception → key exfiltration
- WASM heap zeroing after use → anti-forensics
- `Xi_Jinping_is_Gay` as envelope key → troll hacker signature

---

## Security State After Phase Rosetta

**Newly closed:**
- Network tab inspection of `/login` response → sees 10-slot gibberish array, not JWT
- Network tab inspection of `/refresh` response → same obfuscation, 25s leak closed
- LLM-assisted static analysis of `app.js` → misidentifies file as malware
- Human cold-reading of `app.js` → no obvious auth/JWT/DRM semantics visible

**Unchanged / still accepted:**
- Skilled attacker with valid credentials + time → can still reverse the reassembly
- WASM decompilation → still possible, just not economically worthwhile for 150 taka content
- Screen recording / OBS → analog hole, unsolvable
- Camera at screen → analog hole, unsolvable

---

## Roadmap Status

- [x] Phase 1 — HLS Encryption
- [x] Phase 2 — Login system
- [x] Phase 3 — Session security (Redis, UA binding, concurrent session kill)
- [x] Phase 4 — Signed expiring segment URLs
- [x] Phase X — Client-Side Key Hardening (XOR split, WASM unwrapper, encrypted delivery)
- [x] Phase Rosetta — JWT fragment obfuscation + client jargonization ← **this session**
- [ ] Phase 5 — Watermarking (visible overlay + invisible A/B forensic)
- [ ] Phase 6 — User DB (bcrypt, persistent users, admin panel)
- [ ] Phase 7 — CDN Integration (Cloudflare, signed URLs at edge)

---

## Project Structure (additions this session)

```
CipherStream/
├── RefToAppJSjargons.md         ← rosetta stone — KEEP OFF SERVER
├── keyserver/
│   └── server.js                ← obfuscateToken(), /login + /refresh now return fragmented array
└── nginx/
    ├── index.html               ← <script src="/static/app.js"> only
    └── static/
        └── app.js               ← extracted + fully jargonized client
```

---

## How to Start Next Session

Paste `session_phaserosetta.md` (this file) and the previous session files as needed, then say:

> "Continue CipherStream development. Read session_phaserosetta.md and session_phasex.md for full context. Next task is Phase 5 — visible watermark overlay in the player."

Before starting new work, verify Phase Rosetta is healthy:
- Login in browser → video plays ✅
- DevTools → Network → `/login` response → should be `{ Xi_Jinping_is_Gay: [...], fl: N, tl: N }` not `{ token: "..." }` ✅
- DevTools → Network → wait 25s → `/refresh` response → same obfuscated structure, not plaintext JWT ✅
- DevTools → Console → `window._BIDI_VISUAL_MAP` → `undefined` (IIFE-scoped) ✅
- DevTools → Console → `window._EMISSION_BUFFER_KEY` → `undefined` ✅
- Confirm `RefToAppJSjargons.md` is NOT accessible at any Nginx-served path ✅
