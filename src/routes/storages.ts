/**
 * 库接口：列表、新增、修改、删除、测试连接、设为默认、读软件列表。
 */
import { badRequest, bodyBool, created, forbidden, notFound, ok } from "../http.ts";
import type { Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { blobFor } from "../store/blob.ts";
import {
  canUse,
  createStorage,
  deleteStorage,
  getStorageOrThrow,
  listStorages,
  requireStorageAccess,
  setDefaultStorage,
  storageView,
  updateStorage,
} from "../store/storages.ts";
import type { StorageInput } from "../store/storages.ts";
import { audit } from "../store/audit.ts";
import { clientIp } from "../http.ts";

function inputFromBody(body: Record<string, unknown>, partial: boolean): Partial<StorageInput> {
  const out: Partial<StorageInput> = {};
  const take = (key: keyof StorageInput) => {
    if (body[key] !== undefined) (out as Record<string, unknown>)[key] = body[key];
  };
  take("name");
  take("endpoint");
  take("region");
  take("bucket");
  take("accessKey");
  take("secretKey");
  take("prefix");
  take("publicUrl");
  take("kind");
  take("maxBytes");
  if (body.forcePathStyle !== undefined) out.forcePathStyle = bodyBool(body, "forcePathStyle", true);
  if (!partial) {
    const kind = out.kind === "local" ? "local" : "s3";
    const required: Array<keyof StorageInput> =
      kind === "local" ? ["name"] : ["name", "endpoint", "bucket", "accessKey", "secretKey"];
    for (const key of required) {
      const value = out[key];
      if (typeof value !== "string" || !value.trim()) throw badRequest(`缺少 ${key}`, "MISSING_FIELD");
    }
  }
  return out;
}

export function registerStorageRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/storages",
    auth: "user",
    handler: (ctx) => {
      const user = requireUser(ctx);
      return ok({ storages: listStorages(user.id).map((row) => storageView(row, user.id)) });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/storages",
    auth: "user",
    limit: 30,
    handler: (ctx) => {
      const user = requireUser(ctx);
      const isPublic = bodyBool(ctx.body, "isPublic", false);
      if (isPublic && user.role !== "owner") {
        throw forbidden("只有管理员能创建公共库", "OWNER_ONLY");
      }
      const kind = ctx.body.kind === "local" ? "local" : "s3";
      if (kind === "local" && user.role !== "owner") {
        throw forbidden("本地库只有管理员能创建", "OWNER_ONLY");
      }
      const input = inputFromBody(ctx.body, false) as StorageInput;
      const row = createStorage(isPublic ? null : user.id, input, isPublic);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "storage.create",
        targetType: "storage",
        targetId: row.id,
        ip: clientIp(ctx.req),
        detail: { name: row.name, bucket: row.bucket, isPublic: row.is_public === 1, kind: row.kind },
      });
      return created({ storage: storageView(row, user.id) });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/storages/:id",
    auth: "user",
    handler: (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (row.is_public === 1) {
        if (user.role !== "owner") throw forbidden("公共库配置只有管理员能修改", "STORAGE_READONLY");
      } else {
        requireStorageAccess(id, user.id, true);
      }
      const updated = updateStorage(id, inputFromBody(ctx.body, true));
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "storage.update",
        targetType: "storage",
        targetId: id,
        ip: clientIp(ctx.req),
        detail: { name: updated.name },
      });
      return ok({ storage: storageView(updated, user.id) });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/storages/:id",
    auth: "user",
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      requireStorageAccess(id, user.id, true);
      await deleteStorage(id);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "storage.delete",
        targetType: "storage",
        targetId: id,
        ip: clientIp(ctx.req),
        detail: { name: row.name, bucket: row.bucket },
      });
      return ok({});
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/test",
    auth: "user",
    limit: 20,
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (!canUse(row, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      const started = Date.now();
      try {
        const result = await blobFor(row).test();
        return ok({ connected: true, ms: Date.now() - started, objects: result.objects });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return ok({ connected: false, ms: Date.now() - started, message });
      }
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/default",
    auth: "user",
    handler: (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (!canUse(row, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      setDefaultStorage(user.id, id);
      return ok({ defaultStorageId: id });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/storages/:id/software",
    auth: "user",
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (!canUse(row, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      const text = await blobFor(row).getText("software-list.json");
      if (text === null) return ok({ items: [], empty: true });
      try {
        const parsed = JSON.parse(text);
        return ok({ items: Array.isArray(parsed) ? parsed : [], empty: false });
      } catch {
        return ok({ items: [], empty: false, corrupt: true });
      }
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/storages/:id/usage",
    auth: "user",
    handler: (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (!canUse(row, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      return ok({ usage: storageView(row, user.id).quota });
    },
  });
}

