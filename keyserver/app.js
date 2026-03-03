// keyserver/app.js
'use strict';

const express    = require('express');
const config     = require('./config');
const interface_ = require('./interface/routes');

const app = express();

// ─── CORS ─────────────────────────────────────────────────────────────────────

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Client-Trace, X-Drink-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json());

// ─── Interface layer ──────────────────────────────────────────────────────────
//
// All external routes go through the interface layer.
// Internal service modules are never mounted directly.
//
// /pay    → fake config, nonce embedded
// /tip    → login, nonce verified, real or poison token returned
// /drink  → manifest, drink token injected
// /eat    → encrypted halfA, drink token required
// /bill   → token refresh
// /order  → segment URL validation (Nginx auth_request only)

app.use('/', interface_);

module.exports = app;
