/**
 * 软件 → 版本 → 文件 的接口。
 * 版本可以换库：换库时必须全新上传，旧版本的文件仍可下载。
 */
import { badRequest, bodyInt, bodyStr, clientIp, created, forbidden, notFound, ok } from "../http.ts";
import type { Ctx, Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { canUse, getStorageOrThrow } from "../store/storages.ts";
import { blobFor } from "../store/blob.ts";
import type { StorageRow } from "../store/storages.ts";
import {
  actualUsageOfOwner,
  addVersion,
  appendFile,
  assertVersionFormat,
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
  storageOfVersion,
  storedName,
  writeVersionConfig,
} from "../store/software.ts";
import type { ConfigFile, SoftwareRow } from "../store/software.ts";
import { addUsage, commit, formatBytes, quotaSummary, release, reserve, setUsage } from "../store/quota.ts";
import { audit } from "../store/audit.ts";
import { assertCanAddSoftware, assertCanAddVersion } from "../store/license.ts";
import { config } from "../config.ts";
import { invalidateSoftwareCache } from "./public.ts";
import { invalidateStats } from "../store/stats.ts";

type Scoped = { userId: number; username: string; isOwner: boolean; soft: SoftwareRow; storage: StorageRow };

function loadSoft(ctx: Ctx): Scoped {
  const user = requireUser(ctx);
  const soft = getSoftware(ctx.params.softId);
  if (!soft) throw notFound("软件不存在", "SOFTWARE_NOT_FOUND");
  requiresSoftwareAccess(soft, user.id, user.role === "owner");
  const storage = getStorageOrThrow(soft.storage_id);
  return { userId: user.id, username: user.username, isOwner: user.role === "owner", soft, storage };
}

/** 访问某个版本必须能看到它所在的库 */
function versionScope(ctx: Ctx): Scoped & { version: string; versionStorage: StorageRow } {
  const base = loadSoft(ctx);
  const version = assertVersionFormat(ctx.params.version);
  const row = getVersion(base.soft.id, version);
  if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
  const versionStorage = storageOfVersion(base.soft, version);
  if (!canUse(versionStorage, base.userId)) {
    throw forbidden("这个版本所在的库已不可用，请联系管理员", "STORAGE_REVOKED");
  }
  return { ...base, version, versionStorage };
}

export function registerSoftwareRoutes(routes: Route[]): void {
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
      if (!canUse(storage, user.id)) throw notFound("库不存在或未授权", "STORAGE_NOT_FOUND");

      const name = bodyStr(ctx.body, "name", { min: 1, max: 60 });
      const version = bodyStr(ctx.body, "version", { min: 1, max: 20 });
      const log = bodyStr(ctx.body, "log", { required: false, max: 5000 });
      const desc = bodyStr(ctx.body, "desc", { required: false, max: 500 });

      assertCanAddSoftware();
      const result = await createSoftware(user.id, storage, { name, version, desc, log });
      invalidateSoftwareCache(storage.id);
      invalidateStats(user.id);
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
      const { soft, storage, userId } = loadSoft(ctx);
      const versions = listVersions(soft);
      const revoked = !canUse(storage, userId);
      return ok({
        software: { ...soft, storageName: storage.name, storageSlug: storage.slug, storageRevoked: revoked },
        versions: versions.map((v) => {
          const s = getStorageOrThrow(v.storage_id ?? soft.storage_id);
          return {
            version: v.version,
            createdAt: v.created_at,
            copiedFrom: v.copied_from,
            storageId: s.id,
            storageName: s.name,
            storageAvailable: canUse(s, userId),
          };
        }),
        latestVersion: versions[0]?.version ?? null,
      });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId",
    auth: "user",
    handler: async (ctx) => {
      const { soft, userId, username } = loadSoft(ctx);
      // 先按库统计，删完再按库扣额度
      const perStorage = new Map<number, number>();
      const seen = new Set<string>();
      for (const row of listVersions(soft)) {
        const store = getStorageOrThrow(row.storage_id ?? soft.storage_id);
        try {
          const cfg = await readVersionConfig(store, soft.id, row.version);
          for (const f of cfg.files ?? []) {
            if (!f.storageKey || seen.has(f.storageKey)) continue;
            seen.add(f.storageKey);
            perStorage.set(store.id, (perStorage.get(store.id) ?? 0) + Number(f.size ?? 0));
          }
        } catch {
          /* 忽略 */
        }
      }
      const result = await deleteSoftware(soft);
      invalidateStats(userId);
      for (const [storageId, bytes] of perStorage) {
        const store = getStorageOrThrow(storageId);
        if (bytes > 0) addUsage(storageId, userId, -bytes);
      }
      invalidateSoftwareCache();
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
      const storageIdRaw = ctx.body.storageId === undefined ? 0 : bodyInt(ctx.body, "storageId", { min: 1 });

      let target = storage;
      if (storageIdRaw && storageIdRaw !== storage.id) {
        target = getStorageOrThrow(storageIdRaw);
        if (!canUse(target, userId)) throw forbidden("无权使用这个库", "STORAGE_NOT_AUTHORIZED");
      } else if (!canUse(storage, userId)) {
        throw forbidden("当前库已不可用，请选择新的库后重新上传", "STORAGE_REVOKED");
      }

      assertCanAddVersion(soft.id);
      const copyFrom = copyFromRaw || (target.id === storage.id ? listVersions(soft)[0]?.version ?? null : null);
      const result = await addVersion(soft, storage, {
        version,
        copyFrom,
        log: bodyStr(ctx.body, "log", { required: false, max: 5000 }),
        storage: target,
      });
      invalidateSoftwareCache();
      invalidateStats(userId);
      audit({
        actorId: userId,
        actorName: username,
        action: "version.create",
        targetType: "version",
        targetId: `${soft.app_key}:${version}`,
        ip: clientIp(ctx.req),
        detail: { copyFrom, files: result.config.files.length, storage: target.name },
      });
      return created({
        version: result.version,
        config: result.config,
        storage: { id: target.id, name: target.name, slug: target.slug },
      });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId/versions/:version",
    auth: "user",
    handler: async (ctx) => {
      const { soft, userId, username } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      const store = storageOfVersion(soft, version);
      const result = await deleteVersion(soft, version);
      invalidateStats(userId);
      if (result.freedBytes > 0) addUsage(store.id, userId, -result.freedBytes);
      invalidateSoftwareCache();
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
      const { soft, userId } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      const row = getVersion(soft.id, version);
      if (!row) throw notFound("版本不存在", "VERSION_NOT_FOUND");
      const store = storageOfVersion(soft, version);
      const available = canUse(store, userId);
      if (!available) {
        return ok({
          software: soft,
          appKey: soft.app_key,
          version,
          config: { softwareId: soft.id, version, name: soft.name, files: [] },
          storage: { id: store.id, name: store.name, slug: store.slug, available: false },
          quota: null,
          maxFileBytes: config.maxFileBytes,
          warning: "这个版本所在的库已不可用，文件无法列出；请新建版本并选择新的库",
        });
      }
      const cfg = await readVersionConfig(store, soft.id, version);
      return ok({
        software: soft,
        appKey: soft.app_key,
        version,
        config: cfg,
        storage: { id: store.id, name: store.name, slug: store.slug, available: true },
        quota: quotaSummary(store, userId),
        maxFileBytes: config.maxFileBytes,
      });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/software/:softId/versions/:version",
    auth: "user",
    handler: async (ctx) => {
      const { soft, userId, username } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      const store = storageOfVersion(soft, version);
      const cfg = await readVersionConfig(store, soft.id, version);
      if (ctx.body.log !== undefined) cfg.log = bodyStr(ctx.body, "log", { required: false, max: 20000 });
      if (ctx.body.styleType !== undefined) {
        const style = bodyInt(ctx.body, "styleType", { min: 0 });
        if (style > 1) throw badRequest("styleType 只能是 0 或 1");
        cfg.styleType = style;
      }
      await writeVersionConfig(store, soft.id, cfg);
      invalidateSoftwareCache();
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
      const { soft, userId } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      if (!getVersion(soft.id, version)) throw notFound("版本不存在", "VERSION_NOT_FOUND");
      const store = storageOfVersion(soft, version);
      if (!canUse(store, userId)) throw forbidden("这个版本所在的库已不可用", "STORAGE_REVOKED");

      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { min: 16, max: 64 });
      const dir = sanitizePath(bodyStr(ctx.body, "dir", { required: false, max: 250 }));
      const name = storedName(md5);
      const relPath = dir ? `${dir}/${name}` : name;
      const storageKey = objectKeyOf(soft.id, version, relPath);
      const reservation = reserve(userId, store, size);

      return ok({
        reservationId: reservation?.id ?? "",
        storageKey,
        fileName: relPath,
        url: blobFor(store).presignPut(storageKey, 3600),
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
      const { soft, userId, username } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      if (!getVersion(soft.id, version)) throw notFound("版本不存在", "VERSION_NOT_FOUND");
      const store = storageOfVersion(soft, version);

      const reservationId = bodyStr(ctx.body, "reservationId", { required: false, max: 64 });
      const storageKey = bodyStr(ctx.body, "storageKey", { min: 1, max: 400 });
      const fileName = sanitizePath(bodyStr(ctx.body, "fileName", { min: 1, max: 300 }));
      const originalFileName = bodyStr(ctx.body, "originalFileName", { min: 1, max: 255 });
      const size = bodyInt(ctx.body, "size", { min: 1 });
      const md5 = bodyStr(ctx.body, "md5", { required: false, max: 64 });

      if (!storageKey.startsWith(`UPdate/${soft.id}/${version}/`)) throw badRequest("存储路径不匹配");

      const head = await blobFor(store).head(storageKey);
      if (!head) {
        if (reservationId) release(reservationId, userId);
        throw badRequest("对象还没上传成功，请重试", "OBJECT_MISSING");
      }
      if (head.size !== size) {
        if (reservationId) release(reservationId, userId);
        throw badRequest(`大小不一致：服务器看到 ${head.size} 字节，声明 ${size} 字节`, "SIZE_MISMATCH");
      }
      if (reservationId) commit(reservationId, userId);
      else addUsage(store.id, userId, size);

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
      const { config: cfg, index } = await appendFile(store, soft.id, version, file);
      invalidateSoftwareCache();
      invalidateStats(userId);
      audit({
        actorId: userId,
        actorName: username,
        action: "file.upload",
        targetType: "file",
        targetId: `${soft.app_key}:${version}:${fileName}`,
        ip: clientIp(ctx.req),
        detail: { originalFileName, size, md5 },
      });
      return ok({
        file,
        index,
        quota: quotaSummary(store, userId),
        files: cfg.files.length,
      });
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
      const { soft, userId } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      const store = storageOfVersion(soft, version);
      if (!canUse(store, userId)) throw forbidden("库已不可用", "STORAGE_REVOKED");
      const file = await patchFile(store, soft.id, version, Number(ctx.params.index), {
        active: ctx.body.active === undefined ? undefined : ctx.body.active === true || ctx.body.active === "true",
        selfExtracting:
          ctx.body.selfExtracting === undefined
            ? undefined
            : ctx.body.selfExtracting === true || ctx.body.selfExtracting === "true",
      });
      invalidateSoftwareCache();
      return ok({ file });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/software/:softId/versions/:version/files/:index",
    auth: "user",
    handler: async (ctx) => {
      const { soft, userId, username } = loadSoft(ctx);
      const version = assertVersionFormat(ctx.params.version);
      const store = storageOfVersion(soft, version);
      if (!canUse(store, userId)) throw forbidden("库已不可用", "STORAGE_REVOKED");
      const result = await removeFile(store, soft.id, version, Number(ctx.params.index));
      invalidateStats(userId);
      if (result.objectDeleted) addUsage(store.id, userId, -Number(result.removed.size ?? 0));
      invalidateSoftwareCache();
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
      const map = await actualUsageOfOwner(mine as SoftwareRow[]);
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

