// keyserver/services/users.js
'use strict';

// In-memory user store.
// Plain text passwords — upgrade to bcrypt + real DB in a future phase.
// Phase 4: added vendor_id field for demo (Ciphershala for all users).

const USERS = [
    { id: 'u001', username: 'fahim',  password: '1234',  vendor_id: 'Ciphershala' },
    { id: 'u002', username: 'shoyeb', password: '1234',  vendor_id: 'Ciphershala' },
    { id: 'u003', username: 'admin',  password: 'admin', vendor_id: 'Ciphershala' },
    // Phase 4 demo accounts
    { id: 'u004', username: 'rafi',   password: '1234',  vendor_id: 'Ciphershala' },
    { id: 'u005', username: 'abid',   password: '1234',  vendor_id: 'Ciphershala' },
    { id: 'u006', username: 'shoyeb', password: '1234',  vendor_id: 'Ciphershala' },
];

/**
 * Find a user by username and password.
 * Returns the user object or null if not found / wrong password.
 *
 * @param {string} username
 * @param {string} password
 * @returns {{ id: string, username: string, vendor_id: string } | null}
 */
function findUser(username, password) {
    const user = USERS.find(u => u.username === username && u.password === password);
    return user || null;
}

module.exports = { findUser };
