// A copy of brandon-studio's public/gpu/card.js (hub #528), so the standalone sandbox uses the same
// switches and weak-card pacing as the site, which loads its own /gpu/card.js instead.
// The graphics card, shared by every surface of the site that draws on it (#528). A classic script
// (the site has no bundler) that defines `studioCard`; load it before the scripts that use it.
//
//   context(canvas, {name, smooth, force, options, lost, restored})
//       WebGL 2 for a surface, or null when the card is switched off for it or unavailable. Unless
//       forced, the browser is asked to fail rather than draw WebGL in software
//       (failIfMajorPerformanceCaveat): a surface's 2D drawing is faster there.
//   pacer({steps, slow, frames, onStep})
//       Weak-card steps judged by the gaps between a surface's own frames (below).
//   density(width, height)
//       The device's real pixels per CSS pixel for a card surface of that CSS size, limited only by
//       the largest drawing buffer this card allows. 2D drawings keep their own, lower caps.
//   timer(gl)
//       Time on the card from EXT_disjoint_timer_query_webgl2, where the browser has it, for ?perf
//       and tests. Never used to choose a step.
//   report()
//       One line per surface for the ?perf meter: on or off, step, typical gap, card time.
//
// Switches, kept for the visit (sessionStorage):
//   ?gpu=off   every card surface off: each draws its 2D version or is not offered
//   ?gpu=on    the card everywhere, even where the browser would draw WebGL in software (tests)
//   ?gpu=auto  back to the usual choice
//   ?<surface>=2d|gpu   one surface, e.g. ?globe=2d (kept as it was before this module)
const studioCard = (() => {
  // A switch from the address, remembered for the visit.
  const remembered = (param, key, values) => {
    try {
      const q = new RegExp('[?&]' + param + '=(' + values + ')\\b').exec(location.search);
      if (q) sessionStorage.setItem(key, q[1]);
      return sessionStorage.getItem(key);
    } catch (e) { return null; }
  };
  const site = (() => { const v = remembered('gpu', 'studio-gpu', 'off|on|auto'); return v === 'auto' ? null : v; })();
  // The globe's switch was ?globe= with its own key before this module; both are kept.
  const keys = {globe: 'globe-renderer'};
  const asks = {};
  const asked = name => name in asks ? asks[name] : (asks[name] = remembered(name, keys[name] || 'card-' + name, 'gpu|2d'));
  const wanted = name => site !== 'off' && asked(name) !== '2d';
  const forced = name => site === 'on' || asked(name) === 'gpu';
  const perf = (() => { try { return /[?&]perf\b/.test(location.search); } catch (e) { return false; } })();

  // The largest drawing buffer side the card allows, once a context has said (WebGL 2 promises at
  // least 2048; 4096 is assumed until one has been made).
  let largest = 4096, measured = false;
  const surfaces = new Map();

  function context(canvas, {name = 'card', smooth = true, force = forced(name), options = {}, lost = null, restored = null} = {}) {
    if (!wanted(name)) return null;
    const gl = canvas.getContext('webgl2', {alpha: true, premultipliedAlpha: true, antialias: smooth, depth: false, stencil: false,
      preserveDrawingBuffer: false, ...options, failIfMajorPerformanceCaveat: !force});
    if (!gl) return null;
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); if (lost) lost(); });
    canvas.addEventListener('webglcontextrestored', () => { if (restored) restored(); });
    if (!measured) {
      const view = gl.getParameter(gl.MAX_VIEWPORT_DIMS), buffer = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
      const side = Math.min(view?.[0] ?? largest, view?.[1] ?? largest, buffer || largest);
      if (side > 0) { largest = side; measured = true; }
    }
    return gl;
  }

  // Pixels per CSS pixel for a card surface: the device's own, unless the surface would then be
  // larger than the card can draw.
  function density(width = 1, height = 1) {
    const dpr = (typeof devicePixelRatio === 'number' && devicePixelRatio > 0) ? devicePixelRatio : 1;
    return Math.max(1 / 8, Math.min(dpr, largest / Math.max(1, width), largest / Math.max(1, height)));
  }

  // Weak-card steps. A surface lists its steps in order (the globe: smoothing off, half resolution,
  // a third of the satellites) and is told the new level through onStep at the start of a frame,
  // when it calls take(). It calls frame() once a frame, after drawing.
  //
  // The steps go by the gaps between the surface's frames, measured while it is on screen. Timing
  // the card by reading a pixel back did not work: the read waits for everything else the browser
  // has queued for the card, and on Brandon's PC (Iris Xe) it took 13 to 17 ms for marks the card
  // draws in about 1 ms, so the globe fell to its weakest step for nothing (#521). A surface is drawn
  // only while something moves, so the gaps are gathered across those stretches; gaps over `ignore`
  // ms (a hidden or throttled page, a pause), the frames just after a surface rebuilt its buffers,
  // and frames while the page is hidden are left out. If the typical gap of `frames` frames is over
  // `slow` ms the surface steps down; a step that does not shorten the gap by a tenth is taken back
  // and the check stops, since then the card was not what held the frames up.
  function pacer({steps = [], slow = 24, frames = 30, ignore = 400, onStep = null} = {}) {
    const most = steps.length;
    const pace = {last: 0, gaps: [], skip: 12, from: -1, before: 0, typical: 0, done: false};
    let level = 0, pending = null;
    function frame(rebuilt) {
      const now = performance.now(), gap = now - pace.last; pace.last = now;
      if (pace.done || pending != null) return;
      if (rebuilt || gap > ignore || document.visibilityState !== 'visible') { pace.skip = Math.max(pace.skip, 3); return; }
      if (pace.skip > 0) { pace.skip--; return; }
      pace.gaps.push(gap);
      if (pace.gaps.length < frames) return;
      const sorted = pace.gaps.sort((a, b) => a - b), typical = sorted[sorted.length >> 1];
      pace.gaps = []; pace.typical = typical;
      if (pace.from >= 0) {
        if (typical > pace.before * .9) { pending = pace.from; pace.done = true; return; }
        pace.from = -1;
      }
      if (typical > slow && level < most) { pace.from = level; pace.before = typical; pending = level + 1; pace.skip = 8; }
      else pace.done = true;
    }
    const clampLevel = v => Math.max(0, Math.min(most, v | 0));
    return {
      frame,
      // At the start of a frame: a step decided after the last frame takes effect now.
      take() { if (pending == null) return false; level = clampLevel(pending); pending = null; if (onStep) onStep(level); return true; },
      // Fixes the level by hand (tests, or a person trying a weaker card's steps); stops the check.
      pin(v) { pace.done = true; pending = null; level = clampLevel(v); if (onStep) onStep(level); },
      get level() { return level; },
      get step() { return level ? steps[level - 1] : null; },
      get info() { return {typical: +pace.typical.toFixed(1), done: pace.done, trying: pace.from >= 0}; },
      pace,
    };
  }

  function timer(gl) {
    const ext = gl && gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!ext) return null;
    const waiting = []; let open = null, ms = null;
    function poll() {
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      while (waiting.length) {
        const q = waiting[0];
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        waiting.shift();
        if (!disjoint) ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(q);
      }
      if (disjoint) { for (const q of waiting) gl.deleteQuery(q); waiting.length = 0; }
    }
    return {
      begin() { if (open || waiting.length > 4) return; open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open); },
      end() { if (!open) return; gl.endQuery(ext.TIME_ELAPSED_EXT); waiting.push(open); open = null; poll(); },
      get ms() { return ms; },
    };
  }

  // A surface tells the meter how it is doing: () => ({on, level, step, typical, ms, density}).
  function surface(name, state) { surfaces.set(name, state); }
  function report() {
    const lines = [];
    if (site) lines.push('card switch ?gpu=' + site);
    for (const [name, state] of surfaces) {
      let s; try { s = state(); } catch (e) { s = {on: false}; }
      if (!s.on) { lines.push(name + ' card off' + (s.why ? ' (' + s.why + ')' : '')); continue; }
      lines.push(name + ' card on  level ' + s.level + (s.step ? ' (' + s.step + ')' : '') + '  typical gap ' + (s.typical ? s.typical.toFixed(1) + ' ms' : '–') +
        '  card ' + (s.ms == null ? '–' : s.ms.toFixed(2) + ' ms') + (s.density ? '  density ' + (+s.density.toFixed(2)) : ''));
    }
    return lines;
  }

  return {context, pacer, density, timer, surface, report, wanted, forced, asked, get perf() { return perf; }, get switch() { return site; },
    get largest() { return largest; }};
})();
