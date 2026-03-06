# CipherStream — Session 009

**Date:** 2026-03-07
**Status:** Live streaming architecture validated. Encode benchmark complete.

---

## What Was Done This Session

Designed and ran a live streaming feasibility benchmark before committing to the watermark architecture for live content. The core question: is dual FFmpeg encode with the geq watermark filter viable on the homelab at production load?

---

## The Concern That Prompted This Session

VOD watermarking (Phase 4) was proven in session_008. The new concern was live streaming:

- Real-time encoding is expensive — can the homelab sustain it?
- Serving per-user segments at 300+ concurrent viewers is a different problem than VOD
- Storage accumulation with A/B variants and a DVR sliding window needed validation
- Identifying a leaked recording of a live class (the most common piracy pattern) needed to be confirmed as solvable

---

## Key Architectural Decisions Made

### Live streaming use case confirmed: DVR-style (30-60s delay)
Not true live (<10s latency). 30-60s buffer gives significant encode headroom — the real-time constraint is dramatically relaxed. The encoder can run slightly under 1.0x without immediately stalling viewers.

### Watermark approach for live: Approach 1 — dual encode, per-user manifest routing
Two FFmpeg processes run from the same source. One applies geq luma +3 (Stream A), one applies geq luma -3 (Stream B). Both produce a sliding window of HLS segments. `manifest.js` serves a personalized playlist per user routing to their deterministic A/B sequence. Same HMAC assignment logic as VOD, same Redis store, same `identify.py` detection.

**Why not Approach 2 (client-side WASM watermark):** Not reliable as forensic evidence. A patched WASM skips it entirely.

**Why not Approach 3 (Cloudflare Worker segment routing):** Right architecture for production scale but requires Redis/KV accessible at the edge. Phase 7 work, not now.

### Visible overlay: already dropped (session_008)
No change. Invisible watermark only. Visible overlay invites the crop attack that breaks detection.

### The VOD-from-live threat is handled
The most common attack: record the live class, sell the recording on Telegram. The screen recording simulation in session_008 waterpark tests already proved the signal survives OBS capture. A recording of a live stream is forensically identical to a leaked VOD — `identify.py` works on it unchanged.

---

## Benchmark Results

### Hardware
```
CPU:  AMD Ryzen 5 5600G with Radeon Graphics
RAM:  14GB
OS:   Arch Linux
```

### Encode benchmark — encode_quick.sh

```
RES          PRESET       SPEED_A(geq)   SPEED_B(clean) CPU_BOTH%    VIABLE
────────────────────────────────────────────────────────────────────────
1280x720     ultrafast    0.993x         0.993x         35.8%        YES
1280x720     superfast    0.987x         0.988x         36.5%        YES
1280x720     veryfast     0.983x         0.984x         37.2%        YES
1280x720     faster       0.977x         0.977x         38.2%        YES
1920x1080    ultrafast    0.966x         0.993x         77.3%        YES
1920x1080    superfast    0.932x         0.988x         77.8%        NO
1920x1080    veryfast     0.904x         0.984x         79.3%        NO
1920x1080    faster       0.833x         0.977x         81.9%        NO
```

VIABLE = both streams ≥ 0.95x realtime AND CPU < 80%.

**Key observation:** The geq filter cost at 720p is zero — A and B show identical speed. At 1080p the filter costs 2-14% depending on preset, pushing Stream A under threshold at all presets except ultrafast.

### Sustained load test — 23 minutes, 720p veryfast dual encode

```
Speed progression:
  0:00:25  → 0.960x   (ramp-up)
  0:05:00  → 0.997x   (settling)
  0:11:13  → 0.999x   (locked)
  0:23:39  → 0.999x   (unchanged — flat line)

Temperature (Tctl):
  Start:    +34.0°C
  14 min:   +33.0°C
  23 min:   +33.2°C   (trending down, not up)

Dropped frames: 0 throughout
```

Speed locked at 0.999x from minute 11. Temperature trending downward over 23 minutes — the cooler is winning, not just keeping up. No thermal throttling at any point.

---

## Conclusions

**720p veryfast is the production live preset.**

All four presets are viable at 720p from a speed perspective. `veryfast` is chosen as the best quality/overhead tradeoff — only 1.4% more CPU than `ultrafast` (37.2% vs 35.8%) with meaningfully better encode quality.

**1080p live is not viable on this hardware.**

Even `ultrafast` at 1080p puts Stream A at 0.966x with 77% CPU for a single stream pair. Over a 90-minute class that accumulates enough debt to stall viewers. 1080p live requires a cloud upgrade — Hetzner CCX33 (8 vCPU) at ~€38/month.

**Homelab ceiling: 2 simultaneous 720p live streams.**

At 37% CPU per stream pair, two pairs = ~74% — workable with headroom for Redis, key server, and Nginx. Three pairs = ~111% — over capacity.

**Thermal throttling is not a concern.**

34°C under sustained dual encode load. The 5600G at this workload is thermally trivial. Boost clocks remain fully active for the duration of a 90-minute class.

**The live watermark architecture is validated.**

The encode cost is answered definitively. The architecture is viable on the homelab for Hulkenstein's current scale (single stream, 720p, DVR-style).

---

## What Was Not Measured

Two benchmark stages were designed but not run:

**Manifest load test (k6):** 300 concurrent viewers hitting `/drink` every 10s = ~30 req/s sustained to Redis. Not run because the 30-second token TTL makes k6 testing require per-VU login + refresh cycles — a non-trivial k6 script. Deferred to pre-launch validation.

**Full stack combined stress test:** Dual encode + manifest load simultaneously. Deferred for the same reason.

These remain open before the first live class with real students. The question is whether 37% CPU (encode) + manifest request load pushes total CPU over 80% under real concurrent viewer load.

---

## Benchmark Artifacts

The `benchmark/` folder was deleted after the session — the scripts were not integrated with the actual codebase and had auth flow issues (token TTL incompatibility with k6). When benchmark tooling is rebuilt it should be integrated properly:

- Test-mode token endpoint in key server (long TTL, gated by env var) OR k6 script doing real `/tip` + `/bill` refresh cycles
- Benchmark scripts aware of actual endpoint names (`/tip`, `/drink`, `/eat`, `/bill`) not generic paths
- Results written to `context/` as part of session documentation

---

## Roadmap Status

- [x] Phase 1 — Core Security
- [x] Phase X — Client-Side Key Hardening
- [x] Phase 2 — Refactor
- [x] Phase 3 — Obfuscation
- [x] Phase 6 — Build Pipeline Hardening
- [ ] Phase 4 — Watermark
  - [x] Signal verified (session_008)
  - [x] Visible overlay dropped by design (session_008)
  - [x] Live streaming architecture validated (this session)
  - [ ] `generate_variants.sh` — handle encrypted .ts segments
  - [ ] `watermark.js` stub replaced with full implementation
  - [ ] `identify.py` full implementation
  - [ ] Demo account added
  - [ ] End-to-end test: watch as pirate account → screen record → identify → correct output
- [ ] Phase 5 — Pitch (Hulkenstein demo)
- [ ] bcrypt + persistent DB (production blocker — needed before any real students)
- [ ] Manifest load test — run before first live class with real students
- [ ] Full stack combined stress test — run before first live class

---

## How to Start Next Session

Share the full source and say:

> "Continue CipherStream development. Read session_009.md for full context. Next task is Phase 4 — wire watermark into the live system."
