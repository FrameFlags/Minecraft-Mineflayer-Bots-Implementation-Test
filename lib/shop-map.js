'use strict';
/**
 * Live shop ID map — captured from craftymasterhah's /kitscan on 2026-11-28
 * (fkas.online 1.20.1). Mineflayer exposes the enchant/potion identity in
 * classic NBT keys even though 1.20.5+ normally uses DataComponents.
 *
 * Enchanting books are at shop category slot 22; Splash Potions at slot 29.
 * The `slot` here is the item's slot within that category GUI.
 */

const ENCHANT_BOOKS = {
  // slot: { enchant, level, buyPrice }
  0:  { enchant: 'binding_curse',   level: 1, buy: 10000 },
  1:  { enchant: 'channeling',      level: 1, buy: 15000 },
  2:  { enchant: 'depth_strider',   level: 3, buy: 18000 },
  3:  { enchant: 'efficiency',      level: 5, buy: 26000 },
  4:  { enchant: 'fire_aspect',     level: 2, buy: 14000 },
  5:  { enchant: 'fortune',         level: 3, buy: 18000 },
  6:  { enchant: 'frost_walker',    level: 2, buy: 14000 },
  7:  { enchant: 'impaling',        level: 5, buy: 26000 },
  8:  { enchant: 'infinity',        level: 1, buy: 10000 },
  9:  { enchant: 'looting',         level: 3, buy: 18000 },
  10: { enchant: 'loyalty',         level: 3, buy: 18000 },
  11: { enchant: 'mending',         level: 1, buy: 18000 },
  12: { enchant: 'multishot',       level: 1, buy: 10000 },
  13: { enchant: 'piercing',        level: 4, buy: 22000 },
  14: { enchant: 'power',           level: 5, buy: 26000 },
  15: { enchant: 'protection',      level: 4, buy: 22000 },
  16: { enchant: 'quick_charge',    level: 3, buy: 18000 },
  17: { enchant: 'riptide',         level: 3, buy: 18000 },
  18: { enchant: 'sharpness',       level: 5, buy: 32000 },
  19: { enchant: 'silk_touch',      level: 1, buy: 14000 },
  20: { enchant: 'soul_speed',      level: 3, buy: 21000 },
  21: { enchant: 'sweeping',        level: 3, buy: 18000 },
  22: { enchant: 'swift_sneak',     level: 3, buy: 21000 },
  23: { enchant: 'thorns',          level: 3, buy: 18000 },
  24: { enchant: 'unbreaking',      level: 3, buy: 18000 },
  25: { enchant: 'vanishing_curse', level: 1, buy: 12000 },
  26: { enchant: 'wind_burst',      level: 1, buy: 25000 } // id was in lore, not NBT
};

const SPLASH_POTIONS = {
  // slot: { potion, buyPrice }
  0:  { potion: 'fire_resistance',       buy: 33.41 },
  1:  { potion: 'harming',               buy: 45.25 },
  2:  { potion: 'healing',               buy: 58.60 },
  3:  { potion: 'invisibility',          buy: 79.10 },
  4:  { potion: 'night_vision',          buy: 64.03 },
  5:  { potion: 'poison',                buy: 32.11 },
  6:  { potion: 'regeneration',          buy: 74.74 },
  7:  { potion: 'slowness',              buy: 35.80 },
  8:  { potion: 'strength',              buy: 26.45 },
  9:  { potion: 'swiftness',             buy: 23.20 },
  10: { potion: 'water_breathing',       buy: 30.81 },
  11: { potion: 'weakness',              buy: 31.30 },
  12: { potion: 'long_fire_resistance',  buy: 41.05 },
  13: { potion: 'long_invisibility',     buy: 89.49 },
  14: { potion: 'long_night_vision',     buy: 73.52 },
  15: { potion: 'long_poison',           buy: 39.67 },
  16: { potion: 'long_regeneration',     buy: 84.88 },
  17: { potion: 'long_slowness',         buy: 43.60 },
  18: { potion: 'long_strength',         buy: 33.68 },
  19: { potion: 'long_swiftness',        buy: 30.23 },
  20: { potion: 'long_water_breathing',  buy: 38.31 },
  21: { potion: 'long_weakness',         buy: 38.82 },
  22: { potion: 'strong_harming',        buy: 84.81 },
  23: { potion: 'strong_healing',        buy: 98.98 },
  24: { potion: 'strong_poison',         buy: 70.89 },
  25: { potion: 'strong_regeneration',   buy: 116.08 },
  26: { potion: 'strong_strength',       buy: 64.89 },
  27: { potion: 'strong_swiftness',      buy: 61.44 }
};

function bookSlot(enchant) {
  for (const [slot, b] of Object.entries(ENCHANT_BOOKS)) {
    if (b.enchant === enchant) return Number(slot);
  }
  return -1;
}
function potionSlot(potion) {
  for (const [slot, p] of Object.entries(SPLASH_POTIONS)) {
    if (p.potion === potion) return Number(slot);
  }
  return -1;
}

module.exports = { ENCHANT_BOOKS, SPLASH_POTIONS, bookSlot, potionSlot };
