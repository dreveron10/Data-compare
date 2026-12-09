import { expect, test, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";

test.beforeEach(async ({ page }) => {
  await page.route(/arcgisonline|amazonaws/, (r) => r.abort());
  // no live weather lookups from the tests (the altitude lab test answers them itself)
  await page.route(/open-meteo\.com/, (r) => r.abort());
  await page.addInitScript(() => localStorage.setItem("dc.toured", "1"));
  page.on("dialog", (d) => d.accept());
});

async function openSample(page: Page, sn = "SN0614") {
  await page.goto("/");
  await page.click(`[data-sample="${sn}"]`);
  await expect(page.locator("#sl-panel")).toBeVisible({ timeout: 60_000 });
}
async function save(page: Page, name: string) {
  await page.click("#save-open");
  await expect(page.locator("#save-dialog")).toBeVisible();
  await page.fill("#save-name", name);
  await page.click("#save-confirm");
  await expect(page.locator("#save-dialog")).toBeHidden();
}
/** SN0614's own files under another name, as if a second unit had flown in the same rocket */
const secondUnit = () => ["HR", "LR", "summary"].map((n) => ({
  name: `SN0614_${n}_unit2.csv`, mimeType: "text/csv", buffer: readFileSync(`public/samples/SN0614/${n}.csv`),
}));

test("library: delete goes to the trash and restore brings it back", async ({ page }) => {
  await openSample(page);
  await save(page, "Trash test");
  await page.click("#lib-open");
  await expect(page.locator("#lib-list tr")).toHaveCount(2);
  await page.click('#lib-list button[data-act="del"]');
  await expect(page.locator("#lib-trash-sum")).toHaveText("Trash (1)");
  await expect(page.locator(".lib-empty")).toBeVisible();
  await page.click("#lib-trash-sum");
  await page.click('#lib-trash-list button[data-trash="restore"]');
  await expect(page.locator("#lib-trash")).toBeHidden();
  await expect(page.locator("#lib-list tr")).toHaveCount(2);
});

test("library offers Google Drive sign-in and works without it", async ({ page }) => {
  await page.route("https://accounts.google.com/**", (r) => r.abort()); // no real Google in tests
  await openSample(page);
  await save(page, "Drive test");
  await page.click("#lib-open");
  await expect(page.locator("#drive-btn")).toHaveText("Sign in with Google");
  await expect(page.locator("#drive-status")).toContainText("saved in this browser only");
  await expect(page.locator("#drive-out")).toBeHidden();
  await expect(page.locator("#lib-list tr")).toHaveCount(2);
  await expect(page.locator("#lib-list .tag.drv, #lib-list .tag.loc")).toHaveCount(0); // no Drive badges until signed in
});

test("vehicle card fills from an OpenRocket .ork", async ({ page }) => {
  const xml = `<?xml version="1.0"?><openrocket><rocket><name>Test</name><subcomponents><stage><subcomponents>
<bodytube><outerradius>0.0762</outerradius><subcomponents><trapezoidfinset><rootchord>0.2032</rootchord><tipchord>0.0762</tipchord><height>0.127</height><thickness>0.00476</thickness><material type="bulk" density="1850">Fiberglass</material></trapezoidfinset></subcomponents></bodytube>
</subcomponents></stage></subcomponents></rocket><simulations><simulation><flightdata><databranch name="Sim" types="Time,Mass"><event time="2.0" type="burnout"/>
<datapoint>0,18</datapoint><datapoint>2,15.5</datapoint><datapoint>3,15.5</datapoint></databranch></flightdata></simulation></simulations></openrocket>`;
  await openSample(page);
  await page.setInputFiles("#veh-ork", { name: "test.ork", mimeType: "application/octet-stream", buffer: Buffer.from(zipSync({ "rocket.ork": strToU8(xml) })) });
  await expect(page.locator("#veh-dia")).toHaveValue("6.00");
  await expect(page.locator("#veh-burnout")).toHaveValue("34.17");
  await expect(page.locator("#fl-root")).toHaveValue(/^8/);
});

test("comparison CSV and the same-rocket toggle", async ({ page }) => {
  await openSample(page);
  await page.click("#cmp-sample");
  await expect(page.locator("#cmp-summary > p")).toHaveCount(1, { timeout: 60_000 });
  await expect(page.locator(".redund")).toHaveCount(0);
  await page.setInputFiles("#cmp-input", secondUnit());
  await expect(page.locator(".redund")).toHaveCount(1, { timeout: 60_000 });
  await expect(page.locator(".redund summary")).toContainText("the two altimeters agree");
  // mark SN1742 as the same rocket by hand, then take the copy off
  await page.locator("[data-same]").nth(0).check();
  await expect(page.locator(".redund")).toHaveCount(2);
  await page.locator("[data-same]").nth(1).uncheck();
  await expect(page.locator(".redund")).toHaveCount(1);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#cmp-csv")]);
  const csv = readFileSync((await dl.path())!, "utf8");
  expect(csv).toContain("Key numbers");
  expect(csv).toContain("Student Launch checks");
  expect(csv).toContain("Altimeter agreement with BlRv_SN1742");
});

test("overlay: traces line up and the score follows the controls", async ({ page }) => {
  await openSample(page);
  await page.click("#cmp-sample");
  await expect(page.locator("#cmp-summary > p")).toHaveCount(1, { timeout: 60_000 });
  await page.click("#ov-open");
  await expect(page.locator("#ov-main canvas")).toBeVisible();
  await expect(page.locator("#ov-diff canvas")).toBeVisible();
  // Blue Raven baro (reference), the comparison flight, GPS and the inertial trace
  await expect(page.locator(".ov-src")).toHaveCount(4);
  const gps = page.locator(".ov-src", { hasText: "GPS" });
  const apart = async () => Number((await gps.locator(".ov-score b").textContent())!.replace(/[^\d.]/g, ""));
  const before = await apart();
  // a 300 ft offset must show up in the score, and reset must undo it
  await gps.locator("[data-adjust]").click();
  await gps.locator('input[type="number"][data-f="offset"]').fill("300");
  await expect.poll(apart).toBeGreaterThan(before + 100);
  await expect(gps.locator(".ov-tag")).toHaveText("adjusted");
  await gps.locator('[data-auto="reset"]').click();
  await expect.poll(apart).toBeCloseTo(before, 0);
  // auto-align reports what it moved, and zooming to apogee changes the scored span
  await page.click('[data-ov="auto-all"]');
  await expect(page.locator("#ov-status")).toContainText("Shifted to match Blue Raven baro");
  const span = await page.locator("#ov-span").textContent();
  await page.locator("[data-range]", { hasText: "Apogee" }).click();
  await expect(page.locator("#ov-span")).not.toHaveText(span!);
  // the alignment is remembered for this flight
  const shift = await gps.locator('input[type="number"][data-f="shift"]').inputValue();
  await page.click('[data-ov="close"]');
  await expect(page.locator("#ov-dialog")).toBeHidden();
  await page.click("#ov-open");
  await page.locator(".ov-src", { hasText: "GPS" }).locator("[data-adjust]").click();
  await expect(page.locator(".ov-src", { hasText: "GPS" }).locator('input[type="number"][data-f="shift"]')).toHaveValue(shift);
});

test("flight bar names the flight and marks which data it has", async ({ page }) => {
  await openSample(page);
  const bar = page.locator("#flight-bar");
  await expect(bar.locator(".fb-name")).toHaveText("Sample: bullet bill");
  await expect(bar.locator(".fb-state")).toHaveText("Sample");
  await expect(bar.locator(".fb-count")).toHaveText("5 of 7 data sources loaded");
  await expect(bar.locator('.fb-chip.has[data-fb="hr"]')).toBeVisible();
  await expect(bar.locator('.fb-chip.miss[data-fb="easymini"]')).toBeVisible();
  // a missing source says what is lost and offers to add the file
  await bar.locator('[data-fb="easymini"]').click();
  await expect(bar.locator("#fb-detail")).toContainText("No second altimeter");
  await expect(bar.locator('[data-fb-add="easymini"]')).toBeVisible();
  // a sim loaded as a comparison fills its marker; saving renames the flight
  await page.click("#cmp-sample");
  await expect(bar.locator('.fb-chip.has[data-fb="sim"], .fb-chip.has[data-fb="other"]')).toHaveCount(1, { timeout: 60_000 });
  await save(page, "Bar test");
  await expect(bar.locator(".fb-name")).toHaveText("Bar test");
  await expect(bar.locator(".fb-state")).toHaveText("Saved");
});

/** a folder on disk holding sample flights, the way a Blue Raven download folder looks */
function folderWith(flights: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "dc-folder-"));
  for (const sn of flights) {
    const sub = join(dir, sn); mkdirSync(sub);
    for (const n of ["HR.csv", "LR.csv", "summary.csv", "deploy_settings.xlsx", ...(sn === "SN0614" ? ["gps.csv", "gps_summary.csv"] : [])]) {
      copyFileSync(`public/samples/${sn}/${n}`, join(sub, `${sn}_${n}`));
    }
  }
  writeFileSync(join(dir, ".DS_Store"), "junk");
  writeFileSync(join(dir, "notes.txt"), "not data");
  return dir;
}

