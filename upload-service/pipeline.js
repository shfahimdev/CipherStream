'use strict';

// ─── CipherStream — FFmpeg Pipeline ──────────────────────────────────────────
//
// 4-pass pipeline per upload:
//   Pass 1 — Watermark variant A  (lum + 3*sin*sin)   →  0%–25%
//   Pass 2 — Watermark variant B  (lum - 3*sin*sin)   → 25%–50%
//   Pass 3 — Segment + encrypt A                      → 50%–75%
//   Pass 4 — Segment + encrypt B                      → 75%–100%
//
// Progress is derived by parsing `out_time=HH:MM:SS.ms` from FFmpeg's
// `-progress pipe:2` output and mapped onto the pass's percentage slice.
// ─────────────────────────────────────────────────────────────────────────────

const { spawn }  = require('child_process');
const path       = require('path');
const fs         = require('fs');
const storage    = require('./storage');

const VIDEOS_PATH     = process.env.VIDEOS_PATH     || '/videos';
const MASTER_KEY_PATH = process.env.MASTER_KEY_PATH || '/videos/masterkey.bin';

// ─── Public API ───────────────────────────────────────────────────────────────

async function run({ tmpFilePath, vendor, course, video, jobId }, onProgress) {
  const safeVendor = sanitise(vendor);
  const safeCourse = sanitise(course);
  const safeVideo  = sanitise(video);

  const outputBase  = path.join(VIDEOS_PATH, safeVendor, safeCourse, safeVideo);
  const variantADir = path.join(outputBase, 'variantA');
  const variantBDir = path.join(outputBase, 'variantB');
  const tmpDir      = path.dirname(tmpFilePath);

  const rawA = path.join(tmpDir, `raw_A_${jobId}.mp4`);
  const rawB = path.join(tmpDir, `raw_B_${jobId}.mp4`);

  await storage.ensureDir(variantADir);
  await storage.ensureDir(variantBDir);

  const keyinfoPath    = path.join(tmpDir, `enc_${jobId}.keyinfo`);
  const keyinfoContent = [`http://keyserver:3000/key`, MASTER_KEY_PATH, ''].join('\n');
  fs.writeFileSync(keyinfoPath, keyinfoContent);

  // Verify masterkey.bin is readable before starting
  try {
    fs.accessSync(MASTER_KEY_PATH, fs.constants.R_OK);
    const keySize = fs.statSync(MASTER_KEY_PATH).size;
    console.log(`[pipeline] masterkey.bin OK, size=${keySize}`);
  } catch (err) {
    throw new Error(`Cannot read masterkey.bin at ${MASTER_KEY_PATH}: ${err.message}`);
  }

  const totalSeconds = await probe(tmpFilePath);
  console.log(`[pipeline] job=${jobId} duration=${totalSeconds}s input=${tmpFilePath}`);

  try {
    console.log(`[pipeline] Pass 1 — watermark A`);
    await ffmpeg(
      ['-i', tmpFilePath,
       '-vf', "geq=lum='lum(X,Y)+3*sin(X*3.14159/8)*sin(Y*3.14159/8)'",
       '-progress', 'pipe:2', '-y', rawA],
      totalSeconds,
      (pct) => onProgress({ stage: 'watermarking_a', percent: Math.round(pct * 25) })
    );

    console.log(`[pipeline] Pass 2 — watermark B`);
    await ffmpeg(
      ['-i', tmpFilePath,
       '-vf', "geq=lum='lum(X,Y)-3*sin(X*3.14159/8)*sin(Y*3.14159/8)'",
       '-progress', 'pipe:2', '-y', rawB],
      totalSeconds,
      (pct) => onProgress({ stage: 'watermarking_b', percent: 25 + Math.round(pct * 25) })
    );

    console.log(`[pipeline] Pass 3 — segment+encrypt A`);
    await ffmpeg(
      ['-i', rawA, '-c', 'copy',
       '-hls_time', '10',
       '-hls_key_info_file', keyinfoPath,
       '-hls_segment_filename', path.join(variantADir, 'seg%03d.ts'),
       '-hls_flags', 'independent_segments',
       '-progress', 'pipe:2', '-y', path.join(variantADir, 'index.m3u8')],
      totalSeconds,
      (pct) => onProgress({ stage: 'segmenting_a', percent: 50 + Math.round(pct * 25) })
    );

    console.log(`[pipeline] Pass 4 — segment+encrypt B`);
    await ffmpeg(
      ['-i', rawB, '-c', 'copy',
       '-hls_time', '10',
       '-hls_key_info_file', keyinfoPath,
       '-hls_segment_filename', path.join(variantBDir, 'seg%03d.ts'),
       '-hls_flags', 'independent_segments',
       '-progress', 'pipe:2', '-y', path.join(variantBDir, 'index.m3u8')],
      totalSeconds,
      (pct) => onProgress({ stage: 'segmenting_b', percent: 75 + Math.round(pct * 25) })
    );

    onProgress({ stage: 'done', percent: 100 });
    console.log(`[pipeline] job=${jobId} complete`);
  } finally {
    for (const f of [tmpFilePath, rawA, rawB, keyinfoPath]) {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

// ─── ffprobe ──────────────────────────────────────────────────────────────────

function probe(filePath) {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('close', () => {
      const secs = parseFloat(out.trim());
      resolve(isFinite(secs) ? secs : 0);
    });
    proc.on('error', () => resolve(0));
  });
}

// ─── ffmpeg single pass ───────────────────────────────────────────────────────

function ffmpeg(args, totalSeconds, onPct) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });

    let stderrBuf = '';
    let allStderr = '';

    proc.stderr.on('data', (chunk) => {
      const text  = chunk.toString();
      allStderr  += text;
      stderrBuf  += text;

      const lines = stderrBuf.split('\n');
      stderrBuf   = lines.pop();

      for (const line of lines) {
        const match = line.match(/^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)$/);
        if (match && totalSeconds > 0) {
          const elapsed = parseInt(match[1]) * 3600
                        + parseInt(match[2]) * 60
                        + parseFloat(match[3]);
          onPct(Math.min(elapsed / totalSeconds, 1));
        }
      }
    });

    proc.on('error', (err) => reject(new Error(`FFmpeg spawn failed: ${err.message}`)));

    proc.on('close', (code) => {
      if (code === 0) {
        onPct(1);
        resolve();
      } else {
        console.error(`[pipeline] FFmpeg FAILED (exit ${code})`);
        console.error(`[pipeline] args: ffmpeg ${args.join(' ')}`);
        console.error(`[pipeline] stderr:\n${allStderr}`);
        const lastLine = allStderr.trim().split('\n').filter(Boolean).pop() || '';
        reject(new Error(`FFmpeg exit ${code}: ${lastLine}`));
      }
    });
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sanitise(s) {
  return String(s).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
}

module.exports = { run };
