'use strict';
/**
 * Always-invisible manager for happyman.
 *
 * Every few seconds:
 *   1. read active potion effects (mineflayer exposes bot.effects)
 *   2. if invisibility is missing or nearly expired, use a held invis potion
 *   3. if none is in the inventory, scan the shop GUI for the potion category
 *      and the item whose name/NBT mentions invisibility, then buy one
 *
 * The shop slot discovery is dynamic — no hard-coded server-specific slot.
 * Override with HAPPYMAN_INVIS_CATEGORY / HAPPYMAN_INVIS_SLOT if desired.
 */
const money = require('./money');

let api = null;

function attach(bot, opts = {}) {
  if (api) return api;
  const {
    log = (...a) => console.log('[invis]', ...a),
    checkMs = 10000,
    minDurationMs = 60000,
    category = process.env.HAPPYMAN_INVIS_CATEGORY ? Number(process.env.HAPPYMAN_INVIS_CATEGORY) : null,
    slot = process.env.HAPPYMAN_INVIS_SLOT ? Number(process.env.HAPPYMAN_INVIS_SLOT) : null
  } = opts;
  const shop = money.shop;
  const state = {
    timer: null, busy: false, stopped: false,
    discovered: category !== null && slot !== null ? { category, slot } : null,
    lastCheck: 0, failures: 0
  };
  shop.setBot?.(bot);

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function items() { return bot.inventory.items() || []; }

  function invisEffect() {
    // mineflayer stores effects on bot.entity.effects keyed by numeric id.
    const effects = bot.entity?.effects || bot.effects || {};
    if (Array.isArray(effects)) {
      return effects.find(e => e && (e.id === 14 || /invis/i.test(String(e.name || ''))));
    }
    return effects[14] || Object.values(effects).find(e => e && (e.id === 14 || /invis/i.test(String(e.name || '')))) || null;
  }
  function isInvisible() {
    const e = invisEffect();
    return !!e && (Number(e.duration) || 0) * 1000 > minDurationMs;
  }
  function potionItem() {
    return items().find(i => i && /potion/i.test(i.name || '') && /invis/i.test(JSON.stringify(i.nbt || {})));
  }

  async function drink() {
    const potion = potionItem();
    if (!potion) return false;
    try {
      await bot.equip(potion, 'hand');
      bot.activateItem();
      await sleep(1800); // drinking animation / throw
      return true;
    } catch (err) { log(`use failed: ${err.message}`); return false; }
  }

  /** Find the invisibility potion in the shop by inspecting GUI items. */
  async function discover() {
    if (state.discovered) return state.discovered;
    if (!await shop.openShop()) { log('shop did not open'); return null; }
    const win = bot.currentWindow;
    if (!win) return null;
    let cat = -1;
    for (let i = 0; i < win.inventoryStart; i++) {
      const it = win.slots[i];
      if (it && /potion|brew/i.test(`${it.name} ${it.displayName || ''}`.toLowerCase())) { cat = i; break; }
    }
    if (cat === -1) { log('no potion category in shop'); await shop.closeWindows(); return null; }
    await shop.click(cat);
    const catWin = bot.currentWindow;
    if (!catWin) return null;
    let itemSlot = -1, itemName = null;
    for (let i = 0; i < catWin.inventoryStart; i++) {
      const it = catWin.slots[i];
      if (!it) continue;
      const text = `${it.name} ${it.displayName || ''} ${JSON.stringify(it.nbt || {})} ${JSON.stringify(it.lore || '')}`.toLowerCase();
      if (/invis/i.test(text)) { itemSlot = i; itemName = it.name; break; }
    }
    await shop.closeWindows();
    if (itemSlot === -1) { log('no invisibility potion found in potion category'); return null; }
    log(`found invisibility in shop: category ${cat}, slot ${itemSlot} (${itemName})`);
    state.discovered = { category: cat, slot: itemSlot, name: itemName };
    return state.discovered;
  }

  async function buy() {
    const found = await discover();
    if (!found) return false;
    try {
      const got = await shop.buyItem(found.category, found.slot, 1, found.name);
      log(`bought ${found.name}: +${got}, inventory ${potionItem() ? 'has potion' : 'still empty'}`);
      return got > 0 || !!potionItem();
    } catch (err) { log(`buy failed: ${err.message}`); return false; }
  }

  async function ensure() {
    if (state.busy || state.stopped) return false;
    state.busy = true;
    try {
      if (isInvisible()) return true;
      log(`not invisible (effect=${invisEffect()?.name || 'none'})`);
      if (await drink()) { log('invisibility restored from inventory potion'); return true; }
      if (await buy()) { await drink(); return true; }
      state.failures++;
      return false;
    } finally { state.busy = false; state.lastCheck = Date.now(); }
  }

  function start() {
    state.timer = setInterval(() => {
      if (!bot.entity) return;
      ensure().catch(err => log(`ensure error: ${err.message}`));
    }, checkMs);
    log(`armed (every ${Math.round(checkMs / 1000)}s)`);
    setTimeout(() => ensure().catch(() => {}), 3000);
  }
  function stop() { state.stopped = true; clearInterval(state.timer); }

  api = { ensure, start, stop, status: () => ({
    invisible: isInvisible(), effect: invisEffect()?.name || null,
    potion: !!potionItem(), discovered: state.discovered, failures: state.failures
  }) };
  start();
  return api;
}

module.exports = { attach, get attached() { return api; } };
