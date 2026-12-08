const path = require('node:path');
const { exec } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const http = require('node:http');

const port = 43127;
process.env.PVAULT_PORT = String(port);
const { remoteReady } = require('./server/index.cjs');
const remote = require('./server/remote.cjs');
const url = `http://127.0.0.1:${port}`;
function openBrowser() { exec(`start "" "${url}"`, { windowsHide: true }); }

// --remote: publish the local server to the user's own tailnet over HTTPS (Tailscale Serve).
async function startRemote() {
  const host = await remoteReady;
  if (!host) return;
  try {
    await remote.runTailscale(['serve', '--bg', String(port)], 20000);
    console.log(`Đã bật Tailscale Serve. Mở trên điện thoại: https://${host}`);
  } catch (e) {
    console.warn(`Không bật được Tailscale Serve tự động (${(e.stderr || e.message).trim()}).`);
    console.warn(`Hãy chạy thủ công:  tailscale serve --bg ${port}`);
  }
}

(async () => {
  for (let i = 0; i < 80; i++) {
    const ready = await new Promise(resolve => {
      // Any answer means the server is up (not /api/bootstrap: that would register this check as a device).
      const req = http.get(url + '/', res => { res.resume(); resolve(true); });
      req.on('error', () => resolve(false)); req.setTimeout(300, () => { req.destroy(); resolve(false); });
    });
    if (ready) {
      openBrowser();
      if (process.argv.includes('--remote')) startRemote();
      break;
    }
    await delay(250);
  }
})();
