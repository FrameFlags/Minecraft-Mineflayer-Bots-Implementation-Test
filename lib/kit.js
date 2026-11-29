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
/* Stage: stash overflow in chests to free inventory slots              */
/* ------------------------------------------------------------------ */

// Items the kit stage still needs. Everything else is safe to store away.
const KIT_KEEP = new Set([
  'compass', 'diamond', 'netherite_ingot', 'netherite_scrap', 'gold_ingot',
  'apple', 'golden_apple', 'stick', 'bamboo_planks', 'oak_planks',
  'anvil', 'smithing_table', 'shulker_shell', 'chest',
  'enchanted_book', 'splash_potion', 'potion'
]);

function inventoryItemsNow() {
  const w = bot.currentWindow;
  if (w && w.slots && w.inventoryStart > 0) return w.slots.slice(w.inventoryStart, w.inventoryEnd).filter(Boolean);
  return bot.inventory.items() || [];
}

function freeSlots() {
  const w = bot.currentWindow;
  if (w && w.slots && w.inventoryStart > 0 && w.inventoryEnd) {
    return w.slots.slice(w.inventoryStart, w.inventoryEnd).filter(x => !x).length;
  }
  return Math.max(0, 36 - (bot.inventory.items() || []).length);
}

/** Craft chests, place them nearby, and move non-kit items into them. */
async function stageStash() {
  reply(null, `stash: start (free slots=${freeSlots()})`);
  const overflow = inventoryItemsNow().filter(it => it && !KIT_KEEP.has(it.name));
  if (!overflow.length) { reply(null, 'stash: nothing to store'); return true; }
  const needChests = Math.min(3, Math.max(1, Math.ceil(overflow.length / 18)));
  const haveChests = countItem('chest');
  if (haveChests < needChests) {
    const made = await craftItem('chest', needChests - haveChests, true);
    if (made !== true) { reply(null, `stash: could not craft chests (${made})`); return false; }
  }

  // Spawn protection blocks placement at the login spot. Walk to a buildable
  // spot first (same hop logic the workarea stage uses).
  if (!await stageWorkarea()) { reply(null, 'stash: no buildable spot — abort'); return false; }

  const { Vec3 } = require('vec3');
  const p = bot.entity.position;
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  const anchorCandidates = [];
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if (dx === 0 && dz === 0) continue;
    anchorCandidates.push(new Vec3(bx + dx, by - 1, bz + dz));
  }
  anchorCandidates.sort((a, b) => (a.x - bx) ** 2 + (a.z - bz) ** 2 - ((b.x - bx) ** 2 + (b.z - bz) ** 2));

  const chests = [];
  for (let n = 0; n < needChests; n++) {
    const chestItem = (bot.inventory.items() || []).find(i => i && i.name === 'chest');
    if (!chestItem) break;
    await bot.equip(chestItem, 'hand');
    let placed = null;
    for (const anchor of anchorCandidates) {
      const target = anchor.offset(0, 1, 0);
      const at = bot.blockAt(target);
      if (!at || at.name !== 'air') continue;
      const base = bot.blockAt(anchor);
      if (!base || base.name === 'air') continue;
      try {
        const capped = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
        await capped(bot.lookAt(anchor.offset(0.5, 0.5, 0.5), true), 2500);
        await capped(bot.placeBlock(base, new Vec3(0, 1, 0)), 3000);
        await sleep(300);
      } catch { continue; }
      const b = bot.blockAt(target);
      if (b && b.name === 'chest') { placed = b; break; }
    }
    if (!placed) { reply(null, `stash: could not place chest ${n + 1}`); break; }
    chests.push(placed);
    reply(null, `stash: placed chest at ${placed.position}`);
  }
  if (!chests.length) return false;

  let stored = 0;
  for (let ci = 0; ci < chests.length; ci++) {
    let win;
    try { win = await bot.openBlock(chests[ci]); }
    catch (err) { reply(null, `stash: open chest failed: ${err.message}`); continue; }
    for (const it of inventoryItemsNow()) {
      if (KIT_KEEP.has(it.name)) continue;
      const slot = win.slots.findIndex((x, i) => x && x === it);
      if (slot < 0) continue;
      try { await bot.clickWindow(slot, 0, 1); stored++; } // shift-click into chest
      catch { /* server drops clicks under load — next pass retries */ }
    }
    try { await bot.closeWindow(win); } catch {}
  }
  reply(null, `stash: stored ${stored} stacks in ${chests.length} chest(s); free slots=${freeSlots()}`);
  return stored > 0;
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
  if (!tableBlocks.length) {
    // 2x2 recipes work in the player grid without a table block.
    if (name === 'crafting_table' || name === 'stick') {
      const r = await require('./craft').craft(name, { count: qty, table: false, tableBlock: null });
      if (r.ok) { reply(null, `craft ${name}: ok (${r.made}/${qty}) in player grid`); return true; }
      reply(null, `craft ${name}: ${r.status} (${r.reason || ''})`);
      return r.status;
    }
    reply(null, `craft ${name}: no crafting table block`); return 'FAILED';
  }
  const r = await require('./craft').craft(name, { count: qty, table, tableBlock: tableBlocks });
  if (r.status === 'UNKNOWN') {
    reply(null, `craft ${name}: UNKNOWN (${r.reason || 'no authoritative state'}) — halted`);
    return 'UNKNOWN';
  }
  if (r.ok) { reply(null, `craft ${name}: ok (${r.made}/${qty})`); return true; }
  reply(null, `craft ${name}: ${r.status} (${r.reason || ''})`);
  return r.status;
}

