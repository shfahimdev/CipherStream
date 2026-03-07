#!/usr/bin/env python3
"""
CipherStream — Watermark Signal Detector
detect_variant.py

Reads an unknown video file and determines whether it is an A or B
watermark variant by correlating extracted frames against the known
sine wave pattern.

Phase-aware: works correctly on cropped copies by exhaustively searching
all phase offsets within one sine half-period. Crop does not break detection.

Usage:
    python3 detect_variant.py <video_file>

Example:
    python3 detect_variant.py test_A.mp4
    python3 detect_variant.py cropped_A_10pct.mp4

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

SINE_PERIOD      = 8       # pixels at original resolution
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

def find_best_phase(frame_path):
    """
    Find the (T, dx, dy) triple that maximises the absolute correlation
    for a single frame. Used to lock in the phase before scoring all frames.

    Searches within a T×T window (one half-period per axis). A 2T window
    spans a full sine period and contains both a positive and negative peak,
    causing argmax(abs) to land on either arbitrarily — which inverts the
    sign of the locked phase and misclassifies cropped B variants. A T window
    contains only one sign of peak, so the lock is unambiguous.
    """
    img   = Image.open(frame_path).convert('L')
    frame = np.array(img, dtype=np.float64)
    h, w  = frame.shape

    x = np.arange(w, dtype=np.float64)
    y = np.arange(h, dtype=np.float64)
    X, Y = np.meshgrid(x, y)

    period_fixed  = float(SINE_PERIOD)
    period_scaled = SINE_PERIOD * (w / ORIGINAL_WIDTH)
    candidates    = sorted({period_fixed, period_scaled})

    F = np.fft.fft2(frame)

    best_abs    = -1
    best_T      = period_fixed
    best_dx     = 0
    best_dy     = 0

    for T in candidates:
        ref   = np.sin(X * math.pi / T) * np.sin(Y * math.pi / T)
        R     = np.fft.fft2(ref, s=frame.shape)
        xcorr = np.fft.ifft2(F * np.conj(R)).real

        # Search within T×T (one half-period per axis).
        # A 2T window spans a full period and contains both positive and
        # negative peaks — argmax(abs) is then ambiguous and can lock to
        # the alias, inverting the phase for all subsequent frames.
        win_size = max(1, round(T))
        window   = xcorr[:win_size, :win_size]

        flat_idx = np.argmax(np.abs(window))
        dy, dx   = np.unravel_index(flat_idx, window.shape)
        val      = float(window.flat[flat_idx])

        if abs(val) > best_abs:
            best_abs = abs(val)
            best_T   = T
            best_dx  = int(dx)
            best_dy  = int(dy)

    return best_T, best_dx, best_dy


def score_frame(frame_path, T, dx, dy):
    """
    Score a single frame at a fixed (T, dx, dy). Returns the correlation value.
    Positive → A, negative → B.
    """
    img   = Image.open(frame_path).convert('L')
    frame = np.array(img, dtype=np.float64)
    h, w  = frame.shape

    x = np.arange(w, dtype=np.float64) + dx
    y = np.arange(h, dtype=np.float64) + dy
    X, Y = np.meshgrid(x, y)
    ref  = np.sin(X * math.pi / T) * np.sin(Y * math.pi / T)
    return float(np.sum(frame * ref)), w, h


# ── Main ───────────────────────────────────────────────────────────────────────

def detect(video_path, verbose=True):
    """
    Detect the watermark variant in a video file.
    Returns 'A' or 'B'.
    verbose=False suppresses per-frame output (for use in identify.py).

    Two-pass approach:
      Pass 1 — extract all frames, find the (T, dx, dy) with the strongest
               absolute correlation across all frames. The crop offset is
               fixed for the entire video, so the strongest frame gives the
               most reliable phase.
      Pass 2 — re-score every frame at the locked (T, dx, dy). All frames
               now vote coherently — content noise cannot flip individual frames.
    """
    duration = get_video_duration(video_path)
    if duration is None:
        print(f"Error: could not read duration from {video_path}")
        sys.exit(1)

    margin     = min(1.0, duration * 0.05)
    usable     = duration - 2 * margin
    step       = usable / (FRAMES_TO_SAMPLE + 1)
    timestamps = [margin + step * (i + 1) for i in range(FRAMES_TO_SAMPLE)]

    best_T   = float(SINE_PERIOD)
    best_dx  = 0
    best_dy  = 0
    best_abs = -1
    saved    = []   # (index, timestamp, stable_path)

    with tempfile.TemporaryDirectory() as tmpdir:
        # Pass 1: extract frames, find best phase
        for i, ts in enumerate(timestamps):
            fp = os.path.join(tmpdir, f'frame_{i:03d}.png')
            if not extract_frame(video_path, ts, fp):
                if verbose:
                    print(f"  [warn] frame extraction failed at t={ts:.2f}s — skipping")
                continue

            T, dx, dy = find_best_phase(fp)
            corr, _, _ = score_frame(fp, T, dx, dy)

            if abs(corr) > best_abs:
                best_abs = abs(corr)
                best_T, best_dx, best_dy = T, dx, dy

            stable = os.path.join(tmpdir, f'stable_{i:03d}.png')
            os.rename(fp, stable)
            saved.append((i, ts, stable))

        # Pass 2: score all frames at locked phase
        correlations = []
        frame_size   = None

        for i, ts, fp in saved:
            corr, w, h = score_frame(fp, best_T, best_dx, best_dy)
            correlations.append(corr)
            if frame_size is None:
                frame_size = (w, h)
            if verbose:
                sign = '+' if corr > 0 else '-'
                print(f"  frame {i+1:2d}  t={ts:6.2f}s  corr={corr:+.2e}  phase=({best_dx},{best_dy})  → {sign}")

    if not correlations:
        print("Error: no frames could be extracted.")
        sys.exit(1)

    avg     = sum(correlations) / len(correlations)
    variant = 'A' if avg > 0 else 'B'

    if verbose:
        w, h = frame_size if frame_size else (0, 0)

        print()
        print(f"  frames sampled : {len(correlations)}")
        print(f"  frame size     : {w}×{h}")
        print(f"  period         : {best_T:.2f}px  (original: {SINE_PERIOD}px @ {ORIGINAL_WIDTH}px wide)")
        print(f"  locked phase   : dx={best_dx}, dy={best_dy}")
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

    print(f"[watermark] Analyzing: {video_path}")
    print()

    detect(video_path)


if __name__ == '__main__':
    main()
