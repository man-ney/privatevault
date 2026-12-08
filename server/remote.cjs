// Remote access through Tailscale Serve: https://<machine>.<tailnet>.ts.net → http://127.0.0.1:<port>.
// The server itself keeps listening on loopback only; Tailscale terminates TLS and only devices in the
// user's tailnet can reach the URL. This module only works out which extra Host/Origin values to allow.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function tailscaleBin() {
  if (process.platform === 'win32') {
    const p = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'tailscale';
}

function runTailscale(args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(tailscaleBin(), args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ''); reject(err); } else resolve(String(stdout));
    });
  });
}

// This machine's MagicDNS name, e.g. "my-pc.tail1234.ts.net", or null if Tailscale is missing / logged out.
async function tailscaleDnsName() {
  try {
    const st = JSON.parse(await runTailscale(['status', '--json']));
    const name = String(st?.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
    return name || null;
  } catch {
    return null;
  }
}

module.exports = { list, runTailscale, tailscaleDnsName };
