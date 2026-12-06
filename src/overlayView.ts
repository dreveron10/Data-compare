// Overlay view: every altitude (or velocity) trace of the flight on one chart, a difference
// chart under it, and per-trace controls to line them up. The maths lives in overlay.ts.

import uPlot from "uplot";
import { bestRate, bestScale, bestShift, difference, identity, isIdentity, makeGrid, resample, score, type OvAdjust, type OvQty, type OvSource } from "./overlay";
import { cu, cv } from "./units";
import { axisColor, gridColor, ink, tickColor } from "./theme";
import { escapeHtml } from "./ui";

export interface OvMark { label: string; t: number; color: string }
export interface OvRange { label: string; t0: number; t1: number }
export interface OvOpen {
  /** identifies the flight, so its alignment is remembered */
  key: string;
  /** the flight's name, shown beside the title */
  name: string;
  sources: OvSource[];
  /** events of the main flight, seconds after liftoff */
  marks: OvMark[];
  ranges: OvRange[];
  /** time span worth showing, seconds after liftoff */
  t0: number;
  t1: number;
}

interface Saved { qty?: OvQty; ref?: string; adj?: Record<string, Partial<OvAdjust>> }

type Field = "shift" | "rate" | "offset" | "scale";
const FIELDS: { f: Field; label: string; min: number; max: number; step: number; digits: number; unit: () => string; hint: string }[] = [
  { f: "shift", label: "Time shift", min: -5, max: 5, step: 0.01, digits: 3, unit: () => "s", hint: "Moves the trace later (+) or earlier (-)." },
  { f: "rate", label: "Clock rate", min: -2, max: 2, step: 0.01, digits: 3, unit: () => "%", hint: "Stretches the trace's time about liftoff, for a logger whose clock runs fast or slow." },
  { f: "offset", label: "Height offset", min: -300, max: 300, step: 1, digits: 1, unit: () => cu("ft"), hint: "Adds a fixed height, for a different ground reading." },
  { f: "scale", label: "Height scale", min: -10, max: 10, step: 0.05, digits: 2, unit: () => "%", hint: "Multiplies the height, for example to correct a barometer for warm air." },
];

const FONT = "12px Barlow, system-ui";

export class OverlayView {
  private o: OvOpen | null = null;
  private adj = new Map<string, OvAdjust>();
  private qty: OvQty = "alt";
  private ref = "";
  private grid: Float64Array = new Float64Array(0);
  private cur = new Map<string, Float32Array>();
  private main?: uPlot;
  private diff?: uPlot;
  private syncing = false;
  private open = new Set<string>();
  private raf = 0;
  private ro: ResizeObserver;

  constructor(private root: HTMLElement, private onClose: () => void) {
    this.ro = new ResizeObserver(() => this.resize());
    root.addEventListener("click", (e) => this.onClick(e));
    root.addEventListener("input", (e) => this.onInput(e));
    root.addEventListener("change", (e) => this.onChange(e));
  }

  // ---------- state ----------
  private storeKey() { return `dc.overlay.${this.o!.key}`; }
  private load(): Saved {
    try { return JSON.parse(localStorage.getItem(this.storeKey()) ?? "{}") as Saved; } catch { return {}; }
  }
  private save() {
    if (!this.o) return;
    const adj: Record<string, OvAdjust> = {};
    for (const s of this.o.sources) adj[s.id] = this.adj.get(s.id)!;
    try { localStorage.setItem(this.storeKey(), JSON.stringify({ qty: this.qty, ref: this.ref, adj })); } catch { /* ignore */ }
  }
  private has(s: OvSource, q = this.qty) { return !!(q === "alt" ? s.alt : s.vel); }
  private shown() { return this.o!.sources.filter((s) => this.has(s) && this.adj.get(s.id)!.on); }
  private unit() { return this.qty === "alt" ? "ft" : "ft/s"; }
  private view(): { t0: number; t1: number } {
    const x = this.main?.scales.x;
    return x && x.min != null && x.max != null ? { t0: x.min, t1: x.max } : { t0: this.o!.t0, t1: this.o!.t1 };
  }

