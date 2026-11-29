/**
 * 软件 → 版本 → 文件。
 *
 * 关键规则：
 *   - 版本号只能向上（严格大于已有最高版本）
 *   - 每个版本记录自己所在的库；新建版本可以换库（换库时必须重新上传，不能复制）
 *   - 复制版本只复制文件条目，共享 storageKey，不重复占空间
 *   - 删除版本/文件时按引用计数决定是否真删对象
 */
import { db, nowIso, withTx } from "../db.ts";
import { badRequest, conflict, forbidden, notFound } from "../http.ts";
import { getStorageOrThrow } from "./storages.ts";
import { blobFor } from "./blob.ts";
import type { StorageRow } from "./storages.ts";

export type SoftwareRow = {
  id: string;
  owner_id: number;
  storage_id: number;
  name: string;
  app_key: string;
  created_at: string;
};

export type VersionRow = {
  id: number;
  soft_id: string;
  version: string;
  config_key: string;
  storage_id: number | null;
  copied_from: string | null;
  created_at: string;
};

export type ConfigFile = {
  fileName: string;
  originalFileName: string;
  size: number;
  lastModified: string;
  active: boolean;
  selfExtracting: boolean;
  md5: string;
  storageKey: string;
  [key: string]: unknown;
};

export type VersionConfig = {
  softwareId: string;
  version: string;
  name: string;
  log?: string;
  styleType?: number;
  files: ConfigFile[];
  createdAt?: string;
  [key: string]: unknown;
};

const VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;

export function assertVersionFormat(version: string): string {
  const value = version.trim().replace(/^v/i, "");
  if (!VERSION_RE.test(value)) throw badRequest("版本号只能是数字和点，例如 1.0.0 或 2.1");
  return value;
}

export function compareVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function configKeyOf(softId: string, version: string): string {
  return `configs/${softId}/${version}.json`;
}

export function objectKeyOf(softId: string, version: string, relPath: string): string {
  return `UPdate/${softId}/${version}/${relPath}`;
}

