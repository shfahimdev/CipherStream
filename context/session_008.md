# CipherStream — Session 008

**Date:** 2026-03-06
**Status:** Watermark signal verified in isolation. Phase 4 blueprint drafted but not yet implemented.

---

## What Was Done This Session

This session had two parts:

1. **Waterpark experiment** — isolated signal verification in a separate folder before touching the main codebase. The sine wave spatial watermark was tested end-to-end: variant generation, detection, and recompression survival. Results are confirmed and documented.

2. **Phase 4 blueprint** — a full implementation plan was drafted covering all components of the watermark system. Nothing in this plan has been implemented yet. All proposals below are unconfirmed until tested against real video content and wired into the live system.

---

## Part 1 — Confirmed: Watermark Signal Verification

### What Was Tested

A sine wave spatial pattern applied via FFmpeg `geq` filter to a synthetic 1080p test video. Two variants generated — A (pattern added) and B (pattern subtracted). Detection by frame correlation against the reference pattern.

**Variant A filter:**
```
geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'
```

**Variant B filter:**
```
geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'
```

Parameters: magnitude ±3 luma values (invisible), period 8px (matches DCT block size — signal maps to a low-frequency AC coefficient the codec preserves under compression).

### Detection Results

Baseline — 9/9 frames, zero ambiguity on both variants:

| Variant | Avg Correlation | Result |
|---------|----------------|--------|
| A | +7.24e+05 | ✅ A |
| B | -8.51e+05 | ✅ B |

Recompression survival sweep on variant A:

| CRF | Avg Correlation | Result | Notes |
|-----|----------------|--------|-------|
| 18 | +7.24e+05 | ✅ A | Original encode quality |
| 28 | +5.55e+05 | ✅ A | Telegram equivalent |
| 35 | +2.19e+05 | ✅ A | Noticeably compressed, watchable |
| 38 | +1.99e+05 | ✅ A | Degraded, borderline watchable |
| 41 | +8.70e+04 | ✅ A | Poor quality |
| 44 | -5.28e+04 | ❌ B | Unwatchable — macroblocking |
| 47 | -5.27e+04 | ❌ B | Unwatchable |
| 51 | -5.53e+04 | ❌ B | Near-worst-case H.264 |

**Detection floor: between CRF 41 and CRF 44.** Telegram recompresses at approximately CRF 28–32. Margin is significant.

The flip to confident-B at CRF 44+ is a testsrc artifact — blocking patterns at extreme compression anti-correlate with the sine wave on synthetic content. Expected to trend toward zero (not flip) on real talking-head video.

### Key Finding

The detection floor and the commercial viability floor coincide. A pirate cannot compress past the detection threshold without making the content unsellable. The economics work in the defender's favour.

### Files Created (waterpark/ folder)

| File | Purpose |
|------|---------|
| `generate_test_variants.sh` | Generates test_A.mp4 and test_B.mp4 from any input MP4 |
| `detect_variant.py` | Reads unknown video, outputs A or B via frame correlation |

### Confirmed Limitations

- All tests used synthetic FFmpeg testsrc, not real video. Real talking-head results expected to be equal or better — testsrc is a harder case due to high-frequency structure.
- Recompression sweep run on variant A only. Variant B not swept — assumed symmetric.
- H.264 only. H.265 and VP9 not tested.
- No resolution scaling test. Detection script assumes original resolution.

**These limitations must be addressed before demo day with real video content.**

---

## Part 2 — Proposed (Unconfirmed): Phase 4 Implementation Blueprint

Everything below is a plan. None of it has been built or tested. Treat it as a starting point for the next session, not a specification.

---

### Proposed: The Two-Layer Watermark System

**Layer 1 — Visible overlay (proposed).** Username and user ID rendered client-side in the bottom-left corner of the player. Small, semi-transparent, monospace. Deters casual pirates. Not technically undefeatable — it is meant to look like the entire protection so the pirate stops looking. When they redistribute a screen recording, their identity is visible.

**Layer 2 — Invisible forensic watermark (proposed).** Each segment pre-rendered in A and B variants. Each user receives a unique A/B combination across all segments, determined deterministically from their user ID and stored in Redis. Survives overlay removal. Identified by correlation-based detection script.

The trap: the overlay makes the pirate feel like they have won. The forensic layer identifies them anyway.

---

### Proposed: The Sine Wave Signal (needs real-video confirmation)

The signal design from the waterpark experiment. Parameters confirmed on synthetic content — **not yet confirmed on real talking-head video.**

