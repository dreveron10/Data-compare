import { describe, expect, it } from "vitest";
import { HUD_DEFAULTS, containRect, hudFlash, hudOptionsFrom } from "../../src/videoHud";
import { sample } from "./helpers";

describe("video data overlay", () => {
  it("flashes an event for a moment after it happens", () => {
    const ev = [{ label: "Burnout", t: 2 }, { label: "Apogee", t: 18 }];
    expect(hudFlash(ev, 1.9)).toBeNull();
    expect(hudFlash(ev, 2.5)).toBe("Burnout");
    expect(hudFlash(ev, 4)).toBeNull();
    expect(hudFlash([...ev, { label: "Drogue", t: 18.4 }], 18.6)).toBe("Drogue"); // the latest wins
  });

  it("finds the picture inside a letterboxed video", () => {
    expect(containRect(400, 400, 1920, 1080)).toEqual({ x: 0, y: 87.5, w: 400, h: 225 });
    expect(containRect(400, 100, 1000, 1000)).toEqual({ x: 150, y: 0, w: 100, h: 100 });
    expect(containRect(300, 200, 0, 0)).toEqual({ x: 0, y: 0, w: 300, h: 200 }); // before the video loads
  });

  it("reads saved options and ignores junk", () => {
    expect(hudOptionsFrom(null)).toEqual(HUD_DEFAULTS);
    const o = hudOptionsFrom({ on: true, layout: "bar", size: "xl", items: { tilt: true, alt: "yes" } });
    expect(o.on).toBe(true);
    expect(o.layout).toBe("bar");
    expect(o.size).toBe("m");
    expect(o.items.tilt).toBe(true);
    expect(o.items.alt).toBe(true);
  });

  it("a healthy flight has no frozen high-rate span", async () => {
    const { a } = await sample("SN0614");
    expect(a.hrFrozen).toBeUndefined();
  });
});
