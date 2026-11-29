'use strict';
/**
 * Verify happyman's coordinate tracker with a second test bot in every
 * dimension. The test bot knows its own true position; if happyman's recorded
 * positions include a match, the tracker works.
 *
 *   node scripts/happyman-verify.js
 *
 * Results: bus/happyman-local/verify.json
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mineflayer = require('mineflayer');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(ROOT, 'bus', 'happyman-local');
const DATA = path.join(ROOT, 'bus', 'happyman.json');
fs.mkdirSync(LOCAL, { recursive: true });

const HAPPY_BOT = process.env.HAPPY_BOT || 'bubblez99';
const TEST_BOT = process.env.TEST_BOT || 'FimfyZog';
const VERSION = process.env.MC_VERSION || '26.1.2';
const HOST = process.env.MC_HOST || 'fkas.online';
const PORT = Number(process.env.MC_PORT || 25565);
const TOLERANCE = Number(process.env.VERIFY_TOLERANCE || 3); // blocks

const accounts = JSON.parse(fs.readFileSync(path.join(ROOT, 'accounts.json'), 'utf8'));
if (!accounts[TEST_BOT]?.password) { console.error(`no password for test bot ${TEST_BOT}`); process.exit(1); }

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function cmd(text) {
  fs.writeFileSync(path.join(LOCAL, 'cmd.json'), JSON.stringify({ text, stamp: Date.now() }));
}
function readData() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return null; }
}
function matchPosition(tracks, target, tolerance) {
  const hits = [];
  for (const [id, t] of Object.entries(tracks || {})) {
    if (!t.pos || !Number.isFinite(t.pos.x)) continue;
    const d = Math.hypot(t.pos.x - target.x, (t.pos.y ?? target.y) - target.y, t.pos.z - target.z);
    if (d <= tolerance) hits.push({ id, name: t.name, pos: t.pos, distance: d });
  }
  return hits;
}

(async () => {
  const results = { startedAt: new Date().toISOString(), happyBot: HAPPY_BOT,
                    testBot: TEST_BOT, version: VERSION, tolerance: TOLERANCE, dimensions: [] };
  const logFile = path.join(LOCAL, 'bot.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'happyman.js'), HAPPY_BOT], {
    cwd: ROOT, detached: true, stdio: ['ignore', out, out],
    env: { ...process.env, NO_WEBUI: '1', NO_OPEN: '1', MC_VERSION: VERSION, MC_BOTS: HAPPY_BOT }
  });
  child.unref();
  console.log(`[verify] happyman started (pid ${child.pid})`);

  const bot = mineflayer.createBot({ host: HOST, port: PORT, username: TEST_BOT, version: VERSION, auth: 'offline' });
  bot.on('error', err => console.log('[verify] test bot error:', err.message));
  bot.once('spawn', () => {
    console.log('[verify] test bot spawned — logging in');
    bot.chat(`/login ${accounts[TEST_BOT].password}`);
  });

  const spawned = await new Promise(resolve => {
    const t = setTimeout(() => resolve(false), 90000);
    bot.once('spawn', () => { clearTimeout(t); resolve(true); });
  });
  if (!spawned) { console.log('[verify] test bot failed to spawn'); bot.quit(); process.exit(1); }
  await sleep(6000); // let happyman finish its join workflow and attach

  for (const dim of ['overworld', 'nether', 'end']) {
    console.log(`[verify] moving test bot to ${dim}`);
    const before = bot.entity?.position;
    bot.chat(`/rtp ${dim}`);
    let moved = false;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await sleep(1000);
      const p = bot.entity?.position;
      if (p && before && Math.hypot(p.x - before.x, p.z - before.z) > 50) { moved = true; break; }
    }
    await sleep(2500);
    const actual = bot.entity ? { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) } : null;
    console.log(`[verify] ${dim}: moved=${moved} actual=${JSON.stringify(actual)}`);
    // Ask happyman to flush its live tracker to disk, then look for a match.
    cmd('save');
    await sleep(6000);
    const data = readData();
    const hits = matchPosition(data?.tracks, actual, TOLERANCE);
    results.dimensions.push({ dim, moved, actual, hits, tracksSeen: Object.keys(data?.tracks || {}).length,
                              packetsSeen: data?.packetsSeen || 0, pass: hits.length > 0 });
    console.log(`[verify] ${dim}: ${hits.length ? 'PASS' : 'FAIL'} (${hits.length} match(es), ${Object.keys(data?.tracks || {}).length} tracks)`);
  }

  results.finishedAt = new Date().toISOString();
  results.pass = results.dimensions.every(d => d.pass);
  fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify(results, null, 2));
  console.log(`[verify] overall: ${results.pass ? 'PASS' : 'FAIL'} -> ${path.join(LOCAL, 'verify.json')}`);

  try { bot.quit(); } catch {}
  try { process.kill(child.pid, 'SIGTERM'); } catch {}
  setTimeout(() => process.exit(results.pass ? 0 : 1), 2000);
})().catch(err => {
  console.error('[verify] fatal:', err);
  fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify({ error: err.message, ts: Date.now() }, null, 2));
  process.exit(1);
});
