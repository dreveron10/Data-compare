// Temperature correction for barometric altitude.
//
// A baro altimeter turns pressure into height with the standard atmosphere (15 °C at sea level,
// falling 6.5 °C per km). In warmer air the pressure falls more slowly with height, so the altimeter
// reads low by about the ratio of the real to the standard absolute temperature:
//   k = (T_pad + 273.15) / (288.15 - 0.0065 * pad elevation in m),   true AGL ≈ k * baro AGL
// (the lapse rate is assumed standard, so the same k holds up the whole column).
// With a GPS on board, k can also be measured: fit GPS height against baro height under the
// parachutes, where both move slowly (during boost the baro lags and the GPS filters).

export function kFromTemp(padTempC: number, padElevM: number): number {
  return (padTempC + 273.15) / (288.15 - 0.0065 * padElevM);
}

export interface KFit {
  k: number;
  /** RMS of GPS minus k * baro over the fit, ft */
  rms: number;
  /** samples used */
  n: number;
  t0: number;
  t1: number;
}

/**
 * Least-squares k with GPS = k * baro (both AGL, through zero at the pad), using samples between t0
 * and t1 (under canopy) where the baro reads at least minFt, skipping a window around the main
 * deployment where the charge's pressure pulse and the opening shock disturb both.
 */
export function kFromGps(
  t: ArrayLike<number>, baro: ArrayLike<number>, gps: ArrayLike<number>, t0: number, t1: number,
  skip: [number, number] | null = null, minFt = 300,
): KFit | null {
  let sgb = 0, sbb = 0, n = 0;
  const use = (i: number) => {
    const ti = t[i], b = baro[i], g = gps[i];
    if (ti < t0 || ti > t1 || !Number.isFinite(b) || !Number.isFinite(g) || b < minFt) return false;
    return !(skip && ti > skip[0] && ti < skip[1]);
  };
  for (let i = 0; i < t.length; i++) if (use(i)) { sgb += gps[i] * baro[i]; sbb += baro[i] * baro[i]; n++; }
  if (n < 20 || sbb <= 0) return null;
  const k = sgb / sbb;
  let ss = 0;
  for (let i = 0; i < t.length; i++) if (use(i)) { const r = gps[i] - k * baro[i]; ss += r * r; }
  return { k, rms: Math.sqrt(ss / n), n, t0, t1 };
}

export interface PadWeather { tempC: number; source: string }

/**
 * Air temperature 2 m above ground at the pad and launch time, from Open-Meteo: the ERA5 reanalysis
 * archive first, then their forecast service, which also keeps the last few months (ERA5 is a few
 * days behind). Interpolated between the hourly values.
 */
export async function fetchPadTemp(lat: number, lon: number, utcMs: number, fetcher: typeof fetch = fetch): Promise<PadWeather> {
  const day = new Date(utcMs).toISOString().slice(0, 10);
  const q = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&start_date=${day}&end_date=${day}&hourly=temperature_2m&timezone=GMT`;
  const tries: [string, string][] = [
    [`https://archive-api.open-meteo.com/v1/archive?${q}`, "ERA5 reanalysis (Open-Meteo)"],
    [`https://api.open-meteo.com/v1/forecast?${q}`, "Open-Meteo weather model"],
  ];
  let lastErr = "no data";
  for (const [url, source] of tries) {
    try {
      const res = await fetcher(url);
      if (!res.ok) { lastErr = `${res.status}`; continue; }
      const j = (await res.json()) as { hourly?: { time: string[]; temperature_2m: (number | null)[] } };
      const v = interpHourly(j.hourly?.time ?? [], j.hourly?.temperature_2m ?? [], utcMs);
      if (v !== null) return { tempC: v, source };
      lastErr = "no value for that hour yet";
    } catch (e) { lastErr = (e as Error).message; }
  }
  throw new Error(`weather lookup failed (${lastErr})`);
}

/** linear interpolation of hourly values (times in GMT, "YYYY-MM-DDTHH:MM") at utcMs */
export function interpHourly(times: string[], vals: (number | null)[], utcMs: number): number | null {
  const ms = times.map((s) => Date.parse(`${s}:00Z`));
  for (let i = 0; i + 1 < ms.length; i++) {
    if (utcMs >= ms[i] && utcMs <= ms[i + 1]) {
      const a = vals[i], b = vals[i + 1];
      if (a === null || b === null || a === undefined || b === undefined) return a ?? b ?? null;
      return a + ((b - a) * (utcMs - ms[i])) / (ms[i + 1] - ms[i]);
    }
  }
  return null;
}
