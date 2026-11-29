/**
 * 客户端接口（无需登录）：
 *   GET /api/v1/update/{appKey}?version=  → 版本信息 + 该版本启用的文件 + 预签名地址
 *   GET /api/v1/config/{appKey}?version=  → 老客户端兼容：原配置结构，地址换成预签名
 *
 * 桶保持私有：地址按请求现签。
 * 兼容：DB 里找不到软件时，回落到旧的 software-list.json / configs/{id}.json。
 */
import { badRequest, clientIp, notFound, ok, raw } from "../http.ts";
import type { Route } from "../http.ts";
import { config } from "../config.ts";
import { signPayload, verifyPayload } from "../crypto.ts";
import { recordDownload } from "../store/stats.ts";
import { getStorageBySlug, getStorageOrThrow } from "../store/storages.ts";
import { blobFor, createReadStream, localRoot, streamLocalFile, writeLocalStream } from "../store/blob.ts";
import type { StorageRow } from "../store/storages.ts";
import { getSoftwareByAppKey, listVersions, readVersionConfig } from "../store/software.ts";
import type { ConfigFile } from "../store/software.ts";

export const APP_KEY_HINT = "程序标识格式：库标识-软件ID，例如 lib-a3f9k2-S1001";

type LegacyEntry = { id: string; name?: string; version?: string; configUrl?: string; [key: string]: unknown };

const legacyListCache = new Map<number, { at: number; value: LegacyEntry[] }>();
const TTL = 30_000;

/** 发布端写完让旧数据缓存失效 */
export function invalidateSoftwareCache(storageId?: number): void {
  if (storageId === undefined) legacyListCache.clear();
  else legacyListCache.delete(storageId);
}

function splitAppKey(appKey: string): { slug: string; softId: string } | null {
  const idx = appKey.lastIndexOf("-");
  if (idx <= 0 || idx === appKey.length - 1) return null;
  return { slug: appKey.slice(0, idx), softId: appKey.slice(idx + 1) };
}

async function legacyList(storage: StorageRow): Promise<LegacyEntry[]> {
  const hit = legacyListCache.get(storage.id);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const text = await blobFor(storage).getText("software-list.json");
  let value: LegacyEntry[] = [];
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) value = parsed;
    } catch {
      value = [];
    }
  }
  legacyListCache.set(storage.id, { at: Date.now(), value });
  return value;
}

type Resolved = {
  storage: StorageRow;
  softwareId: string;
  name: string;
  version: string;
  log: string;
  styleType: number;
  files: ConfigFile[];
};

async function resolve(appKey: string, requestedVersion?: string | null): Promise<Resolved> {
  const soft = getSoftwareByAppKey(appKey);
  if (soft) {
    const versions = listVersions(soft);
    if (!versions.length) throw notFound("这个软件还没有版本", "NO_VERSION");
    const picked = requestedVersion ? versions.find((v) => v.version === requestedVersion) : versions[0];
    if (!picked) throw notFound("版本不存在", "VERSION_NOT_FOUND");
    const storage = getStorageOrThrow(picked.storage_id ?? soft.storage_id);
    const cfg = await readVersionConfig(storage, soft.id, picked.version);
    return {
      storage,
      softwareId: soft.id,
      name: soft.name,
      version: picked.version,
      log: String(cfg.log ?? ""),
      styleType: Number(cfg.styleType ?? 0),
      files: Array.isArray(cfg.files) ? (cfg.files as ConfigFile[]) : [],
    };
  }

  // ---- 旧数据兼容 ----
  const parts = splitAppKey(appKey);
  if (!parts) throw notFound(`程序标识格式不正确。${APP_KEY_HINT}`, "BAD_APP_KEY");
  const storage = getStorageBySlug(parts.slug);
  if (!storage) throw notFound("程序标识不存在", "APP_NOT_FOUND");
  const list = await legacyList(storage);
  const entry = list.find((s) => String(s.id) === parts.softId);
  if (!entry) throw notFound("程序不存在或尚未发布", "APP_NOT_FOUND");
  const configKey = entry.configUrl || `configs/${entry.id}.json`;
  const text = await blobFor(storage).getText(configKey);
  if (text === null) throw notFound("程序配置缺失", "CONFIG_NOT_FOUND");
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(text);
  } catch {
    throw notFound("程序配置解析失败", "CONFIG_CORRUPT");
  }
  return {
    storage,
    softwareId: entry.id,
    name: String(entry.name ?? cfg.name ?? ""),
    version: String(entry.version ?? cfg.version ?? ""),
    log: String(cfg.log ?? ""),
    styleType: Number(cfg.styleType ?? 0),
    files: Array.isArray(cfg.files) ? (cfg.files as ConfigFile[]) : [],
  };
}

function isActive(file: ConfigFile): boolean {
  return file.active !== false;
}

function baseUrl(ctx: { req: { headers: Record<string, string | string[] | undefined> } }): string {
  if (config.publicUrl) return config.publicUrl;
  const host = String(ctx.req.headers.host ?? "localhost");
  const proto = String(ctx.req.headers["x-forwarded-proto"] ?? (config.secureCookie ? "https" : "http"));
  return `${proto}://${host}`;
}

/** 下载先经过服务端计数，再 302 到预签名地址 */
function downloadLink(ctx: any, appKey: string, version: string, file: ConfigFile): string {
  const token = signPayload(
    { k: appKey, v: version, f: file.fileName, s: Number(file.size ?? 0), e: Date.now() + 7 * 86400_000 },
    config.masterKey,
  );
  return `${baseUrl(ctx)}/api/v1/download/${token}`;
}

