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
  bot.clickWindow = async (slot, button = 0, mode = 0) => {
    bot.clicks.push({ slot, button, mode });
    const w = bot.inventory, slots = w.slots;
    if (mode === 1 && slot === 0) { // shift-click result
      const recipe = matches(slots.slice(1, 5));
      if (!recipe) return;
      for (let i = 1; i <= 4; i++) slots[i] = null;
      const free = slots.findIndex((x, i) => i >= 9 && !x);
      if (free >= 0) slots[free] = { name: recipe.out.name, count: recipe.out.count };
      return;
    }
    if (button === 1 && slot >= 1 && slot <= 4 && w.selectedItem) { // right-click: one
      const cur = w.selectedItem, dest = slots[slot];
      if (!dest) slots[slot] = { name: cur.name, count: 1 };
      else dest.count++;
      cur.count--;
      if (cur.count <= 0) w.selectedItem = null;
      return;
    }
    if (button === 0) { // left-click: whole stack
      const cur = w.selectedItem;
      w.selectedItem = slots[slot] || null;
      slots[slot] = cur;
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
  assert.equal(craft.classify(before, good, plan).status, 'COMMITTED');
  assert.equal(craft.classify(before, none, plan).status, 'FAILED');
  assert.equal(craft.classify(before, bad, plan).status, 'UNKNOWN');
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
  assert.ok(b.clicks.some(c => c.slot === 0 && c.mode === 1), 'result was shift-clicked');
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

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS', name); }
    catch (err) { failed++; console.error('FAIL', name, '-', err.message); }
  }
  process.exit(failed ? 1 : 0);
})();
