// ─── One-time move out of browser storage ────────────────────────────────────
// Versions up to 0.4.37 kept the per-anime search filters (group, quality,
// keywords, folder) and the SyncWatch nickname/room in the UI's localStorage,
// which can be wiped without warning. They now live in the library DB in the
// app's data folder. This copies what is still there, once per machine, and
// never overwrites a value the DB already has.

import { api } from "./api";

const FLAG = "local_storage_migrated";
const DEFAULT_QUALITY = "1080p";

function filterKey(titleRomaji: string): string {
  return `filters_t_${titleRomaji.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
}

function storage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

/** Returns true when something was copied into the DB. */
export async function migrateLocalStorage(): Promise<boolean> {
  const done = await api.get<{ value: string }>(`/api/settings/${FLAG}`)
    .then(r => r.value === "1")
    .catch(() => false);
  if (done) return false;

  const ls = storage();
  const read = (k: string) => { try { return ls?.getItem(k) ?? null; } catch { return null; } };
  let changed = false;

  const filters = new Map<string, any>();
  for (let i = 0; i < (ls?.length ?? 0); i++) {
    const k = ls!.key(i);
    if (!k?.startsWith("filters_t_")) continue;
    try { filters.set(k, JSON.parse(ls!.getItem(k) || "{}")); } catch {}
  }

  if (filters.size) {
    const { data } = await api.get<{ data: any[] }>("/api/anime?limit=99999");
    for (const a of data ?? []) {
      const f = filters.get(filterKey(a.title_romaji));
      if (!f) continue;
      const u: Record<string, string> = {};
      if (f.altTitle && !a.alt_title) u.alt_title = f.altTitle;
      if (f.overridePath && !a.download_path) u.download_path = f.overridePath;
      if (f.group && !a.search_group) u.search_group = f.group;
      if (typeof f.quality === "string" && f.quality !== DEFAULT_QUALITY && a.search_quality == null) {
        u.search_quality = f.quality;
      }
      if (f.keywords && !a.search_keywords) u.search_keywords = f.keywords;
      if (Object.keys(u).length) {
        await api.patch(`/api/anime/${a.id}`, u);
        changed = true;
      }
    }
  }

  const settings = await api.get<Record<string, string>>("/api/settings");
  const updates: Record<string, string> = {};
  const nick = read("sync_nickname");
  if (nick && !settings.nickname) updates.nickname = nick;
  const room = read("last_room_id");
  if (room && !settings.last_room_id) updates.last_room_id = room;
  if (Object.keys(updates).length) changed = true;

  await api.patch("/api/settings", { ...updates, [FLAG]: "1" });
  return changed;
}
