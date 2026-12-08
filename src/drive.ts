// Google sign-in (Google Identity Services token flow) and the few Drive v3 calls the flight log needs.
// The site is static, so there is no server: the browser gets a short-lived access token (1 hour)
// for the drive.file scope and talks to the Drive REST API directly.

import { DRIVE_SCOPE, GOOGLE_CLIENT_ID } from "./driveConfig";

/* minimal typing for the parts of the GIS library we use */
interface TokenResponse { access_token?: string; expires_in?: number; error?: string; error_description?: string }
interface TokenClient { requestAccessToken(o?: { prompt?: string; hint?: string }): void; callback: (r: TokenResponse) => void }
declare global {
  interface Window {
    google?: { accounts: { oauth2: {
      initTokenClient(c: { client_id: string; scope: string; callback: (r: TokenResponse) => void; error_callback?: (e: { type: string; message?: string }) => void }): TokenClient;
      revoke(token: string, done?: () => void): void;
    } } };
  }
}

const TOKEN_KEY = "dc.driveToken"; // sessionStorage: survives a reload, not a closed tab
const CONNECTED_KEY = "dc.driveConnected"; // localStorage: the user has signed in on this device before
const EMAIL_KEY = "dc.driveEmail";

export class NeedsSignIn extends Error { constructor() { super("Sign in with Google to reach Drive"); } }

let gisLoad: Promise<void> | null = null;
function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  gisLoad ??= new Promise<void>((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => res();
    s.onerror = () => { gisLoad = null; rej(new Error("Could not load Google sign-in. Check the connection.")); };
    document.head.appendChild(s);
  });
  return gisLoad;
}

/** start loading Google's sign-in script ahead of the click that needs it */
export function preloadSignIn() { if (navigator.onLine !== false) loadGis().catch(() => undefined); }

let client: TokenClient | null = null;
function stored(): { token: string; exp: number } | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || "null") as { token: string; exp: number } | null;
    return v && v.exp > Date.now() + 60_000 ? v : null;
  } catch { return null; }
}

/** a valid token if we have one, without any popup */
export const currentToken = () => stored()?.token ?? null;
/** has this device signed in to Drive before (the token may have expired since) */
export const wasConnected = () => localStorage.getItem(CONNECTED_KEY) === "1";
export const connectedEmail = () => localStorage.getItem(EMAIL_KEY) ?? "";

/**
 * Get a token, showing Google's sign-in popup if needed. Call it from a click: browsers block
 * popups that do not come from one.
 */
export async function signIn(): Promise<string> {
  const have = currentToken();
  if (have) return have;
  await loadGis();
  return new Promise<string>((res, rej) => {
    const cb = (r: TokenResponse) => {
      if (r.error || !r.access_token) { rej(new Error(r.error_description || r.error || "Google sign-in failed")); return; }
      const exp = Date.now() + (r.expires_in ?? 3600) * 1000;
      try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp })); } catch { /* ignore */ }
      localStorage.setItem(CONNECTED_KEY, "1");
      res(r.access_token);
    };
    client ??= window.google!.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID, scope: DRIVE_SCOPE, callback: cb,
      error_callback: (e) => rej(new Error(e.type === "popup_closed" ? "Sign-in window was closed" : e.message || e.type)),
    });
    client.callback = cb;
    client.requestAccessToken({ prompt: wasConnected() ? "" : "consent", hint: connectedEmail() || undefined });
  }).then(async (t) => {
    try {
      const me = await api<{ user: { emailAddress: string } }>("about?fields=user(emailAddress)");
      localStorage.setItem(EMAIL_KEY, me.user.emailAddress);
    } catch { /* the email is only for display */ }
    return t;
  });
}

export function signOut() {
  const t = currentToken();
  sessionStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(CONNECTED_KEY);
  localStorage.removeItem(EMAIL_KEY);
  if (t && window.google) window.google.accounts.oauth2.revoke(t);
}

const BASE = "https://www.googleapis.com/drive/v3/";
const UP = "https://www.googleapis.com/upload/drive/v3/files";

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  const token = currentToken();
  if (!token) throw new NeedsSignIn();
  const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
  if (res.status === 401) { sessionStorage.removeItem(TOKEN_KEY); throw new NeedsSignIn(); }
  if (!res.ok) {
    let msg = `${res.status}`;
    try { const j = await res.json(); msg = j.error?.message ?? msg; } catch { /* keep the status */ }
    throw new Error(`Google Drive: ${msg}`);
  }
  return res;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await call(BASE + path, init)).json() as Promise<T>;
}

export interface DriveFile { id: string; name: string; mimeType?: string; size?: string; appProperties?: Record<string, string> }
export const FOLDER = "application/vnd.google-apps.folder";

/** all files matching a Drive query (pages through the results) */
export async function list(q: string, fields = "id,name,mimeType,size,appProperties"): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let page = "";
  do {
    const p = new URLSearchParams({ q, fields: `nextPageToken,files(${fields})`, pageSize: "1000", spaces: "drive" });
    if (page) p.set("pageToken", page);
    const r = await api<{ files: DriveFile[]; nextPageToken?: string }>(`files?${p}`);
    out.push(...r.files);
    page = r.nextPageToken ?? "";
  } while (page);
  return out;
}

export const qStr = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export async function createFolder(name: string, parent?: string, appProperties?: Record<string, string>): Promise<DriveFile> {
  return api<DriveFile>("files?fields=id,name,appProperties", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: parent ? [parent] : undefined, appProperties }),
  });
}

export async function updateMeta(id: string, meta: { name?: string; appProperties?: Record<string, string>; trashed?: boolean }) {
  return api<DriveFile>(`files/${id}?fields=id,name,appProperties`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta),
  });
}

/**
 * Create a file in a folder, or replace an existing file's content. Uses a resumable upload so
 * large logs (a 500 Hz Blue Raven file is several MB) and videos go through.
 */
export async function upload(data: Blob, name: string, parent: string, existingId?: string): Promise<DriveFile> {
  const meta = existingId ? {} : { name, parents: [parent] };
  const start = await call(`${UP}${existingId ? `/${existingId}` : ""}?uploadType=resumable&fields=id,name`, {
    method: existingId ? "PATCH" : "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": data.type || "application/octet-stream" },
    body: JSON.stringify(meta),
  });
  const loc = start.headers.get("Location");
  if (!loc) throw new Error("Google Drive did not start the upload");
  const res = await fetch(loc, { method: "PUT", body: data });
  if (!res.ok) throw new Error(`Google Drive upload failed (${res.status})`);
  return res.json() as Promise<DriveFile>;
}

export async function download(id: string): Promise<ArrayBuffer> {
  return (await call(`${BASE}files/${id}?alt=media`)).arrayBuffer();
}
