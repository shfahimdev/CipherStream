// upload-service/storage.js
'use strict';

// ─── CipherStream — Storage Abstraction ──────────────────────────────────────
//
// TODAY:  Writes directly to the shared Docker volume mounted at /videos/.
//         Nginx and keyserver read from the same volume.
//
// TODO: R2 migration
//   When migrating to Cloudflare R2 (S3-compatible), replace the functions
//   below with @aws-sdk/client-s3 calls using the R2 endpoint:
//
//     import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
//     const s3 = new S3Client({
//       region: 'auto',
//       endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
//       credentials: { accessKeyId: R2_KEY, secretAccessKey: R2_SECRET },
//     });
//
//   Key mapping:  local path `/videos/vendor/course/video/variantA/seg000.ts`
//                 →  R2 key  `videos/vendor/course/video/variantA/seg000.ts`
//
//   The pipeline calls only the functions exported here and never uses `fs`
//   directly, so this is the single swap point for the migration.
//
//   Nginx segment delivery will need to be updated to proxy from R2 (signed
//   URLs or a presign proxy) rather than the local volume. The keyserver's
//   enc.keyinfo path will also need to reference an R2 object URL.
// ─────────────────────────────────────────────────────────────────────────────

const fs   = require('fs');
const path = require('path');

/**
 * Ensure a directory exists (creates all intermediate directories).
 * Equivalent to `mkdir -p`.
 *
 * TODO: R2 migration — R2 has no concept of directories; remove this call
 *   or make it a no-op. Objects are stored flat under their key prefix.
 *
 * @param {string} dirPath
 * @returns {Promise<void>}
 */
async function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Write a buffer or string to a file path under the videos volume.
 *
 * TODO: R2 migration — replace with:
 *   await s3.send(new PutObjectCommand({
 *     Bucket: R2_BUCKET,
 *     Key: toR2Key(filePath),
 *     Body: data,
 *     ContentType: contentType,
 *   }));
 *
 * @param {string}          filePath    - Absolute local path
 * @param {Buffer|string}   data        - File content
 * @param {string}          [encoding]  - Encoding for string data (default 'utf8')
 * @returns {Promise<void>}
 */
async function writeFile(filePath, data, encoding = 'utf8') {
  fs.writeFileSync(filePath, data, typeof data === 'string' ? encoding : undefined);
}

/**
 * Delete a file.
 *
 * TODO: R2 migration — replace with DeleteObjectCommand.
 *
 * @param {string} filePath
 * @returns {Promise<void>}
 */
async function deleteFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing files
  }
}

/**
 * Check if a file exists.
 *
 * TODO: R2 migration — replace with HeadObjectCommand and catch NoSuchKey.
 *
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function exists(filePath) {
  return fs.existsSync(filePath);
}

// ─── Internal helpers (local only) ───────────────────────────────────────────

/**
 * Convert an absolute local path to an R2 object key.
 * Strips the leading /videos/ prefix.
 *
 * TODO: R2 migration — use this when building PutObjectCommand keys.
 *
 * @param {string} absPath
 * @returns {string}
 */
// function toR2Key(absPath) {
//   const VIDEOS_PATH = process.env.VIDEOS_PATH || '/videos';
//   return path.relative(VIDEOS_PATH, absPath).replace(/\\/g, '/');
// }

module.exports = { ensureDir, writeFile, deleteFile, exists };
