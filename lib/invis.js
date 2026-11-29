'use strict';
/**
 * Always-invisible manager for happyman.
 *
 * Every few seconds:
 *   1. read the active invisibility effect (mineflayer: bot.entity.effects[14])
 *   2. if missing or nearly expired, drink an invisibility potion in inventory
 *   3. if none is held, find it in the lifesteal /shop GUI, buy and drink it
 *
 * GUI discovery is dynamic: category by "potion" name, item by
 * "invisibility" in its custom name/lore/NBT. Override the slots with
 * HAPPYMAN_INVIS_CATEGORY / HAPPYMAN_INVIS_SLOT if discovery fails.
 */
const money = require('./money');
const { text, itemText } = require('./textcomp');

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
    lastCheck: 0, failures: 0, lastFailLog: 0, paused: false
  };
  shop.setBot?.(bot);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const items = () => bot.inventory.items() || [];
  const invisEffect = () => {
    const effects = bot.entity?.effects || bot.effects || {};
    if (Array.isArray(effects)) {
      return effects.find(e => e && ((e.id === 13 || e.id === 14) || /invis/i.test(String(e.name || '')))) || null;
    }
    return effects[13] || effects[14] || Object.values(effects).find(e => e && ((e.id === 13 || e.id === 14) || /invis/i.test(String(e.name || '')))) || null;
  };
  const isInvisible = () => {
    const e = invisEffect();
    return !!e && (Number(e.duration) || 0) * 1000 > minDurationMs;
  };
  const potionItem = () => items().find(i => i && /potion/i.test(i.name || '') &&
    (/invis/i.test(JSON.stringify(i.nbt || {})) || /invis/i.test(JSON.stringify(i.components || {}))));

  async function drink(any = false) {
    const potion = any ? items().find(i => i && /potion/i.test(i.name || '')) : potionItem();
    if (!potion) return false;
    try {
      await bot.equip(potion, 'hand');
      bot.activateItem();
      await sleep(1800);
      return true;
    } catch (err) { log(`use failed: ${err.message}`); return false; }
  }

  async function waitWindow(pattern, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (bot.currentWindow && pattern.test(text(bot.currentWindow.title))) return bot.currentWindow;
      await sleep(150);
    }
    return null;
  }
  async function openShop() {
    try { await shop.closeWindows(); } catch {}
    await sleep(300);
    bot.chat('/shop');
    const win = await waitWindow(/shop/i, 7000);
    if (!win) return false;
    await sleep(600); // GUI items settle
    return true;
  }

  async function discover() {
    if (state.discovered) return state.discovered;
    if (!await openShop()) { log('shop did not open'); return null; }
    const win = bot.currentWindow;
    let cat = -1;
    for (let i = 0; i < win.inventoryStart; i++) {
      const it = win.slots[i];
      if (it && /potion/i.test(`${it.name} ${itemText(it)}`)) { cat = i; break; }
    }
    if (cat === -1) { log('no potion category in shop'); await shop.closeWindows(); return null; }
    const before = text(win.title);
    for (let attempt = 0; attempt < 3; attempt++) {
      await bot.clickWindow(cat, 0, 0).catch(() => {});
      await sleep(700);
      if (bot.currentWindow && text(bot.currentWindow.title) !== before) break;
    }
    const pw = bot.currentWindow;
    if (!pw) return null;
    let itemSlot = -1, itemName = null;
    for (let i = 0; i < pw.inventoryStart; i++) {
      const it = pw.slots[i];
      if (!it) continue;
      const label = itemText(it);
      if (/invis/i.test(label) || /invis/i.test(JSON.stringify(it.nbt || {}))) {
        itemSlot = i; itemName = it.name; break;
      }
    }
    await shop.closeWindows?.();
    if (itemSlot === -1) {
      // This server's shop shows only "Buy Price / Sell Price" for potions —
      // no effect name. Set HAPPYMAN_INVIS_TRY_SLOTS=1 to buy one potion at a
      // time, read its NBT, and cache the slot that yields invisibility.
      if (process.env.HAPPYMAN_INVIS_TRY_SLOTS !== '1') {
        log('potions have no visible effect names — set HAPPYMAN_INVIS_TRY_SLOTS=1 or HAPPYMAN_INVIS_SLOT=<n>');
        await shop.closeWindows?.();
        return null;
      }
      state.trySlot = (state.trySlot ?? -1) + 1;
      if (state.trySlot >= pw.inventoryStart) { state.trySlot = 0; }
      log(`probing potion slot ${state.trySlot} for invisibility`);
      return { category: cat, slot: state.trySlot, name: 'splash_potion', probe: true };
    }
    log(`found invisibility: category ${cat}, item ${itemSlot} (${itemName})`);
    state.discovered = { category: cat, slot: itemSlot, name: itemName };
    return state.discovered;
  }

  async function buy() {
    const found = await discover();
    if (!found) return false;
    if (!await openShop()) return false;
    try {
      await bot.clickWindow(found.category, 0, 0);
      await sleep(800);
      await bot.clickWindow(found.slot, 0, 0);
      await sleep(800);
      // Buying GUI: chest (31) switches to stacks; 13 is "Click to purchase".
      await bot.clickWindow(31, 0, 0).catch(() => {});
      await sleep(700);
      await bot.clickWindow(13, 0, 0).catch(() => {});
      await sleep(1200);
      const got = potionItem();
      if (got) {
        state.discovered = { category: found.category, slot: found.slot, name: found.name };
        log(`bought invisibility potion from slot ${found.slot}`);
        await shop.closeWindows?.();
        return true;
      }
      if (found.probe) {
        // Drink the bought potion and check the actual potion effect — the
        // shop only exposes a numeric potionId, not a readable effect name.
        let worked = false;
        if (await drink(true)) {
          for (let t = 0; t < 12 && !isInvisible(); t++) await sleep(700);
          worked = isInvisible();
        }
        if (worked) {
          state.discovered = { category: found.category, slot: found.slot, name: found.name };
          log(`FOUND invisibility potion at shop slot ${found.slot}`);
          await shop.closeWindows?.();
          return true;
        }
        for (const wrong of items().filter(i => i && /potion/i.test(i.name || ''))) {
          try { await bot.dropItem(wrong); } catch {}
        }
        log(`slot ${found.slot} was not invisibility — dropped and trying next`);
      } else log('purchase did not yield a potion');
      await shop.closeWindows?.();
      return false;
    } catch (err) { log(`buy failed: ${err.message}`); return false; }
  }

  async function ensure() {
    if (state.busy || state.stopped || state.paused) return false;
    state.busy = true;
    try {
      if (isInvisible()) return true;
      if (await drink()) { log('invisibility restored from held potion'); return true; }
      const ok = await buy();
      if (ok) await drink();
      if (!ok && Date.now() - state.lastFailLog > 60000) {
        log(`cannot become invisible (effect=${invisEffect()?.name || 'none'}, shop unavailable)`);
        state.lastFailLog = Date.now();
      }
      if (!ok) state.failures++;
      return ok;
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

  api = { ensure, start, stop, pause: v => { state.paused = !!v; }, status: () => ({
    invisible: isInvisible(), effect: invisEffect()?.name || null,
    potion: !!potionItem(), discovered: state.discovered, failures: state.failures
  }) };
  start();
  return api;
}

module.exports = { attach, get attached() { return api; } };
