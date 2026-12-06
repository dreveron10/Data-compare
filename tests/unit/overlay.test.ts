import { describe, expect, it } from "vitest";
import { bestRate, bestScale, bestShift, difference, identity, isIdentity, makeGrid, resample, score, type OvSource } from "../../src/overlay";

/** a flight shape: quick climb to 4000 ft at 18 s, drogue at 60 ft/s to 600 ft, main at 20 ft/s */
function h(t: number): number {
  if (t < 0) return 0;
  if (t < 18) return 4000 * (1 - ((18 - t) / 18) ** 2);
  const d = 4000 - 60 * (t - 18);
  if (d > 600) return d;
  return Math.max(0, 600 - 20 * (t - 18 - 3400 / 60));
}
function source(id: string, dt: number, f: (t: number) => number = h): OvSource {
  const t: number[] = [], alt: number[] = [], vel: number[] = [];
  for (let x = -3; x <= 115; x += dt) { t.push(x); alt.push(f(x)); vel.push((f(x + 0.05) - f(x - 0.05)) / 0.1); }
  return { id, name: id, color: "#fff", t: Float64Array.from(t), alt: Float32Array.from(alt), vel: Float32Array.from(vel) };
}
const grid = makeGrid(-2, 110);
const w = { t0: -1, t1: 105 };

describe("overlay maths", () => {
  const ref = resample(source("ref", 0.02), identity(), "alt", grid);

  it("a trace on another sample rate lands on the reference", () => {
    const y = resample(source("b", 0.1), identity(), "alt", grid);
    expect(score(ref, y, grid, w.t0, w.t1)!.rms).toBeLessThan(1);
  });

  it("shift, clock rate, offset and scale each do what they say", () => {
    const s = source("b", 0.02);
    const at = (y: Float32Array, t: number) => y[Math.round((t + 2) / 0.01)];
    expect(at(resample(s, { ...identity(), shift: 2 }, "alt", grid), 12)).toBeCloseTo(h(10), 0);
    expect(at(resample(s, { ...identity(), stretch: 1.1 }, "alt", grid), 11)).toBeCloseTo(h(10), 0);
    expect(at(resample(s, { ...identity(), offset: 50, scale: 1.05 }, "alt", grid), 10)).toBeCloseTo(h(10) * 1.05 + 50, 0);
    // velocity: scaled, not offset, and slowed by a stretched clock
    const v = resample(s, { ...identity(), offset: 50, scale: 1.2, stretch: 1.1 }, "vel", grid);
    const v0 = resample(s, identity(), "vel", grid);
    expect(at(v, 33)).toBeCloseTo((at(v0, 30) * 1.2) / 1.1, 0);
    expect(isIdentity(identity())).toBe(true);
    expect(isIdentity({ ...identity(), shift: 0.01 })).toBe(false);
  });

  it("gives no value outside a trace or across a long hole in it", () => {
    const s = source("b", 0.02);
    const cut: OvSource = { ...s, t: Float64Array.from(Array.from(s.t).filter((x) => x < 40 || x > 50)), alt: Float32Array.from(Array.from(s.alt!).filter((_, i) => s.t[i] < 40 || s.t[i] > 50)) };
    const y = resample(cut, identity(), "alt", grid);
    expect(Number.isNaN(y[Math.round((45 + 2) / 0.01)])).toBe(true);
    expect(Number.isFinite(y[Math.round((30 + 2) / 0.01)])).toBe(true);
    expect(Number.isNaN(resample(s, { ...identity(), shift: 20 }, "alt", grid)[0])).toBe(true);
  });

  it("finds a time shift even when the heights disagree by 5%", () => {
    const late = source("late", 0.05, (t) => 1.05 * h(t - 0.73) + 12);
    const shift = bestShift(ref, late, identity(), "alt", grid, w);
    expect(shift).toBeCloseTo(-0.73, 2);
    const scale = bestScale(ref, late, { ...identity(), shift, offset: -12 / 1.05 }, "alt", grid, w);
    expect(scale).toBeCloseTo(1 / 1.05, 2);
  });

  it("finds a clock that runs fast", () => {
    const fast = source("fast", 0.05, (t) => h(t * 1.004 - 0.2));
    const r = bestRate(ref, fast, identity(), "alt", grid, w);
    expect(r.stretch).toBeCloseTo(1.004, 3);
    expect(r.shift).toBeCloseTo(-0.2, 1);
    const y = resample(fast, { ...identity(), ...r }, "alt", grid);
    expect(score(ref, y, grid, w.t0, w.t1)!.rms).toBeLessThan(3);
  });

  it("scores the gap in the chosen window only", () => {
    const high = resample(source("b", 0.02, (t) => h(t) + (t > 50 ? 30 : 0)), identity(), "alt", grid);
    expect(score(ref, high, grid, 0, 40)!.rms).toBeLessThan(0.5);
    const late = score(ref, high, grid, 60, 100)!;
    expect(late.mean).toBeCloseTo(30, 0);
    expect(late.maxAbs).toBeCloseTo(30, 0);
    expect(score(ref, high, grid, 500, 600)).toBeNull();
    expect(difference(ref, high)[Math.round((70 + 2) / 0.01)]).toBeCloseTo(30, 0);
  });
});
