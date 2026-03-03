// keyserver/services/users.js
'use strict';

// In-memory user store.
// Plain text passwords — upgrade to bcrypt + real DB in a future phase.

const USERS = [
    { id: 'u001', username: 'fahim',  password: '1234'  },
    { id: 'u002', username: 'shoyeb', password: '1234'  },
    { id: 'u003', username: 'admin',  password: 'admin' },
];

/**
 * Find a user by username and password.
 * Returns the user object or null if not found / wrong password.
 *
 * @param {string} username
 * @param {string} password
 * @returns {{ id: string, username: string } | null}
 */
function findUser(username, password) {
    const user = USERS.find(u => u.username === username && u.password === password);
    return user || null;
}

module.exports = { findUser };
