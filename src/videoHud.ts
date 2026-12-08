// Flight data drawn over the onboard video: live numbers, phase, an altitude trace and event
// flashes. One drawing routine serves the live overlay canvas and the exported video.

export type HudItem = "alt" | "vel" | "acc" | "roll" | "tilt";
export const HUD_ITEMS: { key: HudItem; label: string }[] = [
  { key: "alt", label: "Altitude" },
  { key: "vel", label: "Vertical speed" },
  { key: "acc", label: "Acceleration" },
  { key: "roll", label: "Roll rate" },
  { key: "tilt", label: "Tilt" },
];
export interface HudOptions {
  on: boolean;
  items: Record<HudItem, boolean>;
  /** flight time and phase header */
  clock: boolean;
  trace: boolean;
  flash: boolean;
  layout: "corner" | "bar";
  size: "s" | "m" | "l";
}
export const HUD_DEFAULTS: HudOptions = {
  on: false, items: { alt: true, vel: true, acc: true, roll: true, tilt: false }, clock: true, trace: true, flash: true, layout: "corner", size: "m",
};
export function hudOptionsFrom(saved: unknown): HudOptions {
  const s = (saved && typeof saved === "object" ? saved : {}) as Partial<HudOptions>;
  const o: HudOptions = { ...HUD_DEFAULTS, items: { ...HUD_DEFAULTS.items } };
  if (typeof s.on === "boolean") o.on = s.on;
  for (const { key } of HUD_ITEMS) if (typeof s.items?.[key] === "boolean") o.items[key] = s.items[key];
  for (const k of ["clock", "trace", "flash"] as const) if (typeof s[k] === "boolean") o[k] = s[k]!;
  if (s.layout === "corner" || s.layout === "bar") o.layout = s.layout;
  if (s.size === "s" || s.size === "m" || s.size === "l") o.size = s.size;
  return o;
}

export interface HudFrame {
  /** "T+12.3 s" */
  time: string;
  phase: string;
  /** value text and unit for each number; value "no data" when the log has nothing real there */
  values: Partial<Record<HudItem, { value: string; unit: string }>>;
  /** altitude over the flight, any consistent units, and where "now" is (0..1 along t, or null before/after) */
  trace: { t: ArrayLike<number>; alt: ArrayLike<number>; t0: number; t1: number; now: number } | null;
  flash: string | null;
}

/** label of an event that happened within the last `hold` seconds */
export function hudFlash(events: { label: string; t: number }[], t: number, hold = 1.6): string | null {
  let best: { label: string; t: number } | null = null;
  for (const e of events) if (t >= e.t && t - e.t < hold && (!best || e.t > best.t)) best = e;
  return best?.label ?? null;
}

const INK = "#f2f5fa", DIM = "rgba(242,245,250,0.72)", PLATE = "rgba(8,12,20,0.72)", SIGNAL = "#ff7a1a";
const SIZE = { s: 0.8, m: 1, l: 1.3 };
const FONT = "Barlow, system-ui, sans-serif";

function plate(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.fillStyle = PLATE;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
  ctx.fill();
}

function drawTrace(ctx: CanvasRenderingContext2D, tr: NonNullable<HudFrame["trace"]>, x: number, y: number, w: number, h: number, u: number) {
  const n = Math.min(tr.t.length, tr.alt.length);
  if (n < 2 || tr.t1 <= tr.t0) return;
  let hi = 1;
  for (let i = 0; i < n; i++) if (tr.t[i] >= tr.t0 && tr.t[i] <= tr.t1 && tr.alt[i] > hi) hi = tr.alt[i];
  const X = (t: number) => x + ((t - tr.t0) / (tr.t1 - tr.t0)) * w;
  const Y = (a: number) => y + h - (Math.max(0, a) / hi) * h;
  const step = Math.max(1, Math.floor(n / 240));
  const line = (until: number) => {
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i += step) {
      if (tr.t[i] < tr.t0 || tr.t[i] > Math.min(tr.t1, until)) continue;
      if (started) ctx.lineTo(X(tr.t[i]), Y(tr.alt[i])); else { ctx.moveTo(X(tr.t[i]), Y(tr.alt[i])); started = true; }
    }
    ctx.stroke();
  };
  ctx.lineJoin = "round";
  ctx.lineWidth = 1.5 * u; ctx.strokeStyle = "rgba(242,245,250,0.4)"; line(Infinity);
  if (tr.now >= tr.t0) {
    ctx.lineWidth = 2.5 * u; ctx.strokeStyle = SIGNAL; line(tr.now);
    // the dot: altitude at "now"
    const tn = Math.min(tr.t1, tr.now);
    let i = 0;
    while (i < n - 1 && tr.t[i + 1] <= tn) i++;
    ctx.fillStyle = INK;
    ctx.beginPath(); ctx.arc(X(tn), Y(tr.alt[i]), 4 * u, 0, Math.PI * 2); ctx.fill();
  }
}

