/**
 * 软件与文件：读写 S3 里的 software-list.json / configs/*.json，
 * 维护 software_index（归属、appKey、名称版本）。
 *
 * 写入顺序（错一步就出死链）：
 *   上传新文件：实体 → 配置
 *   删除/更新：配置 → 实体
 */
import { db, nowIso } from "../db.ts";
import { badRequest, conflict, forbidden, notFound } from "../http.ts";
import { S3Client } from "./s3.ts";
import type { StorageRow } from "./storages.ts";
import { s3For } from "./storages.ts";

export type SoftwareEntry = {
  id: string;
  name: string;
  version: string;
  configUrl: string;
  [key: string]: unknown;
};

export type ConfigFile = {
  fileName: string;
  originalFileName: string;
  size: number;
  lastModified: string;
  downloadUrl?: string;
  active: boolean;
  selfExtracting: boolean;
  selfExtract?: boolean;
  md5: string;
  storageKey: string;
  [key: string]: unknown;
};

export type SoftwareConfig = {
  softwareId: string;
  name: string;
  version: string;
  styleType?: number;
  log?: string;
  info?: Record<string, unknown>;
  directories?: string[];
  files: ConfigFile[];
  [key: string]: unknown;
};

export function client(storage: StorageRow): S3Client {
  return s3For(storage);
}

export function appKeyOf(storage: StorageRow, softId: string): string {
  return `${storage.slug}-${softId}`;
}

