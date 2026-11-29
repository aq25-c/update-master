/**
 * 软件优先的数据模型：
 *   用户 → 软件 → 版本 → 文件
 *
 * S3 布局：
 *   configs/{softId}/{version}.json     每个版本的配置
 *   UPdate/{softId}/{version}/...       每个版本的文件
 *
 * 版本号只允许向上：新版本必须大于该软件已存在的所有版本。
 * 新版本可以复制上一版本（文件条目共享存储对象，不重复占空间）。
 */
import { db, nowIso, withTx } from "../db.ts";
import { badRequest, conflict, forbidden, notFound } from "../http.ts";
import type { StorageRow } from "./storages.ts";
import { s3For } from "./storages.ts";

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
  const pa = a.split(".").map((n) => Number(n));
  const pb = b.split(".").map((n) => Number(n));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function sortVersionsAsc<T extends { version: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => compareVersion(a.version, b.version));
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

export function listSoftware(ownerId: number): Array<SoftwareRow & { latestVersion: string | null; versions: number; storageName: string; storageSlug: string }> {
  const rows = db
    .prepare(
      `SELECT s.*, st.name AS storage_name, st.slug AS storage_slug
       FROM software s JOIN storages st ON st.id = s.storage_id
       WHERE s.owner_id = ? ORDER BY s.created_at DESC`,
    )
    .all(ownerId) as Array<SoftwareRow & { storage_name: string; storage_slug: string }>;

  return rows.map((row) => {
    const versions = listVersions({ id: row.id } as SoftwareRow);
    return {
      ...row,
      storageName: row.storage_name,
      storageSlug: row.storage_slug,
      latestVersion: versions[0]?.version ?? null,
      versions: versions.length,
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
  // 先写 S3 配置，成功后再落库；失败不会留半条记录
  await s3For(storage).put(configKeyOf(id, version), JSON.stringify(config, null, 2), "application/json");
  try {
    withTx(() => {
      db.prepare(
        "INSERT INTO software (id, owner_id, storage_id, name, app_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, ownerId, storage.id, input.name, appKey, nowIso());
      db.prepare(
        "INSERT INTO software_versions (soft_id, version, config_key, copied_from, created_at) VALUES (?, ?, ?, NULL, ?)",
      ).run(id, version, configKeyOf(id, version), nowIso());
    });
  } catch (err) {
    await s3For(storage).delete(configKeyOf(id, version)).catch(() => {});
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

export async function readVersionConfig(
  storage: StorageRow,
  softId: string,
  version: string,
): Promise<VersionConfig> {
  const text = await s3For(storage).getText(configKeyOf(softId, version));
  if (text === null) throw notFound("版本配置不存在", "CONFIG_NOT_FOUND");
  try {
    return JSON.parse(text) as VersionConfig;
  } catch {
    throw badRequest("版本配置解析失败", "CONFIG_CORRUPT");
  }
}

export async function writeVersionConfig(
  storage: StorageRow,
  softId: string,
  config: VersionConfig,
): Promise<void> {
  await s3For(storage).put(
    configKeyOf(softId, config.version),
    JSON.stringify(config, null, 2),
    "application/json",
  );
}

export async function addVersion(
  soft: SoftwareRow,
  storage: StorageRow,
  input: { version: string; copyFrom?: string | null; log?: string },
): Promise<{ version: VersionRow; config: VersionConfig }> {
  const version = assertVersionFormat(input.version);
  const existing = listVersions(soft);
  const max = existing[0];
  if (max && compareVersion(version, max.version) <= 0) {
    throw conflict(`新版本必须大于当前最高版本 ${max.version}`, "VERSION_NOT_ASCENDING");
  }
  if (getVersion(soft.id, version)) throw conflict("这个版本号已经存在", "VERSION_EXISTS");

  let files: ConfigFile[] = [];
  let copiedFrom: string | null = null;
  if (input.copyFrom) {
    const source = getVersion(soft.id, input.copyFrom);
    if (!source) throw notFound("要复制的版本不存在", "VERSION_NOT_FOUND");
    const sourceConfig = await readVersionConfig(storage, soft.id, input.copyFrom);
    // 只复制条目，存储对象共享；删除版本时会检查引用再决定是否真删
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
  await s3For(storage).put(
    configKeyOf(soft.id, version),
    JSON.stringify(config, null, 2),
    "application/json",
  );
  db.prepare(
    "INSERT INTO software_versions (soft_id, version, config_key, copied_from, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(soft.id, version, configKeyOf(soft.id, version), copiedFrom, nowIso());
  return { version: getVersion(soft.id, version)!, config };
}

/** 这个对象是否还被同一软件的其它版本引用 */
async function referencedElsewhere(
  storage: StorageRow,
  softId: string,
  storageKey: string,
  exceptVersion: string,
): Promise<boolean> {
  const others = listVersions({ id: softId }).filter((v) => v.version !== exceptVersion);
  for (const row of others) {
    try {
      const cfg = await readVersionConfig(storage, softId, row.version);
      if ((cfg.files ?? []).some((f) => (f.storageKey || "") === storageKey)) return true;
    } catch {
      /* 读不到就当没引用 */
    }
  }
  return false;
}

export async function deleteVersion(
  soft: SoftwareRow,
  storage: StorageRow,
  version: string,
): Promise<{ deletedFiles: number; freedBytes: number }> {
  const row = getVersion(soft.id, version);
  if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
  const config = await readVersionConfig(storage, soft.id, version);

  // 先摘配置，再删对象：客户端立刻看不到
  await s3For(storage).delete(configKeyOf(soft.id, version));
  db.prepare("DELETE FROM software_versions WHERE soft_id = ? AND version = ?").run(soft.id, version);

  let deletedFiles = 0;
  let freedBytes = 0;
  const client = s3For(storage);
  for (const file of config.files ?? []) {
    const key = file.storageKey;
    if (!key) continue;
    if (await referencedElsewhere(storage, soft.id, key, version)) continue;
    await client.delete(key);
    deletedFiles++;
    freedBytes += Number(file.size ?? 0);
  }
  return { deletedFiles, freedBytes };
}

export async function deleteSoftware(
  soft: SoftwareRow,
  storage: StorageRow,
): Promise<{ deletedObjects: number; freedBytes: number }> {
  const versions = listVersions(soft);
  let freedBytes = 0;
  const keys = new Set<string>();
  for (const row of versions) {
    try {
      const cfg = await readVersionConfig(storage, soft.id, row.version);
      for (const f of cfg.files ?? []) {
        if (f.storageKey) {
          keys.add(f.storageKey);
          freedBytes += Number(f.size ?? 0);
        }
      }
    } catch {
      /* 忽略 */
    }
  }
  // 配置与数据库先删，客户端立刻 404
  for (const row of versions) {
    await s3For(storage).delete(configKeyOf(soft.id, row.version)).catch(() => {});
  }
  db.prepare("DELETE FROM software WHERE id = ?").run(soft.id);

  const client = s3For(storage);
  let deletedObjects = 0;
  let token: string | undefined;
  do {
    const page = await client.listPage(`UPdate/${soft.id}/`, { maxKeys: 1000, token });
    for (const item of page.items) {
      await client.delete(item.key);
      deletedObjects++;
    }
    token = page.nextToken ?? undefined;
  } while (token);
  // 共享对象可能不在该前缀下（历史数据），补删一次
  for (const key of keys) {
    if (!key.startsWith(`UPdate/${soft.id}/`)) {
      await client.delete(key).catch(() => {});
      deletedObjects++;
    }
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
  // 先改配置，再删对象
  await writeVersionConfig(storage, softId, config);
  let objectDeleted = false;
  if (file.storageKey && !(await referencedElsewhere(storage, softId, file.storageKey, version))) {
    await s3For(storage).delete(file.storageKey);
    objectDeleted = true;
  }
  return { removed: file, config, objectDeleted };
}

/** 对账：该用户所有软件、所有版本里不重复的对象大小 */
export async function actualUsageOfOwner(all: Array<{ soft: SoftwareRow; storage: StorageRow }>): Promise<Map<number, number>> {
  const byStorage = new Map<number, number>();
  const seen = new Set<string>();
  for (const { soft, storage } of all) {
    for (const row of listVersions(soft)) {
      try {
        const cfg = await readVersionConfig(storage, soft.id, row.version);
        for (const f of cfg.files ?? []) {
          if (!f.storageKey || seen.has(f.storageKey)) continue;
          seen.add(f.storageKey);
          byStorage.set(storage.id, (byStorage.get(storage.id) ?? 0) + Number(f.size ?? 0));
        }
      } catch {
        /* 忽略单个版本 */
      }
    }
  }
  return byStorage;
}
