import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { clockOf, groupFlights, sortFolder, type InFile } from "../../src/folder";

const read = (sn: string, n: string, as = `${sn}_${n}`): InFile =>
  /\.xlsx$/.test(n) ? { name: as, buffer: readFileSync(`public/samples/${sn}/${n}`).buffer as ArrayBuffer } : { name: as, text: readFileSync(`public/samples/${sn}/${n}`, "utf8") };
const flightA = () => ["HR.csv", "LR.csv", "summary.csv", "gps.csv", "gps_summary.csv"].map((n) => read("SN0614", n));
const flightB = () => ["HR.csv", "LR.csv", "summary.csv"].map((n) => read("SN1742", n));

describe("open a folder", () => {
  it("reads the clock of each kind of file", () => {
    for (const f of flightA()) expect(clockOf(f).t, f.name).not.toBeNull();
    expect(clockOf(read("SN0614", "deploy_settings.xlsx")).kind).toBe("settings");
  });

  it("keeps one flight's files together, settings included", () => {
    const { groups, unplaced } = groupFlights([...flightA(), read("SN0614", "deploy_settings.xlsx")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toHaveLength(6);
    expect(groups[0].what).toBe("Blue Raven HR, LR, summary · GPS · settings");
    expect(unplaced).toHaveLength(0);
  });

  it("splits two flights in one folder, newest first", () => {
    const { groups } = groupFlights([...flightA(), ...flightB()]);
    expect(groups).toHaveLength(2);
    expect(groups[0].t!).toBeGreaterThan(groups[1].t!);
    const names = groups.map((g) => g.files.map((f) => f.name.slice(0, 6)));
    for (const n of names) expect(new Set(n).size).toBe(1); // no flight mixes files of the two units
  });

  it("skips hidden files, finds videos, ignores what is not data", () => {
    const f = (name: string, size = 10, path = name) => Object.assign(new File(["x".repeat(size)], name), { webkitRelativePath: path });
    const r = sortFolder([f("LR.csv"), f("clip.MP4"), f("._LR.csv", 10, "flight/._LR.csv"), f("photo.jpg"), f("x.eeprom")]);
    expect(r.data.map((x) => x.name)).toEqual(["LR.csv", "x.eeprom"]);
    expect(r.videos.map((x) => x.name)).toEqual(["clip.MP4"]);
    expect(r.skipped).toBe(2);
  });
});
