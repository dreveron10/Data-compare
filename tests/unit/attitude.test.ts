import { describe, expect, it } from "vitest";
import { Quaternion, Vector3 } from "three";
import { sample } from "./helpers";
import { analyze, indexAt } from "../../src/analysis";
import type { BlueRavenFlight } from "../../src/parsers/blueRaven";

/** tilt of the replay rocket (model +Y) from vertical at time t, degrees */
function replayTilt(a: ReturnType<typeof analyze>, f: BlueRavenFlight, t: number) {
  const q = a.frame!.worldQuat, i = indexAt(f.hr!.t, t);
  const y = new Vector3(0, 1, 0).applyQuaternion(new Quaternion(q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]));
  return (Math.acos(Math.max(-1, Math.min(1, y.y))) * 180) / Math.PI;
}
const lrTilt = (f: BlueRavenFlight, t: number) => f.lr!.tilt[indexAt(f.lr!.t, t)];

describe("3D replay attitude", async () => {
  it("matches the logged tilt on the sample flights", async () => {
    for (const sn of ["SN0614", "SN1742"] as const) {
      const { f, a } = await sample(sn);
      for (const t of [1, 3, 5, 8]) expect(Math.abs(replayTilt(a, f, t) - lrTilt(f, t))).toBeLessThan(2);
      expect(a.warnings.join(" ")).not.toMatch(/frozen|disagrees with its own tilt/);
    }
  });

  // Dec 2026 subscale: the quaternions did not start at the pad attitude, and the high-rate log
  // hung at liftoff, repeating pad samples (with the accel sign flipped) for 3.5 s.
  it("stays upright with an offset quaternion reference and a frozen start", async () => {
    const { f } = await sample("SN1742");
    const hr = f.hr!;
    const quat = hr.quat.slice(), accel = hr.accel.slice(), gyro = hr.gyro.slice();
    // 1. quaternions relative to some other reference: rotate them all by 40 degrees
    const R = new Quaternion().setFromAxisAngle(new Vector3(0.3, 1, -0.2).normalize(), (40 * Math.PI) / 180);
    for (let i = 0; i < hr.n; i++) {
      const q = new Quaternion(quat[i * 4 + 1], quat[i * 4 + 2], quat[i * 4 + 3], quat[i * 4]);
      q.premultiply(R);
      quat[i * 4] = q.w; quat[i * 4 + 1] = q.x; quat[i * 4 + 2] = q.y; quat[i * 4 + 3] = q.z;
    }
    // 2. pad samples with the accel sign flipped
    for (let i = 0; i < hr.n && hr.t[i] < 0; i++) for (let k = 0; k < 3; k++) accel[i * 3 + k] = -accel[i * 3 + k];
    // 3. hang from 0.5 s before liftoff to 2 s after, cycling through the 9 samples before the hang
    const i0 = indexAt(hr.t, -0.5), i1 = indexAt(hr.t, 2);
    for (let i = i0; i <= i1; i++) {
      const s = i0 - 9 + ((i - i0) % 9);
      for (let k = 0; k < 4; k++) quat[i * 4 + k] = quat[s * 4 + k];
      for (let k = 0; k < 3; k++) { accel[i * 3 + k] = accel[s * 3 + k]; gyro[i * 3 + k] = gyro[s * 3 + k]; }
    }
    const g: BlueRavenFlight = { ...f, hr: { ...hr, quat, accel, gyro } };
    const a = analyze(g);
    expect(a.warnings.join(" ")).toMatch(/high-rate log is frozen/);
    for (const t of [1, 3, 5, 8]) expect(Math.abs(replayTilt(a, g, t) - lrTilt(g, t))).toBeLessThan(3);
  });
});
