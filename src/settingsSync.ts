// ─── Settings Cloud Sync ──────────────────────────────────────────────────────
// End-to-end encrypted. Two keys are derived on this device from the user's
// sync key (same on all their devices) and their tracker user id:
//   - an AES key that encrypts the settings and never leaves the device
//   - an address key, sent to the hub only to pick where the blob is stored
// The hub never sees the sync key, the AES key or any tracker token, and
// nobody can open the cloud copy without the sync key — not even the person
// running the hub. Losing the sync key means the cloud copy can't be opened;
// the settings on each device stay as they are.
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
  "cloud_sync_key",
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
  /** Tracker user id — keeps two users with the same sync key apart. */
  userId: string | number;
  syncKey: string;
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
interface CipherBlob { iv: string; data: string }

export interface PullResult {
  settings: Record<string, string>;
  /** Where folder/player paths came from, or null when local paths were kept. */
  pathsFrom: "this-device" | "same-os" | null;
}

// ─── Sync key ─────────────────────────────────────────────────────────────────

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // no I, L, O, U
const CODE_PATTERN = /^[0-9a-z]{4}(-[0-9a-z]{4}){4}$/i;

/** A random key like K7QF-2MXD-9RTA-4WPB-H3NC (100 bits). */
export function generateSyncKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = Array.from(bytes, b => CODE_ALPHABET[b & 31]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

export function normalizeSyncKey(key: string): string {
  const k = (key ?? "").trim();
  return CODE_PATTERN.test(k) ? k.toUpperCase() : k;
}

/** Why this key can't be used, or null if it can. */
export function syncKeyProblem(key: string): string | null {
  const k = normalizeSyncKey(key);
  if (!k) return "Set a sync key first.";
  if (k.length < 12) return "The sync key must be at least 12 characters.";
  return null;
}

// ─── Crypto ───────────────────────────────────────────────────────────────────

const KDF_ITERATIONS = 600_000;
const keyCache = new Map<string, Promise<{ aes: CryptoKey; address: string }>>();

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function deriveKeys(acc: CloudAccount): Promise<{ aes: CryptoKey; address: string }> {
  const syncKey = normalizeSyncKey(acc.syncKey);
  const id = `${acc.tracker}:${acc.userId}:${syncKey}`;
  let p = keyCache.get(id);
  if (!p) {
    p = (async () => {
      const enc = new TextEncoder();
      const material = await crypto.subtle.importKey("raw", enc.encode(syncKey), "PBKDF2", false, ["deriveBits"]);
      const bits = new Uint8Array(await crypto.subtle.deriveBits(
        { name: "PBKDF2", salt: enc.encode(`anitrack-cloud-v3:${acc.tracker}:${acc.userId}`), iterations: KDF_ITERATIONS, hash: "SHA-256" },
        material,
        512
      ));
      const aes = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
      return { aes, address: toBase64Url(bits.slice(32)) };
    })();
    keyCache.set(id, p);
    p.catch(() => keyCache.delete(id));
  }
  return p;
}

async function encrypt(key: CryptoKey, payload: object): Promise<CipherBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(payload))
  );
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) };
}

async function decrypt(key: CryptoKey, blob: CipherBlob): Promise<any> {
  const ivBytes = Uint8Array.from(atob(blob.iv), c => c.charCodeAt(0));
  const dataBytes = Uint8Array.from(atob(blob.data), c => c.charCodeAt(0));
  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBytes }, key, dataBytes);
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    throw new Error("Could not open the cloud settings with this sync key.");
  }
}

// ─── Hub ──────────────────────────────────────────────────────────────────────

async function hubRequest(address: string, method: "GET" | "PUT", body?: CipherBlob): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${HUB_URL}/v3/settings`, {
      method,
      headers: {
        Authorization: `Bearer ${address}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Could not reach the AniTrack hub.");
  }
  if (res.status === 429) {
    const j = await res.json().catch(() => null);
    throw new Error(j?.error ?? "The hub is busy, try again later.");
  }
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

// ─── Public API ───────────────────────────────────────────────────────────────

/** Returns whether the hub keeps settings for good (false: only until it sleeps). */
export async function pushSettings(settings: Record<string, any>, acc: CloudAccount): Promise<{ persistent: boolean }> {
  const problem = syncKeyProblem(acc.syncKey);
  if (problem) throw new Error(problem);
  const deviceId = await getDeviceId();
  const { aes, address } = await deriveKeys(acc);

  // Keep the other devices' entries: read, replace ours, write back.
  const current = await hubRequest(address, "GET");
  const cloud = current.blob ? normalize(await decrypt(aes, current.blob)) : emptyCloud();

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

  const res = await hubRequest(address, "PUT", await encrypt(aes, cloud));
  return { persistent: res?.persistent !== false };
}

export async function pullSettings(acc: CloudAccount): Promise<PullResult> {
  const problem = syncKeyProblem(acc.syncKey);
  if (problem) throw new Error(problem);
  const deviceId = await getDeviceId();
  const { aes, address } = await deriveKeys(acc);

  const res = await hubRequest(address, "GET");
  if (!res.blob) {
    throw new Error("No cloud settings for this sync key. Use the same key as on the device you pushed from.");
  }
  const cloud = normalize(await decrypt(aes, res.blob));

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
    const local = findLocal(library, sr);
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
