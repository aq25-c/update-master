/**
 * 库（S3 连接）：公共库 + 用户私有库。
 * SecretKey 加密存储，接口只回掩码。
 */
import { db, nowIso } from "../db.ts";
import { config } from "../config.ts";
import { decryptSecret, encryptSecret, maskSecret } from "../crypto.ts";
import { badRequest, conflict, forbidden, notFound } from "../http.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { S3Client } from "./s3.ts";
import { quotaSummary } from "./quota.ts";

export type StorageRow = {
  id: number;
  slug: string;
  owner_id: number | null;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  access_key: string;
  secret_enc: string;
  secret_iv: string;
  prefix: string;
  public_url: string;
  is_public: number;
  force_path_style: number;
  kind: "s3" | "local";
  max_bytes: number | null;
  created_at: string;
};

export type StorageInput = {
  name: string;
  endpoint: string;
  region?: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  prefix?: string;
  publicUrl?: string;
  forcePathStyle?: boolean;
  kind?: "s3" | "local";
  maxBytes?: number | null;
};

function trimSlash(v: string): string {
  return v.replace(/\/+$/, "");
}

export function normalizeEndpoint(raw: string): string {
  const value = trimSlash(raw.trim());
  if (!/^https?:\/\//i.test(value)) throw badRequest("Endpoint 必须以 http:// 或 https:// 开头");
  const url = new URL(value);
  if (config.publicUrl.startsWith("https://") && url.protocol !== "https:") {
    throw badRequest("站点是 HTTPS，存储地址也必须用 HTTPS");
  }
  return value;
}

export function sanitizePrefix(raw: string | undefined): string {
  const value = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!value) return "";
  if (value.includes("..")) throw badRequest("路径前缀不合法");
  return value;
}

export function listStorages(userId: number): Array<StorageRow & { usedBytes: number; quotaBytes: number }> {
  const rows = db
    .prepare(
      `SELECT * FROM storages
       WHERE is_public = 1 OR owner_id = ?
          OR id IN (SELECT storage_id FROM storage_grants WHERE user_id = ?)
       ORDER BY is_public DESC, owner_id IS NOT NULL, id ASC`,
    )
    .all(userId, userId) as StorageRow[];
  return rows.map((row) => {
    const used = db
      .prepare("SELECT used_bytes FROM usage WHERE storage_id = ? AND user_id = ?")
      .get(row.id, userId) as { used_bytes: number } | undefined;
    return {
      ...row,
      quotaBytes: row.is_public === 1 ? quotaFor(row.id, userId) : 0,
      usedBytes: Number(used?.used_bytes ?? 0),
    };
  });
}

export function quotaFor(storageId: number, userId: number): number {
  const own = db
    .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = ?")
    .get(storageId, userId) as { quota_bytes: number } | undefined;
  if (own) return Number(own.quota_bytes);
  const def = db
    .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = 0")
    .get(storageId) as { quota_bytes: number } | undefined;
  return Number(def?.quota_bytes ?? config.defaultQuotaBytes);
}

export function getStorage(id: number): StorageRow | null {
  const row = db.prepare("SELECT * FROM storages WHERE id = ?").get(id) as StorageRow | undefined;
  return row ?? null;
}

export function getStorageOrThrow(id: number): StorageRow {
  const row = getStorage(id);
  if (!row) throw notFound("库不存在", "STORAGE_NOT_FOUND");
  return row;
}

export function canUse(row: StorageRow, userId: number): boolean {
  if (row.is_public === 1 || row.owner_id === userId) return true;
  const grant = db
    .prepare("SELECT 1 FROM storage_grants WHERE storage_id = ? AND user_id = ?")
    .get(row.id, userId);
  return !!grant;
}

/** 管理员把自己的私有库（或公共库）授权给指定用户 */
export function grantStorage(
  storageId: number,
  userId: number,
  grantedBy: number,
  quotaBytes: number | null = null,
): void {
  const row = getStorageOrThrow(storageId);
  if (row.is_public === 0 && row.owner_id !== grantedBy) {
    throw forbidden("只能授权自己的库", "NOT_STORAGE_OWNER");
  }
  db.prepare(
    `INSERT INTO storage_grants (storage_id, user_id, granted_by, quota_bytes, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(storage_id, user_id) DO UPDATE SET quota_bytes = excluded.quota_bytes`,
  ).run(storageId, userId, grantedBy, quotaBytes, nowIso());
}

export function revokeStorageGrant(storageId: number, userId: number): void {
  db.prepare("DELETE FROM storage_grants WHERE storage_id = ? AND user_id = ?").run(storageId, userId);
}

export function listGrants(
  storageId: number,
): Array<{ userId: number; username: string; quotaBytes: number | null; usedBytes: number; createdAt: string }> {
  return db
    .prepare(
      `SELECT g.user_id AS userId, u.username, g.quota_bytes AS quotaBytes,
              COALESCE((SELECT used_bytes FROM usage WHERE storage_id = g.storage_id AND user_id = g.user_id), 0) AS usedBytes,
              g.created_at AS createdAt
       FROM storage_grants g JOIN users u ON u.id = g.user_id
       WHERE g.storage_id = ? ORDER BY u.id`,
    )
    .all(storageId) as Array<{ userId: number; username: string; quotaBytes: number | null; usedBytes: number; createdAt: string }>;
}

