// Overlay maths: put several altitude / velocity traces on one time base, adjust each one
// (time shift, clock rate, altitude offset and scale) and measure how far apart they are.
// No DOM in here; overlayView.ts draws it.

export interface OvSource {
  id: string;
  name: string;
  color: string;
  /** seconds after liftoff, on the source's own clock, increasing */
  t: ArrayLike<number>;
  alt?: ArrayLike<number>; // ft AGL
  vel?: ArrayLike<number>; // ft/s, up positive
  /** shown when the view first opens */
  on?: boolean;
}

export interface OvAdjust {
  on: boolean;
  /** seconds added to the trace's time (positive = later) */
  shift: number;
  /** clock rate: the trace's time is multiplied by this, about liftoff */
  stretch: number;
  /** ft added to altitude */
  offset: number;
  /** altitude (and velocity) multiplied by this */
  scale: number;
}

export type OvQty = "alt" | "vel";

export const identity = (on = true): OvAdjust => ({ on, shift: 0, stretch: 1, offset: 0, scale: 1 });
export const isIdentity = (a: OvAdjust) => a.shift === 0 && a.stretch === 1 && a.offset === 0 && a.scale === 1;

/** an evenly spaced time base covering t0..t1 */
export function makeGrid(t0: number, t1: number, dt = 0.01): Float64Array {
  const n = Math.max(2, Math.round((t1 - t0) / dt) + 1);
  const g = new Float64Array(n);
  for (let i = 0; i < n; i++) g[i] = t0 + i * dt;
  return g;
}

/** longest hole in a log that is still joined with a straight line, s */
const MAX_GAP = 3;

/** the adjusted trace sampled on the grid; NaN where the trace has no data */
export function resample(src: OvSource, adj: OvAdjust, qty: OvQty, grid: Float64Array, out: Float32Array = new Float32Array(grid.length)): Float32Array {
  const y = qty === "alt" ? src.alt : src.vel;
  const t = src.t, n = t.length;
  if (!y || n < 2 || !(adj.stretch > 0)) { out.fill(NaN); return out; }
  // stretching time by k slows every rate by k
  const k = qty === "alt" ? adj.scale : adj.scale / adj.stretch;
  const c = qty === "alt" ? adj.offset : 0;
  let j = 0;
  for (let i = 0; i < grid.length; i++) {
    const x = (grid[i] - adj.shift) / adj.stretch;
    if (x < t[0] || x > t[n - 1]) { out[i] = NaN; continue; }
    while (j < n - 2 && t[j + 1] < x) j++;
    const t0 = t[j], t1 = t[j + 1];
    if (t1 - t0 > MAX_GAP) { out[i] = NaN; continue; }
    const u = t1 > t0 ? (x - t0) / (t1 - t0) : 0;
    out[i] = (y[j] + (y[j + 1] - y[j]) * u) * k + c;
  }
  return out;
}

export interface OvScore { n: number; mean: number; rms: number; maxAbs: number }

/** how far y sits from ref between t0 and t1 (y minus ref) */
export function score(ref: ArrayLike<number>, y: ArrayLike<number>, grid: Float64Array, t0 = -Infinity, t1 = Infinity): OvScore | null {
  let n = 0, s = 0, ss = 0, mx = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] < t0 || grid[i] > t1) continue;
    const d = y[i] - ref[i];
    if (!Number.isFinite(d)) continue;
    n++; s += d; ss += d * d;
    if (Math.abs(d) > mx) mx = Math.abs(d);
  }
  return n ? { n, mean: s / n, rms: Math.sqrt(ss / n), maxAbs: mx } : null;
}

/**
 * Shape mismatch between ref and y, ignoring any constant offset and scale between them
 * (the part of ref a straight-line fit on y cannot explain, per sample). Used to line traces
 * up in time: two barometers that disagree by 5% in height still peak at the same moment.
 */
function shapeCost(ref: ArrayLike<number>, y: ArrayLike<number>, grid: Float64Array, t0: number, t1: number, minN: number): number {
  let n = 0, sr = 0, sy = 0, srr = 0, syy = 0, sry = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] < t0 || grid[i] > t1) continue;
    const r = ref[i], v = y[i];
    if (!Number.isFinite(r) || !Number.isFinite(v)) continue;
    n++; sr += r; sy += v; srr += r * r; syy += v * v; sry += r * v;
  }
  if (n < minN) return Infinity;
  const vr = srr - (sr * sr) / n, vy = syy - (sy * sy) / n, cov = sry - (sr * sy) / n;
  if (!(vy > 0)) return Infinity;
  return (vr - (cov * cov) / vy) / n;
}

