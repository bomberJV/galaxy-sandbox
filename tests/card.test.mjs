// The graphics-card path for the self-gravitating modes (hub #535): what can be checked without a card.
// The card itself is checked with tools/gpu-precision.mjs (float32 on the card against float64).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFull } from '../gravity/full.js';
import { layout } from '../gravity/nbody-gpu.js';
import { createHandler } from '../gravity/nbody-worker.js';
import { makeBarExperiment, makeCollision } from '../gravity/ics.js';

test('preview switches: off by default, one by one, all, and counts brings exact', () => {
  assert.deepEqual([...parseFull('')], []);
  assert.deepEqual([...parseFull('?full=dpr')], ['dpr']);
  assert.deepEqual([...parseFull('?x=1&full=stars,tracers')].sort(), ['stars', 'tracers']);
  assert.deepEqual([...parseFull('?full=counts')].sort(), ['counts', 'exact']);
  assert.deepEqual([...parseFull('?full=all')].sort(), ['counts', 'dpr', 'exact', 'stars', 'tracers']);
  assert.deepEqual([...parseFull('?full=nonsense')], []);
});

test('card layout holds every particle in rows of at most 64 texels', () => {
  for (const n of [1, 63, 64, 65, 2100, 4000, 6000, 12000]) {
    const { width, height } = layout(n);
    assert.ok(width <= 64 && width * height >= n && width * (height - 1) < n, `n = ${n}`);
  }
});

test('the worker hands the card the same starting galaxy and step as its own engine', () => {
  for (const [kind, options] of [['bar', { preset: 'heavy', quality: 'low' }], ['collision', { halos: 'live', quality: 'low' }]]) {
    const sent = [];
    const handle = createHandler((m) => sent.push(m));
    handle({ type: 'ics', kind, options });
    handle({ type: 'init', kind, options });
    const [ics, ready] = sent;
    assert.equal(ics.type, 'ics');
    assert.equal(ready.type, 'ready');
    assert.equal(ics.n, ready.n);
    assert.equal(ics.info.dt, ready.info.dt);
    assert.equal(ics.info.softening, ready.info.softening);
    const ref = kind === 'bar' ? makeBarExperiment(options.preset, options) : makeCollision(options);
    assert.deepEqual(Array.from(ics.ic.pos), Array.from(ref.pos));
    assert.deepEqual(Array.from(ics.ic.vel), Array.from(ref.vel));
    assert.deepEqual(Array.from(ics.ic.group), Array.from(ready.group));
    assert.deepEqual(ics.ic.fixed, ref.fixed);
  }
});