test("open a folder: one flight opens straight away", async ({ page }) => {
  await page.goto("/");
  await page.setInputFiles("#folder-input", folderWith(["SN0614"]));
  await expect(page.locator("#sl-panel")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".fb-src")).toContainText("GPS");
});

test("open a folder: several flights ask which one", async ({ page }) => {
  await page.goto("/");
  await page.setInputFiles("#folder-input", folderWith(["SN0614", "SN1742"]));
  await expect(page.locator("#folder-dialog")).toBeVisible();
  await expect(page.locator("#folder-list button")).toHaveCount(2);
  await expect(page.locator("#folder-list button").first()).toContainText("GPS");
  await page.locator("#folder-list button").first().click();
  await expect(page.locator("#sl-panel")).toBeVisible({ timeout: 60_000 });
});

test("altitude lab: fixes the baro with the pad temperature and applies it across the site", async ({ page }) => {
  await page.route(/open-meteo\.com/, (r) => r.fulfill({ json: { hourly: { time: Array.from({ length: 24 }, (_, h) => `2026-04-26T${String(h).padStart(2, "0")}:00`), temperature_2m: Array(24).fill(26.1) } } }));
  await openSample(page);
  await expect(page.locator("#tc-sub")).toContainText("26.1 °C");
  await page.click("#al-open");
  await expect(page.locator("#al-dialog")).toBeVisible();
  await expect(page.locator("#al-temp")).toHaveValue("26.1");
  await expect(page.locator(".al-table")).toContainText("Blue Raven, fixed");
  await expect(page.locator(".al-table")).toContainText("GPS");
  await expect(page.locator("#al-main canvas")).toHaveCount(1);
  await expect(page.locator("#al-diff canvas")).toHaveCount(1);
  // a typed temperature replaces the looked-up one
  await page.fill("#al-temp", "15");
  await page.locator("#al-temp").press("Tab");
  await expect(page.locator(".al-card").first()).toContainText("typed in");
  await page.fill("#al-temp", "26.1");
  await page.locator("#al-temp").press("Tab");
  await page.click('[data-al="fit"]');
  await expect(page.locator(".al-card").first()).toContainText("Best fit to the GPS");
  // the switch: the whole site moves to the fixed altitude, and back
  const before = await page.locator("#flight-bar").innerText();
  await page.check("#al-apply");
  await expect(page.locator("#flight-bar")).toContainText("Temperature-fixed altitudes");
  expect(await page.locator("#flight-bar").innerText()).not.toBe(before);
  await expect(page.locator("#al-apply")).toBeChecked();
  const dl = page.waitForEvent("download");
  await page.click('[data-al="dl-lr"]');
  expect((await dl).suggestedFilename()).toMatch(/-fixed\.csv$/);
  await page.uncheck("#al-apply");
  await expect(page.locator("#flight-bar")).not.toContainText("Temperature-fixed altitudes");
});

