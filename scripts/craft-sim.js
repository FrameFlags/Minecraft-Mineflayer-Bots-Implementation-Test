'use strict';
/**
 * Offline, deterministic simulator for lib/craft.js. Exercises the EXACT
 * production functions (setBot/snapshot/resync/classify/resolveRecipe/craft)
 * through a click-aware fake window — no direct inventory mutation.
 */
const assert = require('node:assert');
const craft = require('../lib/craft');

function makeBot(overrides = {}) {
  const { EventEmitter } = require('node:events');
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot.version = '1.20.1';
  bot.inventory = { id: -1, type: 'minecraft:inventory', slots: new Array(46).fill(null),
                    inventoryStart: 9, inventoryEnd: 45, hotbarStart: 36, craftingResultSlot: 0,
                    selectedItem: null };
  bot.currentWindow = bot.inventory;
  bot.registry = { items: {} };
  bot.clickWindow = async (slot, button = 0, mode = 0) => { bot.clicks.push({ slot, button, mode }); };
  bot._syncWindow = async () => {};
  bot.clicks = [];
  return Object.assign(bot, overrides);
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// filled in by later tasks

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS', name); }
    catch (err) { failed++; console.error('FAIL', name, '-', err.message); }
  }
  process.exit(failed ? 1 : 0);
})();
