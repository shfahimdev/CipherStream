// keyserver/services/watermark.js
'use strict';

const db = require('./db');

const SEQUENCE_LENGTH = 3600; // Covers 10 hours at 10s segments

/**
 * Generate a random watermark sequence of length SEQUENCE_LENGTH.
 * Each character is 'A' or 'B'.
 * @returns {string}
 */
function generateSequence() {
    let seq = '';
    for (let i = 0; i < SEQUENCE_LENGTH; i++) {
        seq += Math.random() < 0.5 ? 'A' : 'B';
    }
    return seq;
}

/**
 * Get or create a watermark sequence for a given (vendor_id, user_id) pair.
 * If no row exists, generate a new unique sequence and insert it.
 * @param {string} vendorId
 * @param {string} userId
 * @returns {Promise<string>} The sequence string
 */
async function getOrCreateSequence(vendorId, userId) {
    const client = await db.getClient();
    try {
        // Try to fetch existing sequence
        const result = await client.query(
            'SELECT sequence FROM watermark_sequences WHERE vendor_id = $1 AND user_id = $2',
            [vendorId, userId]
        );

        if (result.rows.length > 0) {
            return result.rows[0].sequence;
        }

        // No sequence exists — generate a new unique one
        let sequence;
        let attempts = 0;
        const maxAttempts = 10;

        do {
            if (attempts >= maxAttempts) {
                throw new Error('Failed to generate unique watermark sequence after multiple attempts');
            }
            sequence = generateSequence();
            attempts++;

            // Check global uniqueness
            const checkResult = await client.query(
                'SELECT 1 FROM watermark_sequences WHERE sequence = $1 LIMIT 1',
                [sequence]
            );

            if (checkResult.rows.length === 0) {
                // Unique — insert it
                await client.query(
                    'INSERT INTO watermark_sequences (vendor_id, user_id, sequence) VALUES ($1, $2, $3)',
                    [vendorId, userId, sequence]
                );
                return sequence;
            }
        } while (true);
    } finally {
        client.release();
    }
}

/**
 * Resolve which segment variant to serve for a given user.
 *
 * Returns 'A' or 'B' based on the user's stored watermark sequence and the segment index.
 *
 * @param {string} vendorId
 * @param {string} userId
 * @param {string} segmentName  e.g. 'seg000.ts'
 * @returns {Promise<'A' | 'B'>} variant letter
 */
async function resolveVariant(vendorId, userId, segmentName) {
    // Parse segment index from segmentName (e.g. 'seg047.ts' → 47)
    const match = segmentName.match(/^seg(\d+)\.ts$/);
    if (!match) {
        // Fallback: if segment name doesn't match expected pattern, default to 'A'
        return 'A';
    }

    const segmentIndex = parseInt(match[1], 10);

    // Get or create the user's sequence
    const sequence = await getOrCreateSequence(vendorId, userId);

    // Return the character at the segment index position
    // Clamp index to sequence length to avoid out-of-bounds
    const clampedIndex = Math.min(segmentIndex, SEQUENCE_LENGTH - 1);
    return sequence[clampedIndex];
}

module.exports = { resolveVariant };
