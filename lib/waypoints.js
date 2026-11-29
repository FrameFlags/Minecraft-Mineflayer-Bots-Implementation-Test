'use strict';
/**
 * Locator-bar waypoint tracker (MC 1.21.6+ / protocol 775).
 *
 * The server sends `tracked_waypoint` packets with one of four position kinds:
 *   empty   — no position
 *   vec3i   — exact x/y/z (what this server uses for every player)
 *   chunk   — chunkX/chunkZ (centre + ~11 blocks uncertainty)
 *   azimuth — bearing in radians only (fallback: triangulate from two homes)
 *
 * This module is pure with respect to the network: it only consumes packets
 * handed to it, so it can be unit-tested offline.
 */

const STATUS = Object.freeze({ TRACK: 'track', UNTRACK: 'untrack', UPDATE: 'update' });

function createTracker(opts = {}) {
  const { log = () => {}, selfId = null, selfName = null, resolveName = null } = opts;
  const tracks = new Map();     // id -> latest { id, name, dim, pos, kind, uncertainty, ts, observer }
  const observations = [];      // { id, name, dim, observer, azimuth, yaw, ts }
  let packetCount = 0;

  function observe(packet, context = {}) {
    packetCount++;
    const wp = packet.waypoint || {};
    const id = wp.hasUUID ? wp.uuid : wp.id;
    if (!id) return null;
    if (selfId && id === selfId) return null; // never report our own bot
    const op = packet.operation;
    if (op === STATUS.UNTRACK) { tracks.delete(id); return null; }

    const name = resolveName ? resolveName(id) : (wp.name || null);
    if (selfName && name && name.toLowerCase() === String(selfName).toLowerCase()) return null;
    const dim = context.dim || 'unknown';
    const observer = context.position ? { ...context.position } : null;

    let pos = null;
    let uncertainty = 0;
    let kind = wp.type || 'empty';
    const data = wp.data;
    if (kind === 'vec3i' && data && Number.isFinite(data.x)) {
      pos = { x: data.x, y: data.y, z: data.z };
    } else if (kind === 'chunk' && data) {
      pos = { x: data.chunkX * 16 + 8, y: null, z: data.chunkZ * 16 + 8 };
      uncertainty = 11.4; // half-diagonal of a 16x16 chunk
    } else if (kind === 'azimuth' && Number.isFinite(data)) {
      // Bearing only: keep it for triangulation, don't invent coordinates.
      if (observer) observations.push({
        id, name, dim, observer, azimuth: data,
        yaw: context.yaw ?? null, ts: Date.now()
      });
      // Trim old observations so the array cannot grow forever.
      if (observations.length > 4000) observations.splice(0, observations.length - 2000);
    }
    if (op === STATUS.TRACK && tracks.has(id) && !pos) return null; // empty track, ignore
    if (!pos && op !== STATUS.UPDATE) return null;

    if (pos) {
      const prev = tracks.get(id);
      tracks.set(id, {
        id, name, dim, pos, kind, uncertainty, ts: Date.now(),
        observer, firstSeen: prev?.firstSeen || Date.now(),
        updates: (prev?.updates || 0) + 1
      });
    }
    return tracks.get(id) || null;
  }

  function snapshot(dim = null) {
    const all = [...tracks.values()];
    return dim ? all.filter(t => !t.dim || t.dim === dim) : all;
  }

  function clear() { tracks.clear(); observations.length = 0; packetCount = 0; }

  return { tracks, observations, observe, snapshot, clear,
           get packetCount() { return packetCount; } };
}

/** Convert a bearing observation to a unit xz direction. */
function bearingDirection(obs, convention = 'absolute') {
  const a = convention === 'relative' && Number.isFinite(obs.yaw)
    ? obs.azimuth + obs.yaw : obs.azimuth;
  return { x: Math.sin(a), z: Math.cos(a) };
}

/** Intersect two bearing rays. Returns null for parallel/identical rays. */
function intersectBearings(a, b, convention = 'absolute') {
  if (!a || !b || a.dim !== b.dim) return null;
  const d1 = bearingDirection(a, convention);
  const d2 = bearingDirection(b, convention);
  const cross = d1.x * d2.z - d1.z * d2.x;
  if (Math.abs(cross) < 1e-8) return null;
  const dx = b.observer.x - a.observer.x;
  const dz = b.observer.z - a.observer.z;
  const t1 = (dx * d2.z - dz * d2.x) / cross;
  const t2 = (dx * d1.z - dz * d1.x) / cross;
  if (t1 < 0 || t2 < 0) return null; // rays point away from each other
  return { x: a.observer.x + t1 * d1.x, z: a.observer.z + t1 * d1.z, dim: a.dim };
}

/** Triangulate each id from its two most recent distant-enough observations. */
function triangulateAll(tracker, convention = 'absolute') {
  const results = [];
  const byId = new Map();
  for (const o of tracker.observations) {
    if (!byId.has(o.id)) byId.set(o.id, []);
    byId.get(o.id).push(o);
  }
  for (const [id, obs] of byId) {
    if (obs.length < 2) continue;
    const a = obs[obs.length - 2];
    const b = obs[obs.length - 1];
    const distance = Math.hypot(b.observer.x - a.observer.x, b.observer.z - a.observer.z);
    if (distance < 5) continue; // need separated observation points
    const point = intersectBearings(a, b, convention);
    if (point) results.push({ id, name: b.name, dim: b.dim, point, separation: distance, ts: Date.now() });
  }
  return results;
}

module.exports = { createTracker, bearingDirection, intersectBearings, triangulateAll, STATUS };
