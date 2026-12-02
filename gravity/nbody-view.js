import { observeCanvasSize } from './canvas-size.js';
import { createCardDrawing } from './nbody-card.js';
import { createGpuNBody, supported as physicsFits } from './nbody-gpu.js';
import { barStrength, centreOf } from './nbody.js';
import { full } from './full.js';
/**
 * Renderer and worker driver for the self-gravitating modes.
 * One stage can show one or two panels side by side; each panel runs its own worker.
 * Particles are drawn as additive points; dark-matter particles are optional.
 *
 * On the graphics card (studioCard, hub #535) the same picture is drawn with WebGL 2
 * (nbody-card.js). The 2D drawing below stays as the fallback: no WebGL 2, WebGL in software,
 * ?gpu=off or ?gravity=2d. With ?full=exact the physics runs on the card too (nbody-gpu.js) and
 * the worker only builds the starting galaxy; see full.js for the preview switches.
 */

const COLORS = [
  ['#d6e7c2', 0.85],  // 0 disk A
  ['#f4e8b4', 0.95],  // 1 bulge A
  ['#9b84c8', 0.22],  // 2 halo A
  ['#e9c7dd', 0.85],  // 3 disk B
  ['#f6d7b6', 0.95],  // 4 bulge B
  ['#b78bc4', 0.22],  // 5 halo B
];
const HALO_GROUPS = new Set([2, 5]);
// ?full=counts: the largest set of stars first, then fewer while frames come too slowly.
const TIERS = ['high', 'medium', 'low'];

