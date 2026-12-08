import { describe, expect, it } from "vitest";
import { STAB_DEFAULTS, rollAt, stabAngle, stabOptionsFrom } from "../../src/videoStab";

const t = [0, 1, 2, 3], roll = [10, 10, 100, 460]; // liftoff at 1 s, then it spins up

describe("video roll stabilizer", () => {
  it("reads the roll angle between samples", () => {
    expect(rollAt(t, roll, 1.5)).toBeCloseTo(55, 6);
    expect(rollAt(t, roll, -5)).toBe(10);
    expect(rollAt(t, roll, 9)).toBe(460);
  });

  it("turns the picture against the roll, from zero at liftoff", () => {
    const o = { flip: false, turn: 0 };
    expect(stabAngle(t, roll, 1, 0.2, o)).toBe(0); // on the pad: as recorded
    expect(stabAngle(t, roll, 1, 1, o)).toBe(0);
    expect(stabAngle(t, roll, 1, 2, o)).toBeCloseTo(270, 6); // rolled +90, picture turned -90
    expect(stabAngle(t, roll, 1, 3, o)).toBeCloseTo(270, 6); // a further full turn changes nothing
    expect(stabAngle(t, roll, 1, 2, { flip: true, turn: 0 })).toBeCloseTo(90, 6);
    expect(stabAngle(t, roll, 1, 2, { flip: false, turn: 100 })).toBeCloseTo(10, 6);
  });

  it("reads saved options and ignores junk", () => {
    expect(stabOptionsFrom(undefined)).toEqual(STAB_DEFAULTS);
    expect(stabOptionsFrom({ on: true, zoom: 99, turn: -90, flip: 1 })).toEqual({ on: true, flip: false, zoom: 1.25, turn: 270, round: true });
  });
});

import { Euler, Quaternion } from "three";
import { headingRoll, sameSense } from "../../src/videoStab";
import { sample } from "./helpers";

describe("camera roll from the full attitude", () => {
  /** attitude: roll about the rocket's own axis, then the axis tipped over by `tilt` */
  const att = (rollDeg: number, tiltDeg: number) => new Quaternion().setFromEuler(new Euler((tiltDeg * Math.PI) / 180, 0, 0)).multiply(new Quaternion().setFromEuler(new Euler(0, (rollDeg * Math.PI) / 180, 0)));
  const series = (f: (i: number) => Quaternion, n: number) => {
    const t = new Float64Array(n), q = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { t[i] = i * 0.01; const a = f(i); q.set([a.x, a.y, a.z, a.w], i * 4); }
    return headingRoll(t, q, 1);
  };

  it("follows a steady roll of an upright rocket, turn after turn", () => {
    const h = series((i) => att(i * 3, 0), 400); // 300 deg/s for 4 s
    expect(Math.abs(h.deg[399] - h.deg[0])).toBeCloseTo(1197, 0);
  });

  it("keeps going smoothly when the rocket tips over past horizontal while rolling", () => {
    const h = series((i) => att(i * 2, Math.min(160, i * 0.5)), 600);
    let worst = 0;
    for (let i = 1; i < h.deg.length; i++) worst = Math.max(worst, Math.abs(h.deg[i] - h.deg[i - 1]));
    expect(worst).toBeLessThan(6); // no jump at the horizon
    // hanging nose down and still rolling at 200 deg/s: the last second shows it
    expect(Math.abs(h.deg[599] - h.deg[499])).toBeGreaterThan(150);
    expect(Math.abs(h.deg[599] - h.deg[499])).toBeLessThan(250);
  });

  it("agrees with the altimeter's own roll angle on the way up", async () => {
    const { f, a } = await sample("SN0614");
    const h = headingRoll(f.hr!.t, a.frame!.worldQuat);
    const s = sameSense(f.lr!.t, f.lr!.rollAngle, h.t, h.deg, 0.5, 12);
    const d = (t: ArrayLike<number>, y: ArrayLike<number>) => rollAt(t, y, 12) - rollAt(t, y, 0.5);
    expect(Math.abs(s * d(h.t, h.deg) - d(f.lr!.t, f.lr!.rollAngle))).toBeLessThan(25); // over ~2,500 degrees of roll
  });
});
