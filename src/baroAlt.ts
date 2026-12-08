// Barometric altitude with a real atmosphere instead of the standard one.
//
// A baro altimeter reports the standard-atmosphere (ISA) height for the pressure it measures:
// 15 °C at sea level, cooling 6.5 °C per km. That reading is the pressure in disguise, so the
// pressure ratio to the pad can be recovered from it exactly (and at finer resolution than the
// Blue Raven's logged pressure column, which is rounded to about 3 ft). The height is then worked
// out again with the day's pad temperature and lapse rate:
//   h = (T0 / L) * (1 - (p / p0) ^ (R L / g))        T0 = pad air temperature (K), L = lapse (K/m)
// With L -> 0 this becomes the isothermal form h = (R T0 / g) ln(p0 / p).

const R = 287.053, G = 9.80665;
const ISA_T0 = 288.15, ISA_L = 0.0065;
const ISA_EXP = G / (R * ISA_L); // 5.2559
export const FT = 0.3048;
export const STD_LAPSE = 6.5; // °C per km
export const DRY_LAPSE = 9.8; // °C per km: a well-mixed sunny afternoon

export interface Atmosphere {
  /** air temperature at the pad, °C */
  padTempC: number;
  /** how fast the air cools with height, °C per km */
  lapse: number;
}

/** pressure ratio p / p0 behind an altimeter reading: agl and the pad's standard-atmosphere altitude, metres */
export function ratioFromReading(aglM: number, padIsaM: number): number {
  return Math.pow((ISA_T0 - ISA_L * (padIsaM + aglM)) / (ISA_T0 - ISA_L * padIsaM), ISA_EXP);
}

/** height above the pad (m) for a pressure ratio p / p0 in the given atmosphere */
export function heightFromRatio(ratio: number, atm: Atmosphere): number {
  const T0 = atm.padTempC + 273.15, L = atm.lapse / 1000;
  if (Math.abs(L) < 1e-7) return ((R * T0) / G) * Math.log(1 / ratio);
  return (T0 / L) * (1 - Math.pow(ratio, (R * L) / G));
}

/** an altimeter reading (ft AGL) turned into height in the given atmosphere (ft AGL) */
export function fixReading(aglFt: number, padIsaFt: number, atm: Atmosphere): number {
  return heightFromRatio(ratioFromReading(aglFt * FT, padIsaFt * FT), atm) / FT;
}

/** the other way: what a baro altimeter would read (ft AGL) at a true height (ft AGL), e.g. for a sim */
export function readingFromHeight(trueFt: number, padIsaFt: number, atm: Atmosphere): number {
  const T0 = atm.padTempC + 273.15, L = atm.lapse / 1000, h = trueFt * FT;
  const ratio = Math.abs(L) < 1e-7 ? Math.exp((-G * h) / (R * T0)) : Math.pow(Math.max(1e-6, 1 - (L * h) / T0), G / (R * L));
  const padM = padIsaFt * FT;
  const isaM = (ISA_T0 - (ISA_T0 - ISA_L * padM) * Math.pow(ratio, 1 / ISA_EXP)) / ISA_L;
  return (isaM - padM) / FT;
}

export function fixSeries(aglFt: ArrayLike<number>, padIsaFt: number, atm: Atmosphere): Float32Array {
  const out = new Float32Array(aglFt.length);
  for (let i = 0; i < out.length; i++) out[i] = Number.isFinite(aglFt[i]) ? fixReading(aglFt[i], padIsaFt, atm) : NaN;
  return out;
}

/** standard-atmosphere altitude (ft) of a pressure (Pa) */
export const isaFtFromPa = (pa: number) => ((ISA_T0 / ISA_L) * (1 - Math.pow(pa / 101325, 1 / ISA_EXP))) / FT;

export interface GapStats {
  /** mean of GPS minus the trace, ft */
  mean: number;
  /** RMS of GPS minus the trace, ft */
  rms: number;
  n: number;
}

/** how far a trace sits from the GPS over the samples picked by use(i) */
export function gapToGps(alt: ArrayLike<number>, gps: ArrayLike<number>, use: (i: number) => boolean): GapStats | null {
  let s = 0, ss = 0, n = 0;
  for (let i = 0; i < alt.length; i++) {
    if (!use(i) || !Number.isFinite(alt[i]) || !Number.isFinite(gps[i])) continue;
    const d = gps[i] - alt[i];
    s += d; ss += d * d; n++;
  }
  return n >= 20 ? { mean: s / n, rms: Math.sqrt(ss / n), n } : null;
}

export interface LapseFit { lapse: number; rms: number; /** RMS at the standard 6.5, for comparison */ rmsStd: number }

/**
 * The lapse rate (0 to 12 °C/km) that brings the altimeter closest to the GPS over use(i), for a
 * given pad temperature. Height is only weakly sensitive to the lapse rate (about 0.2% per °C/km
 * at 4,000 ft), so this needs a clean GPS track to mean much; the RMS at 6.5 is returned to show
 * how much the fit actually gains.
 */
export function fitLapse(aglFt: ArrayLike<number>, padIsaFt: number, padTempC: number, gps: ArrayLike<number>, use: (i: number) => boolean): LapseFit | null {
  const idx: number[] = [];
  for (let i = 0; i < aglFt.length; i++) if (use(i) && Number.isFinite(aglFt[i]) && Number.isFinite(gps[i])) idx.push(i);
  if (idx.length < 20) return null;
  const ratio = idx.map((i) => ratioFromReading(aglFt[i] * FT, padIsaFt * FT));
  const rmsAt = (lapse: number) => {
    let ss = 0;
    for (let k = 0; k < idx.length; k++) { const d = gps[idx[k]] - heightFromRatio(ratio[k], { padTempC, lapse }) / FT; ss += d * d; }
    return Math.sqrt(ss / idx.length);
  };
  let best = 0, bestR = Infinity;
  for (let l = 0; l <= 12.0001; l += 0.1) { const r = rmsAt(l); if (r < bestR) { bestR = r; best = l; } }
  return { lapse: Math.round(best * 10) / 10, rms: bestR, rmsStd: rmsAt(STD_LAPSE) };
}
