/**
 * 运行配置：全部来自环境变量，零配置文件。
 * 数据目录放 SQLite、主密钥、备份。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const dataDir = resolve(process.env.DATA_DIR ?? "./data");
mkdirSync(dataDir, { recursive: true });

export const GIB = 1024 * 1024 * 1024;

function deriveKey(material: string): Buffer {
  return createHash("sha256").update(material, "utf8").digest();
}

/** 主密钥：优先环境变量，其次 data/master.key（首次自动生成，权限 600） */
function loadMasterKey(): Buffer {
  const fromEnv = (process.env.MASTER_KEY ?? "").trim();
  if (fromEnv) return deriveKey(fromEnv);
  const file = join(dataDir, "master.key");
  if (existsSync(file)) return deriveKey(readFileSync(file, "utf8").trim());
  const raw = randomBytes(32).toString("hex");
  writeFileSync(file, raw + "\n", { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows / 挂载卷可能不支持 */
  }
  return deriveKey(raw);
}

const publicUrl = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
const secureCookie =
  publicUrl.startsWith("https://") ||
  process.env.COOKIE_SECURE === "1" ||
  process.env.NODE_ENV === "production";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const config = {
  port: num("PORT", 8877),
  dataDir,
  dbFile: join(dataDir, "update-master.db"),
  publicDir: resolve(import.meta.dirname ?? ".", "public"),
  masterKey: loadMasterKey(),
  publicUrl,
  secureCookie,
  cookieName: "um_session",
  sessionTtlMs: num("SESSION_TTL_HOURS", 24 * 7) * 3600 * 1000,

  /** 公共库默认配额（字节），默认 1GB */
  defaultQuotaBytes: num("DEFAULT_QUOTA_BYTES", GIB),
  /** 本地库根目录（DATA_DIR/local/<库标识>/） */
  localRoot: join(dataDir, "local"),
  /** 本地库默认容量上限，默认 5GB */
  localDefaultMax: num("LOCAL_MAX_BYTES", 5 * GIB),
  /** 单文件上限，默认 2GB */
  maxFileBytes: num("MAX_FILE_BYTES", 2 * GIB),
  /** 预签名下载地址有效期（秒） */
  presignTtlSec: num("PRESIGN_TTL_SEC", 7200),
  /** 上传预占有效期 */
  reservationTtlMs: num("RESERVATION_TTL_MIN", 30) * 60 * 1000,

  adminUsername: process.env.ADMIN_USERNAME ?? "admin",
  adminPassword: process.env.ADMIN_PASSWORD ?? "",

  /** 老系统兼容：首次启动时把单个 S3 配置导入成公共库 */
  legacyS3: {
    endpoint: process.env.S3_ENDPOINT ?? "",
    region: process.env.S3_REGION ?? "us-east-1",
    bucket: process.env.S3_BUCKET ?? "",
    accessKey: process.env.S3_ACCESS_KEY ?? "",
    secretKey: process.env.S3_SECRET_KEY ?? "",
    prefix: process.env.S3_PREFIX ?? "",
    publicUrl: process.env.S3_PUBLIC_URL ?? process.env.WEB_URL ?? "",
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "0",
  },

  logLevel: process.env.LOG_LEVEL ?? "info",
};

export type Config = typeof config;
