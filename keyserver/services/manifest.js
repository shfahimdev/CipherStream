// keyserver/services/manifest.js
'use strict';

const fs        = require('fs');
const path      = require('path');
const config    = require('../config');
const crypto    = require('./crypto');
const watermark = require('./watermark');

/**
 * Read the m3u8 manifest from disk, rewrite it for a specific user:
 *   - Each seg*.ts line → signed URL with uid/exp/sig params
 *   - #EXT-X-KEY URI   → points to our key server endpoint
 *   - Watermark routing (Phase 4): segment name resolved to A/B variant before signing
 *
 * Returns the rewritten manifest string.
 *
 * @param {string} userId
 * @returns {Promise<string>}
 */
async function buildManifest(userId) {
    let m3u8;
    try {
        m3u8 = fs.readFileSync(config.M3U8_PATH, 'utf8');
    } catch (err) {
        throw new Error(`Failed to read manifest: ${err.message}`);
    }

    const lines    = m3u8.split('\n');
    const rewritten = [];

    for (const line of lines) {
        const trimmed = line.trim();

        // Segment lines: seg000.ts, seg001.ts, etc.
        if (trimmed.match(/^seg\d+\.ts$/)) {
            // Phase 4: resolve watermark variant (stub returns null → use original name)
            const variant      = await watermark.resolveVariant(userId, trimmed);
            const segmentName  = variant
                ? `${path.basename(trimmed, '.ts')}_${variant}.ts`
                : trimmed;

            const { exp, sig } = crypto.signSegmentUrl(userId, segmentName);
            rewritten.push(
                `${config.SEGMENT_BASE_URL}/${segmentName}?uid=${userId}&exp=${exp}&sig=${sig}`
            );
            continue;
        }

        // Key URI: rewrite to point to our /key endpoint
        if (trimmed.startsWith('#EXT-X-KEY')) {
            rewritten.push(
                trimmed.replace(/URI="[^"]*"/, `URI="${config.KEY_SERVER_URL}/key"`)
            );
            continue;
        }

        rewritten.push(line);
    }

    return rewritten.join('\n');
}

module.exports = { buildManifest };
