#!/usr/bin/env bash
# CipherStream — Full Watermark Test Suite
# test_full.sh
#
# Covers every scenario verified in session 008, plus the full crop robustness
# matrix added in session 009 (phase-aware fix).
#
# Session 008 scenarios:
#   - Baseline
#   - H.264 CRF 28 (Telegram profile)
#   - H.264 full CRF sweep (35, 42, 51)
#   - H.265 CRF 28 / 35
#   - VP9 CRF 28 / 35
#   - Scale to 720p
#   - Scale to 480p
#   - Screen recording simulation (FFmpeg CRF 23 libx264 — approximates OBS)
#   - Screen recording + crop + re-encode (original failure case, now fixed)
#
# Session 009 scenarios (phase-aware fix):
#   - Crop 5 / 10 / 15 / 20% — no re-encode
#   - Crop 5 / 10 / 15%     — with re-encode
#   - Crop + codec variety (H.265, VP9)
#   - Crop + downscale combined
#
# Usage:
#   ./test_full.sh
#
# Inputs required:
#   input.mp4  — source video; A and B variants are generated fresh each run.
#
# Output:
#   Prints pass/fail for each scenario.
#   Exits 0 if all pass, 1 if any fail.

set -euo pipefail

DETECTOR="detect_variant.py"
TMP_DIR="full_test_tmp"
PASS=0
FAIL=0
RESULTS=()

# Watermark filter strings — must match generate_test_variants.sh exactly
FILTER_A="geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"
FILTER_B="geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"

# ── Cleanup ────────────────────────────────────────────────────────────────────

cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT
mkdir -p "$TMP_DIR"

# ── Sanity checks ──────────────────────────────────────────────────────────────

if [[ ! -f "input.mp4" ]]; then
    echo "Error: input.mp4 not found."
    exit 1
fi

if [[ ! -f "$DETECTOR" ]]; then
    echo "Error: $DETECTOR not found."
    exit 1
fi

# ── Generate fresh A and B variants from input.mp4 ────────────────────────────

echo ""
echo "  Generating watermarked variants from input.mp4..."

SOURCE_A="$TMP_DIR/source_A.mp4"
SOURCE_B="$TMP_DIR/source_B.mp4"

ffmpeg -y -i input.mp4 -vf "$FILTER_A" \
    -c:v libx264 -crf 18 -preset fast -c:a copy \
    "$SOURCE_A" -loglevel error

ffmpeg -y -i input.mp4 -vf "$FILTER_B" \
    -c:v libx264 -crf 18 -preset fast -c:a copy \
    "$SOURCE_B" -loglevel error

echo "  Done. Running scenarios..."
echo ""

# ── Helpers ───────────────────────────────────────────────────────────────────

run_test() {
    local label="$1"
    local input="$2"
    local expected="$3"
    local vf="$4"
    local extra_args="${5:-}"

    local slug
    slug=$(echo "$label" | tr ' /:+' '_' | tr -s '_')
    local out="$TMP_DIR/${slug}.mp4"

    # Screen recording simulation: pass through at CRF 23 libx264 (approximates OBS)
    local screen_sim="-c:v libx264 -crf 23 -preset fast -c:a copy"

    if [[ -z "$vf" && -z "$extra_args" ]]; then
        # Baseline: just re-mux through screen sim
        # shellcheck disable=SC2086
        ffmpeg -y -i "$input" $screen_sim "$out" -loglevel error
    elif [[ -z "$vf" ]]; then
        # Codec/CRF variant: apply extra_args directly (already includes screen sim where relevant)
        # shellcheck disable=SC2086
        ffmpeg -y -i "$input" $extra_args "$out" -loglevel error
    else
        # Filter + optional codec args
        # shellcheck disable=SC2086
        ffmpeg -y -i "$input" -vf "$vf" ${extra_args:-$screen_sim} "$out" -loglevel error
    fi

    local detected
    detected=$(python3 "$DETECTOR" "$out" 2>/dev/null \
        | grep '● VARIANT' | awk '{print $NF}')

    if [[ "$detected" == "$expected" ]]; then
        PASS=$(( PASS + 1 ))
        RESULTS+=( "  ✅  $label" )
    else
        FAIL=$(( FAIL + 1 ))
        RESULTS+=( "  ❌  $label  →  got '$detected', expected '$expected'" )
    fi
}

