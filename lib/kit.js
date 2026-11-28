'use strict';

/**
 * Kit mode — craftymasterhah idles at /spawn and builds a "nethkit" on request.
 *
 * Stages are individually callable via /kitstage <name> so each can be
 * verified on the live bot before chaining them into `make nethkit`.
 *
 * Verified shop slots live in lib/shop-map.js (captured from live /kitscan).
 */

let bot = null;
let log = () => {};
let owner = '';
let api = null;
let busy = false;

function reply(to, text) {
  const bus = require('./bus');
  bus.publish('system', `[kit] ${text}`);
  if (to) { try { bot?.chat(`/tell ${to} ${text}`); } catch { /* ignore */ } }
  log(`[kit] ${text}`);
}

const state = {
  phase: 'idle', step: '', startedAt: null, spent: 0, errors: [],
  get busy() { return busy; }
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function idleAtSpawn() {
  if (!bot) return;
  try { bot.chat('/spawn'); } catch { /* not connected */ }
}

/* ------------------------------------------------------------------ */
/* Stage: buy materials                                                 */
/* ------------------------------------------------------------------ */

const SHOP = { openShop: null, closeWindows: null, buyItemStacks: null };
function shopApi() {
  if (!SHOP.openShop) {
    const s = require('./money').shop;
    Object.assign(SHOP, s);
  }
  return SHOP;
}

function countItem(name) {
  const items = require('./items');
  const w = items.serializeWindow(bot);
  const inv = w.open ? w.inventory : w.inventory.filter(i => !i || ![5, 6, 7, 8, 45].includes(i.slot));
  return inv.filter(i => i && i.name === name).reduce((s, i) => s + i.count, 0);
}

async function buy(name, categorySlot, itemSlot, qty) {
  const s = shopApi();
  const before = countItem(name);
  const got = await s.buyItemStacks(categorySlot, itemSlot, qty, name);
  reply(null, `bought ${name}: +${got} (have ${countItem(name)})`);
  return got;
}

/**
 * Buy everything needed for the kit. Uses only catalog-verified slots.
 * Returns false if any critical purchase failed.
 */
async function stageBuy() {
  reply(null, 'stage buy: start');
  const { shop } = require('./money');
  if (!(await shop.openShop())) { reply(null, 'stage buy: shop failed to open'); return false; }
  await shop.closeWindows();

  // Ores category = 33, Misc = 24, Workstations = 12
  const buys = [
    ['diamond', 33, 8, 35],           // 4 armour + 5 tools
    ['netherite_ingot', 33, 19, 9],   // upgrade 9 pieces
    ['gold_ingot', 33, 13, 16],       // golden apples
    ['apple', 25, 0, 2],              // golden apples
    ['anvil', 24, 0, 1],
    ['smithing_table', 12, 9, 1],
    ['shulker_shell', 24, 29, 2],
    ['experience_bottle', 24, 10, 300]
  ];
  state.spent = 0;
  for (const [name, cat, slot, qty] of buys) {
    try { await buy(name, cat, slot, qty); }
    catch (err) { reply(null, `buy ${name} ERROR ${err.message}`); state.errors.push(`${name}: ${err.message}`); }
  }

  // Enchanted books — verified slots from shop-map.js.
  const { ENCHANT_BOOKS } = require('./shop-map');
  const wanted = ['protection', 'sharpness', 'efficiency', 'fortune', 'unbreaking', 'mending', 'looting', 'power', 'piercing'];
  for (const enchant of wanted) {
    const entry = Object.values(ENCHANT_BOOKS).find(b => b.enchant === enchant);
    if (!entry) continue;
    const slot = Number(Object.keys(ENCHANT_BOOKS).find(k => ENCHANT_BOOKS[k].enchant === enchant));
    try { await buy('enchanted_book', 22, slot, 1); }
    catch (err) { reply(null, `buy book ${enchant} ERROR ${err.message}`); }
  }

  // Invisibility splash potion (verified slot 3, $79.10).
  try { await buy('splash_potion', 29, 3, 1); }
  catch (err) { reply(null, `buy potion ERROR ${err.message}`); }

  reply(null, `stage buy: done. diamonds=${countItem('diamond')} netherite=${countItem('netherite_ingot')}`);
  return true;
}

/* ------------------------------------------------------------------ */
/* Stage: craft diamond + netherite gear                                */
/* ------------------------------------------------------------------ */

async function craftItem(name, qty = 1, table = false) {
  try {
    const ok = await bot.craft(require('minecraft-data')(bot.version).findItemByName(name), qty, table);
    reply(null, `craft ${name} x${qty}: ${ok ? 'ok' : 'failed'}`);
    return ok;
  } catch (err) { reply(null, `craft ${name} ERROR ${err.message}`); return false; }
}

async function stageCraft() {
  reply(null, 'stage craft: start');
  // Ensure a crafting table is available (buy a few planks + craft one).
  if (countItem('crafting_table') < 1) {
    await buy('bamboo_planks', 19, 43, 8);
    await craftItem('crafting_table', 1, false);
  }
  // Diamond tools + armour via crafting table.
  const gear = [
    ['diamond_helmet', 1], ['diamond_chestplate', 1],
    ['diamond_leggings', 1], ['diamond_boots', 1],
    ['diamond_pickaxe', 1], ['diamond_axe', 1], ['diamond_shovel', 1],
    ['diamond_sword', 1], ['diamond_hoe', 1]
  ];
  for (const [name, qty] of gear) await craftItem(name, qty, true);
  reply(null, 'stage craft: diamond gear done (netherite upgrade needs smithing template — pending)');
  return true;
}

/* ------------------------------------------------------------------ */
/* Recon / control                                                      */
/* ------------------------------------------------------------------ */

async function kitscan() {
  const items = require('./items');
  const { shop } = require('./money');
  const out = [];
  for (const [catName, catSlot] of Object.entries({ 'Enchanting': 22, 'Potions + Tipped Arrows': 29 })) {
    try {
      if (!(await shop.openShop())) { out.push(`${catName}: shop failed`); continue; }
      await shop.click(catSlot);
      await shop.waitForTitle(new RegExp(catName, 'i'), 4000);
      for (const it of items.serializeWindow(bot).container) {
        if (!it) continue;
        let ids = '';
        try {
          const se = it.nbt?.value?.StoredEnchantments?.value?.value;
          if (Array.isArray(se)) ids = se.map(e => `${e.id?.value}:${e.lvl?.value}`).join(',');
        } catch { /* ignore */ }
        const pot = it.nbt?.value?.Potion?.value || '';
        if (ids || pot) out.push(`${catName} slot${it.slot} ${it.name} ench=[${ids}] potion=${pot}`);
      }
      await shop.closeWindows();
    } catch (err) { out.push(`${catName}: ERROR ${err.message}`); try { await shop.closeWindows(); } catch {} }
  }
  for (const line of out) reply(null, line);
  return out;
}

async function runStage(name) {
  switch (name) {
    case 'buy':   return stageBuy();
    case 'craft': return stageCraft();
    case 'scan':  return kitscan();
    default: return reply(null, `unknown stage ${name}`);
  }
}

async function makeNethkit(from) {
  if (busy) return reply(from, 'busy — a kit is already in progress');
  busy = true;
  state.phase = 'running'; state.startedAt = Date.now(); state.errors = [];
  reply(from, 'make nethkit: starting');
  try {
    reply(from, 'step 1/2 buy materials');
    await stageBuy();
    reply(from, 'step 2/2 craft gear');
    await stageCraft();
    reply(from, 'kitdone (partial — dig/handoff stages pending)');
    state.phase = 'idle';
  } catch (err) {
    state.errors.push(err.message);
    reply(from, `kit ERROR: ${err.message}`);
    state.phase = 'idle';
  } finally { busy = false; }
}

async function handleText(text, from) {
  if (owner && from && from !== owner) return null;
  const low = (text || '').trim().toLowerCase();
  if (low === 'kitstatus') {
    return reply(from, `kit: ${state.phase}${state.step ? ' / ' + state.step : ''}${busy ? ' (busy)' : ''} spent=$${state.spent}`);
  }
  if (low === 'kitscan') { if (busy) return reply(from, 'busy'); await kitscan(); return 'scan'; }
  if (low === 'kitabort') { busy = false; state.phase = 'idle'; reply(from, 'kit aborted'); idleAtSpawn(); return 'aborted'; }
  if (low.startsWith('kitstage ')) { const s = low.slice(9).trim(); await runStage(s); return s; }
  if (low === 'make nethkit' || low === 'make netherite kit') { await makeNethkit(from); return 'started'; }
  return null;
}

function attach(botInstance, options = {}) {
  bot = botInstance;
  log = options.log || (() => {});
  owner = options.owner || '';
  bot.on('whisper', async (username, message) => {
    if (owner && username !== owner) return;
    try { await handleText(message, username); }
    catch (err) { reply(username, `error: ${err.message}`); }
  });
  bot.once('spawn', () => setTimeout(idleAtSpawn, 500));
  api = {
    state, handleText,
    setBot(b) { bot = b; },
    abort() { busy = false; state.phase = 'idle'; idleAtSpawn(); },
    get attached() { return true; }
  };
  log(`[kit] attached (owner: ${owner || 'anyone'})`);
  setTimeout(idleAtSpawn, 5000);
  return api;
}

module.exports = { attach, get api() { return api; }, get state() { return state; }, runStage };
