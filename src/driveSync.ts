// Two-way sync between the browser library (IndexedDB) and the flight log folder in Google Drive.
//
// Drive layout, one folder per saved flight or sim:
//   DRACO Flight Log/
//     2026-12-06 Subscale/            folder appProperties: dcId (entry id), dcRev (entry revision)
//       entry.json                    name, date, notes, vehicle, motor, tags, stats, marks, recovery...
//       <the original files>          Blue Raven CSVs, GPS log, Easy Mini .eeprom, settings .xlsx, sims
//
// The browser library stays the working copy (so everything still works offline); Drive is the shared,
// lasting copy. Each entry carries a revision (when it last changed) and the revision it last synced at,
// which tells a local change apart from a change made on another device. If both changed, the newer wins.

import { strFromU8, strToU8 } from "fflate";
import {
  TRASH_DAYS, allEntries, clearTombstone, needsUpload, putEntryAsIs, revOf, tombstones,
  type LibraryEntry, type StoredFile,
} from "./library";
import { ROOT_FOLDER } from "./driveConfig";
import * as G from "./drive";

/** the Drive calls sync needs; tests swap in an in-memory fake */
export interface DriveApi {
  findOrCreateRoot(): Promise<string>;
  listFolders(root: string): Promise<{ id: string; name: string; dcId?: string; dcRev?: string }[]>;
  listFiles(folder: string): Promise<{ id: string; name: string }[]>;
  /** new flight folder, tagged with the entry id right away so a cut-short upload is found again */
  createFolder(root: string, name: string, dcId: string): Promise<string>;
  setFolder(id: string, name: string, dcId: string, dcRev: string): Promise<void>;
  trashFolder(id: string): Promise<void>;
  put(folder: string, name: string, data: Blob, existingId?: string): Promise<void>;
  get(fileId: string): Promise<ArrayBuffer>;
  deleteFile(id: string): Promise<void>;
}

const ROOT_KEY = "dc.driveRoot";
export const realDrive: DriveApi = {
  async findOrCreateRoot() {
    const known = localStorage.getItem(ROOT_KEY);
    if (known) {
      try { const f = await G.api<{ id: string; trashed: boolean }>(`files/${known}?fields=id,trashed`); if (!f.trashed) return known; } catch (e) { if (e instanceof G.NeedsSignIn) throw e; }
    }
    const hit = await G.list(`name = ${G.qStr(ROOT_FOLDER)} and mimeType = '${G.FOLDER}' and 'root' in parents and trashed = false`);
    const id = hit[0]?.id ?? (await G.createFolder(ROOT_FOLDER)).id;
    localStorage.setItem(ROOT_KEY, id);
    return id;
  },
  async listFolders(root) {
    const fs = await G.list(`${G.qStr(root)} in parents and mimeType = '${G.FOLDER}' and trashed = false`);
    return fs.map((f) => ({ id: f.id, name: f.name, dcId: f.appProperties?.dcId, dcRev: f.appProperties?.dcRev }));
  },
  async listFiles(folder) {
    return G.list(`${G.qStr(folder)} in parents and trashed = false`, "id,name");
  },
  async createFolder(root, name, dcId) { return (await G.createFolder(name, root, { dcId })).id; },
  async setFolder(id, name, dcId, dcRev) { await G.updateMeta(id, { name, appProperties: { dcId, dcRev } }); },
  async trashFolder(id) { await G.updateMeta(id, { trashed: true }); },
  async put(folder, name, data, existingId) { await G.upload(data, name, folder, existingId); },
  get: (id) => G.download(id),
  async deleteFile(id) { await G.updateMeta(id, { trashed: true }); },
};

/** folder name people see in Drive: date first so the folder sorts by flight date */
export function folderName(e: LibraryEntry) {
  const n = `${e.date || "undated"} ${e.kind === "sim" ? "Sim - " : ""}${e.name}`.replace(/[/\\]/g, "-").trim();
  return n.slice(0, 120);
}

const ENTRY_JSON = "entry.json";
const isBinary = (name: string) => /\.xlsx$/i.test(name);
const blobOf = (f: StoredFile) => new Blob([f.buffer ? new Uint8Array(f.buffer) : strToU8(f.text ?? "")], { type: isBinary(f.name) ? "application/octet-stream" : "text/plain" });

export interface SyncResult { uploaded: number; downloaded: number; removed: number; errors: string[] }
export type Progress = (done: number, total: number, what: string) => void;

