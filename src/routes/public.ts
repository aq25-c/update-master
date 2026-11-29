/**
 * 客户端接口（无需登录）：
 *   GET /api/v1/update/{appKey}  → 版本信息 + 只含启用文件的预签名下载地址
 *   GET /api/v1/config/{appKey}  → 老客户端兼容：原配置结构，但地址换成预签名
 *
 * 桶不需要公共读：签名地址由服务端按请求临时生成。
 */
import { notFound, ok } from "../http.ts";
import type { Route } from "../http.ts";
import { config } from "../config.ts";
import { getStorageBySlug, s3For } from "../store/storages.ts";
import type { StorageRow } from "../store/storages.ts";

/** 发布端写完立刻让缓存失效，客户端马上能看到新版本 */
export function invalidateSoftwareCache(storageId: number): void {
  listCache.delete(storageId);
  for (const key of configCache.keys()) {
    if (key.startsWith(`${storageId}:`)) configCache.delete(key);
  }
}

export const APP_KEY_HINT = "程序标识格式：库标识-软件ID，例如 lib-a3f9k2-S1001";

type SoftwareEntry = {
  id: string;
  name?: string;
  version?: string;
  configUrl?: string;
  [key: string]: unknown;
};

type ConfigFile = {
  fileName?: string;
  originalFileName?: string;
  size?: number;
  md5?: string;
  downloadUrl?: string;
  storageKey?: string;
  active?: boolean;
  selfExtracting?: boolean;
  selfExtract?: boolean;
  [key: string]: unknown;
};

type CacheEntry<T> = { at: number; value: T };
const listCache = new Map<number, CacheEntry<SoftwareEntry[]>>();
const configCache = new Map<string, CacheEntry<Record<string, unknown>>>();
const TTL = 30_000;

function splitAppKey(appKey: string): { slug: string; softId: string } | null {
  const idx = appKey.lastIndexOf("-");
  if (idx <= 0 || idx === appKey.length - 1) return null;
  return { slug: appKey.slice(0, idx), softId: appKey.slice(idx + 1) };
}

async function loadList(storage: StorageRow): Promise<SoftwareEntry[]> {
  const hit = listCache.get(storage.id);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const text = await s3For(storage).getText("software-list.json");
  let value: SoftwareEntry[] = [];
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) value = parsed;
    } catch {
      value = [];
    }
  }
  listCache.set(storage.id, { at: Date.now(), value });
  return value;
}

async function loadConfig(storage: StorageRow, key: string): Promise<Record<string, unknown> | null> {
  const cacheKey = `${storage.id}:${key}`;
  const hit = configCache.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const text = await s3For(storage).getText(key);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    configCache.set(cacheKey, { at: Date.now(), value: parsed });
    return parsed;
  } catch {
    return null;
  }
}

function fileKey(softId: string, file: ConfigFile): string {
  return file.storageKey || `UPdate/${softId}/${file.fileName ?? ""}`;
}

function isActive(file: ConfigFile): boolean {
  // 老数据可能没有 active 字段，视为启用；显式 false 才算关闭
  return file.active !== false;
}

function mapFile(storage: StorageRow, softId: string, file: ConfigFile, withUrl: boolean) {
  const client = s3For(storage);
  const key = fileKey(softId, file);
  return {
    path: file.fileName ?? "",
    name: file.originalFileName ?? file.fileName ?? "",
    size: Number(file.size ?? 0),
    md5: file.md5 ?? "",
    selfExtracting: Boolean(file.selfExtracting ?? file.selfExtract),
    active: isActive(file),
    ...(withUrl ? { url: client.presignGet(key, config.presignTtlSec) } : {}),
  };
}

async function resolve(appKey: string) {
  const parts = splitAppKey(appKey);
  if (!parts) throw notFound(`程序标识格式不正确。${APP_KEY_HINT}`, "BAD_APP_KEY");
  const storage = getStorageBySlug(parts.slug);
  if (!storage) throw notFound("程序标识不存在", "APP_NOT_FOUND");
  const list = await loadList(storage);
  const entry = list.find((s) => String(s.id) === parts.softId);
  if (!entry) throw notFound("程序不存在或尚未发布", "APP_NOT_FOUND");
  const configKey = entry.configUrl || `configs/${entry.id}.json`;
  const cfg = await loadConfig(storage, configKey);
  if (!cfg) throw notFound("程序配置缺失", "CONFIG_NOT_FOUND");
  return { storage, entry, cfg };
}

export function registerPublicRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/v1/update/:appKey",
    auth: "public",
    limit: 120,
    handler: async (ctx) => {
      const { storage, entry, cfg } = await resolve(ctx.params.appKey);
      const files = Array.isArray(cfg.files) ? (cfg.files as ConfigFile[]) : [];
      return ok({
        software: {
          id: entry.id,
          name: entry.name ?? cfg.name ?? "",
          version: entry.version ?? cfg.version ?? "",
          log: cfg.log ?? "",
          styleType: cfg.styleType ?? 0,
        },
        files: files.filter(isActive).map((f) => mapFile(storage, entry.id, f, true)),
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
      const { storage, entry, cfg } = await resolve(ctx.params.appKey);
      const files = Array.isArray(cfg.files) ? (cfg.files as ConfigFile[]) : [];
      return ok({
        config: {
          ...cfg,
          softwareId: cfg.softwareId ?? entry.id,
          files: files.map((f) => {
            const mapped = mapFile(storage, entry.id, f, true);
            return {
              ...f,
              selfExtracting: mapped.selfExtracting,
              downloadUrl: mapped.url,
              size: mapped.size,
              md5: mapped.md5,
            };
          }),
        },
      });
    },
  });
}
