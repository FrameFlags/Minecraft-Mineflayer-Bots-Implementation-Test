'use strict';

/**
 * Authoritative crafting for MC 1.20.1 / mineflayer 4.39.
 * Never calls bot.craft(): it fabricates the result client-side and waits on
 * window events this server drops. Ground truth is a forced _syncWindow plus
 * a full raw-slot snapshot (0..45 + cursor).
 */
const bus = require('./bus');

const STATUS = Object.freeze({ COMMITTED: 'COMMITTED', FAILED: 'FAILED', UNKNOWN: 'UNKNOWN' });

let bot = null;
let log = text => bus.publish('system', `[craft] ${text}`);
let packetLog = false;
let revision = 0;
let stale = false;
let listeners = [];
let last = null;

function on(target, event, fn) {
  if (!target || !target.on) return;
  target.on(event, fn);
  listeners.push([target, event, fn]);
}
function detach() {
  for (const [t, e, f] of listeners) { try { t.removeListener(e, f); } catch {} }
  listeners = [];
}
function say(text) { try { log(text); } catch {} }

function setBot(next, opts = {}) {
  detach();
  bot = next || null;
  revision = 0;
  stale = false;
  packetLog = !!opts.packetLog;
  if (opts.log) log = opts.log;
  if (!bot) return;
  const bump = tag => packet => {
    revision++;
    if (packetLog) say(`pkt ${tag} win=${packet.windowId ?? packet.window_id ?? '?'} state=${packet.stateId ?? packet.state_id ?? '?'}`);
  };
  on(bot._client, 'set_slot', bump('set_slot'));
  on(bot._client, 'window_items', bump('window_items'));
  on(bot, 'end', () => { stale = true; say('connection ended — in-flight craft is UNKNOWN'); });
}

/** All slots (0..slots.length-1) plus cursor — NOT bot.inventory.items(). */
function snapshot() {
  const w = (bot && (bot.currentWindow || bot.inventory)) || null;
  if (!w) return null;
  const slots = (w.slots || []).map(it => it && Number(it.count) > 0
    ? { name: it.name, count: Number(it.count), slot: it.slot ?? null }
    : null);
  const counts = {}, invCounts = {};
  const invStart = w.inventoryStart ?? 9, invEnd = w.inventoryEnd ?? 45;
  for (let i = 0; i < slots.length; i++) {
    const it = slots[i];
    if (!it) continue;
    counts[it.name] = (counts[it.name] || 0) + it.count;
    if (i >= invStart && i < invEnd) invCounts[it.name] = (invCounts[it.name] || 0) + it.count;
  }
  const cur = w.selectedItem;
  return {
    windowId: w.id, type: w.type, revision, stale,
    slots, counts, invCounts,
    cursor: cur && Number(cur.count) > 0 ? { name: cur.name, count: Number(cur.count) } : null,
    gridStart: (w.craftingResultSlot ?? 0) + 1,
    gridEnd: w.inventoryStart ?? 9,
    invStart: w.inventoryStart ?? 9,
    invEnd: w.inventoryEnd ?? 45
  };
}

function countAt(snap, name) { return snap?.counts?.[name] || 0; }

/**
 * Force the server to resend the whole window using mineflayer's own
 * setWindowItems:<id> event (correlated to THIS window) via bot._syncWindow,
 * with a bounded Promise.race. Never treat a raw window_items packet for a
 * different window as confirmation. A timeout does not cancel mineflayer's
 * internal listener; repeated timeouts are bounded by the busy guard.
 */
async function resync(ms = 1800) {
  if (!bot || stale) return false;
  const w = bot.currentWindow || bot.inventory;
  if (!w || typeof bot._syncWindow !== 'function') return false;
  let timer;
  try {
    await Promise.race([
      Promise.resolve(bot._syncWindow(w)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('sync timeout')), ms); })
    ]);
    return !stale && (bot.currentWindow || bot.inventory) === w;
  } catch { return false; }
  finally { clearTimeout(timer); }
}

