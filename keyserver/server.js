// keyserver/server.js
'use strict';

const config = require('./config');
const app    = require('./app');

app.listen(config.PORT, () => {
    console.log(`[server] CipherStream key server running on port ${config.PORT}`);
});
