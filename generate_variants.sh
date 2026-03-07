#!/bin/bash
# CipherStream — Phase 4: Generate Watermark Variants
# generate_variants.sh
#
# Generates A/B watermark variants from waterpark/input.mp4.
# Output layout:
#   videos/sample/variants/A/seg000.ts ... seg011.ts
#   videos/sample/variants/B/seg000.ts ... seg011.ts
#
# Each variant is encrypted with the same AES-128 key from videos/sample/enc.key
# and uses the same keyinfo URI as the original segments.
#
# Usage: ./generate_variants.sh
# Run once manually for the demo. Not integrated into rotate.sh.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT_MP4="$SCRIPT_DIR/waterpark/input.mp4"
OUTPUT_BASE="$SCRIPT_DIR/videos/sample/variants"
KEY_FILE="$SCRIPT_DIR/videos/sample/enc.key"
KEYINFO_FILE="$SCRIPT_DIR/videos/sample/enc.keyinfo"
SEGMENT_DURATION=10
TOTAL_SEGMENTS=12

echo "[CipherStream] Generating watermark variants..."

# Verify input exists
if [ ! -f "$INPUT_MP4" ]; then
    echo "ERROR: Input file not found: $INPUT_MP4"
    exit 1
fi

# Verify key files exist
if [ ! -f "$KEY_FILE" ] || [ ! -f "$KEYINFO_FILE" ]; then
    echo "ERROR: Key files not found. Run rotate.sh first or ensure enc.key/enc.keyinfo exist."
    exit 1
fi

# Create output directories
mkdir -p "$OUTPUT_BASE/A"
mkdir -p "$OUTPUT_BASE/B"

# Clean any existing variants
rm -f "$OUTPUT_BASE/A/"*.ts
rm -f "$OUTPUT_BASE/B/"*.ts

echo "[CipherStream] Encoding Variant A (luma +3 sine pattern)..."
ffmpeg -y -i "$INPUT_MP4" \
    -vf "geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'" \
    -c:v libx264 -preset fast -crf 18 \
    -c:a aac -b:a 128k \
    -f hls \
    -hls_time $SEGMENT_DURATION \
    -hls_list_size 0 \
    -hls_segment_filename "$OUTPUT_BASE/A/seg%03d.ts" \
    -hls_key_info_file "$KEYINFO_FILE" \
    "$OUTPUT_BASE/A/index.m3u8" \
    > /dev/null 2>&1

echo "[CipherStream] Encoding Variant B (luma -3 sine pattern)..."
ffmpeg -y -i "$INPUT_MP4" \
    -vf "geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)':cb='cb(X,Y)':cr='cr(X,Y)'" \
    -c:v libx264 -preset fast -crf 18 \
    -c:a aac -b:a 128k \
    -f hls \
    -hls_time $SEGMENT_DURATION \
    -hls_list_size 0 \
    -hls_segment_filename "$OUTPUT_BASE/B/seg%03d.ts" \
    -hls_key_info_file "$KEYINFO_FILE" \
    "$OUTPUT_BASE/B/index.m3u8" \
    > /dev/null 2>&1

# Count generated segments
COUNT_A=$(ls -1 "$OUTPUT_BASE/A/"*.ts 2>/dev/null | wc -l)
COUNT_B=$(ls -1 "$OUTPUT_BASE/B/"*.ts 2>/dev/null | wc -l)

echo "[CipherStream] Generated $COUNT_A segments for Variant A"
echo "[CipherStream] Generated $COUNT_B segments for Variant B"
echo "[CipherStream] Done."