  show(o: OvOpen) {
    this.o = o;
    const saved = this.load();
    this.adj.clear();
    for (const s of o.sources) {
      const a = identity(s.on !== false);
      const p = saved.adj?.[s.id];
      if (p) for (const k of ["shift", "stretch", "offset", "scale"] as const) if (Number.isFinite(p[k])) a[k] = p[k] as number;
      if (p && typeof p.on === "boolean") a.on = p.on;
      if (!(a.stretch > 0.5 && a.stretch < 2)) a.stretch = 1;
      this.adj.set(s.id, a);
    }
    this.qty = saved.qty === "vel" ? "vel" : "alt";
    this.ref = o.sources.some((s) => s.id === saved.ref) ? saved.ref! : o.sources[0]?.id ?? "";
    this.grid = makeGrid(o.t0, o.t1);
    this.open.clear();
    this.build();
  }

  /** call when the dialog closes: frees the charts */
  hide() {
    this.ro.disconnect();
    this.main?.destroy(); this.diff?.destroy();
    this.main = this.diff = undefined;
    this.root.innerHTML = "";
    this.o = null;
  }

  // ---------- markup ----------
  private build() {
    const o = this.o!;
    this.root.innerHTML = `
      <div class="ov-head">
        <div>
          <h3 id="ov-title">Overlay <span class="ov-flight">${escapeHtml(o.name)}</span></h3>
          <p class="muted small ov-lead">Every trace on one time base. Move a trace until its difference line sits flat on zero.</p>
        </div>
        <button class="btn small-btn" data-ov="close">Close</button>
      </div>
      <div class="ov-bar">
        <div class="seg" role="group" aria-label="What to overlay">
          <button data-qty="alt">Altitude</button><button data-qty="vel">Velocity</button>
        </div>
        <div class="ov-ranges" role="group" aria-label="Zoom to part of the flight">
          ${o.ranges.map((r, i) => `<button class="chip" data-range="${i}">${escapeHtml(r.label)}</button>`).join("")}
        </div>
        <div class="ov-zoom" role="group" aria-label="Zoom">
          <button class="btn small-btn" data-zoom="out" aria-label="Zoom out">−</button>
          <button class="btn small-btn" data-zoom="in" aria-label="Zoom in">+</button>
        </div>
      </div>
      <div class="ov-plot" id="ov-main" role="img" aria-label="All traces overlaid"></div>
      <div class="ov-sub">
        <label for="ov-ref">Difference from</label>
        <select id="ov-ref"></select>
        <span class="muted small" id="ov-span"></span>
      </div>
      <div class="ov-plot" id="ov-diff" role="img" aria-label="Difference of each trace from the reference"></div>
      <div class="ov-tools">
        <button class="btn primary" data-ov="auto-all" title="Finds the time shift that best matches each trace to the reference, using the part of the flight in view">Auto-align times</button>
        <button class="btn" data-ov="reset-all">Reset all</button>
        <span class="muted small" id="ov-status" aria-live="polite"></span>
      </div>
      <div class="ov-list" id="ov-list"></div>
      <p class="muted small ov-foot">Scores cover the part of the flight in view, so zoom in to line up one event. Drag across a chart to zoom, pinch or use the buttons on a phone, double-tap to see the whole flight. Adjustments only change this view and are remembered for this flight on this device.</p>`;
    this.renderChrome();
    this.rebuild();
    this.ro.disconnect();
    this.ro.observe(this.root.querySelector("#ov-main")!);
  }

