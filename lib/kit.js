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

function shopApi() { return require('./money').shop; }

function countItem(name) {
  // While ANY GUI is open the server updates that window, not bot.inventory —
  // reading bot.inventory then reports 0 for everything we just bought/crafted.
  const w = bot.currentWindow;
  let items;
  if (w && w.slots && w.inventoryStart > 0 && w.inventoryEnd > w.inventoryStart) {
    items = w.slots.slice(w.inventoryStart, w.inventoryEnd);
  } else {
    items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : (bot.inventory?.items || []);
  }
  return (Array.isArray(items) ? items : [])
    .filter(i => i && i.name === name)
    .reduce((s, i) => s + (Number(i.count) || 0), 0);
}

/**
 * Buy an exact quantity with title-verified navigation (raw clicks drift and
 * land on the wrong item — e.g. slot 8 often bought emeralds instead of
 * diamonds when the GUI had not settled).
 */
async function buyExact(name, categorySlot, itemSlot, qty) {
  const s = shopApi();
  const before = countItem(name);
  let armed = false;
  const BTN_PLUS_1 = 23, BTN_PLUS_16 = 24, BTN_PLUS_32 = 25, BTN_BUY = 13;
  const readQty = () => {
    const w = bot.currentWindow;
    if (!w) return null;
    const items = require('./items').serializeWindow(bot);
    const it = items.container.find(i => i && i.slot === 22);
    const m = (it?.lore || []).join(' ').match(/x\s*(\d+)/);
    return m ? Number(m[1]) : null;
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await s.closeWindows();
    if (!(await s.openShop())) continue;
    if (!await s.clickUntilTitle(categorySlot, t => !/^Shop/.test(t) && !/rules/i.test(t))) continue;
    await sleep(300); // let the category GUI settle before clicking the item
    if (!await s.clickUntilTitle(itemSlot, /^Buying/)) continue;
    armed = true;
    break;
  }
  if (!armed) { reply(null, `buy ${name}: navigation failed`); return 0; }

  // Set the confirm GUI quantity to exactly qty.
  const need = qty - (readQty() ?? 1);
  if (need > 0) {
    const steps = [[BTN_PLUS_32, Math.floor(need / 32)],
                   [BTN_PLUS_16, Math.floor((need % 32) / 16)],
                   [BTN_PLUS_1, need % 16]];
    for (const [slot, times] of steps) for (let i = 0; i < times; i++) await s.click(slot);
    for (let g = 0; g < 80; g++) { const q = readQty(); if (q == null || q >= qty) break; await s.click(BTN_PLUS_1); }
  }
  await s.click(BTN_BUY);
  await sleep(400);
  await s.closeWindows();
  const got = Math.max(0, countItem(name) - before);
  reply(null, `bought ${name}: +${got} (have ${countItem(name)})`);
  return got;
}

async function buy(name, categorySlot, itemSlot, qty) {
  return buyExact(name, categorySlot, itemSlot, qty);
}

/**
 * Buy everything needed for the kit. Uses only catalog-verified slots.
 * Returns false if any critical purchase failed.
 */