export function sanitizePath(raw: string): string {
  const value = String(raw ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
  if (!value) return "";
  if (value.includes("..")) throw badRequest("路径不合法");
  if (/[\u0000-\u001f]/.test(value)) throw badRequest("路径包含非法字符");
  if (value.split("/").some((seg) => seg === "" || seg === ".")) throw badRequest("路径不合法");
  if (value.length > 300) throw badRequest("路径太长");
  return value;
}

export function storedName(md5: string): string {
  const ts = Math.floor(Date.now() / 1000).toString();
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let rand = "";
  for (let i = 0; i < 5; i++) rand += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${ts}_${rand}_${md5}`;
}

/* ---------------- 软件 ---------------- */

export function getSoftware(id: string): SoftwareRow | null {
  const row = db.prepare("SELECT * FROM software WHERE id = ?").get(id) as SoftwareRow | undefined;
  return row ?? null;
}

export function getSoftwareByAppKey(appKey: string): SoftwareRow | null {
  const row = db.prepare("SELECT * FROM software WHERE app_key = ?").get(appKey) as SoftwareRow | undefined;
  return row ?? null;
}

export function requiresSoftwareAccess(soft: SoftwareRow, userId: number, isOwner: boolean): void {
  if (isOwner) return;
  if (soft.owner_id !== userId) throw forbidden("只能管理自己发布的软件", "NOT_SOFTWARE_OWNER");
}

export function listSoftware(ownerId: number): Array<SoftwareRow & { latestVersion: string | null; versions: number; storageName: string; storageSlug: string; storageRevoked: boolean }> {
  const rows = db
    .prepare(
      `SELECT s.*, st.name AS storage_name, st.slug AS storage_slug, st.is_public AS storage_public, st.owner_id AS storage_owner
       FROM software s JOIN storages st ON st.id = s.storage_id
       WHERE s.owner_id = ? ORDER BY s.created_at DESC`,
    )
    .all(ownerId) as Array<SoftwareRow & { storage_name: string; storage_slug: string; storage_public: number; storage_owner: number | null }>;

  return rows.map((row) => {
    const versions = listVersions({ id: row.id } as SoftwareRow);
    const access =
      row.storage_public === 1 ||
      row.storage_owner === ownerId ||
      !!db.prepare("SELECT 1 FROM storage_grants WHERE storage_id = ? AND user_id = ?").get(row.storage_id, ownerId);
    return {
      ...row,
      storageName: row.storage_name,
      storageSlug: row.storage_slug,
      latestVersion: versions[0]?.version ?? null,
      versions: versions.length,
      storageRevoked: !access,
    };
  });
}

function nextSoftId(): string {
  for (let i = 0; i < 500; i++) {
    const id = `S${String(1001 + Math.floor(Math.random() * 8000))}`;
    if (!getSoftware(id)) return id;
  }
  let n = 1001;
  while (getSoftware(`S${n}`)) n++;
  return `S${n}`;
}

export async function createSoftware(
  ownerId: number,
  storage: StorageRow,
  input: { name: string; version: string; desc?: string; log?: string },
): Promise<{ software: SoftwareRow; config: VersionConfig }> {
  const version = assertVersionFormat(input.version);
  const id = nextSoftId();
  const appKey = `${storage.slug}-${id}`;
  const config: VersionConfig = {
    softwareId: id,
    version,
    name: input.name,
    log: input.log ?? "",
    styleType: 0,
    files: [],
    createdAt: nowIso(),
  };
  await blobFor(storage).put(configKeyOf(id, version), JSON.stringify(config, null, 2), "application/json");
  try {
    withTx(() => {
      db.prepare(
        "INSERT INTO software (id, owner_id, storage_id, name, app_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, ownerId, storage.id, input.name, appKey, nowIso());
      db.prepare(
        "INSERT INTO software_versions (soft_id, version, config_key, storage_id, copied_from, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
      ).run(id, version, configKeyOf(id, version), storage.id, nowIso());
    });
  } catch (err) {
    await blobFor(storage).delete(configKeyOf(id, version)).catch(() => {});
    throw err;
  }
  return { software: getSoftware(id)!, config };
}

/* ---------------- 版本 ---------------- */

export function listVersions(soft: Pick<SoftwareRow, "id">): VersionRow[] {
  const rows = db
    .prepare("SELECT * FROM software_versions WHERE soft_id = ?")
    .all(soft.id) as VersionRow[];
  return rows.sort((a, b) => compareVersion(b.version, a.version));
}

export function getVersion(softId: string, version: string): VersionRow | null {
  const row = db
    .prepare("SELECT * FROM software_versions WHERE soft_id = ? AND version = ?")
    .get(softId, version) as VersionRow | undefined;
  return row ?? null;
}

/** 版本所在的库（老数据没有 storage_id 时回落到软件当前的库） */
export function storageOfVersion(soft: SoftwareRow, version: string): StorageRow {
  const row = getVersion(soft.id, version);
  if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
  return getStorageOrThrow(row.storage_id ?? soft.storage_id);
}

export async function readVersionConfig(storage: StorageRow, softId: string, version: string): Promise<VersionConfig> {
  const text = await blobFor(storage).getText(configKeyOf(softId, version));
  if (text === null) throw notFound("版本配置不存在", "CONFIG_NOT_FOUND");
  try {
    return JSON.parse(text) as VersionConfig;
  } catch {
    throw badRequest("版本配置解析失败", "CONFIG_CORRUPT");
  }
}

export async function writeVersionConfig(storage: StorageRow, softId: string, config: VersionConfig): Promise<void> {
  await blobFor(storage).put(configKeyOf(softId, config.version), JSON.stringify(config, null, 2), "application/json");
}

export async function addVersion(
  soft: SoftwareRow,
  currentStorage: StorageRow,
  input: { version: string; copyFrom?: string | null; log?: string; storage?: StorageRow },
): Promise<{ version: VersionRow; config: VersionConfig; storage: StorageRow }> {
  const version = assertVersionFormat(input.version);
  const existing = listVersions(soft);
  const max = existing[0];
  if (max && compareVersion(version, max.version) <= 0) {
    throw conflict(`新版本必须大于当前最高版本 ${max.version}`, "VERSION_NOT_ASCENDING");
  }
  if (getVersion(soft.id, version)) throw conflict("这个版本号已经存在", "VERSION_EXISTS");

  const target = input.storage ?? currentStorage;
  const changingStorage = target.id !== currentStorage.id;
  let files: ConfigFile[] = [];
  let copiedFrom: string | null = null;

  if (input.copyFrom) {
    if (changingStorage) {
      throw badRequest("换库的版本不能复制旧文件，请选择「全新版本」后重新上传", "CROSS_STORAGE_COPY");
    }
    const source = getVersion(soft.id, input.copyFrom);
    if (!source) throw notFound("要复制的版本不存在", "VERSION_NOT_FOUND");
    const sourceStorage = getStorageOrThrow(source.storage_id ?? soft.storage_id);
    const sourceConfig = await readVersionConfig(sourceStorage, soft.id, input.copyFrom);
    files = (sourceConfig.files ?? []).map((f) => ({ ...f }));
    copiedFrom = input.copyFrom;
  }

  const config: VersionConfig = {
    softwareId: soft.id,
    version,
    name: soft.name,
    log: input.log ?? "",
    styleType: 0,
    files,
    createdAt: nowIso(),
  };
  await blobFor(target).put(configKeyOf(soft.id, version), JSON.stringify(config, null, 2), "application/json");
  db.prepare(
    "INSERT INTO software_versions (soft_id, version, config_key, storage_id, copied_from, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(soft.id, version, configKeyOf(soft.id, version), target.id, copiedFrom, nowIso());
  if (changingStorage) {
    db.prepare("UPDATE software SET storage_id = ? WHERE id = ?").run(target.id, soft.id);
  }
  return { version: getVersion(soft.id, version)!, config, storage: target };
}

async function referencedElsewhere(softId: string, storageKey: string, exceptVersion: string): Promise<boolean> {
  const others = listVersions({ id: softId }).filter((v) => v.version !== exceptVersion);
  for (const row of others) {
    try {
      const storage = getStorageOrThrow(row.storage_id ?? 0);
      const cfg = await readVersionConfig(storage, softId, row.version);
      if ((cfg.files ?? []).some((f) => (f.storageKey || "") === storageKey)) return true;
    } catch {
      /* 读不到就不算引用 */
    }
  }
  return false;
}

export async function deleteVersion(
  soft: SoftwareRow,
  version: string,
): Promise<{ deletedFiles: number; freedBytes: number }> {
  const row = getVersion(soft.id, version);
  if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
  const storage = getStorageOrThrow(row.storage_id ?? soft.storage_id);
  const config = await readVersionConfig(storage, soft.id, version);

  await blobFor(storage).delete(configKeyOf(soft.id, version));
  db.prepare("DELETE FROM software_versions WHERE soft_id = ? AND version = ?").run(soft.id, version);

  let deletedFiles = 0;
  let freedBytes = 0;
  const client = blobFor(storage);
  for (const file of config.files ?? []) {
    if (!file.storageKey) continue;
    if (await referencedElsewhere(soft.id, file.storageKey, version)) continue;
    await client.delete(file.storageKey);
    deletedFiles++;
    freedBytes += Number(file.size ?? 0);
  }
  return { deletedFiles, freedBytes };
}

export async function deleteSoftware(soft: SoftwareRow): Promise<{ deletedObjects: number; freedBytes: number }> {
  const versions = listVersions(soft);
  const storages = new Map<number, StorageRow>();
  const seen = new Set<string>();
  let freedBytes = 0;
  for (const row of versions) {
    const storage = getStorageOrThrow(row.storage_id ?? soft.storage_id);
    storages.set(storage.id, storage);
    try {
      const cfg = await readVersionConfig(storage, soft.id, row.version);
      for (const f of cfg.files ?? []) {
        if (!f.storageKey || seen.has(f.storageKey)) continue;
        seen.add(f.storageKey);
        freedBytes += Number(f.size ?? 0);
      }
    } catch {
      /* 忽略 */
    }
  }
  for (const row of versions) {
    const storage = getStorageOrThrow(row.storage_id ?? soft.storage_id);
    await blobFor(storage).delete(configKeyOf(soft.id, row.version)).catch(() => {});
  }
  db.prepare("DELETE FROM software WHERE id = ?").run(soft.id);

  let deletedObjects = 0;
  for (const storage of storages.values()) {
    const client = blobFor(storage);
    let token: string | undefined;
    do {
      const page = await client.listPage(`UPdate/${soft.id}/`, { maxKeys: 1000, token });
      for (const item of page.items) {
        await client.delete(item.key);
        deletedObjects++;
      }
      token = page.nextToken ?? undefined;
    } while (token);
  }
  return { deletedObjects, freedBytes };
}

/* ---------------- 文件 ---------------- */

const FILE_CAP = 5000;

export function syncDirectories(config: VersionConfig): void {
  const dirs = new Set<string>();
  for (const file of config.files ?? []) {
    const parts = String(file.fileName ?? "").split("/").slice(0, -1);
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      dirs.add(path);
    }
  }
  config.directories = [...dirs].sort();
}

export async function appendFile(
  storage: StorageRow,
  softId: string,
  version: string,
  file: ConfigFile,
): Promise<{ config: VersionConfig; index: number }> {
  const config = await readVersionConfig(storage, softId, version);
  if (!Array.isArray(config.files)) config.files = [];
  if (config.files.length >= FILE_CAP) throw conflict("单个版本文件数量已达上限");
  config.files.push(file);
  syncDirectories(config);
  await writeVersionConfig(storage, softId, config);
  return { config, index: config.files.length - 1 };
}

export async function patchFile(
  storage: StorageRow,
  softId: string,
  version: string,
  index: number,
  patch: { active?: boolean; selfExtracting?: boolean },
): Promise<ConfigFile> {
  const config = await readVersionConfig(storage, softId, version);
  const file = config.files?.[index];
  if (!file) throw notFound("文件不存在", "FILE_NOT_FOUND");
  if (patch.selfExtracting !== undefined) {
    if (patch.selfExtracting && !(file.originalFileName || "").toLowerCase().endsWith(".zip")) {
      throw badRequest("只有 .zip 文件可以标记为自解压", "NOT_ZIP");
    }
    file.selfExtracting = patch.selfExtracting;
  }
  if (patch.active !== undefined) file.active = patch.active;
  await writeVersionConfig(storage, softId, config);
  return file;
}

export async function removeFile(
  storage: StorageRow,
  softId: string,
  version: string,
  index: number,
): Promise<{ removed: ConfigFile; config: VersionConfig; objectDeleted: boolean }> {
  const config = await readVersionConfig(storage, softId, version);
  const file = config.files?.[index];
  if (!file) throw notFound("文件不存在", "FILE_NOT_FOUND");
  config.files.splice(index, 1);
  syncDirectories(config);
  await writeVersionConfig(storage, softId, config);
  let objectDeleted = false;
  if (file.storageKey && !(await referencedElsewhere(softId, file.storageKey, version))) {
    await blobFor(storage).delete(file.storageKey);
    objectDeleted = true;
  }
  return { removed: file, config, objectDeleted };
}

/** 对账：该用户所有软件、所有版本里不重复对象的大小（按库汇总） */
export async function actualUsageOfOwner(softs: SoftwareRow[]): Promise<Map<number, number>> {
  const byStorage = new Map<number, number>();
  const seen = new Set<string>();
  for (const soft of softs) {
    for (const row of listVersions(soft)) {
      try {
        const storage = getStorageOrThrow(row.storage_id ?? soft.storage_id);
        const cfg = await readVersionConfig(storage, soft.id, row.version);
        for (const f of cfg.files ?? []) {
          if (!f.storageKey || seen.has(f.storageKey)) continue;
          seen.add(f.storageKey);
          byStorage.set(storage.id, (byStorage.get(storage.id) ?? 0) + Number(f.size ?? 0));
        }
      } catch {
        /* 忽略 */
      }
    }
  }
  return byStorage;
}
