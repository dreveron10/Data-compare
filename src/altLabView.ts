// Altitude Lab view: atmosphere settings, headline numbers, a table per altimeter, the overlaid
// chart and the gap-to-GPS chart, and the switch that applies the fix across the site.

import uPlot from "uplot";
import { DRY_LAPSE, STD_LAPSE, type LapseFit } from "./baroAlt";
import type { LabInput, LabResult, LabRow } from "./altLab";
import { cu, cv, show } from "./units";
import { axisColor, gridColor, ink } from "./theme";
import { escapeHtml } from "./ui";

export interface LabState {
  flightName: string;
  input: LabInput;
  result: LabResult;
  /** pad air temperature in use, °C, and where it came from */
  tempC: number | null;
  tempSource: string;
  /** a GPS position exists, so the weather lookup can run */
  canLookup: boolean;
  lookingUp: boolean;
  lookupError: string;
  /** Blue Raven bay temperature on the pad, °F (reference only) */
  bayF: number | null;
  lapse: number;
  fit: LapseFit | null;
  /** k = (T + 273.15) / standard temperature at the pad: the standard-lapse shortcut */
  kTemp: number | null;
  /** the fixed altitude is in use across the site */
  applied: boolean;
  hasLrFile: boolean;
}
export interface LabHooks {
  close(): void;
  setTemp(c: number | null): void;
  lookup(): void;
  setLapse(l: number): void;
  fitLapse(): void;
  setApplied(on: boolean): void;
  download(kind: "lr" | "all"): void;
}

const FONT = "12px Barlow, system-ui";
const GPS_COLOR = "#ffffff";
const cToF = (c: number) => (c * 9) / 5 + 32;
const sgn = (v: number, unit: string) => `${v >= 0 ? "+" : "−"}${show(Math.abs(v), unit)}`;
const k4 = (v: number | null) => (v === null || !Number.isFinite(v) ? "-" : v.toFixed(4));

export class AltLabView {
  private s: LabState | null = null;
  private main?: uPlot;
  private diff?: uPlot;
  private range: [number, number] | null = null;
  private syncing = false;
  private ro: ResizeObserver;

  constructor(private root: HTMLElement, private hooks: LabHooks) {
    this.ro = new ResizeObserver(() => this.resize());
    root.addEventListener("click", (e) => this.onClick(e));
    root.addEventListener("change", (e) => this.onChange(e));
  }

  get isOpen() { return this.s !== null; }

  show(s: LabState) {
    const first = this.s === null || this.s.input.t !== s.input.t;
    if (first) this.range = null;
    // keep the field being typed in: a full re-render would drop its focus
    const active = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement.id : "";
    this.s = s;
    this.build();
    if (active) this.root.querySelector<HTMLElement>(`#${active}`)?.focus();
  }

  hide() {
    this.ro.disconnect();
    this.main?.destroy(); this.diff?.destroy();
    this.main = this.diff = undefined;
    this.root.innerHTML = "";
    this.s = null;
  }

  redraw() { if (this.s) this.build(); }