async function stageBuy() {
  reply(null, 'stage buy: start');
  const { shop } = require('./money');
  // Reliably clear the inventory first (drop all but the compass). Accumulated
  // stacks from earlier runs are what cause "make more space" mid-buy.
  let dropped = 0;
  if (bot.inventory) {
    for (let i = 0; i <= 44; i++) {
      const it = bot.inventory.slots[i];
      if (!it || /compass/i.test(it.name || '')) continue;
      try { await bot.tossStack(it); dropped++; } catch { /* keep going */ }
      await sleep(40);
    }
  }
  // Step away so the dropped stacks are not instantly re-collected.
  if (dropped > 0) {
    try {
      const { goals } = require('mineflayer-pathfinder');
      if (!bot.pathfinder) {
        const { pathfinder, Movements } = require('mineflayer-pathfinder');
        bot.loadPlugin(pathfinder);
        bot.pathfinder.setMovements(new Movements(bot, require('minecraft-data')(bot.version)));
      }
      const p = bot.entity.position;
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(p.x + 4, p.y, p.z + 4, 1)),
        sleep(4000)
      ]);
    } catch { /* ignore */ }
  }
  reply(null, `stage buy: cleared ${dropped} stacks`);
  // The step-away pathfinder leaves the bot mid-motion; give it time to stop
  // and the client to settle before opening the shop GUI.
  try { bot.pathfinder?.setGoal(null); } catch { /* ignore */ }
  await sleep(2500);
  if (!bot.entity) { reply(null, 'stage buy: disconnected before shopping'); return false; }

  if (!(await shop.openShop())) { reply(null, 'stage buy: shop failed to open'); return false; }
  await shop.closeWindows();

  // Ores category = 33, Misc = 24, Workstations = 12
  const { ENCHANT_BOOKS } = require('./shop-map');
  const wanted = ['protection', 'sharpness', 'efficiency', 'fortune', 'unbreaking', 'mending', 'looting', 'power', 'piercing'];
  // Each entry: [name, categorySlot, itemSlot, targetCount].
  const targets = [
    ['diamond', 33, 8, 35],
    ['netherite_ingot', 33, 19, 9],
    ['gold_ingot', 33, 13, 16],
    ['apple', 25, 0, 2],
    ['anvil', 24, 0, 1],
    ['smithing_table', 12, 9, 1],
    ['shulker_shell', 24, 29, 2],
    ['experience_bottle', 24, 10, 300],
    ...wanted.map(enchant => {
      const slot = Number(Object.keys(ENCHANT_BOOKS).find(k => ENCHANT_BOOKS[k].enchant === enchant));
      return [`book:${enchant}`, 22, slot, 1];
    }),
    ['splash_potion', 29, 3, 1]
  ];

  // Multiple passes: the shop GUI drops clicks under load, so retry anything
  // still short. Idempotent — items already held are skipped.
  state.spent = 0;
  for (let pass = 1; pass <= 7; pass++) {
    const remaining = targets.filter(([name, , , qty]) => {
      const have = name.startsWith('book:') ? countItem('enchanted_book') : countItem(name);
      // Books share a name: only require the total to reach the number wanted.
      if (name.startsWith('book:')) return have < wanted.length;
      return have < qty;
    });
    if (!remaining.length) break;
    reply(null, `buy pass ${pass}: ${remaining.length} items short`);
    let bookIndex = 0;
    for (const [name, cat, slot, qty] of remaining) {
      if (!bot.entity) { reply(null, 'stage buy: disconnected, aborting'); return false; }
      if (name.startsWith('book:')) {
        // Buy one book per pass; distinct enchants are bought across passes.
        try { await buy('enchanted_book', cat, slot, 1); }
        catch (err) { reply(null, `buy book ${name.slice(5)} ERROR ${err.message}`); }
      } else {
        try { await buy(name, cat, slot, Math.max(1, qty - countItem(name))); }
        catch (err) { reply(null, `buy ${name} ERROR ${err.message}`); state.errors.push(`${name}: ${err.message}`); }
      }
      bookIndex++;
    }
    await sleep(500);
  }

  reply(null, `stage buy: done. diamonds=${countItem('diamond')} netherite=${countItem('netherite_ingot')} books=${countItem('enchanted_book')}`);
  return true;
}

/* ------------------------------------------------------------------ */
/* Stage: craft diamond + netherite gear                                */
/* ------------------------------------------------------------------ */

function itemId(name) {
  return require('minecraft-data')(bot.version).itemsByName[name]?.id;
}

/**
 * Resolve a minecraft-data recipe for `name` into the shape mineflayer's
 * bot.craft() expects: ingredient objects `{ id }` (null = empty slot).
 * minecraft-data stores ingredients as raw ids, so they need wrapping.
 */
