// ─── Settings Cloud Sync ──────────────────────────────────────────────────────
// One encrypted blob per tracker account on the AniTrack hub. The hub asks
// AniList/MAL whose token it was given before it reads or writes a blob, so
// nobody else can read or replace it. Tracker tokens are never uploaded.
//
// What goes where:
//   shared  — app settings, per-anime alt title / notes / search filters
//             (group, quality, keywords). Every device gets these on Pull.
//   devices — folders, player and torrent client, per-anime folder overrides.
//             Saved per device. On Pull a device gets its own entry, or else
//             the newest entry from a device with the same OS, or nothing
//             (local paths stay as they are).

const HUB_URL = "https://anitrack-hub.onrender.com";
const API = "http://localhost:3000";

/** Never leave this machine. */
export const LOCAL_ONLY_KEYS = new Set([
  "anilist_token",
  "mal_token",
  "mal_refresh_token",
  "mal_token_expires_at",
  "device_id",
  "local_storage_migrated",
]);

/** Saved per device in the cloud. */
export const DEVICE_KEYS = new Set([
  "base_folder",
  "torrent_client_path",
  "player_path",
  "player_mode",
]);

export interface CloudAccount {
  tracker: "anilist" | "mal";
  token: string;
  username: string;
}

interface AnimeRef {
  anilist_id: number | null;
  mal_id: number | null;
  title_romaji: string;
}
/** Per-anime fields every device shares. */
const SERIES_FIELDS = ["alt_title", "notes", "search_group", "search_quality", "search_keywords"] as const;
type SharedSeries = AnimeRef & Partial<Record<(typeof SERIES_FIELDS)[number], string | null>>;
interface DevicePath extends AnimeRef { path: string }
interface DeviceEntry {
  os: string;
  updatedAt: string;
  settings: Record<string, string>;
  paths: DevicePath[];
}
interface CloudData {
  v: 2;
  shared: {
    settings: Record<string, string>;
    series: SharedSeries[];
  };
  devices: Record<string, DeviceEntry>;
}
interface Blob { iv: string; data: string }

export interface PullResult {
  settings: Record<string, string>;
  /** Where folder/player paths came from, or null when local paths were kept. */
  pathsFrom: "this-device" | "same-os" | null;
}

// ─── Crypto ───────────────────────────────────────────────────────────────────
// The hub's login check is what keeps the blob private. The encryption only
// keeps it unreadable at rest; the key scheme is unchanged from v1 so an old
// cloud backup can still be restored once.

async function deriveKey(username: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw", enc.encode(`${username}:anitrack-settings-v1`), "PBKDF2", false, ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: enc.encode(username), iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function encrypt(key: CryptoKey, payload: object): Promise<Blob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(payload))
  );
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) };
}

async function decrypt(key: CryptoKey, blob: Blob): Promise<any> {
  const ivBytes = Uint8Array.from(atob(blob.iv), c => c.charCodeAt(0));
  const dataBytes = Uint8Array.from(atob(blob.data), c => c.charCodeAt(0));
  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBytes }, key, dataBytes);
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    throw new Error("Could not read the cloud settings of this account.");
  }
}

// ─── Hub ──────────────────────────────────────────────────────────────────────

async function hubRequest(acc: CloudAccount, method: "GET" | "PUT", body?: Blob): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${HUB_URL}/v2/settings`, {
      method,
      headers: {
        Authorization: `Bearer ${acc.token}`,
        "X-Tracker": acc.tracker,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Could not reach the AniTrack hub.");
  }
  const tracker = acc.tracker === "mal" ? "MAL" : "AniList";
  if (res.status === 401) throw new Error(`${tracker} did not accept your login — log in again.`);
  if (res.status === 502) throw new Error(`The hub could not reach ${tracker} to check your login. Try again.`);
  if (!res.ok) throw new Error(`Hub error ${res.status}`);
  return res.json();
}

// ─── Local data ───────────────────────────────────────────────────────────────

function platform(): string {
  return (window as any).electronAPI?.platform ?? "unknown";
}

function randomId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}

async function getDeviceId(): Promise<string> {
  const res = await fetch(`${API}/api/settings/device_id`);
  if (res.ok) {
    const j = await res.json();
    if (j?.value) return String(j.value);
  }
  const id = randomId();
  const put = await fetch(`${API}/api/settings/device_id`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: id }),
  });
  if (!put.ok) throw new Error("Could not save this device's id.");
  return id;
}

async function fetchLibrary(): Promise<any[]> {
  const res = await fetch(`${API}/api/anime?limit=99999`);
  if (!res.ok) throw new Error("Could not read the local library.");
  const data = await res.json();
  return data.data || [];
}

function ref(a: any): AnimeRef {
  return { anilist_id: a.anilist_id ?? null, mal_id: a.mal_id ?? null, title_romaji: a.title_romaji };
}

function findLocal(library: any[], r: AnimeRef): any | undefined {
  return library.find(a =>
    (r.anilist_id && a.anilist_id === r.anilist_id) ||
    (r.mal_id && a.mal_id === r.mal_id)
  ) ?? library.find(a => a.title_romaji === r.title_romaji);
}

// Key old versions used for per-anime filters in localStorage (v1 backups).
function filterKey(titleRomaji: string): string {
  return `filters_t_${titleRomaji.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
}

function sharedSeries(a: any): SharedSeries | null {
  const out: SharedSeries = ref(a);
  let any = false;
  for (const f of SERIES_FIELDS) {
    if (a[f] != null && a[f] !== "") any = true;
    out[f] = a[f] ?? null;
  }
  return any ? out : null;
}