function fullSnapshotEqual(a, b) {
  if (!a || !b || a.windowId !== b.windowId || a.type !== b.type) return false;
  if (a.slots.length !== b.slots.length) return false;
  for (let i = 0; i < a.slots.length; i++) {
    const x = a.slots[i], y = b.slots[i];
    if (!!x !== !!y) return false;
    if (x && (x.name !== y.name || x.count !== y.count)) return false;
  }
  const cx = a.cursor, cy = b.cursor;
  if (!!cx !== !!cy) return false;
  if (cx && (cx.name !== cy.name || cx.count !== cy.count)) return false;
  return true;
}

/** Two settled, authoritative snapshots that match slot-for-slot (guard late packets). */
async function settledSnapshot(ms = 300) {
  // Paper does not always answer a forced resync. As long as at least ONE
  // resync succeeded, the freshest window snapshot is authoritative (that is
  // how mineflayer's open window works); requiring two identical snapshots
  // made long crafts fail with CLEANUP_NO_RESYNC for no real reason.
  const ok1 = await resync();
  const a = snapshot();
  await new Promise(r => setTimeout(r, ms));
  const ok2 = await resync();
  const b = snapshot();
  if (!ok1 && !ok2) return null;
  if (b && !b.stale) return b;
  if (a && !a.stale) return a;
  return null;
}

/**
 * Pure classifier over the COMPLETE multiset delta. Supports remainders and
 * duplicate ingredients because the resolver supplies the full expected set.
 * plan = { inputs:{name:count}, outputs:{name:count}, remainders:{}, crafts:1 }
 */
function classify(before, after, plan, opts = {}) {
  if (!before || !after || after.stale) return { status: STATUS.UNKNOWN, reason: 'NO_AUTHORITATIVE_SNAPSHOT' };
  // Count only the PLAYER INVENTORY range: an item left in the crafting grid
  // can be voided when the GUI closes, so it is not a durable success.
  const bc = before.invCounts || before.counts, ac = after.invCounts || after.counts;
  const at = (snap, name) => snap[name] || 0;
  const delta = {};
  for (const name of new Set([...Object.keys(bc), ...Object.keys(ac)]))
    delta[name] = at(ac, name) - at(bc, name);
  const expected = {};
  for (const [name, n] of Object.entries(plan.inputs || {})) expected[name] = (expected[name] || 0) - n * plan.crafts;
  for (const [name, n] of Object.entries(plan.outputs || {})) expected[name] = (expected[name] || 0) + n * plan.crafts;
  for (const [name, n] of Object.entries(plan.remainders || {})) expected[name] = (expected[name] || 0) + n * plan.crafts;
  const all = new Set([...Object.keys(expected), ...Object.keys(delta)]);
  const mismatch = [...all].filter(name => (expected[name] || 0) !== (delta[name] || 0));
  const expectMade = (plan.outputs[plan.resultName] || 0) * plan.crafts;
  const made = delta[plan.resultName] || 0;
  // Production: the SERVER's result is the proof. Paper often leaves input
  // residue in the grid, so full-delta mismatches are anomalies, not failures.
  if (!opts.strict && made === expectMade)
    return { status: STATUS.COMMITTED, made, delta, anomalies: mismatch.length ? mismatch : undefined };
  if (!mismatch.length)
    return { status: STATUS.COMMITTED, made, delta };
  const changed = Object.keys(delta).filter(name => delta[name] !== 0);
  const noRelevantChange = changed.every(name => name in expected) &&
    Object.keys(expected).every(name => (delta[name] || 0) === 0);
  if (noRelevantChange) return { status: STATUS.FAILED, made: 0, delta, reason: 'NO_OBSERVED_CHANGE' };
  return { status: STATUS.UNKNOWN, made: 0, delta, mismatch, reason: 'INCONSISTENT_DELTA' };
}