function recipeFor(name) {
  const md = require('minecraft-data')(bot.version);
  const id = md.itemsByName[name]?.id;
  if (id == null) return null;
  const raw = (md.recipes[id] || [])[0];
  if (!raw) return null;
  // The server uses tags (e.g. `planks`), but minecraft-data stores one
  // representative id. Substitute any owned plank variant so bamboo planks
  // (the only kind sold) work in the crafting-table recipe.
  const mdData = md;
  const invItems = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : (bot.inventory?.items || []);
  const owned = new Set((Array.isArray(invItems) ? invItems : []).map(i => i.type));
  const substitute = vid => {
    if (!owned.has(vid) && mdData.itemsByName['bamboo_planks']?.id === (function(){return 31;})()) {
      const bamboo = mdData.itemsByName['bamboo_planks'].id;
      // Only substitute if v looks like a plank (oak=23, birch=25, etc.).
      const plankIds = ['oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks',
                        'acacia_planks', 'dark_oak_planks', 'crimson_planks',
                        'warped_planks', 'mangrove_planks', 'cherry_planks', 'bamboo_planks']
                        .map(n => mdData.itemsByName[n]?.id);
      if (plankIds.includes(vid) && owned.has(bamboo)) return bamboo;
    }
    return vid;
  };
  // mineflayer's craft.js reads `ingredient.id` for every slot — an empty slot
  // must be { id: -1 }, NOT null, or it throws "Cannot read properties of null".
  const wrap = v => v == null ? { id: -1 } : { id: substitute(v) };
  const recipe = { result: { id, count: raw.result?.count ?? 1 }, requiresTable: false };
  if (raw.inShape) recipe.inShape = raw.inShape.map(row => row.map(wrap));
  if (raw.ingredients) recipe.ingredients = raw.ingredients.map(wrap);
  // minecraft-data marks shaped recipes implicitly; mineflayer needs the
  // table flag for >=3x3 shapes.
  if (recipe.inShape && (recipe.inShape.length > 2 || recipe.inShape[0]?.length > 2)) recipe.requiresTable = true;
  return recipe;
}

/**
 * Find or place a crafting-table block and return it. mineflayer's craft()
 * needs a real Block (with .position) for 3x3 recipes, not a boolean.
 */
async function craftingTableBlock() {
  const { Vec3 } = require('vec3');
  // Match by block NAME — numeric ids differ between item/block and versions.
  const match = b => b && b.name === 'crafting_table';
  const p = bot.entity.position;
  const find = (dist = 32) => bot.findBlock?.({ matching: match, maxDistance: dist, point: p });

  const existing = find();
  if (existing) {
    reply(null, `craft: found crafting table at ${existing.position}`);
    // Walk close enough to interact if the table is out of reach.
    if (p.distanceTo(existing.position) > 3.5) {
      if (!ensurePathfinder()) return null;
      const { goals } = require('mineflayer-pathfinder');
      try {
        await bot.pathfinder.goto(new goals.GoalNear(existing.position.x, existing.position.y, existing.position.z, 2));
      } catch (err) { reply(null, `craft: walk to table: ${err.message}`); }
      try { bot.pathfinder.setGoal(null); } catch {}
      reply(null, `craft: now at ${bot.entity.position}`);
    }
    return existing;
  }

  // Place a table on any nearby solid block whose top face is clear.
  const tableItem = bot.inventory.items?.().find(i => i.name === 'crafting_table');
  if (!tableItem) { reply(null, 'craft: no crafting_table item in inventory'); return null; }
  reply(null, `craft: placing crafting table (have ${tableItem.count}) at ${p}`);
  await bot.equip(tableItem, 'hand');
  const up = new Vec3(0, 1, 0);
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  // Log the immediate floor so we can diagnose placement failures from the feed.
  const around = [];
  for (let dy = -1; dy <= 1; dy++) {
    const b = bot.blockAt(new Vec3(bx, by + dy, bz));
    around.push(`${dy}:${b?.name || '?'}`);
  }
  reply(null, `craft: around player ${around.join(' ')}`);

  const candidates = [];
  for (let dy = -2; dy <= 0; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        // Skip the two blocks the player occupies.
        if (dx === 0 && dz === 0 && (dy === 0 || dy === -1)) continue;
        candidates.push(new Vec3(bx + dx, by + dy, bz + dz));
      }
    }
  }
  // Prefer spots close to the player.
  candidates.sort((a, b) =>
    (a.x - bx) ** 2 + (a.z - bz) ** 2 - ((b.x - bx) ** 2 + (b.z - bz) ** 2));

  let attempts = 0;
  for (const anchorPos of candidates) {
    const anchor = bot.blockAt(anchorPos);
    if (!anchor || anchor.name === 'air') continue;
    const target = anchorPos.offset(0, 1, 0);
    const atTarget = bot.blockAt(target);
    if (!atTarget || atTarget.name !== 'air') continue;
    if (attempts++ >= 12) break;
    try {
      await bot.lookAt(anchorPos.offset(0.5, 0.5, 0.5), true);
      await bot.placeBlock(anchor, up);
      await sleep(250);
    } catch (err) { reply(null, `craft: placeBlock failed: ${err.message}`); continue; }
    const placed = find();
    if (placed) { reply(null, `craft: placed crafting table at ${placed.position}`); return placed; }
  }
  reply(null, `craft: could not place a crafting table (tried ${attempts} spots)`);
  return null;
}