export function storageAccess(userId: number, row: StorageRow): "owner" | "public" | "granted" | "none" {
  if (row.owner_id === userId) return "owner";
  if (row.is_public === 1) return "public";
  if (canUse(row, userId)) return "granted";
  return "none";
}

export function requireStorageAccess(id: number, userId: number, write: boolean): StorageRow {
  const row = getStorageOrThrow(id);
  if (!canUse(row, userId)) throw forbidden("无权访问这个库");
  if (write && row.is_public === 1 && row.owner_id !== userId) {
    // 公共库只有管理员能改配置；普通用户只能读写里面的文件
    throw forbidden("公共库配置只有管理员能修改", "STORAGE_READONLY");
  }
  return row;
}

/** 库对外标识：appKey = `${slug}-${软件ID}` */
function generateSlug(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 20; attempt++) {
    let body = "";
    for (let i = 0; i < 6; i++) body += alphabet[Math.floor(Math.random() * alphabet.length)];
    const slug = `lib-${body}`;
    const exists = db.prepare("SELECT 1 FROM storages WHERE slug = ?").get(slug);
    if (!exists) return slug;
  }
  return `lib-${Date.now().toString(36)}`;
}

export function getStorageBySlug(slug: string): StorageRow | null {
  const row = db.prepare("SELECT * FROM storages WHERE slug = ?").get(slug) as StorageRow | undefined;
  return row ?? null;
}