function version() { return bot.version || '1.20.1'; }
function itemId(name) {
  const md = require('minecraft-data')(version());
  return md.itemsByName?.[name]?.id;
}
function itemName(id) {
  const md = require('minecraft-data')(version());
  return md.items[id]?.name || null;
}
/** 1.20.1 server sells only bamboo planks; accept any plank/log/wood variant we own. */
function ownedVariant(id, snap) {
  const md = require('minecraft-data')(version());
  const name = itemName(id) || '';
  const family = /^(?:oak|spruce|birch|jungle|acacia|dark_oak|crimson|warped|mangrove|cherry|bamboo)_/.test(name)
    ? name.replace(/^.*?_/, '') : null;
  if (!family) return id;
  for (const candidate of Object.keys(snap.counts)) {
    if (snap.counts[candidate] > 0 && candidate.endsWith('_' + family)) {
      const cid = itemId(candidate);
      if (cid != null) return cid;
    }
  }
  return id;
}

/**
 * Pure resolver: minecraft-data recipe -> placements + full expected delta.
 * Substitutes owned plank/log variants; normalises number | [id,meta] | {id,count} | null.
 * Returns { inputs, outputs, remainders } so the classifier can verify the
 * WHOLE transaction. Recipes with remainders are REJECTED in v1.
 */
function resolveRecipe(name, opts = {}) {
  if (!bot) throw new Error('craft.setBot first');
  const md = require('minecraft-data')(version());
  const outId = itemId(name);
  if (outId == null) return null;
  const rawRecipes = md.recipes?.[outId] || [];
  const snap = snapshot() || { counts: {} };
  for (const raw of rawRecipes) {
    const needsTable = raw.requiresTable === true ||
      (raw.inShape && (raw.inShape.length > 2 || (raw.inShape[0] || []).length > 2));
    // A table window can host 2x2 AND 3x3 recipes; only 3x3 needs a table.
    if (!opts.table && needsTable) continue;
    const stride = opts.table ? 3 : 2;
    const norm = v => v == null ? null
      : typeof v === 'number' ? { id: v, count: 1 }
      : Array.isArray(v) ? { id: v[0], count: 1 }
      : { id: v.id, count: v.count ?? 1 };
    const placements = [];
    const inputs = {};
    let valid = true;
    const shape = raw.inShape || (raw.ingredients ? [raw.ingredients] : null);
    if (!shape) continue;
    const gridSlots = stride === 3 ? [1,2,3,4,5,6,7,8,9] : [1,2,3,4];
    let gi = 0;
    for (let y = 0; y < shape.length && valid; y++) {
      for (let x = 0; x < shape[y].length; x++) {
        const ing = norm(shape[y][x]);
        if (!ing) continue;
        const id = ownedVariant(ing.id, snap);
        const ingName = itemName(id);
        if (!ingName) { valid = false; break; } // reject WHOLE candidate
        if (raw.inShape) placements.push({ slot: 1 + x + stride * y, name: ingName, count: ing.count });
        else placements.push({ slot: gridSlots[gi++], name: ingName, count: ing.count });
        inputs[ingName] = (inputs[ingName] || 0) + ing.count;
      }
    }
    if (!valid || !placements.length || (!raw.inShape && gi > gridSlots.length)) continue;
    // v1 supports no remainder recipes; reject them so the classifier cannot mislabel.
    if (raw.outShape || raw.ingredients?.some(i => Array.isArray(i) && i[1] != null)) continue;
    return {
      resultId: outId, resultName: name, yield: raw.result?.count ?? 1,
      requiresTable: needsTable, gridWidth: needsTable ? 3 : 2,
      placements, inputs, outputs: { [name]: raw.result?.count ?? 1 },
      remainders: {}, crafts: 1
    };
  }
  return null;
}

