// Altus Metrum (AltOS) .eeprom flight logs, as saved by AltosUI / AltosDroid.
// The file is a JSON block of settings and sensor calibration, followed by the raw flight log
// as hex bytes in 16-byte records. This reads the baro-only "mini" log (log_format 14,
// EasyMini v2 / v3), which is what the EasyMini writes:
//   byte 0      record type: 'F' flight header, 'A' sensor sample, 'S' flight state
//   byte 1      checksum
//   bytes 2-3   tick, 1/100 s, wraps at 65536
//   'F'         4-5 flight number, 8-11 ground pressure (Pa)
//   'A'         4-6 raw pressure, 7-9 raw temperature, 10-11 apogee continuity,
//               12-13 main continuity, 14-15 battery (all little endian)
//   'S'         4-5 new state, 6-7 reason
// Pressure comes from the MS5607 raw counts and the calibration values in the JSON block.

import type { AltTrace } from "./genericAlt";

const FT_PER_M = 3.28084;
/** log formats with the 16-byte mini layout: EasyMini v1 (10), EasyMini v2/v3 (14) */
const MINI_FORMATS = new Set([10, 14]);
const STATE_LABEL: Record<number, string> = {
  3: "Boost detected", 4: "Fast", 5: "Coast", 6: "Apogee detected", 7: "Main altitude reached", 8: "Landed",
};

export interface AltosInfo {
  product: string;
  serial: number | null;
  flight: number | null;
  /** main deploy altitude setting, ft AGL */
  mainDeployFt: number | null;
  /** seconds the unit waits after apogee before firing */
  apogeeDelayS: number | null;
  /** battery volts on the pad and the lowest in flight */
  battPadV: number | null;
  battMinV: number | null;
  /** seconds after liftoff each charge fired (continuity dropped), null when it never did */
  apogeeFireT: number | null;
  mainFireT: number | null;
  groundPa: number;
}

export interface AltosTrace extends AltTrace {
  events: { label: string; t: number }[];
  info: AltosInfo;
}

