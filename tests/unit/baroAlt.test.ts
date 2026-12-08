import { describe, expect, it } from "vitest";
import { fitLapse, fixReading, isaFtFromPa, readingFromHeight, STD_LAPSE } from "../../src/baroAlt";
import { kFromTemp } from "../../src/tempCorr";
import { pressureToMeters } from "../../src/parsers/altosEeprom";
import { sample } from "./helpers";

describe("baro altitude in a real atmosphere", () => {
  it("a standard day gives back the altimeter's own reading", () => {
    for (const pad of [0, 80, 700, 4500]) {
      const padTempC = 15 - 0.0065 * pad * 0.3048;
      for (const agl of [100, 1000, 4180, 10000]) expect(fixReading(agl, pad, { padTempC, lapse: STD_LAPSE })).toBeCloseTo(agl, 1);
    }
  });

  it("with the standard lapse rate the correction is the temperature ratio k", () => {
    const fixed = fixReading(4178.6, 81, { padTempC: 28.7, lapse: STD_LAPSE });
    expect(fixed / 4178.6).toBeCloseTo(kFromTemp(28.7, 81 * 0.3048), 3);
    expect(fixed).toBeGreaterThan(4370); expect(fixed).toBeLessThan(4390); // Dec 6 2026: GPS read 4,381
  });

  it("a steeper lapse rate (sunny afternoon) lowers the result a little", () => {
    const a = fixReading(5000, 700, { padTempC: 26, lapse: 6.5 }), b = fixReading(5000, 700, { padTempC: 26, lapse: 9.8 });
    expect(a - b).toBeGreaterThan(10); expect(a - b).toBeLessThan(60);
    expect(fixReading(5000, 700, { padTempC: 26, lapse: 0 })).toBeGreaterThan(a); // isothermal form works
  });

  it("turns a true height back into what the altimeter reads", () => {
    for (const lapse of [0, 6.5, 9.8]) {
      const atm = { padTempC: 28.7, lapse };
      expect(readingFromHeight(fixReading(4180, 81, atm), 81, atm)).toBeCloseTo(4180, 1);
    }
  });

  it("matches the standard-atmosphere formula the altimeters use", () => {
    expect(isaFtFromPa(90000) * 0.3048).toBeCloseTo(pressureToMeters(90000), 0);
  });

  it("the Blue Raven altitude column is the ISA height of its pressure column", async () => {
    const { f } = await sample("SN0614");
    const lr = f.lr!;
    let worst = 0;
    for (let i = 0; i < lr.n; i += 25) worst = Math.max(worst, Math.abs(isaFtFromPa(lr.pressAtm[i] * 101325) - lr.baroAsl[i]));
    expect(worst).toBeLessThan(8); // the pressure column is rounded to 0.0001 atm, about 3 ft
  });

  it("finds the lapse rate that was used to make a GPS track", () => {
    const agl: number[] = [], gps: number[] = [];
    for (let i = 0; i < 400; i++) { const a = 4200 - i * 10; agl.push(a); gps.push(fixReading(a, 700, { padTempC: 26, lapse: 9.8 }) + Math.sin(i * 1.7) * 4); }
    const fit = fitLapse(agl, 700, 26, gps, () => true)!;
    expect(fit.lapse).toBeGreaterThan(9); expect(fit.lapse).toBeLessThan(10.6);
    expect(fit.rms).toBeLessThan(fit.rmsStd);
  });
});
