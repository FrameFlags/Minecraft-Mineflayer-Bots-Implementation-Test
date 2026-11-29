'use strict';
(function () {
  const canvas = document.getElementById('map');
  const ctx = canvas.getContext('2d');
  const els = {
    meta: document.getElementById('meta'), empty: document.getElementById('empty'),
    players: document.getElementById('players'), count: document.getElementById('playerCount'),
    dwell: document.getElementById('dwell'), homes: document.getElementById('homes'),
    dims: document.getElementById('dims'), heat: document.getElementById('heat'),
    trails: document.getElementById('trails'), names: document.getElementById('names'),
    fit: document.getElementById('fit'), play: document.getElementById('play'),
    time: document.getElementById('time'), timeLabel: document.getElementById('timeLabel')
  };

  let data = { tracks: {}, history: [], homes: {} };
  let dim = 'all', playing = true, redrawQueued = false;
  let manualBounds = null;

  function colorOf(id) {
    let h = 2166136261;
    for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    const hue = Math.abs(h) % 360;
    return `hsl(${hue} 72% 62%)`;
  }
  function shortId(id) { return String(id || '?').slice(0, 8); }
  function labelOf(p) { return (p.name || shortId(p.id)); }
  function inDim(p) { return dim === 'all' || !p.dim || p.dim === dim; }
  function iso(ts) { return new Date(ts).toLocaleTimeString(); }

  function samplesUpTo() {
    const hist = Array.isArray(data.history) ? data.history : [];
    const pct = Number(els.time.value) / 100;
    const cutoff = Math.floor(pct * hist.length);
    return hist.slice(0, cutoff);
  }

  function points(samples) {
    const out = [];
    for (const s of samples) {
      if (!inDim(s)) continue;
      for (const p of s.players || []) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.z) || !inDim(p)) continue;
        out.push({ x: p.x, z: p.z, y: p.y, id: p.id, name: p.name, kind: p.kind, dim: p.dim, ts: s.ts, live: false });
      }
    }
    if (Number(els.time.value) >= 100) {
      for (const t of Object.values(data.tracks || {})) {
        if (t.pos && Number.isFinite(t.pos.x) && inDim(t)) {
          out.push({ x: t.pos.x, z: t.pos.z, y: t.pos.y, id: t.id, name: t.name, kind: t.kind, dim: t.dim, ts: t.ts, live: true });
        }
      }
    }
    return out;
  }

  function boundsFor(pts) {
    if (!pts.length) return { minX: -100, maxX: 100, minZ: -100, maxZ: 100 };
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
    }
    const padX = Math.max(20, (maxX - minX) * 0.12), padZ = Math.max(20, (maxZ - minZ) * 0.12);
    return { minX: minX - padX, maxX: maxX + padX, minZ: minZ - padZ, maxZ: maxZ + padZ };
  }

  function niceStep(span, targetPx) {
    const raw = span / Math.max(1, targetPx / 90);
    const pow = Math.pow(10, Math.floor(Math.log10(raw || 1)));
    for (const m of [1, 2, 5, 10]) if (pow * m >= raw) return pow * m;
    return pow * 10;
  }

  function draw() {
    redrawQueued = false;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = rect.width, H = rect.height;
    ctx.fillStyle = '#0b1016'; ctx.fillRect(0, 0, W, H);

    const samples = samplesUpTo();
    const pts = points(samples);
    els.empty.style.display = pts.length ? 'none' : 'grid';
    const b = manualBounds || boundsFor(pts);
    const sx = W / Math.max(1, b.maxX - b.minX);
    const sz = H / Math.max(1, b.maxZ - b.minZ);
    const X = x => (x - b.minX) * sx;
    const Y = z => (z - b.minZ) * sz;

    // grid
    const step = niceStep(Math.max(b.maxX - b.minX, b.maxZ - b.minZ), Math.min(W, H));
    ctx.strokeStyle = '#1d2733'; ctx.lineWidth = 1;
    ctx.fillStyle = '#5b6b80'; ctx.font = '10px ui-monospace,monospace';
    for (let x = Math.ceil(b.minX / step) * step; x <= b.maxX; x += step) {
      ctx.beginPath(); ctx.moveTo(X(x), 0); ctx.lineTo(X(x), H); ctx.stroke();
      ctx.fillText(String(x), X(x) + 3, 12);
    }
    for (let z = Math.ceil(b.minZ / step) * step; z <= b.maxZ; z += step) {
      ctx.beginPath(); ctx.moveTo(0, Y(z)); ctx.lineTo(W, Y(z)); ctx.stroke();
      ctx.fillText(String(z), 3, Y(z) - 3);
    }

    // heatmap: count samples per world cell
    if (els.heat.checked && pts.length) {
      const cellWorld = Math.max(4, step / 4);
      const cells = new Map();
      for (const p of pts) {
        const key = `${Math.floor(p.x / cellWorld)},${Math.floor(p.z / cellWorld)}`;
        cells.set(key, (cells.get(key) || 0) + 1);
      }
      const max = Math.max(...cells.values());
      for (const [key, count] of cells) {
        const [cx, cz] = key.split(',').map(Number);
        const px = X(cx * cellWorld), py = Y(cz * cellWorld);
        const w = Math.max(2, cellWorld * sx), h = Math.max(2, cellWorld * sz);
        ctx.fillStyle = `rgba(94,201,167,${0.05 + 0.5 * (count / max)})`;
        ctx.fillRect(px, py, w, h);
      }
    }

    // historical dots
    if (els.trails.checked) {
      for (const p of pts) {
        if (p.live) continue;
        ctx.globalAlpha = 0.45;
        ctx.fillStyle = colorOf(p.id);
        ctx.beginPath(); ctx.arc(X(p.x), Y(p.z), 1.7, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    // current positions
    for (const p of pts) {
      if (!p.live) continue;
      const x = X(p.x), y = Y(p.z);
      ctx.fillStyle = colorOf(p.id);
      ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#0b1016'; ctx.lineWidth = 1.5; ctx.stroke();
      if (els.names.checked) {
        ctx.font = '11px ui-monospace,monospace';
        const text = `${labelOf(p)} · ${shortId(p.id)}`;
        const tw = ctx.measureText(text).width;
        ctx.fillStyle = 'rgba(11,16,22,.8)'; ctx.fillRect(x + 8, y - 8, tw + 6, 14);
        ctx.fillStyle = colorOf(p.id); ctx.fillText(text, x + 11, y + 2);
      }
    }
  }

  function renderLists(samples) {
    const byId = new Map();
    for (const t of Object.values(data.tracks || {})) if (inDim(t)) byId.set(t.id, { ...t });
    for (const s of samples) for (const p of (s.players || [])) {
      if (!byId.has(p.id) && inDim(p)) byId.set(p.id, p);
    }
    els.count.textContent = `${byId.size}`;
    els.players.innerHTML = '';
    for (const p of byId.values()) {
      const row = document.createElement('div'); row.className = 'row';
      row.innerHTML = `<span class="swatch" style="background:${colorOf(p.id)}"></span>` +
        `<span class="who">${escapeHtml(labelOf(p))} <span class="muted">${escapeHtml(shortId(p.id))}</span></span>` +
        `<span class="num">${p.pos ? `${Math.round(p.pos.x)},${Math.round(p.pos.z)}` : '—'}</span>`;
      els.players.appendChild(row);
    }

    // dwell: group history samples per player into 16-block cells
    const cells = new Map();
    for (const s of samples) for (const p of (s.players || [])) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.z) || !inDim(p)) continue;
      const key = `${p.id}|${Math.floor(p.x / 16)}|${Math.floor(p.z / 16)}`;
      const e = cells.get(key) || { id: p.id, name: p.name, x: Math.floor(p.x / 16) * 16, z: Math.floor(p.z / 16) * 16, n: 0, first: s.ts, last: s.ts };
      e.n++; e.last = s.ts; cells.set(key, e);
    }
    const top = [...cells.values()].sort((a, b) => b.n - a.n).slice(0, 8);
    els.dwell.innerHTML = top.length ? '' : '<div class="muted">No dwell data yet.</div>';
    for (const e of top) {
      const mins = ((e.last - e.first) / 60000).toFixed(1);
      const row = document.createElement('div'); row.className = 'row';
      row.innerHTML = `<span class="swatch" style="background:${colorOf(e.id)}"></span>` +
        `<span class="who">${escapeHtml(e.name || shortId(e.id))} <span class="muted">${e.x},${e.z}</span></span>` +
        `<span class="num">${e.n} hits · ${mins}m</span>`;
      els.dwell.appendChild(row);
    }

    els.homes.innerHTML = '';
    for (const [name, h] of Object.entries(data.homes || {})) {
      if (!inDim(h)) continue;
      const row = document.createElement('div'); row.className = 'row';
      row.innerHTML = `<span class="who">home ${escapeHtml(name)} <span class="muted">${escapeHtml(h.dim || '')}</span></span>` +
        `<span class="num">${Math.round(h.x)},${Math.round(h.y)},${Math.round(h.z)}</span>`;
      els.homes.appendChild(row);
    }
    if (!els.homes.children.length) els.homes.innerHTML = '<div class="muted">No homes set.</div>';
  }

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function refresh() {
    const samples = samplesUpTo();
    draw(); renderLists(samples);
    const hist = Array.isArray(data.history) ? data.history : [];
    els.meta.textContent = `${Object.keys(data.tracks || {}).length} visible · ${data.packetsSeen || 0} packets · ${hist.length} samples · ${data.bot || 'no bot'}`;
    els.timeLabel.textContent = Number(els.time.value) >= 100 ? 'latest' : `${iso(samples.length ? samples[samples.length - 1].ts : Date.now())} (${samples.length})`;
  }
  function queueDraw() { if (!redrawQueued) { redrawQueued = true; requestAnimationFrame(refresh); } }

  async function load() {
    try {
      const r = await fetch('/api/data', { cache: 'no-store' });
      data = await r.json();
      if (playing) { els.time.value = 100; }
      refresh();
    } catch (err) { els.meta.textContent = 'API error: ' + err.message; }
  }

  els.dims.addEventListener('click', e => {
    const btn = e.target.closest('button[data-dim]'); if (!btn) return;
    dim = btn.dataset.dim;
    for (const b of els.dims.querySelectorAll('button')) b.classList.toggle('active', b === btn);
    manualBounds = null; queueDraw();
  });
  for (const el of [els.heat, els.trails, els.names]) el.addEventListener('change', queueDraw);
  els.fit.addEventListener('click', () => { manualBounds = null; queueDraw(); });
  els.time.addEventListener('input', () => { playing = false; els.play.textContent = 'play'; queueDraw(); });
  els.play.addEventListener('click', () => {
    playing = !playing; els.play.textContent = playing ? 'pause' : 'play';
    if (playing) els.time.value = 100; queueDraw();
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const b = manualBounds || boundsFor(points(samplesUpTo()));
    const f = e.deltaY > 0 ? 1.15 : 0.87;
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    const hx = (b.maxX - b.minX) * f / 2, hz = (b.maxZ - b.minZ) * f / 2;
    manualBounds = { minX: cx - hx, maxX: cx + hx, minZ: cz - hz, maxZ: cz + hz };
    queueDraw();
  }, { passive: false });
  canvas.addEventListener('pointerdown', e => {
    const start = { x: e.clientX, y: e.clientY };
    const base = manualBounds || boundsFor(points(samplesUpTo()));
    const rect = canvas.getBoundingClientRect();
    const move = ev => {
      const dx = (ev.clientX - start.x) / rect.width * (base.maxX - base.minX);
      const dz = (ev.clientY - start.y) / rect.height * (base.maxZ - base.minZ);
      manualBounds = { minX: base.minX - dx, maxX: base.maxX - dx, minZ: base.minZ - dz, maxZ: base.maxZ - dz };
      queueDraw();
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  });
  window.addEventListener('resize', queueDraw);

  load();
  setInterval(load, 2500);
})();
