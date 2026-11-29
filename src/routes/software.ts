/**
 * 软件优先接口：软件 → 版本 → 文件。
 * 版本号只能向上；新版本可复制旧版本（对象共享，不重复占空间）。
 */
import { badRequest, bodyBool, bodyInt, bodyStr, created, forbidden, notFound, ok, clientIp } from "../http.ts";
import type { Ctx, Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { canUse, getStorageOrThrow, s3For } from "../store/storages.ts";
import type { StorageRow } from "../store/storages.ts";
import {
  actualUsageOfOwner,
  addVersion,
  appendFile,
  assertVersionFormat,
  compareVersion,
  configKeyOf,
  createSoftware,
  deleteSoftware,
  deleteVersion,
  getSoftware,
  getVersion,
  listSoftware,
  listVersions,
  objectKeyOf,
  patchFile,
  readVersionConfig,
  removeFile,
  requiresSoftwareAccess,
  sanitizePath,
  storedName,
  writeVersionConfig,
} from "../store/software.ts";
import type { ConfigFile, SoftwareRow } from "../store/software.ts";
import { addUsage, commit, formatBytes, quotaSummary, release, reserve, setUsage } from "../store/quota.ts";
import { audit } from "../store/audit.ts";
import { config } from "../config.ts";
import { invalidateSoftwareCache } from "./public.ts";

type Scoped = { userId: number; username: string; isOwner: boolean; soft: SoftwareRow; storage: StorageRow };

function loadSoft(ctx: Ctx): Scoped {
  const user = requireUser(ctx);
  const soft = getSoftware(ctx.params.softId);
  if (!soft) throw notFound("软件不存在", "SOFTWARE_NOT_FOUND");
  requiresSoftwareAccess(soft, user.id, user.role === "owner");
  const storage = getStorageOrThrow(soft.storage_id);
  if (!canUse(storage, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
  return { userId: user.id, username: user.username, isOwner: user.role === "owner", soft, storage };
}

function versionOf(ctx: Ctx) {
  return assertVersionFormat(ctx.params.version);
}

export function registerSoftwareRoutes(routes: Route[]): void {
  /* ---------- 软件 ---------- */
  routes.push({
    method: "GET",
    pattern: "/api/software",
    auth: "user",
    handler: (ctx) => {
      const user = requireUser(ctx);
      return ok({ items: listSoftware(user.id) });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/software",
    auth: "user",
    limit: 60,
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const storageId = bodyInt(ctx.body, "storageId", { min: 1 });
      const storage = getStorageOrThrow(storageId);
      if (!canUse(storage, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      if (storage.is_public === 0 && storage.owner_id !== user.id) throw forbidden("无权使用这个库");

      const name = bodyStr(ctx.body, "name", { min: 1, max: 60 });
      const version = bodyStr(ctx.body, "version", { min: 1, max: 20 });
      const desc = bodyStr(ctx.body, "desc", { required: false, max: 500 });
      const log = bodyStr(ctx.body, "log", { required: false, max: 5000 });
      if (desc) {
        /* 描述暂时只落审计，配置里保留 info 字段由版本承载 */
      }
      const result = await createSoftware(user.id, storage, { name, version, desc, log });
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "software.create",
        targetType: "software",
        targetId: result.software.app_key,
        ip: clientIp(ctx.req),
        detail: { name, version, storage: storage.name },
      });
      return created({
        software: { ...result.software, storageName: storage.name },
        version: result.config.version,
        appKey: result.software.app_key,
      });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/software/:softId",
    auth: "user",
    handler: (ctx) => {
      const { soft, storage } = loadSoft(ctx);
      const versions = listVersions(soft);
      return ok({
        software: { ...soft, storageName: storage.name, storageSlug: storage.slug },
        versions: versions.map((v) => ({
          version: v.version,
          createdAt: v.created_at,
          copiedFrom: v.copied_from,
          configKey: v.config_key,
        })),
        latestVersion: versions[0]?.version ?? null,
      });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const result = await deleteSoftware(soft, storage);
      if (storage.is_public === 1 && result.freedBytes > 0) addUsage(storage.id, userId, -result.freedBytes);
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "software.delete",
        targetType: "software",
        targetId: soft.app_key,
        ip: clientIp(ctx.req),
        detail: { objects: result.deletedObjects, bytes: result.freedBytes },
      });
      return ok({ deletedObjects: result.deletedObjects, freedBytes: result.freedBytes });
    },
  });

  /* ---------- 版本 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/software/:softId/versions",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const version = bodyStr(ctx.body, "version", { min: 1, max: 20 });
      const copyFromRaw = bodyStr(ctx.body, "copyFrom", { required: false, max: 20 });
      const copyFrom = copyFromRaw || listVersions(soft)[0]?.version || null;
      const result = await addVersion(soft, storage, {
        version,
        copyFrom,
        log: bodyStr(ctx.body, "log", { required: false, max: 5000 }),
      });
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "version.create",
        targetType: "version",
        targetId: `${soft.app_key}:${version}`,
        ip: clientIp(ctx.req),
        detail: { copyFrom, files: result.config.files.length },
      });
      return created({ version: result.version, config: result.config });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId/versions/:version",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const version = versionOf(ctx);
      const result = await deleteVersion(soft, storage, version);
      if (storage.is_public === 1 && result.freedBytes > 0) addUsage(storage.id, userId, -result.freedBytes);
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "version.delete",
        targetType: "version",
        targetId: `${soft.app_key}:${version}`,
        ip: clientIp(ctx.req),
        detail: result,
      });
      return ok(result);
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/software/:softId/versions/:version/config",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId } = loadSoft(ctx);
      const version = versionOf(ctx);
      const row = getVersion(soft.id, version);
      if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
      const cfg = await readVersionConfig(storage, soft.id, version);
      return ok({
        software: soft,
        appKey: soft.app_key,
        version,
        config: cfg,
        quota: storage.is_public === 1 ? quotaSummary(storage.id, userId) : null,
        maxFileBytes: config.maxFileBytes,
      });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/software/:softId/versions/:version",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const version = versionOf(ctx);
      const cfg = await readVersionConfig(storage, soft.id, version);
      if (ctx.body.log !== undefined) cfg.log = bodyStr(ctx.body, "log", { required: false, max: 20000 });
      if (ctx.body.styleType !== undefined) {
        const style = bodyInt(ctx.body, "styleType", { min: 0 });
        if (style > 1) throw badRequest("styleType 只能是 0 或 1");
        cfg.styleType = style;
      }
      await writeVersionConfig(storage, soft.id, cfg);
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "version.update",
        targetType: "version",
        targetId: `${soft.app_key}:${version}`,
        ip: clientIp(ctx.req),
        detail: { log: cfg.log ? "updated" : "cleared" },
      });
      return ok({ config: cfg });
    },
  });

  /* ---------- 文件 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/software/:softId/versions/:version/files/init",
    auth: "user",
    limit: 120,
    handler: async (ctx) => {
      const { soft, storage, userId } = loadSoft(ctx);
      const version = versionOf(ctx);
      if (!getVersion(soft.id, version)) throw notFound("版本不存在", "VERSION_NOT_FOUND");

      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { min: 16, max: 64 });
      const dir = sanitizePath(bodyStr(ctx.body, "dir", { required: false, max: 250 }));
      const name = storedName(md5);
      const relPath = dir ? `${dir}/${name}` : name;
      const storageKey = objectKeyOf(soft.id, version, relPath);
      const reservation = storage.is_public === 1 ? reserve(userId, storage.id, size) : null;

      return ok({
        reservationId: reservation?.id ?? "",
        storageKey,
        fileName: relPath,
        url: s3For(storage).presignPut(storageKey, 3600),
        expiresIn: 3600,
      });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/software/:softId/versions/:version/files/complete",
    auth: "user",
    limit: 120,
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const version = versionOf(ctx);
      if (!getVersion(soft.id, version)) throw notFound("版本不存在", "VERSION_NOT_FOUND");

      const reservationId = bodyStr(ctx.body, "reservationId", { required: false, max: 64 });
      const storageKey = bodyStr(ctx.body, "storageKey", { min: 1, max: 400 });
      const fileName = sanitizePath(bodyStr(ctx.body, "fileName", { min: 1, max: 300 }));
      const originalFileName = bodyStr(ctx.body, "originalFileName", { min: 1, max: 255 });
      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { required: false, max: 64 });

      if (!storageKey.startsWith(`UPdate/${soft.id}/${version}/`)) throw badRequest("存储路径不匹配");

      const head = await s3For(storage).head(storageKey);
      if (!head) {
        if (reservationId) release(reservationId, userId);
        throw badRequest("对象还没上传成功，请重试", "OBJECT_MISSING");
      }
      if (head.size !== size) {
        if (reservationId) release(reservationId, userId);
        throw badRequest(`大小不一致：服务器看到 ${head.size} 字节，声明 ${size} 字节`, "SIZE_MISMATCH");
      }

      if (storage.is_public === 1) {
        if (reservationId) commit(reservationId, userId);
        else addUsage(storage.id, userId, size);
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
      const { config: cfg, index } = await appendFile(storage, soft.id, version, file);
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "file.upload",
        targetType: "file",
        targetId: `${soft.app_key}:${version}:${fileName}`,
        ip: clientIp(ctx.req),
        detail: { originalFileName, size, md5 },
      });
      return ok({ file, index, quota: quotaSummary(storage.id, userId), files: cfg.files.length });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/software/:softId/versions/:version/files/abort",
    auth: "user",
    handler: (ctx) => {
      const { userId } = loadSoft(ctx);
      const reservationId = bodyStr(ctx.body, "reservationId", { required: false, max: 64 });
      if (reservationId) release(reservationId, userId);
      return ok({});
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/software/:softId/versions/:version/files/:index",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage } = loadSoft(ctx);
      const file = await patchFile(storage, soft.id, versionOf(ctx), Number(ctx.params.index), {
        active: ctx.body.active === undefined ? undefined : ctx.body.active === true || ctx.body.active === "true",
        selfExtracting:
          ctx.body.selfExtracting === undefined
            ? undefined
            : ctx.body.selfExtracting === true || ctx.body.selfExtracting === "true",
      });
      invalidateSoftwareCache(storage.id);
      return ok({ file });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId/versions/:version/files/:index",
    auth: "user",
    handler: async (ctx) => {
      const { soft, storage, userId, username } = loadSoft(ctx);
      const version = versionOf(ctx);
      const result = await removeFile(storage, soft.id, version, Number(ctx.params.index));
      if (storage.is_public === 1 && result.objectDeleted) addUsage(storage.id, userId, -Number(result.removed.size ?? 0));
      invalidateSoftwareCache(storage.id);
      audit({
        actorId: userId,
        actorName: username,
        action: "file.delete",
        targetType: "file",
        targetId: `${soft.app_key}:${version}:${result.removed.fileName}`,
        ip: clientIp(ctx.req),
        detail: { objectDeleted: result.objectDeleted, size: result.removed.size },
      });
      return ok({ freedBytes: result.objectDeleted ? result.removed.size : 0 });
    },
  });

  /* ---------- 对账 ---------- */
  routes.push({
    method: "POST",
    pattern: "/api/storages/:id/reconcile",
    auth: "user",
    limit: 10,
    handler: async (ctx) => {
      const user = requireUser(ctx);
      const storage = getStorageOrThrow(Number(ctx.params.id));
      if (!canUse(storage, user.id)) throw notFound("库不存在", "STORAGE_NOT_FOUND");
      const mine = listSoftware(user.id).filter((s) => s.storage_id === storage.id);
      const pairs = mine.map((s) => ({ soft: s as SoftwareRow, storage }));
      const map = await actualUsageOfOwner(pairs);
      const actual = map.get(storage.id) ?? 0;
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

/** 供 public 路由使用：最新或指定版本 */
export function resolveVersion(soft: SoftwareRow, requested?: string | null): string | null {
  const versions = listVersions(soft);
  if (!versions.length) return null;
  if (!requested) return versions[0].version;
  const found = versions.find((v) => v.version === requested);
  if (!found) return null;
  return found.version;
}

export { compareVersion, configKeyOf };
