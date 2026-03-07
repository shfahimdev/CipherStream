// keyserver/services/db.js
'use strict';

const { Pool } = require('pg');
const config = require('../config');

// Single pool instance for the entire application lifecycle
const pool = new Pool({
    connectionString: config.DATABASE_URL,
});

pool.on('connect', () => {
    console.log('[db] PostgreSQL connected');
});

pool.on('error', (err) => {
    console.error('[db] PostgreSQL error:', err.message);
});

/**
 * Get a client from the pool.
 * Callers should use client.query() and then client.release().
 * @returns {Promise<import('pg').PoolClient>}
 */
async function getClient() {
    return pool.connect();
}

module.exports = {
    pool,
    getClient,
};
