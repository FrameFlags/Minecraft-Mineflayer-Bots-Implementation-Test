'use strict';
/** Offline tests for the pure locator-bar tracker and triangulation math. */
const assert = require('node:assert');
const wp = require('../lib/waypoints');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function vecPacket(op, id, x, y, z) {
  return { operation: op, waypoint: { hasUUID: true, uuid: id, type: 'vec3i', data: { x, y, z } } };
}

test('tracks exact vec3i positions and ignores self', () => {
  const t = wp.createTracker({ selfId: 'self' });
  t.observe(vecPacket('track', 'self', 1, 2, 3), { dim: 'overworld' });
  t.observe(vecPacket('track', 'player-a', 10, 64, -20), { dim: 'overworld' });
  t.observe(vecPacket('update', 'player-a', 11, 64, -21), { dim: 'overworld' });
  const list = t.snapshot();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].pos, { x: 11, y: 64, z: -21 });
  assert.equal(list[0].updates, 2);
});

test('untrack removes a player', () => {
  const t = wp.createTracker();
  t.observe(vecPacket('track', 'a', 0, 0, 0), { dim: 'end' });
  t.observe({ operation: 'untrack', waypoint: { hasUUID: true, uuid: 'a', type: 'empty' } }, { dim: 'end' });
  assert.equal(t.snapshot().length, 0);
});

test('chunk waypoint yields centre with uncertainty', () => {
  const t = wp.createTracker();
  t.observe({ operation: 'track', waypoint: { hasUUID: false, id: 'p', type: 'chunk', data: { chunkX: 3, chunkZ: -2 } } }, { dim: 'nether' });
  const p = t.snapshot('nether')[0];
  assert.equal(p.pos.x, 56);
  assert.equal(p.pos.z, -24);
  assert.ok(p.uncertainty > 10);
});

test('azimuth observations triangulate from two separated homes', () => {
  const t = wp.createTracker();
  // Target at (10, 10). Observer A at (0,0) sees bearing atan2(10,10)=45deg.
  // Observer B at (20,0) sees bearing atan2(10,-10)=135deg.
  const a = Math.PI / 4, b = -Math.PI / 4;
  t.observe({ operation: 'track', waypoint: { hasUUID: true, uuid: 'p', type: 'azimuth', data: a } },
    { dim: 'overworld', position: { x: 0, y: 64, z: 0 } });
  t.observe({ operation: 'update', waypoint: { hasUUID: true, uuid: 'p', type: 'azimuth', data: b } },
    { dim: 'overworld', position: { x: 20, y: 64, z: 0 } });
  const res = wp.triangulateAll(t);
  assert.equal(res.length, 1);
  assert.ok(Math.abs(res[0].point.x - 10) < 0.01, `x=${res[0].point.x}`);
  assert.ok(Math.abs(res[0].point.z - 10) < 0.01, `z=${res[0].point.z}`);
});

test('parallel bearings do not produce a bogus fix', () => {
  const a = { observer: { x: 0, z: 0 }, azimuth: 0, dim: 'overworld' };
  const b = { observer: { x: 10, z: 0 }, azimuth: 0, dim: 'overworld' };
  assert.equal(wp.intersectBearings(a, b), null);
});

test('relative-azimuth convention applies yaw', () => {
  const obs = { observer: { x: 0, z: 0 }, azimuth: Math.PI / 2, yaw: Math.PI / 2, dim: 'overworld' };
  const d = wp.bearingDirection(obs, 'relative');
  assert.ok(Math.abs(d.x - 0) < 1e-9, `x=${d.x}`);
  assert.ok(Math.abs(d.z + 1) < 0.01, `z=${d.z}`);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS', name); }
    catch (err) { failed++; console.error('FAIL', name, '-', err.message); }
  }
  process.exit(failed ? 1 : 0);
})();
