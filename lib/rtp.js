'use strict';
/**
 * BetterRTP on fkas opens a DeluxeMenus "Warp RTP" GUI with player heads
 * named WILD / NETHER / END. This module opens that GUI and clicks the right
 * head, then waits for the 5-second countdown teleport.
 */
const { text, itemText } = require('./textcomp');

function attach(bot, opts = {}) {
  const log = opts.log || (() => {});
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pos = () => bot.entity ? { x: bot.entity.position.x, z: bot.entity.position.z } : null;

  async function waitForWindow(pattern, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const w = bot.currentWindow;
      if (w && pattern.test(text(w.title))) return w;
      await sleep(150);
    }
    return null;
  }

  const MATCH = {
    overworld: /wild|overworld|^world$/i,
    nether: /nether/i,
    end: /the[_ ]?end|^end$/i
  };

  async function rtp(dim = 'overworld', timeoutMs = 90000) {
    if (!bot.entity) return false;
    try { bot.pathfinder?.setGoal(null); } catch {}
    bot.chat('/rtp');
    const win = await waitForWindow(/warp\s*rtp/i, 12000);
    if (!win) { log('RTP GUI did not open'); return false; }

    const heads = [];
    for (let i = 0; i < win.inventoryStart; i++) {
      const it = win.slots[i];
      if (!it || it.name !== 'player_head') continue;
      heads.push({ slot: i, label: itemText(it).trim() });
    }
    const wanted = MATCH[dim] || MATCH.overworld;
    let pick = heads.find(h => wanted.test(h.label));
    if (!pick) {
      log(`RTP option '${dim}' not found; available: ${heads.map(h => h.label || h.slot).join(', ')}`);
      pick = heads[0]; // fall back to the first warp (WILD)
    }
    if (!pick) { log('RTP GUI has no warp heads'); return false; }

    const before = pos();
    try { await bot.clickWindow(pick.slot, 0, 0); } catch (err) { log(`RTP click failed: ${err.message}`); return false; }
    log(`RTP picking '${pick.label || dim}' (slot ${pick.slot})`);

    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await sleep(1000);
      const p = pos();
      if (p && before && Math.hypot(p.x - before.x, p.z - before.z) > 40) {
        log(`RTP landed at ${p.x.toFixed(0)},${p.z.toFixed(0)}`);
        return true;
      }
    }
    log('RTP countdown ended without a teleport (did the bot move?)');
    return false;
  }

  return { rtp };
}
module.exports = { attach };
