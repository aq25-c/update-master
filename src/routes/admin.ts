/**
 * 管理员接口：用户列表、封禁/解封、查看审计。
 */
import { bodyInt, bodyStr, clientIp, ok, badRequest } from "../http.ts";
import type { Route } from "../http.ts";
import { requireOwner } from "../auth.ts";
import { findById, listUsers, publicUser, setStatus } from "../store/users.ts";
import { listAudit, audit } from "../store/audit.ts";
import { db } from "../db.ts";
import { config } from "../config.ts";
import { getStorageOrThrow, grantStorage, listGrants, revokeStorageGrant } from "../store/storages.ts";

export function registerAdminRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/admin/users",
    auth: "owner",
    handler: (ctx) => {
      const rows = listUsers();
      return ok({
        users: rows.map((u) => ({
          id: u.id,
          username: u.username,
          role: u.role,
          status: u.status,
          createdAt: u.created_at,
          lastLoginAt: u.last_login_at,
        })),
      });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/admin/users/:id",
    auth: "owner",
    handler: (ctx) => {
      const owner = requireOwner(ctx);
      const id = Number(ctx.params.id);
      if (id === owner.id) throw badRequest("不能修改自己的账号状态");
      const target = findById(id);
      if (!target) throw badRequest("用户不存在");
      const status = ctx.body.status === undefined ? undefined : bodyStr(ctx.body, "status", { max: 16 });
      if (status !== undefined && status !== "active" && status !== "suspended") {
        throw badRequest("status 只能是 active 或 suspended");
      }
      if (status) {
        setStatus(id, status);
        audit({
          actorId: owner.id,
          actorName: owner.username,
          action: "admin.user_status",
          targetType: "user",
          targetId: id,
          ip: clientIp(ctx.req),
          detail: { from: target.status, to: status },
        });
      }
      const fresh = findById(id)!;
      return ok({ user: publicUser(fresh) });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/admin/quotas",
    auth: "owner",
    handler: (ctx) => {
      const storageId = ctx.query.get("storageId");
      const storages = (
        db.prepare("SELECT * FROM storages WHERE is_public = 1 ORDER BY id").all() as Array<{
          id: number;
          name: string;
          slug: string;
        }>
      ).map((s) => {
        const def = db
          .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = 0")
          .get(s.id) as { quota_bytes: number } | undefined;
        const users = db
          .prepare(
            `SELECT u.id, u.username, u.role, u.status,
                    COALESCE(q.quota_bytes, ?) AS quota_bytes,
                    COALESCE(us.used_bytes, 0) AS used_bytes
             FROM users u
             LEFT JOIN quotas q ON q.storage_id = ? AND q.user_id = u.id
             LEFT JOIN usage us ON us.storage_id = ? AND us.user_id = u.id
             WHERE u.role = 'user'
             ORDER BY u.id`,
          )
          .all(Number(def?.quota_bytes ?? config.defaultQuotaBytes), s.id, s.id) as Array<{
          id: number;
          username: string;
          status: string;
          quota_bytes: number;
          used_bytes: number;
        }>;
        return {
          id: s.id,
          name: s.name,
          slug: s.slug,
          defaultQuotaBytes: Number(def?.quota_bytes ?? config.defaultQuotaBytes),
          users: users.map((u) => ({
            userId: u.id,
            username: u.username,
            status: u.status,
            quotaBytes: Number(u.quota_bytes),
            usedBytes: Number(u.used_bytes),
          })),
        };
      });
      const filtered = storageId ? storages.filter((s) => s.id === Number(storageId)) : storages;
      return ok({ storages: filtered, maxFileBytes: config.maxFileBytes });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/admin/quotas",
    auth: "owner",
    handler: (ctx) => {
      const owner = requireOwner(ctx);
      const storageId = bodyInt(ctx.body, "storageId", { min: 1 });
      const userId = bodyInt(ctx.body, "userId", { min: 0 });
      const quotaBytes = bodyInt(ctx.body, "quotaBytes", { min: 0 });
      const storage = db.prepare("SELECT id, name, is_public FROM storages WHERE id = ?").get(storageId) as
        | { id: number; name: string; is_public: number }
        | undefined;
      if (!storage) throw badRequest("库不存在");
      if (storage.is_public !== 1) throw badRequest("只有公共库才有配额");
      if (userId > 0 && !findById(userId)) throw badRequest("用户不存在");
      if (quotaBytes > 1024 * 1024 * 1024 * 1024) throw badRequest("配额不能超过 1TB");

      const before = db
        .prepare("SELECT quota_bytes FROM quotas WHERE storage_id = ? AND user_id = ?")
        .get(storageId, userId) as { quota_bytes: number } | undefined;
      db.prepare(
        `INSERT INTO quotas (storage_id, user_id, quota_bytes) VALUES (?, ?, ?)
         ON CONFLICT(storage_id, user_id) DO UPDATE SET quota_bytes = excluded.quota_bytes`,
      ).run(storageId, userId, quotaBytes);

      audit({
        actorId: owner.id,
        actorName: owner.username,
        action: "quota.set",
        targetType: "quota",
        targetId: `${storageId}:${userId}`,
        ip: clientIp(ctx.req),
        detail: {
          storage: storage.name,
          userId: userId || "default",
          from: before?.quota_bytes ?? null,
          to: quotaBytes,
        },
      });
      return ok({ storageId, userId, quotaBytes });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/admin/storages/:id/grants",
    auth: "owner",
    handler: (ctx) => {
      const owner = requireOwner(ctx);
      const storage = getStorageOrThrow(Number(ctx.params.id));
      if (storage.is_public === 0 && storage.owner_id !== owner.id) {
        throw badRequest("只能查看自己库的授权");
      }
      const grantRows = listGrants(storage.id);
      const granted = new Map(grantRows.map((g) => [g.userId, g]));
      const users = db
        .prepare("SELECT id, username, role, status FROM users WHERE role = 'user' ORDER BY id")
        .all() as Array<{ id: number; username: string; status: string }>;
      return ok({
        storage: { id: storage.id, name: storage.name, isPublic: storage.is_public === 1 },
        users: users.map((u) => ({
          userId: u.id,
          username: u.username,
          status: u.status,
          granted: granted.has(u.id),
          quotaBytes: granted.get(u.id)?.quotaBytes ?? null,
          usedBytes: granted.get(u.id)?.usedBytes ?? 0,
        })),
      });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/admin/storages/:id/grants",
    auth: "owner",
    handler: (ctx) => {
      const owner = requireOwner(ctx);
      const storage = getStorageOrThrow(Number(ctx.params.id));
      const userId = bodyInt(ctx.body, "userId", { min: 1 });
      const granted = ctx.body.granted === true || ctx.body.granted === "true";
      const target = findById(userId);
      if (!target) throw badRequest("用户不存在");
      let quotaBytes: number | null = null;
      if (ctx.body.quotaBytes !== undefined && ctx.body.quotaBytes !== null && ctx.body.quotaBytes !== "") {
        quotaBytes = bodyInt(ctx.body, "quotaBytes", { min: 0 });
      }
      if (granted) grantStorage(storage.id, userId, owner.id, quotaBytes);
      else revokeStorageGrant(storage.id, userId);
      audit({
        actorId: owner.id,
        actorName: owner.username,
        action: granted ? "storage.grant" : "storage.revoke",
        targetType: "storage",
        targetId: `${storage.id}:${userId}`,
        ip: clientIp(ctx.req),
        detail: { storage: storage.name, user: target.username },
      });
      return ok({ storageId: storage.id, userId, granted });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/admin/audit",
    auth: "owner",
    handler: (ctx) => {
      const before = ctx.query.get("before");
      const rows = listAudit({
        limit: Number(ctx.query.get("limit") ?? 50),
        before: before ? Number(before) : undefined,
      });
      return ok({ items: rows });
    },
  });
}

