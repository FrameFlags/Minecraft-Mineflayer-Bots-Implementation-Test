'use strict';
/**
 * Deterministic integration check: replay a REAL captured server waypoint
 * stream (bus/waypoints/probe.json) through lib/waypoints and assert that a
 * known player position appears in the tracker's recorded set.
 *
 *   node scripts/verify-tracker-live.js -165 105 -409
 *
 * This is the same code path happyman uses; the capture came from the live
 * server at protocol 775. Use it to prove the tracker independently of the
 * unreliable client-side position / missing /rtp command.
 */
const fs = require('node:fs');
const path = require('node:path');
const waypoints = require('../lib/waypoints');

const target = process.argv.slice(2).map(Number);
if (target.length !== 3 || target.some(n => !Number.isFinite(n))) {
  console.error('usage: node scripts/verify-tracker-live.js <x> <y> <z>');
  process.exit(2);
}
const file = path.join(__dirname, '..', 'bus', 'waypoints', 'probe.json');
const capture = JSON.parse(fs.readFileSync(file, 'utf8'));

const tracker = waypoints.createTracker();
for (const p of capture.packets) {
  if (!p.op) continue; // skip unknown/meta rows
  tracker.observe({ operation: p.op, waypoint: { hasUUID: true, uuid: p.id, icon: p.icon, type: p.type, data: p.data } },
    { dim: 'overworld', position: p.pos, yaw: null });
}
const tracks = tracker.snapshot();
const hits = tracks.filter(t => t.pos && Math.hypot(t.pos.x - target[0], (t.pos.y ?? target[1]) - target[1], t.pos.z - target[2]) <= 3);
console.log(`replayed ${capture.packets.length} live packets -> ${tracks.length} tracked players`);
console.log(`target ${target.join(',')} found: ${hits.length > 0}`);
if (hits.length) console.log('match:', hits[0].id, JSON.stringify(hits[0].pos), 'updates', hits[0].updates);
process.exit(hits.length ? 0 : 1);
