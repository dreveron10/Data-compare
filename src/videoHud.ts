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
  layout: "minimal" | "corner" | "bar";
  size: "s" | "m" | "l";
}
export const HUD_DEFAULTS: HudOptions = {
  on: false, items: { alt: true, vel: true, acc: true, roll: true, tilt: false }, clock: true, trace: true, flash: true, layout: "minimal", size: "m",
};
export function hudOptionsFrom(saved: unknown): HudOptions {
  const s = (saved && typeof saved === "object" ? saved : {}) as Partial<HudOptions>;
  const o: HudOptions = { ...HUD_DEFAULTS, items: { ...HUD_DEFAULTS.items } };
  if (typeof s.on === "boolean") o.on = s.on;
  for (const { key } of HUD_ITEMS) if (typeof s.items?.[key] === "boolean") o.items[key] = s.items[key];
  for (const k of ["clock", "trace", "flash"] as const) if (typeof s[k] === "boolean") o[k] = s[k]!;
  if (s.layout === "minimal" || s.layout === "corner" || s.layout === "bar") o.layout = s.layout;
  if (s.size === "s" || s.size === "m" || s.size === "l") o.size = s.size;
  return o;
}

export interface HudFrame {
  /** "T+12.3 s" */
  time: string;
  phase: string;
  /** value text and unit for each number; value "no data" when the log has nothing real there */
  values: Partial<Record<HudItem, { value: string; unit: string; slot?: string; unitSlot?: string }>>;
  /** `slot` is the widest text that number takes during the flight: its place is reserved, so the
   *  numbers beside it never shift when it gains or loses a digit. `unitSlot` keeps the unit's room
   *  when a value like "no data" is shown without one. */
  /** altitude over the flight, any consistent units, and where "now" is (0..1 along t, or null before/after) */
  /** roll angle now (degrees) and roll rate (degrees/s) for the roll dial; null where there is no real data */
  roll?: { deg: number; rate: number | null } | null;
  trace: { t: ArrayLike<number>; alt: ArrayLike<number>; t0: number; t1: number; now: number } | null;
  /** events for the ticks and names on the minimal timeline */
  marks?: { t: number; label: string }[];
  flash: string | null;
}

/** label of an event that happened within the last `hold` seconds */
export function hudFlash(events: { label: string; t: number }[], t: number, hold = 1.6): string | null {
  let best: { label: string; t: number } | null = null;
  for (const e of events) if (t >= e.t && t - e.t < hold && (!best || e.t > best.t)) best = e;
  return best?.label ?? null;
}

const INK = "#f2f5fa", DIM = "rgba(242,245,250,0.72)", PLATE = "rgba(5,5,10,0.72)", SIGNAL = "#a78bfa";
const SIZE = { s: 0.8, m: 1, l: 1.3 };
const FONT = "Barlow, system-ui, sans-serif";

/** width of a number drawn with every digit in a cell of the same width */
function numWidth(ctx: CanvasRenderingContext2D, s: string): number {
  const d = ctx.measureText("0").width;
  let w = 0;
  for (const ch of s) w += ch >= "0" && ch <= "9" ? d : ctx.measureText(ch).width;
  return w;
}
/** draw a number so its digits do not jiggle as they change (each sits centred in an equal cell) */
function drawNum(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, align: "left" | "right" = "left"): number {
  const w = numWidth(ctx, s), d = ctx.measureText("0").width;
  const keep = ctx.textAlign;
  ctx.textAlign = "left";
  let cx = align === "right" ? x - w : x;
  for (const ch of s) {
    const cw = ctx.measureText(ch).width;
    if (ch >= "0" && ch <= "9") { ctx.fillText(ch, cx + (d - cw) / 2, y); cx += d; } else { ctx.fillText(ch, cx, y); cx += cw; }
  }
  ctx.textAlign = keep;
  return w;
}
/** the room a value takes (font already set): its reserved slot when it has one, else its own width */
const slotWidth = (ctx: CanvasRenderingContext2D, v: { value: string; slot?: string }) => (v.slot ? numWidth(ctx, v.slot) : numWidth(ctx, v.value));
/** the unit's room: its own, or the one being kept for it */
const unitOf = (v: { unit: string; unitSlot?: string }) => v.unit || v.unitSlot || "";
/** draw a value in its slot (font already set at `px`). Text wider than the slot, like "no data", is
 *  drawn smaller so it still fits and nothing around it moves. Returns the slot's width. */
