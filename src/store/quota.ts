/**
 * 配额：预占 → 记账 → 对账。
 *
 * 规则：
 *   - 公共库：按 quotas 表（默认 + 用户单独）
 *   - 自己的私有库：不限
 *   - 被授权的私有库：按 storage_grants.quota_bytes（NULL = 不限）
 */
import { db, nowIso, withTx } from "../db.ts";
import { config } from "../config.ts";
import { badRequest, forbidden } from "../http.ts";
import { randomToken } from "../crypto.ts";
import type { StorageRow } from "./storages.ts";

export type QuotaInfo = {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  remainingBytes: number;
  percent: number;
  unlimited: boolean;
};

function grantQuotaOf(storageId: number, userId: number): { found: boolean; quota: number | null } {
  const row = db
    .prepare("SELECT quota_bytes FROM storage_grants WHERE storage_id = ? AND user_id = ?")
    .get(storageId, userId) as { quota_bytes: number | null } | undefined;
  if (!row) return { found: false, quota: null };
  return { found: true, quota: row.quota_bytes === null ? null : Number(row.quota_bytes) };
}

export function usedBytes(storageId: number, userId: number): number {
  const row = db
    .prepare("SELECT used_bytes FROM usage WHERE storage_id = ? AND user_id = ?")
    .get(storageId, userId) as { used_bytes: number } | undefined;
  return Number(row?.used_bytes ?? 0);
}

export function reservedBytes(storageId: number, userId: number): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(bytes), 0) AS n FROM upload_reservations
       WHERE storage_id = ? AND user_id = ? AND expires_at > ?`,
    )
    .get(storageId, userId, nowIso()) as { n: number };
  return Number(row.n ?? 0);
}

/** 计算这个用户在这个库上的配额；unlimited 为 true 时忽略数值 */
export function quotaSummary(storage: StorageRow, userId: number): QuotaInfo {
  const used = usedBytes(storage.id, userId);
  const reserved = reservedBytes(storage.id, userId);

  let quota: number | null;
  if (storage.kind === "local" && storage.owner_id === userId) {
    quota = storage.max_bytes === null || storage.max_bytes === undefined ? config.localDefaultMax : Number(storage.max_bytes);
  } else if (storage.owner_id === userId) {
    quota = null;
  } else if (storage.is_public === 1) {
    const own = db
      .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = ?")
      .get(storage.id, userId) as { quota_bytes: number } | undefined;
    const def = db
      .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = 0")
      .get(storage.id) as { quota_bytes: number } | undefined;
    quota = Number(own?.quota_bytes ?? def?.quota_bytes ?? config.defaultQuotaBytes);
  } else {
    const grant = grantQuotaOf(storage.id, userId);
    quota = grant.found ? grant.quota : 0;
  }

  if (quota === null) {
    return {
      quotaBytes: 0,
      usedBytes: used,
      reservedBytes: reserved,
      remainingBytes: Number.MAX_SAFE_INTEGER,
      percent: 0,
      unlimited: true,
    };
  }
  const quotaBytes = Number(quota);
  return {
    quotaBytes,
    usedBytes: used,
    reservedBytes: reserved,
    remainingBytes: Math.max(0, quotaBytes - used - reserved),
    percent: quotaBytes > 0 ? Math.min(100, Math.round((used / quotaBytes) * 100)) : 0,
    unlimited: false,
  };
}

/** 预占：超额直接拒绝；不限容量的库不需要预占，返回 null */
export function reserve(
  userId: number,
  storage: StorageRow,
  bytes: number,
): { id: string; expiresAt: string } | null {
  if (!Number.isFinite(bytes) || bytes <= 0) throw badRequest("文件大小不合法");
  if (bytes > config.maxFileBytes) {
    throw badRequest(`单个文件最大 ${(config.maxFileBytes / 1024 / 1024 / 1024).toFixed(1)}GB`);
  }
  return withTx(() => {
    const summary = quotaSummary(storage, userId);
    if (summary.unlimited) return null;
    if (bytes > summary.remainingBytes) {
      throw forbidden(
        `空间不足：剩余 ${formatBytes(summary.remainingBytes)}，本次需要 ${formatBytes(bytes)}`,
        "QUOTA_EXCEEDED",
      );
    }
    const id = randomToken(16);
    const expiresAt = new Date(Date.now() + config.reservationTtlMs).toISOString();
    db.prepare(
      "INSERT INTO upload_reservations (id, user_id, storage_id, bytes, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, userId, storage.id, bytes, expiresAt);
    return { id, expiresAt };
  });
}

/** 上传完成：预占转已用 */
export function commit(reservationId: string, userId: number): { storageId: number; bytes: number } {
  return withTx(() => {
    const row = db
      .prepare("SELECT * FROM upload_reservations WHERE id = ? AND user_id = ?")
      .get(reservationId, userId) as
      | { id: string; storage_id: number; bytes: number }
      | undefined;
    if (!row) throw badRequest("预占记录不存在或已失效", "RESERVATION_NOT_FOUND");
    db.prepare("DELETE FROM upload_reservations WHERE id = ?").run(reservationId);
    addUsage(row.storage_id, userId, Number(row.bytes));
    return { storageId: row.storage_id, bytes: Number(row.bytes) };
  });
}

export function release(reservationId: string, userId: number): void {
  db.prepare("DELETE FROM upload_reservations WHERE id = ? AND user_id = ?").run(reservationId, userId);
}

export function addUsage(storageId: number, userId: number, delta: number): void {
  db.prepare(
    `INSERT INTO usage (storage_id, user_id, used_bytes, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(storage_id, user_id) DO UPDATE SET
       used_bytes = MAX(0, used_bytes + excluded.used_bytes),
       updated_at = excluded.updated_at`,
  ).run(storageId, userId, delta, nowIso());
}

/** 对账：用真实值覆盖账面 */
export function setUsage(storageId: number, userId: number, exact: number): { before: number; after: number } {
  const before = usedBytes(storageId, userId);
  db.prepare(
    `INSERT INTO usage (storage_id, user_id, used_bytes, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(storage_id, user_id) DO UPDATE SET used_bytes = excluded.used_bytes, updated_at = excluded.updated_at`,
  ).run(storageId, userId, Math.max(0, exact), nowIso());
  return { before, after: Math.max(0, exact) };
}

export function cleanupReservations(): void {
  db.prepare("DELETE FROM upload_reservations WHERE expires_at <= ?").run(nowIso());
}

export function formatBytes(n: number): string {
  const v = Number(n || 0);
  if (v <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(v) / Math.log(1024)), units.length - 1);
  return `${(v / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
