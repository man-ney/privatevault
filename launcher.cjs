const path = require('node:path');
const { exec } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const http = require('node:http');

const port = 43127;
process.env.PVAULT_PORT = String(port);
require('./server/index.cjs');
const url = `http://127.0.0.1:${port}`;
function openBrowser() { exec(`start "" "${url}"`, { windowsHide: true }); }
(async () => {
  for (let i = 0; i < 80; i++) {
    const ready = await new Promise(resolve => {
      const req = http.get(url + '/api/bootstrap', res => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false)); req.setTimeout(300, () => { req.destroy(); resolve(false); });
    });
    if (ready) { openBrowser(); break; }
    await delay(250);
  }
})();
