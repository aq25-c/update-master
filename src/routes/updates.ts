/**
 * 发布接口：软件增删改、配置读写、文件上传（预签名直传）、启停、删除、对账。
 */
import { badRequest, bodyInt, bodyStr, created, forbidden, notFound, ok } from "../http.ts";
import type { Ctx, Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { canUse, getStorageOrThrow, s3For } from "../store/storages.ts";
import type { StorageRow } from "../store/storages.ts";
import {
  assertCanEdit,
  actualUsageOfOwner,
  appendFile,
  client as s3Client,
  createSoftware,
  deleteSoftware,
  objectKey,
  patchFile,
  readConfig,
  readList,
  removeFile,
  sanitizePath,
  storedName,
  updateSoftware,
  upsertIndex,
} from "../store/updates.ts";
import type { ConfigFile, SoftwareConfig } from "../store/updates.ts";
import { addUsage, commit, formatBytes, quotaSummary, release, reserve, setUsage } from "../store/quota.ts";
import { audit } from "../store/audit.ts";
import { clientIp } from "../http.ts";
import { config } from "../config.ts";
import { invalidateSoftwareCache } from "./public.ts";

type Scoped = { user: { id: number; username: string; role: string }; storage: StorageRow };

function scoped(ctx: Ctx): Scoped {
  const user = requireUser(ctx);
  const storage = getStorageOrThrow(Number(ctx.params.id));
  if (!canUse(storage, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
  if (storage.is_public === 0 && storage.owner_id !== user.id) throw forbidden("无权操作这个库");
  return { user, storage };
}

function isOwner(user: { role: string }): boolean {
  return user.role === "owner";
}

export function registerUpdateRoutes(routes: Route[]): void {
  /* ---------- 软件 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/software",
    auth: "user",
    limit: 60,
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const name = bodyStr(ctx.body, "name", { min: 1, max: 60 });
      const version = bodyStr(ctx.body, "version", { min: 1, max: 40 });
      const desc = bodyStr(ctx.body, "desc", { required: false, max: 500 });
      const log = bodyStr(ctx.body, "log", { required: false, max: 5000 });
      const result = await createSoftware(storage, user.id, { name, version, desc, log });
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "software.create",
        targetType: "software",
        targetId: `${storage.slug}-${result.entry.id}`,
        ip: clientIp(ctx.req),
        detail: { name, version, storageId: storage.id },
      });
      return created({
        software: result.entry,
        config: result.config,
        appKey: `${storage.slug}-${result.entry.id}`,
      });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/storages/:id/software/:softId/config",
    auth: "user",
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const list = await readList(storage);
      const entry = list.find((s) => String(s.id) === softId);
      if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
      const cfg = await readConfig(storage, entry);
      return ok({
        software: entry,
        appKey: `${storage.slug}-${softId}`,
        config: cfg,
        quota: storage.is_public === 1 ? quotaSummary(storage.id, user.id) : null,
        maxFileBytes: config.maxFileBytes,
      });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/storages/:id/software/:softId",
    auth: "user",
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const patch: { name?: string; version?: string; log?: string; styleType?: number } = {};
      if (ctx.body.name !== undefined) patch.name = bodyStr(ctx.body, "name", { min: 1, max: 60 });
      if (ctx.body.version !== undefined) patch.version = bodyStr(ctx.body, "version", { min: 1, max: 40 });
      if (ctx.body.log !== undefined) patch.log = bodyStr(ctx.body, "log", { required: false, max: 20000 });
      if (ctx.body.styleType !== undefined) {
        const style = bodyInt(ctx.body, "styleType", { min: 0 });
        if (style > 1) throw badRequest("styleType 只能是 0 或 1");
        patch.styleType = style;
      }
      const result = await updateSoftware(storage, softId, patch);
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "software.update",
        targetType: "software",
        targetId: `${storage.slug}-${softId}`,
        ip: clientIp(ctx.req),
        detail: patch,
      });
      return ok({ software: result.entry, config: result.config });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/storages/:id/software/:softId",
    auth: "user",
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const list = await readList(storage);
      const entry = list.find((s) => String(s.id) === softId);
      if (!entry) throw notFound("程序不存在", "APP_NOT_FOUND");
      const cfg = await readConfig(storage, entry).catch(() => ({ files: [] as ConfigFile[] }) as SoftwareConfig);
      const bytes = (cfg.files ?? []).reduce((sum, f) => sum + Number(f.size ?? 0), 0);
      const result = await deleteSoftware(storage, softId);
      invalidateSoftwareCache(storage.id);
      if (storage.is_public === 1 && bytes > 0) addUsage(storage.id, user.id, -bytes);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "software.delete",
        targetType: "software",
        targetId: `${storage.slug}-${softId}`,
        ip: clientIp(ctx.req),
        detail: { name: entry.name, version: entry.version, objects: result.deletedObjects, bytes },
      });
      return ok({ deletedObjects: result.deletedObjects, freedBytes: bytes });
    },
  });

  /* ---------- 文件上传 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/software/:softId/files/init",
    auth: "user",
    limit: 120,
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const originalFileName = bodyStr(ctx.body, "originalFileName", { min: 1, max: 255 });
      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { min: 16, max: 64 });
      const dir = sanitizePath(bodyStr(ctx.body, "dir", { required: false, max: 250 }));

      const name = storedName(md5);
      const relPath = dir ? `${dir}/${name}` : name;
      const storageKey = objectKey(softId, relPath);
      const reservation = storage.is_public === 1 ? reserve(user.id, storage.id, size) : null;
      const url = s3Client(storage).presignPut(storageKey, 3600);

      return ok({
        reservationId: reservation?.id ?? "",
        storageKey,
        fileName: relPath,
        url,
        expiresIn: 3600,
        maxFileBytes: config.maxFileBytes,
      });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/software/:softId/files/complete",
    auth: "user",
    limit: 120,
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));

      const reservationId = bodyStr(ctx.body, "reservationId", { required: false, max: 64 });
      const storageKey = bodyStr(ctx.body, "storageKey", { min: 1, max: 400 });
      const fileName = sanitizePath(bodyStr(ctx.body, "fileName", { min: 1, max: 300 }));
      const originalFileName = bodyStr(ctx.body, "originalFileName", { min: 1, max: 255 });
      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { required: false, max: 64 });

      if (!storageKey.startsWith(`UPdate/${softId}/`)) throw badRequest("存储路径不匹配");

      const head = await s3Client(storage).head(storageKey);
      if (!head) {
        if (reservationId) release(reservationId, user.id);
        throw badRequest("对象还没上传成功，请重试", "OBJECT_MISSING");
      }
      if (head.size !== size) {
        if (reservationId) release(reservationId, user.id);
        throw badRequest(`大小不一致：服务器看到 ${head.size} 字节，声明 ${size} 字节`, "SIZE_MISMATCH");
      }

      if (storage.is_public === 1) {
        if (reservationId) commit(reservationId, user.id);
        else addUsage(storage.id, user.id, size);
      }

      const file: ConfigFile = {
        fileName,
        originalFileName,
        size,
        lastModified: new Date().toISOString(),
        active: true,
        selfExtracting: false,
        md5,
        storageKey,
      };
      const { config: cfg, index } = await appendFile(storage, softId, file);
      invalidateSoftwareCache(storage.id);
      upsertIndex(storage, softId, user.id, "", "");

      audit({
        actorId: user.id,
        actorName: user.username,
        action: "file.upload",
        targetType: "file",
        targetId: `${storage.slug}-${softId}:${fileName}`,
        ip: clientIp(ctx.req),
        detail: { originalFileName, size, md5 },
      });

      return ok({ file, index, quota: quotaSummary(storage.id, user.id) });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/software/:softId/files/abort",
    auth: "user",
    handler: (ctx) => {
      const { user } = scoped(ctx);
      const reservationId = bodyStr(ctx.body, "reservationId", { required: false, max: 64 });
      if (reservationId) release(reservationId, user.id);
      return ok({});
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/storages/:id/software/:softId/files/:index",
    auth: "user",
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const index = Number(ctx.params.index);
      const patch: { active?: boolean; selfExtracting?: boolean } = {};
      if (ctx.body.active !== undefined) patch.active = ctx.body.active === true || ctx.body.active === "true";
      if (ctx.body.selfExtracting !== undefined) {
        patch.selfExtracting = ctx.body.selfExtracting === true || ctx.body.selfExtracting === "true";
      }
      const result = await patchFile(storage, softId, index, patch);
      invalidateSoftwareCache(storage.id);
      return ok({ file: result.file });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/storages/:id/software/:softId/files/:index",
    auth: "user",
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const softId = ctx.params.softId;
      assertCanEdit(storage, softId, user.id, isOwner(user));
      const { removed } = await removeFile(storage, softId, Number(ctx.params.index));
      invalidateSoftwareCache(storage.id);
      if (storage.is_public === 1) addUsage(storage.id, user.id, -Number(removed.size ?? 0));
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "file.delete",
        targetType: "file",
        targetId: `${storage.slug}-${softId}:${removed.fileName}`,
        ip: clientIp(ctx.req),
        detail: { originalFileName: removed.originalFileName, size: removed.size },
      });
      return ok({ freedBytes: removed.size });
    },
  });

  /* ---------- 对账 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/reconcile",
    auth: "user",
    limit: 10,
    handler: async (ctx) => {
      const { user, storage } = scoped(ctx);
      const actual = await actualUsageOfOwner(storage, user.id);
      const { before, after } = setUsage(storage.id, user.id, actual);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "quota.reconcile",
        targetType: "storage",
        targetId: storage.id,
        ip: clientIp(ctx.req),
        detail: { before, after },
      });
      return ok({ before, after, diff: after - before, formatted: formatBytes(after) });
    },
  });
}
