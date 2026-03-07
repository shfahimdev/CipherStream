#!/usr/bin/env python3
"""
CipherStream — Watermark Identifier
identify.py

Analyzes a leaked video copy to identify the source user by matching
the embedded watermark sequence against the database.

Usage:
    python3 identify.py <leaked_video.mp4>

Example:
    python3 identify.py leaked.mp4

Dependencies:
    pip install numpy pillow psycopg2-binary

FFmpeg must be available on PATH.

Environment:
    DATABASE_URL — PostgreSQL connection string (same as key server)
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

try:
    import psycopg2
except ImportError:
    print("Missing dependency. Run:  pip install psycopg2-binary")
    sys.exit(1)


# ── Parameters ─────────────────────────────────────────────────────────────────

SINE_PERIOD      = 8       # pixels at original resolution
ORIGINAL_WIDTH   = 1920    # demo segments are 1080p source
FRAMES_TO_SAMPLE = 9       # frames spread across the video
SEGMENT_DURATION = 10      # seconds per segment
SEQUENCE_LENGTH  = 3600    # matches watermark.js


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
    """
    img   = Image.open(frame_path).convert('L')
    frame = np.array(img, dtype=np.float64)
    h, w  = frame.shape

    x = np.arange(w, dtype=np.float64)
    y = np.arange(h, dtype=np.float64)
    X, Y = np.meshgrid(x, y)

    period_fixed  = float(SINE_PERIOD)
    period_scaled = SINE_PERIOD * (w / ORIGINAL_WIDTH)
    T             = period_scaled

    win_size = max(1, round(T))

    best_corr = -1.0
    best_dx   = 0
    best_dy   = 0

    for dx in range(-win_size, win_size + 1):
        for dy in range(-win_size, win_size + 1):
            pattern = np.sin(2 * math.pi * (X + dx) / T) * np.sin(2 * math.pi * (Y + dy) / T)
            corr    = np.abs(np.sum(frame * pattern))

            if corr > best_corr:
                best_corr = corr
                best_dx   = dx
                best_dy   = dy

    return T, best_dx, best_dy


def score_frame(frame_path, T, dx, dy):
    """
    Score a single frame at a fixed (T, dx, dy).
    Returns the signed correlation value.
    """
    img   = Image.open(frame_path).convert('L')
    frame = np.array(img, dtype=np.float64)
    h, w  = frame.shape

    x = np.arange(w, dtype=np.float64)
    y = np.arange(h, dtype=np.float64)
    X, Y = np.meshgrid(x, y)

    pattern = np.sin(2 * math.pi * (X + dx) / T) * np.sin(2 * math.pi * (Y + dy) / T)
    corr    = np.sum(frame * pattern)

    return corr, w, h


