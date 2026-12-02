/**
 * Preview switches for the speed compromises the graphics card can remove (hub #535). Each one
 * changes the look, so each waits on Brandon's OK and is off unless the address asks for it:
 *
 *   ?full=exact    Let it collapse and Collide: physics on the card, every star pulling on every
 *                  other (no tree, so no coarse force accuracy) and every step taken in real time
 *                  (no dropped time).
 *   ?full=counts   The number of stars by measured speed: start from the largest set and step down
 *                  only when frames come too slowly (implies exact). The "fewer stars" note shows
 *                  only when a device actually runs fewer.
 *   ?full=stars    Real galaxies: 1,500 test stars on phones too (900 before).
 *   ?full=tracers  Halo lab: tracer paths recorded every step instead of every fifth, over the same
 *                  42 simulation units.
 *   ?full=dpr      Card surfaces at the device's own pixel density instead of at most 2.
 *   ?full=all      All of the above. Several can be combined: ?full=exact,dpr
 *
 * Only for this page and this visit's address; nothing is remembered.
 */
const ROWS = ['exact', 'counts', 'stars', 'tracers', 'dpr'];

export function parseFull(search) {
  const m = /[?&]full=([a-z,]+)/.exec(search || '');
  const rows = new Set(m ? m[1].split(',').filter((r) => r === 'all' || ROWS.includes(r)) : []);
  if (rows.has('all')) { rows.delete('all'); ROWS.forEach((r) => rows.add(r)); }
  if (rows.has('counts')) rows.add('exact');
  return rows;
}

export const full = parseFull(typeof location !== 'undefined' ? location.search : '');
