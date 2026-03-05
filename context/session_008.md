# CipherStream — Session 008

**Date:** 2026-03-06
**Branch:** waterpark (isolated signal verification)
**Status:** ✅ Watermark signal fully proven across all scenarios. Phase 4 blueprint intact, not yet implemented.

---

## What Was Done This Session

Isolated signal verification in a separate `waterpark/` branch before touching the main codebase. The sine wave spatial watermark was tested end-to-end across all realistic attack scenarios using a real Hulkenstein instructor video — identical content type to what CipherStream will host in production.

All unknowns from previous planning are now resolved. The signal is proven. Phase 4 implementation is ready to begin.

---

## Confirmed: Signal Verification Results

### The Signal

Sine wave spatial pattern via FFmpeg `geq` filter. Magnitude ±3 luma (invisible). Period 8px at source resolution — maps to a low-frequency DCT coefficient the codec preserves under compression.

**Variant A:** `geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'`
**Variant B:** `geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'`

### Detection

9-frame correlation sampling. Scale-aware: reference pattern period adjusts proportionally to actual frame width vs source generation width (`scaled_period = SINE_PERIOD × frame_width / ORIGINAL_WIDTH`). Sign of average correlation determines A or B.

### Complete Results — Real Hulkenstein Video (720p, 2 minutes)

| Scenario | A | B |
|----------|---|---|
| Baseline | ✅ | ✅ |
| H.264 CRF 28 — Telegram equivalent | ✅ | ✅ |
| H.264 CRF 35–51 — full range | ✅ | ✅ |
| H.265 CRF 28 | ✅ | ✅ |
| H.265 CRF 35 | ✅ | ✅ |
| VP9 CRF 28 | ✅ | ✅ |
| VP9 CRF 35 | ✅ | ✅ |
| Scale to 720p | ✅ | ✅ |
| Scale to 480p | ✅ | ✅ |
| Screen recording sim (OBS/CRF 23) | ✅ | ✅ |

**Zero failures. No remaining unknowns within the threat model.**

### Key Findings

- H.264 has no detection floor on real video — signal degrades gracefully to near-zero at CRF 51 but never inverts. The synthetic CRF 44 flip was a testsrc artifact, confirmed resolved.
- Scale-aware detection solves downscaling — 480p passes cleanly with the proportional period adjustment. Fixed-period approach fails at 480p.
- All three major codecs pass at Telegram-equivalent quality.
- Screen recording shows no signal degradation vs direct copy.
- A and B are symmetric throughout all tests.

### Implementation Note for Production

`ORIGINAL_WIDTH` in `detect_variant.py` and the future `identify.py` must match the resolution width at which variants were generated. Test video was 720p (`ORIGINAL_WIDTH = 1280`). Production source will be 1080p — use `ORIGINAL_WIDTH = 1920`.

### Files in waterpark/

| File | Purpose |
|------|---------|
| `generate_test_variants.sh` | Generates A and B variants from any MP4 |
| `detect_variant.py` | Scale-aware detection — reads unknown video, outputs A or B |

---

## Proposed (Unconfirmed): Phase 4 Implementation Blueprint

Everything below is a plan. None of it has been implemented. Treat as a starting point for the next session.

---

### Proposed: Two-Layer Watermark System

**Layer 1 — Visible overlay.** Username and user ID rendered client-side bottom-left over the player. Semi-transparent, monospace, small. Deters casual pirates. Meant to look like the entire protection so the pirate stops looking.

**Layer 2 — Invisible forensic watermark.** Pre-rendered A/B segment variants. Each user gets a unique combination across all segments, seeded deterministically from userId, stored permanently in Redis. Survives overlay removal. Identified by correlation-based script.

The trap: the overlay makes the pirate feel like they have won. The forensic layer identifies them anyway.

---

### Proposed: generate_variants.sh

Runs over all 12 encrypted `.ts` segments in `videos/sample/`. Produces 24 variant files. Adapted from `generate_test_variants.sh`.