export function createNBodyStage({ canvas, frame = 'origin', viewRadius = 7, rate = (info) => info.tRot / 6, onFrame, onReady, onError }) {
  const bg = Array.from({ length: 90 }, (_, i) => [((i * 7919) % 997) / 997, ((i * 104729) % 991) / 991, ((i * 31) % 17) / 17]);
  const card = typeof studioCard !== 'undefined' ? studioCard : null;
  let gl = null, drawing = null, lost = false;
  if (card) {
    gl = card.context(canvas, {
      name: 'gravity', smooth: false,
      lost: () => { lost = true; },
      // The card's own simulation is gone with the context, so it starts over.
      restored: () => { lost = false; drawing = null; makeDrawing(); if (physicsOnCard && lastStart) start(...lastStart); dirty = true; request(); },
    });
    if (gl && !makeDrawing()) {
      // The card cannot draw this; a canvas with a WebGL context cannot become 2D, so swap it.
      gl = null;
      const fresh = canvas.cloneNode(true);
      canvas.replaceWith(fresh);
      canvas = fresh;
    }
  }
  function makeDrawing() {
    try {
      drawing = createCardDrawing(gl, { colors: COLORS, background: '#07100d' });
      drawing.setDots(bg);
      return true;
    } catch (e) { drawing = null; return false; }
  }
  const ctx = gl ? null : canvas.getContext('2d');
  const physicsOnCard = !!gl && full.has('exact') && physicsFits(gl);
  const counts = physicsOnCard && full.has('counts');
  const pacer = gl ? card.pacer({ steps: counts ? ['medium tier', 'low tier'] : [], onStep: () => { if (lastStart) start(...lastStart); } }) : null;
  const timer = physicsOnCard ? card.timer(gl) : null;
  let timedSteps = 0;
  if (gl) card.surface('gravity ' + (canvas.id || ''), () => ({ on: !lost, level: pacer.level, step: pacer.step, typical: pacer.info.typical, ms: timer?.ms ?? null, density: gl.drawingBufferWidth / Math.max(1, width) }));
  let lastStart = null;
  const stage = canvas.closest('.stage') || canvas.parentElement;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let panels = [];               // {worker, n, group, pos, info, time, waiting, label, centre}; on the card also {sim, owed, steps}
  let paused = motion.matches, speed = 1, showHalo = false;
  let yaw = 0.35, tilt = 0.95, zoom = 1, drag = null;
  let width = 0, height = 0, visible = true, raf = 0, last = 0, dirty = true;

  function layout() {
    if (panels.length < 2) return [{ x: 0, y: 0, w: width, h: height }];
    return width < 560
      ? [{ x: 0, y: 0, w: width, h: height / 2 }, { x: 0, y: height / 2, w: width, h: height / 2 }]
      : [{ x: 0, y: 0, w: width / 2, h: height }, { x: width / 2, y: 0, w: width / 2, h: height }];
  }

  function start(configs, labels = []) {
    stop();
    lastStart = [configs, labels];
    panels = configs.map((cfg, i) => {
      const worker = new Worker(new URL('./nbody-worker.js', import.meta.url), { type: 'module' });
      const p = { worker, n: 0, group: null, pos: null, info: null, time: 0, waiting: false, label: labels[i] || '', centre: [0, 0, 0], ready: false };
      worker.onmessage = (e) => receive(p, i, e.data);
      worker.onerror = (e) => { onError?.(e.message || 'The simulation worker failed to start.'); };
      if (physicsOnCard) {
        // The worker only builds the starting galaxy; the card runs it.
        const options = counts ? { ...(cfg.options || {}), quality: TIERS[pacer.level] } : cfg.options || {};
        worker.postMessage({ type: 'ics', kind: cfg.kind, options });
      } else {
        worker.postMessage({ type: 'init', kind: cfg.kind, options: cfg.options || {} });
      }
      return p;
    });
    dirty = true; last = 0; request();
  }

  function stop() {
    for (const p of panels) {
      p.worker?.terminate();
      p.sim?.dispose();
      drawing?.forget(p);
    }
    panels = [];
  }

  // ---- the card's own simulation (?full=exact) ----
  function cardReady(p, i, msg) {
    p.worker.terminate(); p.worker = null;
    try {
      p.sim = createGpuNBody(gl, msg.ic, { softening: msg.info.softening });
    } catch (e) {
      onError?.(e.message); return;
    }
    p.n = msg.n; p.group = msg.ic.group; p.mass = msg.ic.mass; p.fixed = msg.ic.fixed; p.info = msg.info;
    p.ready = true; p.time = 0; p.owed = 0; p.steps = 0; p.E0 = null; p.W0 = 1; p.statsAt = -Infinity; p.stats = null;
    p.galaxies = msg.info.galaxies || [{ groups: [0, 1] }];
    p.sim.readStart();   // the state at time 0, for the energy reference
    const reduced = counts ? pacer.level > 0 : undefined;
    onReady?.(i, { type: 'ready', n: p.n, group: p.group, info: { ...msg.info, reduced } });
    dirty = true; request();
  }

  // What the worker would have sent, worked out from a copy of the card's state.
  function cardStats(p, i, read) {
    const n = p.n, pos = new Float64Array(3 * n), mass = p.mass;
    for (let k = 0; k < n; k++) { pos[3 * k] = read.pos[4 * k]; pos[3 * k + 1] = read.pos[4 * k + 1]; pos[3 * k + 2] = read.pos[4 * k + 2]; }
    const sim = { n, pos, mass, group: p.group };
    const centres = p.galaxies.map((g) => centreOf(sim, g.groups, { shrink: 4 }));
    const now = performance.now();
    if (!p.stats || p.E0 == null || now - p.statsAt > 100) {
      let kinetic = 0, potential = 0;
      for (let k = 0; k < n; k++) {
        const o = 4 * k, m = mass[k], vx = read.vel[o], vy = read.vel[o + 1], vz = read.vel[o + 2];
        kinetic += 0.5 * m * (vx * vx + vy * vy + vz * vz);
        potential += 0.5 * m * read.force[o + 3];
        for (const f of p.fixed) {
          const c = f.centre || [0, 0, 0], r = Math.hypot(pos[3 * k] - c[0], pos[3 * k + 1] - c[1], pos[3 * k + 2] - c[2]) + 1e-12;
          potential += m * (f.type === 'plummer' ? -f.mass / Math.sqrt(r * r + f.scale * f.scale) : -f.mass / (r + f.scale));
        }
      }
      if (p.E0 == null) { p.E0 = kinetic + potential; p.W0 = Math.abs(potential) || 1; }
      p.stats = { A2: barStrength(sim, p.galaxies[0].groups), energyDrift: (kinetic + potential - p.E0) / p.W0 };
      p.statsAt = now;
    }
    p.centre = frameCentre(centres);
    p.time = read.time;
    const steps = read.steps - (p.reported ?? 0);
    p.reported = read.steps;
    const stepMs = timer?.ms != null && timedSteps ? timer.ms / timedSteps : null;
    onFrame?.(i, { type: 'frame', time: read.time, steps, stepMs, stats: { ...p.stats, centres } }, p.info);
  }

  function receive(p, i, msg) {
    if (msg.type === 'ics') {
      if (panels.includes(p)) cardReady(p, i, msg);
    } else if (msg.type === 'ready') {
      p.n = msg.n; p.group = msg.group; p.info = msg.info; p.ready = true; p.time = 0;
      p.pos = msg.pos || null;
      onReady?.(i, msg);
      p.waiting = false; dirty = true; request();
      if (!p.pos) { p.waiting = true; p.worker.postMessage({ type: 'tick', simDt: 0, budgetMs: 4 }); }
    } else if (msg.type === 'frame') {
      p.pos = msg.pos; p.time = msg.time; p.waiting = false;
      if (msg.stats?.centres?.length) p.centre = frameCentre(msg.stats.centres);
      onFrame?.(i, msg, p.info);
      dirty = true; request();
    } else if (msg.type === 'error') {
      onError?.(msg.message);
    }
  }

  function frameCentre(centres) {
    if (frame === 'origin') return [0, 0, 0];
    if (frame === 'first') return centres[0];
    const c = [0, 0, 0];
    for (const q of centres) { c[0] += q[0] / centres.length; c[1] += q[1] / centres.length; c[2] += q[2] / centres.length; }
    return c;
  }

  function project(x, y, z, box, c) {
    x -= c[0]; y -= c[1]; z -= c[2];
    const xx = x * Math.cos(yaw) - z * Math.sin(yaw), zz = x * Math.sin(yaw) + z * Math.cos(yaw);
    const yy = y * Math.cos(tilt) - zz * Math.sin(tilt);
    const s = Math.min(box.w, box.h) / (2.1 * viewRadius) * zoom;
    return [box.x + box.w / 2 + xx * s, box.y + box.h / 2 + yy * s];
  }

  function draw() {
    if (drawing) return drawCard();
    if (!ctx || !width || !height) return;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#07100d'; ctx.fillRect(0, 0, width, height);
    const boxes = layout();
    panels.forEach((p, i) => {
      const box = boxes[i] || boxes[0];
      ctx.save(); ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();
      for (const [x, y, a] of bg) { ctx.fillStyle = `rgba(169,189,176,${0.08 + a * 0.2})`; ctx.fillRect(box.x + x * box.w, box.y + y * box.h, 1, 1); }
      if (p.pos && p.group) {
        ctx.globalCompositeOperation = 'lighter';
        const s = Math.max(1, Math.min(2.2, Math.min(box.w, box.h) / 300)) * (p.n > 4000 ? 0.9 : 1.15);
        for (let g = 0; g < COLORS.length; g++) {
          if (HALO_GROUPS.has(g) && !showHalo) continue;
          const [color, alpha] = COLORS[g];
          ctx.fillStyle = color; ctx.globalAlpha = alpha * (p.n > 4000 ? 0.75 : 1);
          const pos = p.pos, grp = p.group;
          for (let k = 0; k < p.n; k++) {
            if (grp[k] !== g) continue;
            const [px, py] = project(pos[3 * k], pos[3 * k + 1], pos[3 * k + 2], box, p.centre);
            if (px < box.x - 2 || px > box.x + box.w + 2 || py < box.y - 2 || py > box.y + box.h + 2) continue;
            ctx.fillRect(px - s / 2, py - s / 2, s, s);
          }
        }
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      } else {
        ctx.fillStyle = '#8fa98a'; ctx.font = '11px ui-monospace,monospace'; ctx.textAlign = 'center';
        ctx.fillText('BUILDING THE GALAXY…', box.x + box.w / 2, box.y + box.h / 2);
        ctx.textAlign = 'left';
      }
      if (p.label) {
        ctx.fillStyle = i ? '#e4bdd8' : '#d4e9a5'; ctx.font = '10px ui-monospace,monospace';
        ctx.fillText(p.label, box.x + 18, box.y + 24);
      }
      ctx.restore();
    });
    if (panels.length > 1) {
      ctx.strokeStyle = '#78946377'; ctx.lineWidth = 1; ctx.beginPath();
      if (width < 560) { ctx.moveTo(0, height / 2); ctx.lineTo(width, height / 2); } else { ctx.moveTo(width / 2, 0); ctx.lineTo(width / 2, height); }
      ctx.stroke();
    }
    dirty = false;
  }

  // The same picture on the card: background, dots and stars there, labels and divider from a 2D overlay.
  function drawCard() {
    if (lost || !width || !height) return;
    const boxes = layout();
    const shown = (p) => !!(p.sim || (p.pos && p.group));
    drawing.draw({
      width, height, boxes, panels, viewRadius, showHalo, camera: { yaw, tilt, zoom },
      overlayKey: [width, height, gl.drawingBufferWidth, gl.drawingBufferHeight, panels.length, ...panels.map((p) => `${p.label}|${shown(p)}`)].join(';'),
      paintOverlay(c) {
        panels.forEach((p, i) => {
          const box = boxes[i] || boxes[0];
          c.save(); c.beginPath(); c.rect(box.x, box.y, box.w, box.h); c.clip();
          if (!shown(p)) {
            c.fillStyle = '#8fa98a'; c.font = '11px ui-monospace,monospace'; c.textAlign = 'center';
            c.fillText('BUILDING THE GALAXY…', box.x + box.w / 2, box.y + box.h / 2);
            c.textAlign = 'left';
          }
          if (p.label) {
            c.fillStyle = i ? '#e4bdd8' : '#d4e9a5'; c.font = '10px ui-monospace,monospace';
            c.fillText(p.label, box.x + 18, box.y + 24);
          }
          c.restore();
        });
        if (panels.length > 1) {
          c.strokeStyle = '#78946377'; c.lineWidth = 1; c.beginPath();
          if (width < 560) { c.moveTo(0, height / 2); c.lineTo(width, height / 2); } else { c.moveTo(width / 2, 0); c.lineTo(width / 2, height); }
          c.stroke();
        }
      },
    });
    dirty = false;
  }

  function running() { return !paused && visible && !document.hidden; }

  // ?full=exact: every step owed is taken on the card; nothing is dropped, so time runs at the speed asked.
  function stepOnCard(dt) {
    const plan = [];
    for (const p of panels) {
      if (!p.sim) continue;
      p.owed += dt * speed * rate(p.info);
      const k = Math.floor(p.owed / p.info.dt);
      if (k > 0) { p.owed -= k * p.info.dt; plan.push([p, k]); }
    }
    if (!plan.length) return;
    timer?.begin();
    let total = 0;
    for (const [p, k] of plan) { p.sim.step(p.info.dt, k); total += k; }
    timer?.end();
    timedSteps = total;
    dirty = true;
  }

  function loop(now) {
    raf = 0;
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 0; last = now;
    pacer?.take();   // a weaker-card step decided after the last frame restarts the run here
    if (physicsOnCard) {
      panels.forEach((p, i) => { const r = p.sim?.readPoll(); if (r) { cardStats(p, i, r); dirty = true; } });
      if (running()) stepOnCard(dt);
      for (const p of panels) if (p.sim && (running() || p.E0 == null)) p.sim.readStart();
    }
    if (running()) {
      for (const p of panels) {
        if (p.sim || !p.worker) continue;
        if (!p.ready || p.waiting || !p.info) continue;
        // rate(info) = simulated time units per real second at 1x
        const simDt = dt * speed * rate(p.info);
        if (simDt <= 0) continue;
        p.waiting = true;
        p.worker.postMessage({ type: 'tick', simDt, budgetMs: 12 });
      }
    }
    if (dirty) draw();
    if (pacer) pacer.frame(!running() || !panels.length || panels.some((p) => !p.ready));
    const reading = panels.some((p) => p.sim?.reading);
    if (running() || dirty || reading) request(); else last = 0;
  }
  function request() { if (!raf && visible && !document.hidden) raf = requestAnimationFrame(loop); }

  // Camera
  canvas.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw, tilt }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    yaw = drag.yaw + (e.clientX - drag.x) * 0.006;
    tilt = Math.max(0.15, Math.min(Math.PI / 2, drag.tilt + (e.clientY - drag.y) * 0.006));
    dirty = true; request();
  });
  const endDrag = () => { drag = null; };
  canvas.addEventListener('pointerup', endDrag); canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('keydown', (e) => {
    const k = e.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', ' '].includes(k)) return;
    e.preventDefault();
    if (k === 'ArrowLeft') yaw -= 0.12; if (k === 'ArrowRight') yaw += 0.12;
    if (k === 'ArrowUp') tilt = Math.min(Math.PI / 2, tilt + 0.1); if (k === 'ArrowDown') tilt = Math.max(0.15, tilt - 0.1);
    if (k === '+' || k === '=') zoom = Math.min(3, zoom * 1.12); if (k === '-') zoom = Math.max(0.3, zoom / 1.12);
    if (k === ' ' && !e.repeat) api.setPaused(!paused);
    dirty = true; request();
  });

  observeCanvasSize(canvas, ctx, (w, h) => {
    width = w;
    height = h;
    draw();
  }, gl ? (w, h) => (full.has('dpr') ? card.density(w, h) : Math.min(window.devicePixelRatio || 1, 2)) : null);
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; last = 0; if (visible) { dirty = true; request(); } }, { rootMargin: '80px' }).observe(canvas);
  document.addEventListener('visibilitychange', () => { last = 0; if (!document.hidden) { dirty = true; request(); } });

  const api = {
    start, stop,
    get paused() { return paused; },
    setPaused(v) { paused = v; last = 0; dirty = true; request(); },
    setSpeed(v) { speed = v; },
    setShowHalo(v) { showHalo = v; dirty = true; request(); },
    zoomBy(f) { zoom = Math.max(0.3, Math.min(3, zoom * f)); dirty = true; request(); },
    faceOn() { tilt = tilt > 1.4 ? 0.95 : Math.PI / 2; dirty = true; request(); return tilt > 1.4; },
    resetCamera() { yaw = 0.35; tilt = 0.95; zoom = 1; dirty = true; request(); },
    get panels() { return panels; },
    /** How this stage draws and simulates: for the preview switches and the harness. */
    get card() { return { drawing: !!drawing, physics: physicsOnCard, counts, level: pacer?.level ?? null, pacer }; },
    /** For timing one frame by hand (?perf): draw now, then wait for finished pixels. */
    redraw() { draw(); },
    finish() {
      if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      else ctx?.getImageData(0, 0, 1, 1);
    },
    /** ?full=exact, ?perf: `count` steps of the first panel on the card, waited for; milliseconds. */
    timeSteps(count = 10) {
      const p = panels.find((q) => q.sim);
      if (!p) return null;
      api.finish();
      const t0 = performance.now();
      p.sim.step(p.info.dt, count);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return (performance.now() - t0) / count;
    },
  };
  // ?perf: the stages are reachable from the console as gravityStages (collapse first if opened first).
  if (card?.perf) (window.gravityStages ||= []).push(api);
  return api;
}