  // ---------- markup ----------
  private build() {
    const s = this.s!;
    const { result: r, input: inp } = s;
    const br = r.rows[0];
    const hasTemp = s.tempC !== null, hasGps = !!inp.gps && r.gpsApo !== null;
    const lapseIs = (v: number) => Math.abs(s.lapse - v) < 0.05;
    const custom = !lapseIs(STD_LAPSE) && !lapseIs(DRY_LAPSE);

    const tile = (label: string, value: string, sub: string, cls = "") => `<div class="al-tile ${cls}"><div class="al-tl">${label}</div><div class="al-tv">${value}</div><div class="al-ts">${sub}</div></div>`;
    const gapTxt = (v: number | null) => (v === null || r.gpsApo === null ? "" : `${sgn(v - r.gpsApo, "ft")} vs GPS`);
    const tiles = [
      tile("Blue Raven, as read", br?.apoRaw != null ? show(br.apoRaw, "ft") : "-", hasGps ? gapTxt(br?.apoRaw ?? null) : "apogee"),
      tile("Blue Raven, fixed", br?.apoFixed != null ? show(br.apoFixed, "ft") : "-", !hasTemp ? "needs the pad temperature" : hasGps ? gapTxt(br?.apoFixed ?? null) : `${sgn((br!.apoFixed ?? 0) - (br!.apoRaw ?? 0), "ft")} from as read`, "hl"),
      hasGps ? tile("GPS", show(r.gpsApo, "ft"), "apogee above the pad") : "",
      tile("k", br?.kApplied != null ? br.kApplied.toFixed(3) : s.kTemp !== null ? s.kTemp.toFixed(3) : "-", br?.kGps != null ? `GPS measures ${br.kGps.toFixed(3)}` : "true height ÷ reading"),
    ].join("");

    this.root.innerHTML = `
      <div class="ov-head">
        <div>
          <h3 id="al-title">Altitude Lab <span class="ov-flight">${escapeHtml(s.flightName)}</span></h3>
          <p class="muted small ov-lead">A baro altimeter assumes a standard day: 15 °C at sea level, cooling 6.5 °C per km. Here its reading is worked out again from the same pressure with the day's real air, and set against the GPS.</p>
        </div>
        <button class="btn small-btn" data-al="close">Close</button>
      </div>

      <section class="al-card">
        <h4>1. The air that day</h4>
        <div class="al-set">
          <div class="al-fld">
            <label for="al-temp">Pad air temperature</label>
            <div class="al-inline">
              <input type="number" id="al-temp" step="0.1" inputmode="decimal" value="${hasTemp ? s.tempC!.toFixed(1) : ""}" placeholder="°C" /> <span class="muted small">°C${hasTemp ? ` (${cToF(s.tempC!).toFixed(1)} °F)` : ""}</span>
              <button class="btn small-btn" data-al="lookup" ${s.canLookup && !s.lookingUp ? "" : "disabled"} title="${s.canLookup ? "Air temperature at the pad and launch hour, from the weather archive" : "Needs a GPS file for the pad position and launch time"}">${s.lookingUp ? "Looking up..." : "Look up"}</button>
            </div>
            <p class="muted small">${s.lookupError ? escapeHtml(s.lookupError) : hasTemp ? `Source: ${escapeHtml(s.tempSource)}.` : s.canLookup ? "Press Look up, or type the air temperature at the pad." : "Type the air temperature at the pad at launch time."}${s.bayF !== null ? ` The Blue Raven bay read ${s.bayF.toFixed(1)} °F on the pad; the bay runs warmer than the air, so it is not used.` : ""}</p>
          </div>
          <div class="al-fld">
            <label id="al-lapse-l">Lapse rate: how fast the air cools with height</label>
            <div class="al-inline" role="group" aria-labelledby="al-lapse-l">
              <button class="chip${lapseIs(STD_LAPSE) ? " active" : ""}" data-lapse="${STD_LAPSE}" title="The standard atmosphere, and a good match for mornings and cloudy days">Standard 6.5</button>
              <button class="chip${lapseIs(DRY_LAPSE) ? " active" : ""}" data-lapse="${DRY_LAPSE}" title="Well-mixed air on a sunny afternoon">Sunny afternoon 9.8</button>
              <span class="al-custom${custom ? " active" : ""}"><input type="number" id="al-lapse" step="0.1" min="0" max="12" inputmode="decimal" value="${s.lapse.toFixed(1)}" aria-label="Lapse rate, °C per km" /> <span class="muted small">°C/km</span></span>
              <button class="btn small-btn" data-al="fit" ${hasGps && hasTemp ? "" : "disabled"} title="Find the lapse rate that brings the Blue Raven closest to the GPS under the parachutes">Fit to GPS</button>
            </div>
            <p class="muted small">${s.fit
              ? `Best fit to the GPS under canopy: <b>${s.fit.lapse.toFixed(1)} °C/km</b>, ${show(s.fit.rms, "ft", 1)} apart against ${show(s.fit.rmsStd, "ft", 1)} at the standard 6.5. ${s.fit.rmsStd - s.fit.rms < Math.max(5, 0.3 * s.fit.rmsStd) ? "That gain is within the GPS's own noise, so the standard value is just as good here." : "A clear gain: the air was not standard that day."}`
              : "Mornings and cloudy days sit near 6.5; a sunny afternoon with well-mixed air is nearer 9.8. It changes the result far less than the temperature does: about 0.2% per °C/km at 4,000 ft."}</p>
          </div>
        </div>
      </section>

      <div class="al-tiles">${tiles}</div>

      <section class="al-card">
        <h4>2. Every altimeter against the GPS</h4>
        ${!hasTemp ? '<p class="al-warn">Set the pad air temperature above to see the fixed altitudes.</p>' : ""}
        <div class="al-scroll"><table class="metrics al-table">${this.tableHtml()}</table></div>
        <p class="muted small">${hasGps ? "“Under canopy” is from 3 s after apogee to 3 s before landing, above 300 ft, leaving out the main deployment: both the baro and the GPS are steady there. Gap is the trace's average distance from the GPS, scatter is the typical distance (RMS)." : "No GPS file loaded, so there is nothing to check the fix against; the fixed values rest on the temperature alone."}${s.kTemp !== null ? ` With the standard lapse rate the fix is the same as multiplying by k = (T + 273.15) ÷ (standard temperature at the pad) = ${k4(s.kTemp)}.` : ""}</p>
      </section>

      <section class="al-card">
        <h4>3. Charts</h4>
        <div class="ov-bar">
          <div class="ov-ranges" role="group" aria-label="Zoom to part of the flight">
            ${this.ranges().map((x, i) => `<button class="chip" data-range="${i}">${x.label}</button>`).join("")}
          </div>
          <span class="muted small">Drag across a chart to zoom, double-tap to reset.</span>
        </div>
        <div class="ov-plot" id="al-main" role="img" aria-label="Altitude of every altimeter as read and fixed, and the GPS"></div>
        ${hasGps ? `<p class="muted small al-gap-h">Each trace minus the GPS (${cu("ft")}). A good fix sits on zero under the parachutes. During the climb the GPS lags, so every trace runs high there.</p>
        <div class="ov-plot" id="al-diff" role="img" aria-label="Each trace minus the GPS"></div>` : ""}
      </section>

      <section class="al-card">
        <h4>4. Use the fix</h4>
        <label class="al-switch${hasTemp ? "" : " off"}">
          <input type="checkbox" id="al-apply" ${s.applied ? "checked" : ""} ${hasTemp ? "" : "disabled"} />
          <span><b>Use the fixed Blue Raven altitude across the whole site</b><br><span class="muted small">Apogee, descent rates, landing energy, the charts and the 3D replay then show true height. The flight bar says so, and deployment altitudes will sit above the altimeter's own settings, because the altimeter fires on what it reads. Off, the site shows what the altimeter read, which is also what a competition scores.</span></span>
        </label>
        <div class="al-acts">
          <button class="btn small-btn" data-al="dl-lr" ${hasTemp && s.hasLrFile ? "" : "disabled"} title="Your low-rate file with a Fixed_Altitude_AGL column added">Blue Raven LR file + fixed altitude (CSV)</button>
          <button class="btn small-btn" data-al="dl-all" title="Every trace here on one time base: as read, fixed and GPS">All traces (CSV)</button>
        </div>
      </section>`;
    this.charts();
  }

