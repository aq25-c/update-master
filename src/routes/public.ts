/**
 * 客户端接口（无需登录）：
 *   GET /api/v1/update/{appKey}?version=  → 版本信息 + 该版本启用的文件 + 预签名地址
 *   GET /api/v1/config/{appKey}?version=  → 老客户端兼容：原配置结构，地址换成预签名
 *
 * 桶保持私有：地址按请求现签。
 * 兼容：DB 里找不到软件时，回落到旧的 software-list.json / configs/{id}.json。
 */
import { notFound, ok } from "../http.ts";
import type { Route } from "../http.ts";
import { config } from "../config.ts";
import { getStorageBySlug, getStorageOrThrow, s3For } from "../store/storages.ts";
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
  const text = await s3For(storage).getText("software-list.json");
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
  const text = await s3For(storage).getText(configKey);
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

function publicFile(storage: StorageRow, file: ConfigFile) {
  const client = s3For(storage);
  const key = file.storageKey || file.fileName || "";
  return {
    path: file.fileName ?? "",
    name: file.originalFileName ?? file.fileName ?? "",
    size: Number(file.size ?? 0),
    md5: file.md5 ?? "",
    selfExtracting: Boolean(file.selfExtracting),
    active: isActive(file),
    url: client.presignGet(key, config.presignTtlSec),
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
        files: resolved.files.filter(isActive).map((f) => publicFile(resolved.storage, f)),
        serverTime: new Date().toISOString(),
        expiresIn: config.presignTtlSec,
      });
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
            const mapped = publicFile(resolved.storage, f);
            return { ...f, ...mapped, downloadUrl: mapped.url };
          }),
        },
      });
    },
  });
}
