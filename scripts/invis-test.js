'use strict';
/** Offline tests for the always-invisibility manager (mocked bot + shop). */
const assert = require('node:assert');
let invis = require('../lib/invis');

function mockBot(effects, items) {
  return {
    effects, entity: { position: { x: 0, y: 0, z: 0 }, effects: {} },
    inventory: { items: () => items },
    equip: async () => {}, activateItem: () => {},
    currentWindow: null
  };
}
const potion = { name: 'potion', nbt: { tag: { Potion: 'minecraft:invisibility' } } };

(async () => {
  // 1. effect already active -> nothing used
  let used = 0;
  let b = mockBot(null, []);
  b.entity.effects = { 14: { id: 14, duration: 300 } };
  b.activateItem = () => { used++; };
  let api = invis.attach(b, { checkMs: 60000, log() {} });
  assert.equal(await api.ensure(), true);
  assert.equal(used, 0);
  console.log('PASS active invisibility is left alone');
  api.stop(); invisModuleReset();

  // 2. no effect, potion in inventory -> drink it
  b = mockBot([], [potion]);
  used = 0; b.activateItem = () => { used++; };
  api = invis.attach(b, { checkMs: 60000, log() {} });
  assert.equal(await api.ensure(), true);
  assert.equal(used, 1);
  console.log('PASS invis potion is consumed when effect missing');
  api.stop(); invisModuleReset();

  // 3. no effect, no potion -> buy via shop
  b = mockBot([], []);
  let bought = 0;
  const money = require('../lib/money');
  const origShop = money.shop;
  money.shop = {
    setBot() {}, openShop: async () => true, closeWindows: async () => {}, click: async () => {},
    buyItem: async () => { bought++; return 1; }
  };
  b.currentWindow = { inventoryStart: 9, slots: [
    null, { name: 'chest', displayName: 'Shop' }, null, null,
    { name: 'potion', displayName: 'Potions' }, null, null, null, null
  ] };
  // discover() reads the category window after the click: simulate via slots again
  b.currentWindow = { inventoryStart: 9, slots: [
    { name: 'potion', displayName: 'Invisibility Potion' }, null, null, null, null, null, null, null, null
  ] };
  api = invis.attach(b, { checkMs: 60000, log() {} });
  await api.ensure();
  assert.equal(bought, 1);
  console.log('PASS invis potion is bought from shop when missing');
  api.stop(); money.shop = origShop;
})().catch(err => { console.error('FAIL', err.message); process.exit(1); });

function invisModuleReset() {
  // attach() is a singleton per process; clear it between cases.
  const path = require.resolve('../lib/invis');
  delete require.cache[path];
  invis = require(path);
}
