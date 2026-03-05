#!/usr/bin/env python3
"""
CipherStream — Watermark Signal Detector
detect_variant.py

Reads an unknown video file and determines whether it is an A or B
watermark variant by correlating extracted frames against the known
sine wave pattern.

Usage:
    python3 detect_variant.py <video_file>

Example:
    python3 detect_variant.py test_A.mp4
    python3 detect_variant.py test_B.mp4

Dependencies:
    pip install numpy pillow

FFmpeg must be available on PATH.
"""

import sys
import os
import math
import subprocess
import tempfile

try:
    import numpy as np
    from PIL import Image
except ImportError:
    print("Missing dependencies. Run:  pip install numpy pillow")
    sys.exit(1)


# ── Parameters — must match generate_test_variants.sh exactly ─────────────────

SINE_PERIOD      = 8       # pixels at original 1080p resolution
ORIGINAL_WIDTH   = 1280    # reference width the watermark was generated at
FRAMES_TO_SAMPLE = 9       # frames spread across the video; more = more confident


# ── Frame extraction ───────────────────────────────────────────────────────────

def get_video_duration(video_path):
    """Return video duration in seconds using ffprobe."""
    result = subprocess.run([
        'ffprobe', '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        video_path
    ], capture_output=True, text=True)

    try:
        return float(result.stdout.strip())
    except ValueError:
        return None


def extract_frame(video_path, timestamp, output_path):
    """Extract a single frame at the given timestamp (seconds) as a PNG."""
    result = subprocess.run([
        'ffmpeg', '-ss', str(timestamp),
        '-i', video_path,
        '-vframes', '1',
        '-q:v', '2',
        output_path,
        '-loglevel', 'error', '-y'
    ], capture_output=True)

    return result.returncode == 0 and os.path.exists(output_path)


# ── Correlation ────────────────────────────────────────────────────────────────

def build_pattern(width, height):
    """
    Build the reference sine wave pattern for a given frame size.

    The sine wave period is scaled proportionally to the frame width so that
    detection works correctly on downscaled copies (e.g. 720p, 480p).
    The watermark was generated at ORIGINAL_WIDTH with period SINE_PERIOD —
    at any other width, the effective period is SINE_PERIOD * (width / ORIGINAL_WIDTH).
    """
    scaled_period = SINE_PERIOD * (width / ORIGINAL_WIDTH)
    x = np.arange(width,  dtype=np.float64)
    y = np.arange(height, dtype=np.float64)
    X, Y = np.meshgrid(x, y)
    pattern = np.sin(X * math.pi / scaled_period) * np.sin(Y * math.pi / scaled_period)
    return pattern


def correlate_frame(frame_path):
    """
    Load a frame and return its correlation against the sine wave pattern.

    Positive  → frame resembles the A pattern (signal added).
    Negative  → frame resembles the B pattern (signal subtracted).

    Returns (correlation_value, frame_width, frame_height) or None on failure.
    """
    img   = Image.open(frame_path).convert('L')   # luma channel only
    frame = np.array(img, dtype=np.float64)
    h, w  = frame.shape

    pattern     = build_pattern(w, h)
    correlation = float(np.sum(frame * pattern))

    return correlation, w, h


# ── Main ───────────────────────────────────────────────────────────────────────

def detect(video_path):
    duration = get_video_duration(video_path)
    if duration is None:
        print(f"Error: could not read duration from {video_path}")
        sys.exit(1)

    # Spread sample timestamps evenly across the video,
    # avoiding the very start and end (often black frames or credits).
    margin    = min(1.0, duration * 0.05)
    usable    = duration - 2 * margin
    step      = usable / (FRAMES_TO_SAMPLE + 1)
    timestamps = [margin + step * (i + 1) for i in range(FRAMES_TO_SAMPLE)]

    correlations = []
    frame_size   = None

    with tempfile.TemporaryDirectory() as tmpdir:
        for i, ts in enumerate(timestamps):
            frame_path = os.path.join(tmpdir, f'frame_{i:03d}.png')

            ok = extract_frame(video_path, ts, frame_path)
            if not ok:
                print(f"  [warn] frame extraction failed at t={ts:.2f}s — skipping")
                continue

            corr, w, h = correlate_frame(frame_path)
            correlations.append(corr)

            if frame_size is None:
                frame_size = (w, h)

            sign = '+' if corr > 0 else '-'
            print(f"  frame {i+1:2d}  t={ts:6.2f}s  correlation={corr:+.2e}  → {sign}")

    if not correlations:
        print("Error: no frames could be extracted.")
        sys.exit(1)

    avg = sum(correlations) / len(correlations)
    variant = 'A' if avg > 0 else 'B'

    w, h = frame_size if frame_size else (0, 0)
    scaled_period = SINE_PERIOD * (w / ORIGINAL_WIDTH) if w else SINE_PERIOD

    print()
    print(f"  frames sampled : {len(correlations)}")
    print(f"  frame size     : {w}×{h}")
    print(f"  scaled period  : {scaled_period:.2f}px (original: {SINE_PERIOD}px at {ORIGINAL_WIDTH}px wide)")
    print(f"  avg correlation: {avg:+.2e}")
    print(f"  A votes        : {sum(1 for c in correlations if c > 0)}")
    print(f"  B votes        : {sum(1 for c in correlations if c < 0)}")
    print()
    print(f"  ● VARIANT: {variant}")

    return variant


def main():
    if len(sys.argv) < 2:
        print("Usage: python3 detect_variant.py <video_file>")
        sys.exit(1)

    video_path = sys.argv[1]

    if not os.path.exists(video_path):
        print(f"Error: file not found: {video_path}")
        sys.exit(1)

    print(f"[watermark-test] Analyzing: {video_path}")
    print()

    detect(video_path)


if __name__ == '__main__':
    main()
