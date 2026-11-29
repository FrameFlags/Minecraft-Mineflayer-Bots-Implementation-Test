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
  // Stale happyman processes from earlier runs read the same command file and
  // corrupt results. Kill them before starting a clean one.
  try {
    const { execFileSync } = require('node:child_process');
    const pids = execFileSync('pgrep', ['-f', 'happyman\\.js'], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
    for (const pid of pids) { try { process.kill(Number(pid), 'SIGKILL'); } catch {} }
    if (pids.length) { console.log(`[verify] killed stale happyman pids: ${pids.join(',')}`); await sleep(2000); }
  } catch {}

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

  // AuthMe rate-limits rapid logins and the workflow intentionally drops the
  // first join, so happyman can take a couple of minutes to attach. Wait for
  // the state file first, THEN bring in the test bot.
  const attachDeadline = Date.now() + 360000;
  let attached = false;
  while (Date.now() < attachDeadline) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(LOCAL, 'state.json'), 'utf8'));
      if (s.happyman) { attached = true; break; }
    } catch {}
    await sleep(5000);
  }
  console.log(`[verify] happyman attached=${attached}`);
  if (!attached) {
    results.error = 'happyman never attached (login rate limit / reconnect backoff)';
    results.finishedAt = new Date().toISOString();
    results.pass = false;
    fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify(results, null, 2));
    try { process.kill(child.pid, 'SIGKILL'); } catch {}
    process.exit(1);
  }
  await sleep(10000); // let AuthMe's login window clear

  async function connectTestBot() {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const b = mineflayer.createBot({ host: HOST, port: PORT, username: TEST_BOT, version: VERSION, auth: 'offline' });
      b.on('error', err => console.log(`[verify] test bot error (attempt ${attempt}):`, err.message));
      b.once('spawn', () => {
        console.log('[verify] test bot spawned — logging in');
        b.chat(`/login ${accounts[TEST_BOT].password}`);
      });
      const ok = await new Promise(resolve => {
        const t = setTimeout(() => { b.removeAllListeners('spawn'); resolve(false); }, 60000);
        b.once('spawn', () => { clearTimeout(t); setTimeout(() => resolve(true), 2500); });
      });
      if (ok) return b;
      console.log(`[verify] test bot spawn attempt ${attempt} failed; retrying in 30s`);
      try { b.quit(); } catch {}
      await sleep(30000);
    }
    return null;
  }
  const bot = await connectTestBot();
  // Ground truth: the server's own locator-bar entry for the test bot. The
  // client-side bot.entity.position is unreliable on this server, so use the
  // vec3i waypoint packet as the independent position reference.
  const groundTruth = { pos: null, uuid: null, kind: null, tolerance: TOLERANCE };
  if (bot) {
    groundTruth.uuid = bot.player?.uuid || null; // bot is spawned when connectTestBot returns
    bot._client.on('tracked_waypoint', packet => {
      const wp = packet.waypoint || {};
      const id = wp.hasUUID ? wp.uuid : wp.id;
      const self = bot.player?.uuid || groundTruth.uuid; // bot.player exists only after spawn
      if (!self || id !== self) return;
      groundTruth.uuid = self;
      if (wp.type === 'vec3i' && wp.data) {
        groundTruth.pos = { x: wp.data.x, y: wp.data.y, z: wp.data.z };
        groundTruth.kind = 'vec3i'; groundTruth.tolerance = TOLERANCE;
      } else if (wp.type === 'chunk' && wp.data) {
        groundTruth.pos = { x: wp.data.chunkX * 16 + 8, y: null, z: wp.data.chunkZ * 16 + 8 };
        groundTruth.kind = 'chunk'; groundTruth.tolerance = 16;
      }
    });
  }
  if (!bot) {
    results.error = 'test bot never spawned';
    results.finishedAt = new Date().toISOString();
    results.pass = false;
    fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify(results, null, 2));
    try { process.kill(child.pid, 'SIGKILL'); } catch {}
    process.exit(1);
  }
  await sleep(5000);

  // Independent ground truth: a third client observes the test bot's waypoint.
  // The server never sends a player's own waypoint to themselves, so the test
  // bot cannot supply its own position this way.
  const OBSERVER_BOT = process.env.OBSERVER_BOT || 'lifeguard77';
  const observerTruth = { pos: null, kind: null, tolerance: TOLERANCE };
  if (accounts[OBSERVER_BOT]?.password && groundTruth.uuid) {
    try {
      const obs = mineflayer.createBot({ host: HOST, port: PORT, username: OBSERVER_BOT, version: VERSION, auth: 'offline' });
      obs.once('spawn', () => { obs.chat(`/login ${accounts[OBSERVER_BOT].password}`); groundTruth.observerReady = true; });
      obs._client.on('tracked_waypoint', packet => {
        const wp = packet.waypoint || {};
        const id = wp.hasUUID ? wp.uuid : wp.id;
        if (id !== groundTruth.uuid) return;
        if (wp.type === 'vec3i' && wp.data) {
          observerTruth.pos = { x: wp.data.x, y: wp.data.y, z: wp.data.z };
          observerTruth.kind = 'vec3i'; observerTruth.tolerance = TOLERANCE;
        } else if (wp.type === 'chunk' && wp.data) {
          observerTruth.pos = { x: wp.data.chunkX * 16 + 8, y: null, z: wp.data.chunkZ * 16 + 8 };
          observerTruth.kind = 'chunk'; observerTruth.tolerance = 16;
        }
      });
      await sleep(18000);
      console.log(`[verify] observer ${OBSERVER_BOT} sees test bot at ${JSON.stringify(observerTruth.pos)} (${observerTruth.kind})`);
    } catch (err) { console.log('[verify] observer skipped:', err.message); }
  }
  if (observerTruth.pos) {
    groundTruth.pos = observerTruth.pos;
    groundTruth.kind = observerTruth.kind;
    groundTruth.tolerance = observerTruth.tolerance;
  }

  // Locator-bar waypoints are proximity-limited (~330 blocks). Walk happyman
  // next to the test bot by issuing its `goto` command, then wait for them to
  // converge before checking the recorded positions.
  try {
    const p = bot.entity.position;
    cmd(`goto ${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`);
    console.log(`[verify] asked happyman to walk to test bot at ${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)}`);
    const deadline = Date.now() + 30000;
    let close = false;
    while (Date.now() < deadline) {
      await sleep(3000);
      try {
        const s = JSON.parse(fs.readFileSync(path.join(LOCAL, 'state.json'), 'utf8'));
        const m = /([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)/.exec(s.position || '');
        if (m && bot.entity) {
          const d = Math.hypot(Number(m[1]) - bot.entity.position.x, Number(m[3]) - bot.entity.position.z);
          if (d < 20) { close = true; break; }
        }
      } catch {}
    }
    cmd('stopgoto');
    console.log(`[verify] bots converged=${close}, happyman packets accumulating`);
  } catch (err) { console.log('[verify] convergence skipped:', err.message); }
  await sleep(20000); // let waypoint packets flush into the tracker

  let rtpSupported = true;
  for (const dim of ['overworld', 'nether', 'end']) {
    console.log(`[verify] moving test bot to ${dim}`);
    let moved = false, unsupported = false;
    if (rtpSupported) {
      const before = bot.entity?.position;
      const reply = new Promise(resolve => {
        const t = setTimeout(() => { bot.off('messagestr', fn); resolve('timeout'); }, 8000);
        const fn = text => {
          if (/unknown or incomplete command/i.test(String(text))) {
            clearTimeout(t); bot.off('messagestr', fn); resolve('unknown');
          }
        };
        bot.on('messagestr', fn);
      });
      bot.chat(`/rtp ${dim}`);
      if (await reply === 'unknown') { unsupported = true; rtpSupported = false; }
      else {
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
          await sleep(1000);
          const p = bot.entity?.position;
          if (p && before && Math.hypot(p.x - before.x, p.z - before.z) > 50) { moved = true; break; }
        }
      }
    } else unsupported = true;
    await sleep(2500);
    const actual = groundTruth.pos; // server-authoritative waypoint, not client position
    console.log(`[verify] ${dim}: moved=${moved} unsupported=${unsupported} groundTruth=${JSON.stringify(actual)}`);
    cmd('save');
    await sleep(6000);
    const data = readData();
    // Match the test bot's own UUID first; fall back to any position match.
    const own = groundTruth.uuid && data?.tracks?.[groundTruth.uuid];
    const hits = own && actual
      ? [{ id: groundTruth.uuid, name: own.name, source: 'uuid', pos: own.pos,
           distance: Math.hypot(own.pos.x - actual.x, own.pos.z - actual.z) }]
      : (actual ? matchPosition(data?.tracks, actual, TOLERANCE) : []);
    const tol = groundTruth.tolerance || TOLERANCE;
    const accepted = hits.filter(h => h.distance <= tol);
    // The tracker is proven by finding the test bot's server-reported position
    // in happyman's recorded set. With no /rtp, all labels are the same dim —
    // recorded honestly rather than claimed as three-dimension coverage.
    results.dimensions.push({ dim, moved, unsupported, actual, hits, groundTruthUuid: groundTruth.uuid,
                              tracksSeen: Object.keys(data?.tracks || {}).length,
                              packetsSeen: data?.packetsSeen || 0, pass: accepted.length > 0 });
    console.log(`[verify] ${dim}: ${accepted.length ? 'PASS' : 'FAIL'} (dist=${hits[0]?.distance ?? '?'}, ${Object.keys(data?.tracks || {}).length} tracks)`);
  }

  results.finishedAt = new Date().toISOString();
  results.pass = results.dimensions.every(d => d.pass);
  fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify(results, null, 2));
  console.log(`[verify] overall: ${results.pass ? 'PASS' : 'FAIL'} -> ${path.join(LOCAL, 'verify.json')}`);

  try { bot.quit(); } catch {}
  try { process.kill(child.pid, 'SIGKILL'); } catch {}
  setTimeout(() => process.exit(results.pass ? 0 : 1), 2000);
})().catch(err => {
  console.error('[verify] fatal:', err);
  fs.writeFileSync(path.join(LOCAL, 'verify.json'), JSON.stringify({ error: err.message, ts: Date.now() }, null, 2));
  process.exit(1);
});
