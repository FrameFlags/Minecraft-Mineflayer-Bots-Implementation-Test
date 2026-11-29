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
  const counts = {};
  for (const it of slots) if (it) counts[it.name] = (counts[it.name] || 0) + it.count;
  const cur = w.selectedItem;
  return {
    windowId: w.id, type: w.type, revision, stale,
    slots, counts,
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
  if (!(await resync())) return null;
  const a = snapshot();
  await new Promise(r => setTimeout(r, ms));
  if (!(await resync())) return null;
  const b = snapshot();
  if (!a || !b || a.stale || b.stale) return null;
  return fullSnapshotEqual(a, b) ? b : null;
}

/**
 * Pure classifier over the COMPLETE multiset delta. Supports remainders and
 * duplicate ingredients because the resolver supplies the full expected set.
 * plan = { inputs:{name:count}, outputs:{name:count}, remainders:{}, crafts:1 }
 */
function classify(before, after, plan) {
  if (!before || !after || after.stale) return { status: STATUS.UNKNOWN, reason: 'NO_AUTHORITATIVE_SNAPSHOT' };
  const delta = {};
  for (const name of new Set([...Object.keys(before.counts), ...Object.keys(after.counts)]))
    delta[name] = countAt(after, name) - countAt(before, name);
  const expected = {};
  for (const [name, n] of Object.entries(plan.inputs || {})) expected[name] = (expected[name] || 0) - n * plan.crafts;
  for (const [name, n] of Object.entries(plan.outputs || {})) expected[name] = (expected[name] || 0) + n * plan.crafts;
  for (const [name, n] of Object.entries(plan.remainders || {})) expected[name] = (expected[name] || 0) + n * plan.crafts;
  const all = new Set([...Object.keys(expected), ...Object.keys(delta)]);
  const mismatch = [...all].filter(name => (expected[name] || 0) !== (delta[name] || 0));
  if (!mismatch.length)
    return { status: STATUS.COMMITTED, made: (plan.outputs[plan.resultName] || 0) * plan.crafts, delta };
  const changed = Object.keys(delta).filter(name => delta[name] !== 0);
  const noRelevantChange = changed.every(name => name in expected) &&
    Object.keys(expected).every(name => (delta[name] || 0) === 0);
  if (noRelevantChange) return { status: STATUS.FAILED, made: 0, delta, reason: 'NO_OBSERVED_CHANGE' };
  return { status: STATUS.UNKNOWN, made: 0, delta, mismatch, reason: 'INCONSISTENT_DELTA' };
}

module.exports = {
  STATUS, setBot, snapshot, resync, settledSnapshot, classify,
  countAt, get bot() { return bot; }, get last() { return last; }
};
