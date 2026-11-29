/**
 * 首页统计：软件数、版本数、下载量、空间占用。
 * 下载量来自 /api/v1/download 跳转计数（直连存储的下载统计不到）。
 */
import { db, nowIso } from "../db.ts";
import { listSoftware, listVersions, readVersionConfig } from "./software.ts";
import { getStorageOrThrow } from "./storages.ts";

export type DownloadRow = { softId: string; version: string; count: number };

export function recordDownload(input: {
  softId: string;
  version: string;
  fileName: string;
  size: number;
  ip: string;
}): void {
  db.prepare(
    "INSERT INTO downloads (at, soft_id, version, file_name, size, ip) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(nowIso(), input.softId, input.version, input.fileName, input.size, input.ip);
}

function downloadsBySoft(softIds: string[]): Map<string, { total: number; byVersion: Map<string, number> }> {
  const out = new Map<string, { total: number; byVersion: Map<string, number> }>();
  if (!softIds.length) return out;
  const placeholders = softIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT soft_id AS softId, version, COUNT(*) AS c
       FROM downloads WHERE soft_id IN (${placeholders})
       GROUP BY soft_id, version`,
    )
    .all(...softIds) as Array<{ softId: string; version: string; c: number }>;
  for (const row of rows) {
    const item = out.get(row.softId) ?? { total: 0, byVersion: new Map() };
    item.total += Number(row.c);
    item.byVersion.set(row.version, Number(row.c));
    out.set(row.softId, item);
  }
  return out;
}

function trend7(softIds: string[]): Array<{ date: string; count: number }> {
  const days: Array<{ date: string; count: number }> = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    days.push({ date: d.toISOString().slice(0, 10), count: 0 });
  }
  if (!softIds.length) return days;
  const since = `${days[0].date}T00:00:00.000Z`;
  const placeholders = softIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT substr(at, 1, 10) AS date, COUNT(*) AS c
       FROM downloads WHERE soft_id IN (${placeholders}) AND at >= ?
       GROUP BY date`,
    )
    .all(...softIds, since) as Array<{ date: string; c: number }>;
  const map = new Map(rows.map((r) => [r.date, Number(r.c)]));
  return days.map((d) => ({ ...d, count: map.get(d.date) ?? 0 }));
}

type CacheEntry = { at: number; value: unknown };
const cache = new Map<number, CacheEntry>();
const TTL = 30_000;

export async function dashboard(userId: number) {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL) return hit.value;

  const softs = listSoftware(userId);
  const downloads = downloadsBySoft(softs.map((s) => s.id));

  let versionCount = 0;
  let fileCount = 0;
  let usedBytesTotal = 0;
  const seen = new Set<string>();
  const softwareStats: Array<{
    id: string;
    name: string;
    appKey: string;
    storageName: string;
    versionCount: number;
    fileCount: number;
    bytes: number;
    downloads: number;
    versions: Array<{ version: string; bytes: number; files: number; downloads: number }>;
  }> = [];

  for (const soft of softs) {
    const versions = listVersions(soft);
    versionCount += versions.length;
    const dl = downloads.get(soft.id) ?? { total: 0, byVersion: new Map<string, number>() };
    let softBytes = 0;
    let softFiles = 0;
    const versionStats: Array<{ version: string; bytes: number; files: number; downloads: number }> = [];

    for (const row of versions) {
      try {
        const storage = getStorageOrThrow(row.storage_id ?? soft.storage_id);
        const cfg = await readVersionConfig(storage, soft.id, row.version);
        let vBytes = 0;
        for (const f of cfg.files ?? []) {
          if (!f.storageKey || seen.has(f.storageKey)) continue;
          seen.add(f.storageKey);
          vBytes += Number(f.size ?? 0);
          softFiles++;
        }
        softBytes += vBytes;
        versionStats.push({
          version: row.version,
          bytes: vBytes,
          files: (cfg.files ?? []).length,
          downloads: dl.byVersion.get(row.version) ?? 0,
        });
      } catch {
        versionStats.push({ version: row.version, bytes: 0, files: 0, downloads: dl.byVersion.get(row.version) ?? 0 });
      }
    }
    fileCount += softFiles;
    usedBytesTotal += softBytes;
    softwareStats.push({
      id: soft.id,
      name: soft.name,
      appKey: soft.app_key,
      storageName: soft.storageName,
      versionCount: versions.length,
      fileCount: softFiles,
      bytes: softBytes,
      downloads: dl.total,
      versions: versionStats,
    });
  }

  softwareStats.sort((a, b) => b.bytes - a.bytes);

  // 存储用量：按用户实际账目汇总
  let quotaBytes = 0;
  let unlimited = false;
  const storageRows = db
    .prepare(
      `SELECT id FROM storages
       WHERE is_public = 1 OR owner_id = ?
          OR id IN (SELECT storage_id FROM storage_grants WHERE user_id = ?)`,
    )
    .all(userId, userId) as Array<{ id: number }>;

  for (const row of storageRows) {
    const store = getStorageOrThrow(row.id);
    if (store.is_public === 1) {
      const own = db
        .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = ?")
        .get(store.id, userId) as { quota_bytes: number } | undefined;
      const def = db
        .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = 0")
        .get(store.id) as { quota_bytes: number } | undefined;
      quotaBytes += Number(own?.quota_bytes ?? def?.quota_bytes ?? 0);
    } else {
      const grant = db
        .prepare("SELECT quota_bytes FROM storage_grants WHERE storage_id = ? AND user_id = ?")
        .get(store.id, userId) as { quota_bytes: number | null } | undefined;
      if (grant && grant.quota_bytes !== null) quotaBytes += Number(grant.quota_bytes);
      else if (!grant) unlimited = true;
    }
  }

  const trend = trend7(softs.map((s) => s.id));
  const value = {
    softwareCount: softs.length,
    versionCount,
    fileCount,
    downloadTotal: softwareStats.reduce((sum, s) => sum + s.downloads, 0),
    download7d: trend.reduce((sum, d) => sum + d.count, 0),
    usedBytes: usedBytesTotal,
    quotaBytes,
    unlimited,
    trend,
    softwares: softwareStats,
    generatedAt: nowIso(),
  };
  cache.set(userId, { at: Date.now(), value });
  return value;
}

export function invalidateStats(userId?: number): void {
  if (userId === undefined) cache.clear();
  else cache.delete(userId);
}