function drawValue(ctx: CanvasRenderingContext2D, v: { value: string; slot?: string }, x: number, y: number, px: number, align: "left" | "right" = "left", spare = 0): number {
  const w = slotWidth(ctx, v), own = numWidth(ctx, v.value);
  if (own > w + 0.5) {
    // `spare` is room after the slot that is free too (an unused unit)
    const font = ctx.font, k = Math.min(1, (w + spare) / own);
    ctx.font = font.replace(/[\d.]+px/, `${px * k}px`);
    drawNum(ctx, v.value, x + w + spare, y, "right");
    ctx.font = font;
  } else drawNum(ctx, v.value, align === "right" ? x + w : x, y, align);
  return w;
}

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

/**
 * The rocket seen from behind: body tube, four fins (one marked), turning with the roll angle.
 * The orange sweep behind the marked fin is the last quarter second of roll, so a fast roll shows a long tail.
 */
export function drawRollDial(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, deg: number, rate: number | null, u: number) {
  const a0 = ((deg - 90) * Math.PI) / 180; // 0° points up
  ctx.save();
  ctx.lineCap = "round";
  // fixed ring with a tick at the top
  ctx.strokeStyle = "rgba(242,245,250,0.35)"; ctx.lineWidth = 1.5 * u;
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy - r - 5 * u); ctx.stroke();
  // sweep: where the marked fin was a quarter second ago
  if (rate !== null && Number.isFinite(rate) && Math.abs(rate) > 4) {
    const sweep = (Math.max(-300, Math.min(300, rate * 0.25)) * Math.PI) / 180;
    ctx.strokeStyle = "rgba(167,139,250,0.55)"; ctx.lineWidth = 4 * u;
    ctx.beginPath(); ctx.arc(cx, cy, r, a0 - sweep, a0, sweep < 0); ctx.stroke();
  }
  // body tube and fins
  const rb = r * 0.38;
  for (let k = 0; k < 4; k++) {
    const a = a0 + (k * Math.PI) / 2;
    ctx.strokeStyle = k === 0 ? SIGNAL : INK; ctx.lineWidth = (k === 0 ? 4 : 2.5) * u;
    ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * rb, cy + Math.sin(a) * rb); ctx.lineTo(cx + Math.cos(a) * r * 0.92, cy + Math.sin(a) * r * 0.92); ctx.stroke();
  }
  ctx.strokeStyle = INK; ctx.lineWidth = 2.5 * u;
  ctx.beginPath(); ctx.arc(cx, cy, rb, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}