/** Tiny SVG line chart: series = [{values:[[x,y],...], color}] */
export function sparkline(svg, series, { xMax, yMax, xLabel = '', yLabel = '', marks = [] } = {}) {
  const W = 340, H = 200, L = 38, R = 10, T = 18, B = 34;
  const xm = xMax || Math.max(1, ...series.flatMap((s) => s.values.map((v) => v[0])));
  const ym = yMax || Math.max(1e-6, ...series.flatMap((s) => s.values.map((v) => v[1]))) * 1.1;
  const X = (x) => L + (x / xm) * (W - L - R), Y = (y) => T + (H - T - B) * (1 - y / ym);
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const y = (ym * i) / 4;
    g += `<line x1="${L}" x2="${W - R}" y1="${Y(y)}" y2="${Y(y)}" stroke="#34492b" stroke-width=".7"/><text x="${L - 6}" y="${Y(y) + 4}" fill="#9daf90" text-anchor="end" font-size="10">${y < 10 ? y.toFixed(2) : y.toFixed(0)}</text>`;
  }
  for (let i = 0; i <= 4; i++) { const x = (xm * i) / 4; g += `<text x="${X(x)}" y="${H - B + 16}" fill="#9daf90" text-anchor="middle" font-size="10">${x.toFixed(x < 10 ? 1 : 0)}</text>`; }
  for (const m of marks) g += `<line x1="${L}" x2="${W - R}" y1="${Y(m.y)}" y2="${Y(m.y)}" stroke="${m.color || '#cda2c0'}" stroke-dasharray="4 5" stroke-width="1"/><text x="${W - R}" y="${Y(m.y) - 5}" fill="${m.color || '#cda2c0'}" text-anchor="end" font-size="9">${m.label}</text>`;
  const paths = series.map((s) => s.values.length ? `<path d="${s.values.map((v, i) => `${i ? 'L' : 'M'}${X(Math.min(v[0], xm)).toFixed(1)},${Y(Math.min(v[1], ym)).toFixed(1)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round"/>` : '').join('');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = `<g font-family="ui-monospace,monospace">${g}${paths}<text x="${(L + W - R) / 2}" y="${H - 4}" fill="#9daf90" text-anchor="middle" font-size="10">${xLabel}</text><text x="${L}" y="10" fill="#9daf90" font-size="9">${yLabel}</text></g>`;
}
