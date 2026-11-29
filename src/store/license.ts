/**
 * 授权：登录授权系统账号激活，绑定本机设备，定期心跳。
 *
 * 未激活（或授权过期/吊销/长期联系不上服务器）时限额度：
 *   最多 3 个软件，每个软件最多 2 个版本。
 * 激活后不限。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { config } from "../config.ts";
import { encryptSecret, decryptSecret } from "../crypto.ts";
import { db, nowIso } from "../db.ts";
import { HttpError } from "../http.ts";

export const FREE_SOFTWARE_LIMIT = 3;
export const FREE_VERSION_LIMIT = 2;

/** 测试里可以放宽；生产不设环境变量就是 3 / 2 */
function freeLimits(): { software: number; versions: number } {
  return {
    software: Number(process.env.FREE_SOFTWARE_LIMIT ?? FREE_SOFTWARE_LIMIT),
    versions: Number(process.env.FREE_VERSION_LIMIT ?? FREE_VERSION_LIMIT),
  };
}
/** 联系不上授权服务器，最多还能顶这么多天 */
export const OFFLINE_GRACE_DAYS = 7;

export type LicenseReason = "inactive" | "active" | "grace" | "expired" | "revoked" | "suspended" | "offline" | "no_module";

export type LicenseStatus = {
  activated: boolean;
  reason: LicenseReason;
  serverUrl: string;
  username: string;
  productCode: string;
  moduleCode: string;
  deviceId: string;
  deviceName: string;
  licenseNo: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  lastHeartbeatAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  offlineGraceDays: number;
  limits: { software: number | null; versions: number | null };
  /** 给前端用的中文状态 */
  label: string;
};

type Row = {
  id: number;
  server_url: string;
  username: string;
  license_key_enc: string;
  license_key_iv: string;
  license_id: string;
  license_no: string;
  product_code: string;
  module_code: string;
  device_id: string;
  expires_at: string | null;
  activated_at: string | null;
  last_heartbeat_at: string | null;
  last_ok_at: string | null;
  last_status: string;
  last_module_active: number;
  last_error: string | null;
};

function ensureRow(): Row {
  let row = db.prepare("SELECT * FROM license_state WHERE id = 1").get() as Row | undefined;
  if (!row) {
    db.prepare(
      `INSERT INTO license_state (id, server_url, username, license_key_enc, license_key_iv, license_id, license_no,
        product_code, module_code, device_id, last_status, last_module_active)
       VALUES (1, '', '', '', '', '', '', '2', '1', ?, 'inactive', 1)`,
    ).run(deviceId());
    row = db.prepare("SELECT * FROM license_state WHERE id = 1").get() as Row;
  }
  if (!row.device_id) {
    db.prepare("UPDATE license_state SET device_id = ? WHERE id = 1").run(deviceId());
    row.device_id = deviceId();
  }
  return row;
}

/** 设备指纹落在 DATA_DIR 里，容器重建/升级只要卷还在就不变 */
export function deviceId(): string {
  const file = join(config.dataDir, "device-id");
  try {
    if (existsSync(file)) {
      const v = readFileSync(file, "utf8").trim();
      if (/^[A-Za-z0-9-]{16,64}$/.test(v)) return v;
    }
  } catch {
    /* 读不到就重建 */
  }
  const v = randomUUID();
  try {
    writeFileSync(file, v, { mode: 0o600 });
  } catch {
    /* 写不了就用内存里的，至少本次进程稳定 */
  }
  return v;
}

function licenseKeyOf(row: Row): string | null {
  if (!row.license_key_enc || !row.license_key_iv) return null;
  try {
    return decryptSecret(row.license_key_enc, row.license_key_iv, config.masterKey);
  } catch {
    return null;
  }
}

function daysLeft(expiresAt: string | null): number | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.ceil((ms - Date.now()) / 86_400_000));
}

