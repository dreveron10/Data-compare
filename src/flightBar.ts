// The flight bar: which flight is open, and which data sources it has a file from.
// Pure helpers and markup; main.ts fills in the flight and handles the taps.

import { identifyText } from "./parsers/blueRaven";
import { isGpsLog, isGpsSummary } from "./parsers/featherweightGps";
import { isOpenRocket } from "./parsers/openRocket";
import { isAltosEeprom } from "./parsers/altosEeprom";
import { escapeHtml } from "./ui";

export type SourceKey = "hr" | "lr" | "summary" | "settings" | "gps" | "easymini" | "sim" | "other";
export type FileKind = SourceKey | "gps-summary" | "unknown";

export interface BarFile { name: string; text?: string; buffer?: ArrayBuffer }

/** which source a file belongs to, from its contents (names are only used for the workbook) */
export function fileKind(f: BarFile): FileKind {
  if (f.buffer && /\.xlsx$/i.test(f.name)) return "settings";
  const text = f.text ?? "";
  if (!text) return "unknown";
  if (isAltosEeprom(text)) return "easymini";
  if (isGpsLog(text)) return "gps";
  if (isGpsSummary(text)) return "gps-summary";
  if (isOpenRocket(text)) return "sim";
  const k = identifyText(text);
  return k === "unknown" ? "unknown" : k;
}

export interface SourceMark {
  key: SourceKey;
  /** short name on the marker, e.g. "High-rate" */
  label: string;
  /** full name in the detail line, e.g. "Blue Raven high-rate log" */
  full: string;
  group: "Blue Raven" | "";
  has: boolean;
  /** file names behind it */
  files: string[];
  /** what was read, when loaded */
  detail: string;
  /** what the flight lacks without it, when missing */
  missing: string;
  /** what to pick to add it */
  pick: string;
}

export const SOURCE_ORDER: { key: SourceKey; label: string; full: string; group: SourceMark["group"]; missing: string; pick: string }[] = [
  { key: "hr", label: "High-rate", full: "Blue Raven high-rate log", group: "Blue Raven", missing: "No tilt, roll, 3D attitude or detailed acceleration. Altitude and events still work from the low-rate log.", pick: "the *_HR_*.csv file" },
  { key: "lr", label: "Low-rate", full: "Blue Raven low-rate log", group: "Blue Raven", missing: "This is the one file a flight cannot open without.", pick: "the *_LR_*.csv file" },
  { key: "summary", label: "Summary", full: "Blue Raven flight summary", group: "Blue Raven", missing: "No flight number or rocket name, and the Blue Raven's own maximums are not cross-checked.", pick: "the *_summary_*.csv file" },
  { key: "settings", label: "Settings", full: "Blue Raven deploy settings", group: "Blue Raven", missing: "The channel rules are not checked against what fired.", pick: "the BR_deploy_settings_*.xlsx file" },
  { key: "gps", label: "GPS", full: "Featherweight GPS log", group: "", missing: "No ground track, drift, wind estimate, landing position or GPS height.", pick: "the GPSTrk*.csv file (and its summary)" },
  { key: "easymini", label: "Easy Mini", full: "Easy Mini log", group: "", missing: "No second altimeter to check apogee and charge timing against.", pick: "the .eeprom file from AltosUI or AltosDroid" },
  { key: "sim", label: "OpenRocket sim", full: "OpenRocket simulation", group: "", missing: "No predicted against flown comparison.", pick: "a simulation CSV exported from OpenRocket" },
];

export interface BarInput {
  name: string;
  state: "saved" | "sample" | "unsaved";
  facts: string[];
  sources: SourceMark[];
}

const STATE_TEXT: Record<BarInput["state"], [string, string]> = {
  saved: ["Saved", "This flight is in your library on this device"],
  sample: ["Sample", "A built-in example flight, not one of yours"],
  unsaved: ["Not saved", "Opened from files. Use Save flight to keep it in your library"],
};

const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function chip(s: SourceMark, open: string | null): string {
  return `<button type="button" class="fb-chip ${s.has ? "has" : "miss"}" data-fb="${s.key}" aria-expanded="${open === s.key}" title="${escapeHtml(s.full)}: ${s.has ? "loaded" : "no file"}"><i class="fb-dot">${s.has ? CHECK : ""}</i>${escapeHtml(s.label)}<span class="sr-only">${s.group ? `, ${s.group}` : ""}: ${s.has ? "loaded" : "no file"}</span></button>`;
}

export function flightBarHtml(b: BarInput, open: string | null): string {
  const [stText, stTitle] = STATE_TEXT[b.state];
  const br = b.sources.filter((s) => s.group === "Blue Raven");
  const rest = b.sources.filter((s) => s.group !== "Blue Raven");
  const have = b.sources.filter((s) => s.has).length;
  const o = b.sources.find((s) => s.key === open);
  const detail = o
    ? `<div class="fb-detail ${o.has ? "has" : "miss"}" id="fb-detail">
        <div class="fb-detail-text">
          <p><b>${escapeHtml(o.full)}</b> <span class="fb-detail-state">${o.has ? "loaded" : "no file"}</span></p>
          ${o.has
            ? `${o.detail ? `<p>${escapeHtml(o.detail)}</p>` : ""}${o.files.length ? `<p class="muted small fb-files">${o.files.map(escapeHtml).join("<br>")}</p>` : ""}`
            : `<p>${escapeHtml(o.missing)}</p><p class="muted small">To add it, pick ${escapeHtml(o.pick)}.</p>`}
        </div>
        <div class="fb-detail-acts">
          ${o.key === "lr" && o.has ? "" : `<button type="button" class="btn small-btn" data-fb-add="${o.key}">${o.has ? (o.key === "sim" ? "Add another" : "Replace file") : "Add file"}</button>`}
          <button type="button" class="btn small-btn" data-fb-close>Close</button>
        </div>
      </div>`
    : "";
  return `
    <div class="fb-id">
      <div class="fb-title">
        <h2 class="fb-name" id="fb-name">${escapeHtml(b.name)}</h2>
        <span class="fb-state ${b.state}" title="${stTitle}">${stText}</span>
      </div>
      <p class="fb-facts">${b.facts.map((f) => `<span>${escapeHtml(f)}</span>`).join("")}</p>
    </div>
    <div class="fb-data">
      <p class="fb-count" id="fb-count">${have} of ${b.sources.length} data sources loaded</p>
      <div class="fb-src" role="group" aria-labelledby="fb-count">
        <div class="fb-group"><span class="fb-glabel" aria-hidden="true">Blue Raven</span>${br.map((s) => chip(s, open)).join("")}</div>
        <div class="fb-group">${rest.map((s) => chip(s, open)).join("")}</div>
      </div>
    </div>
    ${detail}`;
}

/** "9:37 AM" from seconds since midnight */
export function clockText(secOfDay: number): string {
  const d = new Date(2000, 0, 1, 0, 0, Math.round(secOfDay));
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** files to keep when new ones replace the same kind (a second high-rate log replaces the first) */
export function mergeFiles<T extends BarFile>(old: T[], added: T[]): T[] {
  const kinds = new Set<FileKind>(added.map(fileKind).filter((k) => k !== "unknown" && k !== "sim"));
  return [...old.filter((f) => !kinds.has(fileKind(f))), ...added];
}
