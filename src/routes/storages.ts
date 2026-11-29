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

  /** 读取桶现有 CORS */
  routes.push({
    method: "GET",
    pattern: "/api/storages/:id/cors",
    auth: "user",
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (row.owner_id !== user.id && user.role !== "owner") {
        throw forbidden("只有库的所有者能看 CORS", "OWNER_ONLY");
      }
      if (row.kind === "local") throw badRequest("本地库不需要配置 CORS", "NOT_NEEDED");
      const store = blobFor(row);
      if (!store.getCors) throw badRequest("当前存储不支持读取 CORS", "NOT_SUPPORTED");
      try {
        return ok({ cors: await store.getCors() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw badRequest(`读取 CORS 失败：${msg}`, "CORS_READ_FAILED");
      }
    },
  });

  /** 一键写入桶级 CORS：来源就是当前后台地址 */
  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/cors",
    auth: "user",
    limit: 10,
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const id = Number(ctx.params.id);
      const row = getStorageOrThrow(id);
      if (row.owner_id !== user.id && user.role !== "owner") {
        throw forbidden("只有库的所有者能改 CORS", "OWNER_ONLY");
      }
      if (row.kind === "local") {
        throw badRequest("本地库走本服务，不需要配置 CORS", "NOT_NEEDED");
      }
      const raw = (ctx.body as any)?.origin ?? ctx.req.headers.origin ?? "";
      const origin = String(raw).trim().replace(/\/+$/, "");
      if (!/^https?:\/\/[^/\s]+$/i.test(origin) || origin.includes("*")) {
        throw badRequest("来源格式不对，应形如 https://update.example.com", "BAD_ORIGIN");
      }
      const store = blobFor(row);
      if (!store.putCors) throw badRequest("当前存储不支持写入 CORS", "NOT_SUPPORTED");
      try {
        await store.putCors([origin]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code;
        const reason = code ? `${code}` : msg;
        throw badRequest(
          `自动设置 CORS 失败，需要手动设置（${reason}）。请到存储控制台按「接口说明 → S3 配置」里的 XML 手工添加一次，或给 RAM 补上 PutBucketCors 权限。`,
          "CORS_FAILED",
        );
      }
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "storage.cors",
        targetType: "storage",
        targetId: id,
        ip: clientIp(ctx.req),
        detail: { origin },
      });
      return ok({ origin });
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

