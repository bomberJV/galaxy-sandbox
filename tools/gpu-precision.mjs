#!/usr/bin/env node
// Precision check for the N-body on the graphics card (hub #535): float32 direct summation on the
// card against the float64 engine (nbody.js), from the same initial conditions.
//
//   node tools/gpu-precision.mjs [--runs bar-none,bar-heavy,collide-live,collide-none]
//                                [--engines bh,direct,card] [--quality medium] [--steps N] [--every 50]
//                                [--out precision.json]
//
// Engines:
//   bh      float64 Barnes–Hut with the settings the site's worker uses (theta 1.0, quadrupoles)
//   direct  float64 direct summation (nbody.js with theta 0: every node is opened)
//   direct32  float64 direct summation from the starting galaxy rounded to float32, as the card
//          gets it: how far two exact engines drift apart from rounding at the start alone
//   card    float32 direct summation on the card (nbody-gpu.js), in headless Chrome
// --dtscale 0.5 halves the step (all engines), to tell integration error from float32 rounding.
// The card engine needs Playwright and Chrome. WebGL is drawn in software there (SwiftShader):
// float32 like a real card, so right for precision, meaningless for speed.
//
// For each run it records, every `every` steps: energy drift (E − E0)/|W0| as the site shows it,
// angular momentum drift |L − L0|/|L0| about the origin, the linear momentum, the bar strength
// (bar runs) and the distance between the galaxy centers (collisions).
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBarExperiment, makeCollision } from '../gravity/ics.js';
import { createNBody, barStrength, centreOf } from '../gravity/nbody.js';
import { SETTINGS } from '../gravity/nbody-worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

export const RUNS = {
  'bar-none': { kind: 'bar', options: { preset: 'none' }, turns: 5 },
  'bar-heavy': { kind: 'bar', options: { preset: 'heavy' }, turns: 5 },
  'collide-live': { kind: 'collision', options: { halos: 'live', inclinationB: 60 }, time: 80 },
  'collide-none': { kind: 'collision', options: { halos: 'none', inclinationB: 60 }, time: 80 },
};

export function initial(name, quality, dtscale = 1) {
  const run = RUNS[name];
  const ic = run.kind === 'bar' ? makeBarExperiment(run.options.preset, { quality }) : makeCollision({ ...run.options, quality });
  const s = SETTINGS[run.kind];
  const dt = (run.kind === 'bar' ? ic.info.tRot / s.stepsPerRot : s.dt) * dtscale;
  const steps = Math.round(run.kind === 'bar' ? run.turns * s.stepsPerRot / dtscale : run.time / dt);
  return { ic, dt, steps, softening: s.softening, theta: s.theta, galaxies: ic.info.galaxies };
}

// The same measurements for every engine, from float64 arrays.
export function measure(state, ic, galaxies, kind) {
  const { pos, vel, mass, group, energy } = state;
  const n = mass.length;
  const L = [0, 0, 0], P = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const m = mass[i], x = pos[3 * i], y = pos[3 * i + 1], z = pos[3 * i + 2], vx = vel[3 * i], vy = vel[3 * i + 1], vz = vel[3 * i + 2];
    L[0] += m * (y * vz - z * vy); L[1] += m * (z * vx - x * vz); L[2] += m * (x * vy - y * vx);
    P[0] += m * vx; P[1] += m * vy; P[2] += m * vz;
  }
  const sim = { n, pos, mass, group };
  const out = { E: energy.total, W: energy.potential, L, P };
  if (kind === 'bar') out.A2 = barStrength(sim, galaxies[0].groups);
  else {
    const c = galaxies.map((g) => centreOf(sim, g.groups, { shrink: 4 }));
    out.sep = Math.hypot(c[0][0] - c[1][0], c[0][1] - c[1][1], c[0][2] - c[1][2]);
  }
  return out;
}

function cpuRun(name, quality, engine, every, stepsOverride, dtscale) {
  const { ic, dt, steps: full, softening, theta, galaxies } = initial(name, quality, dtscale);
  const steps = stepsOverride || full;
  if (engine === 'direct32') for (const key of ['pos', 'vel', 'mass']) ic[key] = Float64Array.from(Float32Array.from(ic[key]));
  const sim = createNBody(ic, { theta: engine === 'bh' ? theta : 0, softening });
  const series = [];
  const t0 = Date.now();
  for (let k = 0; k <= steps; k++) {
    if (k % every === 0 || k === steps) series.push({ step: k, ...measure({ pos: sim.pos, vel: sim.vel, mass: sim.mass, group: sim.group, energy: sim.energy() }, ic, galaxies, RUNS[name].kind) });
    if (k < steps) sim.step(dt);
  }
  return { run: name, engine, n: sim.n, dt, steps, seconds: (Date.now() - t0) / 1000, series };
}