async function patchAnime(id: number, updates: Record<string, any>) {
  await fetch(`${API}/api/anime/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
}

function emptyCloud(): CloudData {
  return { v: 2, shared: { settings: {}, series: [] }, devices: {} };
}

function normalize(raw: any): CloudData {
  const c = emptyCloud();
  if (raw?.v !== 2) return c;
  c.shared.settings = raw.shared?.settings ?? {};
  c.shared.series = Array.isArray(raw.shared?.series) ? raw.shared.series : [];
  c.devices = raw.devices ?? {};
  return c;
}

function sharedSettings(settings: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (LOCAL_ONLY_KEYS.has(k) || DEVICE_KEYS.has(k) || v == null) continue;
    out[k] = String(v);
  }
  return out;
}

// A v1 backup has no record of which device wrote it, so its paths are dropped
// rather than risk putting a Mac folder on a Linux PC. Its localStorage
// filters become the per-anime search fields.
function fromLegacy(app: any, series: any): CloudData {
  const c = emptyCloud();
  if (app) c.shared.settings = sharedSettings(app);
  if (series) {
    // One row per anime, keyed like the old localStorage filters
    const rows = new Map<string, any>();
    for (const r of Array.isArray(series.db) ? series.db : []) {
      rows.set(filterKey(r.title_romaji ?? ""), { ...r });
    }
    for (const [k, f] of Object.entries<any>(series.filters ?? {})) {
      if (!f) continue;
      const row = rows.get(k) ?? { anilist_id: null, mal_id: null, title_romaji: "", _key: k };
      rows.set(k, {
        ...row,
        alt_title: row.alt_title || f.altTitle || null,
        search_group: f.group || null,
        search_quality: typeof f.quality === "string" && f.quality !== "1080p" ? f.quality : null,
        search_keywords: f.keywords || null,
      });
    }
    for (const row of rows.values()) {
      const entry = sharedSeries(row);
      if (entry) c.shared.series.push(row._key ? ({ ...entry, _key: row._key } as SharedSeries) : entry);
    }
  }
  return c;
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function pushSettings(settings: Record<string, any>, acc: CloudAccount): Promise<void> {
  const deviceId = await getDeviceId();
  const key = await deriveKey(acc.username);

  // Keep the other devices' entries: read, replace ours, write back.
  const current = await hubRequest(acc, "GET");
  const cloud = current.blob ? normalize(await decrypt(key, current.blob)) : emptyCloud();

  const library = await fetchLibrary();
  cloud.shared = {
    settings: sharedSettings(settings),
    series: library.map(sharedSeries).filter((x): x is SharedSeries => x !== null),
  };

  const deviceSettings: Record<string, string> = {};
  for (const k of DEVICE_KEYS) {
    if (settings[k] != null) deviceSettings[k] = String(settings[k]);
  }
  cloud.devices[deviceId] = {
    os: platform(),
    updatedAt: new Date().toISOString(),
    settings: deviceSettings,
    paths: library.filter(a => a.download_path).map(a => ({ ...ref(a), path: a.download_path })),
  };

  await hubRequest(acc, "PUT", await encrypt(key, cloud));
}

export async function pullSettings(acc: CloudAccount): Promise<PullResult> {
  const deviceId = await getDeviceId();
  const key = await deriveKey(acc.username);

  const res = await hubRequest(acc, "GET");
  let cloud: CloudData;
  if (res.blob) {
    cloud = normalize(await decrypt(key, res.blob));
  } else if (res.legacy) {
    const app = res.legacy.app ? await decrypt(key, res.legacy.app).catch(() => null) : null;
    const series = res.legacy.series ? await decrypt(key, res.legacy.series).catch(() => null) : null;
    if (!app && !series) throw new Error("Could not read the old cloud backup of this account.");
    cloud = fromLegacy(app, series);
  } else {
    throw new Error("No cloud settings found for this account.");
  }

  // Paths: this device's own entry, else the newest from the same OS.
  const os = platform();
  let device: DeviceEntry | null = cloud.devices[deviceId] ?? null;
  let pathsFrom: PullResult["pathsFrom"] = device ? "this-device" : null;
  if (!device && os !== "unknown") {
    const sameOs = Object.values(cloud.devices)
      .filter(d => d.os === os)
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    if (sameOs.length) { device = sameOs[0]; pathsFrom = "same-os"; }
  }

  const library = await fetchLibrary();
  const pathByAnime = new Map<number, string>();
  if (device) {
    for (const p of device.paths ?? []) {
      const local = findLocal(library, p);
      if (local && p.path) pathByAnime.set(local.id, p.path);
    }
  }

  // Per-anime: shared fields everywhere, folder only from the chosen device.
  const updates = new Map<number, Record<string, any>>();
  for (const sr of cloud.shared.series) {
    const key = (sr as any)._key as string | undefined;
    const local = key ? library.find(a => filterKey(a.title_romaji) === key) : findLocal(library, sr);
    if (!local) continue;
    const u: Record<string, any> = {};
    for (const f of SERIES_FIELDS) if (f in sr) u[f] = sr[f] ?? null;
    updates.set(local.id, u);
  }
  for (const [id, path] of pathByAnime) {
    updates.set(id, { ...(updates.get(id) ?? {}), download_path: path });
  }
  for (const [id, u] of updates) await patchAnime(id, u);

  return {
    settings: { ...cloud.shared.settings, ...(device?.settings ?? {}) },
    pathsFrom,
  };
}