/** draw the overlay onto a W x H picture (the video frame is already there, or the canvas is clear) */
export function drawHud(ctx: CanvasRenderingContext2D, W: number, H: number, f: HudFrame, o: HudOptions) {
  // one unit is a pixel on a 1280-wide picture, scaled by the chosen size; small pictures keep it readable
  const u = Math.max(W / 1280, 0.42) * SIZE[o.size];
  const pad = 14 * u, m = Math.max(8, W * 0.018);
  const rows = HUD_ITEMS.filter((it) => o.items[it.key] && f.values[it.key]).map((it) => ({ key: it.key, label: it.label, ...f.values[it.key]! }));
  const dial = f.roll && Number.isFinite(f.roll.deg) ? f.roll : null;
  const dialR = 21 * u, dialW = dialR * 2 + 12 * u;
  ctx.save();
  ctx.textBaseline = "alphabetic";
  const valueFont = `600 ${30 * u}px ${FONT}`, labelFont = `500 ${15 * u}px ${FONT}`, unitFont = `500 ${17 * u}px ${FONT}`, headFont = `600 ${20 * u}px ${FONT}`;
  const head = o.clock ? `${f.phase}   ${f.time}` : "";

  if (o.layout === "minimal") {
    drawMinimal(ctx, W, H, f, o, rows, dial, u);
    ctx.restore();
    return;
  }
  if (o.layout === "corner") {
    const rowH = 52 * u, headH = head ? 34 * u : 0;
    if (rows.length || head) {
      ctx.font = valueFont;
      let w = 0;
      for (const r of rows) {
        ctx.font = valueFont; const vw = slotWidth(ctx, r);
        ctx.font = unitFont; w = Math.max(w, vw + 6 * u + ctx.measureText(unitOf(r)).width);
        ctx.font = labelFont; w = Math.max(w, ctx.measureText(r.label).width);
        if (r.key === "roll" && dial) w = Math.max(w, vw + 6 * u + ctx.measureText(unitOf(r)).width + dialW);
      }
      if (head) { ctx.font = headFont; w = Math.max(w, ctx.measureText(head).width); }
      const bw = w + pad * 2, bh = headH + rows.length * rowH + pad * 1.4;
      plate(ctx, m, m, bw, bh, 10 * u);
      let y = m + pad * 0.7;
      if (head) { ctx.font = headFont; ctx.fillStyle = SIGNAL; ctx.fillText(head, m + pad, y + 20 * u); y += headH; }
      for (const r of rows) {
        ctx.font = labelFont; ctx.fillStyle = DIM; ctx.fillText(r.label, m + pad, y + 15 * u);
        ctx.font = valueFont; ctx.fillStyle = INK;
        const vw = drawValue(ctx, r, m + pad, y + 45 * u, 30 * u, "right");
        ctx.font = unitFont; ctx.fillStyle = DIM; ctx.fillText(r.unit, m + pad + vw + 6 * u, y + 45 * u);
        if (r.key === "roll" && dial) drawRollDial(ctx, m + bw - pad - dialR, y + 28 * u, dialR, dial.deg, dial.rate, u);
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
      ctx.fillStyle = INK; drawNum(ctx, f.time, x, y0 + 60 * u);
      x += Math.max(ctx.measureText(f.phase).width, ctx.measureText(f.time).width) + 28 * u;
    }
    const traceW = o.trace && f.trace ? Math.min(W * 0.22, 260 * u) : 0;
    const room = W - m - traceW - (traceW ? 20 * u : 0) - x;
    const hasDial = !!dial && rows.some((r) => r.key === "roll");
    const colW = rows.length ? Math.min(190 * u, (room - (hasDial ? dialW : 0)) / rows.length) : 0;
    for (const r of rows) {
      if (r.key === "roll" && dial) { drawRollDial(ctx, x + dialR, y0 + bh / 2 + 2 * u, dialR, dial.deg, dial.rate, u); x += dialW; }
      ctx.font = labelFont; ctx.fillStyle = DIM; ctx.fillText(r.label, x, y0 + 24 * u, colW - 8 * u);
      ctx.font = valueFont; ctx.fillStyle = INK;
      const vw = drawValue(ctx, r, x, y0 + 60 * u, 30 * u, "right");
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

const SHORT: Record<HudItem, string> = { alt: "ALT", vel: "VEL", acc: "ACC", roll: "ROLL", tilt: "TILT" };

/** no boxes: thin numbers along the bottom over a soft fade, a hairline timeline with event ticks */
function drawMinimal(
  ctx: CanvasRenderingContext2D, W: number, H: number, f: HudFrame, o: HudOptions,
  rows: { key: HudItem; label: string; value: string; unit: string; slot?: string }[], dial: { deg: number; rate: number | null } | null, u0: number,
) {
  const m = Math.max(10, W * 0.036);
  const timeline = o.trace && !!f.trace && f.trace.t1 > f.trace.t0;
  const measure = (u: number) => {
    const gap = 34 * u, r = 20 * u;
    let w = 0;
    for (const it of rows) {
      ctx.font = `300 ${42 * u}px ${FONT}`; const vw = slotWidth(ctx, it);
      ctx.font = `400 ${15 * u}px ${FONT}`; const uw = unitOf(it) ? ctx.measureText(unitOf(it)).width + 6 * u : 0;
      w += vw + uw + gap + (it.key === "roll" && dial ? r * 2 + 12 * u : 0);
    }
    let cw = 0;
    if (o.clock) { ctx.font = `300 ${42 * u}px ${FONT}`; cw = numWidth(ctx, f.time); }
    return { w, cw };
  };
  // shrink to fit a narrow picture
  let u = u0;
  const fit = measure(u), room = W - m * 2;
  if (fit.w + fit.cw > room) u *= room / (fit.w + fit.cw);
  // with event names the timeline moves up to leave a line for them underneath
  const named = timeline && o.flash && !!f.marks?.length;
  const base = H - (named ? 56 : timeline ? 40 : 26) * u, labelY = base - 44 * u;
  const fade = ctx.createLinearGradient(0, base - 120 * u, 0, H);
  fade.addColorStop(0, "rgba(0,0,0,0)"); fade.addColorStop(1, "rgba(0,0,0,0.6)");
  ctx.fillStyle = fade; ctx.fillRect(0, base - 120 * u, W, H - (base - 120 * u));
  ctx.shadowColor = "rgba(0,0,0,0.7)"; ctx.shadowBlur = 8 * u; ctx.shadowOffsetY = 1;
  let x = m;
  for (const it of rows) {
    ctx.font = `500 ${12.5 * u}px ${FONT}`; ctx.fillStyle = DIM; ctx.fillText(SHORT[it.key], x, labelY);
    // the number sits at the right of its reserved slot, hard against its unit, so neither it nor
    // anything after it moves when a digit comes or goes
    ctx.font = `300 ${42 * u}px ${FONT}`; ctx.fillStyle = INK;
    ctx.font = `400 ${15 * u}px ${FONT}`;
    const uw = unitOf(it) ? ctx.measureText(unitOf(it)).width + 6 * u : 0;
    ctx.font = `300 ${42 * u}px ${FONT}`;
    let w = drawValue(ctx, it, x, base, 42 * u, "right", it.unit ? 0 : uw);
    if (it.unit) { ctx.font = `400 ${15 * u}px ${FONT}`; ctx.fillStyle = DIM; ctx.fillText(it.unit, x + w + 6 * u, base); }
    w += uw;
    x += w;
    if (it.key === "roll" && dial) { const r = 20 * u; drawRollDial(ctx, x + 12 * u + r, base - 20 * u, r, dial.deg, dial.rate, u * 0.75); x += r * 2 + 12 * u; }
    x += 34 * u;
  }
  if (o.clock) {
    ctx.textAlign = "right";
    ctx.font = `600 ${12.5 * u}px ${FONT}`; ctx.fillStyle = SIGNAL; ctx.fillText(f.phase.toUpperCase(), W - m, labelY);
    ctx.font = `300 ${42 * u}px ${FONT}`; ctx.fillStyle = INK; drawNum(ctx, f.time, W - m, base, "right");
    ctx.textAlign = "left";
  }
  ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
  if (timeline) {
    const tr = f.trace!, y = H - (named ? 34 : 18) * u, w = W - m * 2;
    const p = Math.max(0, Math.min(1, (tr.now - tr.t0) / (tr.t1 - tr.t0)));
    ctx.fillStyle = "rgba(242,245,250,0.3)"; ctx.fillRect(m, y, w, 2 * u);
    ctx.fillStyle = SIGNAL; ctx.fillRect(m, y - u, w * p, 4 * u);
    // events sit on the line where they happen: a tick, and the name under it. Reached ones are
    // bright, the one that just happened is in the signal colour, the ones ahead are dim.
    ctx.font = `600 ${11 * u}px ${FONT}`;
    let lastRight = -Infinity;
    for (const mk of f.marks ?? []) {
      const q = (mk.t - tr.t0) / (tr.t1 - tr.t0);
      if (q < -0.001 || q > 1.001) continue;
      const x = m + w * Math.max(0, Math.min(1, q));
      const reached = tr.now >= mk.t, fresh = reached && tr.now - mk.t < 1.6;
      ctx.fillStyle = reached ? INK : "rgba(242,245,250,0.45)";
      ctx.fillRect(x - u, y - 5 * u, 2 * u, 12 * u);
      if (!named) continue;
      const txt = mk.label.toUpperCase(), tw = ctx.measureText(txt).width;
      // keep the name inside the picture and clear of the one before it
      const left = Math.max(m, Math.min(m + w - tw, x - tw / 2));
      if (left < lastRight + 10 * u) continue;
      ctx.fillStyle = fresh ? SIGNAL : reached ? INK : "rgba(242,245,250,0.5)";
      ctx.shadowColor = "rgba(0,0,0,0.7)"; ctx.shadowBlur = 6 * u;
      ctx.fillText(txt, left, y + 24 * u);
      ctx.shadowColor = "transparent"; ctx.shadowBlur = 0;
      lastRight = left + tw;
    }
  }
}

/** where the picture sits inside a video element that letterboxes it (object-fit: contain) */
export function containRect(boxW: number, boxH: number, vidW: number, vidH: number): { x: number; y: number; w: number; h: number } {
  if (!(vidW > 0 && vidH > 0 && boxW > 0 && boxH > 0)) return { x: 0, y: 0, w: boxW, h: boxH };
  const k = Math.min(boxW / vidW, boxH / vidH);
  const w = vidW * k, h = vidH * k;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}