  private tableHtml(): string {
    const { result: r, input: inp } = this.s!;
    const hasGps = !!inp.gps && r.gpsApo !== null;
    const vs = (v: number | null) => (v === null || r.gpsApo === null ? "" : `<span class="diff${Math.abs(v - r.gpsApo) / r.gpsApo > 0.02 ? " big" : ""}">${sgn(v - r.gpsApo, "ft")}</span>`);
    const num = (v: number | null | undefined, d = 0) => (v === null || v === undefined ? "-" : show(v, "ft", d));
    const gap = (g: LabRow["gapRaw"]) => (g ? `<td class="num">${sgn(-g.mean, "ft")}</td><td class="num">${show(g.rms, "ft")}</td>` : '<td class="num">-</td><td class="num">-</td>');
    const head = `<tr><th>Trace</th><th class="num">Apogee (${cu("ft")})</th>${hasGps ? `<th class="num">vs GPS</th><th class="num" title="Average of the trace minus the GPS under canopy">Canopy gap</th><th class="num" title="Typical distance from the GPS under canopy (RMS)">Scatter</th><th class="num" title="Measured for this altimeter: GPS = k × its reading, under canopy">k from GPS</th>` : ""}</tr>`;
    const body = r.rows.map((row) => {
      const sw = `<span class="al-sw" style="background:${ink(row.alt.color)}"></span>`;
      return `<tr><td>${sw}${escapeHtml(row.alt.name)}, as read</td><td class="num">${num(row.apoRaw)}</td>${hasGps ? `<td class="num">${vs(row.apoRaw)}</td>${gap(row.gapRaw)}<td class="num">${k4(row.kGps)}</td>` : ""}</tr>
        <tr class="al-fixed"><td>${sw}${escapeHtml(row.alt.name)}, <b>fixed</b></td><td class="num"><b>${num(row.apoFixed)}</b></td>${hasGps ? `<td class="num">${vs(row.apoFixed)}</td>${gap(row.gapFixed)}<td class="num muted">${row.kApplied !== null ? `×${row.kApplied.toFixed(4)}` : ""}</td>` : ""}</tr>`;
    }).join("");
    const gpsRow = hasGps ? `<tr><td><span class="al-sw" style="background:${ink(GPS_COLOR)}"></span>GPS</td><td class="num">${num(r.gpsApo)}</td><td colspan="4"></td></tr>` : "";
    const sims = r.sims.map((x) => `<tr title="A sim gives true height. This is what a baro altimeter would report for it in this air."><td>Sim: ${escapeHtml(x.name)}</td><td class="num">${num(x.trueFt)}</td><td colspan="${hasGps ? 4 : 1}" class="al-sim">${x.asReadFt !== null ? `the altimeter would read <b>${num(x.asReadFt)} ${cu("ft")}</b>` : "set the temperature to see what the altimeter would read"}</td></tr>`).join("");
    return head + body + gpsRow + sims;
  }

