const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');

const app = express();
const SECRET = process.env.JWT_SECRET;
const AES_KEY_PATH = '/videos/sample/enc.key';

// In-memory users (Phase 2 — plain text, swap for hashed DB in Phase 6)
const USERS = [
    { id: 'u001', username: 'fahim', password: '1234' },
    { id: 'u002', username: 'shoyeb',   password: '1234' },
    { id: 'u003', username: 'abid', password: '1234'   },
];

// CORS
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// Parse JSON bodies
app.use(express.json());

// POST /login — issue JWT on valid credentials
app.post('/login', (req, res) => {
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({ error: 'username and password required' });
    }

    const user = USERS.find(u => u.username === username && u.password === password);

    if (!user) {
        console.log(`LOGIN FAILED | username: ${username}`);
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ userId: user.id, username: user.username }, SECRET, { expiresIn: '1h' });
    console.log(`LOGIN OK | userId: ${user.id} | username: ${user.username}`);
    res.json({ token });
});

// GET /key — serve AES key only to authenticated users
app.get('/key', (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        console.log('KEY DENIED | no token');
        return res.status(403).json({ error: 'No token provided' });
    }

    let payload;
    try {
        payload = jwt.verify(token, SECRET);
    } catch (err) {
        console.log('KEY DENIED | invalid or expired token');
        return res.status(403).json({ error: 'Invalid or expired token' });
    }

    console.log(`KEY SERVED | userId: ${payload.userId} | username: ${payload.username}`);
    const key = fs.readFileSync(AES_KEY_PATH);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(key);
});

app.listen(3000, () => console.log('CipherStream key server running on port 3000'));
