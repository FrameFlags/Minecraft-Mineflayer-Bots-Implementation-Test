'use strict';
/**
 * Local happyman map server. No dependencies, no build step.
 *   node happyman-map.js [port]
 *   http://127.0.0.1:3001/
 *
 * Serves the tracker's latest snapshot and its recorded position history.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const WEB = path.join(ROOT, 'happyman-web');
const PORT = Number(process.argv[2] || process.env.HAPPYMAN_MAP_PORT || 3001);
const DATA_FILE = path.join(ROOT, 'bus', 'happyman.json');
const HISTORY_FILE = path.join(ROOT, 'bus', 'happyman-history.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/api/data') {
    const data = readJson(DATA_FILE, {});
    const history = readJson(HISTORY_FILE, []);
    return send(res, 200, JSON.stringify({
      ts: Date.now(), bot: data.bot || null, homes: data.homes || {},
      tracks: data.tracks || {}, triangulations: data.triangulations || [],
      history: Array.isArray(history) ? history : [], packetsSeen: data.packetsSeen || 0
    }), 'application/json; charset=utf-8');
  }
  const name = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  if (!/^[\w.-]+$/.test(name)) return send(res, 400, 'bad path');
  const file = path.join(WEB, name);
  if (!file.startsWith(WEB + path.sep)) return send(res, 403, 'forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'not found');
    send(res, 200, buf, TYPES[path.extname(name)] || 'application/octet-stream');
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`happyman map: http://127.0.0.1:${PORT}/`));
