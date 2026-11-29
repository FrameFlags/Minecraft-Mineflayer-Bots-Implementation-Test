'use strict';
/**
 * Probe the live server's Locator Bar (tracked_waypoint) packets with a
 * headless mineflayer client. No rendering, no GUI — just packet capture.
 *
 *   PROBE_BOT=bubblez99 PROBE_SECONDS=90 node scripts/waypoint-probe.js
 *
 * Writes bus/waypoints/probe.json with every packet and chat lines.
 * Never logs passwords.
 */
const fs = require('node:fs');
const path = require('node:path');
const mineflayer = require('mineflayer');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'bus', 'waypoints');
fs.mkdirSync(OUT_DIR, { recursive: true });

const username = process.env.PROBE_BOT || 'bubblez99';
const seconds = Number(process.env.PROBE_SECONDS || 90);
const version = process.env.MC_VERSION || '26.1.2';
const accounts = JSON.parse(fs.readFileSync(path.join(ROOT, 'accounts.json'), 'utf8'));
const password = accounts[username]?.password;
if (!password) { console.error(`no saved password for ${username}`); process.exit(1); }

const packets = [];
const chat = [];
const summary = { username, version, startedAt: new Date().toISOString(), counts: {} };

function dump() {
  fs.writeFileSync(path.join(OUT_DIR, 'probe.json'), JSON.stringify({ summary, packets, chat }, null, 2));
}
function count(key) { summary.counts[key] = (summary.counts[key] || 0) + 1; }

const bot = mineflayer.createBot({
  host: process.env.MC_HOST || 'fkas.online',
  port: Number(process.env.MC_PORT || 25565),
  username, version, auth: 'offline',
  hideErrors: false
});

bot.on('error', err => { console.log('[probe] error:', err.message); count('error'); });
bot.on('kicked', reason => { console.log('[probe] kicked:', String(reason).slice(0, 200)); count('kicked'); });
bot.on('end', () => { console.log('[probe] disconnected'); count('end'); });
bot.on('messagestr', text => {
  chat.push({ ts: Date.now(), text: String(text).slice(0, 200) });
  if (/logged in|registered|welcome|joined/i.test(String(text))) console.log('[probe] chat:', String(text).slice(0, 120));
});

bot.once('spawn', () => {
  console.log('[probe] spawned — logging in');
  bot.chat(`/login ${password}`);
  setTimeout(() => {
    console.log('[probe] listening for tracked_waypoint packets…');
    const p = bot.entity?.position;
    if (p) console.log(`[probe] my position: ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`);
  }, 2000);
});

// The packet name in minecraft-data 26.1.11+/26.1.2 is `tracked_waypoint`.
bot._client.on('tracked_waypoint', packet => {
  const wp = packet.waypoint || {};
  const rec = {
    ts: Date.now(),
    op: packet.operation,
    id: wp.hasUUID ? wp.uuid : wp.id,
    icon: wp.icon,
    type: wp.type,
    data: wp.data,
    pos: bot.entity ? { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } : null
  };
  packets.push(rec);
  count(`packet:${packet.operation}:${wp.type}`);
  console.log('[probe] WAYPOINT', packet.operation, wp.type,
    wp.type === 'vec3i' ? `${wp.data?.x},${wp.data?.y},${wp.data?.z}`
      : wp.type === 'chunk' ? `chunk ${wp.data?.chunkX},${wp.data?.chunkZ}`
      : wp.type === 'azimuth' ? `azimuth ${wp.data}` : '');
  if (packets.length % 10 === 0) dump();
});

// Also catch any unknown packet name related to waypoints in case of rename.
bot._client.on('packet', (name, data) => {
  if (/waypoint/i.test(name) && name !== 'tracked_waypoint') {
    count(`other:${name}`);
    packets.push({ ts: Date.now(), unknown: name, data });
  }
});

setTimeout(() => {
  console.log('[probe] done — flushing');
  dump();
  console.log('[probe] summary:', JSON.stringify(summary.counts));
  try { bot.quit(); } catch {}
  setTimeout(() => process.exit(0), 1500);
}, seconds * 1000);
