import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";

// a localStorage for Node
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear(),
};

const { allEntries, deleteEntry, getEntry, putEntry, trashEntry, needsUpload, tombstones } = await import("../../src/library");
const { syncLibrary, folderName } = await import("../../src/driveSync");
import type { DriveApi } from "../../src/driveSync";
import type { LibraryEntry } from "../../src/library";

/** an in-memory Google Drive */
function fakeDrive() {
  let n = 0;
  const files = new Map<string, { name: string; parent: string; folder: boolean; data?: Uint8Array; dcId?: string; dcRev?: string; trashed?: boolean }>();
  const id = () => `f${++n}`;
  const api: DriveApi = {
    async findOrCreateRoot() {
      for (const [k, f] of files) if (f.folder && f.parent === "root" && !f.trashed) return k;
      const k = id(); files.set(k, { name: "DRACO Flight Log", parent: "root", folder: true }); return k;
    },
    async listFolders(root) {
      return [...files].filter(([, f]) => f.folder && f.parent === root && !f.trashed).map(([k, f]) => ({ id: k, name: f.name, dcId: f.dcId, dcRev: f.dcRev }));
    },
    async listFiles(folder) { return [...files].filter(([, f]) => f.parent === folder && !f.trashed).map(([k, f]) => ({ id: k, name: f.name })); },
    async createFolder(root, name, dcId) { const k = id(); files.set(k, { name, parent: root, folder: true, dcId }); return k; },
    async setFolder(k, name, dcId, dcRev) { Object.assign(files.get(k)!, { name, dcId, dcRev }); },
    async trashFolder(k) { files.get(k)!.trashed = true; },
    async put(folder, name, data, existing) {
      const bytes = new Uint8Array(await data.arrayBuffer());
      if (existing) files.get(existing)!.data = bytes; else files.set(id(), { name, parent: folder, folder: false, data: bytes });
    },
    async get(k) { const d = files.get(k)!.data!; return d.slice().buffer; },
    async deleteFile(k) { files.get(k)!.trashed = true; },
  };
  return { api, files };
}

const entry = (over: Partial<LibraryEntry> = {}): LibraryEntry => ({
  id: "e1", kind: "flight", name: "Subscale", date: "2026-12-06", notes: "", savedAt: "2026-12-06T20:00:00.000Z",
  stats: { apogee: 4180 }, files: [{ name: "BR_LR.csv", text: "a,b\n1,2\n" }, { name: "settings.xlsx", buffer: new Uint8Array([1, 2, 3]).buffer }],
  ...over,
});

async function wipeLocal() { for (const e of await allEntries()) await deleteEntry(e.id); mem.clear(); }

describe("Google Drive sync", () => {
  beforeEach(wipeLocal);

  it("uploads a new flight into its own folder, then has nothing left to do", async () => {
    const d = fakeDrive();
    await putEntry(entry());
    expect(needsUpload((await getEntry("e1"))!)).toBe(true);
    const r = await syncLibrary(d.api);
    expect(r).toMatchObject({ uploaded: 1, downloaded: 0, errors: [] });
    const folder = [...d.files.values()].find((f) => f.dcId === "e1")!;
    expect(folder.name).toBe(folderName(entry()));
    const names = [...d.files.values()].filter((f) => !f.folder).map((f) => f.name).sort();
    expect(names).toEqual(["BR_LR.csv", "entry.json", "settings.xlsx"]);
    expect(needsUpload((await getEntry("e1"))!)).toBe(false);
    expect(await syncLibrary(d.api)).toMatchObject({ uploaded: 0, downloaded: 0 });
  });

  it("brings a flight saved on another device into this browser, files intact", async () => {
    const d = fakeDrive();
    await putEntry(entry());
    await syncLibrary(d.api);
    await wipeLocal(); // a second device: empty library, same Drive
    const r = await syncLibrary(d.api);
    expect(r.downloaded).toBe(1);
    const e = (await getEntry("e1"))!;
    expect(e.name).toBe("Subscale");
    expect(e.files.find((f) => f.name === "BR_LR.csv")!.text).toBe("a,b\n1,2\n");
    expect([...new Uint8Array(e.files.find((f) => f.name === "settings.xlsx")!.buffer!)]).toEqual([1, 2, 3]);
    expect(needsUpload(e)).toBe(false);
  });

  it("sends an edit up and takes an edit made elsewhere", async () => {
    const d = fakeDrive();
    await putEntry(entry());
    await syncLibrary(d.api);
    await putEntry({ ...(await getEntry("e1"))!, notes: "edited here" });
    expect((await syncLibrary(d.api)).uploaded).toBe(1);
    // another device edits it: simulate by changing the Drive copy's entry.json and revision
    const folderId = [...d.files].find(([, f]) => f.dcId === "e1")![0];
    const ej = [...d.files].find(([, f]) => f.parent === folderId && f.name === "entry.json")!;
    const meta = JSON.parse(new TextDecoder().decode(ej[1].data));
    meta.notes = "edited on the phone";
    ej[1].data = new TextEncoder().encode(JSON.stringify(meta));
    d.files.get(folderId)!.dcRev = "2099-01-01T00:00:00.000Z";
    expect((await syncLibrary(d.api)).downloaded).toBe(1);
    expect((await getEntry("e1"))!.notes).toBe("edited on the phone");
  });

  it("trash syncs, and deleting for good removes the Drive copy too", async () => {
    const d = fakeDrive();
    await putEntry(entry());
    await syncLibrary(d.api);
    await trashEntry("e1");
    await syncLibrary(d.api);
    const folder = () => [...d.files.values()].find((f) => f.dcId === "e1")!;
    const ej = [...d.files.values()].find((f) => f.name === "entry.json" && !f.trashed)!;
    expect(JSON.parse(new TextDecoder().decode(ej.data)).deletedAt).toBeTruthy();
    await deleteEntry("e1");
    expect(tombstones()).toContain("e1");
    expect((await syncLibrary(d.api)).removed).toBe(1);
    expect(folder().trashed).toBe(true);
    expect(tombstones()).not.toContain("e1");
    expect(await getEntry("e1")).toBeUndefined();
  });
});
