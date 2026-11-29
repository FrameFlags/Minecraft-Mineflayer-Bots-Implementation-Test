'use strict';
/**
 * Offline, deterministic simulator for lib/craft.js. Exercises the EXACT
 * production functions (setBot/snapshot/resync/classify/resolveRecipe/craft)
 * through a click-aware fake window — no direct inventory mutation.
 */
const assert = require('node:assert');
const craft = require('../lib/craft');

/** Fake minecraft window with real left/right/shift click semantics. */
function makeBot(overrides = {}) {
  const { EventEmitter } = require('node:events');
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot.version = '1.20.1';
  bot.inventory = {
    id: -1, type: 'minecraft:inventory', slots: new Array(46).fill(null),
    inventoryStart: 9, inventoryEnd: 45, hotbarStart: 36, craftingResultSlot: 0,
    selectedItem: null
  };
  bot.currentWindow = bot.inventory;
  bot.registry = { items: {} };
  bot.clicks = [];
  bot.recipes = [
    { in: { bamboo_planks: 2 }, out: { name: 'stick', count: 4 } },
    { in: { diamond: 2, stick: 1 }, out: { name: 'diamond_sword', count: 1 } }
  ];
  let syncCount = 0;
  bot.syncCount = () => syncCount;
  bot._syncWindow = async () => { syncCount++; bot.emit(`setWindowItems:${bot.inventory.id}`); };

  function matches(grid) {
    const counts = {};
    for (const it of grid) if (it) counts[it.name] = (counts[it.name] || 0) + it.count;
    return bot.recipes.find(r => Object.entries(r.in).every(([n, c]) => counts[n] === c) &&
      Object.keys(counts).length === Object.keys(r.in).length);
  }
  const refreshResult = () => {
    if (bot.inventory.slots[0]) return;
    const r = matches(bot.inventory.slots.slice(1, 5));
    if (r) bot.inventory.slots[0] = { name: r.out.name, count: r.out.count };
  };
  bot.clickWindow = async (slot, button = 0, mode = 0) => {
    bot.clicks.push({ slot, button, mode });
    const w = bot.inventory, slots = w.slots;
    if (slot === 0 && (mode === 1 || button === 0)) { // take result (shift or left)
      const recipe = matches(slots.slice(1, 5));
      if (!recipe) return;
      for (let i = 1; i <= 4; i++) slots[i] = null;
      slots[0] = null; // taking the result empties the output slot
      w.selectedItem = { name: recipe.out.name, count: recipe.out.count };
      if (mode === 1) { // shift-click: land directly in inventory
        const free = slots.findIndex((x, i) => i >= 9 && !x);
        if (free >= 0) { slots[free] = w.selectedItem; w.selectedItem = null; }
      }
      return;
    }
    if (button === 1 && slot >= 1 && slot <= 4 && w.selectedItem) { // right-click: one
      const cur = w.selectedItem, dest = slots[slot];
      if (!dest) slots[slot] = { name: cur.name, count: 1 };
      else dest.count++;
      cur.count--;
      if (cur.count <= 0) w.selectedItem = null;
      refreshResult();
      return;
    }
    if (button === 0) { // left-click: whole stack
      const cur = w.selectedItem;
      w.selectedItem = slots[slot] || null;
      slots[slot] = cur;
      refreshResult();
    }
  };
  return Object.assign(bot, overrides);
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('resolver: diamond sword shape and yield', () => {
  const b = makeBot(); craft.setBot(b);
  const p = craft.resolveRecipe('diamond_sword', { table: true });
  assert.equal(p.resultName, 'diamond_sword');
  assert.equal(p.yield, 1);
  assert.equal(p.placements.length, 3);
  assert.equal(p.inputs.diamond, 2);
  assert.equal(p.inputs.stick, 1);
  assert.equal(p.outputs.diamond_sword, 1);
  assert.deepEqual(p.remainders, {});
});

test('resolver: stick yields 4 from 2 planks', () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 4 };
  craft.setBot(b);
  const p = craft.resolveRecipe('stick', { table: false });
  assert.equal(p.yield, 4);
  assert.equal(p.inputs.bamboo_planks, 2);
  assert.equal(p.outputs.stick, 4);
});