/** draw the overlay onto a W x H picture (the video frame is already there, or the canvas is clear) */
export function drawHud(ctx: CanvasRenderingContext2D, W: number, H: number, f: HudFrame, o: HudOptions) {
  // one unit is a pixel on a 1280-wide picture, scaled by the chosen size; small pictures keep it readable
  const u = Math.max(W / 1280, 0.42) * SIZE[o.size];
  const pad = 14 * u, m = Math.max(8, W * 0.018);
  const rows = HUD_ITEMS.filter((it) => o.items[it.key] && f.values[it.key]).map((it) => ({ label: it.label, ...f.values[it.key]! }));
  ctx.save();
  ctx.textBaseline = "alphabetic";
  const valueFont = `600 ${30 * u}px ${FONT}`, labelFont = `500 ${15 * u}px ${FONT}`, unitFont = `500 ${17 * u}px ${FONT}`, headFont = `600 ${20 * u}px ${FONT}`;
  const head = o.clock ? `${f.phase}   ${f.time}` : "";

  if (o.layout === "corner") {
    const rowH = 52 * u, headH = head ? 34 * u : 0;
    if (rows.length || head) {
      ctx.font = valueFont;
      let w = 0;
      for (const r of rows) {
        ctx.font = valueFont; const vw = ctx.measureText(r.value).width;
        ctx.font = unitFont; w = Math.max(w, vw + 6 * u + ctx.measureText(r.unit).width);
        ctx.font = labelFont; w = Math.max(w, ctx.measureText(r.label).width);
      }
      if (head) { ctx.font = headFont; w = Math.max(w, ctx.measureText(head).width); }
      const bw = w + pad * 2, bh = headH + rows.length * rowH + pad * 1.4;
      plate(ctx, m, m, bw, bh, 10 * u);
      let y = m + pad * 0.7;
      if (head) { ctx.font = headFont; ctx.fillStyle = SIGNAL; ctx.fillText(head, m + pad, y + 20 * u); y += headH; }
      for (const r of rows) {
        ctx.font = labelFont; ctx.fillStyle = DIM; ctx.fillText(r.label, m + pad, y + 15 * u);
        ctx.font = valueFont; ctx.fillStyle = INK; ctx.fillText(r.value, m + pad, y + 45 * u);
        const vw = ctx.measureText(r.value).width;
        ctx.font = unitFont; ctx.fillStyle = DIM; ctx.fillText(r.unit, m + pad + vw + 6 * u, y + 45 * u);
        y += rowH;
      }
    }
    if (o.trace && f.trace) {
      const tw = Math.min(W * 0.34, 380 * u), th = 84 * u;
      plate(ctx, W - m - tw - pad * 2, H - m - th - pad * 2, tw + pad * 2, th + pad * 2, 10 * u);
      drawTrace(ctx, f.trace, W - m - tw - pad, H - m - th - pad, tw, th, u);
    }
  } else {
    // one strip along the bottom: header, the numbers in columns, the trace at the right
    const bh = 78 * u, y0 = H - bh;
    ctx.fillStyle = PLATE; ctx.fillRect(0, y0, W, bh);
    let x = m;
    if (head) {
      ctx.font = headFont; ctx.fillStyle = SIGNAL;
      ctx.fillText(f.phase, x, y0 + 30 * u);
      ctx.fillStyle = INK; ctx.fillText(f.time, x, y0 + 60 * u);
      x += Math.max(ctx.measureText(f.phase).width, ctx.measureText(f.time).width) + 28 * u;
    }
    const traceW = o.trace && f.trace ? Math.min(W * 0.22, 260 * u) : 0;
    const room = W - m - traceW - (traceW ? 20 * u : 0) - x;
    const colW = rows.length ? Math.min(190 * u, room / rows.length) : 0;
    for (const r of rows) {
      ctx.font = labelFont; ctx.fillStyle = DIM; ctx.fillText(r.label, x, y0 + 24 * u, colW - 8 * u);
      ctx.font = valueFont; ctx.fillStyle = INK; ctx.fillText(r.value, x, y0 + 60 * u);
      const vw = ctx.measureText(r.value).width;
      ctx.font = unitFont; ctx.fillStyle = DIM; ctx.fillText(r.unit, x + vw + 6 * u, y0 + 60 * u);
      x += colW;
    }
    if (traceW) drawTrace(ctx, f.trace!, W - m - traceW, y0 + 12 * u, traceW, bh - 24 * u, u);
  }

  if (o.flash && f.flash) {
    ctx.font = `700 ${34 * u}px ${FONT}`;
    const tw = ctx.measureText(f.flash).width;
    const bx = (W - tw) / 2 - 18 * u, by = m;
    plate(ctx, bx, by, tw + 36 * u, 54 * u, 10 * u);
    ctx.fillStyle = SIGNAL; ctx.fillText(f.flash, bx + 18 * u, by + 38 * u);
  }
  ctx.restore();
}

/** where the picture sits inside a video element that letterboxes it (object-fit: contain) */
export function containRect(boxW: number, boxH: number, vidW: number, vidH: number): { x: number; y: number; w: number; h: number } {
  if (!(vidW > 0 && vidH > 0 && boxW > 0 && boxH > 0)) return { x: 0, y: 0, w: boxW, h: boxH };
  const k = Math.min(boxW / vidW, boxH / vidH);
  const w = vidW * k, h = vidH * k;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}
