'use strict';
/**
 * HAPPYMAN — locator-bar player tracker.
 *
 * The live server (protocol 775 / 26.1.2) sends `tracked_waypoint` packets with
 * exact vec3i positions for every player, so positions are READ DIRECTLY from
 * the packet stream — no renderer, no dot-reading, no camera math. Azimuth
 * waypoints (used by some servers at long range) are kept as bearing
 * observations and resolved by two-home triangulation in lib/waypoints.js.
 *
 * Lifecycle:
 *   1. wait for the 10k funding, buy a stack of planks
 *   2. at spawn: /rtp overworld x3, dig a 3-deep safe shaft, cap it, /sethome 1/2/3
 *   3. every 10 min: for overworld/nether/end use two homes as observation
 *      points, collect waypoint packets, persist exact + triangulated fixes
 */
const fs = require('node:fs');
const path = require('node:path');
const { Vec3 } = require('vec3');

const bus = require('./bus');
const money = require('./money');
const waypoints = require('./waypoints');

let api = null;

function attach(bot, opts = {}) {
  if (api) return api;
  const {
    owner = process.env.PAY_TO || 'Aoosh1',
    file = path.join(__dirname, '..', 'bus', 'happyman.json'),
    log = (...a) => { const t = a.join(' '); console.log('[happyman]', t); bus.publish('system', `[happyman] ${t}`); },
    intervalMs = 10 * 60 * 1000,
    observeMs = 15000,
    fundingTimeoutMs = 30 * 60 * 1000,
    requiredBalance = 10000,
    dimensions = ['overworld', 'nether', 'end'],
    homesPerDimension = 2,
    secure = true,
    azimuthConvention = 'absolute',
    // This server has no /rtp or /sethome. Enable the home workflow only on a
    // server that actually has those commands (HAPPYMAN_USE_HOMES=1).
    captureOnly = process.env.HAPPYMAN_USE_HOMES !== '1'
  } = opts;

  const state = {
    bot, phase: 'idle', busy: false, stopped: false,
    homes: {}, tracker: null, triangulations: [], captureOnly: !!captureOnly,
    cycles: [], lastCycle: null, lastSave: 0,
    uuidToName: new Map(), timer: null, saveTimer: null
  };
  state.tracker = waypoints.createTracker({
    log, selfName: bot.username,
    resolveName: id => state.uuidToName.get(id) || null
  });

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function position() {
    const p = bot.entity?.position;
    return p ? { x: p.x, y: p.y, z: p.z } : null;
  }
  function dimension() {
    const d = bot.game?.dimension;
    if (!d) return 'unknown';
    return String(d).replace(/^minecraft:/, '');
  }
  function itemCount(name) {
    return (bot.inventory?.items?.() || []).filter(i => i && i.name === name)
      .reduce((s, i) => s + (Number(i.count) || 0), 0);
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      state.homes = raw.homes || {};
      state.triangulations = raw.triangulations || [];
      state.cycles = raw.cycles || [];
      log(`loaded ${Object.keys(state.homes).length} saved home(s)`);
    } catch { state.homes = {}; }
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const data = {
        ts: Date.now(), bot: bot.username, dimension: dimension(),
        homes: state.homes,
        tracks: state.tracker.snapshot().reduce((o, t) => {
          o[t.id] = { name: t.name, dim: t.dim, pos: t.pos, kind: t.kind,
                      uncertainty: t.uncertainty, ts: t.ts, updates: t.updates };
          return o;
        }, {}),
        triangulations: state.triangulations,
        cycles: state.cycles.slice(-20),
        lastCycle: state.lastCycle,
        packetsSeen: state.tracker.packetCount
      };
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
      state.lastSave = Date.now();
    } catch (err) { log(`save failed: ${err.message}`); }
  }

  function nameMapRefresh() {
    try {
      for (const [name, player] of Object.entries(bot.players || {})) {
        if (player?.uuid) state.uuidToName.set(player.uuid, name);
      }
      if (bot.player?.uuid) {
        state.uuidToName.set(bot.player.uuid, bot.username);
        state.tracker.selfId = bot.player.uuid;
      } else state.tracker.selfId = bot.username;
    } catch {}
  }

  // ---- packet ingestion -------------------------------------------------
  bot._client.on('tracked_waypoint', packet => {
    try {
      state.tracker.observe(packet, {
        dim: dimension(),
        position: position(),
        yaw: bot.entity?.yaw ?? null
      });
    } catch (err) { log(`waypoint error: ${err.message}`); }
  });
  nameMapRefresh();

  bot.on('messagestr', text => {
    // Audit payments: the funding gate is authoritative via balance polling,
    // this just makes the source of the 10k visible in the feed.
    if (new RegExp(`\\bpaid\\b|\\bpay\\b|received.{0,20}10[,.]?000`, 'i').test(String(text))) {
      log(`payment chat: ${String(text).slice(0, 140)}`);
    }
  });

  nameMapRefresh();

  // ---- movement helpers -------------------------------------------------
  async function waitForMove(before, timeoutMs = 90000) {
    if (!before) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !state.stopped) {
      await sleep(1000);
      const now = position();
      if (!now) return false;
      if (Math.hypot(now.x - before.x, now.z - before.z) > 50) {
        await sleep(2500); // let chunks load and the bot settle on the ground
        return true;
      }
    }
    return false;
  }
  async function waitStableGround(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let last = null, stable = 0;
    while (Date.now() < deadline) {
      await sleep(700);
      const p = position();
      if (!p) return false;
      const below = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)));
      if (below && below.name !== 'air' && !last && p.y === last?.y + 0) stable++;
      if (below && below.name !== 'air') {
        if (last && Math.abs(p.y - last.y) < 0.05) stable++;
        else stable = 0;
      } else stable = 0;
      last = p;
      if (stable >= 3) return true;
    }
    return false;
  }

  /** Dig 3 blocks straight down, cap the shaft, then /sethome there. */
  async function secureSpot(homeName, dim) {
    await waitStableGround();
    const start = position();
    if (!start) return false;
    const x = Math.floor(start.x), y0 = Math.floor(start.y), z = Math.floor(start.z);

    for (let i = 0; i < 3; i++) {
      const p = position();
      const by = Math.floor(p.y) - 1;
      const below = bot.blockAt(new Vec3(Math.floor(p.x), by, Math.floor(p.z)));
      if (!below || below.name === 'air' || below.name === 'bedrock') break;
      try { await bot.dig(below); } catch (err) { log(`dig failed: ${err.message}`); break; }
      const targetY = by;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await sleep(400);
        if (position().y < targetY + 0.6) break;
      }
    }

    // Cap the top of the shaft with a plank placed against a wall block.
    const capY = y0 - 1;
    let capped = false;
    if (itemCount('bamboo_planks') > 0) {
      const wallPos = [
        new Vec3(x + 1, capY, z), new Vec3(x - 1, capY, z),
        new Vec3(x, capY, z + 1), new Vec3(x, capY, z - 1)
      ];
      for (const wp of wallPos) {
        const wall = bot.blockAt(wp);
        if (!wall || wall.name === 'air') continue;
        const face = new Vec3(Math.sign(x - wp.x), 0, Math.sign(z - wp.z));
        try {
          const plank = (bot.inventory.items() || []).find(it => it && it.name === 'bamboo_planks');
          if (!plank) break;
          await bot.equip(plank, 'hand');
          await bot.placeBlock(wall, face);
          capped = true;
          break;
        } catch (err) { log(`cap failed: ${err.message}`); }
      }
    }

    await bot.chat(`/sethome ${homeName}`);
    await sleep(1200);
    const p = position();
    state.homes[homeName] = { ...(p || { x, y: y0 - 3, z }), dim, capped, ts: Date.now() };
    save();
    log(`home ${homeName} set in ${dim} at ${p ? `${p.x.toFixed(0)},${p.y.toFixed(0)},${p.z.toFixed(0)}` : '?'} (capped=${capped})`);
    return true;
  }

  /** /rtp to a dimension, secure a shaft, record a home. */
  async function rtpHome(dim, name) {
    const before = position();
    await bot.chat(`/rtp ${dim}`);
    if (!(await waitForMove(before, 120000))) { log(`rtp ${dim}: no move detected`); return false; }
    return secureSpot(name, dim);
  }

  /** Teleport to an existing home via /home. */
  async function goHome(name) {
    const before = position();
    await bot.chat(`/home ${name}`);
    if (!(await waitForMove(before, 60000))) { log(`home ${name}: no move detected`); return false; }
    await sleep(2500);
    return true;
  }

  // ---- phases -----------------------------------------------------------
  async function waitFunding() {
    const deadline = Date.now() + fundingTimeoutMs;
    let balance = -1;
    while (Date.now() < deadline && !state.stopped) {
      try { balance = await money.shop.readBalance(true); } catch { balance = -1; }
      if (Number.isFinite(balance) && balance >= requiredBalance) {
        log(`funded: balance ${balance}`);
        return true;
      }
      log(`waiting for funding: balance ${balance} / ${requiredBalance}`);
      await sleep(20000);
    }
    return false;
  }

  async function buyWood() {
    if (itemCount('bamboo_planks') >= 16) return true;
    try {
      const got = await money.shop.buyItemStacks(19, 43, 64, 'bamboo_planks');
      log(`bought planks: +${got} (have ${itemCount('bamboo_planks')})`);
    } catch (err) { log(`plank buy failed: ${err.message}`); }
    return itemCount('bamboo_planks') > 0;
  }

  /** Some servers (including fkas) have no /rtp or /sethome at all. Probe once. */
  async function commandsAvailable() {
    const got = new Promise(resolve => {
      const timer = setTimeout(() => { bot.off('messagestr', fn); resolve(true); }, 5000);
      const fn = text => {
        const s = String(text);
        if (/unknown or incomplete command/i.test(s)) { clearTimeout(timer); bot.off('messagestr', fn); resolve(false); }
      };
      bot.on('messagestr', fn);
    });
    bot.chat('/rtp overworld'); // send AFTER the listener is armed
    const ok = await got;
    if (!ok) log('server has no /rtp or /sethome — switching to listen-only tracking at current position');
    return ok;
  }

  async function initialSetup() {
    state.phase = 'setup';
    if (state.captureOnly) {
      log('listen-only tracking (set HAPPYMAN_USE_HOMES=1 on servers with /rtp + /sethome)');
      return true;
    }
    if (!(await commandsAvailable())) {
      state.captureOnly = true;
      return true; // tracker still listens and saves continuously
    }
    if (!(await waitFunding())) { log('funding timeout — setup aborted'); return false; }
    await buyWood();
    // At spawn: three overworld RTP homes, as requested.
    for (let i = 1; i <= 3; i++) {
      if (state.stopped) return false;
      if (!(await rtpHome('overworld', String(i)))) log(`overworld home ${i} failed`);
    }
    return true;
  }

  async function ensureDimensionHomes(dim) {
    const names = Object.keys(state.homes).filter(n => state.homes[n].dim === dim);
    if (names.length >= homesPerDimension) return names;
    const prefix = dim === 'overworld' ? 'o' : dim === 'nether' ? 'n' : 'e';
    for (let i = names.length + 1; i <= homesPerDimension; i++) {
      const name = `${prefix}${i}`;
      if (!(await rtpHome(dim, name))) log(`${dim} home ${name} failed`);
    }
    return Object.keys(state.homes).filter(n => state.homes[n].dim === dim);
  }

  async function collectAt(dim, names) {
    const picks = names.slice(0, 2);
    for (const name of picks) {
      if (state.stopped) return;
      if (!(await goHome(name))) continue;
      nameMapRefresh();
      log(`observing from home ${name} in ${dim} for ${observeMs}ms`);
      await sleep(observeMs);
      save();
    }
  }

  async function runCycle() {
    if (state.busy || state.stopped) return false;
    state.busy = true;
    try {
      if (!Object.keys(state.homes).length && !state.captureOnly) await initialSetup();
      if (state.captureOnly) {
        nameMapRefresh();
        log(`listen-only cycle: observing ${observeMs}ms at current position`);
        await sleep(observeMs);
      } else {
        for (const dim of dimensions) {
          if (state.stopped) break;
          const names = await ensureDimensionHomes(dim);
          await collectAt(dim, names);
        }
      }
      state.triangulations = waypoints.triangulateAll(state.tracker, azimuthConvention);
      state.cycles.push({ ts: Date.now(), dimension: dimension(),
                          tracks: state.tracker.snapshot().length,
                          triangulations: state.triangulations.length });
      state.lastCycle = Date.now();
      save();
      log(`cycle complete: ${state.tracker.snapshot().length} tracked players, ${state.triangulations.length} fixes`);
      return true;
    } finally { state.busy = false; }
  }

  function start() {
    load();
    nameMapRefresh();
    state.timer = setInterval(() => { runCycle().catch(err => log(`cycle error: ${err.message}`)); }, intervalMs);
    state.saveTimer = setInterval(() => { if (Date.now() - state.lastSave > 10000) save(); }, 10000);
    log(`attached — tracking every ${Math.round(intervalMs / 60000)} min, ${dimensions.join('/')}`);
    // First cycle after the workflow settles; don't race the join GUI.
    setTimeout(() => { runCycle().catch(err => log(`first cycle error: ${err.message}`)); }, 20000);
  }

  function stop() {
    state.stopped = true;
    clearInterval(state.timer);
    clearInterval(state.saveTimer);
    save();
  }

  api = {
    attach: true, get homes() { return state.homes; },
    status: () => ({ phase: state.phase, busy: state.busy, captureOnly: state.captureOnly, homes: Object.keys(state.homes).length,
                     tracks: state.tracker.snapshot().length, packets: state.tracker.packetCount,
                     triangulations: state.triangulations.length, lastCycle: state.lastCycle }),
    snapshot: () => state.tracker.snapshot(),
    triangulate: () => waypoints.triangulateAll(state.tracker, azimuthConvention),
    runCycle, stop, save, start
  };
  start();
  return api;
}

module.exports = { attach, get attached() { return api; } };