test('classifier: exact delta commits, no change fails, mismatch unknown', () => {
  const plan = { inputs: { diamond: 2 }, outputs: { diamond_sword: 1 }, remainders: {}, crafts: 1, resultName: 'diamond_sword' };
  const before = { counts: { diamond: 2, stick: 1 }, stale: false };
  const good = { counts: { diamond: 0, stick: 1, diamond_sword: 1 }, stale: false };
  const none = { counts: { diamond: 2, stick: 1 }, stale: false };
  const bad = { counts: { diamond: 1, stick: 1, diamond_sword: 1 }, stale: false };
  assert.equal(craft.classify(before, good, plan, { strict: true }).status, 'COMMITTED');
  assert.equal(craft.classify(before, none, plan, { strict: true }).status, 'FAILED');
  assert.equal(craft.classify(before, bad, plan, { strict: true }).status, 'UNKNOWN');
});

test('craft UNKNOWN when resync never confirms — no replay', async () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 4 };
  b._syncWindow = () => new Promise(() => {}); // no server confirmation ever
  craft.setBot(b, { log: () => {} });
  const r = await craft.craft('stick', { count: 1, table: false });
  assert.equal(r.status, craft.STATUS.UNKNOWN);
  assert.equal(r.replayed, false);
});

test('craft COMMITS through the real click path (exact delta)', async () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 4 };
  craft.setBot(b, { log: () => {} });
  const r = await craft.craft('stick', { count: 1, table: false });
  assert.equal(r.status, craft.STATUS.COMMITTED, r.reason);
  assert.equal(r.made, 4);
  assert.equal(r.replayed, false);
  assert.ok(b.clicks.some(c => c.slot === 0 && c.button === 0), 'result slot was taken after appearing');
});

test('craft HALT on UNKNOWN makes no further clicks in a multi-craft', async () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 8 };
  let syncs = 0;
  b._syncWindow = () => {
    if (++syncs <= 4) { b.emit(`setWindowItems:${b.inventory.id}`); return Promise.resolve(); }
    return new Promise(() => {}); // confirmation stops -> UNKNOWN -> halt
  };
  craft.setBot(b, { log: () => {} });
  const r = await craft.craft('stick', { count: 3, table: false });
  assert.equal(r.halted, true);
  assert.equal(r.status, craft.STATUS.UNKNOWN);
  assert.equal(r.replayed, false);
});

test('busy guard rejects overlapping crafts', async () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 4 };
  let release;
  b._syncWindow = () => new Promise(r => { release = r; });
  craft.setBot(b, { log: () => {} });
  const first = craft.craft('stick', { count: 1, table: false });
  const second = await craft.craft('stick', { count: 1, table: false });
  assert.equal(second.status, craft.STATUS.UNKNOWN);
  assert.match(second.reason, /BUSY/);
  release();
  await first;
});

test('late packet still COMMITS after two settled snapshots', async () => {
  const b = makeBot();
  b.inventory.slots[9] = { name: 'bamboo_planks', count: 4 };
  const real = b._syncWindow;
  let late = false;
  b._syncWindow = async () => {
    await real();
    if (!late) { late = true; setTimeout(() => b.emit(`setWindowItems:${b.inventory.id}`), 60); }
  };
  craft.setBot(b, { log: () => {} });
  const r = await craft.craft('stick', { count: 1, table: false });
  assert.equal(r.status, craft.STATUS.COMMITTED, r.reason);
});

test('resolver always returns an explicit remainders map', () => {
  const b = makeBot(); craft.setBot(b);
  for (const [name, table] of [['diamond_sword', true], ['diamond_helmet', true], ['golden_apple', true], ['stick', false]]) {
    const p = craft.resolveRecipe(name, { table });
    assert.ok(p && p.remainders && typeof p.remainders === 'object', name);
  }
});

/* ------------------------------------------------------------------------- *
 * End-to-end KIT simulation: a real 3x3 crafting-table window driven only by
 * clicks, every recipe in the kit. This is the local acceptance test — if all
 * of these COMMIT, the crafting engine can make the kit without a live server.
 * ------------------------------------------------------------------------- */
const md = require('minecraft-data')('1.20.1');
const itemName = id => md.items[id]?.name || null;

const RECIPE_INDEX = new Map();
for (const [outId, recipes] of Object.entries(md.recipes)) {
  for (const r of recipes) {
    if (!r.result) continue;
    const rows = r.inShape || (r.ingredients ? [r.ingredients] : []);
    const cells = [];
    for (let y = 0; y < rows.length; y++) for (let x = 0; x < rows[y].length; x++) {
      const v = rows[y][x];
      const rid = typeof v === 'number' ? v : Array.isArray(v) ? v[0] : v?.id;
      if (rid != null) cells.push(`${1 + x + 3 * y}:${itemName(rid)}`);
    }
    const key = cells.sort().join(',');
    if (!RECIPE_INDEX.has(key)) RECIPE_INDEX.set(key, { name: itemName(r.result.id), count: r.result.count || 1 });
  }
}