crop_pct() {
    local pct="$1"
    local factor=$(( 100 - 2 * pct ))
    echo "crop=iw*${factor}/100:ih*${factor}/100:0:0"
}

h264() { echo "-c:v libx264 -crf $1 -preset fast -c:a copy"; }
h265() { echo "-c:v libx265 -crf $1 -preset fast -c:a copy"; }
vp9()  { echo "-c:v libvpx-vp9 -crf $1 -b:v 0 -c:a copy"; }

# ── Banner ─────────────────────────────────────────────────────────────────────

TOTAL=50  # update if you add scenarios
echo ""
echo "══════════════════════════════════════════════════════"
echo "  CipherStream — Full Watermark Test Suite"
echo "══════════════════════════════════════════════════════"
echo ""
echo "  Running $TOTAL scenarios..."
echo ""

# ── Session 008: Baseline ──────────────────────────────────────────────────────

echo "[ Session 008 — Baseline ]"
run_test "baseline A"  "$SOURCE_A"  A  ""
run_test "baseline B"  "$SOURCE_B"  B  ""

# ── Session 008: H.264 ────────────────────────────────────────────────────────

echo "[ Session 008 — H.264 ]"
run_test "H.264 CRF 28 A"   "$SOURCE_A"  A  ""  "$(h264 28)"
run_test "H.264 CRF 28 B"   "$SOURCE_B"  B  ""  "$(h264 28)"
run_test "H.264 CRF 35 A"   "$SOURCE_A"  A  ""  "$(h264 35)"
run_test "H.264 CRF 35 B"   "$SOURCE_B"  B  ""  "$(h264 35)"
run_test "H.264 CRF 42 A"   "$SOURCE_A"  A  ""  "$(h264 42)"
run_test "H.264 CRF 42 B"   "$SOURCE_B"  B  ""  "$(h264 42)"
run_test "H.264 CRF 51 A"   "$SOURCE_A"  A  ""  "$(h264 51)"
run_test "H.264 CRF 51 B"   "$SOURCE_B"  B  ""  "$(h264 51)"

# ── Session 008: H.265 ────────────────────────────────────────────────────────

echo "[ Session 008 — H.265 ]"
run_test "H.265 CRF 28 A"   "$SOURCE_A"  A  ""  "$(h265 28)"
run_test "H.265 CRF 28 B"   "$SOURCE_B"  B  ""  "$(h265 28)"
run_test "H.265 CRF 35 A"   "$SOURCE_A"  A  ""  "$(h265 35)"
run_test "H.265 CRF 35 B"   "$SOURCE_B"  B  ""  "$(h265 35)"

# ── Session 008: VP9 ──────────────────────────────────────────────────────────

echo "[ Session 008 — VP9 ]"
run_test "VP9 CRF 28 A"     "$SOURCE_A"  A  ""  "$(vp9 28)"
run_test "VP9 CRF 28 B"     "$SOURCE_B"  B  ""  "$(vp9 28)"
run_test "VP9 CRF 35 A"     "$SOURCE_A"  A  ""  "$(vp9 35)"
run_test "VP9 CRF 35 B"     "$SOURCE_B"  B  ""  "$(vp9 35)"

# ── Session 008: Resolution downscaling ───────────────────────────────────────

echo "[ Session 008 — Resolution ]"
run_test "scale 720p A"     "$SOURCE_A"  A  "scale=1280:720"  "$(h264 23)"
run_test "scale 720p B"     "$SOURCE_B"  B  "scale=1280:720"  "$(h264 23)"
run_test "scale 480p A"     "$SOURCE_A"  A  "scale=854:480"   "$(h264 23)"
run_test "scale 480p B"     "$SOURCE_B"  B  "scale=854:480"   "$(h264 23)"

# ── Session 008: Screen recording simulation ──────────────────────────────────

echo "[ Session 008 — Screen recording (FFmpeg CRF 23 ≈ OBS) ]"
run_test "screen rec A"     "$SOURCE_A"  A  ""
run_test "screen rec B"     "$SOURCE_B"  B  ""