async function cardRuns(names, quality, every, stepsOverride, dtscale) {
  const { chromium } = await import('playwright');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/__precision.html') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><canvas></canvas>'); return; }
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    try { const data = await fs.readFile(file); res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream'); res.end(data); } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'],
  });
  const results = [];
  try {
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.error('page:', m.text()); });
    await page.goto(origin + '/__precision.html');
    for (const name of names) {
      const { ic, dt, steps: full, softening, galaxies } = initial(name, quality, dtscale);
      const steps = stepsOverride || full;
      // The initial conditions come from Node, so every engine starts from the same numbers.
      const raw = await page.evaluate(async ({ ic, dt, steps, softening, every }) => {
        const { createGpuNBody } = await import('/gravity/nbody-gpu.js');
        const gl = document.querySelector('canvas').getContext('webgl2');
        const sim = createGpuNBody(gl, { pos: ic.pos, vel: ic.vel, mass: ic.mass, group: ic.group, fixed: ic.fixed }, { softening });
        const reads = [];
        const t0 = performance.now();
        for (let k = 0; k <= steps; k += every) {
          const r = sim.read();
          reads.push({ step: k, pos: Array.from(r.pos), vel: Array.from(r.vel), phi: Array.from(r.force.filter((_, i) => i % 4 === 3)) });
          if (k < steps) sim.step(dt, Math.min(every, steps - k));
        }
        const seconds = (performance.now() - t0) / 1000;
        sim.dispose();
        return { reads, seconds };
      }, { ic: { pos: Array.from(ic.pos), vel: Array.from(ic.vel), mass: Array.from(ic.mass), group: Array.from(ic.group), fixed: ic.fixed }, dt, steps, softening, every });
      const n = ic.mass.length;
      const series = raw.reads.map((r) => {
        const pos = new Float64Array(3 * n), vel = new Float64Array(3 * n), mass = new Float64Array(n);
        let kinetic = 0, potential = 0;
        for (let i = 0; i < n; i++) {
          for (let d = 0; d < 3; d++) { pos[3 * i + d] = r.pos[4 * i + d]; vel[3 * i + d] = r.vel[4 * i + d]; }
          mass[i] = r.pos[4 * i + 3];
          kinetic += 0.5 * mass[i] * (vel[3 * i] ** 2 + vel[3 * i + 1] ** 2 + vel[3 * i + 2] ** 2);
          potential += 0.5 * mass[i] * r.phi[i];
          for (const f of ic.fixed) {
            const c = f.centre, rr = Math.hypot(pos[3 * i] - c[0], pos[3 * i + 1] - c[1], pos[3 * i + 2] - c[2]) + 1e-12;
            potential += mass[i] * (f.type === 'plummer' ? -f.mass / Math.sqrt(rr * rr + f.scale * f.scale) : -f.mass / (rr + f.scale));
          }
        }
        return { step: r.step, ...measure({ pos, vel, mass, group: ic.group, energy: { total: kinetic + potential, potential } }, ic, galaxies, RUNS[name].kind) };
      });
      results.push({ run: name, engine: 'card', n, dt, steps, seconds: raw.seconds, series });
      console.error(`card ${name}: ${raw.seconds.toFixed(0)} s in software`);
    }
  } finally {
    await browser.close(); server.close();
  }
  return results;
}

export function summarize(result) {
  const s = result.series, first = s[0], W0 = Math.abs(first.W) || 1, L0 = Math.hypot(...first.L) || 1;
  let worstE = 0, worstL = 0, worstP = 0;
  for (const q of s) {
    worstE = Math.max(worstE, Math.abs(q.E - first.E) / W0);
    worstL = Math.max(worstL, Math.hypot(q.L[0] - first.L[0], q.L[1] - first.L[1], q.L[2] - first.L[2]) / L0);
    worstP = Math.max(worstP, Math.hypot(q.P[0] - first.P[0], q.P[1] - first.P[1], q.P[2] - first.P[2]));
  }
  const last = s.at(-1);
  return {
    run: result.run, engine: result.engine, n: result.n, steps: result.steps,
    energyEnd: (last.E - first.E) / W0, energyWorst: worstE, angularWorst: worstL, momentumWorst: worstP,
    A2end: last.A2, A2peak: s.some((q) => q.A2 != null) ? Math.max(...s.map((q) => q.A2 ?? 0)) : undefined,
    sepEnd: last.sep, sepMin: s.some((q) => q.sep != null) ? Math.min(...s.map((q) => q.sep ?? Infinity)) : undefined,
  };
}

async function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  const runs = (args.runs || Object.keys(RUNS).join(',')).split(',');
  const engines = (args.engines || 'bh,direct,card').split(',');
  const quality = args.quality || 'medium', every = Number(args.every || 50), steps = args.steps ? Number(args.steps) : 0;
  const dtscale = Number(args.dtscale || 1);
  const results = [];
  for (const engine of engines.filter((e) => e !== 'card')) {
    for (const name of runs) {
      const r = cpuRun(name, quality, engine, every, steps, dtscale);
      console.error(`${engine} ${name}: ${r.seconds.toFixed(0)} s`);
      results.push(r);
    }
  }
  if (engines.includes('card')) results.push(...await cardRuns(runs, quality, every, steps, dtscale));
  const summary = results.map(summarize);
  console.table(summary.map((q) => ({
    run: q.run, engine: q.engine, n: q.n, steps: q.steps,
    'energy drift (end)': (100 * q.energyEnd).toFixed(3) + '%', 'energy drift (worst)': (100 * q.energyWorst).toFixed(3) + '%',
    'L drift (worst)': (100 * q.angularWorst).toFixed(4) + '%', 'P drift (worst)': q.momentumWorst.toExponential(1),
    'bar A2 (peak, end)': q.A2peak != null ? `${q.A2peak.toFixed(3)}, ${q.A2end.toFixed(3)}` : '',
    'separation (min, end)': q.sepMin != null ? `${q.sepMin.toFixed(2)}, ${q.sepEnd.toFixed(2)}` : '',
  })));
  if (args.out) await fs.writeFile(args.out, JSON.stringify({ quality, every, dtscale, results, summary }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