test("video data overlay: draws over the synced video and saves a copy with it", async ({ page }) => {
  await openSample(page);
  await page.setInputFiles("#video-input", join(process.cwd(), "tests/fixtures/clip.webm"));
  await expect(page.locator("#video-wrap")).toBeVisible();
  await page.click("#vh-toggle");
  await expect(page.locator("#vh-note")).toContainText("Mark the liftoff frame first");
  await expect(page.locator("#video-hud")).toBeHidden();
  await page.click("#video-mark");
  await expect(page.locator("#video-hud")).toBeVisible();
  // something is drawn on it
  const inked = () => page.locator("#video-hud").evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) n += d[i] + d[i + 3]; // colour and coverage, so a removed number shows
    return n;
  });
  await expect.poll(inked).toBeGreaterThan(200);
  const before = await inked();
  await page.click('[data-vh="alt"]');
  await expect(page.locator('[data-vh="alt"]')).toHaveAttribute("aria-pressed", "false");
  expect(await inked()).not.toBe(before);
  await page.selectOption("#vh-layout", "bar");
  const dl = page.waitForEvent("download");
  await page.click("#vh-save");
  expect((await dl).suggestedFilename()).toMatch(/-video-overlay\.(mp4|webm)$/);
  await expect(page.locator("#vh-note")).toContainText("Saved");
});

test("video stabilizer: turns the picture against the roll once liftoff is marked", async ({ page }) => {
  await openSample(page);
  await page.setInputFiles("#video-input", join(process.cwd(), "tests/fixtures/clip.webm"));
  await page.click("#vs-toggle");
  await expect(page.locator("#vs-note")).toContainText("Mark the liftoff frame first");
  expect(await page.locator("#video").evaluate((v: HTMLElement) => v.style.transform)).toBe("");
  await page.click("#video-mark");
  const tf = () => page.locator("#video").evaluate((v: HTMLElement) => v.style.transform);
  await expect.poll(tf).toMatch(/^rotate\(0deg\) scale\(1\.25\)$/); // at liftoff: as recorded
  await page.locator("#vs-turn").fill("90");
  await expect.poll(tf).toMatch(/^rotate\(90deg\)/);
  await page.selectOption("#vs-zoom", "2");
  await expect.poll(tf).toMatch(/scale\(2\)$/);
  const clip = () => page.locator("#video").evaluate((v: HTMLElement) => v.style.clipPath);
  await expect.poll(clip).toMatch(/^circle\(/); // round cut is on by default
  await page.click("#vs-round");
  await expect.poll(clip).toBe("");
  await page.click("#vs-toggle");
  await expect.poll(tf).toBe("");
});