  /** buttons and lists that depend on the quantity, reference and adjustments */
  private renderChrome() {
    const o = this.o!;
    this.root.querySelectorAll<HTMLButtonElement>("[data-qty]").forEach((b) => {
      const on = b.dataset.qty === this.qty;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
      b.disabled = !o.sources.some((s) => this.has(s, b.dataset.qty as OvQty));
    });
    const usable = o.sources.filter((s) => this.has(s));
    if (!usable.some((s) => s.id === this.ref)) this.ref = usable[0]?.id ?? "";
    const sel = this.root.querySelector<HTMLSelectElement>("#ov-ref")!;
    sel.innerHTML = usable.map((s) => `<option value="${escapeHtml(s.id)}"${s.id === this.ref ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("");
    this.renderList();
  }

  private fieldValue(a: OvAdjust, f: Field): number {
    if (f === "shift") return a.shift;
    if (f === "rate") return (a.stretch - 1) * 100;
    if (f === "offset") return cv(a.offset, "ft");
    return (a.scale - 1) * 100;
  }
  private setField(a: OvAdjust, f: Field, v: number) {
    if (!Number.isFinite(v)) return;
    if (f === "shift") a.shift = v;
    else if (f === "rate") a.stretch = Math.min(1.5, Math.max(0.6, 1 + v / 100));
    else if (f === "offset") a.offset = v / cv(1, "ft");
    else a.scale = Math.min(3, Math.max(0.2, 1 + v / 100));
  }

  private renderList() {
    const o = this.o!;
    const host = this.root.querySelector<HTMLElement>("#ov-list")!;
    host.innerHTML = o.sources.map((s) => {
      const a = this.adj.get(s.id)!;
      const usable = this.has(s);
      const isRef = s.id === this.ref;
      const openNow = this.open.has(s.id);
      const id = escapeHtml(s.id);
      const rows = FIELDS.filter((d) => this.qty === "alt" || d.f !== "offset").map((d) => {
        const v = this.fieldValue(a, d.f);
        const k = d.f === "offset" ? cv(1, "ft") : 1;
        const lab = d.f === "scale" && this.qty === "vel" ? "Speed scale" : d.label;
        return `<div class="ov-row" title="${escapeHtml(d.hint)}">
          <label for="ov-${id}-${d.f}">${lab}</label>
          <button class="btn icon-sq" data-nudge="-1" data-src="${id}" data-f="${d.f}" aria-label="${lab} down a step">−</button>
          <input type="range" data-src="${id}" data-f="${d.f}" min="${d.min * k}" max="${d.max * k}" step="${d.step}" value="${v}" aria-label="${lab}, coarse" />
          <button class="btn icon-sq" data-nudge="1" data-src="${id}" data-f="${d.f}" aria-label="${lab} up a step">+</button>
          <span class="ov-num"><input type="number" id="ov-${id}-${d.f}" data-src="${id}" data-f="${d.f}" step="${d.step}" value="${v.toFixed(d.digits)}" inputmode="decimal" /><span class="muted">${d.unit()}</span></span>
        </div>`;
      }).join("");
      return `<section class="ov-src${a.on && usable ? "" : " off"}${isRef ? " is-ref" : ""}" data-card="${id}" style="--c:${ink(s.color)}">
        <div class="ov-src-head">
          <label class="ov-toggle"><input type="checkbox" data-on="${id}"${a.on && usable ? " checked" : ""}${usable ? "" : " disabled"} /><i></i><span class="ov-name">${escapeHtml(s.name)}</span></label>
          <span class="ov-score" data-score="${id}"></span>
          <button class="btn small-btn" data-adjust="${id}" aria-expanded="${openNow}"${usable ? "" : " disabled"}>${openNow ? "Done" : "Adjust"}</button>
        </div>
        <div class="ov-ctl"${openNow ? "" : " hidden"}>
          ${rows}
          <div class="ov-acts">
            ${isRef ? '<span class="muted small">This is the reference. Pick another one above to auto-fit this trace.</span>' : `<button class="btn small-btn" data-auto="shift" data-src="${id}">Auto time shift</button>
            <button class="btn small-btn" data-auto="rate" data-src="${id}" title="Fits the clock rate and the time shift together">Auto clock rate</button>
            <button class="btn small-btn" data-auto="scale" data-src="${id}" title="Scales this trace to match the reference">Match scale</button>`}
            <button class="btn small-btn" data-auto="reset" data-src="${id}">Reset</button>
          </div>
        </div>
      </section>`;
    }).join("");
    this.renderScores();
  }

  private renderScores() {
    if (!this.o) return;
    const w = this.view();
    const ref = this.cur.get(this.ref);
    const u = this.unit();
    const dg = (v: number) => (Math.abs(cv(v, u)) < 10 ? 1 : 0);
    for (const s of this.o.sources) {
      const el = this.root.querySelector<HTMLElement>(`[data-score="${CSS.escape(s.id)}"]`);
      if (!el) continue;
      const a = this.adj.get(s.id)!;
      const tag = isIdentity(a) ? "" : '<em class="ov-tag" title="This trace has been moved or scaled">adjusted</em>';
      if (s.id === this.ref) { el.innerHTML = `<em class="ov-tag ref">reference</em>${tag}`; continue; }
      if (!this.has(s)) { el.innerHTML = `<span class="muted">no ${this.qty === "alt" ? "altitude" : "velocity"} data</span>`; continue; }
      const y = this.cur.get(s.id);
      const sc = a.on && ref && y ? score(ref, y, this.grid, w.t0, w.t1) : null;
      el.innerHTML = sc
        ? `${tag}<span title="Typical gap to the reference (RMS) in view"><b>${cv(sc.rms, u).toFixed(dg(sc.rms))}</b> ${cu(u)} apart</span><span class="muted" title="Average of this trace minus the reference in view">avg ${sc.mean >= 0 ? "+" : "−"}${Math.abs(cv(sc.mean, u)).toFixed(dg(sc.mean))}</span>`
        : `${tag}<span class="muted">${a.on ? "no overlap in view" : "hidden"}</span>`;
    }
    const span = this.root.querySelector<HTMLElement>("#ov-span");
    if (span) span.textContent = `this trace minus the reference, T${w.t0 >= 0 ? "+" : "−"}${Math.abs(w.t0).toFixed(1)} to T+${w.t1.toFixed(1)} s`;
  }

  // ---------- data ----------
  private recompute(only?: string) {
    for (const s of this.o!.sources) {
      if (only && s.id !== only) continue;
      this.cur.set(s.id, resample(s, this.adj.get(s.id)!, this.qty, this.grid, this.cur.get(s.id)));
    }
  }
  private mainData(): uPlot.AlignedData {
    const k = cv(1, this.unit());
    const clean = (a: Float32Array) => Array.from(a, (v) => (Number.isFinite(v) ? v * k : null));
    return [Array.from(this.grid), ...this.shown().map((s) => clean(this.cur.get(s.id)!))] as uPlot.AlignedData;
  }
  private diffSources() { return this.shown().filter((s) => s.id !== this.ref); }
  private diffData(): uPlot.AlignedData {
    const k = cv(1, this.unit());
    const ref = this.cur.get(this.ref);
    const tmp = new Float32Array(this.grid.length);
    const zero = Array.from(this.grid, () => 0);
    return [Array.from(this.grid), zero, ...this.diffSources().map((s) => (ref ? Array.from(difference(ref, this.cur.get(s.id)!, tmp), (v) => (Number.isFinite(v) ? v * k : null)) : zero))] as uPlot.AlignedData;
  }

  /** new charts: the set of traces, the quantity or the units changed */
  private rebuild() {
    if (!this.o) return;
    const keep = this.main ? this.view() : { t0: this.o.t0, t1: this.o.t1 };
    this.cur.clear();
    this.recompute();
    this.main?.destroy(); this.diff?.destroy();
    const mainHost = this.root.querySelector<HTMLElement>("#ov-main")!;
    const diffHost = this.root.querySelector<HTMLElement>("#ov-diff")!;
    mainHost.innerHTML = ""; diffHost.innerHTML = "";
    const width = Math.max(260, mainHost.clientWidth);
    const tall = window.innerHeight > 760;
    const unit = cu(this.unit());
    const fmt = (v: number | null) => (v == null ? "-" : `${v.toFixed(Math.abs(v) < 100 ? 1 : 0)} ${unit}`);
    const axes = (yLabel: string, xLabel: boolean): uPlot.Axis[] => [
      { stroke: axisColor(), grid: { stroke: gridColor(), width: 1 }, ticks: { stroke: tickColor() }, font: FONT, labelFont: FONT, ...(xLabel ? { label: "Seconds after liftoff", labelSize: 20 } : { size: 28 }) },
      { stroke: axisColor(), grid: { stroke: gridColor(), width: 1 }, ticks: { stroke: tickColor() }, font: FONT, labelFont: FONT, label: yLabel, labelSize: 20, size: 58 },
    ];
    const hooks = (isMain: boolean): uPlot.Hooks.Arrays => ({
      draw: [(u) => this.drawMarks(u, isMain)],
      setScale: [(u, key) => {
        if (key !== "x" || this.syncing) return;
        this.syncing = true;
        const other = u === this.main ? this.diff : this.main;
        const { min, max } = u.scales.x;
        if (other && min != null && max != null) other.setScale("x", { min, max });
        this.syncing = false;
        this.renderScores();
        this.markRange();
      }],
    });
    const base = (h: number): Partial<uPlot.Options> => ({
      width, height: h,
      cursor: { sync: { key: "overlay" }, drag: { x: true, y: false } },
      legend: { live: true },
    });
    this.main = new uPlot({
      ...base(tall ? 300 : 230),
      scales: { x: { time: false, min: keep.t0, max: keep.t1 } },
      axes: axes(`${this.qty === "alt" ? "Height above the pad" : "Vertical speed"} (${unit})`, false),
      series: [
        { label: "T+", value: (_u, v) => (v == null ? "-" : `${v.toFixed(2)} s`) },
        ...this.shown().map((s) => ({ label: s.name, stroke: ink(s.color), width: s.id === this.ref ? 2.2 : 1.6, points: { show: false }, value: (_u: uPlot, v: number | null) => fmt(v) })),
      ],
      hooks: hooks(true),
    } as uPlot.Options, this.mainData(), mainHost);
    this.diff = new uPlot({
      ...base(tall ? 210 : 170),
      scales: { x: { time: false, min: keep.t0, max: keep.t1 } },
      axes: axes(`Difference (${unit})`, true),
      series: [
        { label: "T+", value: (_u, v) => (v == null ? "-" : `${v.toFixed(2)} s`) },
        { label: "zero", stroke: axisColor(), width: 1, dash: [4, 4], points: { show: false }, value: () => "" },
        ...this.diffSources().map((s) => ({ label: s.name, stroke: ink(s.color), width: 1.6, points: { show: false }, value: (_u: uPlot, v: number | null) => (v == null ? "-" : `${v >= 0 ? "+" : ""}${fmt(v)}`) })),
      ],
      hooks: hooks(false),
    } as uPlot.Options, this.diffData(), diffHost);
    for (const u of [this.main, this.diff]) this.gestures(u);
    this.renderScores();
    this.markRange();
  }

  /** same charts, new numbers: an adjustment changed */
  private refresh(only?: string) {
    if (!this.o || !this.main || !this.diff) return;
    this.recompute(only);
    const w = this.view();
    this.syncing = true;
    this.main.setData(this.mainData(), false);
    this.diff.setData(this.diffData(), false);
    // setting the scale again re-fits the height axis to the new data
    this.main.setScale("x", { min: w.t0, max: w.t1 });
    this.diff.setScale("x", { min: w.t0, max: w.t1 });
    this.syncing = false;
    this.renderScores();
  }
  private refreshSoon(only?: string) {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => { this.refresh(only); this.save(); });
  }

  private resize() {
    const host = this.root.querySelector<HTMLElement>("#ov-main");
    if (!host || !this.main || !this.diff) return;
    const w = Math.max(260, host.clientWidth);
    if (Math.abs(w - this.main.width) < 2) return;
    this.main.setSize({ width: w, height: this.main.height });
    this.diff.setSize({ width: w, height: this.diff.height });
  }

  private drawMarks(u: uPlot, labels: boolean) {
    if (!this.o) return;
    const ctx = u.ctx;
    const { top, height, left, width } = u.bbox;
    ctx.save();
    ctx.font = `${11 * devicePixelRatio}px Barlow, system-ui`;
    ctx.textBaseline = "top";
    let lastEnd = -1e9;
    for (const m of this.o.marks) {
      const x = Math.round(u.valToPos(m.t, "x", true));
      if (x < left || x > left + width) continue;
      ctx.strokeStyle = m.color;
      ctx.globalAlpha = 0.5;
      ctx.setLineDash([3 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.lineWidth = devicePixelRatio;
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + height); ctx.stroke();
      if (!labels) continue;
      // a label is drawn only where it fits: right of its line, clear of the one before
      const tw = ctx.measureText(m.label).width;
      const lx = x + 4 * devicePixelRatio;
      if (lx > lastEnd + 6 * devicePixelRatio && lx + tw < left + width) {
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = ink(m.color);
        ctx.fillText(m.label, lx, top + 3 * devicePixelRatio);
        lastEnd = lx + tw;
      }
    }
    ctx.restore();
  }

  // ---------- zoom ----------
  private setView(t0: number, t1: number) {
    if (!this.o || !this.main) return;
    const full = this.o.t1 - this.o.t0;
    let span = Math.min(full, Math.max(0.2, t1 - t0));
    let a = t0;
    if (a < this.o.t0) a = this.o.t0;
    if (a + span > this.o.t1) a = this.o.t1 - span;
    if (span >= full) { a = this.o.t0; span = full; }
    this.main.setScale("x", { min: a, max: a + span });
  }
  private zoomBy(f: number, about?: number) {
    const w = this.view();
    const c = about ?? (w.t0 + w.t1) / 2;
    this.setView(c - (c - w.t0) * f, c + (w.t1 - c) * f);
  }
  private markRange() {
    if (!this.o) return;
    const w = this.view();
    this.root.querySelectorAll<HTMLElement>("[data-range]").forEach((b) => {
      const r = this.o!.ranges[Number(b.dataset.range)];
      const on = Math.abs(r.t0 - w.t0) < 0.05 && Math.abs(r.t1 - w.t1) < 0.05;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
  }

  /** wheel, pinch and one-finger pan on a chart; double tap shows the whole flight */
  private gestures(u: uPlot) {
    const over = u.over;
    const valAt = (clientX: number) => u.posToVal(clientX - over.getBoundingClientRect().left, "x");
    over.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.zoomBy(e.deltaY > 0 ? 1.25 : 0.8, valAt(e.clientX));
    }, { passive: false });
    over.addEventListener("dblclick", () => this.setView(this.o!.t0, this.o!.t1));
    let mode: "none" | "pan" | "pinch" = "none";
    let startX = 0, startW = { t0: 0, t1: 0 }, startDist = 1, startMid = 0, moved = false, lastTap = 0;
    const dist = (e: TouchEvent) => Math.abs(e.touches[0].clientX - e.touches[1].clientX);
    over.addEventListener("touchstart", (e) => {
      startW = this.view(); moved = false;
      if (e.touches.length === 2) { mode = "pinch"; startDist = Math.max(20, dist(e)); startMid = valAt((e.touches[0].clientX + e.touches[1].clientX) / 2); }
      else if (e.touches.length === 1) { mode = "pan"; startX = e.touches[0].clientX; }
    }, { passive: true });
    over.addEventListener("touchmove", (e) => {
      if (mode === "pinch" && e.touches.length === 2) {
        e.preventDefault();
        moved = true;
        const f = startDist / Math.max(20, dist(e));
        this.setView(startMid - (startMid - startW.t0) * f, startMid + (startW.t1 - startMid) * f);
      } else if (mode === "pan" && e.touches.length === 1) {
        const dx = e.touches[0].clientX - startX;
        if (Math.abs(dx) < 8 && !moved) return;
        moved = true;
        const full = this.o!.t1 - this.o!.t0, span = startW.t1 - startW.t0;
        if (span >= full - 0.01) return; // nothing to pan when the whole flight is in view
        e.preventDefault();
        const dt = (dx / over.clientWidth) * span;
        this.setView(startW.t0 - dt, startW.t1 - dt);
      }
    }, { passive: false });
    over.addEventListener("touchend", (e) => {
      if (e.touches.length) return;
      if (!moved && mode === "pan" && e.changedTouches.length) {
        const now = Date.now();
        if (now - lastTap < 320) { this.setView(this.o!.t0, this.o!.t1); lastTap = 0; }
        else {
          lastTap = now;
          // a tap reads the values under the finger (and on the other chart, through the sync key)
          const r = over.getBoundingClientRect();
          (u.setCursor as (o: { left: number; top: number }, fire?: boolean, pub?: boolean) => void)({ left: e.changedTouches[0].clientX - r.left, top: e.changedTouches[0].clientY - r.top }, true, true);
        }
      }
      mode = "none";
    });
  }

  // ---------- events ----------
  private status(msg: string) {
    const el = this.root.querySelector<HTMLElement>("#ov-status");
    if (el) el.textContent = msg;
  }
  private src(id: string | undefined) { return this.o?.sources.find((s) => s.id === id); }

  private auto(s: OvSource, kind: "shift" | "rate" | "scale"): string {
    const a = this.adj.get(s.id)!;
    const ref = this.cur.get(this.ref);
    if (!ref || s.id === this.ref || !this.has(s)) return "";
    const w = this.view();
    if (kind === "shift") {
      const v = bestShift(ref, s, a, this.qty, this.grid, w);
      const d = v - a.shift; a.shift = v;
      return `${s.name}: ${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(3)} s`;
    }
    if (kind === "rate") {
      const r = bestRate(ref, s, a, this.qty, this.grid, w);
      a.shift = r.shift; a.stretch = r.stretch;
      return `${s.name}: clock ${((r.stretch - 1) * 100).toFixed(3)}%, shift ${r.shift.toFixed(3)} s`;
    }
    a.scale = bestScale(ref, s, a, this.qty, this.grid, w);
    return `${s.name}: scale ${((a.scale - 1) * 100).toFixed(2)}%`;
  }

  private onClick(e: Event) {
    if (!this.o) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>("button");
    if (!el) return;
    const d = el.dataset;
    if (d.ov === "close") { this.onClose(); return; }
    if (d.qty) {
      if (d.qty === this.qty) return;
      this.qty = d.qty as OvQty;
      this.renderChrome(); this.rebuild(); this.save();
      return;
    }
    if (d.range) { const r = this.o.ranges[Number(d.range)]; this.setView(r.t0, r.t1); return; }
    if (d.zoom) { this.zoomBy(d.zoom === "in" ? 0.6 : 1 / 0.6); return; }
    if (d.adjust) {
      if (this.open.has(d.adjust)) this.open.delete(d.adjust); else this.open.add(d.adjust);
      this.renderList();
      this.root.querySelector<HTMLElement>(`[data-adjust="${CSS.escape(d.adjust)}"]`)?.focus();
      return;
    }
    if (d.ov === "auto-all") {
      const out: string[] = [];
      for (const s of this.shown()) {
        const msg = this.auto(s, "shift");
        if (msg) { out.push(msg); this.recompute(s.id); }
      }
      this.renderList(); this.refresh(); this.save();
      this.status(out.length ? `Shifted to match ${this.src(this.ref)?.name ?? "the reference"}: ${out.join(", ")}.` : "Nothing to align: turn on at least two traces.");
      return;
    }
    if (d.ov === "reset-all") {
      for (const s of this.o.sources) { const a = this.adj.get(s.id)!; Object.assign(a, identity(a.on)); }
      this.renderList(); this.refresh(); this.save();
      this.status("All traces are back to their raw data.");
      return;
    }
    const s = this.src(d.src);
    if (!s) return;
    const a = this.adj.get(s.id)!;
    if (d.nudge && d.f) {
      const def = FIELDS.find((x) => x.f === d.f)!;
      const v = this.fieldValue(a, def.f) + Number(d.nudge) * def.step;
      this.setField(a, def.f, Math.round(v / def.step) * def.step);
      this.syncInputs(s.id, def.f);
      this.refreshSoon(s.id);
      return;
    }
    if (d.auto) {
      if (d.auto === "reset") { Object.assign(a, identity(a.on)); this.status(`${s.name} is back to its raw data.`); }
      else this.status(this.auto(s, d.auto as "shift" | "rate" | "scale"));
      this.renderList(); this.refresh(s.id); this.save();
      this.root.querySelector<HTMLElement>(`[data-auto="${d.auto}"][data-src="${CSS.escape(s.id)}"]`)?.focus();
    }
  }

  /** keep the slider and the number box of one setting in step */
  private syncInputs(id: string, f: Field, skip?: HTMLElement) {
    const a = this.adj.get(id)!;
    const def = FIELDS.find((x) => x.f === f)!;
    const v = this.fieldValue(a, f);
    this.root.querySelectorAll<HTMLInputElement>(`input[data-src="${CSS.escape(id)}"][data-f="${f}"]`).forEach((inp) => {
      if (inp === skip) return;
      inp.value = inp.type === "range" ? String(v) : v.toFixed(def.digits);
    });
  }

  private onInput(e: Event) {
    const inp = e.target as HTMLInputElement;
    if (!this.o || !inp.dataset.src || !inp.dataset.f) return;
    const a = this.adj.get(inp.dataset.src);
    if (!a || inp.value.trim() === "" || !Number.isFinite(Number(inp.value))) return;
    this.setField(a, inp.dataset.f as Field, Number(inp.value));
    this.syncInputs(inp.dataset.src, inp.dataset.f as Field, inp);
    this.refreshSoon(inp.dataset.src);
  }

  private onChange(e: Event) {
    if (!this.o) return;
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.id === "ov-ref") {
      this.ref = t.value;
      const a = this.adj.get(this.ref);
      if (a) a.on = true;
      this.renderList(); this.rebuild(); this.save();
      return;
    }
    const on = (t as HTMLInputElement).dataset.on;
    if (on) {
      const a = this.adj.get(on)!;
      a.on = (t as HTMLInputElement).checked;
      // the reference has to stay visible: hand the role to another trace
      if (!a.on && on === this.ref) this.ref = this.shown()[0]?.id ?? this.ref;
      this.renderChrome(); this.rebuild(); this.save();
      this.root.querySelector<HTMLElement>(`[data-on="${CSS.escape(on)}"]`)?.focus();
    }
  }

  /** units or theme changed while open */
  redraw() {
    if (!this.o) return;
    this.renderList();
    this.rebuild();
  }
}
