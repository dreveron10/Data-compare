// Roll stabilizer for a camera that looks along the rocket: the picture is turned against the
// logged roll angle, so the ground holds still and the airframe turns instead.

export interface StabOptions {
  on: boolean;
  /** the camera sees the roll the other way round (depends on how it and the altimeter are mounted) */
  flip: boolean;
  /** enlarge the picture to push the empty corners out of view */
  zoom: number;
  /** extra fixed turn of the view, degrees (for example to put north at the top) */
  turn: number;
}
export const STAB_DEFAULTS: StabOptions = { on: false, flip: false, zoom: 1.25, turn: 0 };
export const STAB_ZOOMS = [1, 1.25, 1.5, 2];

export function stabOptionsFrom(saved: unknown): StabOptions {
  const s = (saved && typeof saved === "object" ? saved : {}) as Partial<StabOptions>;
  const o = { ...STAB_DEFAULTS };
  if (typeof s.on === "boolean") o.on = s.on;
  if (typeof s.flip === "boolean") o.flip = s.flip;
  if (typeof s.zoom === "number" && s.zoom >= 1 && s.zoom <= 3) o.zoom = s.zoom;
  if (typeof s.turn === "number" && Number.isFinite(s.turn)) o.turn = ((s.turn % 360) + 360) % 360;
  return o;
}

/** cumulative roll angle at time x, degrees, linear between samples and held flat outside the log */
export function rollAt(t: ArrayLike<number>, roll: ArrayLike<number>, x: number): number {
  const n = Math.min(t.length, roll.length);
  if (!n) return 0;
  if (x <= t[0]) return roll[0];
  if (x >= t[n - 1]) return roll[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= x) lo = m; else hi = m; }
  const d = t[hi] - t[lo];
  return d > 0 ? roll[lo] + ((roll[hi] - roll[lo]) * (x - t[lo])) / d : roll[lo];
}

/**
 * How far to turn the picture at a flight time, degrees clockwise. Zero at liftoff (plus the fixed
 * turn), so the view starts as the camera recorded it and then holds that orientation.
 */
export function stabAngle(t: ArrayLike<number>, roll: ArrayLike<number>, liftoff: number, time: number, o: Pick<StabOptions, "flip" | "turn">): number {
  const rolled = rollAt(t, roll, Math.max(time, liftoff)) - rollAt(t, roll, liftoff);
  const a = (o.flip ? rolled : -rolled) + o.turn;
  return ((a % 360) + 360) % 360;
}