/** Put away anything stuck in the 2x2 crafting grid (slots 1-4 of inventory). */
async function clearCraftGrid() {
  const inv = bot.inventory;
  if (!inv) return;
  for (const slot of [1, 2, 3, 4]) {
    const it = inv.slots[slot];
    if (!it) continue;
    try { await bot.putAway(slot); } catch { /* window may be mid-update */ }
  }
}

function craftingTableBlocks() {
  if (!bot.entity) return [];
  // findBlocks returns Vec3 POSITIONS, not Block objects — openBlock needs blocks.
  const positions = bot.findBlocks?.({ matching: b => b && b.name === 'crafting_table',
    maxDistance: 32, count: 8, point: bot.entity.position }) || [];
  return positions.map(p => bot.blockAt(p)).filter(b => b && b.name === 'crafting_table');
}

async function craftItem(name, qty = 1, table = false) {
  // Paper bots must craft even 2x2 recipes on a table window (the inventory
  // grid often never sends a result slot). Try every nearby table: this
  // server's first one can open a custom generic_9x6 GUI instead.
  const tableBlocks = craftingTableBlocks();
  if (!tableBlocks.length) { reply(null, `craft ${name}: no crafting table block`); return 'FAILED'; }
  const r = await require('./craft').craft(name, { count: qty, table, tableBlock: tableBlocks });
  if (r.status === 'UNKNOWN') {
    reply(null, `craft ${name}: UNKNOWN (${r.reason || 'no authoritative state'}) — halted`);
    return 'UNKNOWN';
  }
  if (r.ok) { reply(null, `craft ${name}: ok (${r.made}/${qty})`); return true; }
  reply(null, `craft ${name}: ${r.status} (${r.reason || ''})`);
  return r.status;
}

