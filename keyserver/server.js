const express = require('express');
const jwt = require('jsonwebtoken');
const fs = require('fs');

const app = express();
const SECRET = 'cipherstream-dev-secret';
const AES_KEY_PATH = '/videos/sample/enc.key';

// CORS
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    next();
});

// Issue a test token
app.get('/token', (req, res) => {
    const token = jwt.sign({ user: 'testuser' }, SECRET, { expiresIn: '1h' });
    res.json({ token });
});

// Key endpoint
app.get('/key', (req, res) => {
    const token = req.query.token;

    if (!token) {
        return res.status(403).json({ error: 'No token provided' });
    }

    try {
        jwt.verify(token, SECRET);
        const key = fs.readFileSync(AES_KEY_PATH);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.send(key);
    } catch (err) {
        return res.status(403).json({ error: 'Invalid or expired token' });
    }
});

app.listen(3000, () => console.log('CipherStream key server running on port 3000'));
