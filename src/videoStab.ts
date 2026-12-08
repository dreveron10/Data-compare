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
  /** cut the picture to a circle, so the turning frame edges never show */
  round: boolean;
}
export const STAB_DEFAULTS: StabOptions = { on: false, flip: false, zoom: 1.25, turn: 0, round: true };
export const STAB_ZOOMS = [1, 1.25, 1.5, 2];

export function stabOptionsFrom(saved: unknown): StabOptions {
  const s = (saved && typeof saved === "object" ? saved : {}) as Partial<StabOptions>;
  const o = { ...STAB_DEFAULTS };
  if (typeof s.on === "boolean") o.on = s.on;
  if (typeof s.flip === "boolean") o.flip = s.flip;
  if (typeof s.round === "boolean") o.round = s.round;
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

/**
 * Roll as a camera looking along the rocket sees it, from the full attitude: the angle of a fixed
 * compass direction in the picture. Unlike the altimeter's own roll angle it stays meaningful when
 * the rocket tips past horizontal and hangs under a parachute.
 *
 * quat holds x,y,z,w per sample, model to world, with model +Y the rocket axis and world +Y up.
 * Returns cumulative degrees on every `step`-th sample. When the axis crosses the horizon the
 * reference is carried over so the angle never jumps.
 */
export function headingRoll(t: ArrayLike<number>, quat: ArrayLike<number>, step = 5): { t: Float64Array; deg: Float32Array } {
  const n = Math.min(t.length, Math.floor(quat.length / 4));
  const m = Math.ceil(n / step);
  const ot = new Float64Array(m), od = new Float32Array(m);
  let hemi = 0, offset = 0, prev = 0, have = false;
  // world vector (vx,vy,vz) in body coordinates: rotate by the conjugate
  const inv = (x: number, y: number, z: number, w: number, vx: number, vy: number, vz: number): [number, number, number] => {
    const tx = 2 * (-y * vz + z * vy), ty = 2 * (-z * vx + x * vz), tz = 2 * (-x * vy + y * vx);
    return [vx + w * tx + (-y * tz + z * ty), vy + w * ty + (-z * tx + x * tz), vz + w * tz + (-x * ty + y * tx)];
  };
  const angle = (x: number, y: number, z: number, w: number, h: number) => {
    const a = inv(x, y, z, w, 1, 0, 0), b = inv(x, y, z, w, 0, 0, 1);
    // picture-plane axes: model z and model x (z cross x = the rocket axis)
    const ax = a[2], ay = a[0], bx = b[2], by = b[0];
    const sx = ax + (h > 0 ? -by : by), sy = ay + (h > 0 ? bx : -bx);
    return (Math.atan2(sy, sx) * 180) / Math.PI;
  };
  for (let k = 0; k < m; k++) {
    const i = k * step, x = quat[i * 4], y = quat[i * 4 + 1], z = quat[i * 4 + 2], w = quat[i * 4 + 3];
    ot[k] = t[i];
    if (!Number.isFinite(x + y + z + w)) { od[k] = prev; continue; }
    const up = 1 - 2 * (x * x + z * z); // how much the rocket axis points up
    if (hemi === 0) hemi = up >= 0 ? 1 : -1;
    // switch sides only once clearly past the horizon, and carry the angle across
    const want = up > 0.17 ? 1 : up < -0.17 ? -1 : hemi;
    if (want !== hemi) { offset += angle(x, y, z, w, hemi) - angle(x, y, z, w, want); hemi = want; }
    const raw = angle(x, y, z, w, hemi) + offset;
    if (!have) { prev = raw; have = true; }
    else prev += ((((raw - prev) % 360) + 540) % 360) - 180;
    od[k] = prev;
  }
  return { t: ot, deg: od };
}

/** +1 or -1: which sign of series b follows series a between t0 and t1 (compared by their change) */
export function sameSense(ta: ArrayLike<number>, a: ArrayLike<number>, tb: ArrayLike<number>, b: ArrayLike<number>, t0: number, t1: number): 1 | -1 {
  let dot = 0;
  for (let x = t0; x + 0.25 <= t1; x += 0.25) dot += (rollAt(ta, a, x + 0.25) - rollAt(ta, a, x)) * (rollAt(tb, b, x + 0.25) - rollAt(tb, b, x));
  return dot < 0 ? -1 : 1;
}
