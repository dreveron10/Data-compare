// Altitude Lab: every baro altimeter of the flight, as read and worked out again with the day's
// atmosphere, set against the GPS. Pure number work; the view is in altLabView.ts.

import { fitLapse, fixSeries, gapToGps, readingFromHeight, type Atmosphere, type GapStats, type LapseFit } from "./baroAlt";
import { kFromGps } from "./tempCorr";

export interface LabAlt {
  id: string;
  name: string;
  color: string;
  /** altitude as the altimeter read it, ft AGL, on the shared time grid (NaN outside its log) */
  raw: Float32Array;
  /** standard-atmosphere altitude of its pad pressure, ft */
  padIsaFt: number;
}
export interface LabInput {
  /** shared time grid: the Blue Raven low-rate times, s */
  t: Float64Array;
  liftoff: number;
  apogee: number;
  landing: number;
  main: number | null;
  /** GPS altitude on the grid, ft AGL */
  gps: Float32Array | null;
  /** the first one is the main Blue Raven */
  alts: LabAlt[];
  sims: { name: string; apogee: number }[];
}
export interface LabRow {
  alt: LabAlt;
  fixed: Float32Array | null;
  apoRaw: number | null;
  apoFixed: number | null;
  /** GPS minus the trace under canopy */
  gapRaw: GapStats | null;
  gapFixed: GapStats | null;
  /** k measured for this altimeter: GPS = k x reading, under canopy */
  kGps: number | null;
  /** fixed apogee over as-read apogee */
  kApplied: number | null;
}
export interface LabResult {
  rows: LabRow[];
  gpsApo: number | null;
  sims: { name: string; trueFt: number; asReadFt: number | null }[];
}

/** linear resample of (t + shift, y) onto grid; NaN outside the source */
export function resampleTo(grid: ArrayLike<number>, t: ArrayLike<number>, y: ArrayLike<number>, shift = 0): Float32Array {
  const out = new Float32Array(grid.length).fill(NaN);
  const n = Math.min(t.length, y.length);
  if (n < 2) return out;
  let j = 0;
  for (let i = 0; i < grid.length; i++) {
    const x = grid[i] - shift;
    if (x < t[0] || x > t[n - 1]) continue;
    while (j < n - 2 && t[j + 1] < x) j++;
    const d = t[j + 1] - t[j];
    out[i] = d > 0 ? y[j] + ((y[j + 1] - y[j]) * (x - t[j])) / d : y[j];
  }
  return out;
}

/** samples under canopy that are fair to compare: slow, away from the main deployment, well above ground */
export function canopyUse(inp: LabInput): (i: number) => boolean {
  const { t, apogee, landing, main, gps } = inp;
  return (i) => t[i] >= apogee + 3 && t[i] <= landing - 3 && !(main !== null && t[i] > main - 2 && t[i] < main + 5) && (!gps || gps[i] >= 300);
}

function peak(y: ArrayLike<number> | null, t: ArrayLike<number>, t0: number, t1: number): number | null {
  if (!y) return null;
  let m = -Infinity;
  for (let i = 0; i < t.length; i++) if (t[i] >= t0 && t[i] <= t1 && Number.isFinite(y[i]) && y[i] > m) m = y[i];
  return Number.isFinite(m) ? m : null;
}

export function labCompute(inp: LabInput, atm: Atmosphere | null): LabResult {
  const use = canopyUse(inp);
  const w0 = inp.apogee - 3, w1 = inp.apogee + 3;
  const rows = inp.alts.map((alt): LabRow => {
    const fixed = atm ? fixSeries(alt.raw, alt.padIsaFt, atm) : null;
    const apoRaw = peak(alt.raw, inp.t, w0, w1), apoFixed = peak(fixed, inp.t, w0, w1);
    const fit = inp.gps ? kFromGps(inp.t, alt.raw, inp.gps, inp.apogee + 3, inp.landing - 3, inp.main !== null ? [inp.main - 2, inp.main + 5] : null) : null;
    return {
      alt, fixed, apoRaw, apoFixed,
      gapRaw: inp.gps ? gapToGps(alt.raw, inp.gps, use) : null,
      gapFixed: inp.gps && fixed ? gapToGps(fixed, inp.gps, use) : null,
      kGps: fit?.k ?? null,
      kApplied: apoRaw && apoFixed ? apoFixed / apoRaw : null,
    };
  });
  const pad = inp.alts[0]?.padIsaFt ?? 0;
  return {
    rows,
    gpsApo: peak(inp.gps, inp.t, inp.liftoff, inp.apogee + 6),
    sims: inp.sims.map((s) => ({ name: s.name, trueFt: s.apogee, asReadFt: atm ? readingFromHeight(s.apogee, pad, atm) : null })),
  };
}

/** lapse rate that best matches the main altimeter to the GPS under canopy */
export function labLapseFit(inp: LabInput, padTempC: number): LapseFit | null {
  const a = inp.alts[0];
  return a && inp.gps ? fitLapse(a.raw, a.padIsaFt, padTempC, inp.gps, canopyUse(inp)) : null;
}

/** every trace on the shared grid as a spreadsheet (ft) */
export function labCsv(inp: LabInput, res: LabResult, atm: Atmosphere | null): string {
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const head = ["flight_time_s"];
  const cols: (ArrayLike<number> | null)[] = [];
  for (const r of res.rows) {
    head.push(q(`${r.alt.name} as read (ft AGL)`)); cols.push(r.alt.raw);
    if (r.fixed) { head.push(q(`${r.alt.name} fixed (ft AGL)`)); cols.push(r.fixed); }
  }
  if (inp.gps) { head.push(q("GPS (ft AGL)")); cols.push(inp.gps); }
  const f = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? "" : v.toFixed(1));
  const lines = [
    atm ? `# fixed with pad air temperature ${atm.padTempC.toFixed(1)} C and lapse rate ${atm.lapse.toFixed(1)} C/km` : "# no pad temperature set: as-read values only",
    head.join(","),
  ];
  for (let i = 0; i < inp.t.length; i++) lines.push([(inp.t[i] - inp.liftoff).toFixed(2), ...cols.map((c) => f(c?.[i]))].join(","));
  return lines.join("\n") + "\n";
}

/**
 * The Blue Raven low-rate file with one more column: the fixed altitude, from each row's own
 * altitude reading. Rows that are not data (or a file without the altitude column) pass through.
 */
export function lrWithFixedColumn(text: string, padAsl: number, atm: Atmosphere): string | null {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const iAsl = lines[0].split(",").indexOf("Baro_Altitude_ASL_(feet)");
  if (iAsl < 0) return null;
  const out = [`${lines[0]},Fixed_Altitude_AGL_(feet)`];
  for (let k = 1; k < lines.length; k++) {
    if (!lines[k]) { out.push(lines[k]); continue; }
    const asl = parseFloat(lines[k].split(",")[iAsl]);
    out.push(`${lines[k]},${Number.isFinite(asl) ? fixSeries([asl - padAsl], padAsl, atm)[0].toFixed(1) : ""}`);
  }
  return out.join(nl);
}