export function licenseStatus(): LicenseStatus {
  const row = ensureRow();
  const now = Date.now();
  const expMs = row.expires_at ? Date.parse(row.expires_at) : null;
  const okMs = row.last_ok_at ? Date.parse(row.last_ok_at) : null;
  const hasKey = Boolean(licenseKeyOf(row));

  let reason: LicenseReason = "inactive";
  if (!hasKey) reason = "inactive";
  else if (row.last_status === "revoked") reason = "revoked";
  else if (row.last_status === "suspended") reason = "suspended";
  else if (row.last_status === "expired" || (expMs !== null && expMs <= now)) reason = "expired";
  else if (!row.last_module_active) reason = "no_module";
  else if (okMs === null) reason = "inactive";
  else if (now - okMs > OFFLINE_GRACE_DAYS * 86_400_000) reason = "offline";
  else if (now - okMs > 48 * 3_600_000) reason = "grace";
  else reason = "active";

  const activated = reason === "active" || reason === "grace";
  const labels: Record<LicenseReason, string> = {
    inactive: "未激活",
    active: "已激活",
    grace: "宽限期（暂时联系不上授权服务器）",
    expired: "授权已到期",
    revoked: "授权已被吊销",
    suspended: "授权已被暂停",
    offline: "太久没连上授权服务器",
    no_module: "授权里没有开通这个模块",
  };

  return {
    activated,
    reason,
    serverUrl: row.server_url,
    username: row.username,
    productCode: row.product_code,
    moduleCode: row.module_code,
    deviceId: deviceId(),
    deviceName: hostname(),
    licenseNo: row.license_no || null,
    expiresAt: row.expires_at,
    daysLeft: daysLeft(row.expires_at),
    lastHeartbeatAt: row.last_heartbeat_at,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
    offlineGraceDays: OFFLINE_GRACE_DAYS,
    limits: activated ? { software: null, versions: null } : freeLimits(),
    label: labels[reason],
  };
}

function normalizeServer(raw: string): string {
  const s = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+$/i.test(s)) {
    throw new HttpError(400, "BAD_SERVER_URL", "授权服务器地址要形如 https://license.example.com");
  }
  return s;
}

async function readErr(res: Response): Promise<{ code: string; message: string }> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    return { code: body.error?.code ?? `HTTP_${res.status}`, message: body.error?.message ?? `HTTP ${res.status}` };
  } catch {
    return { code: `HTTP_${res.status}`, message: `HTTP ${res.status}` };
  }
}

type LoginLicense = {
  license_id?: string;
  license_no?: string;
  product_code?: string;
  status?: string;
  expires_at?: string | null;
  license_key?: string;
  modules?: Array<{ module_code?: string; active?: boolean }>;
};