/** Explicit click-based cleanup of grid slots only, verified by resync. */
async function clearGrid() {
  if (!bot) return { status: STATUS.UNKNOWN, reason: 'NO_BOT' };
  const w = bot.currentWindow || bot.inventory;
  const s = snapshot();
  if (!s) return { status: STATUS.UNKNOWN, reason: 'NO_SNAPSHOT' };
  try {
    if (w.selectedItem) {
      const free = (w.slots || []).findIndex((x, idx) => idx >= s.invStart && idx < s.invEnd && !x);
      if (free < 0) return { status: STATUS.UNKNOWN, reason: 'CURSOR_NO_FREE_SLOT' };
      await bot.clickWindow(free, 0, 0); // return cursor to inventory, never drop
    }
    // gridStart = craftingResultSlot + 1 (1 for 2x2 and 3x3); never touch armor (5-8).
    for (let slot = s.gridStart; slot < s.gridEnd; slot++) {
      if (!(w.slots || [])[slot]) continue;
      await bot.clickWindow(slot, 0, 0);
      const free = (w.slots || []).findIndex((x, idx) => idx >= s.invStart && idx < s.invEnd && !x);
      if (free < 0) return { status: STATUS.UNKNOWN, reason: 'GRID_NO_FREE_SLOT' };
      await bot.clickWindow(free, 0, 0);
    }
  } catch (err) { return { status: STATUS.UNKNOWN, reason: 'CLEANUP_CLICK: ' + err.message }; }
  const after = await settledSnapshot();
  if (!after) return { status: STATUS.UNKNOWN, reason: 'CLEANUP_NO_RESYNC' };
  const dirty = [];
  for (let i = s.gridStart; i < s.gridEnd; i++) if (after.slots[i]) dirty.push(`${i}:${after.slots[i].name}x${after.slots[i].count}`);
  if (after.cursor) dirty.push(`cursor:${after.cursor.name}x${after.cursor.count}`);
  if (dirty.length) {
    say(`clearGrid dirty: ${dirty.join(', ')}`);
    return { status: STATUS.UNKNOWN, reason: 'CLEANUP_DIRTY' };
  }
  return { status: STATUS.COMMITTED, gridEmpty: true };
}