**Open issue:** encrypted `.ts` segments require the AES key passed to FFmpeg for decoding before the filter applies. Not handled in the waterpark experiment — must be solved here.

---

### Proposed: watermark.js

Replace stub in `keyserver/services/watermark.js`. Deterministic HMAC-SHA256 assignment seeded from userId + `URL_SIGNING_SECRET`. Generated on first manifest request, stored permanently in Redis (no TTL).

```javascript
// PROPOSED — not yet implemented
async function resolveVariant(userId, segmentName) {
    const key = `cipherstr:watermark:${userId}`;
    let raw = await redis.get(key);
    if (!raw) {
        const assignment = _generateAssignment(userId);
        await redis.set(key, JSON.stringify(assignment));
        raw = JSON.stringify(assignment);
    }
    const assignment = JSON.parse(raw);
    const base = segmentName.replace('.ts', '');
    return assignment[base] || 'A';
}

function _generateAssignment(userId) {
    const assignment = {};
    for (let i = 0; i < 12; i++) {
        const segName = `seg${String(i).padStart(3, '0')}`;
        const hmac = crypto.createHmac('sha256', config.URL_SIGNING_SECRET)
            .update(userId + segName).digest();
        assignment[segName] = (hmac[0] & 1) === 0 ? 'A' : 'B';
    }
    return assignment;
}
```

`manifest.js` already calls `resolveVariant()` and handles non-null returns. No changes needed outside `watermark.js`.

---

### Proposed: Visible Overlay

CSS div absolutely positioned over the video element. Username + userId populated after login. Requires `username` added to `/tip` response, returned from `login()` in `auth.js`, populated in `main.js`. Bundle rebuild required after client changes.

---

### Proposed: identify.py

Full identification script wrapping the per-segment detection logic from `detect_variant.py`. Extracts frames per segment time window, reconstructs A/B fingerprint across all 12 segments, queries Redis for all stored assignments, Hamming distance match, outputs username and userId.

Target output:
```
[CipherStream] Analyzing leaked copy...
[CipherStream] Reconstructing fingerprint...
[CipherStream] Matching against database...

● LEAKED COPY IDENTIFIED

  Username : rafi
  User ID  : u004

[CipherStream] Done.
```

Must use `ORIGINAL_WIDTH = 1920` for production 1080p content.

---

### Proposed: Demo Account

```javascript
// PROPOSED addition to users.js
{ id: 'u004', username: 'rafi', password: '1234' }
```

---

### Proposed: Demo Flow (Hulkenstein pitch)

1. Log in as normal student. Video plays. Point to overlay.
2. "A technical pirate will just crop it out."
3. Show `leaked.mp4`. Play a few seconds.
4. `python3 identify.py leaked.mp4`. Let it run.
5. Output appears. Say nothing. Let the room read it.
6. "Even if they remove the overlay, the forensic fingerprint identifies them anyway."

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening
- [x] Phase 2 — Refactor
- [x] Phase 3 — Obfuscation
- [x] Phase 6 — Build Pipeline Hardening
- [ ] Phase 4 — Watermark
  - [x] Sine wave signal verified on synthetic content
  - [x] Sine wave signal verified on real production content (Hulkenstein)
  - [x] H.264 full CRF sweep — both variants
  - [x] H.265 recompression — both variants
  - [x] VP9 recompression — both variants
  - [x] Resolution downscaling (720p, 480p) — scale-aware detection
  - [x] Screen recording simulation
  - [ ] `generate_variants.sh` — handle encrypted .ts segments
  - [ ] `watermark.js` stub replaced with full implementation
  - [ ] Visible overlay wired into client
  - [ ] `identify.py` full implementation
  - [ ] Demo account added
  - [ ] End-to-end test: watch as pirate account → screen record → identify → correct output
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_008.md for full context. Start Phase 4 implementation — wire watermark into the live system."