export async function syncLibrary(drive: DriveApi = realDrive, progress: Progress = () => undefined, now = Date.now()): Promise<SyncResult> {
  const out: SyncResult = { uploaded: 0, downloaded: 0, removed: 0, errors: [] };
  const root = await drive.findOrCreateRoot();
  const remote = await drive.listFolders(root);
  const byId = new Map(remote.filter((r) => r.dcId).map((r) => [r.dcId!, r]));
  const local = await allEntries();
  const localIds = new Set(local.map((e) => e.id));
  const tomb = new Set(tombstones());

  type Job = { what: string; run: () => Promise<void> };
  const jobs: Job[] = [];

  for (const e of local) {
    const r = byId.get(e.id);
    const rev = revOf(e);
    if (!r) { jobs.push({ what: `Uploading ${e.name}`, run: async () => { await uploadEntry(drive, root, e); out.uploaded++; } }); continue; }
    if (r.dcRev === rev) { if (e.driveRev !== rev) await putEntryAsIs({ ...e, driveRev: rev }); continue; }
    const localChanged = needsUpload(e);
    const remoteChanged = r.dcRev !== e.driveRev;
    // both changed (edited on two devices before syncing): the newer revision wins
    const pushUp = localChanged && (!remoteChanged || rev > (r.dcRev ?? ""));
    if (pushUp) jobs.push({ what: `Uploading ${e.name}`, run: async () => { await uploadEntry(drive, root, e, r.id); out.uploaded++; } });
    else jobs.push({ what: `Downloading ${r.name}`, run: async () => { if (await downloadEntry(drive, r.id, r.dcRev ?? "", now)) out.downloaded++; } });
  }
  for (const r of remote) {
    if (!r.dcId || localIds.has(r.dcId)) continue;
    if (!r.dcRev && !tomb.has(r.dcId)) continue; // another device is still uploading it (or was cut short)
    if (tomb.has(r.dcId)) {
      jobs.push({ what: `Removing ${r.name}`, run: async () => { await drive.trashFolder(r.id); clearTombstone(r.dcId!); out.removed++; } });
    } else {
      jobs.push({ what: `Downloading ${r.name}`, run: async () => { if (await downloadEntry(drive, r.id, r.dcRev ?? "", now)) out.downloaded++; } });
    }
  }
  // tombstones whose folder is already gone from Drive
  for (const id of tomb) if (!byId.has(id)) clearTombstone(id);

  for (let i = 0; i < jobs.length; i++) {
    progress(i, jobs.length, jobs[i].what);
    try { await jobs[i].run(); } catch (err) {
      if (err instanceof G.NeedsSignIn) throw err;
      out.errors.push(`${jobs[i].what}: ${(err as Error).message}`);
    }
  }
  progress(jobs.length, jobs.length, "");
  return out;
}

async function uploadEntry(drive: DriveApi, root: string, e: LibraryEntry, folderId?: string) {
  const id = folderId ?? (await drive.createFolder(root, folderName(e), e.id));
  const existing = await drive.listFiles(id);
  const have = new Map(existing.map((f) => [f.name, f.id]));
  // the original logs never change once saved, so only new ones are sent
  for (const f of e.files) if (!have.has(f.name)) await drive.put(id, f.name, blobOf(f));
  const { files, driveRev: _d, ...meta } = e;
  const json = JSON.stringify({ ...meta, fileNames: files.map((f) => f.name) }, null, 2);
  await drive.put(id, ENTRY_JSON, new Blob([json], { type: "application/json" }), have.get(ENTRY_JSON));
  const keep = new Set([...files.map((f) => f.name), ENTRY_JSON]);
  for (const f of existing) if (!keep.has(f.name)) await drive.deleteFile(f.id);
  // the revision goes on last, so an upload cut short is simply sent again next time
  await drive.setFolder(id, folderName(e), e.id, revOf(e));
  await putEntryAsIs({ ...e, driveRev: revOf(e) });
}

/** returns false when the Drive copy is an old trashed entry that is not worth bringing back */
async function downloadEntry(drive: DriveApi, folderId: string, rev: string, now: number): Promise<boolean> {
  const files = await drive.listFiles(folderId);
  const ej = files.find((f) => f.name === ENTRY_JSON);
  if (!ej) throw new Error("entry.json is missing");
  const meta = JSON.parse(strFromU8(new Uint8Array(await drive.get(ej.id)))) as Omit<LibraryEntry, "files"> & { fileNames: string[] };
  if (meta.deletedAt && now - Date.parse(meta.deletedAt) > TRASH_DAYS * 86_400_000) return false;
  const stored: StoredFile[] = [];
  for (const name of meta.fileNames) {
    const f = files.find((x) => x.name === name);
    if (!f) continue;
    const buf = await drive.get(f.id);
    stored.push(isBinary(name) ? { name, buffer: buf } : { name, text: strFromU8(new Uint8Array(buf)) });
  }
  const { fileNames: _f, ...rest } = meta;
  const r = rev || revOf(rest as LibraryEntry);
  await putEntryAsIs({ ...rest, files: stored, updatedAt: r, driveRev: r });
  return true;
}