function countBoth(ref: ArrayLike<number>, y: ArrayLike<number>, grid: Float64Array, t0: number, t1: number): number {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] >= t0 && grid[i] <= t1 && Number.isFinite(ref[i]) && Number.isFinite(y[i])) n++;
  return n;
}

/** search one setting for the lowest shape mismatch: a coarse sweep, then two finer ones */
function search(cost: (v: number) => number, centre: number, span: number, steps: [number, number, number]): number {
  let best = centre, bestC = cost(centre);
  let half = span;
  for (const step of steps) {
    const c0 = best;
    for (let v = c0 - half; v <= c0 + half + step / 2; v += step) {
      const c = cost(v);
      if (c < bestC) { bestC = c; best = v; }
    }
    half = step;
  }
  return best;
}

export interface OvWindow { t0: number; t1: number }

/** time shift that best lines src up with the reference inside the window */
export function bestShift(ref: ArrayLike<number>, src: OvSource, adj: OvAdjust, qty: OvQty, grid: Float64Array, w: OvWindow, span = 4): number {
  const tmp = new Float32Array(grid.length);
  // a shift that slides the trace out of the window must not win by leaving nothing to compare
  const minN = Math.max(20, 0.6 * countBoth(ref, resample(src, adj, qty, grid, tmp), grid, w.t0, w.t1));
  const cost = (shift: number) => shapeCost(ref, resample(src, { ...adj, shift }, qty, grid, tmp), grid, w.t0, w.t1, minN);
  const s = search(cost, adj.shift, span, [0.05, 0.005, 0.001]);
  return Math.round(s * 1000) / 1000;
}

/**
 * Clock rate and time shift together. The two trade off (a faster clock looks like a later
 * start), so every candidate rate gets its own best shift. Runs on every 4th grid point to
 * stay quick on a phone.
 */
export function bestRate(ref: ArrayLike<number>, src: OvSource, adj: OvAdjust, qty: OvQty, grid: Float64Array, w: OvWindow): { shift: number; stretch: number } {
  const n = Math.ceil(grid.length / 4);
  const g = new Float64Array(n), r = new Float32Array(n), tmp = new Float32Array(n);
  for (let i = 0; i < n; i++) { g[i] = grid[i * 4]; r[i] = ref[i * 4]; }
  const minN = Math.max(10, 0.6 * countBoth(r, resample(src, adj, qty, g, tmp), g, w.t0, w.t1));
  let shift = adj.shift;
  const cost = (stretch: number) => {
    const cT = (sh: number) => shapeCost(r, resample(src, { ...adj, stretch, shift: sh }, qty, g, tmp), g, w.t0, w.t1, minN);
    shiftFor.set(stretch, search(cT, shift, 1.5, [0.05, 0.005, 0.001]));
    return cT(shiftFor.get(stretch)!);
  };
  const shiftFor = new Map<number, number>();
  const stretch = search(cost, adj.stretch, 0.02, [0.001, 0.0001, 0.00002]);
  if (!shiftFor.has(stretch)) cost(stretch);
  shift = shiftFor.get(stretch)!;
  return { shift: Math.round(shift * 1000) / 1000, stretch: Math.round(stretch * 100000) / 100000 };
}

/** altitude scale that brings src closest to the reference, keeping its current offset */
export function bestScale(ref: ArrayLike<number>, src: OvSource, adj: OvAdjust, qty: OvQty, grid: Float64Array, w: OvWindow): number {
  const base = resample(src, { ...adj, scale: 1, offset: 0 }, qty, grid);
  const c = qty === "alt" ? adj.offset : 0;
  let num = 0, den = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] < w.t0 || grid[i] > w.t1) continue;
    const r = ref[i] - c, v = base[i];
    if (!Number.isFinite(r) || !Number.isFinite(v)) continue;
    num += r * v; den += v * v;
  }
  return den > 0 ? Math.round((num / den) * 10000) / 10000 : adj.scale;
}

/** y minus ref, sample by sample */
export function difference(ref: ArrayLike<number>, y: ArrayLike<number>, out: Float32Array = new Float32Array(ref.length)): Float32Array {
  for (let i = 0; i < out.length; i++) out[i] = y[i] - ref[i];
  return out;
}