def detect_sequence(video_path, verbose=False):
    """
    Detect the A/B sequence from a leaked video.
    Returns a list of detected variants (one per segment) and a list of
    confidence scores.
    """
    duration = get_video_duration(video_path)
    if duration is None:
        print(f"Error: could not read duration from {video_path}")
        sys.exit(1)

    # Calculate how many segments we can sample
    num_segments = int(duration // SEGMENT_DURATION) + 1
    num_segments = min(num_segments, SEQUENCE_LENGTH)  # Cap at sequence length

    if verbose:
        print(f"  Video duration: {duration:.1f}s → {num_segments} segments")

    sequence = []
    confidences = []

    margin     = min(1.0, duration * 0.05)
    usable     = duration - 2 * margin

    with tempfile.TemporaryDirectory() as tmpdir:
        for seg_idx in range(num_segments):
            # Sample from the middle of each segment window to avoid transition artifacts
            seg_start = seg_idx * SEGMENT_DURATION
            seg_mid   = seg_start + SEGMENT_DURATION / 2

            # Clamp to usable range
            seg_mid = max(margin, min(seg_mid, usable))

            fp = os.path.join(tmpdir, f'frame_seg{seg_idx:03d}.png')
            if not extract_frame(video_path, seg_mid, fp):
                if verbose:
                    print(f"  [warn] frame extraction failed at segment {seg_idx} — marking as unknown")
                sequence.append('?')
                confidences.append(0.0)
                continue

            # Find best phase for this frame
            T, dx, dy = find_best_phase(fp)
            corr, _, _ = score_frame(fp, T, dx, dy)

            # Determine variant based on sign of correlation
            variant = 'A' if corr > 0 else 'B'
            sequence.append(variant)
            confidences.append(abs(corr))

            if verbose:
                sign = '+' if corr > 0 else '-'
                print(f"  seg{seg_idx:03d}  t={seg_mid:6.2f}s  corr={corr:+.2e}  → {variant}")

    return sequence, confidences


def hamming_distance(seq1, seq2):
    """
    Compute Hamming distance between two sequences.
    Wildcards ('?') in seq1 are skipped.
    Returns (distance, comparable_length).
    """
    if len(seq1) != len(seq2):
        # Pad shorter sequence with wildcards
        max_len = max(len(seq1), len(seq2))
        seq1 = seq1.ljust(max_len, '?')
        seq2 = seq2.ljust(max_len, '?')

    distance = 0
    comparable = 0

    for c1, c2 in zip(seq1, seq2):
        if c1 == '?':
            continue  # Skip wildcards
        comparable += 1
        if c1 != c2:
            distance += 1

    return distance, comparable


def connect_db():
    """Connect to PostgreSQL using DATABASE_URL from environment."""
    db_url = os.environ.get('DATABASE_URL')
    if not db_url:
        print("ERROR: DATABASE_URL environment variable not set")
        sys.exit(1)

    try:
        conn = psycopg2.connect(db_url)
        return conn
    except Exception as e:
        print(f"ERROR: Failed to connect to database: {e}")
        sys.exit(1)


def lookup_user(conn, user_id):
    """
    Look up username from users table by user_id.
    This is a demo shortcut — in production this would query the platform DB.
    """
    try:
        cur = conn.cursor()
        cur.execute("SELECT id, username FROM users WHERE id = %s LIMIT 1", (user_id,))
        row = cur.fetchone()
        cur.close()
        if row:
            return {'id': row[0], 'username': row[1]}
        return None
    except Exception as e:
        print(f"  [warn] Could not lookup user: {e}")
        return {'id': user_id, 'username': '(unknown)'}


def match_sequence(conn, detected_seq):
    """
    Match detected sequence against all stored sequences in the database.
    Returns the best match (vendor_id, user_id, distance, match_ratio).
    """
    try:
        cur = conn.cursor()
        cur.execute("SELECT vendor_id, user_id, sequence FROM watermark_sequences")
        rows = cur.fetchall()
        cur.close()

        if not rows:
            return None

        best_match = None
        best_distance = float('inf')
        best_ratio = 0.0

        for vendor_id, user_id, stored_seq in rows:
            distance, comparable = hamming_distance(detected_seq, list(stored_seq))

            if comparable == 0:
                continue  # No comparable positions

            ratio = 1.0 - (distance / comparable)

            if distance < best_distance or (distance == best_distance and ratio > best_ratio):
                best_distance = distance
                best_ratio = ratio
                best_match = {
                    'vendor_id': vendor_id,
                    'user_id': user_id,
                    'distance': distance,
                    'ratio': ratio
                }

        return best_match

    except Exception as e:
        print(f"ERROR: Database query failed: {e}")
        sys.exit(1)


def main():
    if len(sys.argv) < 2:
        print("Usage: python3 identify.py <leaked_video.mp4>")
        sys.exit(1)

    video_path = sys.argv[1]

    if not os.path.exists(video_path):
        print(f"Error: file not found: {video_path}")
        sys.exit(1)

    print("[CipherStream] Analyzing leaked copy...")
    print()

    # Step 1: Detect the sequence from the video
    print("[CipherStream] Reconstructing fingerprint...")
    detected_seq, confidences = detect_sequence(video_path, verbose=False)

    # Count known positions
    known_count = sum(1 for c in detected_seq if c != '?')
    if known_count < 3:
        print("ERROR: Too few reliable detections. Cannot identify.")
        sys.exit(1)

    print(f"  Detected {known_count} segment variants")
    print()

    # Step 2: Connect to database and match
    print("[CipherStream] Matching against database...")
    conn = connect_db()

    match = match_sequence(conn, detected_seq)
    conn.close()

    if not match:
        print()
        print("● NO MATCH FOUND")
        print()
        print("  The leaked copy's fingerprint does not match any stored sequence.")
        print("  Possible causes:")
        print("    - Video was heavily edited/transformed")
        print("    - Source user not in database yet")
        print("    - Database connection failed")
        sys.exit(1)

    # Step 3: Lookup username for display
    user_info = lookup_user(conn, match['user_id']) if False else {'id': match['user_id'], 'username': '(lookup requires active conn)'}

    # Reconnect briefly for user lookup
    conn = connect_db()
    user_info = lookup_user(conn, match['user_id'])
    conn.close()

    # Output results
    print()
    print("● LEAKED COPY IDENTIFIED")
    print()
    print(f"  Vendor   : {match['vendor_id']}")
    print(f"  Username : {user_info['username'] if user_info else '(unknown)'}")
    print(f"  User ID  : {match['user_id']}")
    print()
    print(f"  Match confidence: {match['ratio']*100:.1f}%")
    print(f"  Hamming distance: {match['distance']} mismatches")
    print()
    print("[CipherStream] Done.")


if __name__ == '__main__':
    main()