Before committing to these parameters for production, the recompression sweep must be re-run on real video content. The magnitude of 3 may need adjustment. The detection floor CRF may differ on real content.

---

### Proposed: generate_variants.sh

Shell script to generate A and B variants for all 12 demo segments. Adapted from `generate_test_variants.sh` in the waterpark experiment. Runs once after video encryption. Re-run only if video is re-encrypted.

```bash
#!/usr/bin/env bash
# PROPOSED — not yet written or tested against real segments

set -euo pipefail

SEGMENTS_DIR="videos/sample"
FILTER_A="geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"
FILTER_B="geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"

for seg in "$SEGMENTS_DIR"/seg[0-9][0-9][0-9].ts; do
    base=$(basename "$seg" .ts)
    ffmpeg -y -i "$seg" -vf "$FILTER_A" -c:v libx264 -crf 18 -preset fast -c:a copy "$SEGMENTS_DIR/${base}_A.ts" -loglevel error
    ffmpeg -y -i "$seg" -vf "$FILTER_B" -c:v libx264 -crf 18 -preset fast -c:a copy "$SEGMENTS_DIR/${base}_B.ts" -loglevel error
    echo "[variants] $base → ${base}_A.ts + ${base}_B.ts"
done
```

Note: the encrypted `.ts` segments require the AES key to be passed to FFmpeg for decoding. This complication was deliberately skipped in the waterpark experiment. It must be handled here.

---

### Proposed: watermark.js Implementation

Replace the stub in `keyserver/services/watermark.js`. Deterministic A/B assignment seeded from userId using HMAC-SHA256 against `URL_SIGNING_SECRET`. Assignment generated on first manifest request per user, stored permanently in Redis (no TTL — needed for identification long after the session ends).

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

`manifest.js` already calls `resolveVariant()` and handles a non-null return by appending the variant letter to the segment filename. No changes needed to `manifest.js`.

---

### Proposed: Visible Overlay

CSS overlay div absolutely positioned over the video element, populated with username and userId after login. Requires:

- `username` added to `/tip` response in `routes.js`
- `login()` in `auth.js` returns `username`
- `main.js` populates overlay element after login
- Bundle rebuild after client source changes

**Not yet implemented. Not yet tested.**

---

### Proposed: identify.py

Python identification script. Takes a leaked video file, extracts frames, correlates against sine wave pattern per segment time window, reconstructs A/B fingerprint, queries Redis for all stored assignments, finds closest match by Hamming distance, outputs username and userId.

Target output:
```
[CipherStream] Analyzing leaked copy...
[CipherStream] Reconstructing fingerprint...
[CipherStream] Matching against database...

● LEAKED COPY IDENTIFIED

  Username : shoyeb
  User ID  : u002

[CipherStream] Done.
```

Full script proposed in the blueprint. **Not yet written for production use** — the waterpark `detect_variant.py` is a signal-only prototype, not the full identification script.

---

### Proposed: Demo Account

Add a fake pirate account to `users.js` with a recognisable name. Used during the demo — log in as this account, watch the video, screen record, run `identify.py`, output the name in the room.

```javascript
// PROPOSED addition to users.js
{ id: 'u004', username: 'rafi', password: '1234' }
```

---

### Proposed: Demo Flow (Hulkenstein pitch)

1. Log in as normal student. Video plays. Point to overlay.
2. "A technical pirate will just crop it out."
3. Show `leaked.mp4`. Play a few seconds.
4. Open terminal. `python3 identify.py leaked.mp4`. Let it run.
5. Output appears. Say nothing. Let the room read it.
6. "Even if they remove the overlay, the forensic fingerprint identifies them anyway."

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening (WASM unwrapper)
- [x] Phase 2 — Refactor (service decomposition)
- [x] Phase 3 — Obfuscation (interface layer, cs2. token, poison path, drink token)
- [x] Phase 6 — Build Pipeline Hardening (esbuild + Terser, string obfuscation, glue inlined)
- [ ] Phase 4 — Watermark
  - [x] Sine wave signal verified on synthetic content (waterpark experiment)
  - [ ] Signal verified on real talking-head video
  - [ ] Variant B recompression sweep
  - [ ] `generate_variants.sh` — handle encrypted .ts segments
  - [ ] `watermark.js` stub replaced with full implementation
  - [ ] Visible overlay wired into client
  - [ ] `identify.py` full implementation
  - [ ] Demo account added
  - [ ] End-to-end test: watch → screen record → identify → correct output
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_008.md for full context. Start proper Phase 4 implementation — real video, real segments, full end-to-end watermark test."
