// Open a whole folder: pick out the flight data files, split them into flights by their clocks,
// and find a flight video if there is one.

import { identifyText } from "./parsers/blueRaven";
import { isGpsLog, isGpsSummary } from "./parsers/featherweightGps";
import { isAltosEeprom } from "./parsers/altosEeprom";

export type InFile = { name: string; text?: string; buffer?: ArrayBuffer };
export interface FlightGroup {
  /** launch time on this device's clock (ms), or null when no file carries a clock */
  t: number | null;
  files: InFile[];
  /** short list of what is in it, e.g. "Blue Raven HR, LR, summary · GPS" */
  what: string;
}

const DATA = /\.(csv|xlsx|eeprom|zip)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const MAX_DATA = 80 * 1048576; // a 500 Hz Blue Raven log is ~10 MB; anything far bigger is not a log

/** split picked files into data files worth reading, videos, and skipped ones */
export function sortFolder(files: File[]): { data: File[]; videos: File[]; skipped: number } {
  const data: File[] = [], videos: File[] = [];
  let skipped = 0;
  for (const f of files) {
    const path = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    if (/(^|\/)(\.|__MACOSX)/.test(path)) { skipped++; continue; } // hidden and macOS resource files
    if (VIDEO.test(f.name)) videos.push(f);
    else if (DATA.test(f.name) && f.size <= MAX_DATA) data.push(f);
    else skipped++;
  }
  return { data, videos, skipped };
}