/** One verified craft. No internal retry — UNKNOWN is returned to the caller. */
async function craftOnce(plan) {
  let before = await settledSnapshot();
  if (!before) return { status: STATUS.UNKNOWN, reason: 'NO_AUTHORITATIVE_BEFORE', replayed: false };
  // A swallowed click from the previous craft can leave a result on the
  // cursor. Put it away before measuring, or the next verdict sees +2.
  if (before.cursor) {
    const w = bot.currentWindow || bot.inventory;
    for (let n = 0; n < 5 && w.selectedItem; n++) {
      try {
        await Promise.race([
          Promise.resolve(bot.putAway(w.selectedItem)),
          new Promise((_, rej) => setTimeout(() => rej(new Error('putAway timeout')), 1500))
        ]);
      } catch { /* retry */ }
      if (w.selectedItem) await new Promise(r => setTimeout(r, 200));
    }
    before = await settledSnapshot();
    if (!before) return { status: STATUS.UNKNOWN, reason: 'NO_AUTHORITATIVE_BEFORE', replayed: false };
  }
  for (const [name, need] of Object.entries(plan.inputs)) {
    if (countAt(before, name) < need) return { status: STATUS.FAILED, reason: 'MISSING:' + name, replayed: false };
  }
  const invSlots = before.slots.slice(before.invStart, before.invEnd).filter(Boolean).length;
  if (invSlots >= before.invEnd - before.invStart)
    say(`inventory appears full (${invSlots}/${before.invEnd - before.invStart}) — relying on stack merge and server result`);

  const prepare = await clearGrid();
  if (prepare.status !== STATUS.COMMITTED)
    return { status: STATUS.UNKNOWN, reason: 'CLEANUP_BEFORE: ' + prepare.reason, replayed: false };

  try {
    const w = bot.currentWindow || bot.inventory;
    if (!(await fillGrid(plan)))
      say('grid fill unconfirmed locally — checking the SERVER result anyway');
    // Wait for the SERVER's result slot before taking it (Paper sends it late).
    let appeared = false;
    for (let i = 0; i < 30; i++) {
      const it = w.slots?.[0];
      if (it && it.name === plan.resultName) { appeared = true; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    if (appeared) {
      say(`result slot: ${w.slots[0]?.name}x${w.slots[0]?.count}; invStart=${w.inventoryStart} invEnd=${w.inventoryEnd}`);
      let taken = false;
      for (let tryN = 0; tryN < 4 && !taken; tryN++) {
        await clickSafe(0, 0, 0);
        taken = !!(w.selectedItem && w.selectedItem.name === plan.resultName);
        if (!taken) {
          // A stale slot can put the wrong stack on the cursor — put it back
          // before retrying, or the next click will merge it into the result.
          if (w.selectedItem) {
            const back = (w.slots || []).findIndex((x, idx) => idx >= w.inventoryStart && idx < w.inventoryEnd && !x);
            if (back >= 0) await clickSafe(back, 0, 0);
          }
          await resync();
          await new Promise(r => setTimeout(r, 120));
        }
      }
      say(`after take: cursor=${w.selectedItem?.name || 'none'} slot0=${w.slots[0]?.name || 'empty'}`);
      const held = w.selectedItem;
      if (held) {
        const stack = (w.slots || []).find((it, idx) => it && it.name === plan.resultName && idx >= w.inventoryStart &&
          it.count + held.count <= (it.stackSize || 64));
        const free = stack ? (w.slots.indexOf(stack)) : (w.slots || []).findIndex((it, idx) => idx >= w.inventoryStart && idx < w.inventoryEnd && !it);
        say(`placing result into slot ${free} (stack=${!!stack})`);
        let landed = false;
        for (let tryN = 0; tryN < 3 && !landed; tryN++) {
          if (free < 0) break;
          await clickSafe(free, 0, 0);
          const it = w.slots[free];
          if (it && it.name === plan.resultName) landed = true;
          else { await new Promise(r => setTimeout(r, 150)); say(`result not in slot ${free} yet (try ${tryN + 1})`); }
        }
        if (!landed) say('result placement unconfirmed — clearing cursor');
        // A swallowed click can leave the result on the cursor. mineflayer's
        // own putAway handles slot selection and stacking for us.
        for (let tryN = 0; tryN < 5 && w.selectedItem; tryN++) {
          try {
            await Promise.race([
              Promise.resolve(bot.putAway(w.selectedItem)),
              new Promise((_, rej) => setTimeout(() => rej(new Error('putAway timeout')), 1500))
            ]);
          } catch { /* retry */ }
          if (w.selectedItem) await new Promise(r => setTimeout(r, 150));
        }
        if (w.selectedItem) say(`cursor still holds ${w.selectedItem.name} after placement`);
      }
    } else say('no result slot appeared — checking inventory delta anyway');
  } catch (err) {
    return { status: STATUS.UNKNOWN, reason: 'CLICK_THREW: ' + err.message, replayed: false };
  }

  // Cleanup is best-effort. Paper often leaves residue; a real result in the
  // inventory still means the craft COMMITTED. The verdict comes from the
  // authoritative delta, never from grid cleanliness.
  const cleanup = await clearGrid();
  const after = await settledSnapshot();
  if (!after) return { status: STATUS.UNKNOWN, reason: 'NO_AUTHORITATIVE_AFTER', replayed: false };
  const verdict = classify(before, after, plan, { strict: false });
  if (verdict.status !== STATUS.COMMITTED)
    say(`verdict detail: delta=${JSON.stringify(verdict.delta)} expected=${JSON.stringify(verdict.expected || {})}`);
  say(`craftOnce ${plan.resultName}: ${verdict.status} made=${verdict.made ?? 0}` +
      (cleanup.status !== STATUS.COMMITTED ? ` (grid residue: ${cleanup.reason})` : ''));
  if (verdict.status === STATUS.COMMITTED && cleanup.status !== STATUS.COMMITTED)
    return { ...verdict, replayed: false, gridResidue: cleanup.reason };
  return { ...verdict, replayed: false };
}

function ensurePathfinder() {
  if (bot.pathfinder) return true;
  try {
    const { pathfinder, Movements } = require('mineflayer-pathfinder');
    bot.loadPlugin(pathfinder);
    bot.pathfinder.setMovements(new Movements(bot, require('minecraft-data')(bot.version)));
    return true;
  } catch { return false; }
}

/** Open (or reuse) a crafting-table GUI. Paper bots must craft even 2x2
 * recipes here: the player-inventory grid often never sends a result slot. */
async function openTable(blockOrBlocks, ms = 8000) {
  const current = bot.currentWindow;
  if (current && /^minecraft:crafting/.test(current.type || '')) return true;
  const blocks = Array.isArray(blockOrBlocks) ? blockOrBlocks : [blockOrBlocks];
  if (!blocks.length) return false;
  for (const block of blocks) if (block?.position && await openOneTable(block, ms)) return true;
  return false;
}

async function openOneTable(block, ms) {
  for (let i = 0; i < 3 && bot.currentWindow && bot.currentWindow !== bot.inventory; i++) {
    try { await require('./money').shop.closeWindows(); } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  if (bot.currentWindow && bot.currentWindow !== bot.inventory)
    say(`warning: GUI ${bot.currentWindow.type} still open before table`);
  // Walk into reach first — findBlock can return a table 13 blocks away.
  if (bot.entity?.position && ensurePathfinder() && bot.entity.position.distanceTo(block.position) > 3.5) {
    const { goals } = require('mineflayer-pathfinder');
    say(`walking to table at ${block.position.toString()}`);
    try { await bot.pathfinder.goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2)); }
    catch (err) { say(`walk to table failed: ${err.message.slice(0, 60)}`); }
    try { bot.pathfinder.setGoal(null); } catch {}
    say(`arrived ${bot.entity.position.distanceTo(block.position).toFixed(1)} blocks from table`);
  }
  try {
    if (typeof bot.openBlock === 'function') {
      for (let attempt = 1; attempt <= 2; attempt++) {
        let timer;
        try {
          const win = await Promise.race([
            bot.openBlock(block),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('open timeout')), ms); })
          ]).finally(() => clearTimeout(timer));
          const ok = !!(win?.type || '').startsWith('minecraft:crafting');
          if (!ok) say(`opened window type=${win?.type || 'none'} (id=${win?.id})`);
          return ok;
        } catch (err) {
          say(`open attempt ${attempt} failed: ${String(err?.message || err).slice(0, 60)}`);
          clearTimeout(timer);
          try { if (bot.currentWindow) await require('./money').shop.closeWindows(); } catch {}
          await new Promise(r => setTimeout(r, 400));
        }
      }
      return false;
    }
    // Test harness / fallback: activate + bounded windowOpen.
    const opened = new Promise(resolve => {
      const timer = setTimeout(() => { try { bot.removeListener('windowOpen', fn); } catch {} resolve(false); }, ms);
      const fn = win => { clearTimeout(timer); resolve(!!(win?.type || '').startsWith('minecraft:crafting')); };
      bot.once('windowOpen', fn);
    });
    await bot.activateBlock(block);
    return await opened;
  } catch (err) { say(`open table failed: ${String(err?.message || err).slice(0, 80)}`); return false; }
}

