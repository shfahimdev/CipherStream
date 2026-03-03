// keyserver/services/watermark.js
'use strict';

// Phase 4 will implement deterministic A/B watermark assignment per user,
// stored in Redis under cipherstr:watermark:{userId}.
//
// For now, resolveVariant is a pass-through — all users get the base segment name.
// manifest.js calls this on every segment line, so the hook is already wired.
// Swapping in the real implementation in Phase 4 requires no changes outside this file.

/**
 * Resolve which segment variant to serve for a given user.
 *
 * Phase 4: returns 'A' or 'B' based on a deterministic per-user assignment.
 * Phase 2 stub: always returns null (use base segment name, no variant suffix).
 *
 * @param {string} userId
 * @param {string} segmentName  e.g. 'seg000.ts'
 * @returns {Promise<string|null>}  variant letter or null for base
 */
async function resolveVariant(userId, segmentName) {
    // stub — Phase 4 implementation goes here
    return null;
}

module.exports = { resolveVariant };