/** every file inside dropped folders (drag and drop gives entries, not files) */
export async function filesFromDrop(dt: DataTransfer): Promise<File[] | null> {
  const entries = Array.from(dt.items ?? []).map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.some((e) => e.isDirectory)) return null; // plain files: the normal path handles them
  const out: File[] = [];
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      out.push(await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      // readEntries returns at most ~100 at a time: keep reading until it returns none
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const firstLines = (text: string, n: number) => text.slice(0, 4000).split(/\r?\n/).slice(0, n);

/** the launch or log-start time a file carries, and what kind of file it is */
export function clockOf(f: InFile): { kind: string; t: number | null } {
  if (/\.xlsx$/i.test(f.name)) return { kind: "settings", t: null };
  if (/\.zip$/i.test(f.name)) return { kind: "zip", t: null };
  const text = f.text ?? "";
  if (isAltosEeprom(text)) return { kind: "easymini", t: null }; // the Easy Mini has no clock
  // the GPS UTC text columns; its UNIXTIME column was seen shifted by the time zone, so it is not used
  const gpsUtc = (s: string | undefined) => {
    const m = s?.match(/(\w{3}) (\d\d) (\d{4}) (\d+):(\d+):([\d.]+)/);
    const mo = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
    const t = m && mo >= 0 ? Date.UTC(+m[3], mo, +m[2], +m[4], +m[5], parseFloat(m[6])) : NaN;
    return Number.isFinite(t) ? t : null;
  };
  if (isGpsLog(text)) return { kind: "gps", t: gpsUtc(firstLines(text, 2)[1]?.split(",")[0]) };
  if (isGpsSummary(text)) return { kind: "gps", t: gpsUtc(text.match(/Launch time UTC,([^\r\n]+)/)?.[1]) };
  const kind = identifyText(text);
  if (kind === "hr" || kind === "lr") {
    // Year,Month,Day,Time on the logger clock (local time)
    const c = firstLines(text, 2)[1]?.split(",") ?? [];
    const [h, mi, s] = (c[3] ?? "").split(":").map(parseFloat);
    const t = new Date(+c[0], +c[1] - 1, +c[2], h, mi, s).getTime();
    return { kind: `br-${kind}`, t: Number.isFinite(t) ? t : null };
  }
  if (kind === "summary") {
    const d = text.match(/Launch date,(\d\d)-(\w{3})-(\d\d)/), tm = text.match(/Launch time,(\d+):(\d+):([\d.]+)/);
    const mo = d ? MONTHS.indexOf(d[2].toLowerCase()) : -1;
    const t = d && tm && mo >= 0 ? new Date(2000 + +d[3], mo, +d[1], +tm[1], +tm[2], parseFloat(tm[3])).getTime() : NaN;
    return { kind: "br-summary", t: Number.isFinite(t) ? t : null };
  }
  return { kind: "unknown", t: null };
}

const LABEL: Record<string, string> = { "br-hr": "HR", "br-lr": "LR", "br-summary": "summary", gps: "GPS", easymini: "Easy Mini", settings: "settings" };
function describe(kinds: string[]) {
  const br = ["br-hr", "br-lr", "br-summary"].filter((k) => kinds.includes(k)).map((k) => LABEL[k]);
  const parts = [br.length ? `Blue Raven ${br.join(", ")}` : "", ...["gps", "easymini", "settings"].filter((k) => kinds.includes(k)).map((k) => LABEL[k])];
  return parts.filter(Boolean).join(" · ");
}

/** cluster files of one device family by its own clock */
function cluster<T extends { t: number | null }>(xs: T[], gapMs: number): { t: number; items: T[] }[] {
  const out: { t: number; items: T[] }[] = [];
  for (const x of xs.filter((v) => v.t !== null).sort((a, b) => a.t! - b.t!)) {
    const g = out[out.length - 1];
    if (g && x.t! - g.items[g.items.length - 1].t! <= gapMs) g.items.push(x);
    else out.push({ t: x.t!, items: [x] });
  }
  return out;
}

/**
 * Split files into flights. The Blue Raven clock is often not set (one sample flight is two days off
 * from its GPS), so Blue Raven and GPS files are each grouped by their own clock (files within
 * 20 minutes belong together) and then paired: in time order when there are as many of each, otherwise
 * each GPS flight with the nearest Blue Raven flight.
 * Files without a clock (deploy settings, Easy Mini) go with the flight when there is only one; with
 * several flights the settings go with each Blue Raven flight and Easy Mini logs are left out
 * (returned in `unplaced`), since nothing tells which flight they belong to.
 */
export function groupFlights(files: InFile[], gapMs = 20 * 60_000): { groups: FlightGroup[]; unplaced: InFile[] } {
  const tagged = files.map((f) => ({ f, ...clockOf(f) }));
  const br = cluster(tagged.filter((x) => x.kind.startsWith("br-")), gapMs);
  const gps = cluster(tagged.filter((x) => x.kind === "gps"), gapMs);
  const untimed = tagged.filter((x) => x.t === null && x.kind !== "unknown" && x.kind !== "zip");
  const unknown = tagged.filter((x) => x.kind === "unknown").map((x) => x.f);
  type Item = (typeof tagged)[number];
  const flights: { t: number; items: Item[] }[] = [];
  if (br.length === gps.length || gps.length === 0 || br.length === 0) {
    const n = Math.max(br.length, gps.length);
    for (let i = 0; i < n; i++) {
      const b = br[i], g = gps[i];
      flights.push({ t: g?.t ?? b!.t, items: [...(b?.items ?? []), ...(g?.items ?? [])] });
    }
  } else {
    // counts differ: each GPS flight joins the Blue Raven flight nearest in time, unless two GPS
    // flights want the same one; anything left over is offered on its own rather than guessed
    const want = gps.map((g) => br.reduce((bi, b, i) => (Math.abs(b.t - g.t) < Math.abs(br[bi].t - g.t) ? i : bi), 0));
    const used = new Set<number>();
    gps.forEach((g, k) => {
      const i = want[k];
      if (want.filter((w) => w === i).length === 1) { flights.push({ t: g.t, items: [...br[i].items, ...g.items] }); used.add(i); }
      else flights.push(g);
    });
    br.forEach((b, i) => { if (!used.has(i)) flights.push(b); });
  }
  const make = (t: number | null, items: Item[]): FlightGroup => ({ t, files: items.map((x) => x.f), what: describe(items.map((x) => x.kind)) });
  if (flights.length <= 1) {
    const items = [...(flights[0]?.items ?? []), ...untimed];
    return { groups: items.length ? [make(flights[0]?.t ?? null, items)] : [], unplaced: unknown };
  }
  const settings = untimed.filter((x) => x.kind === "settings");
  return {
    groups: flights.sort((a, b) => b.t - a.t).map((g) => make(g.t, g.items.some((x) => x.kind.startsWith("br-")) ? [...g.items, ...settings] : g.items)),
    unplaced: [...untimed.filter((x) => x.kind !== "settings").map((x) => x.f), ...unknown],
  };
}