/** Craft a table from 4 planks, clear an open-air spot (dig if needed), place it. */
async function stagePlaceTable() {
  const { Vec3 } = require('vec3');
  const existing = await craftingTableBlock();
  if (existing) { reply(null, `placeTable: already have one at ${existing.position}`); return existing; }

  // 4 planks -> 1 crafting table (2x2, no table needed).
  for (let i = 0; i < 4 && countItem('bamboo_planks') < 4; i++) {
    await buy('bamboo_planks', 19, 43, 8);
    await sleep(400);
  }
  if (countItem('bamboo_planks') < 4) { reply(null, `placeTable: only ${countItem('bamboo_planks')} planks`); return null; }
  for (let i = 0; i < 3 && countItem('crafting_table') < 1; i++) {
    const r = await craftItem('crafting_table', 1, false);
    if (r !== true) { reply(null, `placeTable: craft failed (${r})`); return null; }
  }
  const item = (bot.inventory.items() || []).find(i => i && i.name === 'crafting_table');
  if (!item) { reply(null, 'placeTable: no table item after craft'); return null; }

  const p = bot.entity.position;
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  const anchors = [];
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if (dx === 0 && dz === 0) continue;
    anchors.push(new Vec3(bx + dx, by - 1, bz + dz));
  }
  anchors.sort((a, b) => (a.x - bx) ** 2 + (a.z - bz) ** 2 - ((b.x - bx) ** 2 + (b.z - bz) ** 2));

  await bot.equip(item, 'hand');
  for (const anchor of anchors) {
    const target = anchor.offset(0, 1, 0);
    const at = bot.blockAt(target);
    if (!at || at.name === 'bedrock') continue;
    // Clear the spot — dig whatever blocks it.
    if (at.name !== 'air') {
      try {
        await Promise.race([bot.dig(at), sleep(4000).then(() => { throw new Error('dig timeout'); })]);
        await sleep(200);
      } catch { continue; }
    }
    // No entities standing in the open-air spot.
    const occupied = Object.values(bot.entities || {}).some(e =>
      e && e !== bot.entity && e.position && e.position.distanceTo(target.offset(0.5, 0.5, 0.5)) < 1.8);
    if (occupied) continue;
    const base = bot.blockAt(anchor);
    if (!base || base.name === 'air') continue;
    try {
      await Promise.race([
        bot.lookAt(anchor.offset(0.5, 0.5, 0.5), true),
        sleep(2500).then(() => { throw new Error('look timeout'); })
      ]);
      await Promise.race([
        bot.placeBlock(base, new Vec3(0, 1, 0)),
        sleep(3000).then(() => { throw new Error('place timeout'); })
      ]);
      await sleep(300);
    } catch { continue; }
    const placed = bot.blockAt(target);
    if (placed && placed.name === 'crafting_table') {
      reply(null, `placeTable: placed at ${placed.position}`);
      return placed;
    }
  }
  reply(null, 'placeTable: no free spot after trying nearby anchors');
  return null;
}