  private ranges(): { label: string; t0: number; t1: number }[] {
    const i = this.s!.input, rel = (x: number) => x - i.liftoff;
    const out = [{ label: "Whole flight", t0: -2, t1: rel(i.landing) + 5 }, { label: "Climb", t0: -1, t1: rel(i.apogee) + 2 }, { label: "Apogee", t0: rel(i.apogee) - 5, t1: rel(i.apogee) + 6 }];
    out.push({ label: "Under canopy", t0: rel(i.apogee) + 3, t1: rel(i.landing) - 3 });
    if (i.main !== null) out.push({ label: "Main", t0: rel(i.main) - 4, t1: rel(i.main) + 10 });
    return out;
  }

  // ---------- charts ----------
  private charts() {
    this.ro.disconnect();
    this.main?.destroy(); this.diff?.destroy();
    this.main = this.diff = undefined;
    const s = this.s!, inp = s.input, rows = s.result.rows;
    const host = this.root.querySelector<HTMLElement>("#al-main");
    if (!host) return;
    const full = this.ranges()[0];
    const idx: number[] = [];
    for (let i = 0; i < inp.t.length; i += 2) { const x = inp.t[i] - inp.liftoff; if (x >= full.t0 && x <= full.t1) idx.push(i); }
    const x = idx.map((i) => inp.t[i] - inp.liftoff);
    const col = (y: ArrayLike<number> | null, minus?: ArrayLike<number> | null) =>
      idx.map((i) => { const v = y ? (minus ? y[i] - minus[i] : y[i]) : NaN; return Number.isFinite(v) ? cv(v, "ft") : null; });
    const axis = (label: string, size: number) => ({ stroke: axisColor(), label, labelSize: 20, size, grid: { stroke: gridColor(), width: 1 }, font: FONT, labelFont: FONT });
    const series: uPlot.Series[] = [{}], data: (number | null)[][] = [x];
    const dSeries: uPlot.Series[] = [{}], dData: (number | null)[][] = [x];
    for (const r of rows) {
      const c = ink(r.alt.color);
      series.push({ label: `${r.alt.name}, as read`, stroke: c, width: 1.2, dash: [5, 4], points: { show: false } }); data.push(col(r.alt.raw));
      dSeries.push({ label: `${r.alt.name}, as read`, stroke: c, width: 1.2, dash: [5, 4], points: { show: false } }); dData.push(col(r.alt.raw, inp.gps));
      if (r.fixed) {
        series.push({ label: `${r.alt.name}, fixed`, stroke: c, width: 2, points: { show: false } }); data.push(col(r.fixed));
        dSeries.push({ label: `${r.alt.name}, fixed`, stroke: c, width: 2, points: { show: false } }); dData.push(col(r.fixed, inp.gps));
      }
    }
    if (inp.gps) { series.push({ label: "GPS", stroke: ink(GPS_COLOR), width: 1.5, points: { show: false } }); data.push(col(inp.gps)); }
    const w = Math.max(260, host.clientWidth || 600);
    const link = (other: () => uPlot | undefined) => (u: uPlot, key: string) => {
      if (key !== "x" || this.syncing) return;
      const { min, max } = u.scales.x;
      if (min == null || max == null) return;
      this.range = Math.abs(min - full.t0) < 1e-6 && Math.abs(max - full.t1) < 1e-6 ? null : [min, max];
      this.syncing = true;
      other()?.setScale("x", { min, max });
      this.syncing = false;
      this.markRange();
    };
    this.main = new uPlot({
      width: w, height: Math.min(360, Math.max(220, Math.round(w * 0.42))),
      cursor: { y: false, drag: { x: true, y: false } }, legend: { show: true, live: false },
      scales: { x: { time: false, range: () => this.range ?? [full.t0, full.t1] } },
      axes: [axis("Seconds after liftoff", 36), axis(`Altitude (${cu("ft")} AGL)`, 56)],
      series, hooks: { setScale: [link(() => this.diff)] },
    }, data as uPlot.AlignedData, host);
    const host2 = this.root.querySelector<HTMLElement>("#al-diff");
    if (host2 && inp.gps) {
      const lim = cv(200, "ft");
      this.diff = new uPlot({
        width: w, height: 200, cursor: { y: false, drag: { x: true, y: false } }, legend: { show: false },
        // the climb runs hundreds of feet off (GPS lag); keep the scale on the part that means something
        scales: { x: { time: false, range: () => this.range ?? [full.t0, full.t1] }, y: { range: (_u, lo, hi) => [Math.max(Math.min(lo, -10), -lim), Math.min(Math.max(hi, 10), lim)] } },
        axes: [axis("Seconds after liftoff", 36), axis(`Trace − GPS (${cu("ft")})`, 56)],
        series: dSeries,
        hooks: {
          setScale: [link(() => this.main)],
          drawAxes: [(u) => { // zero line
            const y = Math.round(u.valToPos(0, "y", true)), c = u.ctx;
            c.save(); c.strokeStyle = axisColor(); c.lineWidth = 1; c.beginPath(); c.moveTo(u.bbox.left, y); c.lineTo(u.bbox.left + u.bbox.width, y); c.stroke(); c.restore();
          }],
        },
      }, dData as uPlot.AlignedData, host2);
    }
    this.ro.observe(host);
    this.markRange();
  }