/** 相对路径：统一 /，禁止 .. 和反斜杠 */
export function sanitizePath(raw: string): string {
  const value = String(raw ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
  if (!value) return "";
  if (value.includes("..")) throw badRequest("路径不合法");
  if (/[\u0000-\u001f]/.test(value)) throw badRequest("路径包含非法字符");
  if (value.split("/").some((seg) => seg === "" || seg === ".")) throw badRequest("路径不合法");
  if (value.length > 300) throw badRequest("路径太长");
  return value;
}

export function objectKey(softId: string, relPath: string): string {
  return `UPdate/${softId}/${relPath}`;
}

/** 存储名：时间戳_随机5位_MD5，不带后缀 */
export function storedName(md5: string): string {
  const ts = Math.floor(Date.now() / 1000).toString();
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let rand = "";
  for (let i = 0; i < 5; i++) rand += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${ts}_${rand}_${md5}`;
}

/* ---------------- 软件列表 ---------------- */

export async function readList(storage: StorageRow): Promise<SoftwareEntry[]> {
  const text = await client(storage).getText("software-list.json");
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as SoftwareEntry[]) : [];
  } catch {
    throw badRequest("software-list.json 解析失败", "LIST_CORRUPT");
  }
}

export async function writeList(storage: StorageRow, list: SoftwareEntry[]): Promise<void> {
  await client(storage).put("software-list.json", JSON.stringify(list, null, 2), "application/json");
}

export async function readConfig(storage: StorageRow, entry: SoftwareEntry): Promise<SoftwareConfig> {
  const key = entry.configUrl || `configs/${entry.id}.json`;
  const text = await client(storage).getText(key);
  if (text === null) throw notFound("程序配置不存在", "CONFIG_NOT_FOUND");
  try {
    return JSON.parse(text) as SoftwareConfig;
  } catch {
    throw badRequest("程序配置解析失败", "CONFIG_CORRUPT");
  }
}

export async function writeConfig(storage: StorageRow, config: SoftwareConfig): Promise<void> {
  const key = `configs/${config.softwareId}.json`;
  await client(storage).put(key, JSON.stringify(config, null, 2), "application/json");
}

/* ---------------- 归属索引 ---------------- */

export type IndexRow = {
  storage_id: number;
  soft_id: string;
  app_key: string;
  name: string;
  version: string;
  owner_id: number | null;
  updated_at: string;
};

export function indexOf(storageId: number, softId: string): IndexRow | null {
  const row = db
    .prepare("SELECT * FROM software_index WHERE storage_id = ? AND soft_id = ?")
    .get(storageId, softId) as IndexRow | undefined;
  return row ?? null;
}

export function upsertIndex(storage: StorageRow, softId: string, ownerId: number, name: string, version: string): void {
  db.prepare(
    `INSERT INTO software_index (storage_id, soft_id, app_key, name, version, owner_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(storage_id, soft_id) DO UPDATE SET
       app_key = excluded.app_key, name = excluded.name, version = excluded.version,
       owner_id = COALESCE(software_index.owner_id, excluded.owner_id), updated_at = excluded.updated_at`,
  ).run(storage.id, softId, appKeyOf(storage, softId), name, version, ownerId, nowIso());
}

export function dropIndex(storageId: number, softId: string): void {
  db.prepare("DELETE FROM software_index WHERE storage_id = ? AND soft_id = ?").run(storageId, softId);
}

/** 只有软件的创建者（或该私有库的主人）能改 */
export function assertCanEdit(storage: StorageRow, softId: string, userId: number, isOwner: boolean): void {
  if (isOwner) return;
  const row = indexOf(storage.id, softId);
  if (row && row.owner_id === userId) return;
  if (!row && storage.is_public === 0 && storage.owner_id === userId) return;
  throw forbidden("只能修改自己发布的程序", "NOT_SOFTWARE_OWNER");
}

export function listIndexedByOwner(storageId: number, ownerId: number): IndexRow[] {
  return db
    .prepare("SELECT * FROM software_index WHERE storage_id = ? AND owner_id = ?")
    .all(storageId, ownerId) as IndexRow[];
}

/* ---------------- 软件 CRUD ---------------- */

export async function createSoftware(
  storage: StorageRow,
  ownerId: number,
  input: { name: string; version: string; desc?: string; log?: string },
): Promise<{ entry: SoftwareEntry; config: SoftwareConfig }> {
  const list = await readList(storage);
  const id = nextSoftId(list);
  const entry: SoftwareEntry = {
    id,
    name: input.name,
    version: input.version,
    configUrl: `configs/${id}.json`,
  };
  const config: SoftwareConfig = {
    softwareId: id,
    name: input.name,
    version: input.version,
    styleType: 0,
    log: input.log ?? "",
    info: { description: input.desc ?? "" },
    directories: [],
    files: [],
  };
  // 先写配置，再写列表：列表是索引，最后出现才不会指向空
  await writeConfig(storage, config);
  await writeList(storage, [...list, entry]);
  upsertIndex(storage, id, ownerId, entry.name, entry.version);
  return { entry, config };
}

function nextSoftId(list: SoftwareEntry[]): string {
  const used = new Set(list.map((s) => String(s.id)));
  for (let i = 0; i < 500; i++) {
    const id = `S${String(1001 + Math.floor(Math.random() * 8000))}`;
    if (!used.has(id)) return id;
  }
  let n = 1001;
  while (used.has(`S${n}`)) n++;
  return `S${n}`;
}

export async function updateSoftware(
  storage: StorageRow,
  softId: string,
  patch: { name?: string; version?: string; log?: string; styleType?: number },
): Promise<{ entry: SoftwareEntry; config: SoftwareConfig }> {
  const list = await readList(storage);
  const entry = list.find((s) => String(s.id) === softId);
  if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
  const config = await readConfig(storage, entry);
  if (patch.version !== undefined) {
    config.version = patch.version;
    entry.version = patch.version;
  }
  if (patch.name !== undefined) {
    config.name = patch.name;
    entry.name = patch.name;
  }
  if (patch.log !== undefined) config.log = patch.log;
  if (patch.styleType !== undefined) config.styleType = patch.styleType;
  await writeConfig(storage, config);
  await writeList(storage, list);
  const idx = indexOf(storage.id, softId);
  db.prepare("UPDATE software_index SET name = ?, version = ?, updated_at = ? WHERE storage_id = ? AND soft_id = ?").run(
    entry.name,
    entry.version,
    nowIso(),
    storage.id,
    softId,
  );
  if (!idx) upsertIndex(storage, softId, storage.owner_id ?? 0, entry.name, entry.version);
  return { entry, config };
}

/** 删除软件：配置 → 列表 → 实体（按前缀遍历，含孤儿） */
export async function deleteSoftware(storage: StorageRow, softId: string): Promise<{ deletedObjects: number }> {
  const list = await readList(storage);
  const entry = list.find((s) => String(s.id) === softId);
  if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");

  // 1. 配置与列表先摘掉，客户端立刻看不到
  await client(storage).delete(`configs/${softId}.json`);
  await writeList(storage, list.filter((s) => String(s.id) !== softId));
  dropIndex(storage.id, softId);

  // 2. 再删实体，按前缀遍历（不依赖 files[]，避免孤儿）
  let deleted = 0;
  let token: string | undefined;
  do {
    const page = await client(storage).listPage(`UPdate/${softId}/`, { maxKeys: 1000, token });
    for (const item of page.items) {
      await client(storage).delete(item.key);
      deleted++;
    }
    token = page.nextToken ?? undefined;
  } while (token);

  return { deletedObjects: deleted };
}

/* ---------------- 文件 ---------------- */

export const FILE_CAP = 5000;

export async function appendFile(
  storage: StorageRow,
  softId: string,
  file: ConfigFile,
): Promise<{ config: SoftwareConfig; index: number }> {
  const list = await readList(storage);
  const entry = list.find((s) => String(s.id) === softId);
  if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
  const config = await readConfig(storage, entry);
  if (!Array.isArray(config.files)) config.files = [];
  if (config.files.length >= FILE_CAP) throw conflict("单个程序文件数量已达上限");
  config.files.push(file);
  syncDirectories(config);
  await writeConfig(storage, config);
  return { config, index: config.files.length - 1 };
}

export async function removeFile(
  storage: StorageRow,
  softId: string,
  index: number,
): Promise<{ removed: ConfigFile; config: SoftwareConfig }> {
  const list = await readList(storage);
  const entry = list.find((s) => String(s.id) === softId);
  if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
  const config = await readConfig(storage, entry);
  const file = config.files?.[index];
  if (!file) throw notFound("文件不存在", "FILE_NOT_FOUND");

  // 先改配置，再删实体：中途失败最多留孤儿，不会给客户端死链
  config.files.splice(index, 1);
  syncDirectories(config);
  await writeConfig(storage, config);
  await client(storage).delete(file.storageKey || objectKey(softId, file.fileName));
  return { removed: file, config };
}

export async function patchFile(
  storage: StorageRow,
  softId: string,
  index: number,
  patch: { active?: boolean; selfExtracting?: boolean },
): Promise<{ file: ConfigFile; config: SoftwareConfig }> {
  const list = await readList(storage);
  const entry = list.find((s) => String(s.id) === softId);
  if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
  const config = await readConfig(storage, entry);
  const file = config.files?.[index];
  if (!file) throw notFound("文件不存在", "FILE_NOT_FOUND");
  if (patch.selfExtracting !== undefined) {
    if (patch.selfExtracting && !(file.originalFileName || "").toLowerCase().endsWith(".zip")) {
      throw badRequest("只有 .zip 文件可以标记为自解压", "NOT_ZIP");
    }
    file.selfExtracting = patch.selfExtracting;
    delete file.selfExtract;
  }
  if (patch.active !== undefined) file.active = patch.active;
  await writeConfig(storage, config);
  return { file, config };
}

/** 目录由文件路径自动生成，手动目录（empty 目录）保留 */
export function syncDirectories(config: SoftwareConfig): void {
  const set = new Set<string>(Array.isArray(config.directories) ? config.directories : []);
  for (const file of config.files ?? []) {
    const parts = String(file.fileName ?? "").split("/").slice(0, -1);
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      set.add(path);
    }
  }
  config.directories = [...set].sort();
}

/** 对账：按该用户名下的软件配置累加真实大小 */
export async function actualUsageOfOwner(storage: StorageRow, ownerId: number): Promise<number> {
  const rows = listIndexedByOwner(storage.id, ownerId);
  let total = 0;
  for (const row of rows) {
    try {
      const list = await readList(storage);
      const entry = list.find((s) => String(s.id) === row.soft_id);
      if (!entry) continue;
      const config = await readConfig(storage, entry);
      for (const file of config.files ?? []) total += Number(file.size ?? 0);
    } catch {
      /* 单个软件读失败不影响其它 */
    }
  }
  return total;
}
