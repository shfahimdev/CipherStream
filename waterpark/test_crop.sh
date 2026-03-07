#!/usr/bin/env bash
# CipherStream — Crop Robustness Test
# test_crop.sh
#
# Tests watermark detection across a matrix of crop scenarios and re-encode
# conditions. Verifies that the phase-aware detector recovers the correct
# variant regardless of how much has been cropped from the edges.
#
# Uses test_A.mp4 and test_B.mp4 as inputs — these must already exist.
# Run generate_test_variants.sh first if they don't.
#
# Usage:
#   ./test_crop.sh
#
# Output:
#   Prints pass/fail for each scenario.
#   Exits 0 if all pass, 1 if any fail.
#
# Intermediates are written to ./crop_test_tmp/ and cleaned up on exit.

set -euo pipefail

DETECTOR="detect_variant.py"
TMP_DIR="crop_test_tmp"
PASS=0
FAIL=0
RESULTS=()

# ── Cleanup ────────────────────────────────────────────────────────────────────

cleanup() {
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$TMP_DIR"

# ── Sanity checks ──────────────────────────────────────────────────────────────

for f in test_A.mp4 test_B.mp4; do
    if [[ ! -f "$f" ]]; then
        echo "Error: $f not found. Run generate_test_variants.sh first."
        exit 1
    fi
done

if [[ ! -f "$DETECTOR" ]]; then
    echo "Error: $DETECTOR not found."
    exit 1
fi

# ── Helpers ────────────────────────────────────────────────────────────────────

# run_test <label> <input_file> <expected_variant> <ffmpeg_filter>
#
# Applies ffmpeg_filter to input_file, runs the detector, checks the result.
run_test() {
    local label="$1"
    local input="$2"
    local expected="$3"
    local vf="$4"

    local slug
    slug=$(echo "$label" | tr ' /:' '_' | tr -s '_')
    local out="$TMP_DIR/${slug}.mp4"

    # Apply the filter (or just copy if filter is empty)
    if [[ -z "$vf" ]]; then
        ffmpeg -y -i "$input" -c copy "$out" -loglevel error
    else
        ffmpeg -y -i "$input" -vf "$vf" \
            -c:v libx264 -crf 23 -preset fast \
            -c:a copy "$out" -loglevel error
    fi

    # Run detector — suppress per-frame output, capture just the variant line
    local detected
    detected=$(python3 "$DETECTOR" "$out" 2>/dev/null \
        | grep '● VARIANT' | awk '{print $NF}')

    if [[ "$detected" == "$expected" ]]; then
        PASS=$(( PASS + 1 ))
        RESULTS+=( "  ✅  $label  →  $detected" )
    else
        FAIL=$(( FAIL + 1 ))
        RESULTS+=( "  ❌  $label  →  got '$detected', expected '$expected'" )
    fi
}

# crop_pct <percent>
# Returns an ffmpeg crop filter that removes <percent>% from the right/bottom edges.
# Anchored at top-left (x=0, y=0) — equivalent to a pirate cropping
# visible branding from the edges of a screen recording.
# Uses ffmpeg expression arithmetic — no bc needed.
crop_pct() {
    local pct="$1"
    # Remove pct% from each side: new_w = iw * (100 - 2*pct) / 100
    local factor=$(( 100 - 2 * pct ))
    echo "crop=iw*${factor}/100:ih*${factor}/100:0:0"
}

# ── Test matrix ────────────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════"
echo "  CipherStream — Crop Robustness Test"
echo "══════════════════════════════════════════════════════"
echo ""
echo "  Running $(( $(echo "
baseline_A
baseline_B
crop_5_A
crop_5_B
crop_10_A
crop_10_B
crop_15_A
crop_15_B
crop_20_A
crop_20_B
crop_5_reenc_A
crop_5_reenc_B
crop_10_reenc_A
crop_10_reenc_B
crop_15_reenc_A
crop_15_reenc_B
" | grep -c .) )) scenarios..."
echo ""

# Baseline — no crop, verify detector still works
run_test "baseline A"                  test_A.mp4  A  ""
run_test "baseline B"                  test_B.mp4  B  ""

# Crop only — no re-encode after crop
run_test "crop  5% A"                  test_A.mp4  A  "$(crop_pct 5)"
run_test "crop  5% B"                  test_B.mp4  B  "$(crop_pct 5)"
run_test "crop 10% A"                  test_A.mp4  A  "$(crop_pct 10)"
run_test "crop 10% B"                  test_B.mp4  B  "$(crop_pct 10)"
run_test "crop 15% A"                  test_A.mp4  A  "$(crop_pct 15)"
run_test "crop 15% B"                  test_B.mp4  B  "$(crop_pct 15)"
run_test "crop 20% A"                  test_A.mp4  A  "$(crop_pct 20)"
run_test "crop 20% B"                  test_B.mp4  B  "$(crop_pct 20)"

# Crop + re-encode (two-generation pipeline — the original failure case)
run_test "crop  5% + re-encode A"      test_A.mp4  A  "$(crop_pct 5),scale=iw:ih"
run_test "crop  5% + re-encode B"      test_B.mp4  B  "$(crop_pct 5),scale=iw:ih"
run_test "crop 10% + re-encode A"      test_A.mp4  A  "$(crop_pct 10),scale=iw:ih"
run_test "crop 10% + re-encode B"      test_B.mp4  B  "$(crop_pct 10),scale=iw:ih"
run_test "crop 15% + re-encode A"      test_A.mp4  A  "$(crop_pct 15),scale=iw:ih"
run_test "crop 15% + re-encode B"      test_B.mp4  B  "$(crop_pct 15),scale=iw:ih"

# ── Summary ────────────────────────────────────────────────────────────────────

echo "Results:"
echo ""
for r in "${RESULTS[@]}"; do
    echo "$r"
done

echo ""
echo "──────────────────────────────────────────────────────"
echo "  Passed: $PASS"
echo "  Failed: $FAIL"
echo "──────────────────────────────────────────────────────"
echo ""

if [[ $FAIL -gt 0 ]]; then
    echo "  ✗ Some tests failed."
    exit 1
else
    echo "  ✓ All tests passed."
    exit 0
fi
