import { describe, expect, it } from "vitest";
import { sample } from "./helpers";
import { indexAt } from "../../src/analysis";

// The low-rate stand-ins fill the video overlay where a high-rate log froze (Dec 6 2026 subscale, 0-3.5 s).
// On a flight with a working high-rate log they should track the real gyro and accelerometer.
describe("low-rate acceleration and roll rate", async () => {
  const { f, a } = await sample("SN0614");
  const hr = f.hr!, lr = f.lr!;
  const burnout = a.events.find((e) => e.key === "burnout")!.t, apo = a.events.find((e) => e.key === "apogee")!.t;
  const diffs = (lrS: Float32Array, hrS: Float32Array, t0: number, t1: number) => {
    const d: number[] = [];
    for (let j = indexAt(lr.t, t0); j < lr.n && lr.t[j] <= t1; j++) {
      // average the noisy high-rate series over the same 0.2 s window
      let s = 0, n = 0;
      for (let k = indexAt(hr.t, lr.t[j] - 0.1); k < hr.n && hr.t[k] <= lr.t[j] + 0.1; k++) { s += hrS[k]; n++; }
      d.push(Math.abs(lrS[j] - s / n));
    }
    d.sort((x, y) => x - y);
    return d[d.length >> 1];
  };
  it("are filled everywhere the log is", () => {
    expect(a.lrAccel.length).toBe(lr.n);
    expect(a.lrRollRate.length).toBe(lr.n);
  });
  it("roll rate tracks the gyro on the climb", () => {
    expect(diffs(a.lrRollRate, a.rollRate!, 0.5, apo - 1)).toBeLessThan(15);
  });
  it("acceleration tracks the accelerometer in coast", () => {
    expect(diffs(a.lrAccel, a.axialAccel!, burnout + 0.5, apo - 1)).toBeLessThan(0.3);
  });
});