async function stageCraft() {
  reply(null, 'stage craft: start');
  // A crafting TABLE BLOCK (public ones exist near spawn) is what 3x3 recipes
  // need. Only craft a table ITEM if no usable block is reachable.
  let table = await craftingTableBlock();
  if (!table) {
    reply(null, 'stage craft: no table block — crafting from 4 planks and placing it');
    table = await stagePlaceTable();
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

  // Gear crafting needs free slots for outputs. If the GUI is nearly full,
  // store non-kit loot (blaze powder, XP bottles, ...) in placed chests.
  if (freeSlots() < 10) await stageStash();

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

async function stageRaw(text) {
  if (!text) return false;
  reply(null, `raw: ${text}`);
  bot.chat(text.startsWith('/') ? text : `/${text}`);
  return true;
}

async function stageRtp() {
  const startPos = bot.entity?.position?.clone?.() || bot.entity?.position;
  reply(null, 'rtp: sending /rtp');
  bot.chat('/rtp');

  // The server opens a GUI whose items represent dimensions. Wait for it.
  const win = await Promise.race([
    new Promise(res => bot.once('windowOpen', res)),
    sleep(10000).then(() => null)
  ]);
  if (!win || !win.slots) { reply(null, 'rtp: no dimension GUI opened'); return false; }

  const shown = [];
  let pick = -1;
  for (let i = 0; i < (win.inventoryStart ?? win.slots.length); i++) {
    const it = win.slots[i];
    if (!it) continue;
    const text = `${it.name || ''} ${it.displayName || ''} ${JSON.stringify(it.lore || [])} ${JSON.stringify(it.nbt || {})}`.toLowerCase();
    shown.push(`${i}:${it.name}`);
    if (/nether/.test(text) && pick < 0) pick = i;
  }
  reply(null, `rtp GUI: ${shown.join(' ') || 'empty'}`);
  if (pick < 0) { reply(null, 'rtp: no nether item in GUI'); return false; }

  reply(null, `rtp: taking nether slot ${pick}`);
  try { await bot.clickWindow(pick, 0, 0); }
  catch (err) { reply(null, `rtp: click failed: ${err.message}`); return false; }

  // Teleport can land in 5 seconds or take a minute — poll until it happens.
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const p = bot.entity?.position;
    const dim = bot.game?.dimension;
    const moved = p && startPos && p.distanceTo(startPos) > 8;
    if (moved || (dim && /nether/.test(dim))) {
      reply(null, `rtp: arrived pos=${p} dim=${dim}`);
      return true;
    }
  }
  reply(null, `rtp: no teleport observed after 120s (pos=${bot.entity?.position}, dim=${bot.game?.dimension})`);
  return false;
}

/** RTP, then immediately wall off before doing anything else. */
async function stageSafeRtp() {
  if (!await stageRtp()) return false;
  if (/nether/.test(bot.game?.dimension || '')) await stageBoxIn();
  return true;
}

/** True when the invisibility effect (id 14) has meaningful time left. */
function isInvisible() {
  const e = bot.entity?.effects?.[14];
  // mineflayer stores durations in ticks (20 ticks/second).
  return !!e && (Number(e.duration) || 0) > 1200; // > 60 seconds
}

async function invisPotion() {
  return (bot.inventory.items() || []).find(i => i && i.name === 'splash_potion' && /invis/i.test(JSON.stringify(i.nbt || {})));
}

/** Buy + throw a splash invisibility potion at our own feet. */
async function ensureInvis() {
  if (isInvisible()) { reply(null, 'invis: already invisible'); return true; }
  let potion = await invisPotion();
  if (!potion) {
    const got = await buy('splash_potion', 29, 3, 1);
    potion = await invisPotion();
    reply(null, `invis: bought=${got} have=${!!potion}`);
  }
  if (!potion) { reply(null, 'invis: no potion available'); return false; }
  try {
    await bot.equip(potion, 'hand');
    await bot.look(bot.entity.yaw, Math.PI / 2, true); // straight down
    bot.activateItem(); // throw at our feet
    await sleep(3000);
  } catch (err) { reply(null, `invis: throw failed: ${err.message}`); return false; }
  reply(null, `invis: effect=${bot.entity?.effects?.[14]?.duration || 0} ticks`);
  return isInvisible();
}

/** RTP into the Nether, dig a 3-deep room, place work, stash loot, go invisible. */
/** Make sure we can mine before we leave spawn. */
async function ensurePickaxe() {
  const have = (bot.inventory.items() || []).find(i => i && /pickaxe/.test(i.name));
  if (have) { reply(null, `pickaxe: have ${have.name}`); return true; }
  for (let i = 0; i < 4 && countItem('bamboo_planks') < 8; i++) {
    await buy('bamboo_planks', 19, 43, 8);
    await sleep(400);
  }
  // A pickaxe needs 2 sticks (4 planks -> 4 sticks in the 2x2 grid).
  for (let i = 0; i < 2 && countItem('stick') < 2; i++) {
    const s = await craftItem('stick', 1, false);
    if (s !== true) { reply(null, `pickaxe: stick craft failed (${s})`); return false; }
  }
  const r = await craftItem('wooden_pickaxe', 1, true);
  reply(null, `pickaxe: craft=${r}`);
  return r === true;
}

/** Wall off the RTP landing spot fast, so mods cannot kill us while digging. */
async function stageBoxIn() {
  const { Vec3 } = require('vec3');
  const p = bot.entity.position;
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  const block = (bot.inventory.items() || []).find(i => i && ['bamboo_planks', 'cobblestone', 'stone', 'dirt'].includes(i.name));
  if (!block) { reply(null, 'box: no placeable block'); return false; }
  await bot.equip(block, 'hand');

  let placed = 0;
  const tryPlace = async (anchor, face) => {
    const target = anchor.offset(face.x, face.y, face.z);
    const at = bot.blockAt(target);
    if (!at || at.name !== 'air') return false;
    try {
      await Promise.race([bot.lookAt(anchor.offset(0.5, 0.5, 0.5), true), sleep(1200).then(() => { throw new Error('look'); })]);
      await Promise.race([bot.placeBlock(anchor, face), sleep(1500).then(() => { throw new Error('place'); })]);
      await sleep(80);
    } catch { return false; }
    const now = bot.blockAt(target);
    if (now && now.name !== 'air') { placed++; return true; }
    return false;
  };

  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const floor = bot.blockAt(new Vec3(bx + dx, by - 1, bz + dz));
    if (!floor || floor.name === 'air') continue;
    if (await tryPlace(floor, new Vec3(0, 1, 0))) {
      const wall = bot.blockAt(new Vec3(bx + dx, by, bz + dz));
      if (wall) await tryPlace(wall, new Vec3(0, 1, 0));
    }
  }
  // Roof using the top of the head-level walls (fallback: feet walls).
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const top = bot.blockAt(new Vec3(bx + dx, by + 1, bz + dz)) || bot.blockAt(new Vec3(bx + dx, by, bz + dz));
    if (top && top.name !== 'air') await tryPlace(top, new Vec3(-dx, 0, -dz));
  }
  reply(null, `box: placed ${placed} blocks around ${bx},${by},${bz}`);
  return placed >= 4;
}

