/**
 * SQLite（node:sqlite）：账号、会话、库、配额、索引、审计。
 * 软件内容仍以 S3 里的 JSON 为准，这里只做索引和账目。
 */
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

export const SCHEMA_VERSION = 9;

export const db = new DatabaseSync(config.dbFile);

db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 5000");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'user',
  status         TEXT NOT NULL DEFAULT 'active',
  created_at     TEXT NOT NULL,
  last_login_at  TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  ip         TEXT,
  ua         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS storages (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  slug             TEXT NOT NULL DEFAULT '',
  owner_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  endpoint         TEXT NOT NULL,
  region           TEXT NOT NULL DEFAULT 'us-east-1',
  bucket           TEXT NOT NULL,
  access_key       TEXT NOT NULL,
  secret_enc       TEXT NOT NULL,
  secret_iv        TEXT NOT NULL,
  prefix           TEXT NOT NULL DEFAULT '',
  public_url       TEXT NOT NULL DEFAULT '',
  is_public        INTEGER NOT NULL DEFAULT 0,
  kind             TEXT NOT NULL DEFAULT 's3',
  max_bytes        INTEGER,
  force_path_style INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_storages_owner ON storages(owner_id);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id            INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  default_storage_id INTEGER REFERENCES storages(id) ON DELETE SET NULL
);

-- user_id = 0 表示该库的默认配额
CREATE TABLE IF NOT EXISTS quotas (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  storage_id  INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL DEFAULT 0,
  quota_bytes INTEGER NOT NULL,
  UNIQUE(storage_id, user_id)
);

CREATE TABLE IF NOT EXISTS usage (
  storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (storage_id, user_id)
);

CREATE TABLE IF NOT EXISTS upload_reservations (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  bytes      INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_res_storage ON upload_reservations(storage_id, user_id);

CREATE TABLE IF NOT EXISTS software_index (
  storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  soft_id    TEXT NOT NULL,
  app_key    TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL DEFAULT '',
  version    TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (storage_id, soft_id)
);

CREATE TABLE IF NOT EXISTS software (
  id         TEXT PRIMARY KEY,
  owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  app_key    TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_software_owner ON software(owner_id);

CREATE TABLE IF NOT EXISTS software_versions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  soft_id     TEXT NOT NULL REFERENCES software(id) ON DELETE CASCADE,
  version     TEXT NOT NULL,
  config_key  TEXT NOT NULL,
  storage_id  INTEGER REFERENCES storages(id),
  copied_from TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE(soft_id, version)
);

CREATE TABLE IF NOT EXISTS storage_grants (
  storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by INTEGER,
  quota_bytes INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (storage_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_grants_user ON storage_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_versions_soft ON software_versions(soft_id);

CREATE TABLE IF NOT EXISTS downloads (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  soft_id   TEXT NOT NULL,
  version   TEXT NOT NULL,
  file_name TEXT,
  size      INTEGER NOT NULL DEFAULT 0,
  ip        TEXT
);
CREATE INDEX IF NOT EXISTS idx_downloads_at ON downloads(at DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_soft ON downloads(soft_id, at DESC);


CREATE TABLE IF NOT EXISTS license_state (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  server_url         TEXT NOT NULL DEFAULT '',
  username           TEXT NOT NULL DEFAULT '',
  license_key_enc    TEXT NOT NULL DEFAULT '',
  license_key_iv     TEXT NOT NULL DEFAULT '',
  license_id         TEXT NOT NULL DEFAULT '',
  license_no         TEXT NOT NULL DEFAULT '',
  product_code       TEXT NOT NULL DEFAULT '2',
  module_code        TEXT NOT NULL DEFAULT '1',
  device_id          TEXT NOT NULL DEFAULT '',
  expires_at         TEXT,
  activated_at       TEXT,
  last_heartbeat_at  TEXT,
  last_ok_at         TEXT,
  last_status        TEXT NOT NULL DEFAULT 'inactive',
  last_module_active INTEGER NOT NULL DEFAULT 1,
  last_error         TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor_id    INTEGER,
  actor_name  TEXT,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  ip          TEXT,
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_logs(at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_id, at DESC);
`;

export function migrate(): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const from = Number(row?.user_version ?? 0);
  if (from > SCHEMA_VERSION) {
    throw new Error(
      `数据库结构版本 v${from} 高于程序支持的 v${SCHEMA_VERSION}，请升级程序后再启动`,
    );
  }
  if (from < SCHEMA_VERSION) {
    db.exec(SCHEMA);
    ensureSlugColumn();
    ensureSoftwareOwnerColumn();
    ensureVersionStorageColumn();
    ensureGrantQuotaColumn();
    ensureStorageKindColumns();
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
  return from;
}

/** v2：库增加对外标识 slug（appKey 的前半段） */
function ensureSlugColumn(): void {
  const cols = db.prepare("PRAGMA table_info(storages)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "slug")) {
    db.exec("ALTER TABLE storages ADD COLUMN slug TEXT NOT NULL DEFAULT ''");
  }
  db.exec(
    "UPDATE storages SET slug = 'lib-' || lower(hex(randomblob(3))) WHERE slug IS NULL OR slug = ''",
  );
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_storages_slug ON storages(slug)");
}

/** v3：软件归属，公共库按人隔离 */
function ensureSoftwareOwnerColumn(): void {
  const cols = db.prepare("PRAGMA table_info(software_index)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "owner_id")) {
    db.exec("ALTER TABLE software_index ADD COLUMN owner_id INTEGER");
  }
}

/** v5：版本可以换库，公共/管理员私有库可授权给指定用户 */
function ensureVersionStorageColumn(): void {
  const cols = db.prepare("PRAGMA table_info(software_versions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "storage_id")) {
    db.exec("ALTER TABLE software_versions ADD COLUMN storage_id INTEGER REFERENCES storages(id)");
  }
  db.exec("UPDATE software_versions SET storage_id = (SELECT storage_id FROM software WHERE software.id = software_versions.soft_id) WHERE storage_id IS NULL");
}

/** v6：授权可以单独设配额（NULL = 不限） */
function ensureGrantQuotaColumn(): void {
  const cols = db.prepare("PRAGMA table_info(storage_grants)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "quota_bytes")) {
    db.exec("ALTER TABLE storage_grants ADD COLUMN quota_bytes INTEGER");
  }
}

/** v8：库分本地库 / 网络库，本地库有容量上限 */
function ensureStorageKindColumns(): void {
  const cols = db.prepare("PRAGMA table_info(storages)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "kind")) {
    db.exec("ALTER TABLE storages ADD COLUMN kind TEXT NOT NULL DEFAULT 's3'");
  }
  if (!cols.some((c) => c.name === "max_bytes")) {
    db.exec("ALTER TABLE storages ADD COLUMN max_bytes INTEGER");
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function withTx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}