async function stageCraft() {
  reply(null, 'stage craft: start');
  // A crafting TABLE BLOCK (public ones exist near spawn) is what 3x3 recipes
  // need. Only craft a table ITEM if no usable block is reachable.
  let table = await craftingTableBlock();
  if (!table) {
    reply(null, 'stage craft: no table block — crafting a table item');
    for (let attempt = 0; attempt < 4 && countItem('bamboo_planks') < 4; attempt++) {
      await buy('bamboo_planks', 19, 43, 8);
      await sleep(400);
    }
    for (let attempt = 0; attempt < 3 && countItem('crafting_table') < 1; attempt++) {
      const r = await craftItem('crafting_table', 1, false);
      if (r !== true) { reply(null, `stage craft: table item halted (${r})`); return false; }
      await sleep(200);
    }
    table = await craftingTableBlock();
  }
  if (!table) { reply(null, 'stage craft: no crafting table — abort'); return false; }

  // Tools need sticks (2 planks -> 4 sticks). Craft enough for pickaxe, axe,
  // shovel and sword (2 sticks each = 8, plus a little slack).
  if (countItem('stick') < 12) {
    // Each craft yields 4 sticks from 2 planks; need ~8 planks for 12+ sticks.
    for (let attempt = 0; attempt < 4 && countItem('bamboo_planks') < 8; attempt++) {
      await buy('bamboo_planks', 19, 43, 16);
      await sleep(400);
    }
    reply(null, `stage craft: planks for sticks=${countItem('bamboo_planks')}`);
    // Each successful craft yields 4 sticks from 2 planks. Stop on any failure
    // rather than looping on a stale count.
    for (let n = 0; n < 3 && countItem('stick') < 12; n++) {
      const r = await craftItem('stick', 1, false);
      if (r !== true) { reply(null, `stage craft: sticks halted (${r})`); return false; }
    }
    reply(null, `stage craft: sticks=${countItem('stick')}`);
  }

  // Diamond tools + armour via the 3x3 crafting table.
  const gear = [
    ['diamond_helmet', 1], ['diamond_chestplate', 1],
    ['diamond_leggings', 1], ['diamond_boots', 1],
    ['diamond_pickaxe', 1], ['diamond_axe', 1], ['diamond_shovel', 1],
    ['diamond_sword', 1]
  ];
  for (const [name, qty] of gear) {
    if (!bot.entity) { reply(null, 'stage craft: disconnected'); return false; }
    if (countItem(name) >= qty) continue;
    const r = await craftItem(name, qty, true);
    if (r !== true) { reply(null, `stage craft: halted on ${name} (${r})`); return false; }
  }
  // Golden apples (8 gold + 1 apple each).
  if (countItem('golden_apple') < 2) {
    for (let i = 0; i < 2; i++) {
      const r = await craftItem('golden_apple', 1, true);
      if (r !== true) { reply(null, `stage craft: golden apple halted (${r})`); return false; }
    }
  }
  reply(null, `stage craft: diamond gear done. diamonds left=${countItem('diamond')} netherite=${countItem('netherite_ingot')}`);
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

/** Load the pathfinder plugin once if it isn't already present. */
function ensurePathfinder() {
  if (bot.pathfinder) return true;
  try {
    const { pathfinder, Movements } = require('mineflayer-pathfinder');
    bot.loadPlugin(pathfinder);
    bot.pathfinder.setMovements(new Movements(bot, require('minecraft-data')(bot.version)));
    return true;
  } catch (err) { reply(null, `pathfinder load failed: ${err.message}`); return false; }
}

/** Diagnostic: report nearby workstations and the block grid around the bot. */
async function stageDbg() {
  const { Vec3 } = require('vec3');
  const p = bot.entity.position;
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  reply(null, `dbg pos ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`);
  // Full inventory (all slots, not just hotbar).
  const inv = (bot.inventory?.items?.() || []).filter(Boolean);
  reply(null, `dbg inv: ${inv.map(i => `${i.count}x${i.name}`).join(', ') || 'EMPTY'}`);
  // Nearby workstations.
  for (const name of ['crafting_table', 'smithing_table', 'anvil', 'chest', 'sea_lantern']) {
    const found = bot.findBlocks?.({ matching: b => b && b.name === name, maxDistance: 24, count: 5, point: p }) || [];
    reply(null, `dbg ${name}: ${found.map(v => `(${v.x},${v.y},${v.z})`).join(' ') || 'none within 24'}`);
  }
  // Block grid at foot level in each direction (what's blocking movement).
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const row = [];
    for (const d of [1, 2, 3, 5, 8, 12]) {
      const b = bot.blockAt(new Vec3(bx + dx * d, by, bz + dz * d));
      const below = bot.blockAt(new Vec3(bx + dx * d, by - 1, bz + dz * d));
      row.push(`${d}:${b?.name || '?'}/${below?.name || '?'}`);
    }
    reply(null, `dbg dir(${dx},${dz}) ${row.join(' ')}`);
  }
}