  private markRange() {
    const rs = this.ranges();
    this.root.querySelectorAll<HTMLElement>("[data-range]").forEach((b) => {
      const r = rs[+b.dataset.range!];
      const cur = this.range ?? [rs[0].t0, rs[0].t1];
      b.classList.toggle("active", Math.abs(cur[0] - r.t0) < 0.01 && Math.abs(cur[1] - r.t1) < 0.01);
    });
  }

  private resize() {
    const host = this.root.querySelector<HTMLElement>("#al-main");
    if (!host || !this.main) return;
    const w = Math.max(260, host.clientWidth);
    if (Math.abs(w - this.main.width) < 2) return;
    this.main.setSize({ width: w, height: this.main.height });
    this.diff?.setSize({ width: w, height: this.diff.height });
  }

  // ---------- events ----------
  private onClick(e: Event) {
    const b = (e.target as HTMLElement).closest<HTMLElement>("button");
    if (!b || !this.s) return;
    if (b.dataset.range !== undefined) {
      const r = this.ranges()[+b.dataset.range];
      this.range = +b.dataset.range === 0 ? null : [r.t0, r.t1];
      const full = this.ranges()[0];
      this.main?.setScale("x", { min: this.range?.[0] ?? full.t0, max: this.range?.[1] ?? full.t1 });
      this.markRange();
    } else if (b.dataset.lapse) this.hooks.setLapse(parseFloat(b.dataset.lapse));
    else if (b.dataset.al === "close") this.hooks.close();
    else if (b.dataset.al === "lookup") this.hooks.lookup();
    else if (b.dataset.al === "fit") this.hooks.fitLapse();
    else if (b.dataset.al === "dl-lr") this.hooks.download("lr");
    else if (b.dataset.al === "dl-all") this.hooks.download("all");
  }

  private onChange(e: Event) {
    const el = e.target as HTMLInputElement;
    if (el.id === "al-temp") {
      const v = parseFloat(el.value);
      this.hooks.setTemp(Number.isFinite(v) && v > -60 && v < 60 ? v : null);
    } else if (el.id === "al-lapse") {
      const v = parseFloat(el.value);
      if (Number.isFinite(v)) this.hooks.setLapse(Math.min(12, Math.max(0, v)));
    } else if (el.id === "al-apply") this.hooks.setApplied(el.checked);
  }
}
