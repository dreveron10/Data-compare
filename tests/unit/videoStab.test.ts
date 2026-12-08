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
    expect(stabOptionsFrom({ on: true, zoom: 99, turn: -90, flip: 1 })).toEqual({ on: true, flip: false, zoom: 1.25, turn: 270 });
  });
});