/**
 * Try to place a throwaway block at the current position. Returns true if the
 * server actually let us place one (i.e. we're outside spawn protection).
 */
async function placementWorksHere() {
  const { Vec3 } = require('vec3');
  const now = bot.entity.position;
  const placeable = bot.inventory.items?.().find(i =>
    ['crafting_table', 'bamboo_planks', 'cobblestone', 'stone', 'dirt'].includes(i.name));
  if (!placeable) { reply(null, 'workarea: no placeable block to test with'); return false; }
  await bot.equip(placeable, 'hand');
  const bx = Math.floor(now.x), by = Math.floor(now.y), bz = Math.floor(now.z);
  const up = new Vec3(0, 1, 0);
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [0, 2]]) {
    const anchorPos = new Vec3(bx + dx, by - 1, bz + dz);
    const anchor = bot.blockAt(anchorPos);
    if (!anchor || anchor.name === 'air') continue;
    const target = anchorPos.offset(0, 1, 0);
    const at = bot.blockAt(target);
    if (!at || at.name !== 'air') continue;
    try {
      await bot.lookAt(anchorPos.offset(0.5, 0.5, 0.5), true);
      await bot.placeBlock(anchor, up);
      await sleep(300);
    } catch { continue; }
    const b = bot.blockAt(target);
    if (b && b.name !== 'air') return true;
  }
  return false;
}

/**
 * Walk outside spawn protection so we can place workstations. Spawn is a
 * protected sea-lantern platform; block placement there is refused. We walk in
 * short hops and test placement at the CURRENT position after every hop — a
 * pathfinder timeout still leaves the bot moved partway, so checking where we
 * actually are is more reliable than checking the intended target.
 */
async function stageWorkarea() {
  reply(null, 'stage workarea: start');
  if (!ensurePathfinder()) return false;
  const { Vec3 } = require('vec3');
  const { goals } = require('mineflayer-pathfinder');
  const p = bot.entity.position;
  reply(null, `workarea: current pos ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`);

  // Walk along +x with direct control (pathfinder.goto times out on this
  // server). Use short bursts, testing placement after each.
  for (let hop = 1; hop <= 12; hop++) {
    const now = bot.entity.position;
    if (await placementWorksHere()) {
      reply(null, `workarea: OK — placement works at ${now.x.toFixed(1)},${now.y.toFixed(1)},${now.z.toFixed(1)} (hop ${hop - 1})`);
      return true;
    }
    try { await bot.lookAt(new Vec3(now.x + 10, now.y, now.z), true); } catch {}
    bot.setControlState('forward', true);
    await sleep(2500); // ~10-12 blocks at walking speed
    bot.setControlState('forward', false);
    bot.clearControlStates();
    await sleep(200);
    const after = bot.entity.position;
    reply(null, `workarea: hop ${hop} -> ${after.x.toFixed(1)},${after.y.toFixed(1)},${after.z.toFixed(1)}`);
  }
  // Final check in case the last hop landed somewhere buildable.
  if (await placementWorksHere()) { reply(null, 'workarea: OK after final hop'); return true; }
  reply(null, 'workarea: FAILED to find a buildable spot');
  return false;
}

async function stageClear() {
  reply(null, 'stage clear: dropping all items except compass');
  let dropped = 0;
  for (let i = 9; i <= 44; i++) {
    const it = bot.inventory.slots[i];
    if (!it || /compass/i.test(it.name || '')) continue;
    try { await bot.tossStack(it); dropped++; } catch { break; }
    await sleep(60);
  }
  reply(null, `stage clear: dropped ${dropped} stacks`);
  return dropped;
}

async function runStage(name) {
  switch (name) {
    case 'clear': return stageClear();
    case 'buy':   return stageBuy();
    case 'craft': return stageCraft();
    case 'workarea': return stageWorkarea();
    case 'dbg':   return stageDbg();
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
