'use strict';
/** Offline tests for the always-invisibility manager (mocked bot + shop). */
const assert = require('node:assert');
let invis = require('../lib/invis');
const money = require('../lib/money');

function mockBot(effects, items) {
  return {
    effects, entity: { position: { x: 0, y: 0, z: 0 }, effects: {} },
    inventory: { items: () => items },
    equip: async () => {}, activateItem: () => {}, chat() {},
    currentWindow: null, clickWindow: async () => {}
  };
}
const potion = { name: 'potion', nbt: { tag: { Potion: 'minecraft:invisibility' } } };
function reset() { delete require.cache[require.resolve('../lib/invis')]; invis = require('../lib/invis'); }

(async () => {
  // 1. active effect -> no action
  let used = 0;
  let b = mockBot(null, []);
  b.entity.effects = { 14: { id: 14, duration: 300 } };
  b.activateItem = () => { used++; };
  let api = invis.attach(b, { checkMs: 60000, log() {} });
  assert.equal(await api.ensure(), true); assert.equal(used, 0);
  console.log('PASS active invisibility is left alone');
  api.stop(); reset();

  // 2. potion in inventory -> drink
  b = mockBot(null, [potion]); used = 0; b.activateItem = () => { used++; };
  api = invis.attach(b, { checkMs: 60000, log() {} });
  assert.equal(await api.ensure(), true); assert.equal(used, 1);
  console.log('PASS invis potion is consumed when effect missing');
  api.stop(); reset();

  // 3. no potion -> discover in shop, buy, then drink
  b = mockBot(null, []);
  used = 0; b.activateItem = () => { used++; };
  const shop = money.shop;
  const orig = { ...shop };
  const inv = []; b.inventory.items = () => inv;
  Object.assign(shop, {
    setBot() {}, closeWindows: async () => { b.currentWindow = null; },
    buyItem: async () => 1
  });
  const shopWin = { title: { type: 'string', value: 'Shop' }, inventoryStart: 9,
    slots: Array.from({ length: 9 }, (_, i) => i === 1 ? { name: 'potion', components: [], displayName: 'Potions' } : null) };
  const potionWin = { title: { type: 'string', value: 'Buying Potion' }, inventoryStart: 9,
    slots: Array.from({ length: 9 }, (_, i) => i === 2
      ? { name: 'potion', components: [{ type: 'custom_name', data: { type: 'string', value: 'Invisibility Potion' } }] }
      : null) };
  let phase = 'shop';
  b.clickWindow = async slot => {
    if (phase === 'shop' && slot === 1) { phase = 'potion'; b.currentWindow = potionWin; }
    else if (phase === 'potion' && slot === 13) { inv.push(potion); }
  };
  b.chat = t => { if (t === '/shop') b.currentWindow = shopWin; };
  b.currentWindow = shopWin;
  api = invis.attach(b, { checkMs: 60000, log() {} });
  assert.equal(await api.ensure(), true);
  assert.equal(used, 1);
  console.log('PASS invis potion is discovered, bought and drunk');
  api.stop(); Object.assign(shop, orig);
})().catch(err => { console.error('FAIL', err.message); process.exit(1); });