export function createStorage(ownerId: number | null, input: StorageInput, isPublic = false): StorageRow {
  if (isPublic && ownerId !== null) throw forbidden("只有管理员能创建公共库");
  const name = input.name.trim();
  if (name.length < 1 || name.length > 40) throw badRequest("库名称 1–40 个字");
  const kind = input.kind === "local" ? "local" : "s3";
  if (kind === "local" && ownerId === null) throw badRequest("本地库必须有归属用户");
  if (kind === "local" && isPublic) throw badRequest("本地库不能设为公共库");

  let endpoint: string;
  let bucket: string;
  let accessKey = "";
  let enc = "";
  let iv = "";
  let publicUrl = "";

  if (kind === "local") {
    endpoint = "local://";
    bucket = "local";
    const max = input.maxBytes === undefined || input.maxBytes === null ? config.localDefaultMax : Number(input.maxBytes);
    if (!Number.isFinite(max) || max < 1024 * 1024) throw badRequest("本地库容量至少 1MB");
    if (max > 1024 * 1024 * 1024 * 1024) throw badRequest("本地库容量不能超过 1TB");
    input.maxBytes = max;
  } else {
    endpoint = normalizeEndpoint(input.endpoint);
    bucket = input.bucket.trim();
    if (!bucket) throw badRequest("Bucket 不能为空");
    if (!input.accessKey.trim()) throw badRequest("AccessKey 不能为空");
    if (!input.secretKey) throw badRequest("SecretKey 不能为空");
    const secret = encryptSecret(input.secretKey, config.masterKey);
    accessKey = input.accessKey.trim();
    enc = secret.enc;
    iv = secret.iv;
    publicUrl = trimSlash(input.publicUrl?.trim() || `${endpoint}/${bucket}`);
  }

  const slug = generateSlug();
  const info = db
    .prepare(
      `INSERT INTO storages
       (slug, owner_id, name, endpoint, region, bucket, access_key, secret_enc, secret_iv,
        prefix, public_url, is_public, force_path_style, kind, max_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      slug,
      ownerId,
      name,
      endpoint,
      input.region?.trim() || "us-east-1",
      bucket,
      accessKey,
      enc,
      iv,
      sanitizePrefix(input.prefix),
      publicUrl,
      isPublic ? 1 : 0,
      input.forcePathStyle === false ? 0 : 1,
      kind,
      kind === "local" ? Number(input.maxBytes) : null,
      nowIso(),
    );
  const id = Number(info.lastInsertRowid);
  if (kind === "local") {
    mkdirSync(join(config.localRoot, slug), { recursive: true });
  }
  if (isPublic) {
    db.prepare(
      "INSERT OR IGNORE INTO quotas (storage_id, user_id, quota_bytes) VALUES (?, 0, ?)",
    ).run(id, config.defaultQuotaBytes);
  }
  return getStorageOrThrow(id);
}

export function updateStorage(id: number, input: Partial<StorageInput>): StorageRow {
  const row = getStorageOrThrow(id);
  const sets: string[] = [];
  const args: Array<string | number> = [];
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw badRequest("库名称不能为空");
    sets.push("name = ?");
    args.push(name);
  }
  if (input.endpoint !== undefined) {
    sets.push("endpoint = ?");
    args.push(normalizeEndpoint(input.endpoint));
  }
  if (input.region !== undefined) {
    sets.push("region = ?");
    args.push(input.region.trim() || "us-east-1");
  }
  if (input.bucket !== undefined) {
    if (!input.bucket.trim()) throw badRequest("Bucket 不能为空");
    sets.push("bucket = ?");
    args.push(input.bucket.trim());
  }
  if (input.accessKey !== undefined) {
    if (!input.accessKey.trim()) throw badRequest("AccessKey 不能为空");
    sets.push("access_key = ?");
    args.push(input.accessKey.trim());
  }
  if (input.secretKey) {
    const { enc, iv } = encryptSecret(input.secretKey, config.masterKey);
    sets.push("secret_enc = ?", "secret_iv = ?");
    args.push(enc, iv);
  }
  if (input.prefix !== undefined) {
    sets.push("prefix = ?");
    args.push(sanitizePrefix(input.prefix));
  }
  if (input.publicUrl !== undefined) {
    sets.push("public_url = ?");
    args.push(trimSlash(input.publicUrl.trim()));
  }
  if (input.forcePathStyle !== undefined) {
    sets.push("force_path_style = ?");
    args.push(input.forcePathStyle ? 1 : 0);
  }
  if (input.maxBytes !== undefined && row.kind === "local") {
    const max = Number(input.maxBytes);
    if (!Number.isFinite(max) || max < 1024 * 1024) throw badRequest("本地库容量至少 1MB");
    if (max > 1024 * 1024 * 1024 * 1024) throw badRequest("本地库容量不能超过 1TB");
    sets.push("max_bytes = ?");
    args.push(max);
  }
  if (sets.length === 0) return row;
  db.prepare(`UPDATE storages SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
  return getStorageOrThrow(id);
}

export async function deleteStorage(id: number): Promise<void> {
  const row = getStorageOrThrow(id);
  if (row.is_public === 1) throw forbidden("公共库不能删除", "PUBLIC_STORAGE");
  const used = db
    .prepare("SELECT COUNT(*) AS n FROM software_index WHERE storage_id = ?")
    .get(id) as { n: number };
  if (Number(used.n) > 0) throw conflict("库里还有软件，先删掉或迁移后再删库", "STORAGE_IN_USE");
  db.prepare("DELETE FROM storages WHERE id = ?").run(id);
  if (row.kind === "local") {
    try {
      const { rmSync } = await import("node:fs");
      rmSync(join(config.localRoot, row.slug), { recursive: true, force: true });
    } catch {
      /* 目录删不掉不影响记录 */
    }
  }
}

export function setDefaultStorage(userId: number, storageId: number | null): void {
  if (storageId !== null) {
    const row = getStorageOrThrow(storageId);
    if (!canUse(row, userId)) throw forbidden("无权使用这个库");
  }
  db.prepare(
    `INSERT INTO user_settings (user_id, default_storage_id) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET default_storage_id = excluded.default_storage_id`,
  ).run(userId, storageId);
}

export function getDefaultStorageId(userId: number): number | null {
  const row = db
    .prepare("SELECT default_storage_id FROM user_settings WHERE user_id = ?")
    .get(userId) as { default_storage_id: number | null } | undefined;
  return row?.default_storage_id ?? null;
}

export function s3For(row: StorageRow): S3Client {
  return new S3Client({
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKey: row.access_key,
    secretKey: decryptSecret(row.secret_enc, row.secret_iv, config.masterKey),
    prefix: row.prefix,
    forcePathStyle: row.force_path_style === 1,
  });
}

export function storageView(row: StorageRow, userId: number) {
  const q = quotaSummary(row, userId);
  const isPublic = row.is_public === 1;
  return {
    id: row.id,
    slug: row.slug,
    appKeyPrefix: row.slug,
    name: row.name,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKey: row.access_key,
    secretKey: "****",
    prefix: row.prefix,
    publicUrl: row.public_url,
    isPublic: row.is_public === 1,
    kind: row.kind ?? "s3",
    maxBytes: row.max_bytes,
    access: storageAccess(userId, row),
    forcePathStyle: row.force_path_style === 1,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    quota: {
      quotaBytes: q.quotaBytes,
      usedBytes: q.usedBytes,
      percent: q.percent,
      unlimited: q.unlimited,
    },
  };
}

/** 首次启动：把环境变量里的单桶配置导入成公共库 */
export function ensureLegacyStorage(): void {
  const legacy = config.legacyS3;
  if (!legacy.endpoint || !legacy.bucket || !legacy.accessKey || !legacy.secretKey) return;
  const exists = db
    .prepare("SELECT id FROM storages WHERE is_public = 1 AND endpoint = ? AND bucket = ?")
    .get(legacy.endpoint, legacy.bucket) as { id: number } | undefined;
  if (exists) return;
  createStorage(
    null,
    {
      name: "默认公共库",
      endpoint: legacy.endpoint,
      region: legacy.region,
      bucket: legacy.bucket,
      accessKey: legacy.accessKey,
      secretKey: legacy.secretKey,
      prefix: legacy.prefix,
      publicUrl: legacy.publicUrl,
      forcePathStyle: legacy.forcePathStyle,
    },
    true,
  );
}