/** true when the text is an AltOS .eeprom log (JSON settings then hex bytes) */
export function isAltosEeprom(text: string): boolean {
  const head = text.slice(0, 6000);
  return /^\s*\{/.test(head) && /"log_format"\s*:/.test(text.slice(0, 20000)) && /altusmetrum|"ms5607"|"product"\s*:/.test(text.slice(0, 20000));
}

/** end of the JSON block: the brace that closes the first one, skipping braces inside strings */
function jsonEnd(text: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  throw new Error("the settings block at the top of the file is not complete");
}

/** standard atmosphere height (m) for a pressure (Pa), the same model barometric altimeters use */
export function pressureToMeters(pa: number): number {
  return 44330.77 * (1 - Math.pow(pa / 101325, 0.190263));
}

interface Ms5607 { tref: number; tempsens: number; off: number; tco: number; sens: number; tcs: number; ms5611?: boolean }

/** MS5607 / MS5611 raw counts to pressure (Pa) and temperature (C), per the sensor datasheet */
export function ms5607(d1: number, d2: number, c: Ms5607): { pa: number; tempC: number } {
  const is11 = !!c.ms5611;
  const dT = d2 - c.tref * 256;
  let temp = 2000 + (dT * c.tempsens) / 8388608;
  let off = c.off * (is11 ? 65536 : 131072) + (c.tco * dT) / (is11 ? 128 : 64);
  let sens = c.sens * (is11 ? 32768 : 65536) + (c.tcs * dT) / (is11 ? 256 : 128);
  if (temp < 2000) {
    // second order correction below 20 C
    const t2 = (dT * dT) / 2147483648;
    const d = (temp - 2000) * (temp - 2000);
    let off2 = is11 ? (5 * d) / 2 : (61 * d) / 16;
    let sens2 = is11 ? (5 * d) / 4 : 2 * d;
    if (temp < -1500) {
      const e = (temp + 1500) * (temp + 1500);
      off2 += is11 ? 7 * e : 15 * e;
      sens2 += is11 ? (11 * e) / 2 : 8 * e;
    }
    temp -= t2; off -= off2; sens -= sens2;
  }
  return { pa: ((d1 * sens) / 2097152 - off) / 32768, tempC: temp / 100 };
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

export function parseAltosEeprom(text: string, fileName = "flight.eeprom"): AltosTrace {
  const end = jsonEnd(text);
  let cfg: Record<string, unknown>;
  try { cfg = JSON.parse(text.slice(0, end)); } catch { throw new Error(`${fileName}: the settings block could not be read`); }
  const num = (k: string) => { const v = cfg[k]; return typeof v === "number" && v !== 2147483647 ? v : null; };
  const product = typeof cfg.product === "string" ? cfg.product : "Altus Metrum";
  const fmt = num("log_format");
  if (fmt === null || !MINI_FORMATS.has(fmt)) {
    throw new Error(`${fileName}: ${product} logs (format ${fmt ?? "unknown"}) are not supported yet. Export the flight as CSV from AltosUI and drop that instead.`);
  }
  const cal = cfg.ms5607 as Ms5607 | undefined;
  if (!cal || !Number.isFinite(cal.tref) || !Number.isFinite(cal.sens)) throw new Error(`${fileName}: no baro calibration in the file`);

  // hex bytes after the settings block
  const hex = text.slice(end).match(/[0-9a-fA-F]{2}/g) ?? [];
  const b = new Uint8Array(hex.length);
  for (let i = 0; i < hex.length; i++) b[i] = parseInt(hex[i], 16);
  const u16 = (o: number) => b[o] | (b[o + 1] << 8);
  const i16 = (o: number) => { const v = u16(o); return v > 32767 ? v - 65536 : v; };
  const u24 = (o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);

  const notes: string[] = [];
  const T: number[] = [], P: number[] = [], SA: number[] = [], SM: number[] = [], VB: number[] = [];
  const states: { state: number; tick: number }[] = [];
  let groundPa: number | null = null, flightNo: number | null = null;
  let lastTick = -1, wraps = 0, bad = 0;
  for (let o = 0; o + 16 <= b.length; o += 16) {
    const type = String.fromCharCode(b[o]);
    if (type !== "F" && type !== "A" && type !== "S") continue; // erased space is 0xff
    // AltOS checksum: the 16 bytes plus 0x5a add up to zero (mod 256)
    let sum = 0x5a;
    for (let k = 0; k < 16; k++) sum += b[o + k];
    if ((sum & 0xff) !== 0) { bad++; continue; }
    let tick = u16(o + 2);
    if (lastTick >= 0 && tick + wraps * 65536 < lastTick - 30000) wraps++;
    tick += wraps * 65536;
    lastTick = tick;
    if (type === "F") {
      flightNo = u16(o + 4);
      groundPa = (b[o + 8] | (b[o + 9] << 8) | (b[o + 10] << 16)) + b[o + 11] * 16777216;
    } else if (type === "S") {
      states.push({ state: u16(o + 4), tick });
    } else {
      const { pa } = ms5607(u24(o + 4), u24(o + 7), cal);
      if (!(pa > 1000 && pa < 120000)) { bad++; continue; }
      T.push(tick / 100); P.push(pa); SA.push(i16(o + 10)); SM.push(i16(o + 12)); VB.push(i16(o + 14));
    }
  }
  if (T.length < 20) throw new Error(`${fileName}: only ${T.length} usable samples in the log`);
  if (bad > 0) notes.push(`${bad} damaged record${bad === 1 ? "" : "s"} skipped.`);

  // ground level: the pad pressure the unit stored, or the first samples when it is missing
  if (groundPa === null || !(groundPa > 30000 && groundPa < 120000)) {
    groundPa = median(P.slice(0, 20));
    notes.push("No pad pressure in the file: ground level taken from the first samples.");
  }
  const h0 = pressureToMeters(groundPa);
  const H = P.map((p) => (pressureToMeters(p) - h0) * FT_PER_M);

  // ejection charges jolt the baro for a sample or two: replace any sample that sits more than
  // 40 ft away from the median of its neighbours
  let spikes = 0, firstSpike = -1;
  {
    const raw = H.slice();
    for (let i = 0; i < raw.length; i++) {
      const near: number[] = [];
      for (let k = Math.max(0, i - 2); k <= Math.min(raw.length - 1, i + 2); k++) if (k !== i) near.push(raw[k]);
      const m = median(near);
      if (Math.abs(raw[i] - m) > 40) { H[i] = m; spikes++; if (firstSpike < 0) firstSpike = i; }
    }
  }
  if (spikes > 0) notes.push(`${spikes} pressure spike${spikes === 1 ? "" : "s"} from the ejection charges smoothed out of the altitude.`);

  // velocity from altitude over a half-second window (the log holds no velocity)
  const V = new Array<number>(T.length);
  for (let i = 0; i < T.length; i++) {
    let a = i, c = i;
    while (a > 0 && T[i] - T[a] < 0.25) a--;
    while (c < T.length - 1 && T[c] - T[i] < 0.25) c++;
    V[i] = T[c] > T[a] ? (H[c] - H[a]) / (T[c] - T[a]) : 0;
  }

  // liftoff: the unit only notices boost once it is already climbing, so walk back from that
  // point to the last sample still within 3 ft of the pad
  const boostTick = states.find((s) => s.state === 3)?.tick;
  let iB = boostTick !== undefined ? T.findIndex((x) => x >= boostTick / 100) : H.findIndex((h) => h > 20);
  if (iB < 0) iB = 0;
  let iL = iB;
  while (iL > 0 && H[iL] > 3) iL--;
  let lift = T[iL];
  if (H[iL] > 3) {
    // the log starts after liftoff (the unit keeps well under a second from before it detects
    // boost). Under steady thrust height grows with time squared, so the square root of height
    // is a straight line: extend that line back to the ground.
    let n = 0, st = 0, sy = 0, stt = 0, sty = 0;
    for (let i = iL; i < T.length && T[i] - T[iL] <= 0.6; i++) {
      if (!(H[i] > 0)) continue;
      const x = T[i] - T[iL], y = Math.sqrt(H[i]);
      n++; st += x; sy += y; stt += x * x; sty += x * y;
    }
    const d = n * stt - st * st;
    const k = d > 0 ? (n * sty - st * sy) / d : 0;
    const back = k > 0 ? (sy - k * st) / n / k : 0;
    if (back > 0 && back < 1.5) {
      lift = T[iL] - back;
      notes.push(`The log starts ${back.toFixed(2)} s after liftoff (already ${Math.round(H[iL])} ft up); liftoff time found by extending the climb back to the ground.`);
    } else {
      notes.push("The log starts after liftoff; its start is used as the liftoff time.");
    }
  }

  const volts = (raw: number) => (3.3 * raw) / 4095 * (127 / 27);
  const padN = Math.max(1, Math.min(iL + 1, 20));
  const padA = median(SA.slice(0, padN)), padM = median(SM.slice(0, padN));
  // a charge has fired when its continuity reading falls to under half its pad value
  const fired = (s: number[], pad: number) => {
    if (!(pad > 200)) return null;
    for (let i = iL; i < s.length - 1; i++) if (s[i] < pad / 2 && s[i + 1] < pad / 2) return T[i] - lift;
    return null;
  };
  const apogeeFireT = fired(SA, padA), mainFireT = fired(SM, padM);
  if (!(padA > 200)) notes.push("No continuity on the apogee channel on the pad.");
  if (!(padM > 200)) notes.push("No continuity on the main channel on the pad.");

  const events: { label: string; t: number }[] = [];
  for (const s of states) if (STATE_LABEL[s.state]) events.push({ label: STATE_LABEL[s.state], t: s.tick / 100 - lift });
  if (apogeeFireT !== null) events.push({ label: "Apogee charge fired", t: apogeeFireT });
  if (mainFireT !== null) events.push({ label: "Main charge fired", t: mainFireT });
  events.sort((x, y) => x.t - y.t);

  const mainM = num("main_deploy"), apoDelay = num("apogee_delay");
  const info: AltosInfo = {
    product,
    serial: num("serial"),
    flight: flightNo,
    mainDeployFt: mainM !== null ? mainM * FT_PER_M : null,
    apogeeDelayS: apoDelay,
    battPadV: volts(median(VB.slice(0, padN))),
    battMinV: volts(Math.min(...VB)),
    apogeeFireT, mainFireT, groundPa,
  };
  const device = /easymini/i.test(product) ? "Easy Mini" : product.replace(/-v[\d.]+$/i, "");
  if (info.mainDeployFt !== null) notes.push(`${device} settings: main at ${Math.round(info.mainDeployFt)} ft, apogee delay ${apoDelay ?? 0} s.`);
  notes.push("Velocity derived from altitude (the log holds pressure only).");

  const n = T.length;
  const t = new Float64Array(n), alt = new Float32Array(n), vVert = new Float32Array(n);
  for (let i = 0; i < n; i++) { t[i] = T[i] - lift; alt[i] = H[i]; vVert[i] = V[i]; }
  const label = `${device}${info.serial !== null ? ` ${info.serial}` : ""}${flightNo !== null ? `, flight ${flightNo}` : ""}`;
  // the first charge (this unit's or another altimeter's) disturbs the baro: apogee is before it
  const disturbed = [firstSpike >= 0 ? T[firstSpike] - lift : null, apogeeFireT].filter((x): x is number => x !== null);
  const hints = { apogeeBefore: disturbed.length ? Math.min(...disturbed) : undefined, mainT: mainFireT ?? undefined };
  return { device, name: label, t, alt, vVert, notes, events, hints, info };
}
