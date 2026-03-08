'use strict';

// ─── CipherStream — Upload Service (port 4000) ────────────────────────────────
//
// Responsibilities:
//   POST /upload           — accept multipart upload, kick off FFmpeg pipeline
//   GET  /upload/progress/:jobId — SSE stream for real-time progress
//
// Future migrations (see also pipeline.js, storage.js):
//   - Job state (in-memory Map) → PostgreSQL `jobs` table
//   - Auth on /upload → session validation via keyserver
// ─────────────────────────────────────────────────────────────────────────────

const express  = require('express');
const busboy   = require('busboy');
const crypto   = require('crypto');
const fs       = require('fs');
const os       = require('os');
const path     = require('path');
const pipeline = require('./pipeline');

const app  = express();
const PORT = process.env.PORT || 4000;

// ─── In-memory job store ──────────────────────────────────────────────────────
//
// TODO: PostgreSQL migration
//   Replace this Map with a `jobs` table:
//     CREATE TABLE jobs (
//       id         TEXT PRIMARY KEY,
//       stage      TEXT    NOT NULL,
//       percent    INTEGER NOT NULL,
//       error      TEXT,
//       created_at TIMESTAMPTZ DEFAULT now()
//     );
//   Use pg NOTIFY / LISTEN or polling for SSE fan-out across replicas.
//
// Job shape: { stage: string, percent: number, error?: string, sseClients: Set<Response> }

const jobs = new Map();

// ─── POST /upload ─────────────────────────────────────────────────────────────

app.post('/upload', (req, res) => {
  const bb = busboy({
    headers: req.headers,
    limits: { fileSize: 4 * 1024 * 1024 * 1024 }, // 4 GB
  });

  const fields = {};
  let   fileStream  = null;
  let   tmpFilePath = null;
  let   filePromise = null;

  bb.on('field', (name, val) => {
    fields[name] = val;
  });

  bb.on('file', (_fieldname, stream, info) => {
    // Write the uploaded file to a temp path so FFmpeg can read it
    const ext = path.extname(info.filename) || '.mp4';
    tmpFilePath = path.join(os.tmpdir(), `cs_upload_${crypto.randomUUID()}${ext}`);
    const writeStream = fs.createWriteStream(tmpFilePath);
    stream.pipe(writeStream);

    filePromise = new Promise((resolve, reject) => {
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
      stream.on('error', reject);
    });
  });

  bb.on('finish', async () => {
    // Validate required fields
    const { vendor, course, video } = fields;
    if (!vendor || !course || !video) {
      if (tmpFilePath) fs.unlink(tmpFilePath, () => {});
      return res.status(400).json({ error: 'Missing required fields: vendor, course, video' });
    }
    if (!filePromise) {
      return res.status(400).json({ error: 'No file received' });
    }

    // Wait for file to be fully written to disk
    try {
      await filePromise;
    } catch (err) {
      return res.status(500).json({ error: `File write failed: ${err.message}` });
    }

    // Create job and respond immediately with jobId
    const jobId = crypto.randomUUID();
    jobs.set(jobId, { stage: 'queued', percent: 0, sseClients: new Set() });

    res.json({ jobId });

    // Run pipeline asynchronously — progress updates via SSE
    pipeline.run({ tmpFilePath, vendor, course, video, jobId }, (event) => {
      updateJob(jobId, event);
    }).catch((err) => {
      console.error(`[pipeline] ERROR job=${jobId}:`, err);
      updateJob(jobId, { stage: "error", message: err.message });
    });
  });

  bb.on('error', (err) => {
    if (tmpFilePath) fs.unlink(tmpFilePath, () => {});
    res.status(500).json({ error: `Upload parse error: ${err.message}` });
  });

  req.pipe(bb);
});

// ─── GET /upload/progress/:jobId — SSE ───────────────────────────────────────

app.get('/upload/progress/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  // SSE headers
  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable Nginx buffering
  res.flushHeaders();

  // Send current state immediately so the client doesn't wait
  sendSSE(res, { stage: job.stage, percent: job.percent });

  // If already terminal, close immediately
  if (job.stage === 'done' || job.stage === 'error') {
    return res.end();
  }

  job.sseClients.add(res);

  req.on('close', () => {
    job.sseClients.delete(res);
  });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Update job state and fan out to all connected SSE clients.
 */
function updateJob(jobId, event) {
  const job = jobs.get(jobId);
  if (!job) return;

  job.stage   = event.stage;
  job.percent = event.percent ?? job.percent;
  if (event.message) job.error = event.message;

  for (const client of job.sseClients) {
    sendSSE(client, event);
    if (event.stage === 'done' || event.stage === 'error') {
      client.end();
      job.sseClients.delete(client);
    }
  }

  // Clean up terminal jobs after a grace period
  if (event.stage === 'done' || event.stage === 'error') {
    setTimeout(() => jobs.delete(jobId), 60_000);
  }
}

/**
 * Write a single SSE event as JSON.
 */
function sendSSE(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`[upload-service] Listening on port ${PORT}`);
  console.log(`[upload-service] Videos path: ${process.env.VIDEOS_PATH || '/videos'}`);
  console.log(`[upload-service] Master key:  ${process.env.MASTER_KEY_PATH || '/videos/masterkey.bin'}`);
});