# Screen recording + crop + re-encode (original failure case from session 008)
run_test "screen rec + crop 10% + re-encode A"  "$SOURCE_A"  A  "$(crop_pct 10),scale=iw:ih"  "$(h264 23)"
run_test "screen rec + crop 10% + re-encode B"  "$SOURCE_B"  B  "$(crop_pct 10),scale=iw:ih"  "$(h264 23)"

# ── Session 009: Crop only ────────────────────────────────────────────────────

echo "[ Session 009 — Crop only ]"
run_test "crop  5% A"       "$SOURCE_A"  A  "$(crop_pct 5)"
run_test "crop  5% B"       "$SOURCE_B"  B  "$(crop_pct 5)"
run_test "crop 10% A"       "$SOURCE_A"  A  "$(crop_pct 10)"
run_test "crop 10% B"       "$SOURCE_B"  B  "$(crop_pct 10)"
run_test "crop 15% A"       "$SOURCE_A"  A  "$(crop_pct 15)"
run_test "crop 15% B"       "$SOURCE_B"  B  "$(crop_pct 15)"
run_test "crop 20% A"       "$SOURCE_A"  A  "$(crop_pct 20)"
run_test "crop 20% B"       "$SOURCE_B"  B  "$(crop_pct 20)"

# ── Session 009: Crop + re-encode ─────────────────────────────────────────────

echo "[ Session 009 — Crop + re-encode ]"
run_test "crop  5% + re-encode A"   "$SOURCE_A"  A  "$(crop_pct 5),scale=iw:ih"   "$(h264 23)"
run_test "crop  5% + re-encode B"   "$SOURCE_B"  B  "$(crop_pct 5),scale=iw:ih"   "$(h264 23)"
run_test "crop 10% + re-encode A"   "$SOURCE_A"  A  "$(crop_pct 10),scale=iw:ih"  "$(h264 23)"
run_test "crop 10% + re-encode B"   "$SOURCE_B"  B  "$(crop_pct 10),scale=iw:ih"  "$(h264 23)"
run_test "crop 15% + re-encode A"   "$SOURCE_A"  A  "$(crop_pct 15),scale=iw:ih"  "$(h264 23)"
run_test "crop 15% + re-encode B"   "$SOURCE_B"  B  "$(crop_pct 15),scale=iw:ih"  "$(h264 23)"

# ── Session 009: Crop + codec variety ─────────────────────────────────────────

echo "[ Session 009 — Crop + codec ]"
run_test "crop 10% H.265 A"         "$SOURCE_A"  A  "$(crop_pct 10)"  "$(h265 28)"
run_test "crop 10% H.265 B"         "$SOURCE_B"  B  "$(crop_pct 10)"  "$(h265 28)"
run_test "crop 10% VP9 A"           "$SOURCE_A"  A  "$(crop_pct 10)"  "$(vp9 28)"
run_test "crop 10% VP9 B"           "$SOURCE_B"  B  "$(crop_pct 10)"  "$(vp9 28)"

# ── Session 009: Crop + downscale (combined attack) ───────────────────────────

echo "[ Session 009 — Crop + downscale ]"
run_test "crop 10% + scale 720p A"  "$SOURCE_A"  A  "$(crop_pct 10),scale=1280:720"  "$(h264 23)"
run_test "crop 10% + scale 720p B"  "$SOURCE_B"  B  "$(crop_pct 10),scale=1280:720"  "$(h264 23)"
run_test "crop 10% + scale 480p A"  "$SOURCE_A"  A  "$(crop_pct 10),scale=854:480"   "$(h264 23)"
run_test "crop 10% + scale 480p B"  "$SOURCE_B"  B  "$(crop_pct 10),scale=854:480"   "$(h264 23)"

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "Results:"
echo ""
for r in "${RESULTS[@]}"; do
    echo "$r"
done

ACTUAL=$(( PASS + FAIL ))
echo ""
echo "──────────────────────────────────────────────────────"
echo "  Passed : $PASS / $ACTUAL"
echo "  Failed : $FAIL / $ACTUAL"
echo "──────────────────────────────────────────────────────"
echo ""

if [[ $FAIL -gt 0 ]]; then
    echo "  ✗ Some tests failed."
    exit 1
else
    echo "  ✓ All tests passed."
    exit 0
fi