export async function activate(input: {
  serverUrl: string;
  username: string;
  password: string;
  productCode?: string;
  moduleCode?: string;
}): Promise<LicenseStatus> {
  const server = normalizeServer(input.serverUrl);
  const username = input.username.trim();
  if (!username) throw new HttpError(400, "MISSING_USERNAME", "请输入授权系统账号");
  if (!input.password) throw new HttpError(400, "MISSING_PASSWORD", "请输入密码");

  const row = ensureRow();
  const productCode = (input.productCode || row.product_code || "2").trim();
  const moduleCode = (input.moduleCode || row.module_code || "1").trim();
  const dev = deviceId();

  let res: Response;
  try {
    res = await fetch(`${server}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username,
        password: input.password,
        product_code: productCode,
        device_id: dev,
        device_name: hostname(),
        platform: "update-master",
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new HttpError(
      502,
      "LICENSE_UNREACHABLE",
      `连不上授权服务器：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    const e = await readErr(res);
    throw new HttpError(res.status === 401 ? 401 : 400, "ACTIVATION_FAILED", e.message || e.code);
  }

  const data = (await res.json()) as { licenses?: LoginLicense[]; active_license?: LoginLicense };
  const list = Array.isArray(data.licenses) ? data.licenses : [];
  const candidates = list.filter((l) => (l.product_code ?? "") === productCode && l.license_key);
  const pick =
    candidates.find((l) => l.status === "active") ??
    candidates.find((l) => l.status === "expired") ??
    candidates[0] ??
    (data.active_license?.license_key ? data.active_license : undefined);

  if (!pick?.license_key) {
    throw new HttpError(
      400,
      "NO_LICENSE",
      `这个账号在「产品编码 ${productCode}」下没有可用授权。请先在授权系统开通/购买，或检查产品编码。`,
    );
  }

  const mod = pick.modules?.find((m) => (m.module_code ?? "") === moduleCode);
  if (mod && mod.active === false) {
    throw new HttpError(400, "MODULE_INACTIVE", `授权里的模块「${moduleCode}」已到期或未开通`);
  }

  const secret = encryptSecret(pick.license_key, config.masterKey);
  db.prepare(
    `UPDATE license_state SET server_url = ?, username = ?, license_key_enc = ?, license_key_iv = ?,
      license_id = ?, license_no = ?, product_code = ?, module_code = ?, device_id = ?,
      expires_at = ?, activated_at = ?, last_status = 'active', last_module_active = 1, last_error = NULL
     WHERE id = 1`,
  ).run(
    server,
    username,
    secret.enc,
    secret.iv,
    pick.license_id ?? "",
    pick.license_no ?? "",
    productCode,
    moduleCode,
    dev,
    pick.expires_at ?? null,
    nowIso(),
  );

  await heartbeat({ quiet: true });
  return licenseStatus();
}

type HeartbeatBody = {
  status?: string;
  expired?: boolean;
  expires_at?: string | null;
  days_left?: number;
  modules?: Array<{ module_code?: string; active?: boolean }>;
};

export async function heartbeat(opts: { quiet?: boolean } = {}): Promise<LicenseStatus> {
  const row = ensureRow();
  const key = licenseKeyOf(row);
  if (!key) return licenseStatus();

  const now = nowIso();
  let res: Response;
  try {
    res = await fetch(`${row.server_url}/api/v1/licenses/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ license_key: key, device_id: deviceId() }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE license_state SET last_heartbeat_at = ?, last_error = ? WHERE id = 1").run(now, `连不上授权服务器：${msg}`);
    if (!opts.quiet) throw new HttpError(502, "LICENSE_UNREACHABLE", `连不上授权服务器：${msg}`);
    return licenseStatus();
  }

  if (res.status === 403) {
    const e = await readErr(res);
    const status = /REVOKED/.test(e.code) ? "revoked" : /SUSPENDED/.test(e.code) ? "suspended" : "revoked";
    db.prepare("UPDATE license_state SET last_heartbeat_at = ?, last_status = ?, last_error = ? WHERE id = 1").run(
      now,
      status,
      e.message || e.code,
    );
    return licenseStatus();
  }
  if (!res.ok) {
    const e = await readErr(res);
    db.prepare("UPDATE license_state SET last_heartbeat_at = ?, last_error = ? WHERE id = 1").run(now, e.message || e.code);
    if (!opts.quiet) throw new HttpError(502, "HEARTBEAT_FAILED", e.message || e.code);
    return licenseStatus();
  }

  const body = (await res.json()) as HeartbeatBody;
  const mod = body.modules?.find((m) => (m.module_code ?? "") === row.module_code);
  const moduleActive = mod ? mod.active !== false : true;
  const expired = body.expired === true || body.status === "expired";

  db.prepare(
    `UPDATE license_state SET expires_at = ?, last_heartbeat_at = ?, last_ok_at = ?,
      last_status = ?, last_module_active = ?, last_error = NULL
     WHERE id = 1`,
  ).run(body.expires_at ?? row.expires_at ?? null, now, now, expired ? "expired" : "active", moduleActive ? 1 : 0);

  return licenseStatus();
}

export function deactivate(): void {
  db.prepare(
    `UPDATE license_state SET license_key_enc = '', license_key_iv = '', license_id = '', license_no = '',
      last_status = 'inactive', last_module_active = 1, last_error = NULL, last_ok_at = NULL,
      last_heartbeat_at = NULL, expires_at = NULL, activated_at = NULL
     WHERE id = 1`,
  ).run();
}

/** 未激活时抛 403；activated 时不拦 */
export function assertCanAddSoftware(): void {
  const st = licenseStatus();
  if (st.activated) return;
  const currentCount = Number((db.prepare("SELECT COUNT(*) AS c FROM software").get() as { c: number }).c);
  const limit = freeLimits().software;
  if (currentCount >= limit) {
    throw new HttpError(
      403,
      "LICENSE_LIMIT",
      `未激活最多 ${limit} 个软件，激活后不限。请到「授权」页登录授权账号。`,
    );
  }
}

export function assertCanAddVersion(softId: string): void {
  const st = licenseStatus();
  if (st.activated) return;
  const currentCount = Number(
    (db.prepare("SELECT COUNT(*) AS c FROM software_versions WHERE soft_id = ?").get(softId) as { c: number }).c,
  );
  const limit = freeLimits().versions;
  if (currentCount >= limit) {
    throw new HttpError(
      403,
      "LICENSE_LIMIT",
      `未激活时每个软件最多 ${limit} 个版本，激活后不限。请到「授权」页登录授权账号。`,
    );
  }
}