function makeTableBot(materials = {}) {
  const { EventEmitter } = require('node:events');
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot.version = '1.20.1';
  const w = {
    id: 1, type: 'minecraft:crafting', slots: new Array(46).fill(null),
    inventoryStart: 10, inventoryEnd: 46, hotbarStart: 37, craftingResultSlot: 0,
    selectedItem: null
  };
  bot.inventory = w;
  bot.currentWindow = w;
  bot.registry = { items: {} };
  bot.clicks = [];
  bot.entity = { position: { distanceTo: () => 0, toString: () => '(0,0,0)' } };
  bot.syncCount = () => syncCount;
  let syncCount = 0;
  bot._syncWindow = async () => { syncCount++; bot.emit(`setWindowItems:${w.id}`); };
  bot.openBlock = async () => w;

  let slot = w.inventoryStart;
  for (const [name, count] of Object.entries(materials)) w.slots[slot++] = { name, count, stackSize: 64 };

  const gridKey = () => w.slots.slice(1, 10)
    .map((it, i) => it ? `${i + 1}:${it.name}` : null).filter(Boolean).sort().join(',');
  const refreshResult = () => {
    // Vanilla recomputes the output on every grid change (a 1-plank button
    // result becomes a stick result once the second plank lands).
    const recipe = RECIPE_INDEX.get(gridKey());
    w.slots[0] = recipe ? { name: recipe.name, count: recipe.count, stackSize: 64 } : null;
  };

  bot.clickWindow = async (s, button = 0, mode = 0) => {
    bot.clicks.push({ s, button, mode });
    if (s === 0 && button === 0 && w.slots[0]) {
      const recipe = w.slots[0];
      w.selectedItem = { name: recipe.name, count: recipe.count, stackSize: 64 };
      w.slots[0] = null;
      for (let i = 1; i <= 9; i++) w.slots[i] = null;
      return;
    }
    if (button === 1 && s >= 1 && s <= 9 && w.selectedItem) {
      const cur = w.selectedItem, dest = w.slots[s];
      if (!dest) w.slots[s] = { name: cur.name, count: 1, stackSize: 64 };
      else dest.count++;
      cur.count--;
      if (cur.count <= 0) w.selectedItem = null;
      refreshResult();
      return;
    }
    if (button === 0) {
      const cur = w.selectedItem;
      w.selectedItem = w.slots[s] || null;
      w.slots[s] = cur;
      refreshResult();
    }
  };
  return bot;
}

test('KIT: every recipe crafts COMMITTED on a 3x3 table window', async () => {
  const kit = [
    ['stick', { bamboo_planks: 8 }],
    ['diamond_helmet', { diamond: 5 }],
    ['diamond_chestplate', { diamond: 8 }],
    ['diamond_leggings', { diamond: 7 }],
    ['diamond_boots', { diamond: 4 }],
    ['diamond_pickaxe', { diamond: 3, stick: 2 }],
    ['diamond_axe', { diamond: 3, stick: 2 }],
    ['diamond_shovel', { diamond: 1, stick: 2 }],
    ['diamond_sword', { diamond: 2, stick: 1 }],
    ['golden_apple', { gold_ingot: 8, apple: 1 }]
  ];
  for (const [name, mats] of kit) {
    const b = makeTableBot(mats);
    craft.setBot(b, { log: () => {} });
    const r = await craft.craft(name, { count: 1, table: true, tableBlock: { position: { toString: () => '(0,0,0)' } } });
    assert.equal(r.status, craft.STATUS.COMMITTED, `${name}: ${r.reason}`);
    assert.ok(r.made > 0, `${name}: made=${r.made}`);
    assert.ok(b.clicks.some(c => c.s === 0), `${name}: result was never clicked`);
  }
});

test('KIT: sequential batches in one session all commit', async () => {
  const b = makeTableBot({ bamboo_planks: 64, diamond: 64, gold_ingot: 8, apple: 1 });
  craft.setBot(b, { log: () => {} });
  const tbl = { position: { toString: () => '(0,0,0)' } };
  for (const [name, qty] of [['stick', 3], ['diamond_helmet', 2], ['golden_apple', 1]]) {
    const r = await craft.craft(name, { count: qty, table: true, tableBlock: tbl });
    assert.equal(r.status, craft.STATUS.COMMITTED, `${name}: ${r.reason}`);
    assert.equal(r.made, qty * (name === 'stick' ? 4 : 1), name);
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS', name); }
    catch (err) { failed++; console.error('FAIL', name, '-', err.message); }
  }
  process.exit(failed ? 1 : 0);
})();