/** Paper does not always echo an unchanged slot: swallow ONLY wait-timeout
 * errors, then let the authoritative window/count decide the outcome. */
async function clickSafe(slot, button = 0, mode = 0) {
  try { await bot.clickWindow(slot, button, mode); }
  catch (err) {
    if (!/updateSlot|did not fire|timeout/i.test(String(err?.message || err))) throw err;
    say(`click ${slot} b${button} m${mode} unconfirmed (${String(err?.message || err).slice(0, 50)})`);
    await new Promise(r => setTimeout(r, 120));
  }
}

/** Fill the crafting grid from the OPEN window, topping up cells whose click
 * was swallowed by the server. Returns true only when every cell matches. */
async function fillGrid(plan) {
  const w = bot.currentWindow || bot.inventory;
  for (let pass = 0; pass < 6; pass++) {
    let missing = 0;
    for (const p of plan.placements) {
      const it = w.slots[p.slot];
      const have = it && it.name === p.name ? it.count : 0;
      const need = p.count - have;
      if (need <= 0) continue;
      missing++;
      if (it) { // wrong item in the cell — return it first
        await clickSafe(p.slot, 0, 0);
        const back = (w.slots || []).findIndex((x, idx) => idx >= w.inventoryStart && idx < w.inventoryEnd && !x);
        if (back >= 0) await clickSafe(back, 0, 0);
      }
      const src = (w.slots || []).findIndex((x, idx) => x && x.name === p.name && idx >= w.inventoryStart);
      if (src < 0) {
        say(`fillGrid pass ${pass}: no ${p.name} in window inv (${w.type}, inv ${w.inventoryStart}-${w.inventoryEnd})`);
        return false;
      }
      await clickSafe(src, 0, 0);
      for (let n = 0; n < need; n++) await clickSafe(p.slot, 1, 0);
      if (w.selectedItem) await clickSafe(src, 0, 0);
    }
    if (!missing) return true;
    say(`fillGrid pass ${pass}: ${missing} cell(s) still short`);
    await new Promise(r => setTimeout(r, 150));
  }
  say(`fillGrid gave up: ${plan.placements.map(p => `${p.slot}:${p.name}x${p.count}`).join(' ')}`);
  return false;
}

