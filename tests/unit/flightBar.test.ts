import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { clockText, fileKind, flightBarHtml, mergeFiles, SOURCE_ORDER, type SourceMark } from "../../src/flightBar";

const sample = (n: string) => ({ name: n, text: readFileSync(`public/samples/SN0614/${n}`, "utf8") });

describe("flight bar", () => {
  it("tells the files apart by what is in them, whatever they are called", () => {
    expect(fileKind({ ...sample("HR.csv"), name: "a.csv" })).toBe("hr");
    expect(fileKind({ ...sample("LR.csv"), name: "b.csv" })).toBe("lr");
    expect(fileKind({ ...sample("summary.csv"), name: "c.csv" })).toBe("summary");
    expect(fileKind({ ...sample("gps.csv"), name: "d.csv" })).toBe("gps");
    expect(fileKind({ ...sample("gps_summary.csv"), name: "e.csv" })).toBe("gps-summary");
    expect(fileKind({ name: "BR_deploy_settings.xlsx", buffer: new ArrayBuffer(4) })).toBe("settings");
    expect(fileKind({ name: "f.eeprom", text: '{\n"log_format": 14,\n"product": "EasyMini-v2.0",\n"ms5607": {}\n}\n46 00' })).toBe("easymini");
    expect(fileKind({ name: "notes.txt", text: "hello" })).toBe("unknown");
  });

  it("a new file replaces the old one of the same kind and keeps the rest", () => {
    const hr = { ...sample("HR.csv"), name: "old_hr.csv" }, lr = sample("LR.csv"), gps = sample("gps.csv");
    const out = mergeFiles([hr, lr, gps], [{ ...sample("HR.csv"), name: "new_hr.csv" }]);
    expect(out.map((f) => f.name)).toEqual(["LR.csv", "gps.csv", "new_hr.csv"]);
  });

  it("marks every source as loaded or missing, with words as well as colour", () => {
    const sources: SourceMark[] = SOURCE_ORDER.map((o) => ({ ...o, has: o.key === "hr" || o.key === "lr", files: o.key === "hr" ? ["x_HR.csv"] : [], detail: "", }));
    const html = flightBarHtml({ name: "Subscale <1>", state: "unsaved", facts: ["Apogee 4,179 ft"], sources }, "gps");
    expect(html).toContain("Subscale &lt;1&gt;");
    expect(html).toContain("Not saved");
    expect(html).toContain("2 of 7 data sources loaded");
    expect((html.match(/class="fb-chip has"/g) ?? []).length).toBe(2);
    expect((html.match(/class="fb-chip miss"/g) ?? []).length).toBe(5);
    expect(html).toMatch(/High-rate<span class="sr-only">, Blue Raven: loaded/);
    // the open marker explains what is lost without the file and offers to add it
    expect(html).toContain("No ground track");
    expect(html).toContain('data-fb-add="gps"');
    // the low-rate log cannot be swapped out from here
    expect(flightBarHtml({ name: "x", state: "saved", facts: [], sources }, "lr")).not.toContain("data-fb-add");
  });

  it("writes a clock time from seconds since midnight", () => {
    expect(clockText(9 * 3600 + 37 * 60 + 53)).toMatch(/9:3[78]/);
  });
});
