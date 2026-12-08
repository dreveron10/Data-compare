import { describe, expect, it } from "vitest";
import { analyze } from "../../src/analysis";
import { labCompute, labCsv, labLapseFit, lrWithFixedColumn, resampleTo, type LabInput } from "../../src/altLab";
import { fixReading, readingFromHeight } from "../../src/baroAlt";
import { sample } from "./helpers";

const WARM = { padTempC: 28.7, lapse: 6.5 };

/** a flight in 28.7 °C air: the GPS is true height, the altimeter is what it would read */
function synthetic(): LabInput {
  const n = 1200, t = new Float64Array(n), gps = new Float32Array(n), raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = i * 0.1;
    const x = t[i];
    const h = x < 20 ? 4400 * (1 - ((x - 20) / 20) ** 2) : Math.max(0, 4400 - (x - 20) * 50);
    gps[i] = h;
    raw[i] = readingFromHeight(h, 80, WARM);
  }
  return { t, liftoff: 0, apogee: 20, landing: 108, main: null, gps, alts: [{ id: "br", name: "Blue Raven", color: "#5cc8ff", raw, padIsaFt: 80 }], sims: [{ name: "OR", apogee: 4400 }] };
}

describe("altitude lab", () => {
  it("the fix brings a warm-day reading back onto the GPS", () => {
    const inp = synthetic();
    const r = labCompute(inp, WARM);
    const row = r.rows[0];
    expect(row.apoRaw!).toBeLessThan(4250); // reads about 4.5% low
    expect(row.apoFixed!).toBeCloseTo(4400, -1);
    expect(Math.abs(row.gapFixed!.mean)).toBeLessThan(2);
    expect(Math.abs(row.gapRaw!.mean)).toBeGreaterThan(50);
    expect(row.kGps!).toBeCloseTo(row.kApplied!, 2);
    expect(r.gpsApo!).toBeCloseTo(4400, -1);
    // a sim's true apogee, as this altimeter would report it
    expect(r.sims[0].asReadFt!).toBeCloseTo(row.apoRaw!, -1);
    // no temperature: as-read numbers only
    expect(labCompute(inp, null).rows[0].fixed).toBeNull();
  });

  it("finds the lapse rate the air really had", () => {
    const inp = synthetic();
    const dry = { padTempC: 28.7, lapse: 9.8 };
    for (let i = 0; i < inp.t.length; i++) inp.alts[0].raw[i] = readingFromHeight(inp.gps![i], 80, dry);
    const fit = labLapseFit(inp, 28.7)!;
    expect(fit.lapse).toBeCloseTo(9.8, 0);
    expect(fit.rms).toBeLessThan(fit.rmsStd);
  });

  it("resamples another altimeter onto the grid with its time shift", () => {
    const y = resampleTo([0, 1, 2, 3, 9], [0, 2, 4], [0, 20, 40], 1);
    expect(y[0]).toBeNaN(); // before its log starts
    expect(y[1]).toBeCloseTo(0, 5);
    expect(y[2]).toBeCloseTo(10, 5);
    expect(y[4]).toBeNaN();
  });

  it("exports the traces and adds the fixed column to a low-rate file", () => {
    const inp = synthetic();
    const csv = labCsv(inp, labCompute(inp, WARM), WARM).split("\n");
    expect(csv[0]).toContain("28.7 C");
    expect(csv[1]).toBe('flight_time_s,"Blue Raven as read (ft AGL)","Blue Raven fixed (ft AGL)","GPS (ft AGL)"');
    expect(csv[2].split(",")).toHaveLength(4);
    const lr = "Flight_Time_(s),Baro_Altitude_ASL_(feet),x\r\n0.0,80,1\r\n1.0,1080,2\r\n";
    const out = lrWithFixedColumn(lr, 80, WARM)!.split("\r\n");
    expect(out[0]).toBe("Flight_Time_(s),Baro_Altitude_ASL_(feet),x,Fixed_Altitude_AGL_(feet)");
    expect(out[1]).toBe("0.0,80,1,0.0");
    expect(parseFloat(out[2].split(",")[3])).toBeCloseTo(fixReading(1000, 80, WARM), 1);
    expect(lrWithFixedColumn("a,b\n1,2\n", 80, WARM)).toBeNull();
  });

  it("the analysis uses the fixed altitude only when asked", async () => {
    const { f, a } = await sample("SN0614");
    const b = analyze(f, { baroFix: WARM });
    const peak = (y: ArrayLike<number>) => { let m = -Infinity; for (let i = 0; i < y.length; i++) if (y[i] > m) m = y[i]; return m; };
    expect(a.baroFix).toBeUndefined();
    expect(peak(a.altAsRead)).toBeCloseTo(peak(a.altSmooth), 0);
    expect(peak(b.altAsRead)).toBeCloseTo(peak(a.altSmooth), 0); // as read is kept alongside
    const k = peak(b.altSmooth) / peak(a.altSmooth);
    expect(k).toBeGreaterThan(1.03);
    expect(k).toBeLessThan(1.06);
    expect(b.warnings.join(" ")).toMatch(/temperature-fixed/i);
  });
});