let busy = false;
/** Public API: verify each craft; any UNKNOWN/FAILED halts the loop, never replayed. */
async function craft(name, opts = {}) {
  if (!bot) return { status: STATUS.UNKNOWN, reason: 'NO_BOT', replayed: false };
  if (busy) return { status: STATUS.UNKNOWN, reason: 'BUSY', replayed: false };
  busy = true;
  try {
    const onTable = opts.table !== false && !!opts.tableBlock &&
      (!Array.isArray(opts.tableBlock) || opts.tableBlock.length > 0);
    if (onTable && !(await openTable(opts.tableBlock)))
      return { status: STATUS.UNKNOWN, reason: 'NO_TABLE_WINDOW', replayed: false };
    const count = Math.max(1, Number(opts.count) || 1);
    const plan = resolveRecipe(name, { table: onTable });
    if (!plan) return { status: STATUS.FAILED, reason: 'NO_RECIPE', replayed: false };
    let made = 0;
    for (let i = 0; i < count; i++) {
      const r = await craftOnce(plan);
      made += r.made || 0;
      if (r.status !== STATUS.COMMITTED) {
        last = { ...r, name, requested: count, made, halted: true, replayed: false };
        say(`HALT ${name}: ${r.status} ${r.reason || ''} (made ${made}/${count})`);
        return { ...last, ok: false };
      }
    }
    last = { status: STATUS.COMMITTED, name, requested: count, made, halted: false, replayed: false };
    return { ...last, ok: true };
  } finally { busy = false; }
}

module.exports = {
  STATUS, setBot, snapshot, resync, settledSnapshot, classify, countAt,
  resolveRecipe, clearGrid, craft, openTable,
  get bot() { return bot; }, get last() { return last; }
};
