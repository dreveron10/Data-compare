import { describe, expect, it } from "vitest";
import { fetchPadTemp, interpHourly, kFromGps, kFromTemp } from "../../src/tempCorr";
import { sample } from "./helpers";

describe("baro temperature correction", () => {
  it("k from the pad temperature", () => {
    expect(kFromTemp(15, 0)).toBeCloseTo(1, 6); // a standard day reads true
    expect(kFromTemp(28.7, 25)).toBeCloseTo(1.0482, 3); // Dec 6 2026, San Germán
    expect(kFromTemp(0, 0)).toBeLessThan(1); // cold air reads high
  });

  it("k measured from GPS against baro", () => {
    const t: number[] = [], b: number[] = [], g: number[] = [];
    for (let i = 0; i < 600; i++) { const x = 4000 - i * 6; t.push(20 + i * 0.1); b.push(x); g.push(x * 1.045 + Math.sin(i) * 5); }
    const fit = kFromGps(t, b, g, 23, 75)!;
    expect(fit.k).toBeCloseTo(1.045, 3);
    expect(fit.rms).toBeLessThan(6);
    expect(kFromGps(t, b, g, 23, 24)).toBeNull(); // too few samples
  });

  it("fits a real GPS flight to a sensible k", async () => {
    const { f, a } = await sample("SN0614");
    const ev = (k: string) => a.events.find((e) => e.key === k)!.t;
    const fit = kFromGps(f.lr!.t, a.altSmooth, a.gps!.altOnLR, ev("apogee") + 3, ev("landing") - 3, [ev("fire_Main") - 2, ev("fire_Main") + 5])!;
    expect(fit.k).toBeGreaterThan(0.97);
    expect(fit.k).toBeLessThan(1.08);
  });

  it("interpolates the hourly weather and falls back to the forecast service", async () => {
    expect(interpHourly(["2026-12-06T13:00", "2026-12-06T14:00"], [28, 30], Date.UTC(2026, 11, 6, 13, 30))).toBeCloseTo(29, 6);
    const calls: string[] = [];
    const fake = (async (url: string) => {
      calls.push(url);
      if (url.includes("archive")) return new Response(JSON.stringify({ hourly: { time: ["2026-12-06T13:00", "2026-12-06T14:00"], temperature_2m: [null, null] } }));
      return new Response(JSON.stringify({ hourly: { time: ["2026-12-06T13:00", "2026-12-06T14:00"], temperature_2m: [28.5, 29.1] } }));
    }) as unknown as typeof fetch;
    const w = await fetchPadTemp(18.03, -66.94, Date.UTC(2026, 11, 6, 13, 38), fake);
    expect(w.tempC).toBeCloseTo(28.88, 2);
    expect(w.source).toMatch(/model/);
    expect(calls).toHaveLength(2);
  });
});