function publicFile(ctx: any, storage: StorageRow, appKey: string, version: string, file: ConfigFile) {
  const url = downloadLink(ctx, appKey, version, file);
  return {
    path: file.fileName ?? "",
    name: file.originalFileName ?? file.fileName ?? "",
    size: Number(file.size ?? 0),
    md5: file.md5 ?? "",
    selfExtracting: Boolean(file.selfExtracting),
    active: isActive(file),
    url,
    directUrl: storage.kind === "local" ? url : blobFor(storage).presignGet(file.storageKey || file.fileName || "", config.presignTtlSec),
  };
}

export function registerPublicRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/v1/update/:appKey",
    auth: "public",
    limit: 120,
    handler: async (ctx) => {
      const resolved = await resolve(ctx.params.appKey, ctx.query.get("version"));
      return ok({
        software: {
          id: resolved.softwareId,
          name: resolved.name,
          version: resolved.version,
          log: resolved.log,
          styleType: resolved.styleType,
        },
        files: resolved.files.filter(isActive).map((f) => publicFile(ctx, resolved.storage, ctx.params.appKey, resolved.version, f)),
        serverTime: new Date().toISOString(),
        expiresIn: config.presignTtlSec,
      });
    },
  });

  // 本地库直传：PUT 原始字节
  routes.push({
    method: "PUT",
    pattern: "/api/v1/local-upload/:token",
    auth: "public",
    rawBody: true,
    limit: 600,
    handler: async (ctx) => {
      const payload = verifyPayload(ctx.params.token, config.masterKey);
      if (!payload || payload.t !== "lu" || typeof payload.e !== "number" || payload.e < Date.now()) {
        throw notFound("上传地址已失效", "UPLOAD_EXPIRED");
      }
      const storage = getStorageOrThrow(Number(payload.sid));
      if (storage.kind !== "local") throw notFound("库类型不匹配", "NOT_LOCAL");
      const key = String(payload.k ?? "");
      const limitBytes = Math.min(storage.max_bytes ?? config.localDefaultMax, config.maxFileBytes);
      try {
        await writeLocalStream(storage.slug, key, ctx.req, limitBytes);
      } catch (err) {
        throw badRequest(
          err instanceof Error && err.message === "TOO_LARGE" ? "超过本地库容量限制" : "写入失败",
          "LOCAL_WRITE_FAILED",
        );
      }
      return ok({});
    },
  });

  // 本地库文件直链（下载计数走 /api/v1/download）
  routes.push({
    method: "GET",
    pattern: "/api/v1/local-download/:token",
    auth: "public",
    limit: 600,
    handler: async (ctx) => {
      const payload = verifyPayload(ctx.params.token, config.masterKey);
      if (!payload || payload.t !== "ld" || typeof payload.e !== "number" || payload.e < Date.now()) {
        throw notFound("下载地址已失效", "DOWNLOAD_EXPIRED");
      }
      const storage = getStorageOrThrow(Number(payload.sid));
      if (storage.kind !== "local") throw notFound("库类型不匹配", "NOT_LOCAL");
      const { path, size } = streamLocalFile(storage.slug, String(payload.k ?? ""));
      ctx.res.statusCode = 200;
      ctx.res.setHeader("Content-Type", "application/octet-stream");
      ctx.res.setHeader("Content-Length", String(size));
      createReadStream(path).pipe(ctx.res);
      return { kind: "stream", status: 200 };
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/v1/download/:token",
    auth: "public",
    limit: 600,
    handler: async (ctx) => {
      const payload = verifyPayload(ctx.params.token, config.masterKey);
      if (!payload || typeof payload.e !== "number" || payload.e < Date.now()) {
        throw notFound("下载地址已失效，请重新获取更新信息", "DOWNLOAD_EXPIRED");
      }
      const appKey = String(payload.k ?? "");
      const version = String(payload.v ?? "");
      const fileName = String(payload.f ?? "");
      const resolved = await resolve(appKey, version);
      const file = resolved.files.find((f) => f.fileName === fileName);
      if (!file) throw notFound("文件不存在", "FILE_NOT_FOUND");

      recordDownload({
        softId: resolved.softwareId,
        version: resolved.version,
        fileName,
        size: Number(file.size ?? 0),
        ip: clientIp(ctx.req),
      });

      const key = file.storageKey || file.fileName || "";
      if (resolved.storage.kind === "local") {
        const { path, size } = streamLocalFile(resolved.storage.slug, key);
        ctx.res.statusCode = 200;
        ctx.res.setHeader("Content-Type", "application/octet-stream");
        ctx.res.setHeader("Content-Length", String(size));
        ctx.res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(file.originalFileName || "file"));
        createReadStream(path).pipe(ctx.res);
        return { kind: "stream", status: 200 };
      }
      const target = blobFor(resolved.storage).presignGet(key, config.presignTtlSec);
      return raw("", "text/plain; charset=utf-8", 302, { Location: target, "Cache-Control": "no-store" });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/v1/config/:appKey",
    auth: "public",
    limit: 120,
    handler: async (ctx) => {
      const resolved = await resolve(ctx.params.appKey, ctx.query.get("version"));
      return ok({
        config: {
          softwareId: resolved.softwareId,
          name: resolved.name,
          version: resolved.version,
          log: resolved.log,
          styleType: resolved.styleType,
          files: resolved.files.map((f) => {
            const mapped = publicFile(ctx, resolved.storage, ctx.params.appKey, resolved.version, f);
            return { ...f, ...mapped, downloadUrl: mapped.url };
          }),
        },
      });
    },
  });
}
