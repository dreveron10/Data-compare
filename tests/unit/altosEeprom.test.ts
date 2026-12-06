import { describe, expect, it } from "vitest";
import { isAltosEeprom, ms5607, parseAltosEeprom, pressureToMeters } from "../../src/parsers/altosEeprom";
import { isGenericAlt } from "../../src/parsers/genericAlt";
import { traceFromAltimeter } from "../../src/compare";

const CAL = { tref: 34331, tempsens: 28370, off: 36423, tco: 23775, sens: 40853, tcs: 25946 };
const FT = 3.28084;
const GROUND = 100268;

/** pressure (Pa) at a height above the pad, standard atmosphere */
function paAt(ft: number): number {
  const m = pressureToMeters(GROUND) + ft / FT;
  return 101325 * Math.pow(1 - m / 44330.77, 1 / 0.190263);
}
/** raw sensor count that reads back as this pressure at exactly 20 C */
const rawFor = (pa: number) => Math.round(((pa * 32768 + CAL.off * 131072) * 2097152) / (CAL.sens * 65536));

function record(type: string, tick: number, data: number[]): string {
  const b = new Array(16).fill(0);
  b[0] = type.charCodeAt(0);
  b[2] = tick & 255; b[3] = (tick >> 8) & 255;
  data.forEach((v, i) => (b[4 + i] = v & 255));
  let sum = 0x5a;
  for (const v of b) sum += v;
  b[1] = (256 - (sum & 255)) & 255;
  return b.map((v) => v.toString(16).padStart(2, "0")).join(" ");
}
const le = (v: number, n: number) => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** i) & 255);

/** flight: 150 ft/s2 for 2 s, coast to apogee, 60 ft/s under drogue to 550 ft, then 20 ft/s. The log starts 0.4 s after liftoff. */
function height(t: number): number {
  if (t < 0) return 0;
  if (t < 2) return 75 * t * t;
  const tc = t - 2, vb = 300, hb = 300;
  const tApo = vb / 32.2;
  if (tc < tApo) return hb + vb * tc - 16.1 * tc * tc;
  const hApo = hb + vb * tApo - 16.1 * tApo * tApo;
  const td = tc - tApo;
  const tMain = (hApo - 550) / 60;
  if (td < tMain) return hApo - 60 * td;
  return Math.max(0, 550 - 20 * (td - tMain));
}
const T_APO = 2 + 300 / 32.2;
const H_APO = 300 + 300 * (300 / 32.2) - 16.1 * (300 / 32.2) ** 2;
const T_FIRE = T_APO + 1;
const T_MAIN = T_APO + (H_APO - 550) / 60;

function eeprom(over: Record<string, unknown> = {}): string {
  const cfg = { apogee_delay: 1, log_format: 14, main_deploy: 168, manufacturer: "altusmetrum.org", ms5607: { ...CAL, ms5611: false }, product: "EasyMini-v2.0", serial: 1234, radio_enable: 2147483647, ...over };
  const tick0 = 65000; // crosses the 16-bit wrap during the flight
  const recs: string[] = [record("F", tick0 & 65535, [...le(7, 2), 0, 0, ...le(GROUND, 4)])];
  const d2 = CAL.tref * 256;
  for (let k = 0; ; k++) {
    const t = 0.4 + k * (k < 2000 ? 0.01 : 0.1) - (k < 2000 ? 0 : 2000 * 0.09);
    if (t > T_MAIN + 40) break;
    let h = height(t);
    if (Math.abs(t - T_FIRE) < 0.004) h -= 400; // one-sample ejection spike
    const tick = (tick0 + Math.round(t * 100)) & 65535;
    const senseA = t < T_FIRE ? 1070 : 5, senseM = t < T_MAIN ? 1075 : 3;
    recs.push(record("A", tick, [...le(rawFor(paAt(h)), 3), ...le(d2, 3), ...le(senseA, 2), ...le(senseM, 2), ...le(1073, 2)]));
    if (Math.abs(t - 0.7) < 0.004) recs.push(record("S", tick, [3, 0]));
    if (Math.abs(t - T_APO) < 0.004) recs.push(record("S", tick, [6, 0]));
  }
  recs.push("ff ".repeat(16).trim());
  return JSON.stringify(cfg, null, "\t") + "\n" + recs.join("\n") + "\n";
}

describe("Easy Mini .eeprom", () => {
  it("converts raw counts with the datasheet formula", () => {
    const { pa, tempC } = ms5607(rawFor(90000), CAL.tref * 256, CAL);
    expect(pa).toBeCloseTo(90000, -1);
    expect(tempC).toBeCloseTo(20, 5);
  });

  it("is recognised, and is not mistaken for a CSV altimeter log", () => {
    const text = eeprom();
    expect(isAltosEeprom(text)).toBe(true);
    expect(isAltosEeprom("Time,Altitude\n0,0\n1,10\n")).toBe(false);
    expect(isGenericAlt(text)).toBe(false);
  });

  it("reads altitude, liftoff, charges and settings", () => {
    const tr = parseAltosEeprom(eeprom(), "f.eeprom");
    expect(tr.device).toBe("Easy Mini");
    expect(tr.name).toContain("1234");
    expect(tr.info.flight).toBe(7);
    expect(tr.info.mainDeployFt!).toBeCloseTo(551, 0);
    expect(tr.info.apogeeDelayS).toBe(1);
    expect(tr.info.battPadV!).toBeCloseTo((3.3 * 1073) / 4095 * (127 / 27), 3);
    // the log starts 0.4 s after liftoff: liftoff is found by extending the climb back
    expect(tr.t[0]).toBeCloseTo(0.4, 1);
    expect(tr.notes.join(" ")).toMatch(/starts 0\.\d+ s after liftoff/);
    // times survive the 16-bit tick wrapping
    expect(tr.t[tr.t.length - 1]).toBeGreaterThan(T_MAIN + 30);
    expect(tr.info.apogeeFireT!).toBeCloseTo(T_FIRE, 0);
    expect(tr.info.mainFireT!).toBeCloseTo(T_MAIN, 0);
    // the ejection spike is gone
    expect(Math.min(...Array.from(tr.alt).slice(0, 2000))).toBeGreaterThan(-5);
    expect(tr.notes.join(" ")).toMatch(/1 pressure spike/);
  });

  it("gives comparison numbers from the logged events", () => {
    const c = traceFromAltimeter(parseAltosEeprom(eeprom(), "f.eeprom"));
    expect(c.key.apogee!).toBeCloseTo(H_APO, -1);
    expect(c.key.tApogee!).toBeCloseTo(T_APO, 0);
    expect(c.key.mainAlt!).toBeCloseTo(550, -1.5);
    expect(Math.abs(c.key.drogueRate!)).toBeCloseTo(60, 0);
    expect(Math.abs(c.key.mainRate!)).toBeCloseTo(20, 0);
    expect(c.events.map((e) => e.label)).toContain("Main charge fired");
  });

  it("explains logs it cannot read", () => {
    expect(() => parseAltosEeprom(eeprom({ log_format: 5, product: "TeleMega-v4.0" }), "m.eeprom")).toThrow(/TeleMega.*CSV/);
  });
});