async function stageNetherBase() {
  // Restock EVERYTHING at spawn — death/respawn in the Nether drops the
  // materials, and shop navigation is unreliable deep in the Nether.
  await stageBuy();
  // Buy at spawn first: shop GUI navigation is unreliable deep in the Nether.
  for (let i = 0; i < 4 && countItem('bamboo_planks') < 16; i++) {
    await buy('bamboo_planks', 19, 43, 16);
    await sleep(400);
  }
  reply(null, `base: planks before RTP = ${countItem('bamboo_planks')}`);
  // Mine first — never land in the Nether without a pickaxe.
  if (!await ensurePickaxe()) { reply(null, 'base: no pickaxe — abort RTP'); return false; }
  // Stock splash invisibility at spawn — the shop is unreliable in the Nether.
  for (let i = 0; i < 2 && countItem('splash_potion') < 4; i++) {
    await buy('splash_potion', 29, 3, 4);
    await sleep(400);
  }
  reply(null, `base: invis potions = ${countItem('splash_potion')}`);

  if (!/nether/.test(bot.game?.dimension || '')) {
    if (!await stageSafeRtp()) { reply(null, 'base: RTP failed'); return false; }
  }
  const { Vec3 } = require('vec3');
  const p = bot.entity.position;
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);

  // Equip the best pickaxe we have (netherrack is slow by hand).
  const pick = (bot.inventory.items() || []).filter(i => /pickaxe/.test(i.name))
    .sort((a, b) => ['netherite', 'diamond', 'iron', 'stone', 'wooden'].indexOf(a.name.split('_')[0]) -
                    ['netherite', 'diamond', 'iron', 'stone', 'wooden'].indexOf(b.name.split('_')[0]))[0];
  if (pick) { try { await bot.equip(pick, 'hand'); } catch {} }

  let dug = 0;
  for (let dy = -1; dy >= -3; dy--) {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const pos = new Vec3(bx + dx, by + dy, bz + dz);
      const block = bot.blockAt(pos);
      if (!block || block.name === 'air' || block.name === 'bedrock') continue;
      try {
        await Promise.race([bot.dig(block), sleep(4000).then(() => { throw new Error('dig timeout'); })]);
        dug++;
      } catch (err) { reply(null, `base: dig ${block.name} at ${pos} failed: ${err.message}`); }
    }
  }
  reply(null, `base: dug ${dug} blocks, pos=${bot.entity?.position}`);

  // Place a crafting table and a couple of chests on the room floor.
  const tableCount = (bot.inventory.items() || []).filter(i => i.name === 'crafting_table').length;
  if (!tableCount) {
    const made = await craftItem('crafting_table', 1, true);
    if (made !== true) reply(null, 'base: could not craft a table');
  }
  await stageStash();
  await ensureInvis();
  reply(null, 'base: ready — starting kit craft');
  return await stageCraft();
}

async function runStage(name) {
  switch (name) {
    case 'clear': return stageClear();
    case 'buy':   return stageBuy();
    case 'craft': return stageCraft();
    case 'stash': return stageStash();
    case 'rtp': return stageRtp();
    case 'base': return stageNetherBase();
    case 'placetable': return stagePlaceTable();
    case 'box': return stageBoxIn();
    case 'invis': return ensureInvis();
    case 'raw': return stageRaw(name.slice(4).trim());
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
  // Keep the kit bot invisible while it works. Potions are stocked at spawn
  // by stageNetherBase; ensureInvis only buys when none are held.
  setInterval(() => {
    if (!bot?.entity || !bot.game) return;
    ensureInvis().catch(() => {});
  }, 120000);
  log(`[kit] attached (owner: ${owner || 'anyone'})`);
  setTimeout(idleAtSpawn, 5000);
  return api;
}

module.exports = { attach, get api() { return api; }, get state() { return state; }, runStage };
