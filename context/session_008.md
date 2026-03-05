# CipherStream — Session 008

**Date:** 2026-03-06
**Branch:** waterpark (isolated signal verification)
**Status:** ✅ Signal fully proven. Visible overlay dropped by design. Phase 4 ready to implement.

---

## What Was Done This Session

Isolated watermark signal verification in `waterpark/` before touching the main codebase. Tested against a real Hulkenstein instructor video — identical content type to production. Covered all realistic attack scenarios including codec recompression, resolution downscaling, screen recording, and a two-generation crop pipeline. Made a key architectural decision: no visible overlay.

---

## Confirmed: Signal Verification

### The Signal

Sine wave spatial pattern via FFmpeg `geq` filter. Magnitude ±3 luma (invisible). Period 8px at source resolution.

**Variant A:** `geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'`
**Variant B:** `geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'`

### Complete Results

| Scenario | A | B | Notes |
|----------|---|---|-------|
| Baseline | ✅ | ✅ | +7.06e+05 / -7.18e+05 |
| H.264 CRF 28 — Telegram | ✅ | ✅ | |
| H.264 CRF 35–51 — full range | ✅ | ✅ | No floor on real video |
| H.265 CRF 28/35 | ✅ | ✅ | |
| VP9 CRF 28/35 | ✅ | ✅ | |
| Scale to 720p | ✅ | ✅ | Scale-aware detection |
| Scale to 480p | ✅ | ✅ | Scale-aware detection required |
| Screen recording (OBS/CRF 23) | ✅ | ✅ | No degradation vs baseline |
| Screen + crop + re-encode | ❌ | ❌ | Phase offset — not in threat model (see below) |

### The Crop Investigation

Tested a two-generation pipeline: screen record → Premiere Pro crop (10% edges) → export. Failed at all magnitudes (3, 5, 8, 12). The failure is not a magnitude issue — magnitude 12 with no crop gives +2.82e+06. The crop shifts the frame origin, which shifts the sine wave phase relative to what the detection script expects at x=0, y=0.

A phase-offset-aware fix is technically feasible. It is not being implemented now because the crop attack is not in the threat model — see below.

---

## Key Architectural Decision: No Visible Overlay

The original Phase 4 blueprint proposed a visible username/userId overlay in the player. **This has been dropped.**

**Reasoning:**

The crop attack only happens if the pirate has a reason to crop. A visible overlay gives them that reason — they see their name, crop it out, feel clever, redistribute. That's the one pipeline where detection fails.

Without a visible overlay:
- The pirate sees a clean, unmarked video
- They have no reason to crop anything
- They redistribute the full frame to Telegram
- The full frame is intact — detection works perfectly

The forensic layer is stronger without the decoy. The pirate cannot defeat what they do not know exists. Adding the overlay would have invited the one attack that breaks detection. Removing it eliminates the motivation for that attack entirely.

The phase-aware fix is noted for future robustness but deferred — it is not needed for the current threat model.

---

## Files in waterpark/

| File | Purpose |
|------|---------|
| `generate_test_variants.sh` | Generates A and B variants from any MP4 |
| `detect_variant.py` | Scale-aware detection — outputs A or B |

---

## Proposed (Unconfirmed): Phase 4 Implementation

Everything below is a plan. Nothing has been implemented yet.

---

### Proposed: generate_variants.sh

Runs over all 12 encrypted `.ts` segments in `videos/sample/`. Produces 24 variant files. Open issue: encrypted `.ts` segments require the AES key passed to FFmpeg for decoding before the filter applies. Must be solved.

---

### Proposed: watermark.js

Replace stub in `keyserver/services/watermark.js`. Deterministic HMAC-SHA256 A/B assignment seeded from userId + `URL_SIGNING_SECRET`. Generated on first manifest request, stored permanently in Redis (no TTL).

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

`manifest.js` hook already wired. No changes needed outside `watermark.js`.

---

### Proposed: identify.py

Wraps `detect_variant.py` detection logic across all 12 segment time windows. Queries Redis for all stored assignments. Hamming distance match. Outputs username and userId.

Must use `ORIGINAL_WIDTH = 1920` for production 1080p content.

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

---

### Proposed: Demo Account

```javascript
{ id: 'u004', username: 'rafi', password: '1234' }
```

---

### Proposed: Demo Flow

1. Log in as normal student. Clean video plays — no overlay.
2. "There's no visible watermark. Looks completely clean."
3. Show `leaked.mp4` — the screen recording. Full frame, nothing cropped.
4. `python3 identify.py leaked.mp4`. Let it run.
5. Output appears. Say nothing. Let the room read it.
6. "The fingerprint is in the pixels themselves. There's nothing to remove."

---

## Implementation Note

`ORIGINAL_WIDTH` must match the resolution width at which variants were generated. Production source: 1080p → `ORIGINAL_WIDTH = 1920`. Test video was 720p → `ORIGINAL_WIDTH = 1280`.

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
  - [x] Resolution downscaling — scale-aware detection
  - [x] Screen recording simulation
  - [x] Crop pipeline investigated — phase offset documented, deferred
  - [x] Visible overlay dropped by design
  - [ ] `generate_variants.sh` — handle encrypted .ts segments
  - [ ] `watermark.js` stub replaced with full implementation
  - [ ] `identify.py` full implementation
  - [ ] Demo account added
  - [ ] End-to-end test: watch as pirate account → screen record → identify → correct output
- [ ] Phase 5 — Pitch (Hulkenstein demo)

---

## How to Start Next Session

Paste this file and say:

> "Continue CipherStream development. Read session_008.md for full context. Start Phase 4 implementation — wire watermark into the live system."
