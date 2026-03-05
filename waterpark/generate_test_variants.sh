#!/usr/bin/env bash
# CipherStream — Watermark Signal Test
# Generates A and B variants from a plain MP4 for signal verification.
#
# Usage:
#   ./generate_test_variants.sh input.mp4
#
# Output:
#   test_A.mp4  — sine wave pattern added   (+3 luma)
#   test_B.mp4  — sine wave pattern inverted (-3 luma)
#
# These are unencrypted. For signal testing only — not for production use.

set -euo pipefail

INPUT="${1:-input.mp4}"

if [[ ! -f "$INPUT" ]]; then
    echo "Error: file not found: $INPUT"
    echo "Usage: $0 input.mp4"
    exit 1
fi

# Sine wave parameters — must match detect_variant.py exactly.
# Period of 8px matches the DCT block size, placing the signal in a
# low-frequency AC coefficient the codec preserves under recompression.
# Magnitude of 3 luma values is invisible at normal viewing distance.
FILTER_A="geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"
FILTER_B="geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'"

echo "[watermark-test] Input:  $INPUT"
echo "[watermark-test] Generating variant A (pattern +3)..."

ffmpeg -y -i "$INPUT" \
    -vf "$FILTER_A" \
    -c:v libx264 -crf 18 -preset fast \
    -c:a copy \
    test_A.mp4 \
    -loglevel error

echo "[watermark-test] Generating variant B (pattern -3)..."

ffmpeg -y -i "$INPUT" \
    -vf "$FILTER_B" \
    -c:v libx264 -crf 18 -preset fast \
    -c:a copy \
    test_B.mp4 \
    -loglevel error

echo "[watermark-test] Done."
echo ""
echo "  test_A.mp4  — variant A (positive correlation)"
echo "  test_B.mp4  — variant B (negative correlation)"
echo ""
echo "Now run:  python3 detect_variant.py test_A.mp4"
echo "          python3 detect_variant.py test_B.mp4"
